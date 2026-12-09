// stdio MCP server registered with Claude Code. It forwards each tool call to
// the VS Code window that owns the file (or thread, or highlight).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import * as fs from 'node:fs'
import { join, sep } from 'node:path'
import { REGISTRY_DIR, type CallResponse, type WindowEntry } from './registry'

function liveWindows(): WindowEntry[] {
  if (!fs.existsSync(REGISTRY_DIR)) return []
  const out: WindowEntry[] = []
  for (const name of fs.readdirSync(REGISTRY_DIR)) {
    const file = join(REGISTRY_DIR, name)
    try {
      const w = JSON.parse(fs.readFileSync(file, 'utf8')) as WindowEntry
      process.kill(w.pid, 0)
      out.push(w)
    } catch {
      fs.rmSync(file, { force: true })
    }
  }
  return out
}

function pickWindow(args: Record<string, unknown>): WindowEntry {
  const windows = liveWindows()
  if (!windows.length) throw new Error('No VS Code window is running Clairvoyant. Open VS Code with the extension installed.')

  // The extension sets this when it starts headless Claude for one window.
  const pinned = Number(process.env.CLAIRVOYANT_WINDOW)
  if (pinned) {
    const w = windows.find((w) => w.pid === pinned)
    if (!w) throw new Error('The VS Code window this answer belongs to is closed')
    return w
  }

  const id = (args.threadId ?? args.highlightId) as string | undefined
  const pid = id?.includes(':') ? Number(id.split(':')[0]) : undefined
  if (pid) {
    const w = windows.find((w) => w.pid === pid)
    if (!w) throw new Error(`The window that owned ${id} is closed`)
    return w
  }

  const path = (args.path ?? (args.steps as { path: string }[] | undefined)?.[0]?.path) as string | undefined
  if (path?.startsWith('/')) {
    let best: { w: WindowEntry; len: number } | undefined
    for (const w of windows) for (const f of w.folders) if ((path === f || path.startsWith(f + sep)) && f.length > (best?.len ?? -1)) best = { w, len: f.length }
    if (best) return best.w
  }

  return windows.sort((a, b) => b.focusedAt - a.focusedAt)[0]
}

async function call(tool: string, args: Record<string, unknown>) {
  try {
    const w = pickWindow(args)
    const res = await fetch(`http://127.0.0.1:${w.port}/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${w.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ tool, args })
    })
    const body = (await res.json()) as CallResponse
    if ('error' in body)
      return {
        isError: true,
        content: [{ type: 'text' as const, text: body.error }]
      }
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(body.result, null, 2) }]
    }
  } catch (e) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: e instanceof Error ? e.message : String(e)
        }
      ]
    }
  }
}

const path = z.string().describe('Absolute file path (preferred) or a path relative to the workspace root')
const startLine = z.number().int().min(1).describe('1-based first line')
const endLine = z.number().int().min(1).describe('1-based last line, inclusive')
const color = z.enum(['yellow', 'green', 'red', 'blue', 'purple'])
const range = z.object({ startLine, endLine })
const id = z.string().regex(/^[A-Za-z0-9_-]+$/)
// An architecture diagram: machines left to right, each
// holding applications and processes; an application holds the processes it
// starts. Layout is fixed by the extension.
const located = {
  about: z.string().optional().describe('One or two plain sentences on what this is and does. Shown when the user clicks the box on the system map'),
  path: z.string().optional().describe('File or folder its code is in, relative to the project root')
}
const leaf = {
  id: id.optional().describe('Give one to focus this box from a step. Unique across the diagram'),
  label: z.string().describe('A name, not a sentence'),
  port: z.number().int().optional(),
  ...located,
  kind: z
    .enum(['model', 'service', 'database', 'system'])
    .optional()
    .describe('service (default): our own code. model: serves a model. database: a data store, including files on disk. system: infrastructure we did not write')
}
const architecture = z.object({
  title: z.string(),
  machines: z
    .array(
      z.object({
        id: id.describe('Unique across the diagram'),
        label: z.string().describe('A computer, VM or container host, never a program. A system that runs on one computer has one machine'),
        detail: z.string().optional().describe('One short line, such as the hardware or OS'),
        ...located,
        processes: z
          .array(
            z.object({
              ...leaf,
              detail: z.string().optional().describe('Applications only: one short grey line under the name'),
              processes: z
                .array(z.object(leaf))
                .optional()
                .describe(
                  'Makes this an application: a program that starts and owns these processes (child processes, extension hosts, webviews). It is drawn as a white box around them. One level deep'
                )
            })
          )
          .min(1)
          .describe('Applications, standalone processes and data stores on this machine')
      })
    )
    .min(1),
  arrows: z
    .array(
      z.object({
        id: id.describe('Unique among the arrows. Steps show an arrow by this id'),
        from: z.string().describe('Id of a machine, application or process'),
        to: z.string().describe('Id of a machine, application or process. Not a box inside or around `from`'),
        label: z.string().optional().describe('What moves along it, in a few words, such as "POST /call"'),
        kind: z
          .enum(['call', 'data', 'event'])
          .optional()
          .describe(
            'call (default, solid): one side asks the other to do something. data (dashed): one side reads or writes the other. event (dotted): one side notifies the other without being asked'
          ),
        both: z.boolean().optional().describe('Arrowheads on both ends, for traffic in both directions')
      })
    )
    .optional()
    .describe('Every arrow any step will show. None is drawn in a walkthrough unless a step lists it in its `arrows`')
})

// The same shapes for changing the map, where a known id needs only the fields
// that change.
const boxEdit = {
  ...leaf,
  id: id.describe('Unique across the map. Walkthrough steps point at it, so keep it short and never reuse it for something else'),
  label: leaf.label.optional().describe('A name, not a sentence. Required for a new box')
}
const mapEdit = {
  title: z.string().optional().describe('Name of the system, such as "Clairvoyant"'),
  machines: z
    .array(
      z.object({
        id: boxEdit.id,
        label: z.string().optional().describe('A computer, VM, container host or managed cloud service, never a program. Required for a new machine'),
        detail: z.string().optional().describe('One short line, such as the hardware or OS'),
        ...located,
        processes: z
          .array(
            z.object({
              ...boxEdit,
              detail: z.string().optional().describe('Applications only: one short grey line under the name'),
              processes: z.array(z.object(boxEdit)).optional().describe('Makes this an application: a program that starts and owns these processes. One level deep')
            })
          )
          .optional()
          .describe('Boxes to add or change here. Boxes left out stay')
      })
    )
    .optional(),
  arrows: z
    .array(
      z.object({
        id,
        from: z.string().optional().describe('Id of a machine, application or process. Required for a new arrow'),
        to: z.string().optional(),
        label: z.string().optional().describe('What moves along it, in a few words, such as "POST /call"'),
        kind: z.enum(['call', 'data', 'event']).optional().describe('call (default): asks the other to do something. data: reads or writes it. event: notifies it without being asked'),
        both: z.boolean().optional()
      })
    )
    .optional()
    .describe('Arrows to add or change, matched by id'),
  remove: z.array(z.string()).optional().describe('Ids of boxes and arrows to remove. A box takes the boxes inside it and its arrows with it')
}
const project = path.describe("Absolute path of the project's root folder, or of any file in it")

// The UI map. Elements nest, which a tool schema can't say well, so the
// extension checks them and its errors name the element.
const codeLinks = z.array(
  z
    .object({
      label: z.string().optional().describe('What this code is, such as "Component", "Click handler", "Query" or "Endpoint"'),
      path: z.string().describe('File, relative to the project root'),
      startLine,
      endLine: endLine.optional()
    })
    .passthrough()
)
const elements = z.array(z.any()).describe(
  `Elements, top to bottom. Each is an object:
- type (required). Containers, which take children: column, row, grid (columns: n), card, list, listitem (icon, label and detail, then children at the end of the row), appbar (label is the title, children are the actions), sidebar, bottombar, nav, tabs, sheet, dialog. Others: heading, text, link, button (icon with no label for an icon button), icon, input, textarea, select, toggle, checkbox, radio, navitem (in sidebar, bottombar or nav), tab (in tabs), chip, badge, avatar, image, chart (detail: "line" or "bar"), table (items: the column names, rows: lists of text), code, divider, spacer, fab, progress, and slot (layouts only: where the screen goes).
- label: the text the app shows. detail: second line; for input, textarea and select, the value or placeholder.
- code: list of {label?, path, startLine, endLine?}. The first is what a click opens: the JSX or widget that draws this element, or its component. Add its handler, data hook, query or endpoint after it. Paths are relative to the project root.
- to: id of the screen it leads to ("app/id" for another app). about: one sentence, when the label doesn't say what it does.
- icon: a Lucide name such as "house" or "trash-2". tone: primary, secondary, muted, danger, success, warning. size: small, medium, large. active: true for the selected tab or nav item, or a switch that is on. repeat: draw it n times, for rows of a list.
- layout: grow (true fills the space left), width, height, gap, pad (px), align (start, center, end, between, stretch), color, background (hex).
A screen's body has no padding of its own: wrap content in a column with pad.`
)
const uiColor = z.string().describe('Hex colour')
const uiMapEdit = {
  app: z.object({
    id: id.describe('Short and stable: it names the file. One per user interface, such as "web" or "mobile"'),
    title: z.string().optional().describe('Required for a new app'),
    kind: z.enum(['mobile', 'web', 'desktop', 'panel']).optional().describe('Sets the frame: a phone, a browser page, a desktop window, or a narrow side panel. Required for a new app'),
    theme: z
      .object({ background: uiColor, surface: uiColor, text: uiColor, muted: uiColor, accent: uiColor, onAccent: uiColor, border: uiColor, radius: z.number(), font: z.string() })
      .partial()
      .optional()
      .describe("The app's own colours, from its theme file, so the mockups look like it"),
    pages: z
      .array(z.string())
      .optional()
      .describe(
        'Globs, relative to the project root, that match the files that are screens, such as "src/pages/**/*Page.tsx". New files that match are listed as not drawn yet. Match screens only, not their components'
      ),
    ignore: z.array(z.string()).optional().describe('Globs of files that match `pages` but are not screens'),
    layouts: z
      .array(z.object({ id, title: z.string().optional(), code: codeLinks.optional(), body: elements.optional() }))
      .optional()
      .describe('What several screens share, such as the sidebar and top bar, with one slot element where the screen goes. Link its parts to the layout component')
  }),
  screens: z
    .array(
      z.object({
        id: id.describe('Short and stable. Other screens point at it'),
        title: z.string().optional().describe('Required for a new screen'),
        route: z.string().optional().describe('URL path or route name, as the code has it'),
        group: z.string().optional().describe('Area of the app, such as "Settings". Screens of a group are drawn together'),
        about: z.string().optional().describe('One or two sentences: what the user does here'),
        layout: z.string().optional().describe('Id of the layout it is drawn in'),
        code: codeLinks.optional().describe('Where the page component is declared, then its route. Required for a new screen'),
        body: elements.optional()
      })
    )
    .optional()
    .describe('Screens to add or change, matched by id. A body is replaced whole; fields left out stay'),
  remove: z.array(z.string()).optional().describe('Ids of screens and layouts to remove')
}

// One step in the life of a schema.
const flowStep = z.object({
  verb: z
    .enum(['create', 'store', 'change', 'read', 'delete'])
    .describe('create: an object comes into being. store: it is written somewhere it will be read from later. change: its fields are updated. read: something uses it. delete: it is removed'),
  title: z.string().describe('A few words that read as one line of the story, such as "Rewritten on every focus change"'),
  actor: z.string().optional().describe('The process or function that does it, such as "Extension host · writeRegistry". Defaults to the label of the first box in focus'),
  note: z.string().describe('Markdown, one or two sentences: when this happens and why'),
  path,
  startLine,
  endLine,
  focus: z.array(z.string()).optional().describe('Ids of the diagram boxes where this step happens'),
  arrows: z.array(z.string()).optional().describe('Ids of the diagram arrows the object travels along in this step'),
  fields: z.array(z.string()).optional().describe('Names of the schema fields this step sets (create, change) or uses (store, read, delete)')
})

const server = new McpServer({ name: 'clairvoyant', version: '0.1.0' })

const tools: [string, string, z.ZodRawShape][] = [
  ['open_file', "Open a file in the user's VS Code and scroll to a line range.", { path, startLine: startLine.optional(), endLine: endLine.optional() }],
  [
    'highlight',
    'Color line ranges in a file. The note shows on hover, and its first line shows inline after the first range. Returns a highlightId.',
    {
      path,
      ranges: z.array(range).min(1),
      color: color.optional(),
      note: z.string().optional().describe('Markdown'),
      reveal: z.boolean().optional().describe('Scroll to the first range (default true)')
    }
  ],
  ['clear_highlights', 'Remove one highlight, or every highlight (except the walkthrough) when highlightId is left out.', { highlightId: z.string().optional() }],
  [
    'annotate',
    'Put a comment thread beside a line range. The user can reply in the thread. Returns a threadId.',
    {
      path,
      startLine,
      endLine,
      body: z.string().describe('Markdown'),
      title: z.string().optional()
    }
  ],
  ['reply_thread', 'Add a reply from Claude to a comment thread.', { threadId: z.string(), body: z.string().describe('Markdown') }],
  ['close_thread', "Remove one comment thread, or every thread that isn't part of the walkthrough.", { threadId: z.string().optional() }],
  ['read_threads', 'List comment threads with all their comments. Includes threads the user started on their own lines. Marks them read.', { unreadOnly: z.boolean().optional() }],
  [
    'wait_for_user',
    'Block until the user replies to or starts a thread, or moves to another walkthrough step. Returns the new replies and the current step. Use it to hold a live conversation in the editor.',
    {
      timeoutSeconds: z.number().int().min(1).max(240).optional().describe('Default 240. Call again to keep waiting.')
    }
  ],
  [
    'start_walkthrough',
    "Start a guided tour and save it to .clairvoyant/walkthroughs/<title>.json in the project, so the user can replay it from the Clairvoyant panel. A tour with the same title replaces the saved one. The diagram above each step is the part of the project's system map that the steps name in `focus` and `arrows`, so call get_map first and use its ids. If the project has no map, or the map lacks a part of the system, draw it with update_map before this. Each step opens its file, highlights its lines and shows its note in the side panel. The user moves with the panel buttons or ⌥] / ⌥[. Point each step at the exact lines its note talks about; for an overview step, use a short header comment or the one declaration it describes, never a block of imports.",
    {
      title: z.string().describe('Name of the tour, e.g. "How a tool call reaches the editor"'),
      description: z.string().optional().describe('One sentence on what the tour covers'),
      steps: z
        .array(
          z.object({
            path,
            startLine,
            endLine,
            title: z.string().describe('A few words'),
            note: z.string().describe('Markdown explanation'),
            color: color.optional(),
            focus: z
              .array(z.string())
              .optional()
              .describe('Ids of system map boxes (machines, applications or processes) this step is about. They are outlined and the rest fade. Give every step at least one'),
            arrows: z.array(z.string()).optional().describe('Ids of the system map arrows this step shows: the calls, reads and events it is about. Other arrows stay hidden'),
            schemas: z.array(z.string()).optional().describe('Names of the schemas, from the walkthrough-level list, that this step reads, builds or passes on')
          })
        )
        .min(1),
      schemas: z
        .array(
          z.object({
            name: z.string().describe('The name exactly as the code declares it, such as an interface, type, class, table or zod schema'),
            path: path.describe('The file that declares it'),
            description: z.string().optional().describe('One sentence: what this data is and who passes it to whom'),
            fields: z
              .array(z.object({ name: z.string(), type: z.string().optional(), note: z.string().optional().describe('What the field means, in a few words') }))
              .optional()
              .describe('Notes for fields that need one. The fields and types themselves are read from the code, so list only the fields you annotate')
          })
        )
        .optional()
        .describe('The data shapes this walkthrough talks about. The user sees each as a card in the panel and on hover anywhere in code, and their definitions fold in the editor.'),
      diagram: architecture
        .optional()
        .describe(
          'Pieces to add to the system map, when it lacks them: the machines, the applications on each, the processes each application starts, and the arrows between them. It only adds: a box the map has already is left as it is, and the result says if any of your ids became another. Prefer update_map, which can also change the map.'
        )
    }
  ],
  [
    'update_step',
    "Change one step of the running walkthrough and save it. Use it when the user asks, in the walkthrough panel, in a comment thread or here, for a step to be clearer: a better title or note, other lines or another file, or other diagram boxes. Also use it when a comment or question shows the current step should have explained something: add that to the note. Leave out the fields that don't change. Send the whole new note, not a diff.",
    {
      step: z.number().int().min(1).optional().describe('1-based step number. Defaults to the step the user is on'),
      title: z.string().optional(),
      note: z.string().optional().describe('Markdown'),
      path: path.optional(),
      startLine: startLine.optional(),
      endLine: endLine.optional(),
      focus: z.array(z.string()).optional().describe('Ids of diagram boxes'),
      arrows: z.array(z.string()).optional().describe('Ids of the diagram arrows this step shows. Send [] to show none'),
      schemas: z.array(z.string()).optional().describe("Names of the walkthrough's schemas this step uses"),
      color: color.optional()
    }
  ],
  ['list_walkthroughs', 'List the walkthroughs saved in the open workspace folders.', {}],
  [
    'play_walkthrough',
    'Start a saved walkthrough. Steps follow their code if it has moved since the tour was saved.',
    {
      name: z.string().describe('Title, file name or file path from list_walkthroughs')
    }
  ],
  [
    'save_data_flow',
    'Save the data flows of one schema to .clairvoyant/flows/<schema>.json and show them in the Clairvoyant panel. A schema gets several short flows, each a list of numbered steps in run-time order, drawn on the part of the project\'s system map that its steps name. Call get_map first and use its ids; add what the map lacks with update_map. The first flow is the lifecycle: how an object of this shape is created, where it is stored and how it is deleted, and nothing else. Then add one flow for each distinct way the object is read or changed: one feature or code path per flow, such as "Routing a tool call" or "Refreshed on focus". The user reads the step titles top to bottom as a story, so each title must make sense on its own. Every step should name the diagram boxes where it happens, and the arrow it travels along when data moves between boxes; a step inside one process gets a numbered badge on its box. Saving again replaces the file. Search the whole project for every use before saving, and read each file for exact line numbers. Point each step at the few lines that do the work, not at a whole function. Keep each flow to 2 to 6 steps.',
    {
      schema: z.string().describe('The name exactly as the code declares it, such as an interface, type, class, table or zod schema'),
      path: path.describe('The file that declares it'),
      description: z.string().optional().describe('One sentence: what this data is for, in terms of who uses it to do what'),
      example: z
        .string()
        .optional()
        .describe('One real object of this shape with believable values, as JSON or a code literal on a few lines. Take the values from the code, a fixture or real data when you can'),
      flows: z
        .array(
          z.object({
            title: z.string().describe('"Lifecycle" for the first. For the others, a few words naming the feature or code path, such as "Routing a tool call"'),
            kind: z.enum(['lifecycle', 'read', 'change']),
            description: z.string().optional().describe('One sentence on when this flow runs'),
            diagram: architecture.optional().describe('Pieces this flow adds to the system map'),
            steps: z.array(flowStep).min(1)
          })
        )
        .min(1)
        .describe('The lifecycle first, then one flow per way the object is read or changed'),
      diagram: architecture
        .optional()
        .describe(
          'Pieces to add to the system map, when it lacks them. It only adds; prefer update_map. Arrow labels get the step numbers added in front, so label an arrow with what it does, such as "writes"'
        ),
      open: z.boolean().optional().describe('Show the result in the panel after saving (default true). Pass false for all but the last when saving several')
    }
  ],
  ['list_data_flows', 'List the data flows saved in the open workspace folders, one per schema.', {}],
  ['show_data_flow', 'Open a saved data flow in the Clairvoyant panel.', { schema: z.string().describe('Schema name or file path from list_data_flows') }],
  [
    'get_map',
    "Read the project's system map: every machine, application, process, data store and arrow, with the ids that walkthrough and data flow steps name, and the tours saved so far. Call it before start_walkthrough and save_data_flow.",
    { path: project }
  ],
  [
    'update_map',
    "Draw or change the project's system map, saved in .clairvoyant/map.json. There is one map per project, and it covers the whole system, not one feature: every place code runs, every data store, every outside service it talks to, and an arrow for each distinct call, read, write or event between them. Walkthroughs and data flows show parts of it. To draw it the first time, read the project's entry points, deploy and process config, and every client of an outside service, then send it all. Give each box an `about` and, when its code is in the project, a `path`. Boxes and arrows are matched by id: send only what changes. A process listed under another parent moves there. Never invent a part you have not seen in the code or config. Keep ids that exist, since saved steps point at them.",
    { path: project, ...mapEdit, open: z.boolean().optional().describe('Show the map in an editor tab after saving (default true)') }
  ],
  [
    'show_map',
    "Open the project's whole system map in an editor tab. The user can click a box to see what it is, what it connects to and the tours through it.",
    { path: project, tour: z.string().optional().describe('Title of a walkthrough, or "Schema · Flow" of a data flow, to light up on the map') }
  ],
  [
    'get_ui_map',
    "Read the project's UI map: the mockups of its screens, what each part links to, the page files not drawn yet, and links whose code is gone. Call it before update_ui_map. Screens come as a summary; name some in `screens` to get their bodies.",
    { path: project, app: z.string().optional(), screens: z.array(z.string()).optional().describe('Ids of screens and layouts to return whole') }
  ],
  [
    'update_ui_map',
    "Draw or change the project's UI map, saved in .clairvoyant/ui/<app>.json: a mockup of every screen of an app, drawn together on one board, where clicking a part opens its code. The user orients themselves in the codebase with it. To draw it the first time, read the router, the theme, and then each page with the components it renders. Draw what the code renders, in its order, with its real labels, icons and colours: never invent a part. Draw the state a user normally sees, with believable data. Read each file for exact line numbers, and link every part a person would point at: each section, list, row, form field, button and nav item, plus its handler and data source. Don't link bare text. Point at the lines that draw that part, not the whole file. Put what screens share in a layout. A dialog or sheet worth finding is its own screen, with its page's body behind it. Send a few screens per call, setting the app up in the first. When you add, change or remove a screen in a project that has a UI map, update its screen here too.",
    { path: project, ...uiMapEdit, open: z.boolean().optional().describe('Show the map in an editor tab after saving (default true). Pass false for all but the last call of several') }
  ],
  [
    'show_ui_map',
    "Open the project's UI map in an editor tab, at one screen if it is named. Use it to show the user where in the app some code is.",
    { path: project, screen: z.string().optional().describe('Id, title or route of a screen') }
  ],
  ['go_to_step', 'Jump the running walkthrough to a step (1-based).', { step: z.number().int().min(1) }],
  ['end_walkthrough', 'End the walkthrough and remove its highlights and threads.', {}],
  ['get_selection', "Get the file, lines and text the user has selected in the active editor, plus the walkthrough step they're on.", {}],
  ['open_editors', 'List the files open in editor tabs.', {}],
  ['clear_all', 'Remove every highlight, thread and walkthrough.', {}]
]

// The extension limits headless Claude to the tools it needs, such as update_step.
const only = process.env.CLAIRVOYANT_TOOLS?.split(',').map((t) => t.trim())

for (const [name, description, inputSchema] of tools) {
  if (only && !only.includes(name)) continue
  // The SDK's generic inference recurses too deep on a loop over mixed shapes.
  const register = server.registerTool.bind(server) as (n: string, c: object, h: (a: Record<string, unknown>) => unknown) => void
  register(name, { description, inputSchema }, (args) => call(name, args))
}

void server.connect(new StdioServerTransport())
