import * as vscode from 'vscode'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Answers a question from the walkthrough panel when no agent is listening,
// by running Claude Code headless (`claude -p`) in the project folder with
// read-only tools. Text streams back through onText.

export interface AskOptions {
  cwd: string
  prompt: string
  onText(text: string): void
  // Clairvoyant tools to give Claude through the bridge, pinned to this window.
  tools?: { bridge: string; names: string[] }
}

// The extension host often starts without the user's shell PATH, so look in
// the places the installers put the binary.
function claudeBinary(): string {
  const configured = vscode.workspace.getConfiguration('clairvoyant').get<string>('claudePath')?.trim()
  if (configured) return configured
  const candidates = [join(homedir(), '.local', 'bin', 'claude'), join(homedir(), '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  return candidates.find((p) => fs.existsSync(p)) ?? 'claude'
}

export function askClaude({ cwd, prompt, onText, tools }: AskOptions): Promise<string> {
  // --tools limits which tools exist, so the answer can't edit or run
  // anything even under bypassPermissions. --allowedTools only skips prompts.
  // --strict-mcp-config starts only the MCP servers passed here, if any.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', '--strict-mcp-config']
  if (tools) {
    // The extension host is Electron; ELECTRON_RUN_AS_NODE makes it plain Node,
    // so the bridge runs even when node isn't on PATH.
    const mcp = {
      mcpServers: {
        clairvoyant: {
          command: process.execPath,
          args: [tools.bridge],
          env: { ELECTRON_RUN_AS_NODE: '1', CLAIRVOYANT_WINDOW: String(process.pid), CLAIRVOYANT_TOOLS: tools.names.join(',') }
        }
      }
    }
    args.push('--mcp-config', JSON.stringify(mcp), '--allowedTools', ...tools.names.map((n) => `mcp__clairvoyant__${n}`))
  }
  const model = vscode.workspace.getConfiguration('clairvoyant').get<string>('model')?.trim()
  if (model) args.push('--model', model)

  const env = { ...process.env }
  delete env.CLAUDECODE

  return new Promise((resolve, reject) => {
    const child = spawn(claudeBinary(), args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let text = ''
    let result: string | undefined
    let failure: string | undefined
    let buffer = ''
    let stderr = ''

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.type === 'stream_event') {
          const e = msg.event
          // Each turn starts a new message. Only the last one is the answer;
          // earlier ones are notes between file reads.
          if (e?.type === 'message_start') text = ''
          else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
            text += e.delta.text
            onText(text)
          }
        } else if (msg.type === 'result') {
          if (msg.is_error) failure = String(msg.result ?? msg.subtype ?? 'Claude failed')
          else result = String(msg.result ?? text)
        }
      }
    })
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')))
    child.on('error', (e) => reject(new Error(`Couldn't start Claude Code (${e.message}). Set "clairvoyant.claudePath" to the claude binary.`)))
    child.on('close', (code) => {
      if (result !== undefined) resolve(result)
      else reject(new Error(failure ?? (stderr.trim() || `claude exited with code ${code}`)))
    })
    child.stdin.end(prompt)
  })
}
