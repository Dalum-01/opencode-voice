import { strict as assert } from "node:assert"
import { test } from "node:test"
import { Narrator, type NarratorDeps, type SpeechHandle } from "../src/narrator.ts"

async function waitFor(check: () => boolean, ms = 1_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting")
    await new Promise((r) => setTimeout(r, 2))
  }
}

function setup(overrides: Partial<NarratorDeps> = {}) {
  const spoken: string[] = []
  const stopped: string[] = []
  const finishers = new Map<string, () => void>()
  const state = { talking: false, stopEpoch: 0, enabled: true, lockFree: true, lockHeld: false, lockLost: false, releases: 0 }
  const deps: NarratorDeps = {
    speak(text): SpeechHandle {
      spoken.push(text)
      let resolve: () => void = () => {}
      const done = new Promise<void>((r) => {
        resolve = r
      })
      finishers.set(text, resolve)
      return {
        done,
        stop() {
          stopped.push(text)
          resolve()
        },
      }
    },
    userIsTalking: async () => state.talking,
    stopEpoch: async () => state.stopEpoch,
    isEnabled: async () => state.enabled,
    lock: {
      acquire: async () => {
        if (!state.lockFree) return false
        state.lockHeld = true
        return true
      },
      refresh: async () => !state.lockLost,
      release: async () => {
        state.lockHeld = false
        state.releases++
      },
    },
    pollMs: 3,
    ...overrides,
  }
  const narrator = new Narrator(deps)
  const finish = (text: string) => finishers.get(text)?.()
  return { narrator, spoken, stopped, state, finish }
}

test("plays one utterance at a time, in order", async () => {
  const { narrator, spoken, finish, state } = setup()
  narrator.enqueue({ key: "s1", text: "one", since: Date.now() })
  narrator.enqueue({ key: "s2", text: "two", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  assert.equal(narrator.speaking, true)
  assert.deepEqual(spoken, ["one"])
  finish("one")
  await waitFor(() => spoken.length === 2)
  assert.deepEqual(spoken, ["one", "two"])
  finish("two")
  await narrator.idle()
  assert.equal(state.lockHeld, false)
  assert.equal(state.releases, 2)
})

test("a newer utterance for the same session replaces the queued one", async () => {
  const { narrator, spoken, finish } = setup()
  narrator.enqueue({ key: "s1", text: "first", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  narrator.enqueue({ key: "s2", text: "old", since: Date.now() })
  narrator.enqueue({ key: "s3", text: "other", since: Date.now() })
  narrator.enqueue({ key: "s2", text: "new", since: Date.now() })
  finish("first")
  await waitFor(() => spoken.length === 2)
  finish("new")
  await waitFor(() => spoken.length === 3)
  finish("other")
  await narrator.idle()
  assert.deepEqual(spoken, ["first", "new", "other"])
})

test("stops when the user starts dictating, and does not start while they are", async () => {
  const { narrator, spoken, stopped, state } = setup()
  narrator.enqueue({ key: "s1", text: "talking", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  state.talking = true
  await waitFor(() => stopped.length === 1)
  assert.deepEqual(stopped, ["talking"])
  narrator.enqueue({ key: "s2", text: "later", since: Date.now() })
  await narrator.idle()
  assert.deepEqual(spoken, ["talking"])
})

test("stop() interrupts playback and clears the queue; newer items still play", async () => {
  const { narrator, spoken, stopped, finish } = setup()
  const t0 = Date.now()
  narrator.enqueue({ key: "s1", text: "a", since: t0 })
  narrator.enqueue({ key: "s2", text: "b", since: t0 })
  await waitFor(() => spoken.length === 1)
  narrator.stop(t0 + 1)
  await narrator.idle()
  assert.deepEqual(stopped, ["a"])
  assert.deepEqual(spoken, ["a"])
  narrator.enqueue({ key: "s3", text: "c", since: t0 + 2 })
  await waitFor(() => spoken.length === 2)
  finish("c")
  await narrator.idle()
  assert.deepEqual(spoken, ["a", "c"])
})

test("a stop request from another instance interrupts playback", async () => {
  const { narrator, spoken, stopped, state } = setup()
  const t0 = Date.now()
  narrator.enqueue({ key: "s1", text: "a", since: t0 })
  narrator.enqueue({ key: "s2", text: "b", since: t0 })
  await waitFor(() => spoken.length === 1)
  state.stopEpoch = t0
  await narrator.idle()
  assert.deepEqual(stopped, ["a"])
  assert.deepEqual(spoken, ["a"])
})

test("stops speaking when another instance has taken the speaker lock over", async () => {
  const { narrator, spoken, stopped, state } = setup()
  narrator.enqueue({ key: "s1", text: "a", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  state.lockLost = true
  await waitFor(() => stopped.length === 1)
  assert.deepEqual(stopped, ["a"])
})

test("nothing is spoken while voice is off", async () => {
  const { narrator, spoken, state } = setup()
  state.enabled = false
  narrator.enqueue({ key: "s1", text: "a", since: Date.now() })
  await narrator.idle()
  assert.deepEqual(spoken, [])
})

test("waits for the speaker lock and speaks the newest line for that session", async () => {
  const { narrator, spoken, state, finish } = setup()
  state.lockFree = false
  narrator.enqueue({ key: "s1", text: "stale", since: Date.now() })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(spoken, [])
  narrator.enqueue({ key: "s1", text: "fresh", since: Date.now() })
  state.lockFree = true
  await waitFor(() => spoken.length === 1)
  finish("fresh")
  await narrator.idle()
  assert.deepEqual(spoken, ["fresh"])
})

test("dispose stops playback and ignores new items", async () => {
  const { narrator, spoken, stopped } = setup()
  narrator.enqueue({ key: "s1", text: "a", since: Date.now() })
  narrator.enqueue({ key: "s2", text: "b", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  narrator.dispose()
  await narrator.idle()
  narrator.enqueue({ key: "s3", text: "c", since: Date.now() })
  await narrator.idle()
  assert.deepEqual(stopped, ["a"])
  assert.deepEqual(spoken, ["a"])
})

test("errors from dependencies never escape", async () => {
  const { narrator, spoken, finish } = setup({
    userIsTalking: async () => {
      throw new Error("hex broke")
    },
    stopEpoch: async () => {
      throw new Error("fs broke")
    },
  })
  narrator.enqueue({ key: "s1", text: "a", since: Date.now() })
  await waitFor(() => spoken.length === 1)
  finish("a")
  await narrator.idle()
  assert.deepEqual(spoken, ["a"])
})
