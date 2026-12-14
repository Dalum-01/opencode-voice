import { strict as assert } from "node:assert"
import { test } from "node:test"
import { UtteranceQueue } from "../src/queue.ts"

test("plays in order and replaces a pending utterance for the same key in place", () => {
  const q = new UtteranceQueue()
  q.push({ key: "s1", text: "one", since: 1 })
  q.push({ key: "s2", text: "two", since: 2 })
  q.push({ key: "s1", text: "one-new", since: 3 })
  assert.equal(q.size, 2)
  assert.deepEqual(
    q.peekAll().map((u) => u.text),
    ["one-new", "two"],
  )
  assert.equal(q.shift()?.text, "one-new")
  assert.equal(q.shift()?.text, "two")
  assert.equal(q.shift(), undefined)
})

test("dropUpTo removes items whose event happened at or before the epoch", () => {
  const q = new UtteranceQueue()
  q.push({ key: "a", text: "a", since: 10 })
  q.push({ key: "b", text: "b", since: 20 })
  q.dropUpTo(10)
  assert.deepEqual(
    q.peekAll().map((u) => u.key),
    ["b"],
  )
  q.clear()
  assert.equal(q.size, 0)
})
