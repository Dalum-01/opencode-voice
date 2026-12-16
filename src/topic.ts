// Which thread is talking: a short spoken topic for a session, said before its line when
// more than one session has been active recently. A short real title is used as it is;
// otherwise a topic is generated from the title and the first user prompt.
// Everything with side effects is injected.

import { withTimeout } from "./compose.ts"

/** Another session active within this window means lines say which thread they are from. */
export const BUSY_WINDOW_MS = 10 * 60 * 1000
const TOPIC_MAX_WORDS = 6
const TOPIC_MAX_CHARS = 48
const PROMPT_EXCERPT_CHARS = 600

/** Titles that say nothing about the work: OpenCode and other clients' placeholders. */
const PLACEHOLDER_TITLE = /^(new (session|thread|chat|conversation)|untitled|session|thread|chat)\b|^(child|sub-?agent) session/i

export function usefulTitle(title: string | undefined): string | undefined {
  const t = title?.replace(/\s+/g, " ").trim()
  if (!t || PLACEHOLDER_TITLE.test(t)) return undefined
  return t
}

interface MessageLike {
  readonly type?: unknown
  readonly text?: unknown
}

/** The first user prompt in a session's messages, if any. */
export function firstUserText(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const m = message as MessageLike
    if (m.type === "user" && typeof m.text === "string" && m.text.trim()) return m.text.trim()
  }
  return undefined
}

export function buildTopicPrompt(title: string | undefined, firstPrompt: string | undefined): string {
  const lines = [
    "Name what this coding conversation is about in 2 to 5 words, so someone juggling several conversations knows which one is speaking.",
    "Reply with the name only: a plain noun phrase, no quotes, no punctuation, no sentence. Example: voice plugin logging",
  ]
  if (title) lines.push(`Conversation title: ${title}`)
  if (firstPrompt) {
    const excerpt = firstPrompt.length > PROMPT_EXCERPT_CHARS ? `${firstPrompt.slice(0, PROMPT_EXCERPT_CHARS)}...` : firstPrompt
    lines.push(`First request:\n${excerpt}`)
  }
  return lines.join("\n")
}

/** A short speakable topic, or undefined when nothing usable is left. */
export function cleanTopic(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) ?? ""
  const words = firstLine
    .replace(/^\s*(topic|name|conversation)\s*:\s*/i, "")
    .replace(/[`*_"“”‘’#<>[\]{}()]/g, "")
    .replace(/[.!?:;,]+$/g, "")
    .replace(/[\\/|]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0 || words.length > TOPIC_MAX_WORDS) return undefined
  const topic = words.join(" ")
  if (topic.length > TOPIC_MAX_CHARS || !/[a-z]/i.test(topic)) return undefined
  return topic
}

/** "Voice plugin logging thread: <line>". Drops a trailing "thread" the topic already has. */
export function withTopic(topic: string | undefined, line: string): string {
  if (!topic || !line) return line
  const name = /\b(thread|session|conversation|chat)$/i.test(topic) ? topic : `${topic} thread`
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${line}`
}

export interface TopicDeps {
  readonly title: (sessionID: string) => Promise<string | undefined>
  readonly messages: (sessionID: string) => Promise<readonly unknown[]>
  readonly generate: (prompt: string, signal: AbortSignal) => Promise<string>
  readonly timeoutMs?: number
  readonly log?: (message: string) => void
}

/** One topic per session, generated once and cached. Never throws; undefined when nothing fits. */
export function createTopics(deps: TopicDeps) {
  const cache = new Map<string, Promise<string | undefined>>()
  const make = async (sessionID: string): Promise<string | undefined> => {
    const title = usefulTitle(await deps.title(sessionID).catch(() => undefined))
    // A short real title is what the user named the thread: say it as it is.
    const named = cleanTopic(title)
    if (named) {
      deps.log?.(`thread topic for ${sessionID}: "${named}" (title)`)
      return named
    }
    const first = firstUserText(await deps.messages(sessionID).catch(() => []))
    if (!title && !first) return undefined
    const controller = new AbortController()
    try {
      const topic = cleanTopic(await withTimeout(deps.generate(buildTopicPrompt(title, first), controller.signal), deps.timeoutMs ?? 6_000))
      if (topic) {
        deps.log?.(`thread topic for ${sessionID}: "${topic}" (generated)`)
        return topic
      }
    } catch (error) {
      controller.abort()
      deps.log?.(`thread topic failed, using the title: ${error instanceof Error ? error.message : String(error)}`)
    }
    return cleanTopic(title)
  }
  return {
    get(sessionID: string): Promise<string | undefined> {
      let topic = cache.get(sessionID)
      if (!topic) {
        if (cache.size >= 500) cache.clear()
        topic = make(sessionID).catch(() => undefined)
        cache.set(sessionID, topic)
        // An empty result is retried next time: the first prompt may not exist yet.
        void topic.then((t) => {
          if (t === undefined && cache.get(sessionID) === topic) cache.delete(sessionID)
        })
      }
      return topic
    },
  }
}

/** Top-level sessions seen recently, to tell whether more than one is in play. */
export class Activity {
  readonly #seen = new Map<string, number>()
  readonly #windowMs: number

  constructor(windowMs: number = BUSY_WINDOW_MS) {
    this.#windowMs = windowMs
  }

  note(sessionID: string, at: number = Date.now()): void {
    this.#seen.set(sessionID, at)
  }

  /** True when a session other than this one was active within the window. */
  othersActive(sessionID: string, at: number = Date.now()): boolean {
    let others = false
    for (const [id, seen] of this.#seen) {
      if (at - seen > this.#windowMs) this.#seen.delete(id)
      else if (id !== sessionID) others = true
    }
    return others
  }
}
