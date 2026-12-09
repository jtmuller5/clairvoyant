import * as vscode from 'vscode'
import { relocate, slugify, stepUri } from './walkthroughs'
import type { ArchitectureSpec } from './diagram'
import type { SchemaDef } from './schemas'

// A data flow explains one schema as a few short flows, each a list of
// numbered steps in the order they happen. The first is the lifecycle: how an
// object of that shape is created, where it is stored and how it is deleted.
// The others each follow one way the object is read or changed. Every step
// points at code, and can name the boxes and arrows of an architecture
// diagram, so each flow shows on the map of the system it happens in. Each
// schema has one file, .clairvoyant/flows/<schema>.json. Paths are stored
// relative to the workspace folder, and each step keeps the text of its first
// line as an anchor so it can follow code that moved.

export const DIR = ['.clairvoyant', 'flows']

export const VERBS = ['create', 'store', 'change', 'read', 'delete'] as const
export type Verb = (typeof VERBS)[number]

export interface FlowStep {
  verb: Verb
  title: string
  // The process or function that does it. Defaults to the first focused box.
  actor?: string
  note: string
  path: string
  startLine: number
  endLine: number
  anchor?: string
  // Ids of diagram boxes and arrows this step is about.
  focus?: string[]
  arrows?: string[]
  // Names of the schema's fields this step sets (create, change) or uses.
  fields?: string[]
}

export const KINDS = ['lifecycle', 'read', 'change'] as const
export type Kind = (typeof KINDS)[number]

// One flow of a schema: its lifecycle, or one way it is read or changed.
export interface FlowPart {
  title: string
  kind: Kind
  description?: string
  // The system this flow happens in. Defaults to the schema's diagram.
  diagram?: ArchitectureSpec
  steps: FlowStep[]
}

export interface SavedFlow {
  schema: string
  // The file that declares the schema.
  path: string
  description?: string
  // One real object of this shape, as text.
  example?: string
  updatedAt: string
  // Used by every flow that has no diagram of its own.
  diagram?: ArchitectureSpec
  flows: FlowPart[]
}

export interface FlowSummary {
  file: string
  schema: string
  description?: string
  flows: number
  steps: number
}

function relative(folder: vscode.WorkspaceFolder, uri: vscode.Uri) {
  const root = folder.uri.path.endsWith('/') ? folder.uri.path : folder.uri.path + '/'
  return uri.path.startsWith(root) ? uri.path.slice(root.length) : uri.fsPath
}

// Saves a flow whose paths are absolute. Throws, writing nothing, when a
// step points at a file that can't be opened or at lines the file lacks.
export async function save(flow: Omit<SavedFlow, 'updatedAt'>): Promise<vscode.Uri> {
  const declared = vscode.Uri.file(flow.path)
  const folder = vscode.workspace.getWorkspaceFolder(declared) ?? vscode.workspace.workspaceFolders?.[0]
  if (!folder) throw new Error('Open a workspace folder to save data flows')
  if (!flow.flows.length) throw new Error('A data flow needs at least one flow')
  const out: SavedFlow = {
    schema: flow.schema,
    path: relative(folder, declared),
    description: flow.description,
    example: flow.example?.trim() || undefined,
    updatedAt: new Date().toISOString(),
    diagram: flow.diagram,
    flows: []
  }
  for (const part of flow.flows) {
    const where = `"${part.title}"`
    if (!KINDS.includes(part.kind)) throw new Error(`${where}: kind must be one of ${KINDS.join(', ')}`)
    if (!part.steps?.length) throw new Error(`${where} needs at least one step`)
    const steps: FlowStep[] = []
    for (const [i, s] of part.steps.entries()) {
      if (!VERBS.includes(s.verb)) throw new Error(`${where} step ${i + 1}: verb must be one of ${VERBS.join(', ')}`)
      const uri = vscode.Uri.file(s.path)
      let doc: vscode.TextDocument
      try {
        doc = await vscode.workspace.openTextDocument(uri)
      } catch {
        throw new Error(`${where} step ${i + 1}: can't open ${s.path}`)
      }
      if (s.startLine < 1 || s.endLine < s.startLine || s.endLine > doc.lineCount)
        throw new Error(`${where} step ${i + 1}: lines ${s.startLine}-${s.endLine} don't fit ${relative(folder, uri)}, which has ${doc.lineCount} lines`)
      steps.push({
        verb: s.verb,
        title: s.title,
        actor: s.actor?.trim() || undefined,
        note: s.note,
        path: relative(folder, uri),
        startLine: s.startLine,
        endLine: s.endLine,
        anchor: doc.lineAt(s.startLine - 1).text.trim() || undefined,
        focus: s.focus?.length ? s.focus : undefined,
        arrows: s.arrows?.length ? s.arrows : undefined,
        fields: s.fields?.length ? s.fields : undefined
      })
    }
    out.flows.push({ title: part.title.trim(), kind: part.kind, description: part.description?.trim() || undefined, diagram: part.diagram, steps })
  }
  const dir = vscode.Uri.joinPath(folder.uri, ...DIR)
  await vscode.workspace.fs.createDirectory(dir)
  const file = vscode.Uri.joinPath(dir, `${slugify(flow.schema)}.json`)
  await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(out, null, 2) + '\n'))
  return file
}

async function read(file: vscode.Uri): Promise<SavedFlow> {
  const f = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8')) as SavedFlow
  // A file from before flows were split holds one list of steps.
  const old = (f as unknown as { steps?: FlowStep[] }).steps
  if (!Array.isArray(f.flows) && Array.isArray(old)) f.flows = [{ title: 'Lifecycle', kind: 'lifecycle', steps: old }]
  if (typeof f.schema !== 'string' || typeof f.path !== 'string' || !Array.isArray(f.flows)) throw new Error(`${file.fsPath} is not a data flow`)
  return f
}

export async function list(): Promise<FlowSummary[]> {
  const out: FlowSummary[] = []
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const dir = vscode.Uri.joinPath(folder.uri, ...DIR)
    let entries: [string, vscode.FileType][]
    try {
      entries = await vscode.workspace.fs.readDirectory(dir)
    } catch {
      continue
    }
    for (const [name, type] of entries) {
      if (type !== vscode.FileType.File || !name.endsWith('.json')) continue
      const file = vscode.Uri.joinPath(dir, name)
      try {
        const f = await read(file)
        out.push({ file: file.fsPath, schema: f.schema, description: f.description, flows: f.flows.length, steps: f.flows.reduce((n, p) => n + p.steps.length, 0) })
      } catch {
        // Skip files that aren't data flows.
      }
    }
  }
  return out.sort((a, b) => a.schema.localeCompare(b.schema))
}

// A flow ready to show: absolute paths, and every step moved to where its
// anchor line is now.
export interface OpenFlow extends Omit<SavedFlow, 'flows'> {
  file: string
  flows: (Omit<FlowPart, 'steps'> & { steps: (FlowStep & { stale: boolean })[] })[]
}

// Finds a flow by file path or schema name.
export async function open(name: string): Promise<OpenFlow> {
  const all = await list()
  const hit = all.find((f) => f.file === name) ?? all.find((f) => f.schema === name) ?? all.find((f) => f.schema.toLowerCase() === name.toLowerCase())
  if (!hit) throw new Error(`No data flow for "${name}". Saved: ${all.map((f) => f.schema).join(', ') || 'none'}`)
  const file = vscode.Uri.file(hit.file)
  const f = await read(file)
  const place = async (s: FlowStep) => {
    const path = stepUri(file, s).fsPath
    try {
      return { ...s, path, ...relocate(await vscode.workspace.openTextDocument(vscode.Uri.file(path)), s) }
    } catch {
      return { ...s, path, stale: true }
    }
  }
  const parts = await Promise.all(f.flows.map(async (p) => ({ ...p, steps: await Promise.all(p.steps.map(place)) })))
  return { ...f, file: hit.file, path: stepUri(file, f).fsPath, flows: parts }
}

// The schema of every saved flow, with absolute paths, so hover cards work
// for them too.
export async function schemaDefs(): Promise<SchemaDef[]> {
  const out: SchemaDef[] = []
  for (const summary of await list()) {
    const file = vscode.Uri.file(summary.file)
    try {
      const f = await read(file)
      out.push({ name: f.schema, description: f.description, path: stepUri(file, f).fsPath })
    } catch {
      // Skip a file that stopped being readable.
    }
  }
  return out
}
