import { layout, type ArchitectureSpec } from './diagram'
import { boxesOf, type SystemMap } from './map-model'
import type { Tour } from './map'

// What the map tab shows, worked out once here so the page only draws it.

export interface MapBox {
  id: string
  // The id of its rectangle in the drawing, and where that is.
  element: string
  x: number
  y: number
  w: number
  h: number
  label: string
  // What kind of box: machine, application, or a process kind.
  type: string
  detail?: string
  about?: string
  path?: string
  parent?: string
  depth: number
}

export interface MapArrow {
  id: string
  from: string
  to: string
  label?: string
  kind: string
  both: boolean
  elements: string[]
}

export interface MapState {
  title: string
  error?: string
  elements: unknown[]
  boxes: MapBox[]
  arrows: MapArrow[]
  tours: Tour[]
  // The walkthrough being played, if it is one of the tours.
  running?: { key: string; step: number }
  // Set by the extension to light up a tour; `at` tells a new request from an old one.
  select?: { key?: string; at: number }
}

export function mapState(map: SystemMap | undefined, title: string, tours: Tour[]): MapState {
  if (!map) return { title, elements: [], boxes: [], arrows: [], tours }
  const drawing = layout(map as ArchitectureSpec)
  const rects = new Map(drawing.elements.map((e) => [e.id as string, e as { x: number; y: number; width: number; height: number }]))
  const infos = boxesOf(map)
  const byId = new Map(infos.map((b) => [b.id, b]))
  const depth = (id: string): number => {
    const p = byId.get(id)?.parent
    return p ? 1 + depth(p) : 0
  }
  return {
    title: map.title,
    elements: drawing.elements,
    boxes: infos.flatMap((b) => {
      const element = drawing.boxes[b.id]
      const r = rects.get(element)
      if (!r) return []
      const n = b.node as { label: string; detail?: string; about?: string; path?: string; kind?: string; port?: number; processes?: unknown[] }
      const type = !b.parent ? 'machine' : n.processes?.length ? 'application' : (n.kind ?? 'service')
      const label = n.port ? `${n.label} :${n.port}` : n.label
      return [{ id: b.id, element, x: r.x, y: r.y, w: r.width, h: r.height, label, type, detail: n.detail, about: n.about, path: n.path, parent: b.parent, depth: depth(b.id) }]
    }),
    arrows: (map.arrows ?? []).map((a) => ({ id: a.id, from: a.from, to: a.to, label: a.label, kind: a.kind ?? 'call', both: !!a.both, elements: drawing.arrows[a.id]?.elements ?? [] })),
    tours
  }
}
