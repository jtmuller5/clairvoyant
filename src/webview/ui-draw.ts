// Draws one mockup element. Text goes in as text, never as HTML.
import { icons } from 'lucide'
import { iconKey, type UiElement } from '../ui-model'

export type Kid = Node | string
export function el(tag: string, attrs: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElement {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v as EventListener)
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : String(v))
  }
  n.append(...kids)
  return n
}

const NS = 'http://www.w3.org/2000/svg'
export function svg(tag: string, attrs: Record<string, unknown>, ...kids: Node[]) {
  const n = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
  n.append(...kids)
  return n
}

function icon(name: string): Node {
  const shapes = (icons as unknown as Record<string, [string, Record<string, string>][] | undefined>)[iconKey(name)]
  return svg('svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ...(shapes ? shapes.map(([t, a]) => svg(t, a)) : [svg('circle', { cx: 12, cy: 12, r: 8 })]))
}

const initials = (s = '') =>
  s
    .split(/\s+/)
    .map((w) => w[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase()

const span = (text: string, cls = '') => el('span', { class: cls }, text)
const opt = (text: string | undefined, cls = '') => (text ? [span(text, cls)] : [])
const optIcon = (e: UiElement) => (e.icon ? [icon(e.icon)] : [])
// A label with its detail underneath.
const stacked = (e: UiElement, cls: string) => el('div', { class: cls }, ...(e.label ? [el('div', {}, e.label)] : []), ...(e.detail ? [el('div', { class: 'detail' }, e.detail)] : []))

function field(e: UiElement, end: Node[] = []) {
  return [...opt(e.label, 'lab'), el('div', { class: 'box' }, ...optIcon(e), span(e.detail ?? '', 'val'), ...end)]
}

// A made-up line or bars, the same every time.
function plot(e: UiElement) {
  const h = e.height ?? 130
  const points = [0.55, 0.4, 0.62, 0.48, 0.7, 0.6, 0.82, 0.68, 0.9]
  const bars = /bar/i.test(e.detail ?? '')
  const x = (i: number) => (i * 300) / (points.length - 1)
  const body = bars
    ? points.map((p, i) => svg('rect', { x: i * 33.3 + 4, y: 100 - p * 95, width: 24, height: p * 95, rx: 3, fill: 'var(--accent)' }))
    : [svg('polyline', { points: points.map((p, i) => `${x(i)},${100 - p * 95}`).join(' '), fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2.5, 'vector-effect': 'non-scaling-stroke' })]
  return svg('svg', { class: 'plot', viewBox: '0 0 300 100', preserveAspectRatio: 'none', height: h }, ...body)
}

export interface Drawer {
  // Called for each element drawn, to make it clickable.
  made(node: HTMLElement, e: UiElement, key: string): void
  // Sheets, dialogs and floating buttons go over the whole frame.
  frame: HTMLElement
  // What goes where the layout's slot is.
  slot?: () => Node[]
}

export function drawAll(els: UiElement[], d: Drawer, prefix: string): Node[] {
  return els.flatMap((e, i) => draw(e, d, `${prefix}${i}`))
}

function draw(e: UiElement, d: Drawer, key: string): Node[] {
  const out: Node[] = []
  for (let n = 0; n < (e.repeat ?? 1); n++) {
    const node = one(e, d, key)
    style(node, e)
    d.made(node, e, key)
    if (e.type === 'sheet' || e.type === 'dialog') d.frame.append(el('div', { class: `scrim ${e.type === 'sheet' ? 'low' : 'mid'}` }, node))
    else if (e.type === 'fab') d.frame.append(node)
    else out.push(node)
    if (e.type === 'bottombar') d.frame.classList.add('hasbar')
  }
  return out
}

function one(e: UiElement, d: Drawer, key: string): HTMLElement {
  const box = (cls: string, ...kids: Kid[]) => el('div', { class: `e ${cls}` }, ...kids)
  const inner = () => drawAll(e.children ?? [], d, `${key}.`)
  switch (e.type) {
    case 'appbar':
      return box('appbar', ...optIcon(e), stacked(e, 'ttl'), ...inner())
    case 'sidebar':
      return box('sidebar', ...opt(e.label, 'ttl'), ...inner())
    case 'card':
    case 'sheet':
    case 'dialog':
      return box(e.type, ...(e.label || e.detail ? [stacked(e, 'ttl2')] : []), ...inner())
    case 'listitem':
      return box('listitem', ...optIcon(e), ...(e.label || e.detail ? [stacked(e, 'grow-text')] : []), ...inner())
    case 'column':
    case 'row':
    case 'grid':
    case 'list':
    case 'bottombar':
    case 'nav':
    case 'tabs': {
      const n = box(e.type, ...(e.label && e.type !== 'row' ? [el('div', { class: 'heading small' }, e.label)] : []), ...inner())
      if (e.type === 'grid') n.style.gridTemplateColumns = `repeat(${e.columns ?? 2}, minmax(0, 1fr))`
      return n
    }
    case 'slot':
      return box('slot grow', ...(d.slot?.() ?? []))
    case 'heading':
      return box('heading', e.label ?? '', ...(e.detail ? [el('div', { class: 'detail' }, e.detail)] : []))
    case 'text':
      return box('text', ...optIcon(e), e.label ?? '', ...(e.detail ? [el('div', { class: 'detail' }, e.detail)] : []))
    case 'link':
      return box('link', e.label ?? '')
    case 'button':
    case 'fab':
      return box(e.type === 'button' && !e.label && !e.tone ? 'button bare' : e.type, ...optIcon(e), ...opt(e.label))
    case 'icon':
      return box('icon', icon(e.icon ?? 'circle'))
    case 'input':
    case 'textarea':
      return box(`field ${e.type}`, ...field(e))
    case 'select':
      return box('field select', ...field(e, [icon('chevron-down')]))
    case 'toggle':
    case 'checkbox':
    case 'radio':
      return box(`check ${e.type}`, el('span', { class: 'mark' }), stacked(e, 'txt'))
    case 'navitem':
    case 'tab':
      return box(e.type, ...optIcon(e), ...opt(e.label))
    case 'chip':
    case 'badge':
      return box(e.type, ...optIcon(e), ...opt(e.label))
    case 'avatar':
      return box('avatar', ...(e.icon ? [icon(e.icon)] : [initials(e.label)]))
    case 'image':
      return box('image', icon(e.icon ?? 'image'), ...opt(e.label))
    case 'chart':
      return box('chart', ...opt(e.label, 'detail'), plot(e))
    case 'table':
      return box(
        'tablewrap',
        el(
          'table',
          { class: 'table' },
          ...(e.items?.length ? [el('tr', {}, ...e.items.map((t) => el('th', {}, t)))] : []),
          ...(e.rows ?? []).map((r) => el('tr', {}, ...r.map((t) => el('td', {}, t))))
        )
      )
    case 'code':
      return box('codeblock', e.label ?? '')
    default:
      return box(e.type)
  }
}

function style(n: HTMLElement, e: UiElement) {
  if (e.grow) n.classList.add('grow')
  if (e.active) n.classList.add('active')
  if (e.tone) n.classList.add(`t-${e.tone}`)
  if (e.size) n.classList.add(e.size)
  if (e.align === 'between') n.classList.add('ju-between')
  else if (e.align) {
    const across = ['row', 'appbar', 'nav', 'tabs', 'bottombar'].includes(e.type) && e.align !== 'stretch'
    n.classList.add(across && e.align !== 'start' ? `ju-${e.align}` : `al-${e.align}`)
  }
  if (e.width) Object.assign(n.style, { width: `${e.width}px`, maxWidth: '100%', flexShrink: '0' })
  if (e.height && e.type !== 'chart') n.style.minHeight = `${e.height}px`
  if (e.type === 'spacer' && (e.width || e.height)) n.classList.add('fixed')
  if (e.gap !== undefined) n.style.gap = `${e.gap}px`
  if (e.pad !== undefined) n.style.padding = `${e.pad}px`
  if (e.color) n.style.color = e.color
  if (e.background) n.style.background = e.background
}
