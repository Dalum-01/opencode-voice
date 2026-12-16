// What each OpenCode event leads to: which sessions count as active, which lines are spoken,
// and whether a line starts with its thread's topic. Everything with side effects is injected,
// so the decisions can be tested with made-up events.

import { finalAssistantText, type MessageLike } from "./extract.ts"
import type { VoiceSettings } from "./settings.ts"
import { failureLine, formLine, permissionLine } from "./text.ts"
import { Activity, withTopic } from "./topic.ts"

/** Events older than this when received (for example replayed after a reconnect) are not spoken. */
export const MAX_EVENT_AGE_MS = 2 * 60 * 1000
const FORM_TRACK_LIMIT = 200

interface EventBase {
  readonly id: string
  readonly created?: unknown
}

/** The fields of each subscribed event that the router reads. */
export type RouteEvent = EventBase &
  (
    | { readonly type: "session.inbox.enqueued"; readonly data: { readonly sessionID: string; readonly item: { readonly type: string } } }
    | { readonly type: "session.execution.succeeded"; readonly data: { readonly sessionID: string } }
    | { readonly type: "session.execution.failed"; readonly data: { readonly sessionID: string; readonly error?: { readonly message?: unknown } } }
    | { readonly type: "permission.asked"; readonly data: { readonly sessionID: string; readonly action: string } }
    | {
        readonly type: "form.created"
        readonly data: {
          readonly form: {
            readonly id: string
            readonly sessionID: string
            readonly title: string
            readonly fields: readonly { readonly key: string; readonly type: string }[]
            readonly metadata?: Readonly<Record<string, unknown>> | null
          }
        }
      }
    | { readonly type: "form.replied" | "form.cancelled"; readonly data: { readonly id: string; readonly sessionID: string } }
  )

export interface SpokenLine {
  readonly key: string
  readonly text: string
  readonly since: number
}

export interface RouteDeps {
  /** False for subagent sessions, which are never spoken and never count as activity. */
  readonly isTopLevel: (sessionID: string) => Promise<boolean>
  /** True for exactly one caller per key, across every plugin instance. */
  readonly claim: (key: string) => Promise<boolean>
  readonly settings: () => Promise<VoiceSettings>
  /** Whether this session's finished reply may be spoken under replyFolders. */
  readonly replyAllowed: (sessionID: string, folders: readonly string[]) => Promise<boolean>
  readonly messages: (sessionID: string) => Promise<readonly MessageLike[]>
  /** Spoken text for a reply: read as it is when short, summarised when long. */
  readonly compose: (reply: string, settings: VoiceSettings) => Promise<string | undefined>
  /** A short spoken topic for a session, or undefined when nothing fits. */
  readonly topic: (sessionID: string) => Promise<string | undefined>
  readonly enqueue: (line: SpokenLine) => void
  readonly requestStop: (at: number) => Promise<void>
  readonly log: (message: string) => void
  readonly now?: () => number
  readonly activity?: Activity
}

export function createRouter(deps: RouteDeps) {
  const now = deps.now ?? Date.now
  // Which thread is talking: with more than one thread active, each line starts with a short topic.
  const activity = deps.activity ?? new Activity()

  /** The line, led by the thread's topic when another thread has been active recently. */
  const labelled = async (sessionID: string, line: string, at: number): Promise<string> =>
    activity.othersActive(sessionID, at) ? withTopic(await deps.topic(sessionID), line) : line

  const speakReply = async (sessionID: string, since: number, s: VoiceSettings) => {
    const final = finalAssistantText(await deps.messages(sessionID))
    if (!final) return
    // succeeded may fire more than once for the same reply; speak each assistant message once.
    if (final.messageID && !(await deps.claim(`message-${final.messageID}`))) return
    // The topic is generated alongside the summary, so naming the thread adds no wait.
    const busy = activity.othersActive(sessionID, since)
    const [text, topic] = await Promise.all([deps.compose(final.text, s), busy ? deps.topic(sessionID) : undefined])
    if (text) deps.enqueue({ key: sessionID, text: withTopic(topic, text), since })
  }

  // When each announced form opened, so its reply or cancellation can log how long it stayed open.
  // A form answered within a second or two was filled in by software, not the user.
  const formOpened = new Map<string, number>()
  const formClosed = (kind: string, id: string, sessionID: string, received: number) => {
    const opened = formOpened.get(id)
    formOpened.delete(id)
    deps.log(`form ${id} ${kind} in session ${sessionID}${opened === undefined ? "" : ` after ${received - opened} ms`}`)
  }

  /** The session an event belongs to, for the activity record. */
  const sessionOf = (event: RouteEvent): string | undefined => {
    switch (event.type) {
      case "session.inbox.enqueued":
        return event.data.item.type === "user" ? event.data.sessionID : undefined
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "permission.asked":
        return event.data.sessionID
      case "form.created":
        return event.data.form.sessionID
      default:
        return undefined
    }
  }

  const handle = async (event: RouteEvent): Promise<void> => {
    const received = now()
    if (typeof event.created === "number" && event.created > 1e12 && received - event.created > MAX_EVENT_AGE_MS) return
    // Every instance records activity, before the claim, so each one knows how many threads are in play.
    const active = sessionOf(event)
    if (active && (await deps.isTopLevel(active))) activity.note(active, received)
    // Exactly one instance, in any process, handles each event.
    if (!(await deps.claim(`${event.type}-${event.id}`))) return
    switch (event.type) {
      case "session.inbox.enqueued": {
        // Only a prompt the user sent stops playback. Executions also start for synthetic
        // items such as background subagent results, and those must not silence the reply.
        if (event.data.item.type !== "user") return
        if (await deps.isTopLevel(event.data.sessionID)) await deps.requestStop(received)
        return
      }
      case "session.execution.succeeded": {
        const s = await deps.settings()
        if (!s.enabled || !s.speakReplies || !(await deps.isTopLevel(event.data.sessionID))) return
        // Only replies are limited to replyFolders; failures, permissions and questions always speak.
        if (!(await deps.replyAllowed(event.data.sessionID, s.replyFolders))) return
        await speakReply(event.data.sessionID, received, s)
        return
      }
      case "session.execution.failed": {
        const s = await deps.settings()
        if (!s.enabled || !s.speakFailures || !(await deps.isTopLevel(event.data.sessionID))) return
        const text = await labelled(event.data.sessionID, failureLine(event.data.error, s.personality), received)
        deps.enqueue({ key: event.data.sessionID, text, since: received })
        return
      }
      case "permission.asked": {
        const s = await deps.settings()
        if (!s.enabled || !s.speakPermissions || !(await deps.isTopLevel(event.data.sessionID))) return
        const text = await labelled(event.data.sessionID, permissionLine(event.data.action, s.personality), received)
        deps.enqueue({ key: event.data.sessionID, text, since: received })
        return
      }
      case "form.created": {
        const form = event.data.form
        const sessionID = form.sessionID
        const s = await deps.settings()
        const top = await deps.isTopLevel(sessionID)
        const spoken = s.enabled && s.speakQuestions && top
        // Shape only (field keys and types, metadata keys), never the question or answer text.
        const fields = form.fields.map((f) => `${f.key}:${f.type}`).join(",")
        const meta = Object.keys(form.metadata ?? {}).join(",") || "none"
        deps.log(
          `form ${form.id} created in ${top ? "top-level" : "child"} session ${sessionID}: ` +
            `title ${form.title.length} chars, fields [${fields}], metadata [${meta}], ${spoken ? "spoken" : "not spoken"}`,
        )
        if (formOpened.size >= FORM_TRACK_LIMIT) formOpened.clear()
        formOpened.set(form.id, received)
        if (!spoken) return
        deps.enqueue({ key: sessionID, text: await labelled(sessionID, formLine(form.title, s.personality), received), since: received })
        return
      }
      case "form.replied":
        formClosed("answered", event.data.id, event.data.sessionID, received)
        return
      case "form.cancelled":
        formClosed("cancelled", event.data.id, event.data.sessionID, received)
        return
    }
  }

  return { handle }
}
