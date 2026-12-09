import * as vscode from 'vscode'
import * as http from 'node:http'
import * as fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { REGISTRY_DIR, type CallRequest, type WindowEntry } from './registry'
import { VIEW_ID, WalkthroughPanel, paragraphs, type PanelMessage } from './panel'
import * as saved from './walkthroughs'
import { askClaude } from './ask'
import * as schemas from './schemas'
import * as flows from './flows'
import { arrowProblem, layout, type ArchitectureSpec, type Skeleton } from './diagram'
import * as maps from './map'
import { adopt, boxesOf, edit, refProblem, renamed, subset, type Adopted, type Refs, type SystemMap } from './map-model'
import { MapPanel } from './map-panel'
import { mapState } from './map-state'
import { UiMap } from './ui-map'

const COLORS = {
  yellow: '255,200,0',
  green: '60,200,90',
  red: '240,70,70',
  blue: '70,140,255',
  purple: '170,90,255'
} as const
type Color = keyof typeof COLORS

interface LineRange {
  startLine: number
  endLine: number
}

interface Highlight {
  uri: string
  ranges: LineRange[]
  color: Color
  note?: string
}

interface Step extends LineRange {
  path: string
  title: string
  note: string
  color?: Color
  // From a saved walkthrough: the first line's text, used to follow moved code.
  anchor?: string
  stale?: boolean
  focus?: string[]
  arrows?: string[]
  schemas?: string[]
}

class Note implements vscode.Comment {
  mode = vscode.CommentMode.Preview
  body: vscode.MarkdownString
  author: vscode.CommentAuthorInformation
  constructor(body: string, authorName: string) {
    this.body = new vscode.MarkdownString(body)
    this.author = { name: authorName }
  }
}

// A conversation the agent can read and reply to. Inline ones live in a
// comment thread on the code. Walkthrough steps have no comment thread: their
// conversation shows in the side panel.
interface TrackedThread {
  id: string
  uri: vscode.Uri
  range: vscode.Range
  title?: string
  comments: PanelMessage[]
  unread: boolean
  thread?: vscode.CommentThread
}

// Ids carry the extension host pid so the bridge can route follow-up calls
// back to the window that owns the highlight or thread.
let counter = 0
const newId = () => `${process.pid}:${++counter}`

const highlights = new Map<string, Highlight>()
const threads = new Map<string, TrackedThread>()
const decorationTypes = new Map<Color, vscode.TextEditorDecorationType>()
const waiters = new Set<() => void>()
// Step conversations that headless Claude is answering right now.
const answering = new Set<string>()

interface Walkthrough {
  title: string
  description?: string
  file?: string
  // What the diagram shows: the part of the map these steps use, or the
  // walkthrough's own diagram when it was saved before there was a map.
  spec?: ArchitectureSpec
  diagram?: Skeleton
  // The folder whose map it draws on, and that map. Unset with its own diagram.
  folder?: vscode.Uri
  map?: SystemMap
  schemas?: schemas.SchemaDef[]
  steps: Step[]
  index: number
  threadIds: (string | undefined)[]
  // Set when the walkthrough is one flow of a schema's data flow.
  flowOf?: { data: flows.OpenFlow; part: number; badges: string[][] }
}
let walkthrough: Walkthrough | undefined
// One flow's diagram, with a numbered badge per step that has no arrow.
interface FlowDrawing {
  skeleton: Skeleton
  badges: string[][]
}
// The schema page open in the panel, with the schema as the code declares it
// now. Its flows play as walkthroughs.
let flow: { data: flows.OpenFlow; schema: schemas.ResolvedSchema; tours: Awaited<ReturnType<typeof saved.referencing>> } | undefined
const VERB_COLORS: Record<flows.Verb, Color> = { create: 'green', store: 'yellow', change: 'purple', read: 'blue', delete: 'red' }
let controller: vscode.CommentController
let panel: WalkthroughPanel
let mapPanel: MapPanel
let uiMap: UiMap
// The folder whose map is open in the map tab.
let mapFolder: vscode.Uri | undefined
let extensionPath = ''
// Step fields changed while headless Claude answers, by conversation id,
// then by step index.
const editsDuring = new Map<string, Map<number, Set<string>>>()
// The last change to a step, shown in the panel until the user moves on.
let lastChange: { index: number; fields: string[]; oldNote: string } | undefined
let statusPrev: vscode.StatusBarItem
let statusStep: vscode.StatusBarItem
let statusNext: vscode.StatusBarItem
let registryFile: string | undefined
let entry: WindowEntry | undefined

export function activate(context: vscode.ExtensionContext) {
  extensionPath = context.extensionPath
  for (const [name, rgb] of Object.entries(COLORS) as [Color, string][]) {
    const type = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: `rgba(${rgb},0.15)`,
      borderColor: `rgba(${rgb},0.9)`,
      borderStyle: 'solid',
      borderWidth: '0 0 0 3px',
      overviewRulerColor: `rgba(${rgb},0.8)`,
      overviewRulerLane: vscode.OverviewRulerLane.Left
    })
    decorationTypes.set(name, type)
    context.subscriptions.push(type)
  }

  controller = vscode.comments.createCommentController('clairvoyant', 'Clairvoyant')
  controller.options = { prompt: 'Ask Claude about these lines…', placeHolder: 'Reply to Claude' }
  controller.commentingRangeProvider = {
    provideCommentingRanges: (doc) => (doc.uri.scheme === 'file' ? [new vscode.Range(0, 0, Math.max(doc.lineCount - 1, 0), 0)] : [])
  }
  context.subscriptions.push(controller)

  panel = new WalkthroughPanel(context.extensionUri, {
    go: (index) => void showStep(index),
    ask: (text) => onPanelAsk(text),
    reveal: () => walkthrough && void show(walkthrough.steps[walkthrough.index].path, walkthrough.steps[walkthrough.index]),
    stop: () => stopWalkthrough(),
    play: (file, index) => void playSaved(file, index).catch(showError),
    openSchema: (name) => {
      const s = schemas.getActive().find((s) => s.name === name)
      if (s?.found) void show(s.uri.fsPath, s)
    },
    openFlow: (name) => void openFlow(name).catch(showError),
    closeFlow: () => closeFlow(),
    playFlow: (part, index) => void playFlow(part, index).catch(showError),
    flowSchema: () => flow?.schema.found && void show(flow.schema.uri.fsPath, flow.schema),
    openMap: () => void openMap().catch(showError),
    openUi: () => void uiMap.open().catch(showError)
  })
  mapPanel = new MapPanel(context.extensionUri, {
    play: (file, part, step) => void playTour(file, part, step).catch(showError),
    openPath: (path) => void openMapPath(path).catch(showError),
    adopt: () => void adoptSaved().catch(showError),
    closed: () => (mapFolder = undefined)
  })
  uiMap = new UiMap(context, {
    folderFor: mapFolderFor,
    play: (file, part, step) => void playTour(file, part, step).catch(showError),
    counted: (ui) => void panel.setUi(ui),
    error: showError
  })
  schemas.register(context, () => updatePanel())
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(VIEW_ID, panel, { webviewOptions: { retainContextWhenHidden: true } }))

  const watcher = vscode.workspace.createFileSystemWatcher('**/.clairvoyant/{walkthroughs/*,flows/*,map}.json')
  const refresh = () => {
    void saved.list().then((l) => panel.setSaved(l))
    void flows.list().then((l) => panel.setFlows(l))
    // Hover cards cover the schemas of saved walkthroughs and of data flows.
    void Promise.all([saved.schemaLibrary(), flows.schemaDefs()]).then(([a, b]) => schemas.setLibrary([...a, ...b.filter((d) => !a.some((s) => s.name === d.name))]))
    // The open flow may be the file that changed.
    if (flow) void loadFlow(flow.data.file).catch(() => closeFlow())
    void refreshMap().catch(showError)
  }
  watcher.onDidCreate(refresh)
  watcher.onDidChange(refresh)
  watcher.onDidDelete(refresh)
  context.subscriptions.push(watcher, vscode.workspace.onDidChangeWorkspaceFolders(refresh))
  refresh()

  statusPrev = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101)
  statusStep = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100)
  statusNext = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99)
  statusPrev.text = '$(chevron-left)'
  statusPrev.command = 'clairvoyant.prev'
  statusPrev.tooltip = 'Previous step (⌥[)'
  statusNext.text = '$(chevron-right)'
  statusNext.command = 'clairvoyant.next'
  statusNext.tooltip = 'Next step (⌥])'
  statusStep.command = 'clairvoyant.stop'
  statusStep.tooltip = 'End walkthrough'
  context.subscriptions.push(statusPrev, statusStep, statusNext)

  context.subscriptions.push(
    vscode.commands.registerCommand('clairvoyant.next', () => walkthrough && showStep(walkthrough.index + 1)),
    vscode.commands.registerCommand('clairvoyant.prev', () => walkthrough && showStep(walkthrough.index - 1)),
    vscode.commands.registerCommand('clairvoyant.stop', () => (walkthrough ? stopWalkthrough() : closeFlow())),
    vscode.commands.registerCommand('clairvoyant.clear', () => clearAll()),
    vscode.commands.registerCommand('clairvoyant.open', () => pickSaved()),
    vscode.commands.registerCommand('clairvoyant.map', () => openMap().catch(showError)),
    vscode.commands.registerCommand('clairvoyant.ui', () => uiMap.open().catch(showError)),
    vscode.commands.registerCommand('clairvoyant.adopt', () => adoptSaved().catch(showError)),
    vscode.commands.registerCommand('clairvoyant.reply', (reply: vscode.CommentReply) => onUserReply(reply)),
    vscode.window.onDidChangeVisibleTextEditors(() => render()),
    vscode.window.onDidChangeWindowState((s) => s.focused && writeRegistry()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeRegistry())
  )

  startServer(context)
}

export function deactivate() {
  if (registryFile) fs.rmSync(registryFile, { force: true })
}

function startServer(context: vscode.ExtensionContext) {
  const token = randomBytes(24).toString('hex')
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/call' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      let payload: unknown
      try {
        const { tool, args } = JSON.parse(body) as CallRequest
        const handler = handlers[tool]
        if (!handler) throw new Error(`Unknown tool: ${tool}`)
        payload = { result: (await handler(args ?? {})) ?? { ok: true } }
      } catch (e) {
        payload = { error: e instanceof Error ? e.message : String(e) }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    })
  })
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as { port: number }).port
    entry = { pid: process.pid, port, token, folders: [], focusedAt: 0 }
    registryFile = join(REGISTRY_DIR, `${process.pid}.json`)
    writeRegistry()
  })
  context.subscriptions.push({ dispose: () => server.close() })
}

function writeRegistry() {
  if (!entry || !registryFile) return
  entry.folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
  if (vscode.window.state.focused) entry.focusedAt = Date.now()
  fs.mkdirSync(REGISTRY_DIR, { recursive: true })
  fs.writeFileSync(registryFile, JSON.stringify(entry), { mode: 0o600 })
}

// ---- helpers ---------------------------------------------------------------

const showError = (e: unknown) => void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e))

function resolveUri(path: string): vscode.Uri {
  if (isAbsolute(path)) return vscode.Uri.file(path)
  const root = vscode.workspace.workspaceFolders?.[0]
  if (!root) throw new Error(`Relative path "${path}" but no workspace folder is open`)
  return vscode.Uri.joinPath(root.uri, path)
}

function toRange(doc: vscode.TextDocument, r: LineRange): vscode.Range {
  const last = doc.lineCount - 1
  const start = Math.min(Math.max(r.startLine - 1, 0), last)
  const end = Math.min(Math.max((r.endLine ?? r.startLine) - 1, start), last)
  return new vscode.Range(start, 0, end, doc.lineAt(end).text.length)
}

async function show(path: string, range?: LineRange) {
  const doc = await vscode.workspace.openTextDocument(resolveUri(path))
  const editor = await vscode.window.showTextDocument(doc, { preview: false })
  if (range) {
    const r = toRange(doc, range)
    editor.selection = new vscode.Selection(r.start, r.start)
    editor.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }
  return { doc, editor }
}

function render() {
  for (const editor of vscode.window.visibleTextEditors) {
    const uri = editor.document.uri.toString()
    const byColor = new Map<Color, vscode.DecorationOptions[]>()
    for (const h of highlights.values()) {
      if (h.uri !== uri) continue
      const list = byColor.get(h.color) ?? []
      h.ranges.forEach((r, i) => {
        const range = toRange(editor.document, r)
        list.push({
          range,
          hoverMessage: h.note ? new vscode.MarkdownString(h.note) : undefined,
          renderOptions: h.note && i === 0 ? { after: { contentText: `  ◀ ${firstLine(h.note)}`, color: `rgba(${COLORS[h.color]},0.9)`, fontStyle: 'italic' } } : undefined
        })
      })
      byColor.set(h.color, list)
    }
    for (const [color, type] of decorationTypes) editor.setDecorations(type, byColor.get(color) ?? [])
  }
}

function firstLine(text: string, max = 80) {
  const line = text.split('\n')[0].replace(/[*_`#]/g, '')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function addThread(uri: vscode.Uri, range: vscode.Range, body: string, title?: string): string {
  const thread = controller.createCommentThread(uri, range, [new Note(body, 'Claude')])
  thread.label = title
  thread.canReply = true
  thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
  const id = newId()
  threads.set(id, { id, uri, range, title, comments: [{ author: 'Claude', body }], unread: false, thread })
  return id
}

function addMessage(t: TrackedThread, author: PanelMessage['author'], body: string) {
  t.comments.push({ author, body })
  if (t.thread) {
    t.thread.comments = t.comments.map((c) => new Note(c.body, c.author))
    t.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
  }
  if (author === 'You') {
    t.unread = true
    notify()
  }
  updatePanel()
}

function onUserReply(reply: vscode.CommentReply) {
  const { thread, text } = reply
  let tracked = [...threads.values()].find((t) => t.thread === thread)
  if (!tracked) {
    // A thread the user started on their own lines.
    thread.canReply = true
    tracked = { id: newId(), uri: thread.uri, range: thread.range ?? new vscode.Range(0, 0, 0, 0), comments: [], unread: false, thread }
    threads.set(tracked.id, tracked)
  }
  // An agent that is waiting gets the comment. Otherwise headless Claude
  // answers in the thread, and can update the walkthrough step it clarifies.
  if (waiters.size || answering.has(tracked.id)) return addMessage(tracked, 'You', text)
  const history = [...tracked.comments]
  tracked.comments.push({ author: 'You', body: text })
  answerHeadless(tracked, commentPrompt(tracked, history, text))
}

// Streams a headless Claude answer into a conversation: an inline comment
// thread, or a walkthrough step's conversation in the panel. Claude gets the
// update_step tool, and the reply ends with what it actually changed.
function answerHeadless(t: TrackedThread, prompt: string) {
  const reply: PanelMessage = { author: 'Claude', body: '' }
  t.comments.push(reply)
  answering.add(t.id)
  editsDuring.set(t.id, new Map())
  const sync = () => {
    if (t.thread) {
      t.thread.comments = t.comments.map((c) => new Note(c.body || '_Thinking…_', c.author))
      t.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
    }
    updatePanel()
  }
  sync()

  let pending: NodeJS.Timeout | undefined
  const refresh = () => {
    pending ??= setTimeout(() => {
      pending = undefined
      sync()
    }, 150)
  }
  const folder = vscode.workspace.getWorkspaceFolder(t.uri) ?? vscode.workspace.workspaceFolders?.[0]
  askClaude({
    cwd: folder?.uri.fsPath ?? process.cwd(),
    prompt,
    tools: { bridge: join(extensionPath, 'dist', 'bridge.js'), names: ['update_step'] },
    onText: (partial) => {
      reply.body = partial
      refresh()
    }
  })
    .then((answer) => (reply.body = answer))
    .catch((e) => (reply.body = `I couldn't answer that: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      clearTimeout(pending)
      // Say what changed from what actually happened, not from Claude's reply.
      const own = walkthrough?.threadIds.indexOf(t.id) ?? -1
      for (const [index, fields] of editsDuring.get(t.id) ?? []) {
        const which = index === own ? "this step's" : `step ${index + 1}'s`
        reply.body += `\n\n_Changed ${which} ${[...fields].join(', ')}._`
      }
      editsDuring.delete(t.id)
      answering.delete(t.id)
      sync()
    })
}

// The walkthrough part of a prompt: the current step, and how to update it.
function stepContext(w: Walkthrough, step: Step): string[] {
  let code = ''
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === resolveUri(step.path).fsPath)
  if (doc) code = doc.getText(toRange(doc, step))
  const rel = vscode.workspace.asRelativePath(resolveUri(step.path))
  // A step can use any part of the map, not only what the walkthrough shows now.
  const whole = w.map ?? w.spec
  const boxes = whole ? boxesOf(whole).map((b) => b.id) : []
  const number = w.steps.indexOf(step) + 1
  return [
    `Walkthrough: ${w.title}`,
    `Step ${number} of ${w.steps.length}: ${step.title}`,
    `File: ${rel}, lines ${step.startLine}-${step.endLine}`,
    ...(step.focus?.length ? [`Diagram focus: ${step.focus.join(', ')}`] : []),
    ...(step.arrows?.length ? [`Diagram arrows shown: ${step.arrows.join(', ')}`] : []),
    '',
    'The step says:',
    step.note,
    ...(code ? ['', 'The code at those lines:', '```', code, '```'] : []),
    '',
    `You can change this step with the update_step tool. Always pass step: ${number}.`,
    'Send the whole new note, not a diff, and keep what was already right. path is relative to the project root. Read the file to get exact line numbers.',
    ...(boxes.length ? [`focus takes ids of diagram boxes. The diagram has: ${boxes.join(', ')}.`] : ['This walkthrough has no diagram, so leave out focus.']),
    ...(whole?.arrows?.length
      ? [
          `arrows takes ids of the diagram's arrows; the step shows only those. The diagram has: ${whole.arrows.map((a) => `${a.id} (${a.from} → ${a.to}${a.label ? `, ${a.label}` : ''})`).join('; ')}.`
        ]
      : []),
    ...(w.schemas?.length ? [`schemas takes names of the walkthrough's schemas, shown as cards under the note: ${w.schemas.map((s) => s.name).join(', ')}.`] : []),
    'Never say you changed the step unless update_step succeeded. After it succeeds, say in one sentence what you changed.'
  ]
}

function commentPrompt(t: TrackedThread, history: PanelMessage[], comment: string) {
  const rel = vscode.workspace.asRelativePath(t.uri)
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === t.uri.toString())
  const code = doc ? doc.getText(t.range) : ''
  const w = walkthrough
  return [
    `A developer left a comment on ${rel}, lines ${t.range.start.line + 1}-${t.range.end.line + 1}, in VS Code.`,
    'Reply in Markdown, in a few short paragraphs at most. Read files in the project when that helps you answer accurately. Never edit files.',
    ...(code ? ['', 'The code at those lines:', '```', code, '```'] : []),
    ...(history.length ? ['', 'Earlier in this thread:', ...history.map((m) => `${m.author}: ${m.body}`)] : []),
    ...(w
      ? [
          '',
          'The developer is also following a guided walkthrough of this codebase. If your reply adds something the current step should explain, or clears up something the step gets wrong or leaves vague, update the step so the next reader does not need to ask. A comment that has nothing to do with the step leaves it alone.',
          '',
          ...stepContext(w, w.steps[w.index])
        ]
      : []),
    '',
    `The developer wrote: ${comment}`
  ].join('\n')
}

// A question from the panel goes to the agent if one is waiting. Otherwise
// headless Claude answers it, so a replayed tour works on its own.
function onPanelAsk(text: string) {
  if (!walkthrough) return
  const step = walkthrough.steps[walkthrough.index]
  const t = threads.get(walkthrough.threadIds[walkthrough.index] ?? '')
  if (!t || answering.has(t.id)) return
  if (waiters.size) return addMessage(t, 'You', text)
  const history = t.comments.slice(1)
  t.comments.push({ author: 'You', body: text })
  answerHeadless(t, askPrompt(walkthrough, step, history, text))
}

function askPrompt(w: Walkthrough, step: Step, history: PanelMessage[], question: string) {
  return [
    'A developer is following a guided walkthrough of this codebase in VS Code and wrote to you about the current step.',
    'Answer in Markdown, in a few short paragraphs at most. Read files in the project when that helps you answer accurately. Never edit files.',
    '',
    'Update the step in two cases:',
    '- The developer asks for a change: a clearer note or title, other lines or another file, or other diagram boxes.',
    '- Your answer explains something the step should have explained. Add that explanation to the note, where it fits, so the next reader does not need to ask. A side question that is not about this step leaves the step alone.',
    '',
    ...stepContext(w, step),
    ...(history.length ? ['', 'Earlier in this step:', ...history.map((m) => `${m.author}: ${m.body}`)] : []),
    '',
    `The developer wrote: ${question}`
  ].join('\n')
}

function notify() {
  for (const w of [...waiters]) w()
}

function threadInfo(t: TrackedThread) {
  return {
    threadId: t.id,
    path: t.uri.fsPath,
    startLine: t.range.start.line + 1,
    endLine: t.range.end.line + 1,
    title: t.title,
    unread: t.unread,
    comments: t.comments
  }
}

function takeUnread() {
  const out = [...threads.values()].filter((t) => t.unread).map(threadInfo)
  for (const t of threads.values()) t.unread = false
  return out
}

function getThread(id: string) {
  const t = threads.get(id)
  if (!t) throw new Error(`No thread ${id}`)
  return t
}

function disposeThread(id: string) {
  threads.get(id)?.thread?.dispose()
  threads.delete(id)
}

async function showStep(index: number) {
  if (!walkthrough) return
  const { steps } = walkthrough
  if (index < 0 || index >= steps.length) return
  // Moving through the walkthrough brings the panel back to it.
  if (flow) closeFlow()
  if (index !== walkthrough.index) lastChange = undefined
  walkthrough.index = index
  const step = steps[index]

  await panel.reveal()
  if (step.anchor) {
    const at = saved.relocate(await vscode.workspace.openTextDocument(resolveUri(step.path)), step)
    Object.assign(step, at)
    delete step.anchor
  }
  const { doc, editor } = await show(step.path, step)
  await schemas.foldAround(editor, step)
  highlights.set('walkthrough', { uri: doc.uri.toString(), ranges: [step], color: step.color ?? 'yellow' })
  render()

  if (!walkthrough.threadIds[index]) {
    const id = newId()
    const title = `Step ${index + 1}/${steps.length} · ${step.title}`
    threads.set(id, { id, uri: doc.uri, range: toRange(doc, step), title, comments: [{ author: 'Claude', body: step.note }], unread: false })
    walkthrough.threadIds[index] = id
  }
  updatePanel()

  statusStep.text = `$(eye) ${index + 1}/${steps.length} ${step.title}`
  for (const item of [statusPrev, statusStep, statusNext]) item.show()
  void vscode.commands.executeCommand('setContext', 'clairvoyant.walkthroughActive', true)
  notify()
}

function updatePanel() {
  if (!panel) return
  updateMap()
  if (!walkthrough) return void panel.update(null)
  const step = walkthrough.steps[walkthrough.index]
  const t = threads.get(walkthrough.threadIds[walkthrough.index] ?? '')
  const rel = vscode.workspace.asRelativePath(resolveUri(step.path))
  const lines = step.startLine === step.endLine ? `${step.startLine}` : `${step.startLine}–${step.endLine}`
  const { steps, diagram: drawing, flowOf: fo } = walkthrough
  const fstep = fo?.data.flows[fo.part].steps[walkthrough.index]
  const boxesOf = (s: Step) => (s.focus ?? []).flatMap((id) => drawing?.boxes[id] ?? [])
  const endsOf = (s: Step) => (s.arrows ?? []).flatMap((id) => drawing?.arrows[id]?.ends ?? [])
  // Every element a step draws: its arrows and their labels, and in a data
  // flow the number badge of a step with no arrow.
  const marks = (i: number) => [...(steps[i].arrows ?? []).flatMap((id) => drawing?.arrows[id]?.elements ?? []), ...(fo?.badges[i] ?? [])]
  const before = steps.map((_, i) => i).filter((i) => i < walkthrough!.index)
  void panel.update({
    walkthrough: walkthrough.title,
    stale: !!step.stale,
    index: walkthrough.index + 1,
    total: walkthrough.steps.length,
    title: step.title,
    location: `${rel}:${lines}`,
    note: step.note,
    changed: lastChange?.index === walkthrough.index ? { fields: lastChange.fields, newParagraphs: newParagraphs(lastChange.oldNote, step.note) } : undefined,
    // The first comment is the note itself, already shown above.
    messages: t ? t.comments.slice(1) : [],
    answering: !!t && answering.has(t.id),
    steps: walkthrough.steps.map((s) => s.title),
    schemas: schemaCards(step.schemas),
    allSchemas: schemaCards(),
    listening: waiters.size > 0,
    verb: fstep?.verb,
    actor: fstep && (fstep.actor ?? (fstep.focus?.[0] ? boxLabel(walkthrough.spec, fstep.focus[0]) : undefined)),
    fields: fstep?.fields,
    back: fo && `Back to ${fo.data.schema}`,
    diagram: drawing && {
      elements: drawing.elements,
      focus: boxesOf(step),
      arrows: marks(walkthrough.index),
      ends: endsOf(step),
      // In a data flow the steps before this one stay drawn faintly, so the
      // path so far is in view.
      ...(fo ? { trail: before.flatMap(marks).filter((id) => !marks(walkthrough!.index).includes(id)), lit: before.flatMap((i) => [...boxesOf(steps[i]), ...endsOf(steps[i])]) } : {})
    }
  })
}

const lineLabel = (r: LineRange) => (r.startLine === r.endLine ? `${r.startLine}` : `${r.startLine}–${r.endLine}`)

// The diagram one flow shows: its spec with each arrow labelled by the
// numbers of the steps that travel along it, and a numbered badge on the box
// of each step that happens inside one process.
function flowDiagram(spec: ArchitectureSpec | undefined, steps: Refs[]): FlowDrawing | undefined {
  if (!spec) return undefined
  const arrows = spec.arrows?.map((a) => {
    const nums = steps.flatMap((s, i) => (s.arrows?.includes(a.id) ? [i + 1] : []))
    return nums.length ? { ...a, label: `${nums.join(', ')}${a.label ? ` · ${a.label}` : ''}` } : a
  })
  const skeleton = layout({ ...spec, arrows })
  const elements = [...skeleton.elements]
  const onBox = new Map<string, number>()
  const W = 22
  const H = 20
  const badges = steps.map((s, i) => {
    const id = !s.arrows?.length && s.focus?.[0] ? skeleton.boxes[s.focus[0]] : undefined
    const box = id && (skeleton.elements.find((e) => e.id === id) as { x: number; y: number; width: number } | undefined)
    if (!id || !box) return []
    // Badges sit on the box's top edge, right to left.
    const k = onBox.get(id) ?? 0
    onBox.set(id, k + 1)
    const x = box.x + box.width - 8 - (k + 1) * W - k * 4
    const y = box.y - H / 2
    const text = String(i + 1)
    // Named like arrow labels, so a step shows and hides them the same way.
    const name = `al_step${i + 1}`
    elements.push(
      { type: 'rectangle', id: `${name}_bg`, x, y, width: W, height: H, backgroundColor: '#343a40', fillStyle: 'solid', strokeColor: '#343a40', strokeWidth: 1, roundness: { type: 3 } },
      { type: 'text', id: name, x: x + (W - 7.4 * text.length) / 2, y: y + 2, text, fontSize: 13, strokeColor: '#ffffff' }
    )
    return [`${name}_bg`, name]
  })
  return { skeleton: { ...skeleton, elements }, badges }
}

// The label of a machine, application or process in a diagram spec.
const boxLabel = (spec: ArchitectureSpec | undefined, id: string) => spec && boxesOf(spec).find((b) => b.id === id)?.node.label

// Reads a schema's data flows from disk and shows its page.
async function loadFlow(name: string) {
  const data = await flows.open(name)
  const schema = await schemas.resolve({ name: data.schema, description: data.description, path: data.path })
  flow = { data, schema, tours: await saved.referencing(data.schema) }
  updateFlowPanel()
}

async function openFlow(name: string) {
  await loadFlow(name)
  await panel.reveal()
  return flow && { schema: flow.data.schema, file: flow.data.file, flows: flow.data.flows.map((p) => p.title) }
}

function closeFlow() {
  if (!flow) return
  flow = undefined
  void panel.setFlow(null)
}

// Plays one flow of the open schema page as a walkthrough: the same paged
// steps, diagram and question box. Ending it returns to the schema page.
async function playFlow(part: number, index = 0) {
  if (!flow) return
  const { data } = flow
  const p = data.flows[part]
  if (!p) return
  const own = p.diagram ?? data.diagram
  if (own) checkDiagram(own, p.steps)
  const source = own ? { spec: own } : await fromMap(maps.folderOfSaved(data.file), p.steps)
  const drawing = flowDiagram(source.spec, p.steps)
  const steps: Step[] = p.steps.map((s) => ({
    path: s.path,
    startLine: s.startLine,
    endLine: s.endLine,
    title: s.title,
    note: s.note,
    color: VERB_COLORS[s.verb],
    focus: s.focus,
    arrows: s.arrows,
    schemas: [data.schema],
    stale: s.stale
  }))
  await startRun(
    {
      title: `${data.schema} · ${p.title}`,
      description: p.description,
      ...source,
      diagram: drawing?.skeleton,
      schemas: [{ name: data.schema, description: data.description, path: data.path }],
      steps,
      flowOf: { data, part, badges: drawing?.badges ?? [] }
    },
    index
  )
}

function updateFlowPanel() {
  if (!flow) return void panel.setFlow(null)
  const { data, schema, tours } = flow
  // Which steps set each field, and which use it, across every flow.
  const sets = (s: flows.FlowStep) => s.verb === 'create' || s.verb === 'change'
  const bare = (n: string) => n.replace(/\?$/, '')
  const stepsWith = (name: string, set: boolean) =>
    data.flows.flatMap((p, pi) => p.steps.flatMap((s, i) => (sets(s) === set && s.fields?.some((f) => bare(f) === bare(name)) ? [{ part: pi, step: i }] : [])))
  void panel.setFlow({
    schema: data.schema,
    description: data.description,
    example: data.example,
    found: schema.found,
    location: schema.found ? `${vscode.workspace.asRelativePath(schema.uri)}:${schema.startLine}` : `${vscode.workspace.asRelativePath(schema.uri)} (not found)`,
    parts: data.flows.map((p) => ({ title: p.title, kind: p.kind, description: p.description, steps: p.steps.map((s) => s.title) })),
    fields: schema.fields.map((f) => ({ ...f, set: stepsWith(f.name, true), used: stepsWith(f.name, false) })),
    walkthroughs: tours
  })
}

// Indexes of the paragraphs in the new note that the old note didn't have.
function newParagraphs(oldNote: string, note: string): number[] {
  if (oldNote === note) return []
  const old = new Set(paragraphs(oldNote).map((p) => p.trim()))
  return paragraphs(note).flatMap((p, i) => (old.has(p.trim()) ? [] : [i]))
}

// Throws if the diagram is broken, or lacks a box or arrow a step names.
function checkDiagram(spec: ArchitectureSpec | undefined, steps: Refs[]) {
  if (!spec) {
    if (steps.some((s) => s.focus?.length || s.arrows?.length)) throw new Error('Steps set focus or arrows, but the project has no system map. Draw it with update_map first')
    return
  }
  const problem = arrowProblem(spec) ?? refProblem(spec, steps)
  if (problem) throw new Error(problem)
}

// What some steps draw on: their part of the folder's map. Ids the map lost
// since they were saved draw nothing, and a broken map means no diagram.
async function fromMap(folder: vscode.Uri, steps: Refs[]): Promise<Pick<Walkthrough, 'folder' | 'map' | 'spec'>> {
  let map: SystemMap | undefined
  try {
    map = await maps.load(folder)
  } catch (e) {
    showError(e)
  }
  return { folder, map, spec: map && subset(map, steps) }
}

// Draws a running walkthrough again, after its steps or the map changed.
function redraw(w: Walkthrough) {
  if (!w.folder) return
  w.spec = w.map && subset(w.map, w.steps)
  if (w.flowOf) {
    const drawing = flowDiagram(w.spec, w.steps)
    w.diagram = drawing?.skeleton
    w.flowOf.badges = drawing?.badges ?? []
  } else w.diagram = w.spec && layout(w.spec)
}

// ---- the system map --------------------------------------------------------

// The map a tool call or command is about: the folder that holds `path`, or
// the one in view.
function mapFolderFor(path?: string): vscode.Uri {
  if (path) return maps.folderOf(resolveUri(path).fsPath)
  const active = vscode.window.activeTextEditor?.document.uri
  const folder = walkthrough?.folder ?? (active && vscode.workspace.getWorkspaceFolder(active)?.uri) ?? mapFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri
  if (!folder) throw new Error('Open a folder to see its system map')
  return folder
}

// The tour being played, as the map lists it.
function runningKey(): string | undefined {
  const w = walkthrough
  if (w?.flowOf) return maps.tourKey(w.flowOf.data.file, w.flowOf.part)
  return w?.file
}

let mapData: { map?: SystemMap; tours: maps.Tour[]; error?: string } = { tours: [] }

async function loadMap(folder: vscode.Uri) {
  const tours = await maps.tours(folder)
  try {
    mapData = { map: await maps.load(folder), tours }
  } catch (e) {
    mapData = { tours, error: e instanceof Error ? e.message : String(e) }
  }
  mapFolder = folder
}

// Opens the map tab with a tour lit up: the one named, or the one running.
async function openMap(folder = mapFolderFor(), tour = runningKey()) {
  await loadMap(folder)
  mapPanel.show(`Map: ${mapData.map?.title ?? maps.empty(folder).title}`)
  updateMap()
  mapPanel.select(mapData.tours.some((t) => t.key === tour) ? tour : undefined)
}

function updateMap() {
  if (!mapFolder || !mapPanel?.open) return
  const key = runningKey()
  const state = mapState(mapData.map, maps.empty(mapFolder).title, mapData.tours)
  mapPanel.update({ ...state, error: mapData.error, running: key && walkthrough ? { key, step: walkthrough.index } : undefined })
}

// Reads the map again after a file in .clairvoyant changed.
async function refreshMap() {
  if (mapFolder && mapPanel.open) await loadMap(mapFolder)
  const folders = vscode.workspace.workspaceFolders ?? []
  const found = await Promise.all(folders.map((f) => maps.load(f.uri).catch(() => undefined)))
  panel.setMap(found.some(Boolean) ? { boxes: found.reduce((n, m) => n + (m ? boxesOf(m).length : 0), 0), arrows: found.reduce((n, m) => n + (m?.arrows?.length ?? 0), 0) } : undefined)
  const w = walkthrough
  if (w?.folder) {
    // A map that can't be read right now leaves the drawing as it is.
    const map = await maps.load(w.folder).catch(() => w.map)
    if (walkthrough === w) {
      w.map = map
      redraw(w)
    }
  }
  updatePanel()
}

async function playTour(file: string, part: number | undefined, step: number) {
  if (part === undefined) return void (await playSaved(file, step))
  await loadFlow(file)
  await playFlow(part, step)
}

// Opens the file or folder a box's code is in. Paths are the project's own.
async function openMapPath(path: string) {
  if (!mapFolder) return
  const uri = isAbsolute(path) ? vscode.Uri.file(path) : vscode.Uri.joinPath(mapFolder, path)
  if (!vscode.workspace.getWorkspaceFolder(uri)) throw new Error(`${path} is outside this project`)
  const stat = await vscode.workspace.fs.stat(uri)
  if (stat.type & vscode.FileType.Directory) await vscode.commands.executeCommand('revealInExplorer', uri)
  else await show(uri.fsPath)
}

async function adoptSaved() {
  const folder = mapFolder ?? mapFolderFor()
  // A running tour holds the old ids, so it would write them back.
  stopWalkthrough(false)
  const { files, added } = await maps.adoptSaved(folder)
  await openMap(folder)
  vscode.window.setStatusBarMessage(`$(check) Moved ${files} diagram${files === 1 ? '' : 's'} into the map, adding ${added.length} pieces`, 5000)
}

// Adds diagrams that came with a walkthrough or data flow to the map. Returns
// the new map and how each diagram's ids changed; nothing is saved yet.
async function merged(folder: vscode.Uri, specs: (ArchitectureSpec | undefined)[]) {
  let map = await maps.load(folder)
  const added: string[] = []
  const to = specs.map((spec): Adopted | undefined => {
    if (!spec) return undefined
    const problem = arrowProblem(spec)
    if (problem) throw new Error(problem)
    const got = adopt(map ?? maps.empty(folder), spec)
    map = got.map
    added.push(...got.added)
    return got
  })
  return { map, to, added }
}

// Ids an agent used that the map knows under another name.
function renamesOf(to: (Adopted | undefined)[]) {
  const out: Record<string, string> = {}
  for (const t of to) for (const [a, b] of [...(t?.boxes ?? []), ...(t?.arrows ?? [])]) if (a !== b) out[a] = b
  return Object.keys(out).length ? out : undefined
}

async function startRun(run: Omit<Walkthrough, 'index' | 'threadIds'>, index = 0) {
  stopWalkthrough(false)
  await schemas.setActive(run.schemas ?? [])
  walkthrough = { ...run, index: 0, threadIds: [] }
  await showStep(Math.min(Math.max(index, 0), run.steps.length - 1))
}

// Writes the running walkthrough back to its file, after a step changes.
async function persist() {
  const w = walkthrough
  // A flow of a schema saves back into the schema's flow file.
  if (w?.flowOf) {
    const { data, part } = w.flowOf
    data.flows[part].steps = data.flows[part].steps.map((s, i) => {
      const { path, startLine, endLine, title, note, focus, arrows } = w.steps[i]
      return { ...s, path, startLine, endLine, title, note, focus, arrows, stale: false }
    })
    await flows.save(data)
    return
  }
  if (!w?.file) return
  // Steps not visited yet still carry their saved anchor. Move them to it
  // first, or saving would take a new anchor from lines that have moved.
  for (const s of w.steps) {
    if (!s.anchor) continue
    try {
      Object.assign(s, saved.relocate(await vscode.workspace.openTextDocument(resolveUri(s.path)), s))
    } catch {
      // A missing file keeps its old lines.
    }
    delete s.anchor
  }
  await saved.save(
    w.title,
    w.description,
    w.steps.map((s) => ({ ...s, uri: resolveUri(s.path) })),
    { diagram: w.folder ? undefined : w.spec, schemas: w.schemas, target: vscode.Uri.file(w.file) }
  )
}

interface StepEdit {
  title?: string
  note?: string
  path?: string
  startLine?: number
  endLine?: number
  focus?: string[]
  arrows?: string[]
  schemas?: string[]
  color?: Color
}

// Changes one step of the running walkthrough, shows it again if it is the
// current one, and saves the walkthrough. Returns the names of the fields
// that changed. Throws, changing nothing, if the edit doesn't fit.
async function editStep(index: number, edit: StepEdit): Promise<string[]> {
  if (!walkthrough) throw new Error('No walkthrough is running')
  const w = walkthrough
  const step = w.steps[index]
  if (!step) throw new Error(`There is no step ${index + 1}`)
  const fields = (['title', 'note', 'path', 'startLine', 'endLine', 'focus', 'arrows', 'schemas', 'color'] as const).filter((k) => edit[k] !== undefined)
  if (!fields.length) throw new Error('The edit changes nothing')

  const path = edit.path ? resolveUri(edit.path).fsPath : step.path
  let doc: vscode.TextDocument
  try {
    doc = await vscode.workspace.openTextDocument(resolveUri(path))
  } catch {
    throw new Error(`Can't open ${edit.path ?? path}`)
  }
  const startLine = edit.startLine ?? step.startLine
  const endLine = edit.endLine ?? (edit.startLine && edit.startLine > step.endLine ? edit.startLine : step.endLine)
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > doc.lineCount)
    throw new Error(`Lines ${startLine}-${endLine} don't fit ${vscode.workspace.asRelativePath(doc.uri)}, which has ${doc.lineCount} lines`)
  const whole = w.map ?? w.spec
  if (edit.focus?.length || edit.arrows?.length) {
    if (!whole) throw new Error("This walkthrough has no diagram, so a step can't focus boxes or show arrows")
    const problem = refProblem(whole, [edit])
    if (problem) throw new Error(problem)
  }
  if (edit.schemas) checkSchemas(w.schemas, [edit])
  const oldNote = step.note
  Object.assign(step, {
    path,
    startLine,
    endLine,
    title: edit.title?.trim() || step.title,
    note: edit.note ?? step.note,
    focus: edit.focus ?? step.focus,
    arrows: edit.arrows ?? step.arrows,
    schemas: edit.schemas ?? step.schemas,
    color: edit.color ?? step.color,
    stale: false
  })
  delete step.anchor
  if (edit.focus || edit.arrows) redraw(w)

  const t = threads.get(w.threadIds[index] ?? '')
  if (t) {
    t.uri = doc.uri
    t.range = toRange(doc, step)
    t.title = `Step ${index + 1}/${w.steps.length} · ${step.title}`
    t.comments[0] = { author: 'Claude', body: step.note }
  }
  const tid = w.threadIds[index]
  // Credit the edit to every answer in progress; there is rarely more than one.
  for (const byStep of editsDuring.values()) {
    const set = byStep.get(index) ?? new Set<string>()
    for (const f of fields) set.add(f)
    byStep.set(index, set)
  }
  const prior = lastChange?.index === index ? lastChange : undefined
  lastChange = { index, fields: [...new Set([...(prior?.fields ?? []), ...fields])], oldNote: prior?.oldNote ?? oldNote }
  if (index === w.index) await showStep(index)
  else updatePanel()
  await persist()
  return fields
}

async function playSaved(name: string, index = 0) {
  const { file, walkthrough: w } = await saved.find(name)
  const steps: Step[] = w.steps.map((s) => ({ ...s, path: saved.stepUri(file, s).fsPath, color: s.color as Color | undefined }))
  const defs = (w.schemas ?? []).map((s) => ({ ...s, path: saved.stepUri(file, s).fsPath }))
  checkSchemas(defs, steps)
  if (w.diagram) checkDiagram(w.diagram, steps)
  const source = w.diagram ? { spec: w.diagram } : await fromMap(maps.folderOfSaved(file.fsPath), steps)
  await startRun({ title: w.title, description: w.description, file: file.fsPath, ...source, diagram: source.spec && layout(source.spec), schemas: defs, steps }, index)
  return { ...walkthroughStatus(), file: file.fsPath }
}

async function pickSaved() {
  const all = await saved.list()
  if (!all.length) return void vscode.window.showInformationMessage('No saved walkthroughs in this workspace yet.')
  const pick = await vscode.window.showQuickPick(
    all.map((w) => ({ label: w.title, description: `${w.steps} steps`, detail: w.description, file: w.file })),
    { placeHolder: 'Open a walkthrough' }
  )
  if (pick) await playSaved(pick.file)
}

// The running walkthrough's schemas as the panel shows them: all of them, or
// the ones a step names.
function schemaCards(names?: string[]) {
  return schemas
    .getActive()
    .filter((s) => !names || names.includes(s.name))
    .map(cardOf)
}

function cardOf(s: schemas.ResolvedSchema) {
  return {
    name: s.name,
    description: s.description,
    location: s.found ? `${vscode.workspace.asRelativePath(s.uri)}:${s.startLine}` : `${vscode.workspace.asRelativePath(s.uri)} (not found)`,
    found: s.found,
    fields: s.fields
  }
}

// Throws if a step names a schema the walkthrough doesn't list.
function checkSchemas(defs: schemas.SchemaDef[] | undefined, steps: { schemas?: string[] }[]) {
  const known = new Set((defs ?? []).map((s) => s.name))
  const unknown = [...new Set(steps.flatMap((s) => s.schemas ?? []).filter((n) => !known.has(n)))]
  if (unknown.length) throw new Error(`Unknown schemas: ${unknown.join(', ')}. The walkthrough lists: ${[...known].join(', ') || 'none'}`)
}

// Ending a flow of a schema goes back to the schema's page, unless another
// walkthrough is about to start.
function stopWalkthrough(reopen = true) {
  if (!walkthrough) return
  const from = walkthrough.flowOf
  for (const id of walkthrough.threadIds) if (id) disposeThread(id)
  walkthrough = undefined
  void schemas.unfoldAll().then(() => schemas.setActive([]))
  highlights.delete('walkthrough')
  render()
  for (const item of [statusPrev, statusStep, statusNext]) item.hide()
  void vscode.commands.executeCommand('setContext', 'clairvoyant.walkthroughActive', false)
  updatePanel()
  notify()
  if (reopen && from) void loadFlow(from.data.file).catch(() => undefined)
}

function clearAll() {
  stopWalkthrough(false)
  closeFlow()
  highlights.clear()
  for (const id of [...threads.keys()]) disposeThread(id)
  render()
}

function walkthroughStatus() {
  if (!walkthrough) return null
  const step = walkthrough.steps[walkthrough.index]
  return { walkthrough: walkthrough.title, index: walkthrough.index + 1, total: walkthrough.steps.length, title: step.title, path: step.path }
}

// ---- tools -----------------------------------------------------------------

type Args = Record<string, any>

const handlers: Record<string, (a: Args) => unknown> = {
  async open_file(a) {
    await show(a.path, a.startLine ? { startLine: a.startLine, endLine: a.endLine ?? a.startLine } : undefined)
  },

  async highlight(a) {
    const doc = await vscode.workspace.openTextDocument(resolveUri(a.path))
    const id = newId()
    highlights.set(id, { uri: doc.uri.toString(), ranges: a.ranges, color: a.color ?? 'yellow', note: a.note })
    if (a.reveal !== false) await show(a.path, a.ranges[0])
    render()
    return { highlightId: id }
  },

  clear_highlights(a) {
    if (a.highlightId) highlights.delete(a.highlightId)
    else for (const id of [...highlights.keys()]) if (id !== 'walkthrough') highlights.delete(id)
    render()
  },

  async annotate(a) {
    const range: LineRange = { startLine: a.startLine, endLine: a.endLine }
    const { doc } = await show(a.path, range)
    return { threadId: addThread(doc.uri, toRange(doc, range), a.body, a.title) }
  },

  reply_thread(a) {
    addMessage(getThread(a.threadId), 'Claude', a.body)
  },

  close_thread(a) {
    if (a.threadId) disposeThread(a.threadId)
    else for (const id of [...threads.keys()]) if (!walkthrough?.threadIds.includes(id)) disposeThread(id)
  },

  read_threads(a) {
    const list = [...threads.values()].filter((t) => !a.unreadOnly || t.unread).map(threadInfo)
    for (const t of threads.values()) t.unread = false
    return list
  },

  wait_for_user(a) {
    const timeoutMs = Math.min(Math.max(Number(a.timeoutSeconds ?? 240), 1), 240) * 1000
    const startStep = walkthrough?.index
    const unread = takeUnread()
    if (unread.length) return { replies: unread, walkthrough: walkthroughStatus() }
    return new Promise((resolve) => {
      const done = (timedOut: boolean) => {
        waiters.delete(check)
        clearTimeout(timer)
        updatePanel()
        resolve({ timedOut, replies: takeUnread(), walkthrough: walkthroughStatus() })
      }
      const check = () => {
        if ([...threads.values()].some((t) => t.unread) || walkthrough?.index !== startStep) done(false)
      }
      const timer = setTimeout(() => done(true), timeoutMs)
      waiters.add(check)
      updatePanel()
    })
  },

  async start_walkthrough(a) {
    // Bridges from before saved walkthroughs send no title.
    const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim() : `Walkthrough ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`
    const first = resolveUri(a.steps[0].path)
    const folder = vscode.workspace.getWorkspaceFolder(first)?.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri
    if (!folder) throw new Error('Open a workspace folder to save walkthroughs')
    const { map, to, added } = await merged(folder, [a.diagram])
    const sent = a.steps as Step[]
    const steps = to[0] ? sent.map((s) => renamed(s, to[0]!)) : sent
    checkDiagram(map, steps)
    const defs = ((a.schemas ?? []) as schemas.SchemaDef[]).map((s) => ({ ...s, path: resolveUri(s.path).fsPath }))
    checkSchemas(defs, steps)
    if (added.length) await maps.save(folder, map!)
    const file = await saved.save(
      title,
      a.description,
      steps.map((s) => ({ ...s, uri: resolveUri(s.path) })),
      { schemas: defs }
    )
    const spec = map && subset(map, steps)
    await startRun({ title, description: a.description, file: file.fsPath, folder, map, spec, diagram: spec && layout(spec), schemas: defs, steps })
    return { ...walkthroughStatus(), file: file.fsPath, addedToMap: added.length ? added : undefined, renamed: renamesOf(to) }
  },

  async update_step(a) {
    if (!walkthrough) throw new Error('No walkthrough is running')
    const index = a.step ? a.step - 1 : walkthrough.index
    const changed = await editStep(index, a)
    return { step: index + 1, changed, walkthrough: walkthroughStatus() }
  },

  list_walkthroughs() {
    return saved.list()
  },

  play_walkthrough(a) {
    return playSaved(a.name)
  },

  async go_to_step(a) {
    if (!walkthrough) throw new Error('No walkthrough is running')
    await showStep(a.step - 1)
    return walkthroughStatus()
  },

  end_walkthrough() {
    stopWalkthrough()
  },

  async save_data_flow(a) {
    const parts = ((a.flows ?? []) as flows.FlowPart[]).map((p) => ({ ...p, steps: (p.steps ?? []).map((s) => ({ ...s, endLine: s.endLine ?? s.startLine, path: resolveUri(s.path).fsPath })) }))
    const path = resolveUri(a.path).fsPath
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))?.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri
    if (!folder) throw new Error('Open a workspace folder to save data flows')
    const { map, to, added } = await merged(folder, [a.diagram, ...parts.map((p) => p.diagram)])
    // Check the ids before anything is written.
    const flowsOut = parts.map(({ diagram, ...p }, i) => {
      try {
        const ids = diagram ? to[i + 1] : to[0]
        const steps = ids ? p.steps.map((s) => renamed(s, ids)) : p.steps
        checkDiagram(map, steps)
        return { ...p, steps }
      } catch (e) {
        throw new Error(`"${p.title}": ${e instanceof Error ? e.message : e}`)
      }
    })
    const file = await flows.save({ schema: String(a.schema).trim(), path, description: a.description, example: a.example, flows: flowsOut })
    if (added.length) await maps.save(folder, map!)
    if (a.open !== false) await openFlow(file.fsPath)
    return { schema: a.schema, file: file.fsPath, flows: parts.map((p) => p.title), addedToMap: added.length ? added : undefined, renamed: renamesOf(to) }
  },

  async get_map(a) {
    const folder = mapFolderFor(a.path)
    const map = await maps.load(folder)
    const tours = (await maps.tours(folder)).map((t) => ({ kind: t.kind, title: t.title, steps: t.steps.length, ...(t.own ? { ownDiagram: true } : {}) }))
    if (!map) return { map: null, tours, next: 'This project has no map. Read the code, then draw the whole system with update_map' }
    return { map, tours }
  },

  async update_map(a) {
    const folder = mapFolderFor(a.path)
    const before = await maps.load(folder)
    const map = edit(before ?? maps.empty(folder), { title: a.title, machines: a.machines, arrows: a.arrows, remove: a.remove })
    const file = await maps.save(folder, map)
    // Steps that named something the map no longer has.
    const ids = new Set([...boxesOf(map).map((b) => b.id), ...(map.arrows ?? []).map((x) => x.id)])
    const gone = new Set((before ? [...boxesOf(before).map((b) => b.id), ...(before.arrows ?? []).map((x) => x.id)] : []).filter((id) => !ids.has(id)))
    const broken = (await maps.tours(folder))
      .filter((t) => !t.own)
      .flatMap((t) => t.steps.flatMap((s, i) => ([...(s.focus ?? []), ...(s.arrows ?? [])].some((id) => gone.has(id)) ? [`${t.title}, step ${i + 1}`] : [])))
    await refreshMap()
    if (a.open !== false) await openMap(folder)
    return { file: file.fsPath, boxes: boxesOf(map).length, arrows: map.arrows?.length ?? 0, removed: gone.size ? [...gone] : undefined, stepsThatLostThem: broken.length ? broken : undefined }
  },

  async show_map(a) {
    const folder = mapFolderFor(a.path)
    if (!a.tour) await openMap(folder)
    else {
      const all = await maps.tours(folder)
      const key = String(a.tour).toLowerCase()
      const hit = all.find((t) => t.title.toLowerCase() === key || t.key.toLowerCase() === key) ?? all.find((t) => t.title.toLowerCase().includes(key))
      if (!hit) throw new Error(`No walkthrough or data flow called "${a.tour}". Saved: ${all.map((t) => t.title).join(', ') || 'none'}`)
      await openMap(folder, hit.key)
    }
    return { title: mapData.map?.title, map: !!mapData.map }
  },

  get_ui_map(a) {
    return uiMap.get(a)
  },

  update_ui_map(a) {
    return uiMap.update(a as Parameters<UiMap['update']>[0])
  },

  show_ui_map(a) {
    return uiMap.show(a)
  },

  list_data_flows() {
    return flows.list()
  },

  show_data_flow(a) {
    return openFlow(a.schema)
  },

  get_selection() {
    const editor = vscode.window.activeTextEditor
    if (!editor) return null
    const s = editor.selection
    return {
      path: editor.document.uri.fsPath,
      startLine: s.start.line + 1,
      endLine: s.end.line + 1,
      text: editor.document.getText(s),
      walkthrough: walkthroughStatus()
    }
  },

  open_editors() {
    return vscode.window.tabGroups.all.flatMap((g) =>
      g.tabs.filter((t) => t.input instanceof vscode.TabInputText).map((t) => ({ path: (t.input as vscode.TabInputText).uri.fsPath, active: t.isActive, dirty: t.isDirty }))
    )
  },

  clear_all() {
    clearAll()
  }
}
