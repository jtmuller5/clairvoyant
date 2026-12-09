// Finds a schema's definition in source text and reads its fields. Plain text
// only, with no VS Code imports, so it works for any language with
// `name: type` fields and can be tested on its own.

export interface SchemaField {
  name: string
  type?: string
  note?: string
}

// 0-based, inclusive.
export interface Block {
  start: number
  end: number
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const indentOf = (line: string) => line.length - line.trimStart().length
const isComment = (line: string) => /^\s*(\/\/|\/\*|\*|#)/.test(line)

// The line that declares `name`: `interface X`, `type X =`, `class X`,
// `const X =`, `X = z.object(`, `message X {` and the like.
export function findDefinition(lines: string[], name: string): number {
  const n = escape(name)
  const declared = new RegExp(`\\b(interface|type|class|struct|enum|record|message|model|table|trait|protocol|typedef|data class)\\s+${n}\\b`)
  const assigned = new RegExp(`^\\s*(export\\s+)?(const|let|var|final|val)?\\s*${n}\\s*(:[^=]+)?=[^=]`)
  let hit = lines.findIndex((l) => !isComment(l) && declared.test(l))
  if (hit < 0) hit = lines.findIndex((l) => !isComment(l) && assigned.test(l))
  return hit
}

// The block a definition spans: to its closing bracket when it opens one on
// its first lines, otherwise the indented lines under it (Python, YAML).
export function blockFrom(lines: string[], start: number): Block {
  let depth = 0
  let opened = false
  for (let i = start; i < lines.length; i++) {
    for (const c of lines[i]) {
      if (c === '{' || c === '(' || c === '[') {
        depth++
        opened = true
      } else if (c === '}' || c === ')' || c === ']') depth--
    }
    if (opened && depth <= 0) return { start, end: i }
    if (!opened && i >= start + 2) break
  }
  const base = indentOf(lines[start])
  let end = start
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    if (indentOf(lines[i]) <= base) break
    end = i
  }
  return { start, end }
}

// The fields declared directly inside a block: the lines at its shallowest
// inner indent that read `name: type` (or `Name = value` in an enum). A `//`
// or `#` comment on the line, or alone on the line above, becomes the note.
export function fieldsIn(lines: string[], block: Block): SchemaField[] {
  const inner: number[] = []
  for (let i = block.start + 1; i <= block.end; i++) if (lines[i].trim() && !isComment(lines[i])) inner.push(i)
  // The closing line sits at the definition's own indent.
  const body = inner.filter((i) => indentOf(lines[i]) > indentOf(lines[block.start]))
  if (!body.length) return []
  const indent = Math.min(...body.map((i) => indentOf(lines[i])))
  const isEnum = /\benum\b/.test(lines[block.start])
  const out: SchemaField[] = []
  for (const i of body) {
    if (indentOf(lines[i]) !== indent) continue
    let text = lines[i].trim()
    let note: string | undefined
    const trailing = text.match(/\s+(\/\/|#)\s?(.*)$/)
    if (trailing) {
      note = trailing[2].trim()
      text = text.slice(0, trailing.index).trim()
    }
    const above = i > 0 ? lines[i - 1].trim().match(/^(\/\/+|#+)\s?(.*)$/) : null
    if (!note && above) note = above[2].trim()

    const field = text.match(/^(?:(?:public|private|protected|readonly|final|required|optional|static)\s+)*["']?([A-Za-z_$][\w$-]*\??)["']?\s*:\s*(.*?)\s*[;,]?$/)
    if (field) {
      let type = field[2]
      if (/[{([]$/.test(type)) type += ' …'
      out.push({ name: field[1], type: type || undefined, note: note || undefined })
      continue
    }
    const member = isEnum ? text.match(/^([A-Za-z_$][\w$]*)\s*(?:=\s*(.*?))?\s*,?$/) : null
    if (member) out.push({ name: member[1], type: member[2] || undefined, note: note || undefined })
  }
  return out
}

// Code fields win; notes the walkthrough author wrote fill in by field name.
// When the code yields no fields, the author's list is all there is.
export function mergeFields(fromCode: SchemaField[], authored: SchemaField[] = []): SchemaField[] {
  if (!fromCode.length) return authored
  const key = (n: string) => n.replace(/\?$/, '')
  const notes = new Map(authored.map((f) => [key(f.name), f]))
  return fromCode.map((f) => ({ ...f, note: notes.get(key(f.name))?.note ?? f.note }))
}

// `pid, port, token, +2`
export function summarize(fields: SchemaField[], max = 3): string {
  const names = fields.map((f) => f.name.replace(/\?$/, ''))
  return names.length <= max + 1 ? names.join(', ') : `${names.slice(0, max).join(', ')}, +${names.length - max}`
}
