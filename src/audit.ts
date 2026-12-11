import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export type AuditEvent = {
  event: string
  [key: string]: unknown
}

/** Append-only JSONL. Never write secrets here; full message text is opt-in via config. */
export class AuditLog {
  private readonly file: string
  private readonly includeText: boolean

  constructor(stateDir: string, includeText = false) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.file = join(stateDir, 'audit.jsonl')
    this.includeText = includeText
  }

  write(event: AuditEvent): void {
    const record = { at: new Date().toISOString(), ...event }
    try {
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    } catch {
      // Auditing must never break the bridge.
    }
  }

  text(value: string): string | undefined {
    return this.includeText ? value : undefined
  }
}
