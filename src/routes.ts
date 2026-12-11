import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type RouteSource = 'config' | 'auto' | 'manual'

export interface RouteEntry {
  sessionId: string
  source: RouteSource
  label?: string
  createdAt: string
}

/** What a turn needs from the route table; file-backed and storage-backed tables both fit. */
export interface RouteTable {
  get(key: string): string | undefined
  set(key: string, sessionId: string, source: RouteSource, label?: string): void
  remove(key: string): boolean
  list(): Array<{ key: string } & RouteEntry>
}

interface RouteFile {
  version: 1
  routes: Record<string, RouteEntry>
}

/**
 * Live conversation -> Orca session table. Config routes seed it; auto-created and manual
 * routes are written to <stateDir>/routes.json, which is re-read when it changes on disk,
 * so a new group needs neither a config edit nor a bridge restart.
 */
export class RouteStore implements RouteTable {
  private readonly file: string
  private entries = new Map<string, RouteEntry>()
  private mtimeMs = -1

  constructor(stateDir: string, seed: Record<string, string> = {}) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.file = join(stateDir, 'routes.json')
    for (const [key, sessionId] of Object.entries(seed)) {
      this.entries.set(key, { sessionId, source: 'config', createdAt: new Date(0).toISOString() })
    }
    this.reload()
  }

  private reload(): void {
    if (!existsSync(this.file)) return
    const mtimeMs = statSync(this.file).mtimeMs
    if (mtimeMs === this.mtimeMs) return
    this.mtimeMs = mtimeMs
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as RouteFile
      const merged = new Map<string, RouteEntry>()
      for (const [key, entry] of this.entries) {
        if (entry.source === 'config') merged.set(key, entry)
      }
      for (const [key, entry] of Object.entries(parsed.routes ?? {})) {
        if (entry?.sessionId) merged.set(key, entry)
      }
      this.entries = merged
    } catch {
      // A malformed file must not take the bridge down; keep the last good table.
    }
  }

  get(key: string): string | undefined {
    this.reload()
    return this.entries.get(key)?.sessionId
  }

  set(key: string, sessionId: string, source: RouteSource, label?: string): void {
    this.reload()
    this.entries.set(key, { sessionId, source, label, createdAt: new Date().toISOString() })
    this.persist()
  }

  remove(key: string): boolean {
    this.reload()
    const existed = this.entries.delete(key)
    if (existed) this.persist()
    return existed
  }

  list(): Array<{ key: string } & RouteEntry> {
    this.reload()
    return [...this.entries.entries()].map(([key, entry]) => ({ key, ...entry }))
  }

  private persist(): void {
    const routes: Record<string, RouteEntry> = {}
    for (const [key, entry] of this.entries) {
      if (entry.source !== 'config') routes[key] = entry
    }
    writeFileSync(this.file, JSON.stringify({ version: 1, routes } satisfies RouteFile, null, 2), { mode: 0o600 })
    this.mtimeMs = statSync(this.file).mtimeMs
  }
}

/**
 * In-memory table for hosts that keep their own store (the Orca plugin writes it to plugin
 * storage). `onPersist` may be async; failures are reported, never thrown into a turn.
 */
export class MemoryRouteStore implements RouteTable {
  private readonly entries = new Map<string, RouteEntry>()
  private readonly onPersist?: (entries: Record<string, RouteEntry>) => void | Promise<void>

  constructor(seed: Record<string, RouteEntry> = {}, onPersist?: (entries: Record<string, RouteEntry>) => void | Promise<void>) {
    for (const [key, entry] of Object.entries(seed)) {
      if (entry?.sessionId) this.entries.set(key, entry)
    }
    this.onPersist = onPersist
  }

  get(key: string): string | undefined {
    return this.entries.get(key)?.sessionId
  }

  set(key: string, sessionId: string, source: RouteSource, label?: string): void {
    this.entries.set(key, { sessionId, source, label, createdAt: new Date().toISOString() })
    this.persist()
  }

  remove(key: string): boolean {
    const existed = this.entries.delete(key)
    if (existed) this.persist()
    return existed
  }

  list(): Array<{ key: string } & RouteEntry> {
    return [...this.entries.entries()].map(([key, entry]) => ({ key, ...entry }))
  }

  private persist(): void {
    const entries: Record<string, RouteEntry> = {}
    for (const [key, entry] of this.entries) entries[key] = entry
    try {
      const result = this.onPersist?.(entries)
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined)
      }
    } catch {
      // Persistence problems must not break a turn.
    }
  }
}
