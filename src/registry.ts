import { homedir } from 'node:os'
import { join } from 'node:path'

// Each VS Code window runs its own extension host, so each one serves its own
// port and writes one file here. The MCP bridge reads them to route calls.
export const REGISTRY_DIR = join(homedir(), '.clairvoyant', 'windows')

export interface WindowEntry {
  pid: number
  port: number
  token: string
  folders: string[]
  focusedAt: number
}

export interface CallRequest {
  tool: string
  args: Record<string, unknown>
}

export type CallResponse = { result: unknown } | { error: string }
