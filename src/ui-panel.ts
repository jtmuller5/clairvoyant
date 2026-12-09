import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import type { CodeRef, UiState } from './ui-model'

// The UI map's editor tab: every screen of the project's apps, drawn as
// mockups on one board. The page is src/webview/ui.ts.

export interface UiEvents {
  jump(ref: CodeRef): void
  play(file: string, part: number | undefined, step: number): void
  copy(text: string): void
  closed(): void
}

export class UiPanel {
  private panel: vscode.WebviewPanel | undefined
  private state: UiState | undefined

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly events: UiEvents
  ) {}

  get open() {
    return !!this.panel
  }

  get column() {
    return this.panel?.viewColumn
  }

  show(title: string) {
    if (this.panel) {
      this.panel.title = title
      this.panel.reveal(undefined, false)
      return
    }
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')
    const panel = vscode.window.createWebviewPanel('clairvoyant.ui', title, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [assets], retainContextWhenHidden: true })
    this.panel = panel
    panel.iconPath = new vscode.ThemeIcon('device-mobile')
    panel.onDidDispose(() => {
      this.panel = undefined
      this.events.closed()
    })
    panel.webview.onDidReceiveMessage((m: { type: string; ref?: CodeRef; file?: string; part?: number; step?: number; text?: string }) => {
      if (m.type === 'ready') this.post()
      else if (m.type === 'jump' && m.ref) this.events.jump(m.ref)
      else if (m.type === 'play' && m.file) this.events.play(m.file, m.part, m.step ?? 0)
      else if (m.type === 'copy' && m.text) this.events.copy(m.text)
    })
    panel.webview.html = html(panel.webview.cspSource, randomBytes(16).toString('hex'), panel.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'ui.js')).toString())
  }

  update(state: UiState) {
    this.state = { select: this.state?.select, ...state }
    this.post()
  }

  here(here: UiState['here']) {
    if (this.state) this.state = { ...this.state, here }
    if (this.panel) void this.panel.webview.postMessage({ type: 'here', here })
  }

  private post() {
    if (this.panel && this.state) void this.panel.webview.postMessage({ type: 'ui', state: this.state })
  }
}

export function html(cspSource: string, nonce: string, script: string) {
  return /* html */ `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  #canvas { position: relative; flex: 1; min-width: 0; min-height: 0; overflow: hidden; cursor: grab; touch-action: none; user-select: none; }
  #canvas.drag { cursor: grabbing; }
  #world { position: absolute; left: 0; top: 0; width: max-content; padding: 40px; transform-origin: 0 0; }
  #links { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  #links path { fill: none; stroke: var(--vscode-focusBorder); stroke-width: calc(2px * var(--inv, 1)); opacity: .85; }
  .tools { position: absolute; right: 10px; bottom: 10px; display: flex; gap: 2px; padding: 2px; border-radius: 6px; background: var(--vscode-editorWidget-background); box-shadow: 0 0 0 1px var(--vscode-panel-border); }
  .tools button { width: 26px; height: 26px; padding: 0; border: none; border-radius: 4px; background: none; color: inherit; cursor: pointer; font: inherit; font-size: 15px; line-height: 1; }
  .tools button.wide { width: auto; padding: 0 8px; font-size: 12px; }
  .tools button:hover { background: var(--vscode-toolbar-hoverBackground); }
  #tip { position: fixed; z-index: 9; display: none; max-width: 360px; padding: 4px 8px; border-radius: 4px; font-size: 12px; line-height: 1.4; pointer-events: none; overflow-wrap: anywhere; color: var(--vscode-editorHoverWidget-foreground); background: var(--vscode-editorHoverWidget-background); box-shadow: 0 0 0 1px var(--vscode-editorHoverWidget-border), 0 2px 8px rgba(0,0,0,.3); }
  #tip .meta { opacity: .75; font-family: var(--vscode-editor-font-family); font-size: 11px; }

  .app + .app { margin-top: 90px; }
  .app > .apptitle { margin: 0 0 20px; font-size: 44px; font-weight: 700; }
  .group + .group { margin-top: 60px; }
  .grouptitle { margin: 0 0 18px; font-size: 26px; font-weight: 600; opacity: .7; }
  .frames { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 48px; }
  .screen { flex: none; }
  .screen .cap { display: flex; align-items: baseline; gap: 8px; height: 26px; margin-bottom: 8px; white-space: nowrap; overflow: hidden; cursor: pointer; }
  .screen .cap b { font-size: 18px; font-weight: 600; }
  .screen .cap span { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 14px; opacity: .6; }
  .frame { position: relative; box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden; border-radius: 10px; color: var(--text); background: var(--background); font-family: var(--font); font-size: 14px; line-height: 1.4; box-shadow: 0 0 0 1px rgba(128,128,128,.45), 0 4px 18px rgba(0,0,0,.18); }
  .k-mobile .frame { border-radius: 30px; }
  .screen.sel .frame { box-shadow: 0 0 0 calc(3px * var(--inv, 1)) var(--vscode-focusBorder); }
  .screen.here .cap b::before { content: ''; display: inline-block; width: 10px; height: 10px; margin-right: 8px; border-radius: 50%; background: var(--vscode-charts-orange, #e8590c); }
  .screen.here:not(.sel) .frame { box-shadow: 0 0 0 calc(3px * var(--inv, 1)) var(--vscode-charts-orange, #e8590c); }
  #world.dim .screen:not(.sel):not(.near) .frame { opacity: .35; }

  .frame, .frame * { box-sizing: border-box; }
  .e { position: relative; min-width: 0; }
  .e.grow { flex: 1 1 0; }
  .e.hit { cursor: pointer; }
  .e.hit:hover::after, .e.at::after, .e.pick::after { content: ''; position: absolute; inset: -2px; z-index: 3; border-radius: 4px; pointer-events: none; box-shadow: 0 0 0 calc(2px * var(--inv, 1)) var(--vscode-focusBorder); background: rgba(0,120,212,.1); }
  .e.hit:has(.hit:hover):not(.pick):not(.at)::after { content: none; }
  .e.at::after { box-shadow: 0 0 0 calc(2px * var(--inv, 1)) var(--vscode-charts-orange, #e8590c); background: rgba(232,89,12,.12); }
  .e.lost { outline: 1px dashed #e03131; outline-offset: 1px; }
  .e:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .column, .frame .slot, .list, .sidebar, .sheet, .dialog, .card { display: flex; flex-direction: column; gap: 12px; }
  .frame .slot { flex: 1 1 auto; min-width: 0; gap: 0; }
  .row, .appbar, .bottombar, .nav, .tabs, .listitem { display: flex; align-items: center; gap: 10px; }
  .row > .column, .row > .card { flex-shrink: 1; }
  .grid { display: grid; gap: 12px; }
  .card { padding: 14px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
  .list { gap: 0; }
  .list > .e + .e { border-top: 1px solid var(--border); }
  .listitem { padding: 10px 14px; }
  .listitem > .grow-text { flex: 1 1 auto; min-width: 0; }
  .appbar { flex: none; min-height: 56px; padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
  .appbar .ttl { flex: 1 1 auto; min-width: 0; font-size: 18px; font-weight: 600; }
  .k-mobile .frame > .appbar:first-child, .k-mobile .frame > .e:first-child > .appbar:first-child { padding-top: 26px; }
  .sidebar { flex: none; width: 220px; gap: 4px; padding: 14px 10px; border-right: 1px solid var(--border); background: var(--surface); }
  .sidebar .ttl { padding: 4px 10px 10px; font-weight: 700; font-size: 16px; }
  .bottombar { flex: none; justify-content: space-around; gap: 0; padding: 8px 4px 14px; border-top: 1px solid var(--border); background: var(--surface); }
  .navitem { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: var(--radius); color: var(--muted); white-space: nowrap; }
  .navitem.active { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); font-weight: 600; }
  .bottombar .navitem { flex-direction: column; gap: 2px; padding: 2px 6px; font-size: 11px; background: none; }
  .tabs { gap: 2px; border-bottom: 1px solid var(--border); }
  .tab { padding: 9px 12px; color: var(--muted); white-space: nowrap; }
  .tab.active { color: var(--accent); font-weight: 600; box-shadow: inset 0 -2px var(--accent); }
  .heading { font-size: 20px; font-weight: 650; line-height: 1.25; }
  .heading.small { font-size: 15px; }
  .heading.large { font-size: 28px; }
  .small { font-size: 12px; }
  .large { font-size: 17px; }
  .detail { color: var(--muted); font-size: .88em; font-weight: 400; }
  .link { color: var(--accent); }
  .t-muted { color: var(--muted); }
  .t-danger { color: #e03131; }
  .t-success { color: #2b8a3e; }
  .t-warning { color: #d9720a; }
  .t-primary { color: var(--accent); }
  .button, .fab { display: inline-flex; align-items: center; justify-content: center; gap: 7px; flex: none; min-height: 36px; padding: 7px 14px; border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); background: var(--surface); font-weight: 550; white-space: nowrap; }
  .button.small { min-height: 28px; padding: 4px 10px; }
  .button.large { min-height: 46px; }
  .button.bare { min-height: 32px; padding: 6px; border-color: transparent; background: none; }
  .button.t-primary, .fab { border-color: transparent; color: var(--onAccent); background: var(--accent); }
  .button.t-danger { border-color: transparent; color: #fff; background: #e03131; }
  .button.t-success { border-color: transparent; color: #fff; background: #2b8a3e; }
  .button.t-muted { border-color: transparent; background: none; }
  .fab { position: absolute; right: 18px; bottom: 18px; z-index: 2; min-width: 52px; min-height: 52px; border-radius: 16px; box-shadow: 0 3px 10px rgba(0,0,0,.25); }
  .k-mobile .frame.hasbar .fab { bottom: 84px; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field .lab { font-size: 12px; color: var(--muted); }
  .field .box { display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 7px 11px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--muted); }
  .field .box .val { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .textarea .box { min-height: 84px; align-items: flex-start; }
  .textarea .box .val { white-space: normal; }
  .check { display: flex; align-items: center; gap: 10px; }
  .check .txt { flex: 1 1 auto; min-width: 0; }
  .check .mark { flex: none; width: 18px; height: 18px; border: 2px solid var(--muted); border-radius: 4px; }
  .check.radio .mark { border-radius: 50%; }
  .check.active .mark { border-color: var(--accent); background: var(--accent); box-shadow: inset 0 0 0 2px var(--surface); }
  .check.toggle .mark { order: 2; width: 36px; height: 20px; border: none; border-radius: 10px; background: radial-gradient(circle 7px at 10px 50%, #fff 98%, transparent) , color-mix(in srgb, var(--muted) 60%, transparent); }
  .check.toggle.active .mark { box-shadow: none; background: radial-gradient(circle 7px at 26px 50%, #fff 98%, transparent), var(--accent); }
  .chip, .badge { display: inline-flex; align-items: center; gap: 5px; flex: none; padding: 4px 11px; border: 1px solid var(--border); border-radius: 99px; font-size: 13px; white-space: nowrap; }
  .chip.active, .badge { border-color: transparent; color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, transparent); }
  .badge { padding: 1px 8px; font-size: 11px; font-weight: 600; }
  .badge.t-danger { color: #e03131; background: rgba(224,49,49,.14); }
  .badge.t-success { color: #2b8a3e; background: rgba(43,138,62,.14); }
  .badge.t-warning { color: #d9720a; background: rgba(217,114,10,.15); }
  .badge.t-muted { color: var(--muted); background: color-mix(in srgb, var(--muted) 15%, transparent); }
  .avatar { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 36px; height: 36px; border-radius: 50%; overflow: hidden; font-size: 13px; font-weight: 600; color: var(--accent); background: color-mix(in srgb, var(--accent) 18%, transparent); }
  .avatar.small { width: 26px; height: 26px; font-size: 10px; }
  .avatar.large { width: 72px; height: 72px; font-size: 24px; }
  .image { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 90px; border-radius: var(--radius); font-size: 12px; color: var(--muted); background: color-mix(in srgb, var(--muted) 16%, transparent); }
  .chart svg.plot { display: block; width: 100%; }
  .table { border-collapse: collapse; width: 100%; font-size: 13px; }
  .tablewrap { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; background: var(--surface); }
  .table th, .table td { padding: 9px 12px; text-align: left; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
  .table tr:last-child td { border-bottom: none; }
  .table th { font-size: 12px; font-weight: 600; color: var(--muted); }
  .codeblock { padding: 10px 12px; border-radius: var(--radius); font: 12px/1.5 ui-monospace, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; background: color-mix(in srgb, var(--muted) 12%, transparent); }
  .divider { flex: none; height: 1px; background: var(--border); }
  .spacer { flex: 1 1 0; min-height: 8px; }
  .spacer.fixed { flex: none; }
  .progress { height: 6px; border-radius: 3px; background: linear-gradient(90deg, var(--accent) 60%, color-mix(in srgb, var(--muted) 25%, transparent) 60%); }
  .scrim { position: absolute; inset: 0; z-index: 2; display: flex; background: rgba(0,0,0,.4); }
  .scrim.low { align-items: flex-end; }
  .scrim.mid { align-items: center; justify-content: center; }
  .sheet { width: 100%; padding: 22px 18px; border-radius: 20px 20px 0 0; background: var(--surface); }
  .dialog { width: 80%; max-width: 480px; padding: 20px; border-radius: 12px; background: var(--surface); }
  .ttl2 { font-size: 17px; font-weight: 650; }
  svg.i { flex: none; width: 1.35em; height: 1.35em; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .icon.large svg.i { width: 2.4em; height: 2.4em; }
  .al-start { align-items: flex-start; } .al-center { align-items: center; } .al-end { align-items: flex-end; } .al-stretch { align-items: stretch; }
  .column.al-center, .card.al-center { text-align: center; }
  .ju-between { justify-content: space-between; } .ju-center { justify-content: center; } .ju-end { justify-content: flex-end; }

  aside { box-sizing: border-box; width: 300px; flex: none; overflow-y: auto; padding: 12px; border-left: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBar-background); overflow-wrap: anywhere; }
  @media (max-width: 720px) { body { flex-direction: column; } aside { width: auto; max-height: 45%; border-left: none; border-top: 1px solid var(--vscode-panel-border); } }
  h2 { margin: 0; font-size: 1.15em; font-weight: 600; }
  .sub { margin-top: 2px; font-size: .88em; opacity: .7; }
  h3 { margin: 16px 0 4px; font-size: .8em; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
  aside ul { list-style: none; margin: 0; padding: 0; }
  aside li { padding: 5px 8px; margin: 0 -8px; border-radius: 3px; line-height: 1.4; cursor: pointer; }
  aside li:hover, aside li:focus-visible { background: var(--vscode-list-hoverBackground); outline: none; }
  aside li .meta { font-size: .85em; opacity: .7; }
  aside li .lostmsg { font-size: .85em; color: var(--vscode-errorForeground); }
  .about { margin: 10px 0 0; line-height: 1.5; }
  .back { display: inline-block; margin-bottom: 8px; font-size: .9em; color: var(--vscode-textLink-foreground); cursor: pointer; }
  .back:hover { text-decoration: underline; }
  input.find { box-sizing: border-box; width: 100%; margin-top: 10px; padding: 5px 8px; border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 2px; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); }
  input.find:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  button.main { margin-top: 8px; padding: 5px 12px; border: none; border-radius: 2px; font: inherit; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.main:hover { background: var(--vscode-button-hoverBackground); }
  .note { margin: 8px 0 0; font-size: .9em; line-height: 1.5; opacity: .8; }
  .empty { max-width: 440px; margin: 15vh auto 0; padding: 0 24px; text-align: center; line-height: 1.5; opacity: .8; cursor: default; }
  .error { color: var(--vscode-errorForeground); opacity: 1; }
</style>
</head>
<body>
<div id="canvas"></div>
<aside id="side"></aside>
<div id="tip"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`
}
