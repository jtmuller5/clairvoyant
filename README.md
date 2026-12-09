# Clairvoyant

A VS Code extension that lets an agent open files, highlight code, leave comment threads and run guided walkthroughs in your editor. The agent reaches it through an MCP server.

Each VS Code window listens on its own localhost port and records itself in `~/.clairvoyant/windows/`. The MCP server (`dist/bridge.js`) is a stdio process. It sends each tool call to the window whose workspace folder contains the file, and otherwise to the window you focused last.

## Install the extension

```bash
git clone https://github.com/jtmuller5/clairvoyant.git
cd clairvoyant
npm install
npm run install-ext
```

`npm run install-ext` builds the extension, packages a `.vsix` and installs it into VS Code (Insiders if its `code-insiders` command is on your PATH; set `CODE_CLI` to pick another). After a later change, run it again and then run "Developer: Reload Window" in each open window.

The MCP server runs from `dist/bridge.js` in this folder. Run `npm run build` at least once before you add it to a client.

## Add the MCP server to Claude Code

```bash
claude mcp add -s user clairvoyant -- node /path/to/clairvoyant/dist/bridge.js
```

`-s user` makes the tools available in every project. Use `-s project` to add it to one repo's `.mcp.json` instead.

Check that Claude Code can start the server:

```bash
claude mcp list
```

The tools load only in sessions started after you add the server. In a session, `/mcp` shows whether `clairvoyant` is connected.

## Add the MCP server to the Claude desktop app

1. Open Claude, then go to Settings → Developer → Edit Config. This opens `~/Library/Application Support/Claude/claude_desktop_config.json`.
2. Add `clairvoyant` under `mcpServers`:

   ```json
   {
     "mcpServers": {
       "clairvoyant": {
         "command": "/Users/<you>/.local/bin/node",
         "args": ["/path/to/clairvoyant/dist/bridge.js"]
       }
     }
   }
   ```

   Use absolute paths for both. The desktop app does not load your shell's `PATH`, so a bare `node` can fail to start. Run `which node` to get the path to your Node binary.

3. Quit Claude completely (⌘Q) and open it again.

The tools appear under the tools icon in the chat box. If the server doesn't start, its log is at `~/Library/Logs/Claude/mcp-server-clairvoyant.log`.

## Saved walkthroughs

Every walkthrough is saved to `.clairvoyant/walkthroughs/<title>.json` in the project. When no walkthrough is running, the Clairvoyant panel lists the saved ones; click one to replay it. You can also run "Clairvoyant: Open Walkthrough" from the command palette. Commit the folder to share tours with your team.

Questions you type in the panel go to your agent when it is waiting for replies. When no agent is listening, such as when you replay a saved walkthrough yourself, Clairvoyant runs Claude Code headless (`claude -p`) in the project with read-only tools to answer. Each question is one Claude Code call. Set `clairvoyant.model` to pick the model, and `clairvoyant.claudePath` if the `claude` binary isn't found.

You can also ask Claude to change the step you're on: a clearer note or title, other lines or another file, or other diagram boxes. The change shows right away and is saved to the walkthrough's file. Both a listening agent and headless Claude make the change with the `update_step` tool; headless Claude gets only that tool, pinned to your window. When a question shows the step should have explained something, Claude adds it to the note. Comments you leave on code lines (the + in the gutter, then Send to Claude) work the same way: Claude replies in the thread, and if a walkthrough is running and the comment clarifies the current step, Claude updates that step too. The panel labels what changed and marks the new paragraphs until you move to another step.

Each step stores the text of its first line. When the code has moved since the tour was saved, the step follows that line. If the line is gone, the panel warns that the step may be out of date.

## System map

Each project has one system map, saved in `.clairvoyant/map.json`: an architecture diagram of the whole system, with every machine, application, process, data store and outside service, and the arrows between them. Walkthroughs and data flows carry no diagram of their own. Their steps name boxes and arrows of the map by id, and the panel shows the part of the map those steps use, in the places the map has it.

Open the whole map with "Clairvoyant: Open System Map", with the System map row in the panel, or with the map icon in a running walkthrough, which lights that walkthrough up. It opens in an editor tab:

- **Click a box** to see what it is, its code, what it connects to, and every walkthrough and data flow that goes through it, with the step numbers.
- **Right-click a box** to open its file or folder.
- **Click a walkthrough or data flow** to light its path. Hover a step to see that step's boxes and arrows. Click a step to play from there. While it plays, the map follows the current step.
- **Not in any tour** lists the boxes no walkthrough or data flow covers yet.
- **Move around:** drag or scroll to pan, pinch or ⌘ scroll to zoom, Esc to clear the selection.

To draw it, ask your agent to "map this system in Clairvoyant". The agent uses `update_map`, which matches boxes and arrows by id, so later changes send only what changed. When a removal takes away something saved steps point at, the result lists those steps. A new walkthrough that brings pieces the map lacks adds them to it.

Walkthroughs and data flows saved before there was a map keep their own diagrams and still play. The map tab offers to move those diagrams into the map ("Clairvoyant: Move Saved Diagrams into the System Map" does the same). It matches boxes that are already there, rewrites the steps' ids and changes nothing else in the files.

## UI map

A project with a user interface can have a UI map: mockups of its screens on one board, where every part links to its code. Each app (a web app, a mobile app, a desktop app, a side panel) is one file, `.clairvoyant/ui/<app>.json`.

Open it with "Clairvoyant: Open UI Map" or the UI map row in the panel. It opens in an editor tab. If your cursor is in a file that a screen links to, it opens on that screen.

- **Click a part** (a button, a list, a form field) to open its code in the editor beside the map. The side lists its other code, such as its handler, query or endpoint. Hover shows the file and line.
- **Right-click a part** to open its code at any zoom. A part with no code of its own opens the one around it, or its screen's.
- **⌘ click a part** to go to the screen it leads to.
- **Click a screen** to see its code, its parts, the screens it leads to and is reached from, and the walkthrough and data flow steps on the same lines. Lines on the board show the way in and out. When the board is zoomed out, a click zooms to the screen first.
- **Find** a screen or part by name or by file.
- **You are here:** the screen and part your cursor is in are outlined in orange.

To draw it, ask your agent to "draw this app's screens on the Clairvoyant UI map". The agent reads the pages and describes each one as nested elements (rows, cards, lists, buttons), with the app's own labels, icons and colours. What several screens share, such as a sidebar, is a layout, drawn once and used by each. The mockups are drawn from that description, so they need no running app and no screenshots.

**New pages:** an app lists globs for its page files. A file that matches and that no screen links to shows under "Not drawn yet", and the panel counts it. "Copy request for your agent" copies a prompt that asks for those pages.

**Moved code:** each link stores the text of its first line and follows it, as walkthrough steps do. A link whose line or file is gone is marked on the mockup and listed under "Lost their code".

## Diagrams

The system map is an architecture diagram: the machines in the system, the applications on each machine, and the processes each application starts. Data stores and standalone processes sit directly in the machine.

The map also lists arrows between boxes. An arrow has a kind: `call` (solid), `data` (dashed, a read or write) or `event` (dotted, a notification), and it can point one way or both. No arrow shows in a walkthrough by default. Each step lists the arrows it shows, so the diagram shows only the traffic that step is about. The arrows also place the columns: boxes outside an application sit next to the applications they share arrows with, and the columns take the order that keeps arrows shortest, so a store two applications both use lands between them. Gaps widen only where an arrow needs room, and a short one-column machine goes under the machine before it when the pair is no taller than the tallest machine, so a wide system stays large enough to read in the panel. The panel draws it above every step with Excalidraw's renderer. A step's `focus` lists the ids of the boxes it is about; those boxes get an orange outline and the rest fade.

Each step zooms the diagram to the boxes it outlines and the arrows it shows, and the view glides there from the previous step's view. Click the diagram, or the magnifier button on it, to see the walkthrough's whole part of the map; click again to zoom back in. The copy button copies that whole part. Turn `clairvoyant.zoomDiagram` off to show the whole diagram on every step with no movement.

## Schemas

A walkthrough can list the data shapes it talks about: interfaces, types, classes, tables, zod schemas. Each entry is a name, the file that declares it, a one-sentence description and optional notes per field. The fields and their types are read from the code each time, so the list doesn't go stale. A step names the schemas it uses.

- **In the panel:** a step's schemas show as cards under its note, one row per field. The `{}` icon in the header lists every schema in the walkthrough. Click a name to go to its definition.
- **On hover:** hover a schema's name anywhere in code to see its card. This works with no walkthrough running, for every schema in the project's saved walkthroughs.
- **Folded:** during a walkthrough, schema definitions in the step's file that the step isn't about fold to one line, followed by a summary such as `◀ pid, port, token, +2`. They unfold when the walkthrough ends. Turn this off with `clairvoyant.foldSchemas`.

## Data flows

A data flow explains one schema as a few short flows, saved together in `.clairvoyant/flows/<schema>.json`:

- **Lifecycle:** how an object of that shape is created, where it is stored and how it is deleted.
- **One flow per use:** each way the object is read or changed gets its own flow, such as "Routing a tool call".

Each flow is a list of numbered steps in run-time order. A step has a verb (create, store, change, read or delete), the process or function that does it, the lines of code and the fields it sets or uses. Each flow is drawn on its part of the system map.

When no walkthrough is running, the panel lists the saved data flows under the walkthroughs. Click a schema to open its page:

- **An example:** one real object of that shape.
- **The flows:** lettered, A for the lifecycle. Click one to step through it.
- **The fields:** for each field, the steps that set it and the steps that use it, as a flow letter and step number such as `C2`. Click one to open that flow at that step.
- **Walkthroughs:** the saved walkthroughs that reference the schema.

A flow plays in the same paged view as a walkthrough: one step per page, with the diagram, the note, the question box, and ⌥] and ⌥[ to move. Three things are added:

- Each step shows its verb, who does it and the fields it touches. Its lines are highlighted in the verb's colour (green for create, yellow for store, purple for change, blue for read, red for delete).
- A step that moves data between two boxes is numbered on its arrow. A step that happens inside one process is numbered with a badge on its box.
- The steps before the current one stay drawn faintly, so the path so far is in view.

Ending a flow returns to the schema's page. During a walkthrough, a schema card that has a data flow links to that page.

Ask your agent for one with "show me the data flow for `WindowEntry`", or for all of them with "write a data flow for every schema in this project".

## Tools

| Tool                | What it does                                                                                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open_file`         | Opens a file and scrolls to a line range.                                                                                                                                                                                                                                    |
| `highlight`         | Colors line ranges. The note shows on hover, and its first line shows at the end of the code.                                                                                                                                                                                |
| `clear_highlights`  | Removes one highlight, or all of them.                                                                                                                                                                                                                                       |
| `annotate`          | Adds a comment thread beside a line range.                                                                                                                                                                                                                                   |
| `reply_thread`      | Adds a reply from Claude to a thread.                                                                                                                                                                                                                                        |
| `close_thread`      | Removes one thread, or all threads outside the walkthrough.                                                                                                                                                                                                                  |
| `read_threads`      | Lists threads and their comments, including threads you started.                                                                                                                                                                                                             |
| `wait_for_user`     | Waits up to 240 seconds for a reply in a thread or the walkthrough panel, or a step change in the walkthrough.                                                                                                                                                               |
| `start_walkthrough` | Starts a guided tour and saves it to `.clairvoyant/walkthroughs/` in the project. Each step highlights its lines in the editor and shows its note in the Clairvoyant panel in the right side bar. Move with the panel's buttons, ⌥] and ⌥[, or the arrows in the status bar. |
| `update_step`       | Changes one step of the running walkthrough (title, note, file, lines, diagram focus) and saves it.                                                                                                                                                                          |
| `list_walkthroughs` | Lists the walkthroughs saved in the project.                                                                                                                                                                                                                                 |
| `play_walkthrough`  | Replays a saved walkthrough by title or file name.                                                                                                                                                                                                                           |
| `save_data_flow`    | Saves one schema's data flows (its lifecycle, then one flow per way it is read or changed) to `.clairvoyant/flows/` and shows it in the panel.                                                                                                                               |
| `list_data_flows`   | Lists the data flows saved in the project.                                                                                                                                                                                                                                   |
| `show_data_flow`    | Opens a saved data flow in the panel.                                                                                                                                                                                                                                        |
| `get_map`           | Returns the project's system map, with its ids, and the saved tours.                                                                                                                                                                                                         |
| `update_map`        | Draws or changes the system map in `.clairvoyant/map.json`.                                                                                                                                                                                                                  |
| `show_map`          | Opens the whole system map in an editor tab, with a walkthrough or data flow lit up if one is named.                                                                                                                                                                         |
| `get_ui_map`        | Returns the UI map: its screens, page files not drawn yet, and links that lost their code.                                                                                                                                                                                   |
| `update_ui_map`     | Draws or changes screens of the UI map in `.clairvoyant/ui/`.                                                                                                                                                                                                                |
| `show_ui_map`       | Opens the UI map in an editor tab, at one screen if it is named.                                                                                                                                                                                                             |
| `go_to_step`        | Jumps the walkthrough to a step.                                                                                                                                                                                                                                             |
| `end_walkthrough`   | Ends the walkthrough and removes its highlights.                                                                                                                                                                                                                             |
| `get_selection`     | Returns the selected file, lines and text.                                                                                                                                                                                                                                   |
| `open_editors`      | Lists the files open in tabs.                                                                                                                                                                                                                                                |
| `clear_all`         | Removes every highlight, thread and walkthrough.                                                                                                                                                                                                                             |

The tools work only while a VS Code window with the extension is open on the same machine.
