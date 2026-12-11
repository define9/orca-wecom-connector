import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Orca } from './orca.ts'

/**
 * `orca orchestration send` needs a caller identity. The bridge is a plain process, so it keeps
 * one dedicated Orca terminal as its mailbox: no agent runs there, so the bot's mail answer
 * never wakes anything.
 */
export class CallerHandle {
  private readonly file: string
  private readonly orca: Orca
  private readonly title: string
  private readonly configured?: string
  private cached?: string

  constructor(stateDir: string, orca: Orca, title: string, configured?: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.file = join(stateDir, 'caller.json')
    this.orca = orca
    this.title = title
    this.configured = configured
  }

  async get(): Promise<string> {
    if (this.configured) return this.configured
    if (this.cached) return this.cached
    if (existsSync(this.file)) {
      try {
        const handle = (JSON.parse(readFileSync(this.file, 'utf8')) as { handle?: string }).handle
        if (handle) {
          this.cached = handle
          return handle
        }
      } catch {
        // fall through and create one
      }
    }
    return this.refresh()
  }

  /** A terminal handle goes stale when Orca restarts or the pane closes: make a new one. */
  async refresh(): Promise<string> {
    const created = await this.orca.createTerminal(this.title)
    const handle = created.terminal?.handle
    if (!handle) throw new Error('orca terminal create did not return a handle')
    this.cached = handle
    writeFileSync(this.file, JSON.stringify({ handle, title: this.title, createdAt: new Date().toISOString() }), { mode: 0o600 })
    return handle
  }
}
