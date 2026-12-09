import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import type { MapState } from './map-state'

// The system map's editor tab: the whole map, and which walkthroughs and data
// flows go through each part of it. The page is src/webview/map.ts.

export interface MapEvents {
  play(file: string, part: number | undefined, step: number): void
  openPath(path: string): void
  adopt(): void
  closed(): void
}

export class MapPanel {
  private panel: vscode.WebviewPanel | undefined
  private state: MapState | undefined

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly events: MapEvents
  ) {}

  get open() {
    return !!this.panel
  }

  show(title: string) {
    if (this.panel) {
      this.panel.title = title
      this.panel.reveal(undefined, false)
      return
    }
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')
    const panel = vscode.window.createWebviewPanel('clairvoyant.map', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [assets],
      retainContextWhenHidden: true
    })
    this.panel = panel
    panel.iconPath = new vscode.ThemeIcon('type-hierarchy')
    panel.onDidDispose(() => {
      this.panel = undefined
      this.events.closed()
    })
    panel.webview.onDidReceiveMessage((m: { type: string; file?: string; part?: number; step?: number; path?: string }) => {
      if (m.type === 'ready') this.post()
      else if (m.type === 'play' && m.file) this.events.play(m.file, m.part, m.step ?? 0)
      else if (m.type === 'openPath' && m.path) this.events.openPath(m.path)
      else if (m.type === 'adopt') this.events.adopt()
    })
    const uri = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(assets, name)).toString()
    panel.webview.html = html(panel.webview.cspSource, randomBytes(16).toString('hex'), {
      diagram: uri('diagram.js'),
      map: uri('map.js'),
      font: uri('Excalifont.woff2'),
      base: panel.webview.asWebviewUri(assets).toString() + '/'
    })
  }

  update(state: MapState) {
    this.state = state
    this.post()
  }

  // What to light up in the page: a tour, or nothing.
  select(key: string | undefined) {
    if (this.state) this.state = { ...this.state, select: { key, at: Date.now() } }
    this.post()
  }

  private post() {
    if (this.panel && this.state) void this.panel.webview.postMessage({ type: 'map', state: this.state })
  }
}

export function html(cspSource: string, nonce: string, assets: { diagram: string; map: string; font: string; base: string }) {
  return /* html */ `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} https: data:; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; connect-src ${cspSource}; script-src 'nonce-${nonce}';">
<style>
  @font-face { font-family: 'Excalifont'; src: url('${assets.font}') format('woff2'); }
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  #canvas { position: relative; flex: 1; min-width: 0; min-height: 0; overflow: hidden; background: #fff; cursor: grab; touch-action: none; }
  #canvas.drag { cursor: grabbing; }
  #canvas svg { display: block; width: 100%; height: 100%; }
  #canvas .hit { fill: transparent; stroke: transparent; stroke-width: 3; cursor: pointer; outline: none; }
  #canvas .hit:hover { stroke: rgba(28,126,214,.45); }
  #canvas .hit.on, #canvas .hit:focus-visible { stroke: #1c7ed6; }
  .tools { position: absolute; right: 10px; bottom: 10px; display: flex; gap: 2px; padding: 2px; border-radius: 6px; background: rgba(255,255,255,.92); box-shadow: 0 0 0 1px #dee2e6; }
  .tools button { width: 26px; height: 26px; padding: 0; border: none; border-radius: 4px; background: none; color: #343a40; cursor: pointer; font: inherit; font-size: 15px; line-height: 1; }
  .tools button.wide { width: auto; padding: 0 8px; font-size: 12px; }
  .tools button:hover { background: #e9ecef; }
  aside { box-sizing: border-box; width: 300px; flex: none; overflow-y: auto; padding: 12px; border-left: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBar-background); overflow-wrap: anywhere; }
  @media (max-width: 720px) { body { flex-direction: column; } aside { width: auto; max-height: 45%; border-left: none; border-top: 1px solid var(--vscode-panel-border); } }
  h2 { margin: 0; font-size: 1.15em; font-weight: 600; }
  .sub { margin-top: 2px; font-size: .88em; opacity: .7; }
  h3 { margin: 16px 0 4px; font-size: .8em; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
  ul, ol { list-style: none; margin: 0; padding: 0; }
  li { padding: 5px 8px; margin: 0 -8px; border-radius: 3px; line-height: 1.4; }
  li.go { cursor: pointer; }
  li.go:hover, li.go:focus-visible { background: var(--vscode-list-hoverBackground); outline: none; }
  li.on { background: var(--vscode-list-inactiveSelectionBackground); }
  li .meta { font-size: .85em; opacity: .7; }
  li.step { display: flex; gap: 8px; }
  li.step .n { flex: none; min-width: 1.4em; text-align: right; opacity: .6; font-variant-numeric: tabular-nums; }
  .about { margin: 10px 0 0; line-height: 1.5; }
  a, .link { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; }
  a:hover, .link:hover { text-decoration: underline; }
  .path { display: inline-block; margin-top: 4px; font-family: var(--vscode-editor-font-family); font-size: .9em; }
  .back { display: inline-block; margin-bottom: 8px; font-size: .9em; }
  button.main { margin-top: 10px; padding: 5px 12px; border: none; border-radius: 2px; font: inherit; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.main:hover { background: var(--vscode-button-hoverBackground); }
  .tip { margin: 8px 0 0; font-size: .9em; line-height: 1.5; opacity: .8; }
  .empty { max-width: 440px; margin: 15vh auto 0; padding: 0 24px; text-align: center; line-height: 1.5; color: #343a40; cursor: default; }
  .error { color: #c92a2a; }
</style>
</head>
<body>
<div id="canvas"></div>
<aside id="side"></aside>
<script nonce="${nonce}">window.EXCALIDRAW_ASSET_PATH = '${assets.base}'</script>
<script nonce="${nonce}" src="${assets.diagram}"></script>
<script nonce="${nonce}" src="${assets.map}"></script>
</body>
</html>`
}
