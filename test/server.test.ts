import { strict as assert } from "node:assert"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TurboVoice } from "../src/options.ts"
import {
  createServerManager,
  parseHealth,
  readToken,
  requestedVoiceOf,
  serverArgs,
  serverUrl,
  tokenPath,
  type FetchFn,
  type RequestInitLike,
  type ResponseLike,
  type StartRequest,
} from "../src/server.ts"

function jsonResponse(value: unknown, status = 200): ResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    arrayBuffer: async () => new ArrayBuffer(0),
    json: async () => value,
  }
}

const refused: FetchFn = async () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
}

function setup(fetch: FetchFn, claims: Set<string> = new Set()) {
  let clock = 1_000_000
  const starts: StartRequest[] = []
  const logs: string[] = []
  const manager = createServerManager({
    port: 47811,
    serverDir: "C:\\voice\\server",
    uvPath: "uv",
    idleMinutes: 30,
    fetch,
    start: (request) => {
      starts.push(request)
    },
    claim: async (key) => {
      if (claims.has(key)) return false
      claims.add(key)
      return true
    },
    now: () => clock,
    log: (m) => logs.push(m),
    healthTimeoutMs: 50,
  })
  return { manager, starts, logs, claims, advance: (ms: number) => (clock += ms) }
}

test("serverArgs runs voice_server.py under pythonw without touching the lock file or installing anything", () => {
  assert.deepEqual(serverArgs(47811, 30), [
    "run",
    "--frozen",
    "--no-sync",
    "pythonw",
    "voice_server.py",
    "--port",
    "47811",
    "--idle-minutes",
    "30",
  ])
  assert.equal(serverUrl(47811, "/health"), "http://127.0.0.1:47811/health")
  assert.deepEqual(serverArgs(47811, 30, { tokenFile: "C:\\t\\server-47811.token" }).slice(-2), [
    "--token-file",
    "C:\\t\\server-47811.token",
  ])
  assert.deepEqual(serverArgs(47811, 30, { voicePath: "C:\\s\\voices\\narrator.wav" }).slice(-2), ["--voice", "C:\\s\\voices\\narrator.wav"])
})

test("the token file is per port and read defensively", async () => {
  const dir = await mkdtemp(join(tmpdir(), "opencode-voice-token-"))
  try {
    const path = tokenPath(dir, 47811)
    assert.equal(path, join(dir, "server-47811.token"))
    assert.equal(await readToken(path), undefined)
    await writeFile(path, "AbC_-123456789012345678901234567890xyz\r\n")
    assert.equal(await readToken(path), "AbC_-123456789012345678901234567890xyz")
    for (const bad of ["", "short", "has spaces in it, which is not a token", "x".repeat(300)]) {
      await writeFile(path, bad)
      assert.equal(await readToken(path), undefined)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("a start passes the token file to the server", async () => {
  const starts: StartRequest[] = []
  const manager = createServerManager({
    port: 47811,
    serverDir: "x",
    uvPath: "uv",
    idleMinutes: 30,
    tokenFile: "C:\\t\\server-47811.token",
    fetch: refused,
    start: (request) => {
      starts.push(request)
    },
    claim: async () => true,
    healthTimeoutMs: 20,
  })
  assert.equal(await manager.ensureStarted(), "started")
  assert.deepEqual(starts[0]!.args, serverArgs(47811, 30, { tokenFile: "C:\\t\\server-47811.token" }))
})

test("parseHealth reads the voice fields; old servers count as built-in", () => {
  const health = parseHealth({ ready: true, voice: "built-in", requestedVoice: "Narrator" })!
  assert.equal(health.voice, "built-in")
  assert.equal(requestedVoiceOf(health), "narrator")
  assert.equal(requestedVoiceOf(parseHealth({ ready: true })!), "built-in")
})

/** A fake voice server: answers /health with `requestedVoice` until it is asked to exit. */
function voiceServer(requestedVoice: string | undefined, behaviour: { shutdownStatus?: number; exits?: boolean } = {}) {
  const calls: { url: string; init: RequestInitLike | undefined }[] = []
  let running = true
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith("/shutdown")) {
      const status = behaviour.shutdownStatus ?? 200
      if (status === 200 && behaviour.exits !== false) running = false
      return jsonResponse({ stopping: status === 200 }, status)
    }
    if (!running) return refused(url, init)
    return jsonResponse(requestedVoice === undefined ? { ready: true } : { ready: true, voice: requestedVoice, requestedVoice })
  }
  return { fetch, calls, isRunning: () => running }
}

function voiceManager(fetch: FetchFn, claims: Set<string> = new Set(), voice: TurboVoice = { name: "narrator", path: "C:\\s\\voices\\narrator.wav" }) {
  const starts: StartRequest[] = []
  const logs: string[] = []
  const manager = createServerManager({
    port: 47811,
    serverDir: "C:\\s",
    uvPath: "uv",
    idleMinutes: 30,
    tokenFile: "C:\\t\\server-47811.token",
    voice,
    token: async () => "tok-1234567890abcdef",
    sleep: async () => {},
    shutdownWaitMs: 1_000,
    fetch,
    start: (request) => {
      starts.push(request)
    },
    claim: async (key) => {
      if (claims.has(key)) return false
      claims.add(key)
      return true
    },
    log: (m) => logs.push(m),
    healthTimeoutMs: 50,
  })
  return { manager, starts, logs }
}

test("a server with the wanted voice is left alone", async () => {
  for (const name of ["narrator", "NARRATOR"]) {
    const server = voiceServer(name)
    const { manager, starts } = voiceManager(server.fetch)
    assert.equal(await manager.ensureStarted(), "running")
    assert.equal(starts.length, 0)
    assert.ok(server.calls.every((c) => !c.url.endsWith("/shutdown")))
  }
})

test("a server with another voice is asked to exit through /shutdown, then replaced", async () => {
  const server = voiceServer("built-in")
  const { manager, starts, logs } = voiceManager(server.fetch)
  assert.equal(await manager.ensureStarted(), "started")
  const shutdown = server.calls.find((c) => c.url.endsWith("/shutdown"))!
  assert.equal(shutdown.url, "http://127.0.0.1:47811/shutdown")
  assert.equal(shutdown.init?.method, "POST")
  assert.deepEqual(shutdown.init?.headers, { "content-type": "application/json", "x-opencode-voice-token": "tok-1234567890abcdef" })
  assert.equal(starts.length, 1)
  assert.deepEqual(starts[0]!.args, serverArgs(47811, 30, { tokenFile: "C:\\t\\server-47811.token", voicePath: "C:\\s\\voices\\narrator.wav" }))
  assert.match(logs.join("\n"), /built-in voice but narrator is set/)
})

test("switching to the built-in voice starts the server without --voice", async () => {
  const server = voiceServer("narrator")
  const { manager, starts } = voiceManager(server.fetch, new Set(), { name: "built-in" })
  assert.equal(await manager.ensureStarted(), "started")
  assert.ok(!starts[0]!.args.includes("--voice"))
})

test("an older server without /shutdown is never killed; it keeps running", async () => {
  const server = voiceServer(undefined, { shutdownStatus: 404 })
  const { manager, starts, logs } = voiceManager(server.fetch)
  assert.equal(await manager.ensureStarted(), "running")
  assert.equal(starts.length, 0)
  assert.ok(server.isRunning())
  assert.match(logs.join("\n"), /cannot be asked to exit/)
  // Not asked again on every check: once per cooldown.
  assert.equal(await manager.ensureStarted(), "starting")
  assert.equal(server.calls.filter((c) => c.url.endsWith("/shutdown")).length, 1)
})

test("a server that agrees but does not exit in time is not doubled", async () => {
  const server = voiceServer("built-in", { exits: false })
  const { manager, starts, logs } = voiceManager(server.fetch)
  assert.equal(await manager.ensureStarted(), "starting")
  assert.equal(starts.length, 0)
  assert.match(logs.join("\n"), /still running/)
})

test("only one instance replaces the server", async () => {
  const claims = new Set<string>()
  const server = voiceServer("built-in")
  const a = voiceManager(server.fetch, claims)
  const b = voiceManager(server.fetch, claims)
  const results = await Promise.all([a.manager.ensureStarted(), b.manager.ensureStarted()])
  assert.deepEqual(results.sort(), ["started", "starting"])
  assert.equal(a.starts.length + b.starts.length, 1)
  assert.equal(server.calls.filter((c) => c.url.endsWith("/shutdown")).length, 1)
})

test("a voice file that failed to load does not cause restarts", async () => {
  const fetch: FetchFn = async () => jsonResponse({ ready: true, voice: "built-in", requestedVoice: "narrator" })
  const { manager, starts } = voiceManager(fetch)
  assert.equal(await manager.ensureStarted(), "running")
  assert.equal(starts.length, 0)
})

test("parseHealth is defensive", () => {
  assert.deepEqual(parseHealth({ ready: true, model: "turbo", pid: 4, tags: ["[sigh]", 3] }), {
    ready: true,
    model: "turbo",
    pid: 4,
    tags: ["[sigh]"],
  })
  assert.equal(parseHealth({ ready: "yes" }), undefined)
  assert.equal(parseHealth(null), undefined)
})

test("a running server is left alone", async () => {
  const { manager, starts } = setup(async () => jsonResponse({ ready: false, model: "turbo", pid: 1 }))
  assert.equal(await manager.ensureStarted(), "running")
  assert.equal(await manager.isReady(), false)
  assert.equal(starts.length, 0)
})

test("nothing answering starts the server once, in the server folder", async () => {
  const { manager, starts, advance } = setup(refused)
  assert.equal(await manager.ensureStarted(), "started")
  assert.deepEqual(starts[0], { command: "uv", args: serverArgs(47811, 30), cwd: "C:\\voice\\server" })
  advance(60_000)
  assert.equal(await manager.ensureStarted(), "starting")
  assert.equal(starts.length, 1)
  advance(61_000)
  assert.equal(await manager.ensureStarted(), "started")
  assert.equal(starts.length, 2)
  assert.equal(await manager.isReady(), false)
})

test("concurrent calls share one check", async () => {
  const { manager, starts } = setup(refused)
  const results = await Promise.all([manager.ensureStarted(), manager.ensureStarted(), manager.ensureStarted()])
  assert.deepEqual(results, ["started", "started", "started"])
  assert.equal(starts.length, 1)
})

test("only the instance that wins the claim starts the server", async () => {
  const claims = new Set<string>()
  const a = setup(refused, claims)
  const b = setup(refused, claims)
  const results = await Promise.all([a.manager.ensureStarted(), b.manager.ensureStarted()])
  assert.deepEqual(results.sort(), ["started", "starting"])
  assert.equal(a.starts.length + b.starts.length, 1)
})

test("a start that throws is reported, never thrown", async () => {
  const manager = createServerManager({
    port: 1,
    serverDir: "x",
    uvPath: "uv",
    idleMinutes: 1,
    fetch: refused,
    start: () => {
      throw new Error("spawn uv ENOENT")
    },
    claim: async () => true,
    healthTimeoutMs: 20,
  })
  assert.equal(await manager.ensureStarted(), "failed")
})

test("a health check that hangs times out as not running", async () => {
  const hanging: FetchFn = (_url, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  const { manager } = setup(hanging)
  assert.equal(await manager.health(), undefined)
})

type ServerState = "down" | "loading" | "ready"

/**
 * A manager whose background watch can be followed: `sleep` moves the fake clock, and the
 * function given to `serve` decides what /health says on the n-th check (counted from 0)
 * since `serve` was called or the server was last started.
 */
function watched(extra: { installed?: () => boolean; maxStartFailures?: number; claim?: (key: string) => Promise<boolean> } = {}) {
  let clock = 1_000_000
  let checks = 0
  let respond = (_n: number): ServerState => "down"
  const t = {
    starts: [] as StartRequest[],
    logs: [] as string[],
    healthCalls: 0,
    serve: (fn: (n: number) => ServerState) => {
      respond = fn
      checks = 0
    },
    advance: (ms: number) => (clock += ms),
    manager: undefined as unknown as ReturnType<typeof createServerManager>,
  }
  const fetch: FetchFn = async (url, init) => {
    t.healthCalls++
    const state = respond(checks++)
    if (state === "down") return refused(url, init)
    return jsonResponse({ ready: state === "ready" })
  }
  t.manager = createServerManager({
    port: 47811,
    serverDir: "C:\\voice\\server",
    uvPath: "uv",
    idleMinutes: 30,
    fetch,
    start: (request) => {
      t.starts.push(request)
      checks = 0
    },
    claim: async () => true,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    log: (m) => t.logs.push(m),
    healthTimeoutMs: 50,
    ...extra,
  })
  return t
}

/** Let the background watch run to its end (it only waits on promises, never on timers). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

const COOLDOWN = 120_000

test("a server that is not installed is never started, and is started once it is", async () => {
  let installed = false
  const t = watched({ installed: () => installed })
  assert.equal(await t.manager.ensureStarted(), "failed")
  assert.equal(await t.manager.ensureStarted(), "failed")
  assert.equal(t.starts.length, 0)
  assert.equal(t.healthCalls, 0)
  assert.equal(t.logs.length, 1)
  assert.match(t.logs[0]!, /run `uv sync` in C:\\voice\\server/)
  installed = true
  assert.equal(await t.manager.ensureStarted(), "started")
  assert.equal(t.starts.length, 1)
})

test("two failed starts, then no more starts or health checks", async () => {
  const t = watched()
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  assert.equal(t.starts.length, 2)
  const giveUp = t.logs.filter((m) => /did not start after 2 attempts/.test(m))
  assert.equal(giveUp.length, 1)
  assert.match(giveUp[0]!, /Windows voice is used instead/)
  assert.match(giveUp[0]!, /server\.log in %TEMP%\\opencode-voice/)
  const checks = t.healthCalls
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "failed")
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "failed")
  assert.equal(t.starts.length, 2)
  assert.equal(t.healthCalls, checks)
  assert.equal(t.logs.filter((m) => /did not start after/.test(m)).length, 1)
})

test("a server that answers and then dies before it is ready is a failed start", async () => {
  const t = watched({ maxStartFailures: 1 })
  // Not answering at first, then loading for two polls, then gone.
  t.serve((n) => (n >= 1 && n <= 2 ? "loading" : "down"))
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  assert.match(t.logs.join("\n"), /stopped answering before it was ready/)
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "failed")
})

test("a start that reaches ready resets the failure count", async () => {
  const t = watched()
  // First start: never answers.
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  // Second start: ready on the fourth poll.
  t.serve((n) => (n >= 3 ? "ready" : "down"))
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  // It later idles out; the next start fails, which is only the first failure in a row.
  t.serve(() => "down")
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "started")
  assert.equal(t.starts.length, 4)
  assert.doesNotMatch(t.logs.join("\n"), /did not start after/)
})

for (const seenBy of ["ensureStarted", "isReady"] as const) {
  test(`a server that came up after its start was counted as failed clears the count (seen by ${seenBy})`, async () => {
    const t = watched()
    // The start is given up on by the watch: one failure.
    assert.equal(await t.manager.ensureStarted(), "started")
    await settle()
    assert.match(t.logs.join("\n"), /failed start 1 of 2/)
    // The server turns out to be up and ready after all.
    t.serve(() => "ready")
    t.advance(COOLDOWN)
    if (seenBy === "ensureStarted") assert.equal(await t.manager.ensureStarted(), "running")
    else assert.equal(await t.manager.isReady(), true)
    // It idles out and the next start fails: the first failure in a row again, not the second.
    t.serve(() => "down")
    t.advance(COOLDOWN)
    assert.equal(await t.manager.ensureStarted(), "started")
    await settle()
    t.advance(COOLDOWN)
    assert.equal(await t.manager.ensureStarted(), "started")
    assert.doesNotMatch(t.logs.join("\n"), /did not start after/)
  })
}

test("a server that answers but is still loading is not a failed start", async () => {
  const t = watched({ maxStartFailures: 1 })
  t.serve((n) => (n === 0 ? "down" : "loading"))
  assert.equal(await t.manager.ensureStarted(), "started")
  await settle()
  assert.doesNotMatch(t.logs.join("\n"), /failed start|did not start after/)
  // The watch gave up waiting without counting a failure, so a later start still goes ahead.
  t.serve(() => "down")
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "started")
  assert.equal(t.starts.length, 2)
})

test("an instance that loses the start claim also follows the start", async () => {
  const t = watched({ maxStartFailures: 1, claim: async () => false })
  // The other instance's server answers, then disappears before it is ready.
  t.serve((n) => (n >= 1 && n <= 2 ? "loading" : "down"))
  assert.equal(await t.manager.ensureStarted(), "starting")
  await settle()
  assert.equal(t.starts.length, 0)
  assert.match(t.logs.join("\n"), /failed start 1 of 1/)
  t.advance(COOLDOWN)
  assert.equal(await t.manager.ensureStarted(), "failed")
})
