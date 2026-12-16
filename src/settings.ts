// Runtime settings shared by every plugin instance, kept in one durable JSON file:
// %LOCALAPPDATA%\opencode-voice\settings.json (not %TEMP%, so cleanup never resets them).
// Precedence: the settings file, then the plugin options from opencode.jsonc, then the
// defaults; parseOptions validates both layers. The file only holds what the user changed
// (on the settings page or with /voice), plus the on/off state. Every instance re-reads it
// whenever its size, mtime or file id changes, and writes go to a temp file that is then
// renamed over it, so a reader never sees half a file.

import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { BUILT_IN_VOICE, parseOptions, parseTurboVoice, type VoiceOptions } from "./options.ts"

const LOCK_ATTEMPTS = 80
const LOCK_WAIT_MS = 25
const LOCK_STALE_MS = 5_000

/** "built-in" and the usable WAV names in `serverDir/voices`, without the extension. Never throws. */
export async function listTurboVoices(serverDir: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(join(serverDir, "voices"))
  } catch {
    names = []
  }
  const voices = names
    .filter((name) => /\.wav$/i.test(name))
    .map((name) => name.slice(0, -4))
    .filter((name) => parseTurboVoice(name) === name && name.toLowerCase() !== BUILT_IN_VOICE)
    .sort((a, b) => a.localeCompare(b))
  return [BUILT_IN_VOICE, ...new Set(voices)]
}

/** The options the settings file (and so the settings page) may change. Paths and ports stay in opencode.jsonc. */
export const RUNTIME_KEYS = [
  "personality",
  "intensity",
  "flirty",
  "summaryLength",
  "speakReplies",
  "speakPermissions",
  "speakFailures",
  "speakQuestions",
  "replyFolders",
  "persona",
  "engine",
  "turboVoice",
  "volume",
  "idleMinutes",
] as const satisfies readonly (keyof VoiceOptions)[]

export type RuntimeKey = (typeof RUNTIME_KEYS)[number]

export interface VoiceSettings extends VoiceOptions {
  /** Spoken replies on or off; the same switch as /voice. */
  readonly enabled: boolean
}

/** What the settings page shows and edits. */
export type SettingsView = Pick<VoiceSettings, RuntimeKey | "enabled">

export function settingsView(settings: VoiceSettings): SettingsView {
  const view: Record<string, unknown> = { enabled: settings.enabled }
  for (const key of RUNTIME_KEYS) view[key] = settings[key]
  return view as unknown as SettingsView
}

/** %LOCALAPPDATA%\opencode-voice\settings.json, or the same under the home folder without LOCALAPPDATA. */
export function settingsPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local")
  return join(base, "opencode-voice", "settings.json")
}

type FileRecord = Readonly<Record<string, unknown>>

function pickRuntime(value: FileRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of RUNTIME_KEYS) if (key in value) out[key] = value[key]
  return out
}

/** Equal values, comparing lists (replyFolders) item by item. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => item === b[i])
  return a === b
}

/**
 * Effective settings from a parsed settings file over the plugin options (`base`). An invalid
 * value in the file falls back to the plugin option, not to the default. `legacyEnabled` is the
 * on/off state saved before the settings file existed; it only counts while the file has none.
 */
export function resolveSettings(file: FileRecord, base: VoiceOptions, legacyEnabled?: boolean): VoiceSettings {
  const options = parseOptions(pickRuntime(file), base)
  const enabled = typeof file.enabled === "boolean" ? file.enabled : (legacyEnabled ?? true)
  return { ...options, enabled }
}

/**
 * The next file contents after applying `patch`: only runtime keys and `enabled`, each validated.
 * A value that does not validate keeps what is in effect now, and a key whose value would not
 * change is not added, so the file never pins an option it did not change. Other keys are ignored.
 */
export function applyPatch(file: FileRecord, patch: FileRecord, base: VoiceOptions, now: number, legacyEnabled?: boolean): Record<string, unknown> {
  const current = resolveSettings(file, base, legacyEnabled)
  const parsed = parseOptions(pickRuntime(patch), current)
  const next: Record<string, unknown> = { ...pickRuntime(file), version: 1 }
  if (typeof file.enabled === "boolean") next.enabled = file.enabled
  if (typeof file.enabledAt === "number") next.enabledAt = file.enabledAt
  for (const key of RUNTIME_KEYS) {
    if (!(key in patch)) continue
    if (key in next || !sameValue(parsed[key], current[key])) next[key] = parsed[key]
  }
  if (typeof patch.enabled === "boolean") {
    next.enabled = patch.enabled
    next.enabledAt = now
  }
  return next
}

export interface SettingsStoreOptions {
  readonly path: string
  /** The parsed plugin options, the layer under the file. */
  readonly base: VoiceOptions
  /** The on/off state saved by older versions; read at most once, only while the file has none. */
  readonly legacyEnabled?: () => Promise<boolean | undefined>
  readonly now?: () => number
  readonly log?: (message: string) => void
}

export interface SettingsStore {
  readonly path: string
  /** Effective settings; re-reads the file only when it changed. Never throws. */
  read(): Promise<VoiceSettings>
  /** Validate and save `patch`, then return the new effective settings. Throws when the file cannot be written. */
  update(patch: FileRecord): Promise<VoiceSettings>
}

function isRecord(value: unknown): value is FileRecord {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function createSettingsStore(options: SettingsStoreOptions): SettingsStore {
  const now = options.now ?? Date.now
  let cacheKey: string | undefined
  let cache: VoiceSettings | undefined
  let legacy: Promise<boolean | undefined> | undefined
  let warned = false

  const legacyEnabled = (): Promise<boolean | undefined> => {
    legacy ??= options.legacyEnabled ? options.legacyEnabled().catch(() => undefined) : Promise.resolve(undefined)
    return legacy
  }

  const fileKey = async (): Promise<string> => {
    try {
      const info = await stat(options.path)
      return `${info.mtimeMs}:${info.size}:${info.ino}`
    } catch {
      return "missing"
    }
  }

  const readRaw = async (): Promise<FileRecord> => {
    let text: string
    try {
      text = await readFile(options.path, "utf8")
    } catch {
      return {}
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) return parsed
    } catch {
      // Reported below.
    }
    if (!warned) {
      warned = true
      options.log?.(`${options.path} is not a JSON object; using the plugin options until it is saved again`)
    }
    return {}
  }

  const resolve = async (file: FileRecord) =>
    resolveSettings(file, options.base, typeof file.enabled === "boolean" ? undefined : await legacyEnabled())

  const write = async (contents: Record<string, unknown>) => {
    await mkdir(dirname(options.path), { recursive: true })
    const temp = `${options.path}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(contents, null, 2)}\n`)
    try {
      // Another process may hold the file open for a moment; retry the replace briefly.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, options.path)
          return
        } catch (error) {
          if (attempt >= 4) throw error
          await new Promise((done) => setTimeout(done, 25 * (attempt + 1)))
        }
      }
    } finally {
      await unlink(temp).catch(() => {})
    }
  }

  /**
   * Run `fn` while holding `<settings>.lock`, created exclusively, so read-modify-write
   * updates from different plugin instances or processes can't overwrite each other.
   * A lock older than LOCK_STALE_MS belongs to a crashed writer and is taken over.
   * If the lock can't be had in time, the update runs anyway rather than being lost.
   */
  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const lockPath = `${options.path}.lock`
    await mkdir(dirname(options.path), { recursive: true })
    let held = false
    for (let attempt = 0; attempt < LOCK_ATTEMPTS && !held; attempt++) {
      try {
        await writeFile(lockPath, String(process.pid), { flag: "wx" })
        held = true
      } catch {
        const info = await stat(lockPath).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {})
          continue
        }
        await new Promise((done) => setTimeout(done, LOCK_WAIT_MS))
      }
    }
    if (!held) options.log?.("settings lock busy; saving without it")
    try {
      return await fn()
    } finally {
      if (held) await unlink(lockPath).catch(() => {})
    }
  }

  return {
    path: options.path,
    async read() {
      const key = await fileKey()
      if (cache && key === cacheKey) return cache
      const settings = await resolve(await readRaw())
      cacheKey = key
      cache = settings
      return settings
    },
    async update(patch) {
      return withLock(async () => {
        const file = await readRaw()
        const legacyValue = typeof file.enabled === "boolean" ? undefined : await legacyEnabled()
        const next = applyPatch(file, patch, options.base, now(), legacyValue)
        await write(next)
        cacheKey = undefined
        cache = undefined
        return resolveSettings(next, options.base, legacyValue)
      })
    },
  }
}
