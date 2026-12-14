import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { clampRate, createSpeaker, SPEAK_SCRIPT, speechArgs, type ChildLike, type SpawnOptions } from "../src/speaker.ts"

class FakeChild extends EventEmitter {
  written: string | undefined
  killed = false
  readonly stdin = {
    end: (chunk: string) => {
      this.written = chunk
    },
    on: () => this.stdin,
  }
  kill(): boolean {
    this.killed = true
    this.emit("exit", null)
    return true
  }
}

function fakeSpawn() {
  const calls: { command: string; args: readonly string[]; options: SpawnOptions; child: FakeChild }[] = []
  const spawn = (command: string, args: readonly string[], options: SpawnOptions): ChildLike => {
    const child = new FakeChild()
    calls.push({ command, args, options, child })
    return child as unknown as ChildLike
  }
  return { spawn, calls }
}

test("text goes over stdin as base64, never on the command line", async () => {
  const { spawn, calls } = fakeSpawn()
  const speak = createSpeaker(spawn, { voice: "Microsoft Hazel Desktop", rate: 1 })
  const tricky = `Hi "there"; $(rm -rf) 'quote' – café`
  const handle = speak(tricky)
  const call = calls[0]!
  assert.equal(call.command, "powershell.exe")
  assert.deepEqual(call.args, speechArgs())
  assert.ok(call.args.includes("-NoProfile"))
  assert.ok(call.args.includes("-NonInteractive"))
  assert.ok(!call.args.join(" ").includes("there"))
  assert.equal(call.options.windowsHide, true)
  assert.equal(Buffer.from(call.child.written ?? "", "base64").toString("utf8"), tricky)
  assert.equal(call.options.env.OPENCODE_VOICE_NAME, "Microsoft Hazel Desktop")
  assert.equal(call.options.env.OPENCODE_VOICE_RATE, "1")
  call.child.emit("exit", 0)
  await handle.done
})

test("stop kills the process and resolves done", async () => {
  const { spawn, calls } = fakeSpawn()
  const handle = createSpeaker(spawn, { voice: "x", rate: 0 })("hello")
  handle.stop()
  await handle.done
  assert.equal(calls[0]!.child.killed, true)
  handle.stop()
})

test("spawn failures and process errors resolve done instead of throwing", async () => {
  const logs: string[] = []
  const throwing = createSpeaker(
    () => {
      throw new Error("no powershell")
    },
    { voice: "x", rate: 0, log: (m) => logs.push(m) },
  )
  await throwing("hi").done
  const { spawn, calls } = fakeSpawn()
  const handle = createSpeaker(spawn, { voice: "x", rate: 0, log: (m) => logs.push(m) })("hi")
  calls[0]!.child.emit("error", new Error("ENOENT"))
  await handle.done
  assert.equal(logs.length, 2)
})

test("rate is clamped to the SAPI range", () => {
  assert.equal(clampRate(42), 10)
  assert.equal(clampRate(-42), -10)
  assert.equal(clampRate(1.4), 1)
  assert.equal(clampRate(Number.NaN), 0)
})

test("the script reads stdin and only selects an installed voice", () => {
  assert.match(SPEAK_SCRIPT, /\[Console\]::In\.ReadToEnd\(\)/)
  assert.match(SPEAK_SCRIPT, /GetInstalledVoices\(\)/)
  assert.match(SPEAK_SCRIPT, /FromBase64String/)
})
