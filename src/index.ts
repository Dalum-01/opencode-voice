import { Plugin } from "@opencode/plugin"
import { execFile, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, statSync, truncateSync } from "node:fs"
import { appendFile, mkdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { cleanupWavs, createChatterboxSpeaker, createEngineSpeaker } from "./chatterbox.ts"
import { spokenReply } from "./compose.ts"
import { createCoordinator } from "./coord.ts"
import { finalAssistantText, type MessageLike } from "./extract.ts"
import { createHexProbe, type RunFn } from "./hex.ts"
import { Narrator, type SpeechHandle } from "./narrator.ts"
import {
  BUILT_IN_VOICE,
  nextEnabled,
  parseOptions,
  parseVoiceCommand,
  readEnabledRecord,
  resolveEnabled,
  resolveTurboVoice,
  volumeToLufs,
  type Engine,
} from "./options.ts"
import { VoiceRpc, type TestResult, type VoiceSnapshot, type VoiceStatus } from "./rpc.ts"
import { createServerManager, readToken, serverStatus, tokenPath, type FetchFn, type ServerManager, type StartFn } from "./server.ts"
import { createSettingsStore, listTurboVoices, settingsPath, settingsView, type VoiceSettings } from "./settings.ts"
import { createSpeaker, type ChildLike, type SpawnFn } from "./speaker.ts"
import { failureLine, formLine, permissionLine, SPOKEN_TAGS } from "./text.ts"
import { Activity, createTopics, withTopic } from "./topic.ts"

/** Where older versions kept the on/off state; only read while the settings file has none. */
const STATE_KEY = "state"
/** Not a user's reply: the line the settings page's test button summarises and speaks. */
const SAMPLE_REPLY =
  "I fixed the failing date parser test and all 42 tests pass now. The bug was an off-by-one in the month handling, " +
  "the same one you asked me to look at three times this week. Do you want me to commit it?"
const CLAIM_MAX_AGE_MS = 60 * 60 * 1000
const CLAIM_CLEANUP_EVERY_MS = 10 * 60 * 1000
/** Events older than this when received (for example replayed after a reconnect) are not spoken. */
const MAX_EVENT_AGE_MS = 2 * 60 * 1000
const RESUBSCRIBE_DELAY_MS = 5_000

// Plugin console output does not reach the OpenCode server log, so diagnostics also go to
// %TEMP%\opencode-voice\voice.log. Only status and error lines are written here, never reply text.
const LOG_PATH = join(tmpdir(), "opencode-voice", "voice.log")
const LOG_MAX_BYTES = 256 * 1024
const log = (message: string) => {
  const line = `${new Date().toISOString()} ${message}\n`
  console.warn(`[opencode-voice] ${message}`)
  void (async () => {
    try {
      await mkdir(dirname(LOG_PATH), { recursive: true })
      const size = await stat(LOG_PATH).then((s) => s.size, () => 0)
      if (size > LOG_MAX_BYTES) await writeFile(LOG_PATH, line)
      else await appendFile(LOG_PATH, line)
    } catch {
      // Logging must never break the plugin.
    }
  })()
}

const spawnProcess: SpawnFn = (command, args, options) =>
  spawn(command, [...args], { windowsHide: options.windowsHide, stdio: options.stdio, env: options.env }) as unknown as ChildLike

const runFile: RunFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 2_000, windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(String(stdout))
    })
  })

const fetchLocal: FetchFn = (url, init) => fetch(url, init)

// The voice server's stderr goes to %TEMP%\opencode-voice\server.log. It logs status lines
// only, never the text it speaks.
const SERVER_LOG_PATH = join(tmpdir(), "opencode-voice", "server.log")

// Detached and unref'd so the server outlives this plugin instance; it exits on its own idle timer.
const startDetached: StartFn = ({ command, args, cwd }) => {
  mkdirSync(dirname(SERVER_LOG_PATH), { recursive: true })
  try {
    if (statSync(SERVER_LOG_PATH).size > LOG_MAX_BYTES) truncateSync(SERVER_LOG_PATH, 0)
  } catch {
    // No log yet.
  }
  const fd = openSync(SERVER_LOG_PATH, "a")
  try {
    const child = spawn(command, [...args], {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", fd],
      env: process.env,
    })
    // spawn reports a missing executable asynchronously; without a listener that would crash the host.
    child.on("error", (error) => log(`voice server process error: ${error.message}`))
    child.unref()
  } finally {
    closeSync(fd)
  }
}

type Ctx = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

/** The parts of speech that depend on settings: rebuilt when engine, Turbo voice, idle time or volume change. */
interface SpeechStack {
  readonly key: string
  readonly engine: Engine
  readonly server: ServerManager
  readonly speak: (text: string) => SpeechHandle
}

async function start(ctx: Ctx): Promise<() => Promise<void>> {
  // Paths, port, model and the Windows voice come from opencode.jsonc only; everything the
  // settings page changes is read from the settings file before each line.
  const config = parseOptions(ctx.options)
  const coord = createCoordinator({ log })
  const hex = createHexProbe({ path: config.hexPath, run: runFile, log })
  const env = process.env as Record<string, string | undefined>
  const windowsVoice = createSpeaker(spawnProcess, { voice: config.voice, rate: config.rate, env, log })
  const tokenFile = tokenPath(coord.dir, config.serverPort)
  const readServerToken = () => readToken(tokenFile)

  const settings = createSettingsStore({
    path: settingsPath(env),
    base: config,
    // The on/off state older versions kept (plugin storage and control.json), until the file has its own.
    legacyEnabled: async () => {
      const stored = readEnabledRecord(await ctx.storage.get(STATE_KEY).catch(() => undefined))
      const shared = await coord.readControl()
      return stored.enabled === undefined && shared.enabled === undefined ? undefined : resolveEnabled(stored, shared)
    },
    log,
  })

  let stack: SpeechStack | undefined
  const buildStack = (s: VoiceSettings, key: string): SpeechStack => {
    // parseOptions only lets plain names through; this also confines the path to serverDir/voices.
    const turboVoice = resolveTurboVoice(config.serverDir, s.turboVoice) ?? { name: BUILT_IN_VOICE }
    if (s.engine === "chatterbox" && turboVoice.path && !existsSync(turboVoice.path)) {
      log(`voice file ${turboVoice.path} not found; the server will use the built-in voice`)
    }
    const server = createServerManager({
      port: config.serverPort,
      serverDir: config.serverDir,
      uvPath: config.uvPath,
      idleMinutes: s.idleMinutes,
      tokenFile,
      voice: turboVoice,
      token: readServerToken,
      fetch: fetchLocal,
      start: startDetached,
      // The server's environment is created by `uv sync` during setup, never implicitly.
      installed: () => existsSync(join(config.serverDir, ".venv", "Scripts", "pythonw.exe")) &&
        existsSync(join(config.serverDir, ".venv", "Lib", "site-packages", "chatterbox")),
      claim: (claimKey) => coord.claim(claimKey),
      log,
    })
    const speak = createEngineSpeaker({
      engine: s.engine,
      windows: windowsVoice,
      chatterbox: (fallback) =>
        createChatterboxSpeaker({
          port: config.serverPort,
          targetLufs: volumeToLufs(s.volume),
          token: readServerToken,
          dir: coord.dir,
          fetch: fetchLocal,
          spawn: spawnProcess,
          isReady: () => server.isReady(500),
          fallback,
          onUnavailable: () => void server.ensureStarted(),
          env,
          log,
        }),
    })
    return { key, engine: s.engine, server, speak }
  }

  /** The stack for these settings. A changed Turbo voice reaches the server through ensureStarted's voice check. */
  const stackFor = (s: VoiceSettings): SpeechStack => {
    const key = JSON.stringify([s.engine, s.turboVoice.toLowerCase(), s.idleMinutes, s.volume])
    if (stack?.key === key) return stack
    const next = buildStack(s, key)
    const first = stack === undefined
    stack = next
    if (next.engine === "chatterbox") void next.server.ensureStarted()
    if (!first) log(`speech settings changed: ${next.engine}, voice ${s.turboVoice}, volume ${s.volume}, idle ${s.idleMinutes} min`)
    return next
  }

  /** Settings as they are now (re-read when the file changed), with the speech stack brought in line. */
  const current = async (): Promise<VoiceSettings> => {
    const s = await settings.read()
    stackFor(s)
    return s
  }

  const initial = await current()
  void cleanupWavs(coord.dir, 10 * 60 * 1000)
  if (initial.engine !== config.engine || initial.personality !== config.personality) {
    log(`settings file ${settings.path} overrides some plugin options`)
  }

  const narrator = new Narrator({
    // isEnabled runs right before every line plays and refreshes the stack, so this is never stale.
    speak: (text) => (stack ?? stackFor(initial)).speak(text),
    userIsTalking: () => hex.isRecording(),
    stopEpoch: async () => (await coord.readControl()).stopEpoch ?? 0,
    isEnabled: async () => (await current()).enabled,
    lock: coord.lock,
    log,
  })

  const requestStop = async (at: number = Date.now()) => {
    narrator.stop(at)
    await coord.updateControl({ stopEpoch: at })
  }

  // The settings page and composer pill. Voice keeps working without them.
  let registration: Awaited<ReturnType<typeof ctx.rpc.register<typeof VoiceRpc>>> | undefined
  const announceChange = () => {
    void registration?.events.emit("changed", {}).catch(() => {})
  }

  /** Turn spoken replies on or off for every instance. */
  const setEnabled = async (enabled: boolean): Promise<VoiceSettings> => {
    const s = await settings.update({ enabled })
    stackFor(s)
    if (enabled) narrator.enqueue({ key: "voice:command", text: "Voice on.", since: Date.now() })
    else await requestStop()
    announceChange()
    return s
  }

  // Subagent sessions are never spoken. parentID never changes, so cache the answer.
  const topLevel = new Map<string, boolean>()
  const isTopLevel = async (sessionID: string): Promise<boolean> => {
    const known = topLevel.get(sessionID)
    if (known !== undefined) return known
    try {
      const session = await ctx.session.get({ sessionID })
      const result = !session.parentID
      topLevel.set(sessionID, result)
      return result
    } catch {
      return false
    }
  }

  await ctx.command.transform((editor) => {
    editor.add({
      name: "voice",
      description: "Spoken replies: on, off, stop, or no argument to toggle",
      execute: async (input) => {
        try {
          const command = parseVoiceCommand(input.prompt.text)
          if (!command) return
          if (command === "stop") {
            await requestStop()
            return
          }
          const next = nextEnabled(command, (await current()).enabled)
          if (next === undefined) return
          await setEnabled(next)
        } catch (error) {
          log(`/voice failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
  })

  const summarize = async (prompt: string, signal: AbortSignal): Promise<string> => {
    const started = Date.now()
    const model = config.model ? `${config.model.providerID}/${config.model.id}` : "the default model"
    try {
      // Without a configured model, OpenCode uses the user's default one.
      const input = config.model ? { model: config.model, prompt } : { prompt }
      const result = await ctx.experimental.generate.text(input, { signal })
      // OpenCode does not report token usage for these calls; prompt and reply sizes allow an estimate.
      log(`summary from ${model} in ${Date.now() - started} ms (${result.text.length} chars, prompt ${prompt.length} chars)`)
      return result.text
    } catch (error) {
      log(`summary from ${model} failed after ${Date.now() - started} ms: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`)
      throw error
    }
  }

  /** Spoken text for a reply with the given settings. `limit` 0 always summarises. */
  const compose = (reply: string, s: VoiceSettings, limit: number = config.shortReplyLimit) =>
    spokenReply(reply, {
      summarize,
      personality: s.personality,
      intensity: s.intensity,
      length: s.summaryLength,
      // Tags only survive when the voice can perform them.
      tags: s.engine === "chatterbox" ? SPOKEN_TAGS : [],
      limit,
      timeoutMs: config.summaryTimeoutMs,
      log,
    })

  // Which thread is talking: with more than one thread active, each line starts with a short topic.
  const activity = new Activity()
  const topics = createTopics({
    title: async (sessionID) => (await ctx.session.get({ sessionID })).title,
    messages: async (sessionID) => (await ctx.session.context({ sessionID })) as readonly unknown[],
    generate: async (prompt, signal) => {
      const input = config.model ? { model: config.model, prompt } : { prompt }
      return (await ctx.experimental.generate.text(input, { signal })).text
    },
    log,
  })
  /** The line, led by the thread's topic when another thread has been active recently. */
  const labelled = async (sessionID: string, line: string, at: number): Promise<string> =>
    activity.othersActive(sessionID, at) ? withTopic(await topics.get(sessionID), line) : line

  const speakReply = async (sessionID: string, since: number, s: VoiceSettings) => {
    const messages = (await ctx.session.context({ sessionID })) as readonly MessageLike[]
    const final = finalAssistantText(messages)
    if (!final) return
    // succeeded may fire more than once for the same reply; speak each assistant message once.
    if (final.messageID && !(await coord.claim(`message-${final.messageID}`))) return
    // The topic is generated alongside the summary, so naming the thread adds no wait.
    const busy = activity.othersActive(sessionID, since)
    const [text, topic] = await Promise.all([compose(final.text, s), busy ? topics.get(sessionID) : undefined])
    if (text) narrator.enqueue({ key: sessionID, text: withTopic(topic, text), since })
  }

  try {
    registration = await ctx.rpc.register(VoiceRpc, {
      get: async (): Promise<VoiceSnapshot> => ({
        settings: settingsView(await current()),
        voices: await listTurboVoices(config.serverDir),
      }),
      set: async (input) => {
        const patch = (input as { patch?: Record<string, unknown> } | undefined)?.patch ?? {}
        const { enabled, ...rest } = patch
        let s = await current()
        if (Object.keys(rest).length > 0) {
          s = await settings.update(rest)
          stackFor(s)
          announceChange()
        }
        if (typeof enabled === "boolean" && enabled !== s.enabled) s = await setEnabled(enabled)
        return { settings: settingsView(s) }
      },
      status: async (): Promise<VoiceStatus> => {
        const s = await current()
        if (s.engine !== "chatterbox") return { server: "not used" }
        return serverStatus(await (stack ?? stackFor(s)).server.health(800))
      },
      stop: async () => {
        await requestStop()
        return {}
      },
      test: async (): Promise<TestResult> => {
        const s = await current()
        if (!s.enabled) return { spoken: false, message: "Spoken replies are off. Turn them on to hear the test." }
        const since = Date.now()
        const text = await compose(SAMPLE_REPLY, s, 0)
        if (!text) return { spoken: false, message: "Nothing to say." }
        narrator.enqueue({ key: "voice:test", text, since })
        return { spoken: true, message: "Speaking a sample line with the current settings." }
      },
    })
  } catch (error) {
    log(`settings page unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const subscribedTypes = [
    "session.inbox.enqueued",
    "session.execution.succeeded",
    "session.execution.failed",
    "permission.asked",
    "form.created",
    "form.replied",
    "form.cancelled",
  ] as const

  // When each announced form opened, so its reply or cancellation can log how long it stayed open.
  // A form answered within a second or two was filled in by software, not the user.
  const formOpened = new Map<string, number>()
  const FORM_TRACK_LIMIT = 200
  const formClosed = (kind: string, id: string, sessionID: string, received: number) => {
    const opened = formOpened.get(id)
    formOpened.delete(id)
    log(`form ${id} ${kind} in session ${sessionID}${opened === undefined ? "" : ` after ${received - opened} ms`}`)
  }

  type VoiceEvent = Awaited<ReturnType<typeof ctx.event.subscribe<(typeof subscribedTypes)[number]>>> extends AsyncIterable<infer E>
    ? E
    : never

  /** The session an event belongs to, for the activity record. */
  const sessionOf = (event: VoiceEvent): string | undefined => {
    switch (event.type) {
      case "session.inbox.enqueued":
        return event.data.item.type === "user" ? event.data.sessionID : undefined
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "permission.asked":
        return event.data.sessionID
      case "form.created":
        return event.data.form.sessionID
      default:
        return undefined
    }
  }

  const handle = async (event: VoiceEvent) => {
    const received = Date.now()
    if (typeof event.created === "number" && event.created > 1e12 && received - event.created > MAX_EVENT_AGE_MS) return
    // Every instance records activity, before the claim, so each one knows how many threads are in play.
    const active = sessionOf(event)
    if (active && (await isTopLevel(active))) activity.note(active, received)
    // Exactly one instance, in any process, handles each event.
    if (!(await coord.claim(`${event.type}-${event.id}`))) return
    switch (event.type) {
      case "session.inbox.enqueued": {
        // Only a prompt the user sent stops playback. Executions also start for synthetic
        // items such as background subagent results, and those must not silence the reply.
        if (event.data.item.type !== "user") return
        if (await isTopLevel(event.data.sessionID)) await requestStop(received)
        return
      }
      case "session.execution.succeeded": {
        const s = await current()
        if (!s.enabled || !s.speakReplies || !(await isTopLevel(event.data.sessionID))) return
        await speakReply(event.data.sessionID, received, s)
        return
      }
      case "session.execution.failed": {
        const s = await current()
        if (!s.enabled || !s.speakFailures || !(await isTopLevel(event.data.sessionID))) return
        const text = await labelled(event.data.sessionID, failureLine(event.data.error, s.personality), received)
        narrator.enqueue({ key: event.data.sessionID, text, since: received })
        return
      }
      case "permission.asked": {
        const s = await current()
        if (!s.enabled || !s.speakPermissions || !(await isTopLevel(event.data.sessionID))) return
        const text = await labelled(event.data.sessionID, permissionLine(event.data.action, s.personality), received)
        narrator.enqueue({ key: event.data.sessionID, text, since: received })
        return
      }
      case "form.created": {
        const form = event.data.form
        const sessionID = form.sessionID
        const s = await current()
        const top = await isTopLevel(sessionID)
        const spoken = s.enabled && s.speakQuestions && top
        // Shape only (field keys and types, metadata keys), never the question or answer text.
        const fields = form.fields.map((f) => `${f.key}:${f.type}`).join(",")
        const meta = Object.keys(form.metadata ?? {}).join(",") || "none"
        log(
          `form ${form.id} created in ${top ? "top-level" : "child"} session ${sessionID}: ` +
            `title ${form.title.length} chars, fields [${fields}], metadata [${meta}], ${spoken ? "spoken" : "not spoken"}`,
        )
        if (formOpened.size >= FORM_TRACK_LIMIT) formOpened.clear()
        formOpened.set(form.id, received)
        if (!spoken) return
        narrator.enqueue({ key: sessionID, text: await labelled(sessionID, formLine(form.title, s.personality), received), since: received })
        return
      }
      case "form.replied":
        formClosed("answered", event.data.id, event.data.sessionID, received)
        return
      case "form.cancelled":
        formClosed("cancelled", event.data.id, event.data.sessionID, received)
        return
    }
  }

  const controller = new AbortController()
  let resubscribeTimer: ReturnType<typeof setTimeout> | undefined

  const listen = async (): Promise<void> => {
    try {
      for await (const event of ctx.event.subscribe({ types: [...subscribedTypes], signal: controller.signal })) {
        void handle(event).catch((error: unknown) =>
          log(`event ${event.type} failed: ${error instanceof Error ? error.message : String(error)}`),
        )
      }
    } catch (error) {
      if (!controller.signal.aborted) log(`event stream ended: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (controller.signal.aborted) return
    resubscribeTimer = setTimeout(() => void listen(), RESUBSCRIBE_DELAY_MS)
  }
  void listen()

  void coord.cleanup(CLAIM_MAX_AGE_MS)
  const cleanupTimer = setInterval(() => void coord.cleanup(CLAIM_MAX_AGE_MS), CLAIM_CLEANUP_EVERY_MS)
  cleanupTimer.unref?.()

  return async () => {
    controller.abort()
    if (resubscribeTimer) clearTimeout(resubscribeTimer)
    clearInterval(cleanupTimer)
    narrator.dispose()
    await registration?.dispose().catch(() => {})
  }
}

export default Plugin.define({
  id: "opencode-voice",
  async setup(ctx) {
    try {
      return await start(ctx)
    } catch (error) {
      // Never let a failure here break OpenCode; run without voice instead.
      log(`disabled: ${error instanceof Error ? error.message : String(error)}`)
      return () => {}
    }
  },
})
