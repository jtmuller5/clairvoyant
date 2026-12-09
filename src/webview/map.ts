// Runs in the system map's editor tab: draws the whole map, moves around it,
// and shows which walkthroughs and data flows go through what is selected.
import type { api as DiagramApi } from './diagram'
import type { MapArrow, MapBox, MapState } from '../map-state'

declare function acquireVsCodeApi(): { postMessage(m: unknown): void }

const vscode = acquireVsCodeApi()
const canvas = document.getElementById('canvas')!
const side = document.getElementById('side')!
const diagram = () => (window as unknown as { clairvoyantDiagram: typeof DiagramApi }).clairvoyantDiagram

type Selection = { tour: string; step?: number } | { box: string } | undefined

let state: MapState | undefined
let selection: Selection
let hoverStep: number | undefined
let lastSelect = 0

type Kid = Node | string
function el(tag: string, attrs: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElement {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v as EventListener)
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : String(v))
  }
  n.append(...kids)
  return n
}

// A row that works with the mouse and the keyboard.
function row(attrs: Record<string, unknown>, act: () => void, ...kids: Kid[]) {
  const { class: cls, ...rest } = attrs
  return el(
    'li',
    { ...rest, class: `go ${cls ?? ''}`, tabindex: 0, role: 'button', onclick: act, onkeydown: (e: KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), act()) },
    ...kids
  )
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const box = (id: string) => state?.boxes.find((b) => b.id === id)
const tour = (key: string) => state!.tours.find((t) => t.key === key)

// ---- what is lit -------------------------------------------------------------

// The boxes to outline, the arrows to draw, and the boxes to leave unfaded.
function view() {
  const s = state!
  const everything = s.arrows.flatMap((a) => a.elements)
  const elementOf = (id: string) => box(id)?.element ?? []
  const endsOf = (arrows: MapArrow[]) => arrows.flatMap((a) => [a.from, a.to]).flatMap(elementOf)
  if (!selection) return { focus: [], arrows: everything, ends: [] }
  if ('box' in selection) {
    const id = selection.box
    const near = s.arrows.filter((a) => [a.from, a.to].some((end) => end === id || isInside(end, id)))
    return { focus: [elementOf(id)].flat(), arrows: near.flatMap((a) => a.elements), ends: endsOf(near) }
  }
  const t = tour(selection.tour)
  const steps = t?.steps ?? []
  const all = s.arrows.filter((a) => steps.some((x) => x.arrows?.includes(a.id)))
  const lit = [...steps.flatMap((x) => x.focus ?? []).flatMap(elementOf), ...endsOf(all)]
  const at = hoverStep ?? selection.step
  if (at === undefined || !steps[at]) return { focus: [...new Set(lit)], arrows: all.flatMap((a) => a.elements), ends: lit }
  // One step of the tour, with the rest of its path drawn faintly.
  const step = steps[at]
  const now = s.arrows.filter((a) => step.arrows?.includes(a.id))
  const focus = (step.focus ?? []).flatMap(elementOf)
  return { focus: focus.length ? focus : lit, arrows: now.flatMap((a) => a.elements), ends: endsOf(now), trail: all.flatMap((a) => a.elements), lit }
}

function isInside(id: string, around: string): boolean {
  const parent = box(id)?.parent
  return !!parent && (parent === around || isInside(parent, around))
}

// ---- drawing and moving around ------------------------------------------------

interface View {
  x: number
  y: number
  w: number
  h: number
}
let svg: SVGSVGElement | undefined
let whole: View = { x: 0, y: 0, w: 1, h: 1 }
let shown: View | undefined
let drawn = 0

const setView = (v: View) => {
  shown = v
  svg?.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`)
}

// The whole map, in the canvas's shape, never larger than life.
function fitted(): View {
  const cw = canvas.clientWidth || 800
  const ch = canvas.clientHeight || 600
  const scale = Math.min(cw / whole.w, ch / whole.h, 1.4)
  const w = cw / scale
  const h = ch / scale
  return { x: (whole.w - w) / 2, y: (whole.h - h) / 2, w, h }
}

function zoom(factor: number, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  if (!shown) return
  const scale = canvas.clientWidth / shown.w
  const next = Math.min(Math.max(scale * factor, 0.05), 4)
  const k = scale / next
  const px = shown.x + (cx / canvas.clientWidth) * shown.w
  const py = shown.y + (cy / canvas.clientHeight) * shown.h
  touched = true
  setView({ x: px - (px - shown.x) * k, y: py - (py - shown.y) * k, w: shown.w * k, h: shown.h * k })
}

// False until the user moves the map, so it keeps fitting the tab until then.
let touched = false

async function draw() {
  const s = state!
  const mine = ++drawn
  if (!s.boxes.length) {
    svg = undefined
    canvas.replaceChildren(emptyMessage(s))
    return
  }
  await document.fonts.load('20px Excalifont').catch(() => undefined)
  const { svg: next, dx, dy } = await diagram().draw(s.elements, view())
  if (mine !== drawn) return
  const [, , w, h] = (next.getAttribute('viewBox') ?? '0 0 1 1').split(/\s+/).map(Number)
  whole = { x: 0, y: 0, w, h }
  next.removeAttribute('width')
  next.removeAttribute('height')
  next.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  // Clickable outlines over the boxes, containers underneath.
  for (const b of [...s.boxes].sort((a, c) => a.depth - c.depth)) {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    const on = !!selection && 'box' in selection && selection.box === b.id
    for (const [k, v] of Object.entries({
      x: b.x + dx,
      y: b.y + dy,
      width: b.w,
      height: b.h,
      rx: 8,
      class: on ? 'hit on' : 'hit',
      tabindex: 0,
      role: 'button',
      'aria-label': b.label,
      'data-box': b.id
    }))
      r.setAttribute(k, String(v))
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title')
    title.textContent = b.about ?? b.label
    r.append(title)
    r.addEventListener('click', () => !moved && select(on ? undefined : { box: b.id }))
    r.addEventListener('keydown', (e) => e.key === 'Enter' && select(on ? undefined : { box: b.id }))
    next.append(r)
  }
  svg = next
  canvas.replaceChildren(next, tools())
  setView(touched && shown ? shown : fitted())
}

function tools() {
  const button = (text: string, title: string, act: () => void, cls = '') => el('button', { title, 'aria-label': title, class: cls, onclick: act }, text)
  return el(
    'div',
    { class: 'tools', onpointerdown: (e: Event) => e.stopPropagation() },
    button('−', 'Zoom out', () => zoom(1 / 1.3)),
    button('+', 'Zoom in', () => zoom(1.3)),
    button(
      'Fit',
      'Show the whole map',
      () => {
        touched = false
        setView(fitted())
      },
      'wide'
    )
  )
}

function emptyMessage(s: MapState) {
  if (s.error) return el('p', { class: 'empty error' }, s.error)
  return el('p', { class: 'empty' }, 'This project has no system map yet. Ask your agent: “map this system in Clairvoyant”. Walkthroughs written from now on add the pieces they need too.')
}

// Set when a press on the canvas turned into a drag, so it isn't a click.
let moved = false
let press: { x: number; y: number; view: View } | undefined
canvas.addEventListener('pointerdown', (e) => {
  moved = false
  if (e.button === 0 && shown) press = { x: e.clientX, y: e.clientY, view: shown }
})
window.addEventListener('pointermove', (e) => {
  if (!press) return
  const dx = e.clientX - press.x
  const dy = e.clientY - press.y
  if (!moved && Math.hypot(dx, dy) < 4) return
  moved = touched = true
  canvas.classList.add('drag')
  const k = press.view.w / canvas.clientWidth
  setView({ ...press.view, x: press.view.x - dx * k, y: press.view.y - dy * k })
})
window.addEventListener('pointerup', () => {
  press = undefined
  canvas.classList.remove('drag')
})
// Clicking the background clears the selection.
canvas.addEventListener('click', (e) => {
  if (!moved && selection && !(e.target as Element).closest('.hit, .tools')) select(undefined)
})
// A right click opens the code of a box, or of the box around it.
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  let b = box((e.target as Element).closest<SVGElement>('.hit')?.dataset.box ?? '')
  while (b && !b.path) b = b.parent ? box(b.parent) : undefined
  if (b) vscode.postMessage({ type: 'openPath', path: b.path })
})
// Two fingers pan, and a pinch or ⌘ with the wheel zooms.
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    if (!shown) return
    const at = canvas.getBoundingClientRect()
    if (e.ctrlKey || e.metaKey) return zoom(Math.exp(-e.deltaY * 0.008), e.clientX - at.left, e.clientY - at.top)
    const k = shown.w / canvas.clientWidth
    touched = true
    setView({ ...shown, x: shown.x + e.deltaX * k, y: shown.y + e.deltaY * k })
  },
  { passive: false }
)
window.addEventListener('keydown', (e) => e.key === 'Escape' && selection && select(undefined))
new ResizeObserver(() => {
  if (!svg || !shown) return
  if (!touched) return setView(fitted())
  // Keep the scale and the corner, and show more or less of the map.
  const k = shown.w / (lastWidth || canvas.clientWidth)
  setView({ ...shown, w: canvas.clientWidth * k, h: canvas.clientHeight * k })
}).observe(canvas)
let lastWidth = 0
new ResizeObserver(() => (lastWidth = canvas.clientWidth)).observe(canvas)

// ---- the side ----------------------------------------------------------------

function select(next: Selection) {
  selection = next
  hoverStep = undefined
  render()
}

function render() {
  if (!state) return
  renderSide()
  void draw()
}

function renderSide() {
  const s = state!
  const top = side.scrollTop
  side.style.display = s.boxes.length || s.tours.length ? '' : 'none'
  if (selection && 'box' in selection) side.replaceChildren(...boxSide(box(selection.box)!))
  else if (selection) side.replaceChildren(...tourSide(selection.tour))
  else side.replaceChildren(...overview())
  side.scrollTop = top
}

const back = () => el('a', { class: 'back', tabindex: 0, role: 'button', onclick: () => select(undefined), onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && select(undefined) }, '‹ Whole map')

function overview(): Kid[] {
  const s = state!
  const own = s.tours.filter((t) => t.own)
  const list = (kind: string, name: string) => {
    const of = s.tours.filter((t) => t.kind === kind && !t.own)
    return of.length
      ? [
          el('h3', {}, name),
          el(
            'ul',
            {},
            ...of.map((t) =>
              row({}, () => select({ tour: t.key }), el('div', {}, t.title), el('div', { class: 'meta' }, `${plural(t.steps.length, 'step')}${s.running?.key === t.key ? ' · playing' : ''}`))
            )
          )
        ]
      : []
  }
  const covered = coverage()
  const missed = s.boxes.filter((b) => b.type !== 'machine' && b.type !== 'application' && !covered.has(b.id))
  return [
    el('h2', {}, s.title),
    el('div', { class: 'sub' }, `${plural(s.boxes.length, 'box', 'boxes')} · ${plural(s.arrows.length, 'arrow')}`),
    ...(own.length
      ? [
          el(
            'p',
            { class: 'tip' },
            `${own.length === 1 ? '1 saved tour has its own diagram, outside this map' : `${own.length} saved tours have their own diagrams, outside this map`}: ${own.map((t) => t.title).join(', ')}.`
          ),
          el('button', { class: 'main', onclick: () => vscode.postMessage({ type: 'adopt' }) }, 'Add to the map')
        ]
      : []),
    ...list('walkthrough', 'Walkthroughs'),
    ...list('flow', 'Data flows'),
    ...(missed.length && s.tours.length ? [el('h3', {}, 'Not in any tour'), el('ul', {}, ...missed.map((b) => row({}, () => select({ box: b.id }), b.label)))] : [])
  ]
}

// The boxes some tour's step focuses, or shows an arrow to.
function coverage() {
  const out = new Set<string>()
  for (const t of state!.tours) {
    if (t.own) continue
    for (const x of t.steps) {
      for (const id of x.focus ?? []) out.add(id)
      for (const a of state!.arrows) if (x.arrows?.includes(a.id)) out.add(a.from).add(a.to)
    }
  }
  return out
}

function tourSide(key: string): Kid[] {
  const t = tour(key)
  if (!t) return [back()]
  const sel = selection as { tour: string; step?: number }
  const touches = (x: (typeof t.steps)[number]) => (x.focus ?? []).map((id) => box(id)?.label).filter(Boolean)
  const step = (i: number) => {
    hoverStep = i
    void draw()
  }
  return [
    back(),
    el('h2', {}, t.title),
    el('div', { class: 'sub' }, `${t.kind === 'flow' ? 'Data flow' : 'Walkthrough'} · ${plural(t.steps.length, 'step')}`),
    ...(t.own ? [el('p', { class: 'tip' }, 'This one has its own diagram, so it isn’t on the map.')] : []),
    el('button', { class: 'main', onclick: () => play(t, 0) }, state!.running?.key === key ? 'Start again' : 'Play'),
    el('h3', {}, 'Steps'),
    el(
      'ol',
      { onmouseleave: () => step(undefined as unknown as number) },
      ...t.steps.map((x, i) =>
        row(
          { class: `step${sel.step === i ? ' on' : ''}`, title: 'Play from this step', onmouseenter: () => step(i) },
          () => play(t, i),
          el('span', { class: 'n' }, String(i + 1)),
          el('div', {}, x.title, el('div', { class: 'meta' }, touches(x).join(', ')))
        )
      )
    )
  ]
}

const play = (t: { file: string; part?: number }, step: number) => vscode.postMessage({ type: 'play', file: t.file, part: t.part, step })

function boxSide(b: MapBox): Kid[] {
  const s = state!
  const parent = b.parent ? box(b.parent) : undefined
  const within = (id: string) => id === b.id || isInside(id, b.id)
  const arrowRow = (a: MapArrow) => {
    const out = within(a.from)
    const other = box(out ? a.to : a.from)!
    const sign = a.both ? '↔' : out ? '→' : '←'
    return row({}, () => select({ box: other.id }), `${sign} ${other.label}`, el('div', { class: 'meta' }, [a.label, a.kind].filter(Boolean).join(' · ')))
  }
  const arrows = s.arrows.filter((a) => within(a.from) !== within(a.to))
  const kids = s.boxes.filter((x) => x.parent === b.id)
  // Every step that focuses this box or something in it, or shows an arrow to it.
  const uses = s.tours
    .filter((t) => !t.own)
    .map((t) => ({ t, at: t.steps.flatMap((x, i) => (x.focus?.some(within) || x.arrows?.some((id) => s.arrows.some((a) => a.id === id && (within(a.from) || within(a.to)))) ? [i] : [])) }))
    .filter((u) => u.at.length)
  return [
    back(),
    el('h2', {}, b.label),
    el('div', { class: 'sub' }, [b.type, b.detail].filter(Boolean).join(' · '), ...(parent ? [' · in ', el('span', { class: 'link', onclick: () => select({ box: parent.id }) }, parent.label)] : [])),
    ...(b.path ? [el('span', { class: 'link path', title: 'Open the code', onclick: () => vscode.postMessage({ type: 'openPath', path: b.path }) }, b.path)] : []),
    ...(b.about ? [el('p', { class: 'about' }, b.about)] : []),
    ...(kids.length ? [el('h3', {}, 'Inside'), el('ul', {}, ...kids.map((k) => row({}, () => select({ box: k.id }), k.label)))] : []),
    ...(arrows.length ? [el('h3', {}, 'Connections'), el('ul', {}, ...arrows.map(arrowRow))] : []),
    el('h3', {}, 'Tours through here'),
    uses.length
      ? el(
          'ul',
          {},
          ...uses.map(({ t, at }) =>
            row(
              { title: `Play from step ${at[0] + 1}` },
              () => play(t, at[0]),
              t.title,
              el('div', { class: 'meta' }, `${at.length === 1 ? 'Step' : 'Steps'} ${at.map((i) => i + 1).join(', ')} of ${t.steps.length}`)
            )
          )
        )
      : el('p', { class: 'tip' }, 'None yet. Ask your agent for a walkthrough of it.')
  ]
}

// ---- messages ------------------------------------------------------------------

window.addEventListener('message', (e: MessageEvent<{ type: string; state: MapState }>) => {
  if (e.data.type !== 'map') return
  const before = state
  state = e.data.state
  const { select: ask, running } = state
  if (ask && ask.at > lastSelect) {
    lastSelect = ask.at
    selection = ask.key && tour(ask.key) ? { tour: ask.key } : undefined
  }
  // What was selected may be gone.
  if (selection && ('box' in selection ? !box(selection.box) : !tour(selection.tour))) selection = undefined
  // A selected tour that is playing lights the step it is on.
  if (selection && 'tour' in selection) selection = { tour: selection.tour, step: running?.key === selection.tour ? running.step : undefined }
  if (JSON.stringify(before?.elements) !== JSON.stringify(state.elements)) touched = false
  render()
})
vscode.postMessage({ type: 'ready' })
