// Lifecycle of the local Chatterbox voice server (server/voice_server.py).
// The server is a separate, detached process: it outlives plugin reloads and exits on
// its own after `idleMinutes` without speaking. Every plugin instance may ask for it to
// be started; a short-lived claim lets one of them do so, and the server's exclusive
// port bind is the final guard against two servers. HTTP and process start are injected.

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { BUILT_IN_VOICE, type TurboVoice } from "./options.ts"

export interface ResponseLike {
  readonly ok: boolean
  readonly status: number
  readonly headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  json(): Promise<unknown>
}

export interface RequestInitLike {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly signal?: AbortSignal
}

export type FetchFn = (url: string, init?: RequestInitLike) => Promise<ResponseLike>

export interface StartRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
}

/** Starts a detached, hidden process. May throw; must not wait for it. */
export type StartFn = (request: StartRequest) => void

export interface Health {
  readonly ready: boolean
  readonly model?: string
  readonly pid?: number
  readonly tags?: readonly string[]
  /** The voice in use: a voice file's name, or "built-in". */
  readonly voice?: string
  /** The voice the server was started with (--voice), even when that file could not be used. */
  readonly requestedVoice?: string
  /** GPU memory torch has allocated in the server, in MiB (absent before the model loads). */
  readonly gpuMemoryMB?: number
}

export function parseHealth(value: unknown): Health | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as {
    ready?: unknown
    model?: unknown
    pid?: unknown
    tags?: unknown
    voice?: unknown
    requestedVoice?: unknown
    gpuMemoryMB?: unknown
  }
  if (typeof v.ready !== "boolean") return undefined
  const health: { -readonly [K in keyof Health]: Health[K] } = { ready: v.ready }
  if (typeof v.model === "string") health.model = v.model
  if (typeof v.pid === "number") health.pid = v.pid
  if (Array.isArray(v.tags)) health.tags = v.tags.filter((t): t is string => typeof t === "string")
  if (typeof v.voice === "string") health.voice = v.voice
  if (typeof v.requestedVoice === "string") health.requestedVoice = v.requestedVoice
  if (typeof v.gpuMemoryMB === "number" && Number.isFinite(v.gpuMemoryMB)) health.gpuMemoryMB = v.gpuMemoryMB
  return health
}

/**
 * The voice a running server was started with. Servers from before voices existed report
 * none and always speak with the built-in voice.
 */
export function requestedVoiceOf(health: Health): string {
  return (health.requestedVoice ?? BUILT_IN_VOICE).toLowerCase()
}

/** What the settings page shows for a /health answer (undefined: nothing answered). */
export function serverStatus(health: Health | undefined): {
  server: "stopped" | "starting" | "ready"
  voice?: string
  requestedVoice?: string
  gpuMemoryMB?: number
} {
  if (!health) return { server: "stopped" }
  const out: { server: "starting" | "ready"; voice?: string; requestedVoice?: string; gpuMemoryMB?: number } = {
    server: health.ready ? "ready" : "starting",
  }
  if (health.voice) out.voice = health.voice
  if (health.requestedVoice && health.requestedVoice.toLowerCase() !== health.voice?.toLowerCase()) out.requestedVoice = health.requestedVoice
  if (health.gpuMemoryMB !== undefined) out.gpuMemoryMB = health.gpuMemoryMB
  return out
}

export function serverUrl(port: number, path: string): string {
  return `http://127.0.0.1:${port}${path}`
}

/** Header that carries the server's token on POST /speak. */
export const TOKEN_HEADER = "x-opencode-voice-token"

/**
 * The server that wins the port writes a fresh random token here at start, so every plugin
 * instance can read it and no instance has to agree on one before the start.
 */
export function tokenPath(dir: string, port: number): string {
  return join(dir, `server-${port}.token`)
}

/** The token in `path`, or undefined when there is none (no server yet, or an older one). Never throws. */
export async function readToken(path: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path, "utf8")).trim()
    return /^[A-Za-z0-9_-]{16,256}$/.test(token) ? token : undefined
  } catch {
    return undefined
  }
}

/**
 * `uv run --frozen --no-sync pythonw voice_server.py ...`. pythonw has no console, so no window
 * can appear even though the process is detached. --frozen never rewrites uv.lock and --no-sync
 * never creates or updates the environment: the multi-gigabyte install only happens when the
 * user runs `uv sync` in the server folder.
 */
export function serverArgs(
  port: number,
  idleMinutes: number,
  extra: { readonly tokenFile?: string; readonly voicePath?: string } = {},
): string[] {
  const args = ["run", "--frozen", "--no-sync", "pythonw", "voice_server.py", "--port", String(port), "--idle-minutes", String(idleMinutes)]
  if (extra.voicePath) args.push("--voice", extra.voicePath)
  if (extra.tokenFile) args.push("--token-file", extra.tokenFile)
  return args
}

export interface ServerManagerOptions {
  readonly port: number
  readonly serverDir: string
  readonly uvPath: string
  readonly idleMinutes: number
  /** Passed to the server as --token-file. */
  readonly tokenFile?: string
  /**
   * The Turbo voice wanted. A running server started with a different one is asked to
   * exit (POST /shutdown) and replaced. Undefined leaves any running server alone.
   */
  readonly voice?: TurboVoice
  /** The server's token, sent with POST /shutdown. */
  readonly token?: () => Promise<string | undefined>
  readonly sleep?: (ms: number) => Promise<void>
  /** How long to wait for a server that was asked to exit to stop answering. */
  readonly shutdownWaitMs?: number
  readonly fetch: FetchFn
  readonly start: StartFn
  /** True for exactly one caller per key across all plugin instances (coord.claim). */
  readonly claim: (key: string) => Promise<boolean>
  readonly now?: () => number
  readonly log?: (message: string) => void
  /** After a start (by anyone), wait this long before trying again. Covers model load and warm-up. */
  readonly startCooldownMs?: number
  readonly healthTimeoutMs?: number
  /**
   * Whether the server's environment exists. When this returns false nothing is started and
   * ensureStarted reports "failed"; it is asked again on every call.
   */
  readonly installed?: () => boolean
  /** A started server that has not answered /health by then counts as a failed start. */
  readonly startWaitMs?: number
  /** How long to keep watching a server that answers but is still loading its model. */
  readonly loadWaitMs?: number
  /** After this many failed starts in a row, stop trying (until a new manager is made). */
  readonly maxStartFailures?: number
}

/** How often a start is checked on while it comes up. */
const WATCH_INTERVAL_MS = 2_000

/** A sleep whose timer never keeps the process alive. */
const unrefSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

export type EnsureResult = "running" | "starting" | "started" | "failed"

export interface ServerManager {
  /** The server's /health, or undefined when nothing answers in time. Never throws. */
  health(timeoutMs?: number): Promise<Health | undefined>
  /** True only when the server answers and has finished warming up. Never throws. */
  isReady(timeoutMs?: number): Promise<boolean>
  /**
   * Start the server unless it is running or a start is already under way. "failed" when it is
   * not installed, could not be launched, or has failed to start too often. Never throws.
   */
  ensureStarted(): Promise<EnsureResult>
}

export function createServerManager(options: ServerManagerOptions): ServerManager {
  const now = options.now ?? Date.now
  const cooldown = options.startCooldownMs ?? 120_000
  const healthTimeout = options.healthTimeoutMs ?? 1_000
  let lastStartAt = Number.NEGATIVE_INFINITY
  let inflight: Promise<EnsureResult> | undefined

  const health = async (timeoutMs: number = healthTimeout): Promise<Health | undefined> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await options.fetch(serverUrl(options.port, "/health"), { signal: controller.signal })
      if (!response.ok) return undefined
      return parseHealth(await response.json())
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  const sleep = options.sleep ?? unrefSleep
  const shutdownWait = options.shutdownWaitMs ?? 15_000
  const startWait = options.startWaitMs ?? 60_000
  const loadWait = options.loadWaitMs ?? 10 * 60_000
  const maxFailures = options.maxStartFailures ?? 2
  const wanted = options.voice?.name.toLowerCase()
  // Claims name the voice, so a voice chosen in settings shortly after another start still gets its own server.
  const claimVoice = (wanted ?? BUILT_IN_VOICE).replace(/[^a-z0-9_-]/g, "_")
  // Failed starts in a row. A server that reached ready resets it, so one that ran and later idled out is not a failure.
  let failures = 0
  let watching = false
  let warnedNotInstalled = false

  const gaveUp = () => failures >= maxFailures

  const recordFailure = (why: string) => {
    failures++
    options.log?.(`the voice server ${why} (failed start ${failures} of ${maxFailures})`)
    if (gaveUp()) {
      options.log?.(
        `the voice server did not start after ${failures} attempts; the Windows voice is used instead. ` +
          "See server.log in %TEMP%\\opencode-voice for the reason. Changing a voice setting or restarting OpenCode tries again.",
      )
    }
  }

  /**
   * Follow a start until the server is ready, has clearly failed, or is still loading after
   * `loadWait`. Runs in the background, one at a time; never throws.
   */
  const watch = async (): Promise<void> => {
    const startedAt = now()
    let polls = 0
    let answered = false
    // Counted polls as well as the clock, so the limits hold even if either one stalls.
    const elapsed = () => Math.max(polls * WATCH_INTERVAL_MS, now() - startedAt)
    for (;;) {
      await sleep(WATCH_INTERVAL_MS)
      polls++
      const status = await health()
      if (status?.ready) {
        failures = 0
        return
      }
      if (status) {
        answered = true
        if (elapsed() >= loadWait) return
        continue
      }
      if (answered) return recordFailure("stopped answering before it was ready")
      if (elapsed() >= startWait) return recordFailure(`did not answer within ${Math.round(startWait / 1000)} s of starting`)
    }
  }

  const startWatch = () => {
    if (watching) return
    watching = true
    void watch()
      .catch(() => {})
      .finally(() => {
        watching = false
      })
  }

  const start = async (): Promise<EnsureResult> => {
    // One start per voice and cooldown window across every instance on this machine.
    const window = Math.floor(now() / cooldown)
    lastStartAt = now()
    if (!(await options.claim(`voice-server-start-${options.port}-${claimVoice}-${window}`))) {
      // Another instance is starting it; follow that start too.
      startWatch()
      return "starting"
    }
    try {
      options.start({
        command: options.uvPath,
        args: serverArgs(options.port, options.idleMinutes, { tokenFile: options.tokenFile, voicePath: options.voice?.path }),
        cwd: options.serverDir,
      })
      options.log?.(`starting the voice server on port ${options.port} with the ${wanted ?? BUILT_IN_VOICE} voice`)
    } catch (error) {
      options.log?.(`could not start the voice server: ${error instanceof Error ? error.message : String(error)}`)
      recordFailure("could not be launched")
      return "failed"
    }
    startWatch()
    return "started"
  }

  /** POST /shutdown; true when the server agreed to exit. Only ever reaches our own server's endpoint. */
  const askToExit = async (): Promise<boolean> => {
    const token = options.token ? await options.token().catch(() => undefined) : undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_000)
    try {
      const response = await options.fetch(serverUrl(options.port, "/shutdown"), {
        method: "POST",
        headers: token ? { "content-type": "application/json", [TOKEN_HEADER]: token } : { "content-type": "application/json" },
        body: "{}",
        signal: controller.signal,
      })
      return response.ok
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /** The running server was started with another voice: ask it to exit, wait until it has, then start ours. */
  const replace = async (running: Health): Promise<EnsureResult> => {
    const window = Math.floor(now() / cooldown)
    lastStartAt = now()
    if (!(await options.claim(`voice-server-replace-${options.port}-${claimVoice}-${window}`))) return "starting"
    options.log?.(`the voice server speaks with the ${requestedVoiceOf(running)} voice but ${wanted} is set; asking it to exit`)
    if (!(await askToExit())) {
      options.log?.("the voice server cannot be asked to exit; it keeps its voice until it idles out")
      return "running"
    }
    for (let waited = 0; waited < shutdownWait; waited += 250) {
      if (!(await health(250))) return start()
      await sleep(250)
    }
    options.log?.(`the voice server is still running ${shutdownWait} ms after agreeing to exit`)
    return "starting"
  }

  const ensure = async (): Promise<EnsureResult> => {
    if (gaveUp()) return "failed"
    if (options.installed && !options.installed()) {
      if (!warnedNotInstalled) {
        warnedNotInstalled = true
        options.log?.(`the voice server is not installed; run \`uv sync\` in ${options.serverDir} to set it up. The Windows voice is used until then`)
      }
      return "failed"
    }
    if (now() - lastStartAt < cooldown) return "starting"
    const running = await health()
    if (!running) return start()
    // A server seen ready is a working one, whatever an earlier watch concluded.
    if (running.ready) failures = 0
    // Compare what the server was asked for, not what it ended up with: a voice file that
    // failed to load must not cause a restart on every check.
    if (wanted === undefined || requestedVoiceOf(running) === wanted) return "running"
    return replace(running)
  }

  return {
    health,
    async isReady(timeoutMs) {
      const ready = (await health(timeoutMs))?.ready === true
      // Asked before every line, so a server that came up late clears earlier failed starts.
      if (ready) failures = 0
      return ready
    },
    ensureStarted() {
      inflight ??= ensure()
        .catch((error: unknown) => {
          options.log?.(`voice server check failed: ${error instanceof Error ? error.message : String(error)}`)
          return "failed" as const
        })
        .finally(() => {
          inflight = undefined
        })
      return inflight
    },
  }
}
