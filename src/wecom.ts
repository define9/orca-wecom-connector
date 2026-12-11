import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { WSClient } from '@wecom/aibot-node-sdk'
import type { WsFrame, WsFrameHeaders } from '@wecom/aibot-node-sdk'
import type { Secrets } from './config.ts'

export type WeComFrame<T = Record<string, unknown>> = WsFrame<T>

/** What a turn needs from the WeCom side; the self-test substitutes a fake. */
export interface Replier {
  stream(frame: WsFrameHeaders, streamId: string, content: string, finish: boolean): Promise<unknown>
  streamNonBlocking(frame: WsFrameHeaders, streamId: string, content: string, finish: boolean): Promise<unknown>
  push(chatId: string, markdown: string): Promise<unknown>
}

export function newStreamId(): string {
  return randomUUID()
}

export interface WeComEvents {
  onAuthenticated?: () => void
  onText?: (frame: WeComFrame) => void
  onOtherMessage?: (frame: WeComFrame) => void
  onEnterChat?: (frame: WeComFrame) => void
  onTemplateCardEvent?: (frame: WeComFrame) => void
  onDisconnected?: (reason: string) => void
  onReconnecting?: (attempt: number) => void
  onError?: (error: Error) => void
}

/** Owns the single long connection the WeCom bot is allowed to keep open. */
export class WeComBridge implements Replier {
  readonly client: WSClient
  private authenticatedAt = 0
  private readonly log: (message: string) => void

  constructor(secrets: Secrets, log: (message: string) => void = console.error) {
    this.log = log
    this.client = new WSClient({
      botId: secrets.botId,
      secret: secrets.botSecret,
      maxReconnectAttempts: -1,
      maxAuthFailureAttempts: 5,
      logger: {
        debug: () => {},
        info: (m: string) => this.log(`[wecom] ${m}`),
        warn: (m: string) => this.log(`[wecom] warn ${m}`),
        error: (m: string) => this.log(`[wecom] error ${m}`),
      },
    })
  }

  get isAuthenticated(): boolean {
    return this.authenticatedAt > 0 && this.client.isConnected
  }

  connect(events: WeComEvents): void {
    const c = this.client
    c.on('authenticated', () => {
      this.authenticatedAt = Date.now()
      events.onAuthenticated?.()
    })
    c.on('message.text', (frame) => events.onText?.(frame as WeComFrame))
    c.on('message', (frame) => {
      const body = (frame as WeComFrame).body as { msgtype?: string } | undefined
      if (body?.msgtype !== 'text') events.onOtherMessage?.(frame as WeComFrame)
    })
    c.on('event.enter_chat', (frame) => events.onEnterChat?.(frame as WeComFrame))
    c.on('event.template_card_event', (frame) => events.onTemplateCardEvent?.(frame as WeComFrame))
    c.on('disconnected', (reason) => events.onDisconnected?.(reason))
    c.on('reconnecting', (attempt) => events.onReconnecting?.(attempt))
    c.on('error', (error) => events.onError?.(error))
    c.connect()
  }

  disconnect(): void {
    this.client.disconnect()
  }

  stream(frame: WsFrameHeaders, streamId: string, content: string, finish: boolean): Promise<unknown> {
    return this.client.replyStream(frame, streamId, content, finish)
  }

  streamNonBlocking(frame: WsFrameHeaders, streamId: string, content: string, finish: boolean): Promise<unknown> {
    return this.client.replyStreamNonBlocking(frame, streamId, content, finish)
  }

  push(chatId: string, markdown: string): Promise<unknown> {
    return this.client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: markdown } })
  }

  welcome(frame: WsFrameHeaders, text: string): Promise<unknown> {
    return this.client.replyWelcome(frame, { msgtype: 'text', text: { content: text } })
  }

  async sendFile(chatId: string, path: string): Promise<unknown> {
    const buffer = await readFile(path)
    const media = await this.client.uploadMedia(buffer, { type: 'file', filename: basename(path) })
    return this.client.sendMediaMessage(chatId, 'file', media.media_id)
  }

  async sendImage(chatId: string, path: string): Promise<unknown> {
    const buffer = await readFile(path)
    const media = await this.client.uploadMedia(buffer, { type: 'image', filename: basename(path) })
    return this.client.sendMediaMessage(chatId, 'image', media.media_id)
  }
}
