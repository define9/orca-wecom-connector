export interface InboundText {
  fromUserId: string
  chatType: 'single' | 'group'
  chatId?: string
  text: string
}

/** Strip a leading @机器人 mention and collapse whitespace. */
export function normalizeText(text: string): string {
  return text
    .replace(/^@\S+\s*/u, '')
    .replace(/\r\n/g, '\n')
    .trim()
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…（已截断，原文 ${text.length} 字符）`
}

/**
 * What the agent receives. By default that is the message itself, untouched apart from the
 * @mention and the length cap. A template can wrap it: {text}, {chat} and {user} are replaced.
 */
export function buildPrompt(input: InboundText, maxChars: number, template = ''): string {
  const where = input.chatType === 'group' ? `群聊 ${input.chatId ?? '未知'}` : '单聊'
  const body = truncate(normalizeText(input.text), maxChars)
  if (!template.trim()) return body
  return template.replaceAll('{text}', body).replaceAll('{chat}', where).replaceAll('{user}', input.fromUserId)
}
