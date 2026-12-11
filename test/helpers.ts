import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config } from '../src/config.ts'

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    orcaBin: 'orca',
    allowUserIds: ['alice'],
    allowChatIds: ['group-1'],
    allowAnyChat: false,
    routes: {},
    autoBind: 'off',
    agentId: 'codex',
    subjectPrefix: '企微',
    callerTitle: 'wecom-connector',
    stateDir: mkdtempSync(join(tmpdir(), 'orca-wecom-')),
    controlPort: 0,
    replyUnauthorized: false,
    turnTimeoutSec: 5,
    pollIntervalMs: 1,
    maxContentChars: 100,
    auditFullText: false,
    promptTemplate: '',
    ...overrides,
  }
}
