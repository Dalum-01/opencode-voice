// The decisions in route.ts, checked with made-up sessions and events: nothing here is
// spoken, no model is called and OpenCode is not running. Each test feeds events in and
// compares the exact lines handed to the speaker.

import { strict as assert } from "node:assert"
import { test } from "node:test"
import { folderAllowed } from "../src/folders.ts"
import { createRouter, type RouteEvent } from "../src/route.ts"
import type { VoiceSettings } from "../src/settings.ts"
import { createTopics } from "../src/topic.ts"

const MINUTE = 60 * 1000

interface FakeSession {
  readonly title?: string
  readonly parentID?: string
  readonly prompt?: string
  /** The session's working folder. */
  readonly folder?: string
  /** The reply the session ends its turn with. */
  readonly reply?: string
}

/** Made-up sessions. The names and requests are invented for these tests. */
// A thread the user named: its short title is said as it is.
const PARSER: FakeSession = { title: "Fix the date parser", prompt: "The date parser fails on leap years", reply: "All 42 tests pass." }
// A thread still on its placeholder title: its name comes from the topic model.
const INVOICES: FakeSession = { title: "New session", prompt: "Add CSV export to invoices", reply: "The export is ready." }

function world(sessions: Record<string, FakeSession>, options: { topicModelFails?: boolean; replyFolders?: string[] } = {}) {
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
    replyFolders: options.replyFolders ?? [],
  } as Partial<VoiceSettings> as VoiceSettings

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

  // The real topic code, with a stand-in for the model that names a thread after its first request.
  const topics = createTopics({
    title: async (sessionID) => find(sessionID).title,
    messages: async (sessionID) => messages(sessionID),
    generate: async (prompt) => {
      topicCalls++
      if (options.topicModelFails) throw new Error("model unavailable")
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
    // The real folder comparison; a session with no known folder is spoken, as in the plugin.
    replyAllowed: async (sessionID, folders) => {
      const folder = find(sessionID).folder
      return folders.length === 0 || folder === undefined || folderAllowed(folder, folders)
    },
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
    now: () => time,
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

// Several sessions

test("two sessions: each reply starts with its own thread name", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("parser")
  await w.prompt("invoices")
  await w.finish("parser")
  await w.finish("invoices")
  assert.deepEqual(w.lines, ["Fix the date parser thread: All 42 tests pass.", "Invoice export thread: The export is ready."])
})

test("two sessions: the topic model is asked only for the untitled thread, and only once", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("parser")
  await w.prompt("invoices")
  await w.finish("parser")
  await w.finish("parser")
  await w.finish("invoices")
  await w.finish("invoices")
  assert.equal(w.lines.length, 4)
  assert.equal(w.topicCalls(), 1)
})

test("two sessions: failure, permission and question lines start with the thread name", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("parser")
  await w.prompt("invoices")
  await w.fail("parser")
  await w.askPermission("invoices")
  await w.ask("parser", "Which branch")
  assert.deepEqual(w.lines, [
    "Fix the date parser thread: The run failed.",
    "Invoice export thread: Permission needed to edit files.",
    "Fix the date parser thread: There's a question waiting for you: Which branch.",
  ])
})

test("the first reply is unnamed until a second session becomes active", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("parser")
  await w.finish("parser")
  await w.prompt("invoices")
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass.", "Fix the date parser thread: All 42 tests pass."])
})

test("a second session counts for 10 minutes after it was last active", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("invoices")
  w.advance(9 * MINUTE)
  await w.finish("parser")
  w.advance(2 * MINUTE)
  await w.finish("parser")
  assert.deepEqual(w.lines, ["Fix the date parser thread: All 42 tests pass.", "All 42 tests pass."])
})

test("a subagent does not count as a second session and is never spoken", async () => {
  const w = world({ parser: PARSER, helper: { parentID: "parser", title: "Search the code", prompt: "Find the parser", reply: "Found it." } })
  await w.prompt("parser")
  await w.finish("helper")
  await w.fail("helper")
  await w.askPermission("helper")
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass."])
})

// Edge cases

test("when the topic model fails, a titled thread is still named and an untitled one is spoken without a name", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES }, { topicModelFails: true })
  await w.prompt("parser")
  await w.prompt("invoices")
  await w.finish("parser")
  await w.finish("invoices")
  assert.deepEqual(w.lines, ["Fix the date parser thread: All 42 tests pass.", "The export is ready."])
})

test("with no usable title and no first prompt, the line is still spoken, without a name", async () => {
  const w = world({ blank: { title: "New session", reply: "Done." }, invoices: INVOICES })
  await w.prompt("invoices")
  await w.finish("blank")
  assert.deepEqual(w.lines, ["Done."])
  assert.equal(w.topicCalls(), 0)
})

test("an event another instance claimed is not acted on here, but its session still counts as active", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.prompt("parser")
  assert.equal(w.stops.length, 1)
  w.claimedElsewhere(`session.inbox.enqueued-${w.nextEventID()}`)
  await w.prompt("invoices")
  assert.equal(w.stops.length, 1)
  w.claimedElsewhere(`session.execution.succeeded-${w.nextEventID()}`)
  await w.finish("invoices")
  assert.deepEqual(w.lines, [])
  await w.finish("parser")
  assert.deepEqual(w.lines, ["Fix the date parser thread: All 42 tests pass."])
})

test("an event more than 2 minutes old is ignored and does not count as activity", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  const old = w.now() - 3 * MINUTE
  await w.send({ created: old, type: "session.inbox.enqueued", data: { sessionID: "invoices", item: { type: "user" } } })
  await w.send({ created: old, type: "session.execution.succeeded", data: { sessionID: "invoices" } })
  assert.deepEqual(w.lines, [])
  assert.deepEqual(w.stops, [])
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass."])
})

test("the same finished reply reported twice is spoken once", async () => {
  const w = world({ parser: PARSER })
  await w.finish("parser")
  await w.send({ type: "session.execution.succeeded", data: { sessionID: "parser" } })
  assert.deepEqual(w.lines, ["All 42 tests pass."])
})

test("a background item added to a session neither stops speech nor counts as activity", async () => {
  const w = world({ parser: PARSER, invoices: INVOICES })
  await w.send({ type: "session.inbox.enqueued", data: { sessionID: "invoices", item: { type: "synthetic" } } })
  assert.deepEqual(w.stops, [])
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass."])
})

// Reply folders

test("reply folders: a reply from another folder is not spoken, but its failures, permissions and questions are", async () => {
  const w = world(
    { parser: { ...PARSER, folder: "C:\\work\\parser" }, invoices: { ...INVOICES, folder: "C:\\other\\invoices" } },
    { replyFolders: ["C:\\work\\parser"] },
  )
  await w.finish("invoices")
  assert.deepEqual(w.lines, [])
  await w.fail("invoices")
  await w.askPermission("invoices")
  await w.ask("invoices", "Which branch")
  assert.deepEqual(w.lines, ["The run failed.", "Permission needed to edit files.", "There's a question waiting for you: Which branch."])
})

test("reply folders: a session whose replies are filtered out still counts as a second session", async () => {
  const w = world(
    { parser: { ...PARSER, folder: "C:\\work\\parser" }, invoices: { ...INVOICES, folder: "C:\\other\\invoices" } },
    { replyFolders: ["C:\\work\\parser"] },
  )
  await w.finish("invoices")
  await w.finish("parser")
  assert.deepEqual(w.lines, ["Fix the date parser thread: All 42 tests pass."])
})

test("reply folders: with no folders set, every session's replies are spoken", async () => {
  const w = world({ parser: { ...PARSER, folder: "C:\\work\\parser" } })
  await w.finish("parser")
  assert.deepEqual(w.lines, ["All 42 tests pass."])
})
