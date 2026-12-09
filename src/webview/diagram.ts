// Runs in the walkthrough panel's webview. Turns an Excalidraw skeleton into
// an SVG with Excalidraw's own renderer, and lights up the boxes the current
// step focuses on while fading the rest.
import { convertToExcalidrawElements, exportToBlob, exportToSvg, getCommonBounds } from '@excalidraw/excalidraw'

type Element = ReturnType<typeof convertToExcalidrawElements>[number]

const FOCUS_STROKE = '#e8590c'
const FADED = 25
const TRAIL = 38

const converted = new Map<string, Element[]>()

function elementsFor(skeleton: unknown[]): Element[] {
  const key = JSON.stringify(skeleton)
  let out = converted.get(key)
  if (!out) {
    out = convertToExcalidrawElements(skeleton as Parameters<typeof convertToExcalidrawElements>[0], { regenerateIds: false })
    converted.set(key, out)
  }
  return out
}

const inside = (a: Element, b: Element) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height

// What a step shows: the boxes it outlines, the arrow elements it draws, and
// the boxes those arrows join.
interface View {
  focus: string[]
  arrows: string[]
  ends: string[]
  // Arrow elements of earlier steps, drawn faint, and boxes kept unfaded.
  trail?: string[]
  lit?: string[]
  // False shows the whole drawing on every step, with no movement.
  zoom?: boolean
}

const isArrowPart = (e: Element) => e.type === 'arrow' || e.id.startsWith('al_')

// Arrows the step doesn't name are drawn fully transparent, not removed, so
// the drawing keeps the same bounds on every step.
// A box is lit when it is focused, holds a focused box, or sits inside one;
// the boxes at the ends of a shown arrow are lit too. Text follows its
// container, or the smallest box around it. Text outside every box (the
// title) stays lit.
function highlight(all: Element[], view: View): Element[] {
  const elements = all.map((e) => (isArrowPart(e) && !view.arrows.includes(e.id) ? ({ ...e, opacity: view.trail?.includes(e.id) ? TRAIL : 0 } as Element) : e))
  const { focus } = view
  if (!focus.length) return elements
  const rects = elements.filter((e) => e.type === 'rectangle' && !isArrowPart(e))
  const focused = rects.filter((r) => focus.includes(r.id))
  if (!focused.length) return elements
  const lit = new Set(rects.filter((r) => view.ends.includes(r.id) || view.lit?.includes(r.id) || focused.some((f) => f === r || inside(f, r) || inside(r, f))).map((r) => r.id))
  const owner = (e: Element): Element | undefined => {
    if ('containerId' in e && e.containerId) return rects.find((r) => r.id === e.containerId)
    return rects.filter((r) => inside(e, r)).sort((a, b) => a.width * a.height - b.width * b.height)[0]
  }
  return elements.map((e) => {
    if (isArrowPart(e)) return e
    if (e.type === 'rectangle') {
      if (focus.includes(e.id)) return { ...e, strokeColor: FOCUS_STROKE, strokeWidth: 4, strokeStyle: 'solid' }
      return lit.has(e.id) ? e : { ...e, opacity: FADED }
    }
    const box = owner(e)
    return !box || lit.has(box.id) ? e : { ...e, opacity: FADED }
  }) as Element[]
}

const appState = { exportBackground: true, viewBackgroundColor: '#ffffff', exportWithDarkMode: false }

// ---- zoom ------------------------------------------------------------------
// Each step zooms to the boxes it outlines and the arrows it shows. The view
// is the SVG's viewBox, so moving between steps is one animated change of
// four numbers, and zooming out is the same change back to the whole drawing.

interface Box {
  x: number
  y: number
  w: number
  h: number
}

const EXPORT_PAD = 16
const AROUND = 44 // space kept around what a step focuses
const MAX_SCALE = 1.25 // never draw larger than this many pixels per unit
const MAX_HEIGHT = 0.5 // of the panel's height
const MIN_SHAPE = 0.5 // the frame's height is at least this share of its width
const DURATION = 520

let svg: SVGSVGElement | undefined
let whole: Box = { x: 0, y: 0, w: 1, h: 1 }
let target: Box = whole
// What the viewBox shows now. Kept across steps so each step starts where
// the last one ended.
let shown: Box | undefined
let out = false
let frame = 0
let onZoom: (() => void) | undefined

const setView = (b: Box) => svg?.setAttribute('viewBox', `${b.x} ${b.y} ${b.w} ${b.h}`)

function animate(to: Box) {
  clearTimeout(frame)
  const from = shown ?? to
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || (from.x === to.x && from.y === to.y && from.w === to.w && from.h === to.h)) {
    shown = to
    return setView(to)
  }
  const start = performance.now()
  // A timer, not animation frames: frames stop while the panel is hidden,
  // which would leave the view stuck halfway.
  const tick = () => {
    const t = Math.min((performance.now() - start) / DURATION, 1)
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
    shown = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, w: from.w + (to.w - from.w) * e, h: from.h + (to.h - from.h) * e }
    setView(shown)
    if (t < 1) frame = window.setTimeout(tick, 16)
  }
  tick()
}

// The size the drawing gets on the page: as wide as the panel, and as tall
// as the whole drawing needs at that width, within limits. A wide drawing
// still gets a frame half as tall as it is wide, so a zoomed view has room.
// No frame is taller than half the panel.
function pageSize(container: HTMLElement) {
  const width = container.clientWidth || 400
  return { width, height: Math.min(Math.max((width * whole.h) / whole.w, width * MIN_SHAPE), window.innerHeight * MAX_HEIGHT) }
}

// The part of the drawing a step zooms to, in the SVG's coordinates.
function targetFor(elements: Element[], view: View, page: { width: number; height: number }): Box {
  const ids = new Set([...view.focus, ...view.ends, ...view.arrows])
  const named = elements.filter((e) => ids.has(e.id))
  if (!named.length || view.zoom === false) return whole
  // Every box is shown with the box directly around it, so a step about one
  // box keeps its neighbours in view: a process brings its application, or
  // its machine when it has no application, and an application brings its
  // machine. This goes by nesting alone, so it holds for any kind of box.
  const boxes = elements.filter((e) => e.type === 'rectangle' && !isArrowPart(e))
  const parentOf = (e: Element) => boxes.filter((b) => b !== e && inside(e, b)).sort((a, b) => a.width * a.height - b.width * b.height)[0]
  const apps = named.filter((n) => n.type === 'rectangle' && !isArrowPart(n)).flatMap((n) => parentOf(n) ?? [])
  const parts = [...named, ...apps]
  const [minX, minY] = getCommonBounds(elements)
  const [x1, y1, x2, y2] = getCommonBounds(parts)
  let w = x2 - x1 + 2 * AROUND
  let h = y2 - y1 + 2 * AROUND
  const cx = (x1 + x2) / 2 - minX + EXPORT_PAD
  const cy = (y1 + y2) / 2 - minY + EXPORT_PAD
  // Not closer than MAX_SCALE, and the same shape as the space on the page.
  w = Math.max(w, page.width / MAX_SCALE)
  h = Math.max(h, page.height / MAX_SCALE)
  const shape = page.width / page.height
  if (w / h < shape) w = h * shape
  else h = w / shape
  // A view that shows nearly everything might as well show everything.
  if (w >= whole.w * 0.88 && h >= whole.h * 0.88) return whole
  const place = (c: number, size: number, max: number) => (size >= max ? (max - size) / 2 : Math.min(Math.max(c - size / 2, 0), max - size))
  return { x: place(cx, w, whole.w), y: place(cy, h, whole.h), w, h }
}

async function render(container: HTMLElement, skeleton: unknown[], view: View, changed?: () => void) {
  const elements = elementsFor(skeleton)
  const next = await exportToSvg({
    elements: highlight(elements, view),
    appState,
    files: null,
    exportPadding: EXPORT_PAD,
    skipInliningFonts: true
  })
  const [, , w, h] = (next.getAttribute('viewBox') ?? '0 0 1 1').split(/\s+/).map(Number)
  whole = { x: 0, y: 0, w, h }
  svg = next
  onZoom = changed
  const fit = () => {
    const page = pageSize(container)
    next.style.height = `${page.height}px`
    target = targetFor(elements, view, page)
  }
  next.removeAttribute('width')
  next.removeAttribute('height')
  next.style.width = '100%'
  fit()
  // Start from the last step's view, then move to this step's.
  if (view.zoom === false) shown = whole
  setView(shown ?? whole)
  shown ??= whole
  container.replaceChildren(next)
  out = false
  animate(target)
  onZoom?.()
  resize?.disconnect()
  resize = new ResizeObserver(() => {
    if (svg !== next) return
    fit()
    animate(out ? whole : target)
    onZoom?.()
  })
  resize.observe(container)
}

let resize: ResizeObserver | undefined

// Switches between the step's view and the whole drawing.
function toggleZoom() {
  if (!canZoom()) return
  out = !out
  animate(out ? whole : target)
  onZoom?.()
}

const canZoom = () => target !== whole
const zoomedOut = () => out

// A PNG at twice the size, for the clipboard.
function png(skeleton: unknown[], view: View): Promise<Blob> {
  return exportToBlob({
    elements: highlight(elementsFor(skeleton), view),
    appState: { ...appState, exportScale: 2 },
    files: null,
    exportPadding: 16,
    mimeType: 'image/png'
  })
}

// The drawing as an SVG on its own, for a page that moves around it itself,
// with where the drawing's (0, 0) is in the SVG.
async function draw(skeleton: unknown[], view: View) {
  const elements = elementsFor(skeleton)
  const svg = await exportToSvg({ elements: highlight(elements, view), appState, files: null, exportPadding: EXPORT_PAD, skipInliningFonts: true })
  const [minX, minY] = getCommonBounds(elements)
  return { svg, dx: EXPORT_PAD - minX, dy: EXPORT_PAD - minY }
}

export const api = { render, draw, png, toggleZoom, canZoom, zoomedOut }
;(window as unknown as { clairvoyantDiagram: typeof api }).clairvoyantDiagram = api
