// Decide what to say for a finished reply. The summariser is injected; it receives
// only the summary prompt built from the reply text.

import type { Intensity, Personality, SummaryLength } from "./options.ts"
import { buildSummaryPrompt, cleanSpoken, fallbackSummary, isShortReply, SHORT_REPLY_LIMIT, spokenMaxChars } from "./text.ts"

export interface ComposeOptions {
  /** The signal aborts when the timeout passes, so the model request does not keep running. */
  readonly summarize: (prompt: string, signal: AbortSignal) => Promise<string>
  readonly personality?: Personality
  readonly intensity?: Intensity
  /** Flirty banter for playful and roast; no effect on plain. */
  readonly flirty?: boolean
  /** A character for playful and roast summaries; empty for none. No effect on plain. */
  readonly persona?: string
  readonly length?: SummaryLength
  /** Tags the voice can perform; the summary may use one, every other tag is removed. Empty for the Windows voice. */
  readonly tags?: readonly string[]
  readonly limit?: number
  readonly timeoutMs?: number
  readonly log?: (message: string) => void
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function spokenReply(reply: string, options: ComposeOptions): Promise<string> {
  if (!reply.trim()) return ""
  const tags = options.tags ?? []
  if (isShortReply(reply, options.limit ?? SHORT_REPLY_LIMIT)) return cleanSpoken(reply, tags)
  const controller = new AbortController()
  const prompt = buildSummaryPrompt(reply, {
    personality: options.personality ?? "plain",
    intensity: options.intensity,
    flirty: options.flirty,
    persona: options.persona,
    length: options.length,
    tags,
  })
  try {
    const summary = cleanSpoken(
      await withTimeout(options.summarize(prompt, controller.signal), options.timeoutMs ?? 15_000),
      tags,
      spokenMaxChars(options.length),
    )
    if (summary) return summary
  } catch (error) {
    controller.abort()
    options.log?.(`summary failed, using the first sentences instead: ${error instanceof Error ? error.message : String(error)}`)
  }
  return fallbackSummary(reply)
}
