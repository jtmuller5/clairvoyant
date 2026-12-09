import { arrowProblem, layout, machinesOf, type Arrow, type ArchitectureSpec, type Machine, type Process } from './diagram'

// The system map: one architecture diagram of the whole project. Walkthroughs
// and data flows name its boxes and arrows by id, and show only the part of it
// they use. This file is the pure part: no VS Code and no disk.

// Every box and arrow in a map has an id. Boxes can say what they are and
// where their code is.
export type SystemMap = ArchitectureSpec

// The ids a walkthrough or one of its steps names.
export interface Refs {
  focus?: string[]
  arrows?: string[]
}

export interface BoxInfo {
  id: string
  node: Machine | Process
  // The box directly around this one. A machine has none.
  parent?: string
  machine: string
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'box'
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

function unused(id: string, taken: (id: string) => boolean) {
  if (!taken(id)) return id
  for (let n = 2; ; n++) if (!taken(`${id}-${n}`)) return `${id}-${n}`
}

// Every box of a spec, machines first, each before the boxes inside it. A box
// without an id gets the one layout() gives it.
export function boxesOf(spec: ArchitectureSpec): BoxInfo[] {
  const out: BoxInfo[] = []
  for (const m of machinesOf(spec)) {
    out.push({ id: m.id, node: m, machine: m.id })
    for (const p of m.processes) {
      const pid = p.id ?? `${m.id}_${p.label}`
      out.push({ id: pid, node: p, parent: m.id, machine: m.id })
      for (const c of p.processes ?? []) out.push({ id: c.id ?? `${pid}_${c.label}`, node: c, parent: pid, machine: m.id })
    }
  }
  return out
}

// The part of a map some steps use: the boxes they focus, the arrows they
// show, the boxes those arrows join, and the machine and application around
// each, in the places the map has them. A machine or application that is named on its own, with nothing
// inside it named, brings everything inside it. Undefined when the steps name
// nothing the map has.
export function subset(map: SystemMap, steps: Refs[]): SystemMap | undefined {
  const boxes = boxesOf(map)
  const known = new Set(boxes.map((b) => b.id))
  const wanted = new Set(steps.flatMap((s) => s.arrows ?? []))
  const arrows = (map.arrows ?? []).filter((a) => wanted.has(a.id) && known.has(a.from) && known.has(a.to))
  const named = new Set([...steps.flatMap((s) => s.focus ?? []).filter((id) => known.has(id)), ...arrows.flatMap((a) => [a.from, a.to])])
  if (!named.size) return undefined
  const inside = (id: string) => boxes.filter((b) => b.parent === id || (b.machine === id && b.id !== id))
  const keep = new Set(named)
  for (const id of named) {
    const below = inside(id)
    if (!below.some((b) => named.has(b.id))) for (const b of below) keep.add(b.id)
  }
  for (const b of boxes) if (keep.has(b.id) && b.parent) keep.add(b.parent).add(b.machine)
  const machines = machinesOf(map)
    .filter((m) => keep.has(m.id))
    .map((m) => ({
      ...m,
      processes: m.processes.filter((p) => keep.has(p.id!)).map((p) => (p.processes ? { ...p, processes: p.processes.filter((c) => keep.has(c.id!)) } : p))
    }))
  const drawn = layout(map)
  const x = new Map(drawn.elements.map((e) => [e.id, e.x as number]))
  const order = Object.fromEntries(boxes.map((b) => [b.id, x.get(drawn.boxes[b.id]) ?? 0]))
  return { title: map.title, machines, arrows, order }
}

// What is wrong with a map, or undefined when it is fine.
export function mapProblem(map: SystemMap): string | undefined {
  const seen = new Set<string>()
  for (const b of boxesOf(map)) {
    if (!b.node.id) return `"${b.node.label}" has no id`
    if (seen.has(b.id)) return `Two boxes have the id ${b.id}`
    seen.add(b.id)
  }
  for (const m of machinesOf(map)) {
    if (!m.processes.length) return `Machine ${m.id} has no processes. Add one, or remove the machine`
    for (const p of m.processes) {
      const deep = p.processes?.find((c) => c.processes?.length)
      if (deep) return `${deep.id} is inside an application, so it can't contain processes`
    }
  }
  return arrowProblem(map)
}

// What is wrong with the ids some steps name, or undefined when the spec has
// them all.
export function refProblem(spec: ArchitectureSpec, steps: Refs[]): string | undefined {
  const boxes = boxesOf(spec).map((b) => b.id)
  const arrows = (spec.arrows ?? []).map((a) => a.id)
  const noArrow = [...new Set(steps.flatMap((s) => s.arrows ?? []).filter((id) => !arrows.includes(id)))]
  if (noArrow.length) return `Unknown arrow ids: ${noArrow.join(', ')}. The diagram has: ${arrows.join(', ') || 'no arrows'}`
  const noBox = [...new Set(steps.flatMap((s) => s.focus ?? []).filter((id) => !boxes.includes(id)))]
  if (noBox.length) return `Unknown focus ids: ${noBox.join(', ')}. The diagram has: ${boxes.join(', ')}`
}

export interface Adopted {
  map: SystemMap
  // Ids in the spec, and arrow ids in the spec, to their ids in the map.
  boxes: Map<string, string>
  arrows: Map<string, string>
  // Arrows with no place in the map, such as one between two boxes that
  // turned out to be the same.
  dropped: Set<string>
  // What the map gained.
  added: string[]
}

// Adds a walkthrough's own diagram to the map. What the map already has stays
// as it is, apart from details it lacked; only missing boxes and arrows are
// added. A box is the same one when its id or name matches inside the same
// machine, and an arrow when it joins the same boxes with the same kind and
// label. An id the map uses for something else gets a number.
export function adopt(base: SystemMap, spec: ArchitectureSpec): Adopted {
  const map = clone({ ...base, machines: machinesOf(base), arrows: base.arrows ?? [] }) as SystemMap & { arrows: Arrow[] }
  const boxes = new Map<string, string>()
  const arrows = new Map<string, string>()
  const dropped = new Set<string>()
  const added: string[] = []
  const taken = (id: string) => boxesOf(map).some((b) => b.id === id)
  const match = (a: { id?: string; label: string }, b: { id?: string; label: string }) => (!!a.id && a.id === b.id) || same(a.label, b.label)
  const fill = (into: Machine | Process, from: Machine | Process) => {
    for (const k of ['detail', 'kind', 'port', 'about', 'path'] as const) {
      const src = from as unknown as Record<string, unknown>
      const dst = into as unknown as Record<string, unknown>
      if (dst[k] === undefined && src[k] !== undefined) dst[k] = src[k]
    }
  }

  for (const m of machinesOf(spec)) {
    let machine = map.machines.find((x) => x.id === m.id) ?? map.machines.find((x) => same(x.label, m.label))
    if (!machine) {
      machine = { ...m, id: unused(m.id, taken), processes: [] }
      map.machines.push(machine)
      added.push(machine.id)
    }
    fill(machine, m)
    boxes.set(m.id, machine.id)

    const place = (p: Process, key: string, siblings: Process[]): Process => {
      const all = machine.processes.flatMap((x) => [x, ...(x.processes ?? [])])
      // An id match anywhere in the machine beats a name match beside it.
      let box = all.find((x) => p.id && x.id === p.id) ?? siblings.find((x) => match(p, x)) ?? all.find((x) => match(p, x))
      if (!box) {
        const { processes: _, ...own } = p
        box = { ...own, id: unused(p.id ?? slug(p.label), taken) }
        siblings.push(box)
        added.push(box.id!)
      }
      fill(box, p)
      boxes.set(key, box.id!)
      return box
    }
    for (const p of m.processes) {
      const key = p.id ?? `${m.id}_${p.label}`
      const box = place(p, key, machine.processes)
      if (!p.processes?.length) continue
      // A box that the map has inside an application can't hold others, so
      // they go beside it.
      const around = machine.processes.find((x) => x.processes?.includes(box))
      const siblings = around ? around.processes! : (box.processes ??= [])
      for (const c of p.processes) place(c, c.id ?? `${key}_${c.label}`, siblings)
      if (!box.processes?.length) delete box.processes
    }
  }

  const list = boxesOf(map)
  const holds = (a: string, b: string) => list.some((x) => x.id === b && (x.parent === a || (x.machine === a && x.id !== a)))
  for (const a of spec.arrows ?? []) {
    const from = boxes.get(a.from)
    const to = boxes.get(a.to)
    if (!from || !to || from === to || holds(from, to) || holds(to, from)) {
      dropped.add(a.id)
      continue
    }
    const joins = (x: Arrow) => (x.from === from && x.to === to) || (!!x.both && !!a.both && x.from === to && x.to === from)
    const alike = (x: Arrow) => (x.kind ?? 'call') === (a.kind ?? 'call') && !!x.both === !!a.both && same(x.label ?? '', a.label ?? '')
    let hit = map.arrows.find((x) => x.id === a.id && joins(x)) ?? map.arrows.find((x) => joins(x) && alike(x))
    if (!hit) {
      hit = { ...a, id: unused(a.id, (id) => map.arrows.some((x) => x.id === id)), from, to }
      map.arrows.push(hit)
      added.push(hit.id)
    }
    arrows.set(a.id, hit.id)
  }
  return { map, boxes, arrows, dropped, added }
}

// A step's ids after adopt(). Ids the diagram didn't have are the map's own.
export function renamed<T extends Refs>(step: T, to: Pick<Adopted, 'boxes' | 'arrows' | 'dropped'>): T {
  const out = { ...step }
  if (step.focus) out.focus = [...new Set(step.focus.map((id) => to.boxes.get(id) ?? id))]
  if (step.arrows) out.arrows = [...new Set(step.arrows.filter((id) => !to.dropped.has(id)).map((id) => to.arrows.get(id) ?? id))]
  return out
}

export interface MapEdit {
  title?: string
  machines?: (Partial<Machine> & { id: string })[]
  arrows?: (Partial<Arrow> & { id: string })[]
  remove?: string[]
}

// Changes a map. Boxes and arrows are matched by id: a known one gets the
// fields sent, a new one is added, and a process listed under another parent
// moves there. Removing a box removes what is inside it and its arrows.
// Throws when the result isn't a map.
export function edit(base: SystemMap, change: MapEdit): SystemMap {
  const map = clone({ ...base, machines: machinesOf(base), arrows: base.arrows ?? [] }) as SystemMap & { arrows: Arrow[] }
  if (change.title?.trim()) map.title = change.title.trim()

  const remove = new Set(change.remove ?? [])
  if (remove.size) {
    const missing = [...remove].filter((id) => !boxesOf(map).some((b) => b.id === id) && !map.arrows.some((a) => a.id === id))
    if (missing.length) throw new Error(`Can't remove ${missing.join(', ')}: the map has no such box or arrow`)
    const prune = (list: Process[]): Process[] =>
      list
        .filter((p) => !remove.has(p.id!))
        .map((p) => {
          if (!p.processes) return p
          const { processes, ...rest } = p
          const left = prune(processes)
          return left.length ? { ...rest, processes: left } : rest
        })
    map.machines = map.machines.filter((m) => !remove.has(m.id)).map((m) => ({ ...m, processes: prune(m.processes) }))
  }

  const detach = (id: string): Process | undefined => {
    for (const m of map.machines) {
      for (const p of m.processes) {
        const i = p.processes?.findIndex((c) => c.id === id) ?? -1
        if (i < 0) continue
        const [box] = p.processes!.splice(i, 1)
        if (!p.processes!.length) delete p.processes
        return box
      }
      const i = m.processes.findIndex((p) => p.id === id)
      if (i >= 0) return m.processes.splice(i, 1)[0]
    }
    return undefined
  }
  const put = (p: Process, owner: { id?: string; processes?: Process[] }) => {
    const { processes, ...own } = p
    const list = (owner.processes ??= [])
    const label = own.label ?? ''
    own.id ??= list.find((x) => same(x.label, label))?.id ?? unused(slug(label), (id) => boxesOf(map).some((b) => b.id === id))
    if (map.machines.some((m) => m.id === own.id)) throw new Error(`${own.id} is a machine, so it can't be a process`)
    let box = list.find((x) => x.id === own.id)
    if (!box) {
      const moved = detach(own.id)
      if (!moved && !own.label) throw new Error(`The new box ${own.id} needs a label`)
      box = moved ?? ({} as Process)
      // Detaching the last process may have dropped the owner's list.
      ;(owner.processes ??= list).push(box)
    }
    Object.assign(box, own)
    for (const c of processes ?? []) put(c, box)
  }
  for (const m of change.machines ?? []) {
    const { processes, ...own } = m
    let machine = map.machines.find((x) => x.id === m.id)
    if (!machine) {
      if (!own.label) throw new Error(`The new machine ${m.id} needs a label`)
      machine = { ...own, label: own.label, processes: [] }
      map.machines.push(machine)
    } else Object.assign(machine, own)
    for (const p of processes ?? []) put(p, machine)
  }

  const known = new Set(boxesOf(map).map((b) => b.id))
  map.arrows = map.arrows.filter((a) => !remove.has(a.id) && known.has(a.from) && known.has(a.to))
  for (const a of change.arrows ?? []) {
    const hit = map.arrows.find((x) => x.id === a.id)
    if (hit) Object.assign(hit, a)
    else if (!a.from || !a.to) throw new Error(`The new arrow ${a.id} needs from and to`)
    else map.arrows.push(a as Arrow)
  }

  const problem = mapProblem(map)
  if (problem) throw new Error(problem)
  return map
}
