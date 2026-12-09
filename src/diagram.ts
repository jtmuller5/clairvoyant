// Architecture diagrams for walkthroughs: machines contain applications and
// processes, an application contains the processes it starts, and arrows join
// any two boxes. The layout is fixed: machines left to right, nested boxes
// inside. The output is an Excalidraw skeleton; the panel's webview turns it into elements with
// convertToExcalidrawElements and renders it.

export type ProcessKind = 'model' | 'service' | 'database' | 'system'

export interface Process {
  id?: string
  label: string
  port?: number
  kind?: ProcessKind
  // Set only on an application: a short grey line under its name.
  detail?: string
  // An application lists the processes it starts. One level deep.
  processes?: Process[]
  // Not drawn. The system map shows them: what this is, in a sentence or two,
  // and the file or folder its code is in.
  about?: string
  path?: string
}

export interface Machine {
  id: string
  label: string
  detail?: string
  processes: Process[]
  about?: string
  path?: string
}

// call: one side asks the other to do something (solid line).
// data: one side reads or writes the other (dashed).
// event: one side notifies the other, without being asked (dotted).
export type ArrowKind = 'call' | 'data' | 'event'

export interface Arrow {
  id: string
  from: string
  to: string
  label?: string
  kind?: ArrowKind
  // Arrowheads on both ends.
  both?: boolean
}

export interface ArchitectureSpec {
  title: string
  machines: Machine[]
  arrows?: Arrow[]
  // Set on a part cut from a larger diagram: where the larger one draws each
  // box, left to right. Columns keep that order. Never saved.
  order?: Record<string, number>
}

export interface Skeleton {
  elements: Record<string, unknown>[]
  // Spec id (machine, application or process) to the id of its box.
  boxes: Record<string, string>
  // Spec arrow id to its elements and the boxes it joins.
  arrows: Record<string, { elements: string[]; ends: string[] }>
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
  // A process box, which an arrow must not cross. Containers may be crossed.
  leaf: boolean
}

const TITLE_H = 70
const PROC_W = 240
const PROC_H = 48
const PROC_GAP = 12
const APP_PAD = 14
const APP_HEAD = 50 // application name, plus its detail line when there is one
const COL_GAP = 20
const MACHINE_PAD = 18
const MACHINE_HEAD = 58 // machine name, plus its detail line when there is one
const MACHINE_GAP = 28
// Gaps widen only where an arrow needs the room. The widths below are the
// clear space between two columns, or between two stacked boxes.
const ARROW_PROC_GAP = 44 // an arrow and its label between stacked boxes
const STRAIGHT_MIN = 90 // an arrow between neighbouring columns
const STRAIGHT_ENDS = 56 // of that, the arrow showing on either side of its label
const LANE_ROOM = 64 // beside a column whose arrow may have to go around
const BOW_ROOM = 40 // beside a column for a bow, plus its label
const PAIR_STEP = 16 // between two arrows that join the same boxes
const ACROSS_INSET = 30 // from a box's right edge to an arrow between two stacked machines
const BOW = 24 // how far an arrow between stacked boxes bows out to the right
const BOW_STEP = 22 // further out for each bow it reaches around
const LANE_GAP = 26 // below the machines, to the first lane
const LANE_STEP = 26
const LANE_OUT = 42 // from a box's side to the vertical run of a lane arrow
const LABEL_CHAR = 7.4 // width of a label character at 14 px
const LABEL_H = 20
const LABEL_PAD = 5
// Where on a straight line its label may sit, best place first.
const LABEL_SPOTS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74]

const MACHINE_FILL = '#f1f3f5'
const MACHINE_STROKE = '#495057'
const APP_FILL = '#ffffff'
const APP_STROKE = '#343a40'
const DETAIL_COLOUR = '#868e96'
const ARROW_COLOUR = '#1e1e1e'
const FILLS: Record<ProcessKind, string> = {
  model: '#b2f2bb',
  service: '#a5d8ff',
  database: '#e9ecef',
  system: '#ffd8a8'
}
const STROKES: Record<ArrowKind, string> = { call: 'solid', data: 'dashed', event: 'dotted' }

const safe = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_')

// Walkthroughs saved before networks were dropped nest machines in networks.
export function machinesOf(spec: ArchitectureSpec & { networks?: { machines: Machine[] }[] }): Machine[] {
  return spec.machines ?? spec.networks?.flatMap((n) => n.machines) ?? []
}

// `gaps` are the spaces between the column's stacked boxes, top to bottom,
// and `after` is the space to the next column in the same machine.
type Column = ({ app: Process } | { loose: Process[] }) & { width: number; gaps: number[]; after: number }

// Every order of 0..n-1, smallest first, so the first best order found is
// the one closest to the order the spec was written in.
function* orders(n: number, prefix: number[] = []): Generator<number[]> {
  if (prefix.length === n) yield prefix
  for (let i = 0; i < n; i++) if (!prefix.includes(i)) yield* orders(n, [...prefix, i])
}

// Inside a machine, each application is a column and the processes outside
// an application stack in columns of their own.
//
// Without arrows, the applications come in spec order and the other
// processes share one column after them.
//
// With arrows, the arrows decide. Loose processes that share arrows with the
// same applications stack in one column, and the columns take the order in
// which arrows span the fewest columns. A store that two applications both
// use ends up between them.
//
// A part of a larger diagram keeps the larger one's column order.
function columns(machine: Machine, arrows: Arrow[], kept?: Record<string, number>): Column[] {
  const apps = machine.processes.filter((p) => p.processes?.length)
  const loose = machine.processes.filter((p) => !p.processes?.length)
  const appCol = (app: Process): Column => ({ app, width: PROC_W + 2 * APP_PAD, gaps: [], after: COL_GAP })
  const looseCol = (procs: Process[]): Column => ({ loose: procs, width: PROC_W, gaps: [], after: COL_GAP })
  if (!arrows.length) return [...apps.map(appCol), ...(loose.length ? [looseCol(loose)] : [])]

  const idOf = (p: Process) => p.id ?? `${machine.id}_${p.label}`
  // Which column each box is in. Applications first, then the loose groups.
  const unit: Record<string, number> = {}
  apps.forEach((app, i) => {
    unit[idOf(app)] = i
    for (const c of app.processes!) unit[c.id ?? `${idOf(app)}_${c.label}`] = i
  })
  const groups: { key: string; procs: Process[] }[] = []
  const groupOf: Record<string, number> = {}
  for (const p of loose) {
    const me = idOf(p)
    const near = new Set<number>()
    for (const a of arrows) {
      const other = a.from === me ? a.to : a.to === me ? a.from : undefined
      if (other !== undefined && unit[other] !== undefined) near.add(unit[other])
    }
    const key = [...near].sort((x, y) => x - y).join(',')
    let g = groups.findIndex((x) => x.key === key)
    if (g < 0) g = groups.push({ key, procs: [] }) - 1
    groups[g].procs.push(p)
    groupOf[me] = g
  }
  for (const [id, g] of Object.entries(groupOf)) unit[id] = apps.length + g

  const cols = [...apps.map(appCol), ...groups.map((g) => looseCol(g.procs))]
  if (kept) {
    const at = (c: Column) => Math.min(...leavesOf(machine, c).map((id) => kept[id] ?? Infinity))
    return cols.sort((a, b) => at(a) - at(b))
  }
  const spans = arrows.filter((a) => unit[a.from] !== undefined && unit[a.to] !== undefined && unit[a.from] !== unit[a.to]).map((a) => [unit[a.from], unit[a.to]])
  // Trying every order is quick up to seven columns. Past that, spec order.
  if (cols.length > 7 || !spans.length) return cols
  let best: number[] | undefined
  let bestCost = Infinity
  for (const order of orders(cols.length)) {
    const at: number[] = []
    order.forEach((u, i) => (at[u] = i))
    const cost = spans.reduce((sum, [f, t]) => sum + Math.abs(at[f] - at[t]), 0)
    if (cost < bestCost) {
      bestCost = cost
      best = order
    }
  }
  return best!.map((u) => cols[u])
}

const procsOf = (col: Column) => ('app' in col ? col.app.processes! : col.loose)
const colHeight = (col: Column) => ('app' in col ? APP_HEAD + APP_PAD : 0) + procsOf(col).length * PROC_H + col.gaps.reduce((a, g) => a + g, 0)

const machineHeight = (cols: Column[]) => MACHINE_HEAD + Math.max(0, ...cols.map(colHeight)) + MACHINE_PAD

// The ids of a column's process boxes, top to bottom.
function leavesOf(machine: Machine, col: Column): string[] {
  const owner = 'app' in col ? (col.app.id ?? `${machine.id}_${col.app.label}`) : machine.id
  return procsOf(col).map((p) => p.id ?? `${owner}_${p.label}`)
}

// The gap between two stacked boxes is narrow unless an arrow joins them.
function stackGaps(machines: Machine[], cols: Column[][], arrows: Arrow[]) {
  machines.forEach((machine, m) => {
    for (const col of cols[m]) {
      const leaves = leavesOf(machine, col)
      col.gaps = leaves.slice(1).map((id, i) => (arrows.some((a) => (a.from === id && a.to === leaves[i]) || (a.to === id && a.from === leaves[i])) ? ARROW_PROC_GAP : PROC_GAP))
    }
  })
}

// Machines go left to right in spec order, except that a machine with one
// column goes under the machine before it when the two together are no
// taller than the tallest machine. Short machines then fill the space beside
// a tall one instead of widening the drawing. Each slot lists the machines
// stacked in it, top to bottom.
//
// Within a slot, the machines take the order in which the arrows between
// them are shortest, so a machine sits next to the box it talks to. On a tie
// they keep spec order.
function slotsFor(machines: Machine[], cols: Column[][], arrows: Arrow[]): number[][] {
  const heights = cols.map(machineHeight)
  const tallest = Math.max(0, ...heights)
  const slots: number[][] = []
  cols.forEach((c, m) => {
    const last = slots[slots.length - 1]
    const used = last ? last.reduce((sum, i) => sum + heights[i] + MACHINE_GAP, 0) : 0
    if (last && c.length === 1 && last.every((i) => cols[i].length === 1) && used + heights[m] <= tallest) last.push(m)
    else slots.push([m])
  })

  // Where each box's centre is, measured down from the top of its machine.
  const centre: Record<string, { m: number; y: number }> = {}
  machines.forEach((machine, m) => {
    centre[machine.id] = { m, y: heights[m] / 2 }
    const col = cols[m][0]
    if (cols[m].length !== 1) return
    if ('app' in col) centre[col.app.id ?? `${machine.id}_${col.app.label}`] = { m, y: MACHINE_HEAD + colHeight(col) / 2 }
    let y = MACHINE_HEAD + ('app' in col ? APP_HEAD : 0)
    leavesOf(machine, col).forEach((id, i) => {
      centre[id] = { m, y: y + PROC_H / 2 }
      y += PROC_H + (col.gaps[i] ?? 0)
    })
  })
  return slots.map((slot) => {
    const inside = arrows.filter((a) => centre[a.from] && centre[a.to] && slot.includes(centre[a.from].m) && slot.includes(centre[a.to].m) && centre[a.from].m !== centre[a.to].m)
    if (slot.length < 2 || slot.length > 6 || !inside.length) return slot
    let best = slot
    let bestCost = Infinity
    for (const order of orders(slot.length)) {
      const top: Record<number, number> = {}
      let y = 0
      for (const i of order) {
        top[slot[i]] = y
        y += heights[slot[i]] + MACHINE_GAP
      }
      const cost = inside.reduce((sum, a) => sum + Math.abs(top[centre[a.from].m] + centre[a.from].y - top[centre[a.to].m] - centre[a.to].y), 0)
      if (cost < bestCost) {
        bestCost = cost
        best = order.map((i) => slot[i])
      }
    }
    return best
  })
}

// The gap between two columns, or two slots of machines, is narrow unless an
// arrow needs room there: for a label between neighbours, for a line that may
// have to go around, or for a bow. Returns the gap after each slot, and how
// many bows each arrow that bows reaches around.
function sideGaps(machines: Machine[], cols: Column[][], slots: number[][], arrows: Arrow[]): { afterSlot: number[]; levels: Record<string, number> } {
  // A place is one column's width of the drawing: a column of a machine, or
  // all the one-column machines stacked in a slot.
  const places: { slot: number; col?: Column }[] = []
  const placeOf: Record<string, number> = {}
  const colOf: Record<string, Column> = {}
  const rowOf: Record<string, number> = {}
  slots.forEach((slot, si) => {
    const stacked = slot.length > 1 || cols[slot[0]].length === 1
    for (const m of slot) {
      for (const col of cols[m]) {
        if (!stacked || m === slot[0]) places.push({ slot: si, col: stacked ? undefined : col })
        const at = places.length - 1
        if ('app' in col) placeOf[col.app.id ?? `${machines[m].id}_${col.app.label}`] = at
        leavesOf(machines[m], col).forEach((id, row) => {
          placeOf[id] = at
          colOf[id] = col
          rowOf[id] = row
        })
        placeOf[machines[m].id] ??= at
      }
    }
  })
  // The clear space wanted between place i and place i + 1.
  const need = places.slice(1).map(() => 0)
  const want = (i: number, room: number) => {
    if (i >= 0 && i < need.length) need[i] = Math.max(need[i], room)
  }
  // Bows in one column nest: a longer one goes around the shorter ones that
  // share a row with it.
  const levels: Record<string, number> = {}
  const bows = arrows.flatMap((a) => {
    const col = colOf[a.from]
    if (!col || col !== colOf[a.to]) return []
    const top = Math.min(rowOf[a.from], rowOf[a.to])
    const end = Math.max(rowOf[a.from], rowOf[a.to])
    return end - top > 1 ? [{ id: a.id, col, top, end }] : []
  })
  bows.sort((a, b) => a.end - a.top - (b.end - b.top))
  bows.forEach((b, i) => {
    const under = bows.slice(0, i).filter((x) => x.col === b.col && x.top < b.end && b.top < x.end)
    levels[b.id] = Math.max(-1, ...under.map((x) => levels[x.id])) + 1
  })
  for (const a of arrows) {
    const f = placeOf[a.from]
    const t = placeOf[a.to]
    if (f === undefined || t === undefined) continue
    const lw = (a.label ?? '').length * LABEL_CHAR
    if (f === t) {
      // Neighbours in one stack get a straight arrow in their own gap.
      const neighbours = colOf[a.from] !== undefined && colOf[a.from] === colOf[a.to] && Math.abs(rowOf[a.from] - rowOf[a.to]) === 1
      if (!neighbours) want(f, BOW + BOW_STEP * (levels[a.id] ?? 0) + BOW_ROOM + lw)
    } else if (Math.abs(f - t) === 1) {
      want(Math.min(f, t), Math.max(STRAIGHT_MIN, lw + 2 * LABEL_PAD + STRAIGHT_ENDS))
    } else {
      want(Math.min(f, t), LANE_ROOM)
      want(Math.max(f, t) - 1, LANE_ROOM)
    }
  }
  const afterSlot = slots.map(() => MACHINE_GAP)
  need.forEach((room, i) => {
    if (places[i].slot === places[i + 1].slot) places[i].col!.after = Math.max(COL_GAP, room)
    else afterSlot[places[i].slot] = Math.max(MACHINE_GAP, room - 2 * MACHINE_PAD)
  })
  return { afterSlot, levels }
}

const contains = (outer: Rect, inner: Rect) => outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h

// True when the straight line from (sx, sy) to (ex, ey) passes through a
// process box other than the two it joins.
function blocked(rects: Rect[], a: Rect, b: Rect, sx: number, sy: number, ex: number, ey: number) {
  for (let i = 1; i < 40; i++) {
    const x = sx + ((ex - sx) * i) / 40
    const y = sy + ((ey - sy) * i) / 40
    for (const r of rects) {
      if (!r.leaf || r === a || r === b || contains(a, r) || contains(b, r)) continue
      if (x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h) return true
    }
  }
  return false
}

export function layout(spec: ArchitectureSpec): Skeleton {
  const title = { type: 'text', x: 0, y: 0, text: spec.title, fontSize: 32 }
  const boxes: Record<string, unknown>[] = []
  const texts: Record<string, unknown>[] = []
  const ids: Record<string, string> = {}
  const rects: Record<string, Rect> = {}
  // The machine each box is in.
  const home: Record<string, string> = {}
  const specArrows = spec.arrows ?? []
  const machines = machinesOf(spec)
  const machineCols = machines.map((m) => columns(m, specArrows, spec.order))
  stackGaps(machines, machineCols, specArrows)
  const slots = slotsFor(machines, machineCols, specArrows)
  const { afterSlot, levels } = sideGaps(machines, machineCols, slots, specArrows)

  const processBox = (p: Process, pid: string, x: number, y: number) => {
    ids[pid] = `p_${safe(pid)}`
    rects[pid] = { x, y, w: PROC_W, h: PROC_H, leaf: true }
    boxes.push({
      type: 'rectangle',
      id: ids[pid],
      x,
      y,
      width: PROC_W,
      height: PROC_H,
      backgroundColor: FILLS[p.kind ?? 'service'],
      fillStyle: 'solid',
      roundness: { type: 3 },
      label: { text: p.port ? `${p.label} :${p.port}` : p.label, fontSize: 16 }
    })
  }

  let mx = 0
  let bottom = TITLE_H
  slots.forEach((slot, si) => {
    let my = TITLE_H
    let slotWidth = 0
    for (const m of slot) {
      const machine = machines[m]
      const cols = machineCols[m]
      const mw = 2 * MACHINE_PAD + cols.reduce((a, c, i) => a + c.width + (i < cols.length - 1 ? c.after : 0), 0)
      const mh = machineHeight(cols)
      slotWidth = Math.max(slotWidth, mw)
      bottom = Math.max(bottom, my + mh)
      ids[machine.id] = `m_${safe(machine.id)}`
      rects[machine.id] = { x: mx, y: my, w: mw, h: mh, leaf: false }
      home[machine.id] = machine.id
      boxes.push({
        type: 'rectangle',
        id: ids[machine.id],
        x: mx,
        y: my,
        width: mw,
        height: mh,
        backgroundColor: MACHINE_FILL,
        fillStyle: 'solid',
        strokeColor: MACHINE_STROKE,
        strokeWidth: 2,
        roundness: { type: 3 }
      })
      texts.push({ type: 'text', x: mx + 14, y: my + 8, text: machine.label, fontSize: 20 })
      if (machine.detail) texts.push({ type: 'text', x: mx + 14, y: my + 33, text: machine.detail, fontSize: 14, strokeColor: DETAIL_COLOUR })

      let cx = mx + MACHINE_PAD
      const cy = my + MACHINE_HEAD
      for (const col of cols) {
        let owner = machine.id
        let px = cx
        let py = cy
        if ('app' in col) {
          const app = col.app
          owner = app.id ?? `${machine.id}_${app.label}`
          ids[owner] = `p_${safe(owner)}`
          home[owner] = machine.id
          rects[owner] = { x: cx, y: cy, w: col.width, h: colHeight(col), leaf: false }
          boxes.push({
            type: 'rectangle',
            id: ids[owner],
            x: cx,
            y: cy,
            width: col.width,
            height: colHeight(col),
            backgroundColor: APP_FILL,
            fillStyle: 'solid',
            strokeColor: APP_STROKE,
            strokeWidth: 2,
            roundness: { type: 3 }
          })
          texts.push({ type: 'text', x: cx + 12, y: cy + 8, text: app.label, fontSize: 18 })
          if (app.detail) texts.push({ type: 'text', x: cx + 12, y: cy + 30, text: app.detail, fontSize: 13, strokeColor: DETAIL_COLOUR })
          px = cx + APP_PAD
          py = cy + APP_HEAD
        }
        procsOf(col).forEach((p, i) => {
          home[p.id ?? `${owner}_${p.label}`] = machine.id
          processBox(p, p.id ?? `${owner}_${p.label}`, px, py)
          py += PROC_H + (col.gaps[i] ?? 0)
        })
        cx += col.width + col.after
      }
      my += mh + MACHINE_GAP
    }
    mx += slotWidth + afterSlot[si]
  })

  // Arrows. Side-by-side boxes get a straight line, a box directly above
  // another a short vertical one, and a line that would cross a process box
  // goes around: a bow on the right for stacked boxes, otherwise a lane below
  // the machines. Each label sits on its line, on a white background.
  const arrows: Record<string, unknown>[] = []
  const labels: Record<string, unknown>[] = []
  const arrowIds: Skeleton['arrows'] = {}
  const all = Object.values(rects)
  const pairKey = (a: Arrow) => [a.from, a.to].sort().join('\n')
  const seen: Record<string, number> = {}
  let lanes = 0
  const placed: { x: number; y: number; w: number }[] = []
  for (const arrow of specArrows) {
    const a = rects[arrow.from]
    const b = rects[arrow.to]
    if (!a || !b) continue
    const key = pairKey(arrow)
    const nth = seen[key] ?? 0
    seen[key] = nth + 1
    const count = specArrows.filter((x) => pairKey(x) === key).length
    const off = (nth - (count - 1) / 2) * PAIR_STEP
    const lw = (arrow.label ?? '').length * LABEL_CHAR
    let sx: number
    let sy: number
    let pts: number[][]
    // Where the label's centre goes.
    let lx: number
    let ly: number
    let curved = false
    let straight = false
    if (a.x < b.x + b.w && b.x < a.x + a.w) {
      const down = a.y < b.y
      // Between two machines the line keeps to the right, clear of the lower
      // machine's name, and its label goes in the gap between the machines.
      const ma = rects[home[arrow.from]]
      const mb = rects[home[arrow.to]]
      const across = ma !== mb
      const x = across ? Math.min(a.x + a.w, b.x + b.w) - ACROSS_INSET + off * 2 : Math.max(a.x, b.x) + (Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) / 2 + off * 2
      const top = down ? a.y + a.h : a.y
      const end = down ? b.y : b.y + b.h
      if (!blocked(all, a, b, x, top, x, end)) {
        sx = x
        sy = top
        pts = [
          [0, 0],
          [0, end - top]
        ]
        lx = across ? x - 10 - lw / 2 : x + 10 + lw / 2
        ly = across ? (Math.min(ma.y + ma.h, mb.y + mb.h) + Math.max(ma.y, mb.y)) / 2 : (top + end) / 2
      } else {
        sx = a.x + a.w
        sy = a.y + a.h / 2
        const ex = b.x + b.w
        const ey = b.y + b.h / 2
        const apex = Math.max(sx, ex) + BOW + (levels[arrow.id] === undefined ? PAIR_STEP * nth : BOW_STEP * levels[arrow.id])
        pts = [
          [0, 0],
          [apex - sx, (ey - sy) / 2],
          [ex - sx, ey - sy]
        ]
        curved = true
        lx = Math.max(apex, Math.max(sx, ex) + 8 + lw / 2)
        ly = (sy + ey) / 2
      }
    } else {
      const dir = a.x < b.x ? 1 : -1
      sx = dir > 0 ? a.x + a.w : a.x
      sy = a.y + a.h / 2 + off
      const ex = dir > 0 ? b.x : b.x + b.w
      const ey = b.y + b.h / 2 + off
      if (!blocked(all, a, b, sx, sy, ex, ey)) {
        pts = [
          [0, 0],
          [ex - sx, ey - sy]
        ]
        lx = (sx + ex) / 2
        ly = (sy + ey) / 2
        straight = true
      } else {
        const laneY = bottom + LANE_GAP + LANE_STEP * lanes
        const outX = sx + dir * (LANE_OUT + 8 * lanes)
        const inX = ex - dir * (LANE_OUT + 8 * lanes)
        lanes++
        pts = [
          [0, 0],
          [outX - sx, 0],
          [outX - sx, laneY - sy],
          [inX - sx, laneY - sy],
          [inX - sx, ey - sy],
          [ex - sx, ey - sy]
        ]
        lx = (outX + inX) / 2
        ly = laneY
      }
    }
    const id = `a_${safe(arrow.id)}`
    const last = pts[pts.length - 1]
    arrows.push({
      type: 'arrow',
      id,
      x: sx,
      y: sy,
      width: last[0],
      height: last[1],
      points: pts,
      strokeColor: ARROW_COLOUR,
      strokeWidth: 2,
      strokeStyle: STROKES[arrow.kind ?? 'call'],
      startArrowhead: arrow.both ? 'arrow' : null,
      endArrowhead: 'arrow',
      roundness: curved ? { type: 2 } : null,
      start: { id: ids[arrow.from] },
      end: { id: ids[arrow.to] }
    })
    arrowIds[arrow.id] = { elements: [id], ends: [ids[arrow.from], ids[arrow.to]] }
    if (arrow.label) {
      // The label's box. On a straight line it slides along the line to a place
      // clear of the labels before it. Otherwise it moves up until it clears.
      const w = lw + 2 * LABEL_PAD
      const hits = (x: number, y: number) => placed.some((p) => x < p.x + p.w && p.x < x + w && y < p.y + LABEL_H && p.y < y + LABEL_H)
      let x = lx - w / 2
      let y = ly - LABEL_H / 2
      const end = pts[pts.length - 1]
      const spot = straight ? LABEL_SPOTS.map((t) => [sx + end[0] * t - w / 2, sy + end[1] * t - LABEL_H / 2]).find(([px, py]) => !hits(px, py)) : undefined
      if (spot) [x, y] = spot
      while (hits(x, y)) y -= LABEL_H + 2
      placed.push({ x, y, w })
      const base = `al_${safe(arrow.id)}`
      labels.push({
        type: 'rectangle',
        id: `${base}_bg`,
        x,
        y,
        width: w,
        height: LABEL_H,
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeColor: 'transparent',
        roughness: 0,
        roundness: { type: 3 }
      })
      labels.push({ type: 'text', id: base, x: x + LABEL_PAD, y: y + 1, text: arrow.label, fontSize: 14, strokeColor: ARROW_COLOUR })
      arrowIds[arrow.id].elements.push(`${base}_bg`, base)
    }
  }
  // Containers first so they sit underneath what they contain.
  return { elements: [title, ...boxes, ...texts, ...arrows, ...labels], boxes: ids, arrows: arrowIds }
}

// What is wrong with a spec's arrows, or undefined when they are fine.
export function arrowProblem(spec: ArchitectureSpec): string | undefined {
  const arrows = spec.arrows ?? []
  if (!arrows.length) return
  const { boxes } = layout({ ...spec, arrows: [] })
  const known = Object.keys(boxes)
  const ids = new Set<string>()
  // A machine or application holds the boxes listed inside it.
  const holds = new Map<string, Set<string>>()
  for (const m of machinesOf(spec)) {
    const inMachine = new Set<string>()
    for (const p of m.processes) {
      const pid = p.id ?? `${m.id}_${p.label}`
      inMachine.add(pid)
      const inApp = new Set<string>()
      for (const c of p.processes ?? []) {
        const cid = c.id ?? `${pid}_${c.label}`
        inApp.add(cid)
        inMachine.add(cid)
      }
      holds.set(pid, inApp)
    }
    holds.set(m.id, inMachine)
  }
  for (const a of arrows) {
    if (ids.has(a.id)) return `Two arrows have the id ${a.id}`
    ids.add(a.id)
    for (const end of [a.from, a.to]) if (!boxes[end]) return `Arrow ${a.id} points at ${end}, which isn't a box. The diagram has: ${known.join(', ')}`
    if (a.from === a.to) return `Arrow ${a.id} joins ${a.from} to itself`
    if (holds.get(a.from)?.has(a.to) || holds.get(a.to)?.has(a.from)) return `Arrow ${a.id} joins a box to a box inside it`
  }
}
