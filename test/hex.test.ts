import { strict as assert } from "node:assert"
import { test } from "node:test"
import { captureState, createHexProbe } from "../src/hex.ts"

const status = (state: string) => JSON.stringify({ version: 6, capture: { state, recording: null } })

test("captureState reads capture.state", () => {
  assert.equal(captureState(status("idle")), "idle")
  assert.equal(captureState(status("recording")), "recording")
  assert.equal(captureState("not json"), undefined)
  assert.equal(captureState("{}"), undefined)
})

test("recording when capture.state is not idle; only `status --json` is run", async () => {
  const calls: (readonly string[])[] = []
  let state = "idle"
  const probe = createHexProbe({
    path: "hex.com",
    run: async (_file, args) => {
      calls.push(args)
      return status(state)
    },
  })
  assert.equal(await probe.isRecording(), false)
  state = "recording"
  assert.equal(await probe.isRecording(), true)
  assert.ok(calls.every((args) => args.join(" ") === "status --json"))
})

test("missing hex disables the probe and logs once", async () => {
  const logs: string[] = []
  let calls = 0
  const probe = createHexProbe({
    path: "missing.com",
    log: (m) => logs.push(m),
    run: async () => {
      calls++
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })
    },
  })
  assert.equal(await probe.isRecording(), false)
  assert.equal(await probe.isRecording(), false)
  assert.equal(calls, 1)
  assert.equal(logs.length, 1)
  assert.equal(logs[0], "Hex not found at missing.com; dictation interrupt is off (Hex is optional)")
})

test("other failures back off quietly and recover", async () => {
  const logs: string[] = []
  let now = 0
  let fail = true
  const probe = createHexProbe({
    path: "hex.com",
    now: () => now,
    backoffMs: 1_000,
    log: (m) => logs.push(m),
    run: async () => {
      if (fail) throw new Error("timeout")
      return status("recording")
    },
  })
  assert.equal(await probe.isRecording(), false)
  fail = false
  now = 500
  assert.equal(await probe.isRecording(), false)
  now = 1_500
  assert.equal(await probe.isRecording(), true)
  assert.equal(logs.length, 1)
})

test("an empty path disables the probe without running anything or logging", async () => {
  const logs: string[] = []
  let calls = 0
  const probe = createHexProbe({
    path: "",
    log: (m) => logs.push(m),
    run: async () => {
      calls++
      return status("recording")
    },
  })
  assert.equal(await probe.isRecording(), false)
  assert.equal(await probe.isRecording(), false)
  assert.equal(calls, 0)
  assert.deepEqual(logs, [])
})
