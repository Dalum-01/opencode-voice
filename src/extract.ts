// Pull the final assistant text of the latest turn out of a session's messages.
// Shape follows SessionMessageInfo from @opencode/client (assistant messages carry
// `content: Array<{ type: "text", text } | { type: "reasoning" } | { type: "tool" }>`).

export interface MessageLike {
  readonly id?: unknown
  readonly type?: unknown
  readonly content?: unknown
}

export interface FinalText {
  readonly messageID: string | undefined
  readonly text: string
}

function textOf(message: MessageLike): string {
  if (!Array.isArray(message.content)) return ""
  const parts: string[] = []
  for (const part of message.content as unknown[]) {
    if (!part || typeof part !== "object") continue
    const p = part as { type?: unknown; text?: unknown }
    if (p.type === "text" && typeof p.text === "string" && p.text.trim()) parts.push(p.text.trim())
  }
  return parts.join("\n\n")
}

/**
 * Walk back from the newest message to the most recent user message and return the
 * newest assistant message in that range that has visible text.
 */
export function finalAssistantText(messages: readonly MessageLike[]): FinalText | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message) continue
    if (message.type === "user") return undefined
    if (message.type !== "assistant") continue
    const text = textOf(message)
    if (text) return { messageID: typeof message.id === "string" ? message.id : undefined, text }
  }
  return undefined
}
