import * as vscode from 'vscode'
import type { ArchitectureSpec } from './diagram'
import type { SchemaDef } from './schemas'

// Walkthroughs are saved in the project at .clairvoyant/walkthroughs/<slug>.json
// so they can be replayed later. Step paths are stored relative to the
// workspace folder, and each step keeps the text of its first line as an
// anchor, so a replay can follow lines that moved since the tour was written.

export interface SavedStep {
  path: string
  startLine: number
  endLine: number
  title: string
  note: string
  color?: string
  anchor?: string
  // Ids of diagram boxes this step is about.
  focus?: string[]
  // Ids of the diagram arrows this step shows. No arrows show by default.
  arrows?: string[]
  // Names of the schemas this step uses.
  schemas?: string[]
}

export interface SavedWalkthrough {
  title: string
  description?: string
  updatedAt: string
  diagram?: ArchitectureSpec
  // Data shapes the walkthrough talks about. Paths are relative to the
  // workspace folder; fields are read from the code, not stored.
  schemas?: SchemaDef[]
  steps: SavedStep[]
}

export interface WalkthroughSummary {
  file: string
  title: string
  description?: string
  steps: number
  updatedAt: string
}

export const DIR = ['.clairvoyant', 'walkthroughs']

export function slugify(title: string) {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'walkthrough'
  )
}

function folderFor(uri: vscode.Uri): vscode.WorkspaceFolder {
  const folder = vscode.workspace.getWorkspaceFolder(uri) ?? vscode.workspace.workspaceFolders?.[0]
  if (!folder) throw new Error('Open a workspace folder to save walkthroughs')
  return folder
}

function relative(folder: vscode.WorkspaceFolder, uri: vscode.Uri) {
  const root = folder.uri.path.endsWith('/') ? folder.uri.path : folder.uri.path + '/'
  return uri.path.startsWith(root) ? uri.path.slice(root.length) : uri.fsPath
}

export async function save(
  title: string,
  description: string | undefined,
  steps: { uri: vscode.Uri; startLine: number; endLine: number; title: string; note: string; color?: string; focus?: string[]; arrows?: string[]; schemas?: string[] }[],
  extra: {
    diagram?: ArchitectureSpec
    // With absolute paths.
    schemas?: SchemaDef[]
    // Rewrite this file instead of the one named after the title.
    target?: vscode.Uri
  } = {}
): Promise<vscode.Uri> {
  const { diagram, target } = extra
  const folder = folderFor(steps[0].uri)
  const schemas = extra.schemas?.length ? extra.schemas.map((s) => ({ ...s, path: relative(folder, vscode.Uri.file(s.path)) })) : undefined
  const saved: SavedWalkthrough = { title, description, updatedAt: new Date().toISOString(), diagram, schemas, steps: [] }
  for (const s of steps) {
    let anchor: string | undefined
    try {
      const doc = await vscode.workspace.openTextDocument(s.uri)
      anchor = doc.lineAt(Math.min(s.startLine, doc.lineCount) - 1).text.trim() || undefined
    } catch {
      // An unreadable file still gets saved, just without an anchor.
    }
    saved.steps.push({
      path: relative(folder, s.uri),
      startLine: s.startLine,
      endLine: s.endLine,
      title: s.title,
      note: s.note,
      color: s.color,
      anchor,
      focus: s.focus?.length ? s.focus : undefined,
      arrows: s.arrows?.length ? s.arrows : undefined,
      schemas: s.schemas?.length ? s.schemas : undefined
    })
  }
  const dir = vscode.Uri.joinPath(folder.uri, ...DIR)
  await vscode.workspace.fs.createDirectory(dir)
  const file = target ?? vscode.Uri.joinPath(dir, `${slugify(title)}.json`)
  await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(saved, null, 2) + '\n'))
  return file
}

export async function list(): Promise<WalkthroughSummary[]> {
  const out: WalkthroughSummary[] = []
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
        const w = await read(file)
        out.push({ file: file.fsPath, title: w.title, description: w.description, steps: w.steps.length, updatedAt: w.updatedAt })
      } catch {
        // Skip files that aren't walkthroughs.
      }
    }
  }
  return out.sort((a, b) => a.title.localeCompare(b.title))
}

async function read(file: vscode.Uri): Promise<SavedWalkthrough> {
  const w = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8')) as SavedWalkthrough
  if (typeof w.title !== 'string' || !Array.isArray(w.steps) || !w.steps.length) throw new Error(`${file.fsPath} is not a walkthrough`)
  return w
}

// Finds a saved walkthrough by file path, file name or title.
export async function find(name: string): Promise<{ file: vscode.Uri; walkthrough: SavedWalkthrough }> {
  const all = await list()
  const key = name.toLowerCase()
  const hit =
    all.find((w) => w.file === name) ??
    all.find((w) => w.file.toLowerCase().endsWith(`/${key}`) || w.file.toLowerCase().endsWith(`/${key}.json`)) ??
    all.find((w) => w.title.toLowerCase() === key) ??
    all.find((w) => slugify(w.title) === slugify(name))
  if (!hit) {
    const names = all.map((w) => `"${w.title}"`).join(', ')
    throw new Error(`No saved walkthrough called "${name}". Saved: ${names || 'none'}`)
  }
  const file = vscode.Uri.file(hit.file)
  return { file, walkthrough: await read(file) }
}

// The saved walkthroughs that list a schema, with the 0-based indexes of the
// steps that use it.
export async function referencing(schema: string): Promise<{ file: string; title: string; total: number; steps: number[] }[]> {
  const out: { file: string; title: string; total: number; steps: number[] }[] = []
  for (const summary of await list()) {
    try {
      const w = await read(vscode.Uri.file(summary.file))
      const steps = w.steps.flatMap((s, i) => (s.schemas?.includes(schema) ? [i] : []))
      if (steps.length || w.schemas?.some((s) => s.name === schema)) out.push({ file: summary.file, title: w.title, total: w.steps.length, steps })
    } catch {
      // Skip a file that stopped being readable.
    }
  }
  return out
}

// Every schema in every saved walkthrough, with absolute paths. The first
// walkthrough to name a schema wins.
export async function schemaLibrary(): Promise<SchemaDef[]> {
  const out = new Map<string, SchemaDef>()
  for (const summary of await list()) {
    const file = vscode.Uri.file(summary.file)
    try {
      for (const s of (await read(file)).schemas ?? []) if (!out.has(s.name)) out.set(s.name, { ...s, path: stepUri(file, s).fsPath })
    } catch {
      // Skip a file that stopped being readable.
    }
  }
  return [...out.values()]
}

// Resolves a saved step's or schema's path against the folder that holds the
// walkthrough file (…/<folder>/.clairvoyant/walkthroughs/x.json).
export function stepUri(walkthroughFile: vscode.Uri, step: { path: string }): vscode.Uri {
  if (step.path.startsWith('/')) return vscode.Uri.file(step.path)
  return vscode.Uri.joinPath(walkthroughFile, '..', '..', '..', step.path)
}

// Moves a step to where its anchor line is now. Returns stale when the anchor
// can't be found, so the panel can say the lines may be wrong.
export function relocate(doc: { lineCount: number; lineAt(i: number): { text: string } }, step: { startLine: number; endLine: number; anchor?: string }) {
  const { startLine, endLine, anchor } = step
  if (!anchor) return { startLine, endLine, stale: false }
  const at = (i: number) => i >= 0 && i < doc.lineCount && doc.lineAt(i).text.trim() === anchor
  const origin = startLine - 1
  for (let d = 0; d < doc.lineCount; d++) {
    for (const i of d ? [origin - d, origin + d] : [origin]) {
      if (at(i)) return { startLine: i + 1, endLine: endLine + (i - origin), stale: false }
    }
  }
  return { startLine, endLine, stale: true }
}
