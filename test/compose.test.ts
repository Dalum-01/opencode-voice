import { strict as assert } from "node:assert"
import { test } from "node:test"
import { spokenReply, withTimeout } from "../src/compose.ts"

const long = "## Summary\n\n" + "I changed many things in the code base. ".repeat(10) + "\n```\ncode\n```"

test("short plain replies are spoken without calling the model", async () => {
  let called = false
  const text = await spokenReply("All **tests** pass.", {
    summarize: async () => {
      called = true
      return "x"
    },
  })
  assert.equal(text, "All tests pass.")
  assert.equal(called, false)
})

test("long replies are summarised and the summary is cleaned", async () => {
  let prompt = ""
  const text = await spokenReply(long, {
    summarize: async (p) => {
      prompt = p
      return "**I refactored** the parser. Do you want me to commit?"
    },
  })
  assert.equal(text, "I refactored the parser. Do you want me to commit?")
  assert.match(prompt, /<reply>/)
})

test("personality and tags reach the prompt; only allowed tags survive", async () => {
  let prompt = ""
  const text = await spokenReply(long, {
    personality: "roast",
    tags: ["[laugh]"],
    summarize: async (p) => {
      prompt = p
      return "Refactored the parser [laugh], took you long enough [sigh]."
    },
  })
  assert.match(prompt, /sarcastic sidekick/)
  assert.match(prompt, /\[laugh\]/)
  assert.equal(text, "Refactored the parser [laugh], took you long enough.")
  const windows = await spokenReply("Short and sweet [laugh].", { summarize: async () => "x" })
  assert.equal(windows, "Short and sweet.")
})

test("flirty reaches the prompt only when on", async () => {
  const prompts: string[] = []
  for (const flirty of [true, false]) {
    await spokenReply(long, {
      personality: "playful",
      flirty,
      summarize: async (p) => {
        prompts.push(p)
        return "Done."
      },
    })
  }
  assert.match(prompts[0] ?? "", /flirty, saucy edge/)
  assert.doesNotMatch(prompts[1] ?? "", /flirty/)
})

test("persona reaches the prompt only when set", async () => {
  const prompts: string[] = []
  for (const persona of ["a cheerful ship's engineer", ""]) {
    await spokenReply(long, {
      personality: "roast",
      persona,
      summarize: async (p) => {
        prompts.push(p)
        return "Done."
      },
    })
  }
  assert.match(prompts[0] ?? "", /^Character: a cheerful ship's engineer /m)
  assert.doesNotMatch(prompts[1] ?? "", /Character:/)
})

test("intensity and length reach the prompt, and the spoken text is capped by length", async () => {
  let prompt = ""
  const words = "Word ".repeat(80).trim()
  const one = await spokenReply(long, {
    personality: "roast",
    intensity: "savage",
    length: "sentence",
    summarize: async (p) => {
      prompt = p
      return `${words}.`
    },
  })
  assert.match(prompt, /merciless/)
  assert.match(prompt, /Exactly one short sentence/)
  assert.ok(one.length <= 200, String(one.length))
  const longer = await spokenReply(long, { length: "longer", summarize: async () => `${"Word ".repeat(150).trim()}.` })
  assert.ok(longer.length > 600 && longer.length <= 900, String(longer.length))
})

test("limit 0 always summarises, even a short reply", async () => {
  let called = false
  const text = await spokenReply("All tests pass.", {
    limit: 0,
    summarize: async () => {
      called = true
      return "Tests pass."
    },
  })
  assert.equal(called, true)
  assert.equal(text, "Tests pass.")
})

test("falls back to the first sentences when the model fails", async () => {
  const text = await spokenReply(long, {
    summarize: async () => {
      throw new Error("boom")
    },
  })
  assert.equal(text, "Summary. I changed many things in the code base.")
})

test("falls back when the model times out or returns nothing", async () => {
  const slow = await spokenReply(long, { summarize: () => new Promise<string>(() => {}), timeoutMs: 20 })
  assert.equal(slow, "Summary. I changed many things in the code base.")
  const empty = await spokenReply(long, { summarize: async () => "   " })
  assert.equal(empty, "Summary. I changed many things in the code base.")
})

test("empty reply says nothing", async () => {
  assert.equal(await spokenReply("  ", { summarize: async () => "x" }), "")
})

test("withTimeout rejects slow promises and passes fast ones", async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 50), 1)
  await assert.rejects(withTimeout(new Promise(() => {}), 10), /timed out/)
})
