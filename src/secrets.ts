import { execFileSync } from 'node:child_process'

export interface Secrets {
  botId: string
  botSecret: string
}

const KEYCHAIN_SERVICE = 'orca-wecom-connector'

function keychain(account: string): string | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}

/** Secrets never live in the repo: environment first, then the macOS keychain. */
export function tryLoadSecrets(): Secrets | undefined {
  const botId = process.env.WECOM_BOT_ID ?? keychain('bot-id')
  const botSecret = process.env.WECOM_BOT_SECRET ?? keychain('bot-secret')
  return botId && botSecret ? { botId, botSecret } : undefined
}

export function loadSecrets(): Secrets {
  const secrets = tryLoadSecrets()
  if (!secrets) {
    throw new Error(
      'Missing WeCom credentials. Set WECOM_BOT_ID / WECOM_BOT_SECRET, or store them with:\n' +
        `  security add-generic-password -s ${KEYCHAIN_SERVICE} -a bot-id -w '<BotID>'\n` +
        `  security add-generic-password -s ${KEYCHAIN_SERVICE} -a bot-secret -w '<Secret>'`,
    )
  }
  return secrets
}
