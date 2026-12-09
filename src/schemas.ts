import * as vscode from 'vscode'
import { blockFrom, fieldsIn, findDefinition, mergeFields, summarize, type SchemaField } from './schema-parse'

// Schemas are the data shapes a walkthrough talks about. A walkthrough lists
// them by name and file; the fields are read from the code each time, so the
// list can't go stale. This module finds each definition, shows a card on
// hover, folds definitions the current step isn't about, and writes a summary
// after a folded definition.

// As a walkthrough carries it. `path` is absolute here and relative on disk.
export interface SchemaDef {
  name: string
  description?: string
  path: string
  // Notes for fields, and the whole field list when the code can't be parsed.
  fields?: SchemaField[]
}

export interface ResolvedSchema {
  name: string
  description?: string
  uri: vscode.Uri
  // 1-based, inclusive. Both 0 when the definition wasn't found.
  startLine: number
  endLine: number
  fields: SchemaField[]
  found: boolean
}

let active: ResolvedSchema[] = []
let activeDefs: SchemaDef[] = []
// Schemas from every saved walkthrough, so hover works with no tour running.
let library: SchemaDef[] = []
const libraryCache = new Map<string, Promise<ResolvedSchema>>()
// Definitions this module folded, to unfold when the walkthrough ends.
const folded = new Map<string, Set<number>>()
let summaryType: vscode.TextEditorDecorationType

export async function resolve(def: SchemaDef): Promise<ResolvedSchema> {
  const uri = vscode.Uri.file(def.path)
  const missing: ResolvedSchema = { name: def.name, description: def.description, uri, startLine: 0, endLine: 0, fields: def.fields ?? [], found: false }
  let doc: vscode.TextDocument
  try {
    doc = await vscode.workspace.openTextDocument(uri)
  } catch {
    return missing
  }
  const lines = doc.getText().split(/\r?\n/)
  // The language server knows where a symbol is even in languages the text
  // search doesn't cover. It may not be running yet, so the search backs it up.
  let start = -1
  try {
    const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>('vscode.executeDocumentSymbolProvider', uri)
    const find = (list: (vscode.DocumentSymbol | vscode.SymbolInformation)[]): number => {
      for (const s of list) {
        if (s.name === def.name) return 'range' in s ? s.range.start.line : s.location.range.start.line
        const below = 'children' in s ? find(s.children) : -1
        if (below >= 0) return below
      }
      return -1
    }
    start = find(symbols ?? [])
  } catch {
    // Fall through to the text search.
  }
  if (start < 0) start = findDefinition(lines, def.name)
  if (start < 0) return missing
  const block = blockFrom(lines, start)
  return { ...missing, startLine: block.start + 1, endLine: block.end + 1, fields: mergeFields(fieldsIn(lines, block), def.fields), found: true }
}

export function getActive(): ResolvedSchema[] {
  return active
}

export async function setActive(defs: SchemaDef[]): Promise<ResolvedSchema[]> {
  activeDefs = defs
  active = await Promise.all(defs.map(resolve))
  decorate()
  return active
}

// Re-reads every definition, after a file is saved.
export async function refresh() {
  libraryCache.clear()
  if (activeDefs.length) await setActive(activeDefs)
}

export function setLibrary(defs: SchemaDef[]) {
  library = defs
  libraryCache.clear()
}

function lookup(name: string): Promise<ResolvedSchema> | undefined {
  const running = active.find((s) => s.name === name)
  if (running) return Promise.resolve(running)
  const def = library.find((s) => s.name === name)
  if (!def) return undefined
  let hit = libraryCache.get(name)
  if (!hit) libraryCache.set(name, (hit = resolve(def)))
  return hit
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function card(s: ResolvedSchema): vscode.MarkdownString {
  const where = s.found ? `${vscode.workspace.asRelativePath(s.uri)}:${s.startLine}` : `${vscode.workspace.asRelativePath(s.uri)} (definition not found)`
  const md = new vscode.MarkdownString(`**${s.name}** · \`${where}\``)
  if (s.description) md.appendMarkdown(`\n\n${s.description}`)
  if (s.fields.length) {
    md.appendMarkdown('\n\n| Field | Type | |\n|---|---|---|\n')
    for (const f of s.fields) md.appendMarkdown(`| \`${cell(f.name)}\` | ${f.type ? `\`${cell(f.type)}\`` : ''} | ${cell(f.note ?? '')} |\n`)
  }
  return md
}

const overlaps = (s: ResolvedSchema, keep: { startLine: number; endLine: number }) => s.startLine <= keep.endLine && s.endLine >= keep.startLine

// Folds the schema definitions in the editor that the step's lines don't
// touch, and unfolds the ones they do. The editor must be the active one.
export async function foldAround(editor: vscode.TextEditor, keep: { startLine: number; endLine: number }) {
  if (!vscode.workspace.getConfiguration('clairvoyant').get<boolean>('foldSchemas', true)) return
  const key = editor.document.uri.toString()
  const here = active.filter((s) => s.found && s.endLine > s.startLine && s.uri.toString() === key)
  const fold = here.filter((s) => !overlaps(s, keep)).map((s) => s.startLine - 1)
  const open = here.filter((s) => overlaps(s, keep)).map((s) => s.startLine - 1)
  if (open.length) await vscode.commands.executeCommand('editor.unfold', { selectionLines: open, levels: 1 })
  if (fold.length) {
    await vscode.commands.executeCommand('editor.fold', { selectionLines: fold, levels: 1 })
    const set = folded.get(key) ?? new Set<number>()
    for (const line of fold) set.add(line)
    folded.set(key, set)
  }
  decorate()
}

// Unfolds what foldAround folded, in the editors still visible.
export async function unfoldAll() {
  for (const editor of vscode.window.visibleTextEditors) {
    const lines = folded.get(editor.document.uri.toString())
    if (!lines?.size) continue
    // editor.unfold acts on the active editor only.
    if (editor !== vscode.window.activeTextEditor) continue
    await vscode.commands.executeCommand('editor.unfold', { selectionLines: [...lines], levels: 1 })
  }
  folded.clear()
}

// VS Code has no API for folded regions, but a fold splits an editor's
// visible ranges: the definition's first line ends one range and the line
// after it is in none.
function isFolded(editor: vscode.TextEditor, s: ResolvedSchema): boolean {
  const first = s.startLine - 1
  const inRange = (line: number) => editor.visibleRanges.some((r) => r.start.line <= line && line <= r.end.line)
  return s.endLine > s.startLine && editor.visibleRanges.some((r) => r.end.line === first) && !inRange(first + 1)
}

function decorate() {
  if (!summaryType) return
  for (const editor of vscode.window.visibleTextEditors) {
    const key = editor.document.uri.toString()
    const options: vscode.DecorationOptions[] = []
    for (const s of active) {
      if (!s.found || !s.fields.length || s.uri.toString() !== key || !isFolded(editor, s)) continue
      const line = editor.document.lineAt(s.startLine - 1)
      options.push({ range: new vscode.Range(line.range.end, line.range.end), renderOptions: { after: { contentText: `  ◀ ${summarize(s.fields)}` } } })
    }
    editor.setDecorations(summaryType, options)
  }
}

export function register(context: vscode.ExtensionContext, onChange: () => void) {
  summaryType = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), fontStyle: 'italic' } })
  context.subscriptions.push(
    summaryType,
    vscode.languages.registerHoverProvider(
      { scheme: 'file' },
      {
        async provideHover(doc, position) {
          const range = doc.getWordRangeAtPosition(position)
          if (!range) return
          const hit = lookup(doc.getText(range))
          if (!hit) return
          return new vscode.Hover(card(await hit), range)
        }
      }
    ),
    vscode.window.onDidChangeTextEditorVisibleRanges(() => decorate()),
    vscode.window.onDidChangeVisibleTextEditors(() => decorate()),
    vscode.workspace.onDidSaveTextDocument(() => void refresh().then(onChange))
  )
}
