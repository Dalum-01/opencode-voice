import { strict as assert } from "node:assert"
import { test } from "node:test"
import { finalAssistantText } from "../src/extract.ts"

const user = (text: string) => ({ id: `u-${text}`, type: "user", text })
const assistant = (id: string, content: unknown[]) => ({ id, type: "assistant", content })

test("returns the newest assistant text after the last user message", () => {
  const messages = [
    user("one"),
    assistant("a1", [{ type: "text", text: "old reply" }]),
    user("two"),
    assistant("a2", [{ type: "text", text: "Looking." }, { type: "tool", id: "t1" }]),
    assistant("a3", [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Final answer." }]),
    { id: "i1", type: "idle", outcome: "succeeded" },
  ]
  assert.deepEqual(finalAssistantText(messages), { messageID: "a3", text: "Final answer." })
})

test("skips a trailing assistant message with only tool calls", () => {
  const messages = [
    user("go"),
    assistant("a1", [{ type: "text", text: "Here it is." }]),
    assistant("a2", [{ type: "tool", id: "t" }]),
  ]
  assert.deepEqual(finalAssistantText(messages), { messageID: "a1", text: "Here it is." })
})

test("joins multiple text parts of the same message", () => {
  const messages = [user("go"), assistant("a1", [{ type: "text", text: "A." }, { type: "text", text: "B." }])]
  assert.equal(finalAssistantText(messages)?.text, "A.\n\nB.")
})

test("returns undefined when the turn has no assistant text", () => {
  assert.equal(finalAssistantText([assistant("a0", [{ type: "text", text: "earlier" }]), user("hi")]), undefined)
  assert.equal(finalAssistantText([]), undefined)
  assert.equal(finalAssistantText([user("x"), assistant("a", [{ type: "text", text: "   " }])]), undefined)
})
