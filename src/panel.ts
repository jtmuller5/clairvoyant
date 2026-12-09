import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WalkthroughSummary } from './walkthroughs'
import type { FlowSummary } from './flows'

// The walkthrough panel in the secondary side bar. It shows the current step's
// note and the conversation about that step, so the editor keeps only the highlight.

export interface PanelMessage {
  author: 'Claude' | 'You'
  body: string
}

export interface PanelState {
  walkthrough: string
  stale: boolean
  index: number
  total: number
  title: string
  location: string
  note: string
  messages: PanelMessage[]
  listening: boolean
  answering: boolean
  // What Claude last changed on this step, and which note paragraphs are new.
  changed?: { fields: string[]; newParagraphs: number[] }
  // An Excalidraw skeleton, the ids of the boxes this step focuses, the arrow
  // elements it shows and the boxes those arrows join.
  diagram?: { elements: unknown[]; focus: string[]; arrows: string[]; ends: string[]; trail?: string[]; lit?: string[] }
  // Set when the walkthrough is one flow of a schema: the step's verb, who
  // does it, the fields it touches, and where ending it leads.
  verb?: string
  actor?: string
  fields?: string[]
  back?: string
  steps: string[]
  // Cards for the schemas this step uses, and for all of the walkthrough's.
  schemas: SchemaCard[]
  allSchemas: SchemaCard[]
}

export interface SchemaCard {
  name: string
  description?: string
  location: string
  found: boolean
  fields: { name: string; type?: string; note?: string }[]
}

// A schema's page: an example, its flows and who sets and uses each field.
// Each flow plays as a walkthrough.
export interface FlowView {
  schema: string
  description?: string
  // One real object of this shape.
  example?: string
  found: boolean
  location: string
  // The lifecycle, then each way the schema is read or changed.
  parts: { title: string; kind: string; description?: string; steps: string[] }[]
  // The schema's fields, with the steps (0-based flow and step) that set and use each.
  fields: { name: string; type?: string; note?: string; set: { part: number; step: number }[]; used: { part: number; step: number }[] }[]
  // Saved walkthroughs that list this schema, and the 0-based steps that use it.
  walkthroughs: { file: string; title: string; total: number; steps: number[] }[]
}

export interface PanelEvents {
  go(index: number): void
  ask(text: string): void
  reveal(): void
  stop(): void
  play(file: string, index?: number): void
  openSchema(name: string): void
  openFlow(name: string): void
  closeFlow(): void
  playFlow(part: number, index?: number): void
  flowSchema(): void
  openMap(): void
  openUi(): void
}

export const VIEW_ID = 'clairvoyant.walkthrough'

export class WalkthroughPanel implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined
  private state: PanelState | null = null
  private saved: WalkthroughSummary[] = []
  private flows: FlowSummary[] = []
  private flow: FlowView | null = null
  private map: { boxes: number; arrows: number } | undefined
  private ui: { apps: number; screens: number; undrawn: number } | undefined
  private seq = 0

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly events: PanelEvents
  ) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    const nonce = randomBytes(16).toString('hex')
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')
    view.webview.options = { enableScripts: true, localResourceRoots: [assets] }
    view.webview.html = html(view.webview.cspSource, nonce, {
      script: view.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'diagram.js')).toString(),
      font: view.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'Excalifont.woff2')).toString(),
      base: view.webview.asWebviewUri(assets).toString() + '/'
    })
    view.webview.onDidReceiveMessage((m: { type: string; index?: number; text?: string; file?: string; data?: string; name?: string; part?: number }) => {
      if (m.type === 'ready') void this.post()
      else if (m.type === 'go' && typeof m.index === 'number') this.events.go(m.index)
      else if (m.type === 'ask' && m.text?.trim()) this.events.ask(m.text.trim())
      else if (m.type === 'reveal') this.events.reveal()
      else if (m.type === 'stop') this.events.stop()
      else if (m.type === 'play' && m.file) this.events.play(m.file, m.index)
      else if (m.type === 'copyImage' && m.data) void copyPng(m.data)
      else if (m.type === 'openSchema' && m.name) this.events.openSchema(m.name)
      else if (m.type === 'openFlow' && m.name) this.events.openFlow(m.name)
      else if (m.type === 'closeFlow') this.events.closeFlow()
      else if (m.type === 'playFlow' && typeof m.part === 'number') this.events.playFlow(m.part, m.index)
      else if (m.type === 'flowSchema') this.events.flowSchema()
      else if (m.type === 'openMap') this.events.openMap()
      else if (m.type === 'openUi') this.events.openUi()
    })
    const config = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('terminal.integrated.fontSize') || e.affectsConfiguration('editor.fontSize') || e.affectsConfiguration('clairvoyant.zoomDiagram')) void this.post()
    })
    view.onDidDispose(() => {
      config.dispose()
      this.view = undefined
    })
  }

  async setSaved(list: WalkthroughSummary[]) {
    this.saved = list
    await this.post()
  }

  async setFlows(list: FlowSummary[]) {
    this.flows = list
    await this.post()
  }

  // The size of the project's system map, if it has one. Callers update the
  // panel afterwards.
  setMap(map: { boxes: number; arrows: number } | undefined) {
    this.map = map
  }

  // The size of the project's UI map, if it has one.
  async setUi(ui: { apps: number; screens: number; undrawn: number } | undefined) {
    this.ui = ui
    await this.post()
  }

  // The open data flow. While one is open it covers the walkthrough.
  async setFlow(flow: FlowView | null) {
    this.flow = flow
    await this.post()
  }

  async update(state: PanelState | null) {
    this.state = state
    await this.post()
  }

  // Opening the view the first time takes focus, so callers do this before
  // showing the step's file.
  async reveal() {
    if (this.view) this.view.show(true)
    else await vscode.commands.executeCommand(`${VIEW_ID}.focus`)
  }

  private async post() {
    if (!this.view) return
    const s = this.state
    // Markdown renders asynchronously, so a slow older post must not land
    // after a newer one while an answer streams in.
    const seq = ++this.seq
    const flow = this.flow
    let state: unknown = null
    if (s) {
      const messages = await Promise.all(s.messages.map(async (m) => ({ author: m.author, html: m.body ? await markdown(m.body) : '' })))
      // Changed paragraphs render one by one, so the page can mark them.
      const fresh = s.changed?.newParagraphs ?? []
      const note = fresh.length
        ? (await Promise.all(paragraphs(s.note).map(async (p, i) => `<div class="para${fresh.includes(i) ? ' new' : ''}">${await markdown(p)}</div>`))).join('')
        : await markdown(s.note)
      state = { ...s, note, messages }
    }
    if (seq !== this.seq || !this.view) return
    void this.view.webview.postMessage({ type: 'state', saved: this.saved, flows: this.flows, flow, map: this.map, ui: this.ui, fontSize: fontSize(), zoom: zoomDiagram(), state })
  }
}

// Splits Markdown into paragraphs at blank lines, keeping fenced code whole.
export function paragraphs(md: string): string[] {
  const out: string[] = []
  let cur: string[] = []
  let fence = false
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence
    if (!fence && !line.trim()) {
      if (cur.length) out.push(cur.join('\n'))
      cur = []
    } else cur.push(line)
  }
  if (cur.length) out.push(cur.join('\n'))
  return out
}

// The webview's own clipboard can refuse images, so the page falls back to
// sending the PNG here. VS Code's clipboard API is text only, so this uses
// macOS directly.
async function copyPng(base64: string) {
  if (process.platform !== 'darwin') {
    void vscode.window.showWarningMessage('Copying the diagram needs the webview clipboard, which refused it.')
    return
  }
  const file = join(tmpdir(), `clairvoyant-diagram-${process.pid}.png`)
  await writeFile(file, Buffer.from(base64, 'base64'))
  execFile('osascript', ['-e', `set the clipboard to (read (POSIX file "${file}") as «class PNGf»)`], (err) => {
    if (err) void vscode.window.showErrorMessage(`Couldn't copy the diagram: ${err.message}`)
    else vscode.window.setStatusBarMessage('$(check) Diagram copied', 3000)
  })
}

const zoomDiagram = () => vscode.workspace.getConfiguration('clairvoyant').get<boolean>('zoomDiagram', true)

// The panel reads at the terminal's size. The terminal falls back to the
// editor's size when its own is unset, so the panel does the same.
function fontSize(): number {
  const size = vscode.workspace.getConfiguration('terminal.integrated').get<number>('fontSize')
  return size && size > 0 ? size : (vscode.workspace.getConfiguration('editor').get<number>('fontSize') ?? 13)
}

// The built-in Markdown extension renders with VS Code's own styling rules.
// The webview's CSP blocks scripts, so its output can't run code.
async function markdown(text: string): Promise<string> {
  try {
    const out = await vscode.commands.executeCommand<string>('markdown.api.render', text)
    if (typeof out === 'string') return out
  } catch {
    // fall through
  }
  return `<p style="white-space:pre-wrap">${text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`
}

function html(cspSource: string, nonce: string, assets: { script: string; font: string; base: string }) {
  return /* html */ `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} https: data:; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; connect-src ${cspSource}; script-src 'nonce-${nonce}';">
<style>
  /* Always keep room for the scroll bar, so a step that scrolls and one that
     doesn't lay out at the same width. The body's right padding is smaller
     by the scroll bar's width to keep the two sides even. */
  html { scrollbar-gutter: stable; }
  body { padding: 0 2px 12px 12px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .empty { opacity: .7; margin-top: 16px; line-height: 1.5; }
  header { position: sticky; top: 0; background: var(--vscode-sideBar-background); padding: 10px 0 8px; border-bottom: 1px solid var(--vscode-panel-border); z-index: 1; }
  h2 { margin: 2px 0 2px; font-size: 1.15em; font-weight: 600; }
  h2 .count { margin-right: 6px; font-weight: 400; opacity: .6; font-variant-numeric: tabular-nums; }
  .loc-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
  .loc { font-family: var(--vscode-editor-font-family); font-size: .9em; color: var(--vscode-textLink-foreground); cursor: pointer; overflow-wrap: anywhere; }
  .loc:hover { text-decoration: underline; }
  .top { display: flex; align-items: center; gap: 2px; }
  .top .tour { flex: 1; min-width: 0; }
  .icon { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border-radius: 4px; color: var(--vscode-icon-foreground, var(--vscode-foreground)); background: transparent; }
  .icon:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  .icon.on, .icon.on:hover:not(:disabled) { color: var(--vscode-inputOption-activeForeground, var(--vscode-foreground)); background: var(--vscode-inputOption-activeBackground, var(--vscode-toolbar-activeBackground)); outline: 1px solid var(--vscode-inputOption-activeBorder, transparent); outline-offset: -1px; }
  .icon svg { width: 16px; height: 16px; fill: currentColor; }
  button { font: inherit; border: none; border-radius: 2px; padding: 4px 10px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: .4; cursor: default; }
  .note { line-height: 1.55; }
  .note code, .msg code { font-family: var(--vscode-editor-font-family); font-size: .92em; background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .note pre, .msg pre { background: var(--vscode-textCodeBlock-background); padding: 8px; overflow-x: auto; border-radius: 3px; }
  .note pre code, .msg pre code { background: none; padding: 0; }
  .msgs { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
  .msg { padding: 6px 10px; border-radius: 4px; line-height: 1.5; border-left: 3px solid var(--vscode-textLink-foreground); color: var(--vscode-foreground); background: color-mix(in srgb, var(--vscode-textLink-foreground) 8%, transparent); }
  .msg.you { border-left-color: var(--vscode-descriptionForeground); background: transparent; }
  .msg .who { font-size: .8em; font-weight: 600; opacity: .8; }
  .msg p:first-of-type { margin-top: 2px; } .msg p:last-child { margin-bottom: 2px; }
  form { margin-top: 12px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; resize: vertical; font: inherit; padding: 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
  .hint { font-size: .8em; opacity: .7; margin-top: 4px; }
  .tour { font-size: .8em; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stale { font-size: .9em; margin: 8px 0 0; color: var(--vscode-editorWarning-foreground); }
  h3 { font-size: .8em; text-transform: uppercase; letter-spacing: .04em; opacity: .7; margin: 16px 0 6px; font-weight: 600; }
  .saved { list-style: none; margin: 0; padding: 0; }
  .saved li { padding: 6px 8px; margin: 0 -8px; border-radius: 3px; cursor: pointer; }
  .saved li:hover { background: var(--vscode-list-hoverBackground); }
  .saved .name { font-weight: 600; }
  .saved .meta { font-size: .85em; opacity: .7; margin-top: 2px; line-height: 1.4; }
  @font-face { font-family: 'Excalifont'; src: url('${assets.font}') format('woff2'); }
  .diagram-wrap { position: relative; margin: 10px 0 4px; }
  .diagram { border-radius: 6px; overflow: hidden; background: #fff; }
  .diagram-wrap .copy { position: absolute; top: 6px; right: 6px; opacity: 0; transition: opacity .15s; color: #343a40; background: rgba(255,255,255,.9); }
  .diagram-wrap:hover .copy, .diagram-wrap .copy:focus-visible { opacity: 1; }
  .diagram-wrap .copy:hover { background: #e9ecef; }
  .diagram-wrap .zoom { right: 32px; }
  /* The page script sets the SVG's height: at most half the panel. */
  .diagram svg { display: block; }
  .example { margin: 8px 0 0; padding: 6px 8px; overflow-x: auto; border-radius: 4px; font-family: var(--vscode-editor-font-family); font-size: .88em; line-height: 1.4; background: var(--vscode-textCodeBlock-background); }
  .verb { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 3px; font-size: .7em; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; vertical-align: middle; color: rgb(var(--c)); background: rgba(var(--c), .16); }
  .v-create { --c: 60,200,90; } .v-store { --c: 215,165,0; } .v-change { --c: 170,90,255; } .v-read { --c: 70,140,255; } .v-delete { --c: 240,70,70; }
  .actor { font-size: .85em; opacity: .7; }
  .letter { margin-right: 6px; font-weight: 600; opacity: .6; }
  .ploc { font-family: var(--vscode-editor-font-family); font-size: .85em; color: var(--vscode-textLink-foreground); overflow-wrap: anywhere; }
  .pstale { font-size: .85em; color: var(--vscode-editorWarning-foreground); }
  .pnote { line-height: 1.5; } .pnote p { margin: 3px 0 2px; }
  .pnote code { font-family: var(--vscode-editor-font-family); font-size: .92em; background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .chips { margin: 2px 0; } .chips code { margin-right: 4px; font-family: var(--vscode-editor-font-family); font-size: .85em; background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .ftable { width: 100%; border-collapse: collapse; margin-top: 14px; }
  .ftable th { text-align: left; font-size: .78em; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; opacity: .6; padding: 2px 8px 2px 0; }
  .ftable td { padding: 3px 8px 3px 0; vertical-align: top; line-height: 1.4; border-top: 1px solid color-mix(in srgb, var(--vscode-panel-border) 60%, transparent); }
  .ftable .fnote2 { display: block; font-size: .88em; opacity: .75; }
  .ftable .nums { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .ftable .nums span { cursor: pointer; color: var(--vscode-textLink-foreground); }
  .ftable .nums span:hover { text-decoration: underline; }
  .none { margin: 6px 0 0; opacity: .6; font-size: .9em; }
  .changed { padding: 0 6px; border-radius: 8px; font-size: .8em; color: #1a1a1a; background: #ffc800; font-weight: 600; }
  .para.new { margin: 0 -8px; padding: 0 8px 0 6px; border-left: 2px solid #ffc800; background: rgba(255,200,0,.10); border-radius: 2px; }
  .para.new > :first-child { margin-top: 0; padding-top: 6px; } .para.new > :last-child { padding-bottom: 6px; }
  .schemas { display: flex; flex-direction: column; gap: 6px; margin: 10px 0 4px; }
  .schemas.all { padding-bottom: 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  .schema { border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
  .schema summary { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 8px; padding: 4px 8px; cursor: pointer; list-style: none; }
  .schema summary::-webkit-details-marker { display: none; }
  .schema summary::before { content: '›'; opacity: .6; width: .6em; }
  .schema[open] summary::before { content: '⌄'; }
  .sname { font-family: var(--vscode-editor-font-family); font-weight: 600; color: var(--vscode-textLink-foreground); }
  .sname:hover { text-decoration: underline; }
  .sloc { font-size: .8em; opacity: .65; overflow-wrap: anywhere; }
  .sdesc { padding: 0 8px 4px; line-height: 1.45; opacity: .9; }
  .schema table { width: 100%; border-collapse: collapse; border-top: 1px solid var(--vscode-panel-border); }
  .schema td { padding: 2px 8px; vertical-align: top; line-height: 1.4; overflow-wrap: anywhere; }
  .schema tr + tr td { border-top: 1px solid color-mix(in srgb, var(--vscode-panel-border) 50%, transparent); }
  .fname, .ftype { font-family: var(--vscode-editor-font-family); font-size: .92em; }
  .fname { white-space: nowrap; }
  .fname, .ftype { overflow-wrap: normal; }
  .ftype { opacity: .75; }
  .fnote { width: 55%; }
  .fnote:empty { width: 0; padding: 0; }
  .fnote { font-size: .9em; opacity: .85; }
  .steps { margin: 8px 0 4px; padding-left: 2.2em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 8px; }
  .steps li { padding: 3px 6px; margin-left: -6px; border-radius: 3px; cursor: pointer; line-height: 1.4; }
  .steps li:hover { background: var(--vscode-list-hoverBackground); }
  .steps li.current { color: var(--vscode-list-activeSelectionForeground, inherit); background: var(--vscode-list-inactiveSelectionBackground); font-weight: 600; }
  .msg .thinking { opacity: .6; font-style: italic; }
  .flowlink { margin-left: auto; font-size: .8em; color: var(--vscode-textLink-foreground); }
  .flowlink:hover { text-decoration: underline; }
  .fdesc { margin: 10px 0 0; line-height: 1.5; }
  .flow h3 { display: flex; align-items: center; gap: 6px; }
  .flow h3 .dot { width: 8px; height: 8px; border-radius: 50%; background: rgb(var(--c)); }
  .flow h3 .n { font-weight: 400; }
  .tours li { padding: 4px 8px; }
  .saved.map { margin-top: 10px; }
  .flow .none { margin: 0; opacity: .6; }
</style>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">window.EXCALIDRAW_ASSET_PATH = '${assets.base}'</script>
<script nonce="${nonce}" src="${assets.script}"></script>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi()
  const root = document.getElementById('root')
  let state = null
  let saved = []
  let flows = []
  let flow = null
  let map = null
  let ui = null
  let showSteps = false
  let showSchemas = false

  // Codicon paths (chevron-left, chevron-right, close), inlined so the page
  // needs no font.
  const ICONS = {
    zoomOut: 'M7 2a5 5 0 0 1 3.9 8.1l3 3-.8.8-3-3A5 5 0 1 1 7 2zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4.500 6.500h5v1h-5v-1z',
    zoomIn: 'M7 2a5 5 0 0 1 3.9 8.1l3 3-.8.8-3-3A5 5 0 1 1 7 2zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM6.500 4.500h1v2h2v1h-2v2h-1v-2h-2v-1h2v-2z',
    copy: 'M4 4l1-1h5.414L14 6.586V14l-1 1H5l-1-1V4zm9 3l-3-3H5v10h8V7zM3 1L2 2v10l1 1V2h6.414l-1-1H3z',
    check: 'M14.431 3.323l-8.47 10-.79-.036-3.35-4.77.818-.574 2.978 4.24 8.051-9.506.763.646z',
    schema: 'M6 2.5A1.5 1.5 0 0 0 4.5 4v2.5c0 .6-.4 1-1 1H3v1h.5c.6 0 1 .4 1 1V12A1.5 1.5 0 0 0 6 13.5h.5v-1H6a.5.5 0 0 1-.5-.5V9.5c0-.6-.3-1.1-.7-1.5.4-.4.7-.9.7-1.5V4c0-.3.2-.5.5-.5h.5v-1H6zm4 0h-.5v1h.5c.3 0 .5.2.5.5v2.5c0 .6.3 1.1.7 1.5-.4.4-.7.9-.7 1.5V12a.5.5 0 0 1-.5.5h-.5v1h.5A1.5 1.5 0 0 0 11.500 12V9.500c0-.6.4-1 1-1h.5v-1h-.5c-.6 0-1-.4-1-1V4A1.5 1.5 0 0 0 10 2.500z',
    map: 'M6 1.5h4v3.500H8.500V7H13v3.500h1.500V14h-4v-3.500H12V8H8.500v2.500H10V14H6v-3.500h1.500V8H4v2.500h1.500V14h-4v-3.500H3V7h4.500V5H6V1.500zm1 1V4h2V2.500H7zm-4.500 9V13h2v-1.500h-2zm4.500 0V13h2v-1.500H7zm4.500 0V13h2v-1.500h-2z',
    list: 'M2 3h1v1H2V3zm3 0h9v1H5V3zM2 7h1v1H2V7zm3 0h9v1H5V7zm-3 4h1v1H2v-1zm3 0h9v1H5v-1z',
    prev: 'M5.928 7.976l4.357 4.357-.618.62L5 8.284v-.618L9.667 3l.618.619-4.357 4.357z',
    next: 'M10.072 8.024L5.715 3.667l.618-.62L11 7.716v.618L6.333 13l-.618-.619 4.357-4.357z',
    stop: 'M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z'
  }
  const icon = (name, title, disabled, onclick) => {
    const b = el('button', { class: 'icon', title, 'aria-label': title, disabled, onclick })
    b.innerHTML = '<svg viewBox="0 0 16 16"><path d="' + ICONS[name] + '"/></svg>'
    return b
  }

  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
      else if (k === 'html') n.innerHTML = v
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v)
    }
    for (const k of kids) n.append(k)
    return n
  }

  function send(e) {
    e.preventDefault()
    const box = document.getElementById('ask')
    const text = box.value.trim()
    if (!text) return
    vscode.postMessage({ type: 'ask', text })
    box.value = ''
  }

  // Rendering a diagram takes a moment, so the panel keeps the last one and
  // re-renders only when the diagram or the focus changes.
  const diagramEl = el('div', { class: 'diagram' })
  let diagramKey = ''
  let zoomOn = true
  let diagramData = null
  const copyButton = icon('copy', 'Copy diagram as PNG', false, () => copyDiagram())
  copyButton.classList.add('copy')
  // Zooms out to the whole drawing, and back in to the step's part of it.
  const zoomButton = icon('zoomOut', 'Show the whole diagram', false, () => window.clairvoyantDiagram.toggleZoom())
  zoomButton.classList.add('copy', 'zoom')
  const diagramWrap = el('div', { class: 'diagram-wrap' }, diagramEl, zoomButton, copyButton)
  diagramEl.addEventListener('click', () => window.clairvoyantDiagram?.toggleZoom())
  function zoomChanged() {
    const d = window.clairvoyantDiagram
    const can = d.canZoom()
    const isOut = d.zoomedOut()
    zoomButton.style.display = can ? '' : 'none'
    zoomButton.title = isOut ? 'Zoom to this step' : 'Show the whole diagram'
    zoomButton.setAttribute('aria-label', zoomButton.title)
    zoomButton.innerHTML = '<svg viewBox="0 0 16 16"><path d="' + (isOut ? ICONS.zoomIn : ICONS.zoomOut) + '"/></svg>'
    diagramEl.style.cursor = can ? (isOut ? 'zoom-in' : 'zoom-out') : ''
    diagramEl.title = can ? zoomButton.title : ''
  }

  async function copyDiagram() {
    if (!diagramData) return
    const blob = await window.clairvoyantDiagram.png(diagramData.elements, diagramData)
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      flashCopied()
    } catch {
      const data = await new Promise((resolve) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result).split(',')[1])
        r.readAsDataURL(blob)
      })
      vscode.postMessage({ type: 'copyImage', data })
      flashCopied()
    }
  }
  function flashCopied() {
    copyButton.title = 'Copied'
    copyButton.innerHTML = '<svg viewBox="0 0 16 16"><path d="' + ICONS.check + '"/></svg>'
    setTimeout(() => {
      copyButton.title = 'Copy diagram as PNG'
      copyButton.innerHTML = '<svg viewBox="0 0 16 16"><path d="' + ICONS.copy + '"/></svg>'
    }, 1500)
  }
  function diagramBox(d) {
    d = { zoom: zoomOn, ...d }
    diagramData = d
    const key = JSON.stringify(d)
    if (key !== diagramKey && window.clairvoyantDiagram) {
      diagramKey = key
      document.fonts.load('20px Excalifont').catch(() => {}).then(() =>
        key === diagramKey && window.clairvoyantDiagram.render(diagramEl, d.elements, d, zoomChanged)
      ).catch((e) => diagramEl.replaceChildren(el('p', { class: 'stale' }, 'The diagram failed to render: ' + e)))
    }
    return diagramWrap
  }

  // A schema as a foldable card: name and location, then one row per field.
  // Cards start closed and stay as the user left them.
  const cardOpen = new Map()
  function schemaCard(c, openByDefault, inFlow) {
    const key = c.name
    const d = el('details', { class: 'schema', open: cardOpen.get(key) ?? openByDefault })
    d.addEventListener('toggle', () => cardOpen.set(key, d.open))
    const name = el('span', { class: 'sname', title: c.found ? 'Go to the definition' : 'Definition not found' }, c.name)
    if (c.found) name.addEventListener('click', (e) => { e.preventDefault(); vscode.postMessage({ type: 'openSchema', name: c.name }) })
    const summary = el('summary', {}, name, el('span', { class: 'sloc' }, c.fields.length + (c.fields.length === 1 ? ' field' : ' fields') + ' · ' + c.location))
    // A schema with a saved data flow links to it.
    if (!inFlow && flows.some((f) => f.schema === c.name))
      summary.append(el('span', { class: 'flowlink', title: 'Where ' + c.name + ' is created, read and changed', onclick: (e) => { e.preventDefault(); vscode.postMessage({ type: 'openFlow', name: c.name }) } }, 'data flow'))
    d.append(summary)
    if (c.description) d.append(el('div', { class: 'sdesc' }, c.description))
    if (c.fields.length) d.append(el('table', {}, ...c.fields.map((f) =>
      el('tr', {}, el('td', { class: 'fname' }, f.name), el('td', { class: 'ftype' }, f.type ?? ''), el('td', { class: 'fnote' }, f.note ?? ''))
    )))
    return d
  }

  // Marks a header button as pressed while its list is open.
  function on(button, active) {
    button.classList.toggle('on', active)
    button.setAttribute('aria-pressed', String(active))
    return button
  }

  // startLine and endLine read as one change to the lines.
  function changedLabel(fields) {
    const names = fields.map((f) => (f === 'startLine' || f === 'endLine' ? 'lines' : f === 'path' ? 'file' : f))
    return [...new Set(names)].join(', ')
  }

  // A schema's page: an example, its flows, and who sets and uses each
  // field. Clicking a flow plays it as a walkthrough.
  function renderFlow(f) {
    const back = state ? 'Back to the walkthrough' : 'All data flows'
    const play = (part, index) => vscode.postMessage({ type: 'playFlow', part, index })
    const letter = (i) => String.fromCharCode(65 + i)
    const name = el('span', { class: 'sname', title: f.found ? 'Go to the definition' : 'Definition not found' }, f.schema)
    if (f.found) name.addEventListener('click', () => vscode.postMessage({ type: 'flowSchema' }))
    // A step of a flow, as the flow's letter and its number: B2.
    const nums = (list) => {
      const td = el('td', { class: 'nums' })
      list.forEach((r, n) => td.append(n ? ', ' : '', el('span', { title: f.parts[r.part].title + ': ' + f.parts[r.part].steps[r.step], onclick: () => play(r.part, r.step) }, (f.parts.length > 1 ? letter(r.part) : '') + (r.step + 1))))
      return td
    }
    root.append(
      el('header', {},
        el('div', { class: 'top' }, icon('prev', back, false, () => vscode.postMessage({ type: 'closeFlow' })), el('div', { class: 'tour' }, 'Data flow · ' + f.location)),
        el('h2', {}, name)
      ),
      ...(f.description ? [el('p', { class: 'fdesc' }, f.description)] : []),
      ...(f.example ? [el('pre', { class: 'example', title: 'One real ' + f.schema }, f.example)] : []),
      el('section', { class: 'flow' }, el('h3', {}, 'Flows', el('span', { class: 'n' }, String(f.parts.length))),
        el('ul', { class: 'saved tours' }, ...f.parts.map((p, i) =>
          el('li', { title: 'Step through this flow', onclick: () => play(i, 0) },
            el('div', { class: 'name' }, ...(f.parts.length > 1 ? [el('span', { class: 'letter' }, letter(i))] : []), p.title),
            el('div', { class: 'meta' }, (p.description ? p.description + ' · ' : '') + p.steps.length + (p.steps.length === 1 ? ' step' : ' steps'))
          )))),
      ...(f.fields.length ? [el('section', { class: 'flow' },
        el('table', { class: 'ftable' },
          el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'Set in'), el('th', {}, 'Used in')),
          ...f.fields.map((x) => el('tr', {},
            el('td', {}, el('span', { class: 'fname' }, x.name), ' ', el('span', { class: 'ftype' }, x.type ?? ''), ...(x.note ? [el('span', { class: 'fnote2' }, x.note)] : [])),
            nums(x.set), nums(x.used)
          ))
        ))] : []),
      // Opens the walkthrough at the first step that uses the schema.
      ...(f.walkthroughs.length ? [el('section', { class: 'flow' }, el('h3', {}, 'Walkthroughs', el('span', { class: 'n' }, String(f.walkthroughs.length))),
        el('ul', { class: 'saved tours' }, ...f.walkthroughs.map((w) =>
          el('li', { title: 'Open at ' + (w.steps.length ? 'step ' + (w.steps[0] + 1) : 'the first step'), onclick: () => vscode.postMessage({ type: 'play', file: w.file, index: w.steps[0] ?? 0 }) },
            el('div', { class: 'name' }, w.title),
            el('div', { class: 'meta' }, w.steps.length ? (w.steps.length === 1 ? 'Step ' : 'Steps ') + w.steps.map((i) => i + 1).join(', ') + ' of ' + w.total : 'Listed, but no step names it')
          ))))] : [])
    )
  }

  function render() {
    const draft = document.getElementById('ask')?.value ?? ''
    root.replaceChildren()
    if (flow) return renderFlow(flow)
    if (!state) {
      if (!saved.length && !flows.length && !map && !ui) {
        root.append(el('p', { class: 'empty' }, 'Nothing here yet. Ask your agent to map the system or the UI, for a tour of the code, or for the data flow of a schema. All are saved in .clairvoyant and listed here.'))
        return
      }
      root.append(el('ul', { class: 'saved map' }, el('li', { title: 'Open the system map', onclick: () => vscode.postMessage({ type: 'openMap' }) },
        el('div', { class: 'name' }, 'System map'),
        el('div', { class: 'meta' }, map ? map.boxes + ' boxes · ' + map.arrows + ' arrows' : 'Not drawn yet')
      ), ...(ui ? [el('li', { title: 'Open the UI map', onclick: () => vscode.postMessage({ type: 'openUi' }) },
        el('div', { class: 'name' }, 'UI map'),
        el('div', { class: 'meta' }, ui.screens + (ui.screens === 1 ? ' screen' : ' screens') + (ui.undrawn ? ' · ' + ui.undrawn + ' not drawn yet' : ''))
      )] : [])))
      if (saved.length) root.append(el('h3', {}, 'Walkthroughs'), el('ul', { class: 'saved' }, ...saved.map((w) =>
        el('li', { title: w.file, onclick: () => vscode.postMessage({ type: 'play', file: w.file }) },
          el('div', { class: 'name' }, w.title),
          el('div', { class: 'meta' }, (w.description ? w.description + ' · ' : '') + w.steps + ' steps')
        )
      )))
      if (flows.length) root.append(el('h3', {}, 'Data flows'), el('ul', { class: 'saved' }, ...flows.map((f) =>
        el('li', { title: f.file, onclick: () => vscode.postMessage({ type: 'openFlow', name: f.file }) },
          el('div', { class: 'name sname' }, f.schema),
          el('div', { class: 'meta' }, (f.description ? f.description + ' · ' : '') + f.flows + (f.flows === 1 ? ' flow' : ' flows'))
        )
      )))
      return
    }
    const s = state
    root.append(
      el('header', {},
        el('div', { class: 'top' },
          el('div', { class: 'tour', title: s.walkthrough }, s.walkthrough),
          ...(map ? [icon('map', 'Show this on the system map', false, () => vscode.postMessage({ type: 'openMap' }))] : []),
          ...(s.allSchemas.length ? [on(icon('schema', showSchemas ? 'Hide schemas' : 'All schemas', false, () => { showSchemas = !showSchemas; showSteps = false; render() }), showSchemas)] : []),
          on(icon('list', showSteps ? 'Hide steps' : 'All steps', false, () => { showSteps = !showSteps; showSchemas = false; render() }), showSteps),
          icon('prev', 'Previous step (⌥[)', s.index <= 1, () => vscode.postMessage({ type: 'go', index: s.index - 2 })),
          icon('next', 'Next step (⌥])', s.index >= s.total, () => vscode.postMessage({ type: 'go', index: s.index })),
          icon('stop', s.back ?? 'End walkthrough', false, () => vscode.postMessage({ type: 'stop' }))
        ),
        el('h2', {}, el('span', { class: 'count', title: 'Step ' + s.index + ' of ' + s.total }, s.index + '/' + s.total), ...(s.verb ? [el('span', { class: 'verb v-' + s.verb }, s.verb)] : []), s.title),
        ...(s.actor ? [el('div', { class: 'actor' }, s.actor)] : []),
        el('div', { class: 'loc-row' },
          el('span', { class: 'loc', title: 'Show these lines', onclick: () => vscode.postMessage({ type: 'reveal' }) }, s.location),
          ...(s.changed ? [el('span', { class: 'changed', title: 'Claude changed this step' }, 'Changed: ' + changedLabel(s.changed.fields))] : []))
      ),
      ...(showSteps ? [el('ol', { class: 'steps' }, ...s.steps.map((t, i) =>
        el('li', { class: i + 1 === s.index ? 'current' : '', onclick: () => { showSteps = false; vscode.postMessage({ type: 'go', index: i }) } }, t)
      ))] : []),
      ...(showSchemas ? [el('div', { class: 'schemas all' }, ...s.allSchemas.map((c) => schemaCard(c, false)))] : []),
      ...(s.stale ? [el('p', { class: 'stale' }, 'This code has changed since the walkthrough was saved, so these lines may be wrong.')] : []),
      ...(s.diagram ? [diagramBox(s.diagram)] : []),
      el('div', { class: 'note', html: s.note }),
      ...(s.fields?.length ? [el('div', { class: 'chips', title: 'The fields this step sets or uses' }, ...s.fields.map((n) => el('code', {}, n)))] : []),
      // The full list, when open, already has this step's schemas.
      ...(s.schemas.length && !showSchemas ? [el('div', { class: 'schemas' }, ...s.schemas.map((c) => schemaCard(c, false)))] : [])
    )
    if (s.messages.length) {
      root.append(el('div', { class: 'msgs' }, ...s.messages.map((m) =>
        el('div', { class: 'msg' + (m.author === 'You' ? ' you' : '') }, el('div', { class: 'who' }, m.author), m.html ? el('div', { html: m.html }) : el('div', { class: 'thinking' }, 'Thinking…'))
      )))
    }
    const box = el('textarea', {
      id: 'ask', placeholder: 'Ask about this step, or ask Claude to change it…',
      onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) send(e) }
    })
    box.value = draft
    root.append(el('form', { onsubmit: send }, box, el('div', { class: 'hint' }, 'Enter to send, Shift+Enter for a new line')))
    if (s.answering) {
      box.disabled = true
      box.placeholder = 'Claude is answering…'
    }
  }

  window.addEventListener('message', (e) => {
    if (e.data.type !== 'state') return
    document.body.style.fontSize = e.data.fontSize + 'px'
    zoomOn = e.data.zoom !== false
    const stepChanged = state?.index !== e.data.state?.index
    const flowChanged = flow?.schema !== e.data.flow?.schema
    const y = window.scrollY
    // A schema page covers the walkthrough's lists.
    if (e.data.flow) showSteps = showSchemas = false
    state = e.data.state
    saved = e.data.saved ?? []
    flows = e.data.flows ?? []
    flow = e.data.flow ?? null
    map = e.data.map ?? null
    ui = e.data.ui ?? null
    render()
    // A data flow keeps its place while the user clicks through it.
    if (flow) window.scrollTo(0, flowChanged ? 0 : y)
    else if (stepChanged || flowChanged) window.scrollTo(0, 0)
    else window.scrollTo(0, document.body.scrollHeight)
  })
  vscode.postMessage({ type: 'ready' })
</script>
</body>
</html>`
}
