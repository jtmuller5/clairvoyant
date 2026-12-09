// The UI map: mockups of an app's screens, where every part links to its code.
// Pure: no vscode, so the page and the extension share it.

export interface CodeRef {
  // What this code is, such as "Component" or "Click handler".
  label?: string
  path: string
  startLine: number
  endLine?: number
  // The first line's text, used to follow code that moved.
  anchor?: string
}

export const CONTAINERS = ['column', 'row', 'grid', 'card', 'list', 'listitem', 'appbar', 'sidebar', 'bottombar', 'nav', 'tabs', 'sheet', 'dialog'] as const
export const LEAVES = [
  'slot',
  'heading',
  'text',
  'link',
  'button',
  'icon',
  'input',
  'textarea',
  'select',
  'toggle',
  'checkbox',
  'radio',
  'navitem',
  'tab',
  'chip',
  'badge',
  'avatar',
  'image',
  'chart',
  'table',
  'code',
  'divider',
  'spacer',
  'fab',
  'progress'
] as const
export const TYPES = [...CONTAINERS, ...LEAVES] as const
export type ElementType = (typeof TYPES)[number]

export const TONES = ['primary', 'secondary', 'muted', 'danger', 'success', 'warning'] as const
export const ALIGNS = ['start', 'center', 'end', 'between', 'stretch'] as const
export const SIZES = ['small', 'medium', 'large'] as const
export const KINDS = ['mobile', 'web', 'desktop', 'panel'] as const

export interface UiElement {
  type: ElementType
  label?: string
  detail?: string
  // A Lucide icon name.
  icon?: string
  // A table's column names.
  items?: string[]
  rows?: string[][]
  active?: boolean
  // How many columns a grid has.
  columns?: number
  // Draw this element this many times.
  repeat?: number
  tone?: (typeof TONES)[number]
  size?: (typeof SIZES)[number]
  align?: (typeof ALIGNS)[number]
  grow?: boolean
  width?: number
  height?: number
  gap?: number
  pad?: number
  color?: string
  background?: string
  // Where it is in the code. The first is the one a click opens.
  code?: CodeRef[]
  // The screen it leads to: an id, or app/id for a screen of another app.
  to?: string
  about?: string
  children?: UiElement[]
}

export interface UiLayout {
  id: string
  title?: string
  code?: CodeRef[]
  body: UiElement[]
}

export interface UiScreen {
  id: string
  title: string
  route?: string
  group?: string
  about?: string
  // The layout it is drawn inside.
  layout?: string
  code: CodeRef[]
  body: UiElement[]
}

export const COLORS = ['background', 'surface', 'text', 'muted', 'accent', 'onAccent', 'border'] as const
export type UiTheme = Partial<Record<(typeof COLORS)[number], string>> & { radius?: number; font?: string }

export interface UiApp {
  id: string
  title: string
  kind: (typeof KINDS)[number]
  theme?: UiTheme
  // Globs of the files that are screens, to notice ones not drawn yet.
  pages?: string[]
  ignore?: string[]
  layouts?: UiLayout[]
  screens: UiScreen[]
}

export interface UiEdit {
  app: Partial<Omit<UiApp, 'layouts' | 'screens'>> & { id: string; layouts?: (Partial<UiLayout> & { id: string })[] }
  screens?: (Partial<UiScreen> & { id: string })[]
  remove?: string[]
}

const isContainer = (t: string) => (CONTAINERS as readonly string[]).includes(t)
const isColor = (v: unknown) => typeof v === 'string' && /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\)|transparent)$/i.test(v)
const idOk = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v)

// Lucide's name for an icon: "trash-2" and "trash2" are Trash2.
export const iconKey = (name: string) =>
  name
    .split(/[-_\s]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')

export function* walk(els: UiElement[]): Generator<UiElement> {
  for (const e of els) {
    yield e
    if (Array.isArray(e?.children)) yield* walk(e.children)
  }
}

// Every code link of an app.
export function* refsOf(app: UiApp): Generator<CodeRef> {
  for (const part of [...(app.layouts ?? []), ...app.screens]) {
    yield* part.code ?? []
    for (const e of walk(part.body)) yield* e.code ?? []
  }
}

// What is wrong with a list of code links, if anything.
function codeProblem(code: unknown, at: string): string | undefined {
  if (code === undefined) return
  if (!Array.isArray(code)) return `${at}: code must be a list of {path, startLine}`
  for (const [i, c] of (code as CodeRef[]).entries()) {
    const where = `${at}, code ${i + 1}`
    if (!c || typeof c.path !== 'string' || !c.path) return `${where}: path is missing`
    if (c.path.startsWith('/') || c.path.split('/').includes('..')) return `${where}: path must be relative to the project root, not ${c.path}`
    if (!Number.isInteger(c.startLine) || c.startLine < 1) return `${where}: startLine must be a line number from 1`
    if (c.endLine !== undefined && (!Number.isInteger(c.endLine) || c.endLine < c.startLine)) return `${where}: endLine must be a line number from startLine`
  }
}

const strings = ['label', 'detail', 'icon', 'to', 'about'] as const
const numbers: Record<string, [number, number]> = { columns: [1, 12], repeat: [1, 12], width: [1, 4000], height: [1, 4000], gap: [0, 200], pad: [0, 200] }
const choices = { tone: TONES, size: SIZES, align: ALIGNS } as const

function elementProblem(e: UiElement, at: string): string | undefined {
  if (!e || typeof e !== 'object') return `${at} is not an element`
  if (!(TYPES as readonly string[]).includes(e.type)) return `${at}: unknown type "${e.type}". Use one of ${TYPES.join(', ')}`
  const here = `${at} (${e.type}${typeof e.label === 'string' && e.label ? ` "${e.label}"` : ''})`
  for (const k of strings) if (e[k] !== undefined && typeof e[k] !== 'string') return `${here}: ${k} must be text`
  for (const k of ['active', 'grow'] as const) if (e[k] !== undefined && typeof e[k] !== 'boolean') return `${here}: ${k} must be true or false`
  for (const [k, [min, max]] of Object.entries(numbers)) {
    const v = e[k as 'gap']
    if (v !== undefined && (typeof v !== 'number' || v < min || v > max)) return `${here}: ${k} must be a number from ${min} to ${max}`
  }
  for (const [k, of] of Object.entries(choices)) {
    const v = e[k as 'tone']
    if (v !== undefined && !(of as readonly string[]).includes(v)) return `${here}: ${k} must be one of ${of.join(', ')}`
  }
  for (const k of ['color', 'background'] as const) if (e[k] !== undefined && !isColor(e[k])) return `${here}: ${k} must be a hex or rgb colour`
  const texts = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
  if (e.items !== undefined && !texts(e.items)) return `${here}: items must be a list of text`
  if (e.rows !== undefined && !(Array.isArray(e.rows) && e.rows.every(texts))) return `${here}: rows must be a list of lists of text`
  const code = codeProblem(e.code, here)
  if (code) return code
  if (e.children === undefined) return
  if (!isContainer(e.type)) return `${here} can't have children. Put them in a ${CONTAINERS.slice(0, 4).join(', ')} or another container`
  return bodyProblem(e.children, here)
}

function bodyProblem(body: unknown, at: string): string | undefined {
  if (!Array.isArray(body)) return `${at}: expected a list of elements`
  for (const [i, e] of body.entries()) {
    const p = elementProblem(e as UiElement, `${at} › ${i + 1}`)
    if (p) return p
  }
}

// What is wrong with an app's file, if anything.
export function uiProblem(app: UiApp): string | undefined {
  if (!idOk(app.id)) return 'The app id must be letters, digits, - or _'
  if (typeof app.title !== 'string' || !app.title) return `App ${app.id} needs a title`
  if (!KINDS.includes(app.kind)) return `App ${app.id} needs a kind: ${KINDS.join(', ')}`
  for (const k of COLORS) if (app.theme?.[k] !== undefined && !isColor(app.theme[k])) return `theme.${k} must be a hex or rgb colour`
  const { radius, font } = app.theme ?? {}
  if (radius !== undefined && (typeof radius !== 'number' || radius < 0)) return 'theme.radius must be a number of pixels'
  if (font !== undefined && (typeof font !== 'string' || /[;{}]/.test(font))) return 'theme.font must be a font family'
  for (const k of ['pages', 'ignore'] as const) if (app[k] !== undefined && !(Array.isArray(app[k]) && app[k].every((x) => typeof x === 'string'))) return `${k} must be a list of globs`
  if (!Array.isArray(app.screens)) return `App ${app.id} has no list of screens`
  const seen = new Set<string>()
  for (const l of app.layouts ?? []) {
    if (!idOk(l.id)) return `Layout id "${l.id}" must be letters, digits, - or _`
    if (seen.has(l.id)) return `Two layouts are called ${l.id}`
    seen.add(l.id)
    const p = codeProblem(l.code, `Layout ${l.id}`) ?? bodyProblem(l.body, `Layout ${l.id}`)
    if (p) return p
    const slots = [...walk(l.body)].filter((e) => e.type === 'slot').length
    if (slots !== 1) return `Layout ${l.id} needs exactly one slot element, where its screens go. It has ${slots}`
  }
  const screens = new Set<string>()
  for (const s of app.screens) {
    if (!idOk(s.id)) return `Screen id "${s.id}" must be letters, digits, - or _`
    if (screens.has(s.id)) return `Two screens are called ${s.id}`
    screens.add(s.id)
    const at = `Screen ${s.id}`
    if (typeof s.title !== 'string' || !s.title) return `${at} needs a title`
    for (const k of ['route', 'group', 'about'] as const) if (s[k] !== undefined && typeof s[k] !== 'string') return `${at}: ${k} must be text`
    if (!Array.isArray(s.code) || !s.code.length) return `${at} needs code: where the page itself is declared`
    if (s.layout && !seen.has(s.layout)) return `${at}: there is no layout called ${s.layout}`
    const p = codeProblem(s.code, at) ?? bodyProblem(s.body, at)
    if (p) return p
    if ([...walk(s.body)].some((e) => e.type === 'slot')) return `${at}: only a layout can have a slot`
  }
}

// Changes an app: what is left out stays, and screens and layouts match by id.
// A screen's body is replaced whole.
export function editUi(before: UiApp | undefined, e: UiEdit): UiApp {
  const upsert = <T extends { id: string }>(list: T[], edits: (Partial<T> & { id: string })[], made: (x: Partial<T> & { id: string }) => T): T[] => {
    const out = list.filter((x) => !e.remove?.includes(x.id))
    for (const x of edits) {
      const i = out.findIndex((o) => o.id === x.id)
      const given = Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as Partial<T> & { id: string }
      if (i < 0) out.push(made(given))
      else out[i] = { ...out[i], ...given }
    }
    return out
  }
  const { layouts, ...app } = e.app
  const given = Object.fromEntries(Object.entries(app).filter(([, v]) => v !== undefined))
  const known = [...(before?.layouts ?? []), ...(before?.screens ?? [])].map((x) => x.id)
  const missing = e.remove?.find((id) => !known.includes(id))
  if (missing) throw new Error(`Can't remove ${missing}: app ${e.app.id} has no screen or layout called that`)
  const out: UiApp = {
    ...({ title: e.app.id, kind: 'web' } as UiApp),
    ...before,
    ...given,
    theme: e.app.theme ? { ...before?.theme, ...e.app.theme } : before?.theme,
    layouts: upsert(before?.layouts ?? [], layouts ?? [], (x) => ({ ...x, body: x.body as UiElement[] })),
    screens: upsert(before?.screens ?? [], e.screens ?? [], (x) => x as UiScreen)
  }
  if (!out.layouts?.length) delete out.layouts
  const bad = uiProblem(out)
  if (bad) throw new Error(bad)
  return out
}

// Finds the screen a `to` names, from inside an app.
export function target(apps: UiApp[], app: string, to: string): { app: string; screen: string } | undefined {
  const [a, b] = to.includes('/') ? to.split('/') : [app, to]
  return apps.some((x) => x.id === a && x.screens.some((s) => s.id === b)) ? { app: a, screen: b } : undefined
}

// The `to`s that name no screen.
export function brokenTargets(apps: UiApp[]): string[] {
  const out = new Set<string>()
  for (const a of apps)
    for (const part of [...(a.layouts ?? []), ...a.screens])
      for (const e of walk(part.body)) if (e.to && !target(apps, a.id, e.to)) out.add(`${a.id}/${part.id}: "${e.label ?? e.about ?? e.type}" leads to ${e.to}`)
  return [...out]
}

// What the tab shows. Links are already moved to where their code is now.
export type LiveRef = CodeRef & { lost?: string }
export interface UiTour {
  file: string
  part?: number
  title: string
  steps: { title: string; path: string; startLine: number; endLine: number }[]
}
export interface UiState {
  title: string
  error?: string
  apps: UiApp[]
  // Files that match an app's pages but that no screen links to.
  undrawn: { app: string; paths: string[] }[]
  tours: UiTour[]
  // Where the cursor is, when it is in this project.
  here?: { path: string; line: number }
  select?: { app: string; screen: string; at: number }
}
