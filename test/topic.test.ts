import { strict as assert } from "node:assert"
import { test } from "node:test"
import { Activity, buildTopicPrompt, cleanTopic, createTopics, firstUserText, usefulTitle, withTopic } from "../src/topic.ts"

test("usefulTitle drops placeholder titles", () => {
  assert.equal(usefulTitle("New session - 2026-01-01T10:00:00Z"), undefined)
  assert.equal(usefulTitle("  "), undefined)
  assert.equal(usefulTitle(undefined), undefined)
  assert.equal(usefulTitle("Untitled"), undefined)
  assert.equal(usefulTitle("Fix  the\nparser"), "Fix the parser")
})

test("firstUserText finds the first user prompt", () => {
  const messages = [{ type: "system" }, { type: "user", text: "  " }, { type: "user", text: "Add dark mode" }, { type: "user", text: "later" }]
  assert.equal(firstUserText(messages), "Add dark mode")
  assert.equal(firstUserText([null, 3, { type: "assistant" }]), undefined)
})

test("buildTopicPrompt includes the title and a capped excerpt of the first prompt", () => {
  const prompt = buildTopicPrompt("Parser fix", "x".repeat(1000))
  assert.match(prompt, /Conversation title: Parser fix/)
  assert.ok(prompt.includes(`${"x".repeat(600)}...`))
  assert.ok(!prompt.includes("x".repeat(601)))
  assert.doesNotMatch(buildTopicPrompt(undefined, "hi"), /Conversation title/)
})

test("cleanTopic keeps a short phrase and rejects sentences", () => {
  assert.equal(cleanTopic('"Voice plugin logging."'), "Voice plugin logging")
  assert.equal(cleanTopic("Topic: **parser fix**\nmore text"), "parser fix")
  assert.equal(cleanTopic("src/index.ts cleanup"), "src index.ts cleanup")
  assert.equal(cleanTopic("This conversation is about fixing a parser bug in the app"), undefined)
  assert.equal(cleanTopic("   "), undefined)
  assert.equal(cleanTopic("123 456"), undefined)
  assert.equal(cleanTopic(undefined), undefined)
})

test("withTopic leads the line with the thread name", () => {
  assert.equal(withTopic("voice plugin logging", "All done."), "Voice plugin logging thread: All done.")
  assert.equal(withTopic("Playtest thread", "All done."), "Playtest thread: All done.")
  assert.equal(withTopic(undefined, "All done."), "All done.")
  assert.equal(withTopic("parser", ""), "")
})

test("Activity reports other sessions active within the window", () => {
  const a = new Activity(1000)
  a.note("a", 0)
  assert.equal(a.othersActive("a", 10), false)
  a.note("b", 500)
  assert.equal(a.othersActive("a", 600), true)
  assert.equal(a.othersActive("b", 600), true)
  // "a" has aged out; "b" is alone.
  assert.equal(a.othersActive("b", 1200), false)
})

test("createTopics generates once per session and caches the result", async () => {
  let calls = 0
  const topics = createTopics({
    title: async () => "New session",
    messages: async () => [{ type: "user", text: "Make the voice say which thread is talking" }],
    generate: async (prompt) => {
      calls++
      assert.match(prompt, /which thread is talking/)
      assert.doesNotMatch(prompt, /Conversation title/)
      return "Thread names in voice"
    },
  })
  assert.equal(await topics.get("s1"), "Thread names in voice")
  assert.equal(await topics.get("s1"), "Thread names in voice")
  assert.equal(calls, 1)
})

test("createTopics falls back to the title when generation fails or times out", async () => {
  const logged: string[] = []
  const failing = createTopics({
    title: async () => "Parser fix",
    messages: async () => [],
    generate: async () => {
      throw new Error("quota")
    },
    log: (m) => logged.push(m),
  })
  assert.equal(await failing.get("s"), "Parser fix")
  assert.match(logged[0] ?? "", /quota/)

  const slow = createTopics({
    title: async () => "Parser fix",
    messages: async () => [],
    generate: (_prompt, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    timeoutMs: 20,
  })
  assert.equal(await slow.get("s"), "Parser fix")
})

test("createTopics returns nothing without a title or prompt, and retries later", async () => {
  let messages: unknown[] = []
  const topics = createTopics({
    title: async () => undefined,
    messages: async () => messages,
    generate: async () => "Later topic",
  })
  assert.equal(await topics.get("s"), undefined)
  await new Promise((r) => setImmediate(r))
  messages = [{ type: "user", text: "hello" }]
  assert.equal(await topics.get("s"), "Later topic")
})
