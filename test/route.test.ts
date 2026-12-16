// The decisions in route.ts, checked with made-up sessions and events: nothing here is
// spoken, no model is called and OpenCode is not running. Each test feeds events in and
// compares the exact lines handed to the speaker.

import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createRouter, type RouteEvent } from "../src/route.ts"
import type { VoiceSettings } from "../src/settings.ts"
import { createTopics } from "../src/topic.ts"

const MINUTE = 60 * 1000

interface FakeSession {
  readonly title?: string
  readonly parentID?: string
  readonly prompt?: string
  /** The reply the session ends its turn with. */
  readonly reply?: string
}

/** Made-up sessions. The names and requests are invented for these tests. */
const PARSER: FakeSession = { title: "Fix the date parser", prompt: "The date parser fails on leap years", reply: "All 42 tests pass." }
const INVOICES: FakeSession = { title: "Invoice export", prompt: "Add CSV export to invoices", reply: "The export is ready." }

function world(sessions: Record<string, FakeSession>, options: { topicModelFails?: boolean } = {}) {
  let time = 1_800_000_000_000
  let nextID = 0
  const lines: string[] = []
  const claims = new Set<string>()
  const stops: number[] = []
  let topicCalls = 0
  let replyNumber = 0
  const settings = {
    enabled: true,
    speakReplies: true,
    speakFailures: true,
    speakPermissions: true,
    speakQuestions: true,
    personality: "plain",
  } as VoiceSettings

  const find = (sessionID: string): FakeSession => {
    const session = sessions[sessionID]
    if (!session) throw new Error(`no session ${sessionID}`)
    return session
  }
  const messages = (sessionID: string): unknown[] => {
    const s = find(sessionID)
    const list: unknown[] = []
    if (s.prompt) list.push({ id: `${sessionID}-u`, type: "user", text: s.prompt })
    if (s.reply) list.push({ id: `${sessionID}-a${replyNumber}`, type: "assistant", content: [{ type: "text", text: s.reply }] })
    return list
  }

  // The real topic code, with a stand-in for the model that names a thread after its title.
  const topics = createTopics({
    title: async (sessionID) => find(sessionID).title,
    messages: async (sessionID) => messages(sessionID),
    generate: async (prompt) => {
      topicCalls++
      if (options.topicModelFails) throw new Error("model unavailable")
      if (/parser/i.test(prompt)) return "Date parser fix"
      if (/invoice/i.test(prompt)) return "Invoice export"
      return "Something else"
    },
  })

  const router = createRouter({
    isTopLevel: async (sessionID) => !find(sessionID).parentID,
    claim: async (key) => {
      if (claims.has(key)) return false
      claims.add(key)
      return true
    },
    settings: async () => settings,
    messages: async (sessionID) => messages(sessionID) as never,
    compose: async (reply) => reply,
    topic: (sessionID) => topics.get(sessionID),
    enqueue: (line) => lines.push(line.text),
    requestStop: async (at) => void stops.push(at),
    log: () => {},
    now: () => time,
  })

  const send = (event: Record<string, unknown>) => router.handle({ id: `e${nextID++}`, created: time, ...event } as RouteEvent)

  return {
    lines,
    stops,
    topicCalls: () => topicCalls,
    advance: (ms: number) => void (time += ms),
    /** Marks a key as already claimed by another plugin instance. */
    claimedElsewhere: (key: string) => void claims.add(key),
    nextEventID: () => `e${nextID}`,
    send,
    prompt: (sessionID: string) => send({ type: "session.inbox.enqueued", data: { sessionID, item: { type: "user" } } }),
    finish: (sessionID: string) => {
      replyNumber++
      return send({ type: "session.execution.succeeded", data: { sessionID } })
    },
    fail: (sessionID: string) => send({ type: "session.execution.failed", data: { sessionID, error: undefined } }),
    askPermission: (sessionID: string) => send({ type: "permission.asked", data: { sessionID, action: "edit" } }),
    ask: (sessionID: string, title: string) =>
      send({ type: "form.created", data: { form: { id: `f${nextID}`, sessionID, title, fields: [], metadata: {} } } }),
  }
}

// One session

test("one session: a reply is spoken with no thread name, and no topic is asked for", async () => {
  const w = world({ parser: PARSER })
  await w.prompt("parser")
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass."])
  assert.equal(w.topicCalls(), 0)
})

test("one session: failure, permission and question lines have no thread name", async () => {
  const w = world({ parser: PARSER })
  await w.prompt("parser")
  await w.fail("parser")
  await w.askPermission("parser")
  await w.ask("parser", "Which branch")
  assert.deepEqual(w.lines, ["The run failed.", "Permission needed to edit files.", "There's a question waiting for you: Which branch."])
  assert.equal(w.topicCalls(), 0)
})

test("one session: several replies in a row stay unnamed", async () => {
  const w = world({ parser: PARSER })
  for (let i = 0; i < 3; i++) {
    await w.prompt("parser")
    await w.finish("parser")
    w.advance(MINUTE)
  }
  assert.deepEqual(w.lines, ["All 42 tests pass.", "All 42 tests pass.", "All 42 tests pass."])
})
