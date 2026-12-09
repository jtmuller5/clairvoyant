import * as vscode from 'vscode'
import { adopt, mapProblem, renamed, type Adopted, type Refs, type SystemMap } from './map-model'
import { machinesOf, type ArchitectureSpec } from './diagram'
import { DIR as WALKTHROUGHS } from './walkthroughs'
import { DIR as FLOWS } from './flows'

// The system map on disk: .clairvoyant/map.json, one per workspace folder.

export const FILE = ['.clairvoyant', 'map.json']

export const fileIn = (folder: vscode.Uri) => vscode.Uri.joinPath(folder, ...FILE)

// The workspace folder that holds a path. Never another folder: an edit meant
// for one project must not land in the next one's map.
export function folderOf(path: string): vscode.Uri {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))
  if (!folder) throw new Error(`${path} is not in a folder open in this window`)
  return folder.uri
}

// The folder of a saved walkthrough or data flow (…/<folder>/.clairvoyant/x/y.json).
export const folderOfSaved = (file: string) => vscode.Uri.joinPath(vscode.Uri.file(file), '..', '..', '..')

const readJson = async (file: vscode.Uri) => JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8'))
const writeJson = (file: vscode.Uri, data: unknown) => vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(data, null, 2) + '\n'))

// Undefined when the folder has no map. Throws when it has a broken one.
export async function load(folder: vscode.Uri): Promise<SystemMap | undefined> {
  const file = fileIn(folder)
  let map: SystemMap
  try {
    await vscode.workspace.fs.stat(file)
  } catch {
    return undefined
  }
  try {
    map = (await readJson(file)) as SystemMap
  } catch (e) {
    throw new Error(`${file.fsPath} is not valid JSON: ${e instanceof Error ? e.message : e}`)
  }
  const problem = Array.isArray(map.machines) ? mapProblem(map) : 'it has no machines'
  if (problem) throw new Error(`${file.fsPath} is not a system map: ${problem}`)
  return map
}

export const empty = (folder: vscode.Uri): SystemMap => ({ title: vscode.workspace.getWorkspaceFolder(folder)?.name ?? 'System', machines: [], arrows: [] })

export async function save(folder: vscode.Uri, map: SystemMap) {
  const problem = map.machines.length ? mapProblem(map) : 'A map needs at least one machine'
  if (problem) throw new Error(problem)
  const file = fileIn(folder)
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(file, '..'))
  await writeJson(file, { title: map.title, updatedAt: new Date().toISOString(), machines: map.machines, arrows: map.arrows ?? [] })
  return file
}

// A saved walkthrough, or one flow of a data flow, as the map sees it.
export interface Tour {
  key: string
  kind: 'walkthrough' | 'flow'
  title: string
  file: string
  // Which of a data flow's flows this is.
  part?: number
  // It carries its own diagram, so its ids aren't the map's.
  own: boolean
  steps: ({ title: string; path: string; startLine: number; endLine: number } & Refs)[]
}

export const tourKey = (file: string, part?: number) => (part === undefined ? file : `${file}#${part}`)

interface AnyStep extends Refs {
  title: string
  path: string
  startLine: number
  endLine: number
}
interface AnyTour {
  title?: string
  schema?: string
  diagram?: ArchitectureSpec
  steps?: AnyStep[]
  flows?: { title: string; diagram?: ArchitectureSpec; steps: AnyStep[] }[]
}

async function savedIn(folder: vscode.Uri): Promise<{ file: vscode.Uri; data: AnyTour }[]> {
  const out: { file: vscode.Uri; data: AnyTour }[] = []
  for (const parts of [WALKTHROUGHS, FLOWS]) {
    const dir = vscode.Uri.joinPath(folder, ...parts)
    let names: string[]
    try {
      names = (await vscode.workspace.fs.readDirectory(dir)).flatMap(([n, t]) => (t === vscode.FileType.File && n.endsWith('.json') ? [n] : []))
    } catch {
      continue
    }
    for (const name of names.sort()) {
      const file = vscode.Uri.joinPath(dir, name)
      try {
        const data = (await readJson(file)) as AnyTour
        if (data && typeof data === 'object') out.push({ file, data })
      } catch {
        // Skip a file that isn't JSON.
      }
    }
  }
  return out
}

const refs = (s: AnyStep) => ({ title: s.title, path: s.path, startLine: s.startLine, endLine: s.endLine, focus: s.focus, arrows: s.arrows })

export async function tours(folder: vscode.Uri): Promise<Tour[]> {
  const out: Tour[] = []
  for (const { file, data } of await savedIn(folder)) {
    const path = file.fsPath
    if (typeof data.schema === 'string') {
      // Files from before flows were split hold one list of steps.
      const flows = data.flows ?? (data.steps ? [{ title: 'Lifecycle', steps: data.steps }] : [])
      flows.forEach((f, part) => {
        const own = !!((f as { diagram?: unknown }).diagram ?? data.diagram)
        out.push({ key: tourKey(path, part), kind: 'flow', title: `${data.schema} · ${f.title}`, file: path, part, own, steps: f.steps.map(refs) })
      })
    } else if (typeof data.title === 'string' && Array.isArray(data.steps)) {
      out.push({ key: tourKey(path), kind: 'walkthrough', title: data.title, file: path, own: !!data.diagram, steps: data.steps.map(refs) })
    }
  }
  return out
}

// Moves the diagrams that saved walkthroughs and data flows carry into the
// map, and rewrites their steps to the map's ids. Everything else in those
// files stays as it is.
export async function adoptSaved(folder: vscode.Uri): Promise<{ files: number; added: string[] }> {
  let map = (await load(folder)) ?? empty(folder)
  const added: string[] = []
  const rewrites: { file: vscode.Uri; data: AnyTour }[] = []
  const take = (spec: ArchitectureSpec): Adopted => {
    const got = adopt(map, spec)
    map = got.map
    added.push(...got.added)
    return got
  }
  for (const { file, data } of await savedIn(folder)) {
    const shared = data.diagram && Array.isArray(machinesOf(data.diagram)) ? take(data.diagram) : undefined
    let changed = !!shared
    if (shared) {
      data.steps = data.steps?.map((s) => renamed(s, shared))
      delete data.diagram
    }
    for (const f of data.flows ?? []) {
      const to = f.diagram ? take(f.diagram) : shared
      if (!to) continue
      changed = true
      f.steps = f.steps.map((s) => renamed(s, to))
      delete f.diagram
    }
    if (changed) rewrites.push({ file, data })
  }
  if (!rewrites.length) return { files: 0, added }
  // The map first: if it can't be saved, the files keep their diagrams.
  await save(folder, map)
  for (const { file, data } of rewrites) await writeJson(file, data)
  return { files: rewrites.length, added }
}
