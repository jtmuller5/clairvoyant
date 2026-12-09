import * as vscode from 'vscode'
import { relocate } from './walkthroughs'
import { tours as savedTours } from './map'
import { brokenTargets, editUi, iconKey, refsOf, target, uiProblem, walk, type CodeRef, type LiveRef, type UiApp, type UiEdit, type UiElement, type UiState, type UiTour } from './ui-model'
import { UiPanel } from './ui-panel'

// The UI map on disk, .clairvoyant/ui/<app>.json, and its editor tab. Each
// screen is a mockup whose parts link to lines of code. Paths are relative to
// the workspace folder, and each link keeps its first line's text as an anchor.

// The names of the icons the tab can draw, put in by the build.
declare const LUCIDE_ICONS: string
const ICONS = new Set(LUCIDE_ICONS.split(' '))

const DIR = ['.clairvoyant', 'ui']
export const GLOB = '**/.clairvoyant/ui/*.json'

const dirIn = (folder: vscode.Uri) => vscode.Uri.joinPath(folder, ...DIR)
const text = async (uri: vscode.Uri) => Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')

// Throws when a file is broken: drawing the rest would hide screens.
export async function load(folder: vscode.Uri): Promise<UiApp[]> {
  let names: string[]
  try {
    names = (await vscode.workspace.fs.readDirectory(dirIn(folder))).flatMap(([n, t]) => (t === vscode.FileType.File && n.endsWith('.json') ? [n] : []))
  } catch {
    return []
  }
  const out: UiApp[] = []
  for (const name of names.sort()) {
    const file = vscode.Uri.joinPath(dirIn(folder), name)
    let app: UiApp
    try {
      app = JSON.parse(await text(file)) as UiApp
    } catch (e) {
      throw new Error(`${file.fsPath} is not valid JSON: ${e instanceof Error ? e.message : e}`)
    }
    const problem = uiProblem(app) ?? (name === `${app.id}.json` ? undefined : `its id is ${app.id}, so it must be called ${app.id}.json`)
    if (problem) throw new Error(`${file.fsPath} is not a UI map: ${problem}`)
    out.push(app)
  }
  return out
}

// Reads each file once, however many links point into it.
function reader(folder: vscode.Uri) {
  const files = new Map<string, Promise<string[] | undefined>>()
  return (path: string) => {
    let got = files.get(path)
    if (!got) {
      const uri = vscode.Uri.joinPath(folder, path)
      // Unsaved edits count: the lines a click lands on are the editor's.
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
      got = (open ? Promise.resolve(open.getText()) : text(uri)).then(
        (t) => t.split(/\r?\n/),
        () => undefined
      )
      files.set(path, got)
    }
    return got
  }
}

// Moves a link to where its code is now, or says why it can't.
function live(ref: CodeRef, lines: string[] | undefined): LiveRef {
  if (!lines) return { ...ref, lost: 'The file is gone' }
  const at = relocate({ lineCount: lines.length, lineAt: (i) => ({ text: lines[i] }) }, { startLine: ref.startLine, endLine: ref.endLine ?? ref.startLine, anchor: ref.anchor })
  return { ...ref, startLine: at.startLine, endLine: at.endLine, ...(at.stale ? { lost: 'The line it pointed at is gone' } : {}) }
}

async function relive(folder: vscode.Uri, apps: UiApp[]): Promise<UiApp[]> {
  const read = reader(folder)
  const out = structuredClone(apps)
  for (const app of out)
    for (const part of [...(app.layouts ?? []), ...app.screens])
      for (const holder of [part, ...walk(part.body)]) if (holder.code) holder.code = await Promise.all(holder.code.map(async (c) => live(c, await read(c.path))))
  return out
}

// Gives every new link its anchor. Throws when a link points at nothing.
async function anchored(folder: vscode.Uri, app: UiApp) {
  const read = reader(folder)
  const wrong: string[] = []
  for (const ref of refsOf(app)) {
    if (ref.anchor) continue
    const lines = await read(ref.path)
    const line = lines?.[ref.startLine - 1]?.trim()
    if (!lines) wrong.push(`${ref.path} does not exist`)
    else if (line === undefined) wrong.push(`${ref.path} has ${lines.length} lines, so there is no line ${ref.startLine}`)
    else if (!line) wrong.push(`${ref.path}:${ref.startLine} is blank`)
    else ref.anchor = line
    if (lines && ref.endLine && ref.endLine > lines.length) ref.endLine = lines.length
  }
  if (wrong.length) throw new Error(`Nothing was saved. These code links point at nothing:\n${[...new Set(wrong)].slice(0, 20).join('\n')}`)
}

// The files that match an app's pages and that none of its parts link to.
async function undrawn(folder: vscode.Uri, app: UiApp): Promise<string[]> {
  const find = async (globs: string[] | undefined) => {
    const found = await Promise.all((globs ?? []).map((g) => vscode.workspace.findFiles(new vscode.RelativePattern(folder, g), '**/node_modules/**')))
    const root = folder.path.replace(/\/?$/, '/')
    return new Set(found.flat().map((u) => u.path.slice(root.length)))
  }
  const [all, skip] = await Promise.all([find(app.pages), find(app.ignore)])
  for (const ref of refsOf(app)) skip.add(ref.path)
  return [...all].filter((p) => !skip.has(p)).sort()
}

interface Host {
  folderFor(path?: string): vscode.Uri
  play(file: string, part: number | undefined, step: number): void
  // The counts the side panel shows.
  counted(ui: { apps: number; screens: number; undrawn: number } | undefined): void
  error(e: unknown): void
}

export class UiMap {
  private readonly panel: UiPanel
  private readonly flash: vscode.TextEditorDecorationType
  private folder: vscode.Uri | undefined
  private here: UiState['here']
  private unflash: NodeJS.Timeout | undefined
  private pageWatchers: vscode.Disposable[] = []
  private watched = ''
  private soon: NodeJS.Timeout | undefined
  // Edits run one at a time, so two calls can't overwrite each other.
  private editing: Promise<unknown> = Promise.resolve()

  constructor(
    context: vscode.ExtensionContext,
    private readonly host: Host
  ) {
    this.panel = new UiPanel(context.extensionUri, {
      jump: (ref) => void this.jump(ref).catch(host.error),
      play: host.play,
      copy: (what) => void vscode.env.clipboard.writeText(what).then(() => vscode.window.setStatusBarMessage('$(check) Copied. Paste it to your agent', 4000)),
      closed: () => (this.folder = undefined)
    })
    this.flash = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
      borderColor: new vscode.ThemeColor('focusBorder'),
      borderStyle: 'solid',
      borderWidth: '0 0 0 3px'
    })
    const watcher = vscode.workspace.createFileSystemWatcher(GLOB)
    const refresh = () => this.refreshSoon()
    watcher.onDidCreate(refresh)
    watcher.onDidChange(refresh)
    watcher.onDidDelete(refresh)
    context.subscriptions.push(
      watcher,
      this.flash,
      { dispose: () => this.pageWatchers.forEach((w) => w.dispose()) },
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
      // A saved file may have moved the lines that links point at.
      vscode.workspace.onDidSaveTextDocument(() => this.panel.open && refresh()),
      vscode.window.onDidChangeActiveTextEditor(() => this.follow()),
      vscode.window.onDidChangeTextEditorSelection(() => this.follow())
    )
    refresh()
  }

  // Opens the tab, on one screen if it is named, or else on the screen the
  // cursor is in.
  async open(folder = this.host.folderFor(), screen?: { app: string; screen: string }) {
    this.follow(folder)
    const state = await this.state(folder)
    const at = screen ?? screenAt(state)
    this.folder = folder
    this.panel.show(`UI: ${state.title}`)
    this.panel.update({ ...state, select: at && { ...at, at: Date.now() } })
  }

  async get(a: { path?: string; app?: string; screens?: string[] }) {
    const folder = this.host.folderFor(a.path)
    const apps = await load(folder)
    if (!apps.length) return { apps: [], next: 'This project has no UI map. Read its routes and pages, then draw each screen with update_ui_map' }
    if (a.app && !apps.some((x) => x.id === a.app)) throw new Error(`No app called ${a.app}. Apps: ${apps.map((x) => x.id).join(', ')}`)
    const now = await relive(folder, apps)
    const lost = now.flatMap((app) => [...app.screens, ...(app.layouts ?? [])].flatMap((s) => lostIn(s).map((r) => `${app.id}/${s.id}: ${r.path}:${r.startLine}. ${r.lost}`)))
    const wanted = now.filter((x) => !a.app || x.id === a.app)
    return {
      apps: await Promise.all(
        wanted.map(async (app) => ({
          ...app,
          layouts: app.layouts?.map((l) => (a.screens?.includes(l.id) ? l : { id: l.id, title: l.title })),
          screens: app.screens.map((s) => (a.screens?.includes(s.id) ? s : { id: s.id, title: s.title, route: s.route, group: s.group, layout: s.layout, path: s.code[0].path })),
          notDrawn: await undrawn(folder, app)
        }))
      ),
      lostCode: lost.length ? lost : undefined,
      leadNowhere: some(brokenTargets(now))
    }
  }

  update(a: UiEdit & { path?: string; open?: boolean }) {
    const run = this.editing.then(() => this.edit(a))
    this.editing = run.catch(() => undefined)
    return run
  }

  private async edit(a: UiEdit & { path?: string; open?: boolean }) {
    const folder = this.host.folderFor(a.path)
    const apps = await load(folder)
    for (const part of [...(a.app.layouts ?? []), ...(a.screens ?? [])]) fresh(part)
    const app = editUi(
      apps.find((x) => x.id === a.app?.id),
      { app: a.app, screens: a.screens, remove: a.remove }
    )
    await anchored(folder, app)
    const file = vscode.Uri.joinPath(dirIn(folder), `${app.id}.json`)
    await vscode.workspace.fs.createDirectory(dirIn(folder))
    await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(app, null, 1) + '\n'))
    const all = [...apps.filter((x) => x.id !== app.id), app]
    if (a.open !== false) {
      const only = a.screens?.length === 1 ? { app: app.id, screen: a.screens[0].id } : undefined
      await this.open(folder, only)
    }
    const linked = (els: UiApp['screens'][number]) => [...walk(els.body)].filter((e) => e.code?.length).length
    const bare = app.screens.filter((s) => a.screens?.some((x) => x.id === s.id) && s.body.length && !linked(s)).map((s) => s.id)
    const icons = new Set([...(app.layouts ?? []), ...app.screens].flatMap((p) => [...walk(p.body)].flatMap((e) => (e.icon && !ICONS.has(iconKey(e.icon)) ? [e.icon] : []))))
    return {
      file: file.fsPath,
      screens: app.screens.length,
      notDrawn: some(await undrawn(folder, app)),
      leadNowhere: some(brokenTargets(all)),
      screensWithNoLinkedParts: some(bare),
      unknownIcons: some([...icons])
    }
  }

  async show(a: { path?: string; screen?: string }) {
    const folder = this.host.folderFor(a.path)
    const apps = await load(folder)
    const key = a.screen?.toLowerCase()
    const all = apps.flatMap((x) => x.screens.map((s) => ({ app: x.id, screen: s.id, title: s.title, route: s.route })))
    const hit = key ? (all.find((s) => [s.screen, `${s.app}/${s.screen}`, s.title, s.route].some((v) => v?.toLowerCase() === key)) ?? all.find((s) => s.title.toLowerCase().includes(key))) : undefined
    if (key && !hit) throw new Error(`No screen called "${a.screen}". Screens: ${all.map((s) => `${s.app}/${s.screen}`).join(', ') || 'none'}`)
    await this.open(folder, hit)
    return { screens: all.length, showing: hit && `${hit.app}/${hit.screen}` }
  }

  private async state(folder: vscode.Uri): Promise<UiState> {
    const title = vscode.workspace.getWorkspaceFolder(folder)?.name ?? 'UI'
    const tours: UiTour[] = (await savedTours(folder)).map((t) => ({
      file: t.file,
      part: t.part,
      title: t.title,
      steps: t.steps.map(({ title, path, startLine, endLine }) => ({ title, path, startLine, endLine }))
    }))
    try {
      const apps = await relive(folder, await load(folder))
      const missing = await Promise.all(apps.map(async (app) => ({ app: app.id, paths: await undrawn(folder, app) })))
      return { title, apps, undrawn: missing.filter((m) => m.paths.length), tours, here: this.here }
    } catch (e) {
      return { title, apps: [], undrawn: [], tours, error: e instanceof Error ? e.message : String(e) }
    }
  }

  private refreshSoon() {
    clearTimeout(this.soon)
    this.soon = setTimeout(() => void this.refresh().catch(this.host.error), 250)
  }

  private async refresh() {
    if (this.folder && this.panel.open) this.panel.update(await this.state(this.folder))
    const counts = { apps: 0, screens: 0, undrawn: 0 }
    const globs: [vscode.Uri, string][] = []
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      // A broken file is reported by the tab.
      for (const app of await load(f.uri).catch(() => [])) {
        counts.apps++
        counts.screens += app.screens.length
        counts.undrawn += (await undrawn(f.uri, app)).length
        for (const g of app.pages ?? []) globs.push([f.uri, g])
      }
    }
    this.host.counted(counts.apps ? counts : undefined)
    // Notice pages that are added or removed outside the editor.
    const key = JSON.stringify(globs.map(([f, g]) => [f.toString(), g]))
    if (key === this.watched) return
    this.watched = key
    this.pageWatchers.forEach((w) => w.dispose())
    this.pageWatchers = globs.map(([f, g]) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(f, g), false, true, false)
      w.onDidCreate(() => this.refreshSoon())
      w.onDidDelete(() => this.refreshSoon())
      return w
    })
  }

  // Keeps the tab's "you are here" on the cursor.
  private follow(folder = this.folder) {
    const editor = vscode.window.activeTextEditor
    if (!folder || !editor || editor.document.uri.scheme !== 'file') return
    const root = folder.path.replace(/\/?$/, '/')
    const { path } = editor.document.uri
    const next = path.startsWith(root) ? { path: path.slice(root.length), line: editor.selection.active.line + 1 } : undefined
    if (next?.path === this.here?.path && next?.line === this.here?.line) return
    this.here = next
    this.panel.here(next)
  }

  // Opens a link's code next to the map, so the map stays in view.
  private async jump(ref: CodeRef) {
    if (!this.folder) return
    const uri = vscode.Uri.joinPath(this.folder, ref.path)
    if (!uri.path.startsWith(this.folder.path.replace(/\/?$/, '/'))) throw new Error(`${ref.path} is outside this project`)
    const doc = await vscode.workspace.openTextDocument(uri)
    const at = relocate(doc, { startLine: ref.startLine, endLine: ref.endLine ?? ref.startLine, anchor: ref.anchor })
    const last = doc.lineCount - 1
    const start = Math.min(at.startLine - 1, last)
    const range = new vscode.Range(start, 0, Math.min(Math.max(at.endLine - 1, start), last), 0)
    const mine = this.panel.column
    const other = vscode.window.tabGroups.all.find((g) => g.viewColumn !== mine)
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: other?.viewColumn ?? vscode.ViewColumn.Beside, preview: true })
    editor.selection = new vscode.Selection(range.start, range.start)
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    editor.setDecorations(this.flash, [range])
    clearTimeout(this.unflash)
    this.unflash = setTimeout(() => vscode.window.visibleTextEditors.forEach((e) => e.setDecorations(this.flash, [])), 4000)
    if (at.stale) vscode.window.setStatusBarMessage(`$(warning) The line this linked to is gone from ${ref.path}`, 6000)
  }
}

const some = <T>(list: T[]) => (list.length ? list : undefined)

const lostIn = (part: { code?: CodeRef[]; body: UiApp['screens'][number]['body'] }) =>
  [...(part.code ?? []), ...[...walk(part.body)].flatMap((e) => e.code ?? [])].filter((r): r is LiveRef & { lost: string } => !!(r as LiveRef).lost)

// Links sent by an agent get their anchors from the lines they name, whatever
// they were when the agent read them. One read as lost must be pointed again,
// or it would anchor to whatever is on its old line now.
function fresh(part: { id: string; code?: CodeRef[]; body?: UiElement[] }) {
  const bodies = Array.isArray(part.body) ? [...walk(part.body)].flatMap((e) => (Array.isArray(e?.code) ? e.code : [])) : []
  for (const ref of [...(part.code ?? []), ...bodies] as LiveRef[]) {
    if (ref?.lost) throw new Error(`${part.id}: the link to ${ref.path}:${ref.startLine} lost its code. Point it at the code again, without "lost" and "anchor", or leave it out`)
    if (ref) delete ref.anchor
  }
}

// The screen the cursor is in: one whose linked lines hold it, or else one
// whose own file it is.
function screenAt(state: UiState): { app: string; screen: string } | undefined {
  const { here } = state
  if (!here) return
  const all = state.apps.flatMap((a) => a.screens.map((s) => ({ app: a.id, s })))
  const holds = (c: CodeRef) => c.path === here.path && c.startLine <= here.line && here.line <= (c.endLine ?? c.startLine)
  const hit = all.find(({ s }) => [...walk(s.body)].some((e) => e.code?.some(holds))) ?? all.find(({ s }) => s.code.some(holds)) ?? all.find(({ s }) => s.code.some((c) => c.path === here.path))
  return hit && target(state.apps, hit.app, hit.s.id)
}
