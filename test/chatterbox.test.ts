import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import {
  cleanupWavs,
  createChatterboxSpeaker,
  createEngineSpeaker,
  PLAY_SCRIPT,
  PLAYER_REFUSED,
  PLAYING_MARKER,
  playArgs,
  type ChatterboxOptions,
} from "../src/chatterbox.ts"
import type { SpeechHandle } from "../src/narrator.ts"
import type { FetchFn, RequestInitLike, ResponseLike } from "../src/server.ts"
import type { ChildLike, SpawnOptions } from "../src/speaker.ts"

const dirs: string[] = []
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-voice-test-"))
  dirs.push(dir)
  return dir
}

class FakeChild extends EventEmitter {
  killed = false
  wavSeen: Buffer | undefined
  readonly stdin = { end: () => {}, on: () => this.stdin }
  readonly stdout = new EventEmitter()
  /** Like a real child: exit, then close once stdout is drained. */
  finish(code: number | null): void {
    this.emit("exit", code)
    this.emit("close", code)
  }
  playing(): void {
    this.stdout.emit("data", Buffer.from(`${PLAYING_MARKER}\r\n`))
  }
  kill(): boolean {
    this.killed = true
    queueMicrotask(() => this.finish(null))
    return true
  }
}

const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(60, 1)])

function wavResponse(body: Buffer = WAV, status = 200): ResponseLike {
  return {
    ok: status === 200,
    status,
    headers: { get: () => "audio/wav" },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    json: async () => ({}),
  }
}

interface Harness {
  speak: (text: string) => SpeechHandle
  requests: { url: string; init: RequestInitLike | undefined }[]
  children: { args: readonly string[]; options: SpawnOptions; child: FakeChild }[]
  fallbacks: string[]
  fallbackStops: number
  unavailable: number
  logs: string[]
}

async function harness(
  fetch: FetchFn,
  overrides: Partial<ChatterboxOptions> & { autoExit?: boolean; player?: (child: FakeChild) => void } = {},
): Promise<Harness & { dir: string }> {
  const dir = await tempDir()
  const h: Harness = { speak: () => undefined as never, requests: [], children: [], fallbacks: [], fallbackStops: 0, unavailable: 0, logs: [] }
  h.speak = createChatterboxSpeaker({
    port: 47811,
    dir,
    isReady: async () => true,
    fetch: (url, init) => {
      h.requests.push({ url, init })
      return fetch(url, init)
    },
    spawn: (_command, args, options) => {
      const child = new FakeChild()
      const path = options.env.OPENCODE_VOICE_WAV
      // A synchronous read keeps the fake spawn synchronous, like the real one.
      child.wavSeen = path && existsSync(path) ? readFileSync(path) : undefined
      h.children.push({ args, options, child })
      const player =
        overrides.player ??
        ((c: FakeChild) => {
          c.playing()
          c.finish(0)
        })
      if (overrides.autoExit !== false) queueMicrotask(() => player(child))
      return child as unknown as ChildLike
    },
    fallback: (text) => {
      h.fallbacks.push(text)
      return {
        done: Promise.resolve(),
        stop: () => {
          h.fallbackStops++
        },
      }
    },
    onUnavailable: () => {
      h.unavailable++
    },
    log: (m) => h.logs.push(m),
    ...overrides,
  })
  // Counters are read after speaking, so return the live object, not a copy.
  return Object.assign(h, { dir })
}

test("posts the text to 127.0.0.1, plays the WAV through a hidden player, then deletes it", async () => {
  const h = await harness(async () => wavResponse())
  await h.speak("All green [chuckle].").done
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]!.url, "http://127.0.0.1:47811/speak")
  assert.equal(h.requests[0]!.init?.method, "POST")
  assert.deepEqual(JSON.parse(h.requests[0]!.init?.body ?? ""), { text: "All green [chuckle]." })
  assert.ok(h.requests[0]!.init?.signal)
  assert.deepEqual(h.requests[0]!.init?.headers, { "content-type": "application/json" })
  const play = h.children[0]!
  assert.deepEqual(play.args, playArgs())
  assert.equal(play.options.windowsHide, true)
  assert.deepEqual(play.options.stdio, ["pipe", "pipe", "ignore"])
  assert.ok(!play.args.join(" ").includes("green"))
  assert.deepEqual(play.child.wavSeen, WAV)
  assert.match(play.options.env.OPENCODE_VOICE_WAV ?? "", /speech-[0-9a-f-]+\.wav$/)
  assert.deepEqual(await readdir(h.dir), [])
  assert.equal(h.fallbacks.length, 0)
})

test("stop during generation aborts the request and never plays", async () => {
  let signal: AbortSignal | undefined
  const h = await harness(
    (_url, init) =>
      new Promise((_, reject) => {
        signal = init?.signal
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      }),
  )
  const handle = h.speak("A long line.")
  await new Promise((r) => setTimeout(r, 5))
  handle.stop()
  await handle.done
  assert.equal(signal?.aborted, true)
  assert.equal(h.children.length, 0)
  assert.equal(h.fallbacks.length, 0)
  handle.stop()
})

test("stop during playback kills the player and removes the file", async () => {
  const h = await harness(async () => wavResponse(), { autoExit: false })
  const handle = h.speak("Playing.")
  while (h.children.length === 0) await new Promise((r) => setTimeout(r, 1))
  handle.stop()
  await handle.done
  assert.equal(h.children[0]!.child.killed, true)
  assert.deepEqual(await readdir(h.dir), [])
})

test("server not ready: Windows fallback right away and a start is requested", async () => {
  const h = await harness(async () => wavResponse(), { isReady: async () => false })
  await h.speak("Hello [sigh].").done
  assert.equal(h.requests.length, 0)
  assert.deepEqual(h.fallbacks, ["Hello [sigh]."])
  assert.equal(h.unavailable, 1)
})

test("errors and bad statuses fall back to Windows without logging the text", async () => {
  const secret = "the secret reply text"
  for (const fetch of [
    async () => wavResponse(WAV, 503),
    async () => wavResponse(WAV, 500),
    async () => wavResponse(Buffer.alloc(0)),
    async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    },
  ] as FetchFn[]) {
    const h = await harness(fetch)
    await h.speak(secret).done
    assert.deepEqual(h.fallbacks, [secret])
    assert.equal(h.unavailable, 1)
    assert.equal(h.children.length, 0)
    assert.ok(h.logs.length > 0)
    assert.ok(h.logs.every((m) => !m.includes("secret")))
  }
})

test("a request that takes too long falls back", async () => {
  const h = await harness(
    (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    { timeoutMs: 20 },
  )
  await h.speak("Slow.").done
  assert.deepEqual(h.fallbacks, ["Slow."])
  assert.match(h.logs.join("\n"), /no audio after 20 ms/)
})

test("the server token goes in its header; no token, or a failing read, sends none", async () => {
  const withToken = await harness(async () => wavResponse(), { token: async () => "tok-123" })
  await withToken.speak("Hi.").done
  assert.deepEqual(withToken.requests[0]!.init?.headers, {
    "content-type": "application/json",
    "x-opencode-voice-token": "tok-123",
  })
  for (const token of [async () => undefined, async () => Promise.reject(new Error("EACCES"))]) {
    const h = await harness(async () => wavResponse(), { token })
    await h.speak("Hi.").done
    assert.deepEqual(h.requests[0]!.init?.headers, { "content-type": "application/json" })
    assert.equal(h.children.length, 1)
    assert.equal(h.fallbacks.length, 0)
  }
})

test("a WAV that cannot be written falls back to Windows, without asking for a server start", async () => {
  const blocker = join(await tempDir(), "a-file")
  await writeFile(blocker, "x")
  const h = await harness(async () => wavResponse(), { dir: join(blocker, "sub") })
  await h.speak("the secret line").done
  assert.deepEqual(h.fallbacks, ["the secret line"])
  assert.equal(h.children.length, 0)
  assert.equal(h.unavailable, 0)
  assert.match(h.logs.join("\n"), /could not write the audio file/)
  assert.ok(h.logs.every((m) => !m.includes("secret")))
})

test("a player that cannot start, errors or fails before playing falls back once", async () => {
  const cases: { name: string; overrides: Parameters<typeof harness>[1] }[] = [
    {
      name: "spawn throws",
      overrides: {
        spawn: () => {
          throw new Error("spawn powershell.exe ENOENT")
        },
      },
    },
    { name: "error event", overrides: { player: (c) => c.emit("error", new Error("spawn EPERM")) } },
    { name: "non-zero exit", overrides: { player: (c) => c.finish(1) } },
    { name: "missing file", overrides: { player: (c) => c.finish(2) } },
    {
      name: "PlaySync refused the audio",
      overrides: {
        player: (c) => {
          c.playing()
          c.finish(PLAYER_REFUSED)
        },
      },
    },
  ]
  for (const { name, overrides } of cases) {
    const h = await harness(async () => wavResponse(), overrides)
    await h.speak("Line.").done
    assert.deepEqual(h.fallbacks, ["Line."], name)
    assert.equal(h.unavailable, 0, name)
    assert.deepEqual(await readdir(h.dir), [], name)
  }
})

test("a player that started playing never falls back, even when it exits badly", async () => {
  for (const player of [
    (c: FakeChild) => {
      c.playing()
      c.finish(1)
    },
    (c: FakeChild) => {
      c.playing()
      c.emit("error", new Error("pipe broke"))
    },
    (c: FakeChild) => {
      // The marker may arrive split across reads.
      c.stdout.emit("data", "opencode-voice:pla")
      c.stdout.emit("data", "ying\r\n")
      c.finish(1)
    },
    (c: FakeChild) => c.finish(0),
  ]) {
    const h = await harness(async () => wavResponse(), { player })
    await h.speak("Once.").done
    assert.equal(h.children.length, 1)
    assert.deepEqual(h.fallbacks, [])
  }
})

test("stopping before the player plays never falls back", async () => {
  const h = await harness(async () => wavResponse(), { autoExit: false })
  const handle = h.speak("Stopped.")
  while (h.children.length === 0) await new Promise((r) => setTimeout(r, 1))
  handle.stop()
  await handle.done
  assert.equal(h.children[0]!.child.killed, true)
  assert.deepEqual(h.fallbacks, [])
  assert.deepEqual(await readdir(h.dir), [])
})

test("stop also stops the fallback voice", async () => {
  let release: () => void = () => {}
  const dir = await tempDir()
  let stopped = 0
  const speak = createChatterboxSpeaker({
    port: 1,
    dir,
    isReady: async () => false,
    fetch: async () => wavResponse(),
    spawn: () => new FakeChild() as unknown as ChildLike,
    fallback: () => ({
      done: new Promise<void>((r) => (release = r)),
      stop: () => {
        stopped++
        release()
      },
    }),
  })
  const handle = speak("x")
  await new Promise((r) => setTimeout(r, 5))
  handle.stop()
  await handle.done
  assert.equal(stopped, 1)
})

test("the player script reads the path from the environment and plays synchronously", () => {
  assert.match(PLAY_SCRIPT, /\$env:OPENCODE_VOICE_WAV/)
  assert.match(PLAY_SCRIPT, /System\.Media\.SoundPlayer/)
  assert.match(PLAY_SCRIPT, /PlaySync\(\)/)
  // The marker is printed after Load() succeeds and before PlaySync() starts.
  const marker = PLAY_SCRIPT.indexOf(PLAYING_MARKER)
  assert.ok(PLAY_SCRIPT.indexOf("Load()") < marker && marker < PLAY_SCRIPT.indexOf("PlaySync()"))
  assert.ok(playArgs().includes("-NoProfile"))
})

test("engine speaker: Windows gets tag-free text; chatterbox gets the Windows voice as fallback", async () => {
  const windowsTexts: string[] = []
  const windows = (text: string): SpeechHandle => {
    windowsTexts.push(text)
    return { done: Promise.resolve(), stop: () => {} }
  }
  await createEngineSpeaker({ engine: "windows", windows })("Done [chuckle], finally.").done
  assert.deepEqual(windowsTexts, ["Done, finally."])

  let chatterboxText = ""
  const speak = createEngineSpeaker({
    engine: "chatterbox",
    windows,
    chatterbox: (fallback) => (text) => {
      chatterboxText = text
      return fallback(text)
    },
  })
  await speak("Tests pass [laugh].").done
  assert.equal(chatterboxText, "Tests pass [laugh].")
  assert.equal(windowsTexts[1], "Tests pass.")
})

test("cleanupWavs deletes only old speech files", async () => {
  const dir = await tempDir()
  await writeFile(join(dir, "speech-old.wav"), "x")
  await writeFile(join(dir, "speech-new.wav"), "x")
  await writeFile(join(dir, "control.json"), "{}")
  const old = new Date(Date.now() - 60 * 60 * 1000)
  await utimes(join(dir, "speech-old.wav"), old, old)
  await cleanupWavs(dir, 10 * 60 * 1000)
  assert.deepEqual((await readdir(dir)).sort(), ["control.json", "speech-new.wav"])
  assert.equal(await readFile(join(dir, "control.json"), "utf8"), "{}")
  await cleanupWavs(join(dir, "missing"), 1)
})
