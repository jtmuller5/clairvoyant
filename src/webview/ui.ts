// Runs in the UI map's editor tab: draws every screen on one board, moves
// around it, and opens the code of whatever is clicked.
import { target, walk, type CodeRef, type LiveRef, type UiApp, type UiElement, type UiScreen, type UiState } from '../ui-model'
import { drawAll, el, svg, type Kid } from './ui-draw'

declare function acquireVsCodeApi(): { postMessage(m: unknown): void }

const vscode = acquireVsCodeApi()
const canvas = document.getElementById('canvas')!
const side = document.getElementById('side')!
const tip = document.getElementById('tip')!

const WIDTH = { mobile: 360, web: 1120, desktop: 900, panel: 340 }
const HEIGHT = { mobile: 720, web: 700, desktop: 600, panel: 600 }
const DEFAULTS = { background: '#f8f9fa', surface: '#ffffff', text: '#1f2328', muted: '#6b7280', accent: '#2563eb', onAccent: '#ffffff', border: '#e2e5e9' }
// Below this scale parts are too small to hit, so a click picks the screen.
const READABLE = 0.45

// One drawn part: an element of a screen, or of the layout around it.
interface Part {
  e: UiElement
  key: string
  nodes: HTMLElement[]
}
interface Drawn {
  app: UiApp
  screen: UiScreen
  root: HTMLElement
  frame: HTMLElement
  parts: Map<string, Part>
}

let state: UiState | undefined
let drawn = new Map<string, Drawn>()
let selection: { screen: string; part?: string } | undefined
let query = ''
let lastSelect = 0
let world: HTMLElement | undefined
let links: SVGElement | undefined

const idOf = (app: string, screen: string) => `${app}/${screen}`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const nameOf = (e: UiElement) => e.label || e.about?.split(/[.\n]/)[0] || [...(e.children ?? [])].map((c) => c.label).find(Boolean) || e.detail || e.icon || e.type
const at = (r: CodeRef) => `${r.path}:${r.startLine}`
const jump = (r: CodeRef) => vscode.postMessage({ type: 'jump', ref: r })

// ---- the board -----------------------------------------------------------------

function build() {
  const s = state!
  drawn = new Map()
  if (!s.apps.some((a) => a.screens.length)) {
    world = links = undefined
    canvas.replaceChildren(
      s.error ? el('p', { class: 'empty error' }, s.error) : el('p', { class: 'empty' }, 'This project has no UI map yet. Ask your agent: “draw this app’s screens on the Clairvoyant UI map”.')
    )
    return
  }
  links = svg('svg', { id: 'links' }) as SVGElement
  world = el('div', { id: 'world' }, ...s.apps.filter((a) => a.screens.length).map((a) => appNode(a, s.apps.length > 1)), links)
  canvas.replaceChildren(world, tools())
}

function appNode(app: UiApp, titled: boolean) {
  const groups = new Map<string, UiScreen[]>()
  for (const s of app.screens) groups.set(s.group ?? '', [...(groups.get(s.group ?? '') ?? []), s])
  const node = el('div', { class: `app k-${app.kind}` }, ...(titled ? [el('div', { class: 'apptitle' }, app.title)] : []))
  for (const [k, v] of Object.entries({ ...DEFAULTS, ...app.theme })) if (k !== 'radius' && k !== 'font') node.style.setProperty(`--${k}`, String(v))
  node.style.setProperty('--radius', `${app.theme?.radius ?? 8}px`)
  node.style.setProperty('--font', app.theme?.font ?? 'system-ui, sans-serif')
  // Rows hold about as many pixels whatever the kind of screen, so the board
  // stays near the shape of a window.
  const perRow = Math.max(3, Math.ceil(Math.sqrt((app.screens.length * 1.8 * HEIGHT[app.kind]) / WIDTH[app.kind])))
  for (const [name, screens] of groups) {
    const frames = el('div', { class: 'frames' }, ...screens.map((s) => screenNode(app, s)))
    frames.style.width = `${perRow * (WIDTH[app.kind] + 48)}px`
    if (groups.size === 1) frames.style.width = `${Math.min(perRow, screens.length) * (WIDTH[app.kind] + 48)}px`
    node.append(el('div', { class: 'group' }, ...(name ? [el('div', { class: 'grouptitle' }, name)] : []), frames))
  }
  return node
}

function screenNode(app: UiApp, screen: UiScreen) {
  const id = idOf(app.id, screen.id)
  const frame = el('div', { class: 'frame' })
  Object.assign(frame.style, { width: `${WIDTH[app.kind]}px`, minHeight: `${HEIGHT[app.kind]}px` })
  const parts = new Map<string, Part>()
  const layout = app.layouts?.find((l) => l.id === screen.layout)
  const layoutLeadsHere = !!layout && [...walk(layout.body)].some((e) => e.to && target(state!.apps, app.id, e.to)?.screen === screen.id)
  const made = (node: HTMLElement, e: UiElement, key: string) => {
    const part = parts.get(key) ?? { e, key, nodes: [] }
    part.nodes.push(node)
    parts.set(key, part)
    // A layout's nav lights the screen it is drawn around, not the one it was written on.
    if (key[0] === 'l' && e.to && (e.type === 'navitem' || e.type === 'tab') && layoutLeadsHere) {
      const t = target(state!.apps, app.id, e.to)
      node.classList.toggle('active', t?.app === app.id && t.screen === screen.id)
    }
    if (!e.code?.length && !e.to) return
    node.classList.add('hit')
    node.dataset.part = key
    node.tabIndex = 0
    node.setAttribute('role', 'button')
    node.setAttribute('aria-label', nameOf(e))
    if (e.code?.some((c) => (c as LiveRef).lost)) node.classList.add('lost')
  }
  const body = () => drawAll(screen.body, { made, frame }, 's')
  frame.append(...(layout ? drawAll(layout.body, { made, frame, slot: body }, 'l') : body()))
  const cap = el('div', { class: 'cap', title: at(screen.code[0]) }, el('b', {}, screen.title), ...(screen.route ? [el('span', {}, screen.route)] : []))
  cap.style.width = `${WIDTH[app.kind]}px`
  const root = el('div', { class: 'screen', 'data-screen': id }, cap, frame)
  drawn.set(id, { app, screen, root, frame, parts })
  return root
}

function tools() {
  const button = (text: string, title: string, act: () => void, cls = '') => el('button', { title, 'aria-label': title, class: cls, onclick: act }, text)
  return el(
    'div',
    { class: 'tools', onpointerdown: (e: Event) => e.stopPropagation() },
    button('−', 'Zoom out', () => zoom(1 / 1.3)),
    button('+', 'Zoom in', () => zoom(1.3)),
    button('Fit', 'Show every screen', () => ((touched = false), fit()), 'wide')
  )
}

// ---- moving around ---------------------------------------------------------------

let view = { x: 0, y: 0, k: 1 }
// False until the user moves the board, so it keeps fitting the tab until then.
let touched = false

function setView(v: typeof view, glide = false) {
  view = v
  if (!world) return
  world.style.transition = glide && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'transform .25s ease' : ''
  world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`
  // Outlines keep their thickness on the screen.
  world.style.setProperty('--inv', String(Math.min(1 / v.k, 8)))
}

function fit() {
  if (!world) return
  const k = Math.min(canvas.clientWidth / world.offsetWidth, canvas.clientHeight / world.offsetHeight, 1)
  setView({ k, x: (canvas.clientWidth - world.offsetWidth * k) / 2, y: Math.max((canvas.clientHeight - world.offsetHeight * k) / 2, 0) })
}

function zoom(factor: number, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  const k = Math.min(Math.max(view.k * factor, 0.02), 3)
  touched = true
  setView({ k, x: cx - ((cx - view.x) * k) / view.k, y: cy - ((cy - view.y) * k) / view.k })
}

// Where a node is on the board. Offsets, not what is on the screen, since a
// glide may be under way.
function place(n: HTMLElement) {
  let x = 0
  let y = 0
  for (let at: HTMLElement | null = n; at && at !== world; at = at.offsetParent as HTMLElement | null) ((x += at.offsetLeft), (y += at.offsetTop))
  return { x, y, w: n.offsetWidth, h: n.offsetHeight }
}

function zoomTo(id: string) {
  const d = drawn.get(id)
  if (!d) return
  const { x, y, w, h } = place(d.root)
  const k = Math.min((canvas.clientWidth - 48) / w, (canvas.clientHeight - 48) / Math.min(h, HEIGHT[d.app.kind] + 60), 1.1)
  touched = true
  setView({ k, x: (canvas.clientWidth - w * k) / 2 - x * k, y: h * k < canvas.clientHeight ? (canvas.clientHeight - h * k) / 2 - y * k : 24 - y * k }, true)
}

let moved = false
let press: { x: number; y: number; view: typeof view } | undefined
canvas.addEventListener('pointerdown', (e) => {
  moved = false
  if (e.button === 0) press = { x: e.clientX, y: e.clientY, view }
})
window.addEventListener('pointermove', (e) => {
  if (!press) return
  const dx = e.clientX - press.x
  const dy = e.clientY - press.y
  if (!moved && Math.hypot(dx, dy) < 4) return
  moved = touched = true
  canvas.classList.add('drag')
  setView({ ...press.view, x: press.view.x + dx, y: press.view.y + dy })
})
const release = () => {
  press = undefined
  canvas.classList.remove('drag')
}
window.addEventListener('pointerup', release)
window.addEventListener('pointercancel', release)
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    const c = canvas.getBoundingClientRect()
    if (e.ctrlKey || e.metaKey) return zoom(Math.exp(-e.deltaY * 0.008), e.clientX - c.left, e.clientY - c.top)
    touched = true
    setView({ ...view, x: view.x - e.deltaX, y: view.y - e.deltaY })
  },
  { passive: false }
)
new ResizeObserver(() => !touched && fit()).observe(canvas)

// ---- clicking ----------------------------------------------------------------------

const hitAt = (t: EventTarget | null) => {
  const node = t as Element
  const root = node.closest<HTMLElement>('.screen')
  const id = root?.dataset.screen
  const d = id ? drawn.get(id) : undefined
  if (!d) return undefined
  const key = node.closest<HTMLElement>('.hit')?.dataset.part
  return { id: id!, d, part: key ? d.parts.get(key) : undefined, cap: !!node.closest('.cap') }
}

function follow(app: string, to: string) {
  const t = target(state!.apps, app, to)
  if (t) select({ screen: idOf(t.app, t.screen) }, true)
}

function act(hit: NonNullable<ReturnType<typeof hitAt>>, walkOn: boolean) {
  const { id, d, part, cap } = hit
  if (cap || view.k < READABLE) return select({ screen: id }, true)
  if (!part) return select({ screen: id })
  if (part.e.to && (walkOn || !part.e.code?.length)) return follow(d.app.id, part.e.to)
  select({ screen: id, part: part.key })
  if (part.e.code?.length) jump(part.e.code[0])
}

canvas.addEventListener('click', (e) => {
  if (moved || (e.target as Element).closest('.tools')) return
  const hit = hitAt(e.target)
  if (hit) act(hit, e.metaKey || e.ctrlKey)
  else if (selection) select(undefined)
})
// A right click opens the code of what is under it, at any zoom: the part, or
// the part around it that has code, or else the screen.
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  const hit = hitAt(e.target)
  if (!hit) return
  const { id, d } = hit
  for (let n = (e.target as Element).closest<HTMLElement>('.hit'); n; n = n.parentElement?.closest<HTMLElement>('.hit') ?? null) {
    const part = d.parts.get(n.dataset.part!)
    if (!part?.e.code?.length) continue
    select({ screen: id, part: part.key })
    return jump(part.e.code[0])
  }
  select({ screen: id })
  jump(d.screen.code[0])
})
canvas.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return
  const hit = hitAt(e.target)
  if (!hit?.part) return
  e.preventDefault()
  act(hit, e.metaKey || e.ctrlKey)
})
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selection) select(selection.part ? { screen: selection.screen } : undefined)
})

canvas.addEventListener('pointermove', (e) => {
  const hit = press ? undefined : hitAt(e.target)
  const part = hit?.part
  if (!part) return void (tip.style.display = 'none')
  const { e: x } = part
  const goes = x.to ? target(state!.apps, hit!.d.app.id, x.to) : undefined
  const to = goes && drawn.get(idOf(goes.app, goes.screen))?.screen.title
  tip.replaceChildren(
    el('div', {}, nameOf(x)),
    ...(x.code?.[0] ? [el('div', { class: 'meta' }, at(x.code[0]))] : []),
    ...(to ? [el('div', { class: 'meta' }, `${x.code?.length ? '⌘ click' : 'Click'} to go to ${to}`)] : [])
  )
  tip.style.display = 'block'
  const r = tip.getBoundingClientRect()
  tip.style.left = `${Math.min(e.clientX + 12, innerWidth - r.width - 6)}px`
  tip.style.top = `${e.clientY + 16 + r.height > innerHeight ? e.clientY - r.height - 8 : e.clientY + 16}px`
})
canvas.addEventListener('pointerleave', () => (tip.style.display = 'none'))

// ---- what is marked ------------------------------------------------------------------

function select(next: typeof selection, go = false) {
  selection = next
  mark()
  renderSide()
  side.scrollTop = 0
  if (go && next) zoomTo(next.screen)
}

const covers = (c: CodeRef) => !!state?.here && c.path === state.here.path && c.startLine <= state.here.line && state.here.line <= (c.endLine ?? c.startLine)
// The parts of a screen the cursor is in. A part inside another counts first.
function partsHere(d: Drawn): Part[] {
  const all = [...d.parts.values()].filter((p) => p.e.code?.some(covers))
  return all.filter((p) => !all.some((q) => q.key.startsWith(p.key + '.')))
}
// The screens the cursor is in: those with lines that hold it, or failing
// that, those whose file it is in.
function screensHere(): Set<string> {
  const pick = (test: (d: Drawn) => boolean) => new Set([...drawn].filter(([, d]) => test(d)).map(([id]) => id))
  if (!state?.here) return new Set()
  const ownPart = pick((d) => [...d.parts.values()].some((p) => p.key[0] === 's' && p.e.code?.some(covers)))
  if (ownPart.size) return ownPart
  const own = pick((d) => d.screen.code.some(covers))
  return own.size ? own : pick((d) => d.screen.code[0].path === state!.here!.path)
}

// Links between screens: from the part that leads there, to the screen.
function edges() {
  const out: { from: string; part: Part; to: string }[] = []
  for (const [from, d] of drawn)
    for (const part of d.parts.values()) {
      const t = part.e.to ? target(state!.apps, d.app.id, part.e.to) : undefined
      if (t && idOf(t.app, t.screen) !== from) out.push({ from, part, to: idOf(t.app, t.screen) })
    }
  return out
}

function mark() {
  if (!world || !links) return
  const all = edges()
  const id = selection?.screen
  // A shared layout leads to the same screens from everywhere, so only a
  // screen's own parts count as ways in.
  let lines = id ? all.filter((x) => (x.from === id && (!selection!.part || x.part.key === selection!.part)) || (x.to === id && x.part.key[0] === 's' && !selection!.part)) : []
  // One line in from each screen, however many of its parts lead here.
  const ins = new Set<string>()
  lines = lines.filter((x) => x.from === id || (!ins.has(x.from) && ins.add(x.from)))
  const near = new Set(lines.flatMap((x) => [x.from, x.to]))
  world.classList.toggle('dim', !!lines.length)
  const heres = screensHere()
  for (const [key, d] of drawn) {
    d.root.classList.toggle('sel', key === id)
    d.root.classList.toggle('near', near.has(key))
    d.root.classList.toggle('here', heres.has(key))
    const here = new Set(partsHere(d).map((p) => p.key))
    for (const p of d.parts.values())
      for (const n of p.nodes) {
        n.classList.toggle('at', here.has(p.key))
        n.classList.toggle('pick', key === id && p.key === selection!.part)
      }
  }
  links.replaceChildren(
    svg(
      'defs',
      {},
      svg(
        'marker',
        { id: 'tipend', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
        svg('path', { d: 'M0 0L10 5L0 10z', style: 'fill: var(--vscode-focusBorder); stroke: none' })
      )
    ),
    ...lines.map((x) => {
      const from = place(x.part.nodes[0])
      // Lines leave from the frame's edge, level with the part, so they don't cross it.
      const a = { ...place(drawn.get(x.from)!.frame), y: from.y, h: from.h }
      const b = place(drawn.get(x.to)!.frame)
      const right = b.x >= a.x + a.w / 2
      const p = { x: right ? a.x + a.w : a.x, y: a.y + a.h / 2 }
      const q = { x: right ? b.x - 4 : b.x + b.w + 4, y: Math.min(Math.max(p.y, b.y + 40), b.y + b.h - 40) }
      const bow = Math.max(40, Math.abs(q.x - p.x) / 2) * (right ? 1 : -1)
      return svg('path', { d: `M${p.x} ${p.y}C${p.x + bow} ${p.y} ${q.x - bow} ${q.y} ${q.x} ${q.y}`, 'marker-end': 'url(#tipend)' })
    })
  )
}

// ---- the side ------------------------------------------------------------------------

function row(act: () => void, attrs: Record<string, unknown>, ...kids: Kid[]) {
  return el('li', { ...attrs, tabindex: 0, role: 'button', onclick: act, onkeydown: (e: KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), act()) }, ...kids)
}
const list = (title: string, rows: Kid[]) => (rows.length ? [el('h3', {}, title), el('ul', {}, ...rows)] : [])

function renderSide() {
  const s = state!
  side.style.display = drawn.size ? '' : 'none'
  if (!drawn.size) return
  const d = selection && drawn.get(selection.screen)
  if (d) return side.replaceChildren(...screenSide(d))
  const results = el('div')
  const find = el('input', { class: 'find', type: 'search', placeholder: 'Find a screen or part', 'aria-label': 'Find a screen or part', value: query }) as HTMLInputElement
  find.addEventListener('input', () => {
    query = find.value
    results.replaceChildren(...overview())
  })
  results.replaceChildren(...overview())
  side.replaceChildren(el('h2', {}, s.apps.length === 1 ? s.apps[0].title : s.title), el('div', { class: 'sub' }, plural(drawn.size, 'screen')), find, results)
}

function overview(): Kid[] {
  const s = state!
  const q = query.trim().toLowerCase()
  const has = (...v: (string | undefined)[]) => v.some((x) => x?.toLowerCase().includes(q))
  const screenRow = (id: string, d: Drawn) => row(() => select({ screen: id }, true), {}, d.screen.title, ...(d.screen.route ? [el('div', { class: 'meta' }, d.screen.route)] : []))
  if (q) {
    const screens = [...drawn].filter(([, d]) => has(d.screen.title, d.screen.route, d.screen.id, d.screen.about, ...d.screen.code.map((c) => c.path)))
    // A layout's parts are on many screens, so they are listed once.
    const seen = new Set<string>()
    const parts = [...drawn].flatMap(([id, d]) =>
      [...d.parts.values()].flatMap((p) => {
        const once = p.key[0] === 'l' ? `${d.app.id}/${d.screen.layout}/${p.key}` : `${id}/${p.key}`
        if (seen.has(once) || !(p.e.code?.length || p.e.to) || !has(p.e.label, p.e.about, p.e.detail, ...(p.e.code ?? []).map((c) => c.path))) return []
        seen.add(once)
        return [row(() => select({ screen: id, part: p.key }, true), {}, nameOf(p.e), el('div', { class: 'meta' }, d.screen.title))]
      })
    )
    if (!screens.length && !parts.length) return [el('p', { class: 'note' }, 'Nothing matches.')]
    return [
      ...list(
        'Screens',
        screens.map(([id, d]) => screenRow(id, d))
      ),
      ...list('Parts', parts.slice(0, 60))
    ]
  }
  const lost = [...drawn].filter(([, d]) => lostOf(d).length)
  const missing = s.undrawn.flatMap((u) => [
    ...list(
      s.apps.length > 1 ? `Not drawn yet: ${s.apps.find((a) => a.id === u.app)?.title}` : 'Not drawn yet',
      u.paths.map((p) => row(() => jump({ path: p, startLine: 1 }), { title: 'Open the code' }, p))
    ),
    el('button', { class: 'main', onclick: () => vscode.postMessage({ type: 'copy', text: request(u) }) }, 'Copy request for your agent')
  ])
  const groups = new Map<string, Kid[]>()
  for (const [id, d] of drawn) {
    const name = [s.apps.length > 1 ? d.app.title : '', d.screen.group ?? ''].filter(Boolean).join(' · ') || 'Screens'
    groups.set(name, [...(groups.get(name) ?? []), screenRow(id, d)])
  }
  return [
    ...missing,
    ...list(
      'Lost their code',
      lost.map(([id, d]) => row(() => select({ screen: id }, true), {}, d.screen.title, el('div', { class: 'meta' }, plural(lostOf(d).length, 'link'))))
    ),
    ...[...groups].flatMap(([name, rows]) => list(name, rows))
  ]
}

const request = (u: UiState['undrawn'][number]) => `Draw these new pages on the Clairvoyant UI map (app "${u.app}"), with every part linked to its code:\n${u.paths.map((p) => `- ${p}`).join('\n')}`

const lostOf = (d: Drawn) => [...d.screen.code, ...[...d.parts.values()].filter((p) => p.key[0] === 's').flatMap((p) => p.e.code ?? [])].filter((c) => (c as LiveRef).lost)

const refRow = (c: CodeRef) =>
  row(
    () => jump(c),
    { title: 'Open the code' },
    c.label ?? c.path.split('/').pop()!,
    el('div', { class: 'meta' }, at(c)),
    ...((c as LiveRef).lost ? [el('div', { class: 'lostmsg' }, (c as LiveRef).lost!)] : [])
  )

function screenSide(d: Drawn): Kid[] {
  const id = selection!.screen
  const part = selection!.part ? d.parts.get(selection!.part) : undefined
  const back = (text: string, to: typeof selection) =>
    el('a', { class: 'back', tabindex: 0, role: 'button', onclick: () => select(to), onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && select(to) }, `‹ ${text}`)
  const link = (screen: string, by: string) => row(() => select({ screen }, true), {}, drawn.get(screen)!.screen.title, el('div', { class: 'meta' }, by))
  const all = edges()
  if (part) {
    const to = all.find((x) => x.from === id && x.part === part)?.to
    return [
      back(d.screen.title, { screen: id }),
      el('h2', {}, nameOf(part.e)),
      el('div', { class: 'sub' }, part.key[0] === 'l' ? `${part.e.type} · in the ${d.screen.layout} layout` : part.e.type),
      ...(part.e.about ? [el('p', { class: 'about' }, part.e.about)] : []),
      ...list('Code', (part.e.code ?? []).map(refRow)),
      ...(to ? list('Leads to', [link(to, 'Show it on the board')]) : []),
      ...tours(part.e.code ?? [])
    ]
  }
  const own = [...d.parts.values()].filter((p) => p.e.code?.length).sort((a, b) => (a.nodes[0].compareDocumentPosition(b.nodes[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const partRow = (p: Part) =>
    row(
      () => {
        select({ screen: id, part: p.key })
        jump(p.e.code![0])
      },
      { title: 'Open the code', onmouseenter: () => p.nodes.forEach((n) => n.classList.add('pick')), onmouseleave: () => p.nodes.forEach((n) => n.classList.remove('pick')) },
      nameOf(p.e),
      el('div', { class: 'meta' }, at(p.e.code![0]))
    )
  const out = new Map(all.filter((x) => x.from === id && x.part.key[0] === 's').map((x) => [x.to, nameOf(x.part.e)]))
  const into = new Map(all.filter((x) => x.to === id && x.part.key[0] === 's').map((x) => [x.from, nameOf(x.part.e)]))
  return [
    back('All screens', undefined),
    el('h2', {}, d.screen.title),
    el('div', { class: 'sub' }, [d.screen.route, state!.apps.length > 1 ? d.app.title : d.screen.group].filter(Boolean).join(' · ')),
    ...(d.screen.about ? [el('p', { class: 'about' }, d.screen.about)] : []),
    ...list('Code', d.screen.code.map(refRow)),
    ...list(
      'Leads to',
      [...out].map(([s, by]) => link(s, by))
    ),
    ...list(
      'Reached from',
      [...into].map(([s, by]) => link(s, by))
    ),
    ...tours([...d.screen.code, ...own.filter((p) => p.key[0] === 's').flatMap((p) => p.e.code!)]),
    ...list('Parts', own.filter((p) => p.key[0] === 's').map(partRow)),
    ...list(`Parts of the ${d.screen.layout} layout`, own.filter((p) => p.key[0] === 'l').map(partRow))
  ]
}

// Walkthrough and data flow steps on the same lines.
function tours(refs: CodeRef[]): Kid[] {
  const meets = (x: { path: string; startLine: number; endLine: number }) => refs.some((c) => c.path === x.path && c.startLine <= x.endLine && x.startLine <= (c.endLine ?? c.startLine))
  return list(
    'Tours through here',
    state!.tours.flatMap((t) => {
      const steps = t.steps.flatMap((x, i) => (meets(x) ? [i] : []))
      if (!steps.length) return []
      return [
        row(
          () => vscode.postMessage({ type: 'play', file: t.file, part: t.part, step: steps[0] }),
          { title: `Play from step ${steps[0] + 1}` },
          t.title,
          el('div', { class: 'meta' }, `${steps.length === 1 ? 'Step' : 'Steps'} ${steps.map((i) => i + 1).join(', ')} of ${t.steps.length}`)
        )
      ]
    })
  )
}

// ---- messages --------------------------------------------------------------------------

window.addEventListener('message', (e: MessageEvent<{ type: string; state?: UiState; here?: UiState['here'] }>) => {
  if (e.data.type === 'here' && state) {
    state = { ...state, here: e.data.here }
    return mark()
  }
  if (e.data.type !== 'ui' || !e.data.state) return
  const before = state
  state = e.data.state
  const changed = !before || JSON.stringify([before.apps, before.error]) !== JSON.stringify([state.apps, state.error])
  if (changed) {
    const many = drawn.size
    build()
    if (drawn.size !== many && !selection) touched = false
    if (touched) setView(view)
    else fit()
  }
  const ask = state.select
  let go = false
  if (ask && ask.at > lastSelect) {
    lastSelect = ask.at
    selection = { screen: idOf(ask.app, ask.screen) }
    go = true
  }
  if (selection) {
    const d = drawn.get(selection.screen)
    if (!d) selection = undefined
    else if (selection.part && !d.parts.has(selection.part)) selection = { screen: selection.screen }
  }
  const typing = document.activeElement?.classList.contains('find')
  mark()
  if (changed || go || JSON.stringify([before?.undrawn, before?.tours]) !== JSON.stringify([state.undrawn, state.tours])) {
    const top = side.scrollTop
    renderSide()
    side.scrollTop = top
    if (typing) side.querySelector<HTMLInputElement>('.find')?.focus()
  }
  if (go && selection) zoomTo(selection.screen)
})
vscode.postMessage({ type: 'ready' })
