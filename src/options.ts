// Plugin options, the /voice command argument, and the on/off state rules. Pure.

import { dirname, isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { BUILT_IN_VOICE, ENGINES, INTENSITIES, PERSONA_MAX, PERSONALITIES, SUMMARY_LENGTHS } from "./choices.ts"
import type { Engine, Intensity, Personality, SummaryLength } from "./choices.ts"
import { parseFolderList } from "./folders.ts"

export { BUILT_IN_VOICE, ENGINES, IDLE_MINUTE_CHOICES, INTENSITIES, PERSONALITIES, SUMMARY_LENGTHS } from "./choices.ts"
export type { Engine, Intensity, Personality, SummaryLength } from "./choices.ts"

export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface VoiceOptions {
  /** The model that writes spoken summaries. Undefined uses the user's default OpenCode model. */
  readonly model?: ModelRef
  /** The Windows voice by name; "" uses the system's default voice. */
  readonly voice: string
  readonly rate: number
  readonly hexPath: string
  readonly shortReplyLimit: number
  readonly summaryTimeoutMs: number
  /** "chatterbox": local GPU voice server, Windows voice while it is not ready. "windows": Windows voice only. */
  readonly engine: Engine
  readonly serverPort: number
  /** The uv project that holds voice_server.py. */
  readonly serverDir: string
  readonly uvPath: string
  /** The voice server exits after this many minutes without speaking. */
  readonly idleMinutes: number
  readonly personality: Personality
  /** Turbo loudness, 1..100. 100 is the server's full level (-16 LUFS); every halving is about 6 dB quieter. */
  readonly volume: number
  /** Turbo voice: a WAV in `serverDir/voices`, named without the extension, or "built-in". */
  readonly turboVoice: string
  /** Only used by the roast personality. */
  readonly intensity: Intensity
  /** Adds cheeky, flirty banter to the playful and roast personalities. Off by default. */
  readonly flirty: boolean
  readonly summaryLength: SummaryLength
  readonly speakReplies: boolean
  readonly speakPermissions: boolean
  readonly speakFailures: boolean
  readonly speakQuestions: boolean
  /**
   * Finished replies are only spoken from sessions whose folder is exactly one of these.
   * Empty: every top-level session. Failures, permission prompts and questions ignore it.
   */
  readonly replyFolders: readonly string[]
  /**
   * A free-text character the playful and roast summaries are written as. Empty (the default):
   * no character, every prompt unchanged. Plain ignores it.
   */
  readonly persona: string
}

/**
 * The persona text on one line: "<" and ">" removed (so it can never open or close the reply
 * block), whitespace and newlines collapsed to single spaces, trimmed. Undefined when it is not
 * a string or is longer than PERSONA_MAX afterwards. An empty result is valid: no persona.
 */
export function parsePersona(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
  return text.length <= PERSONA_MAX ? text : undefined
}

// Letters, digits, spaces, "_" and "-" only: no dots or separators, so a name can never leave the voices folder.
const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/

/** A Turbo voice name, or undefined when it is not a plain file name. A trailing ".wav" is dropped. */
export function parseTurboVoice(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const name = value.trim().replace(/\.wav$/i, "").trim()
  if (name.toLowerCase() === BUILT_IN_VOICE) return BUILT_IN_VOICE
  return VOICE_NAME.test(name) ? name : undefined
}

export interface TurboVoice {
  /** Compared with the server's requestedVoice, case-insensitively. */
  readonly name: string
  /** Passed as --voice; absent for the built-in voice. */
  readonly path?: string
}

/** `serverDir/voices/<name>.wav`, or undefined when the name is not plain or would leave that folder. */
export function resolveTurboVoice(serverDir: string, name: string): TurboVoice | undefined {
  const parsed = parseTurboVoice(name)
  if (!parsed) return undefined
  if (parsed === BUILT_IN_VOICE) return { name: BUILT_IN_VOICE }
  const folder = resolve(serverDir, "voices")
  const path = resolve(folder, `${parsed}.wav`)
  const inside = relative(folder, path)
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || dirname(inside) !== ".") return undefined
  return { name: parsed, path }
}

/** The loudness target the voice server aims for at a given volume (1..100). */
export function volumeToLufs(volume: number): number {
  const v = Math.max(1, Math.min(100, Number.isFinite(volume) ? volume : 100))
  return Math.round((-16 + 20 * Math.log10(v / 100)) * 10) / 10
}

/** The `server` folder next to `src`, wherever the plugin is installed. */
export function defaultServerDir(moduleUrl: string = import.meta.url): string {
  return fileURLToPath(new URL("../server", moduleUrl))
}

/** Hex installs its CLI under %APPDATA%\hex\bin\hex.com. */
export function defaultHexPath(appData: string | undefined): string {
  return appData ? `${appData.replace(/[\\/]+$/, "")}\\hex\\bin\\hex.com` : ""
}

export const DEFAULT_OPTIONS: VoiceOptions = {
  model: undefined,
  voice: "",
  rate: 1,
  hexPath: defaultHexPath(process.env.APPDATA),
  shortReplyLimit: 220,
  summaryTimeoutMs: 15_000,
  engine: "windows",
  serverPort: 47811,
  serverDir: defaultServerDir(),
  uvPath: "uv",
  idleMinutes: 30,
  personality: "playful",
  // About 6 dB below the server's full -16 LUFS: comfortable next to other audio.
  volume: 50,
  // The voice that ships with Chatterbox Turbo; a WAV in server/voices can replace it.
  turboVoice: BUILT_IN_VOICE,
  intensity: "medium",
  flirty: false,
  summaryLength: "short",
  speakReplies: true,
  speakPermissions: true,
  speakFailures: true,
  speakQuestions: true,
  replyFolders: [],
  persona: "",
}

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const v = typeof value === "string" ? value.trim().toLowerCase() : ""
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback
}

/** Accepts `{ providerID, id, variant? }` or the string form `provider/model#variant`. */
export function parseModel(value: unknown): ModelRef | undefined {
  if (typeof value === "string") {
    const match = /^([^/#\s]+)\/([^#\s]+)(?:#(\S+))?$/.exec(value.trim())
    if (!match || !match[1] || !match[2]) return undefined
    return match[3] ? { providerID: match[1], id: match[2], variant: match[3] } : { providerID: match[1], id: match[2] }
  }
  if (value && typeof value === "object") {
    const v = value as { providerID?: unknown; id?: unknown; variant?: unknown }
    if (typeof v.providerID !== "string" || !v.providerID || typeof v.id !== "string" || !v.id) return undefined
    return typeof v.variant === "string" && v.variant
      ? { providerID: v.providerID, id: v.id, variant: v.variant }
      : { providerID: v.providerID, id: v.id }
  }
  return undefined
}

function finiteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

/**
 * Validate options. Anything missing or invalid takes its value from `base`: the defaults for
 * the plugin options, and the parsed plugin options for the settings file (see settings.ts).
 */
export function parseOptions(raw: Readonly<Record<string, unknown>> | undefined, base: VoiceOptions = DEFAULT_OPTIONS): VoiceOptions {
  const o = raw ?? {}
  return {
    model: parseModel(o.model) ?? base.model,
    // An empty name is valid: it means the system's default voice.
    voice: typeof o.voice === "string" ? o.voice.trim() : base.voice,
    rate: Math.round(finiteNumber(o.rate, base.rate, -10, 10)),
    hexPath: typeof o.hexPath === "string" ? o.hexPath.trim() : base.hexPath,
    shortReplyLimit: Math.round(finiteNumber(o.shortReplyLimit, base.shortReplyLimit, 0, 2_000)),
    summaryTimeoutMs: Math.round(finiteNumber(o.summaryTimeoutMs, base.summaryTimeoutMs, 1_000, 60_000)),
    engine: oneOf(o.engine, ENGINES, base.engine),
    serverPort: Math.round(finiteNumber(o.serverPort, base.serverPort, 1_024, 65_535)),
    serverDir: nonEmptyString(o.serverDir, base.serverDir),
    uvPath: nonEmptyString(o.uvPath, base.uvPath),
    idleMinutes: finiteNumber(o.idleMinutes, base.idleMinutes, 1, 24 * 60),
    personality: oneOf(o.personality, PERSONALITIES, base.personality),
    volume: Math.round(finiteNumber(o.volume, base.volume, 1, 100)),
    turboVoice: parseTurboVoice(o.turboVoice) ?? base.turboVoice,
    intensity: oneOf(o.intensity, INTENSITIES, base.intensity),
    flirty: bool(o.flirty, base.flirty),
    summaryLength: oneOf(o.summaryLength, SUMMARY_LENGTHS, base.summaryLength),
    speakReplies: bool(o.speakReplies, base.speakReplies),
    speakPermissions: bool(o.speakPermissions, base.speakPermissions),
    speakFailures: bool(o.speakFailures, base.speakFailures),
    speakQuestions: bool(o.speakQuestions, base.speakQuestions),
    replyFolders: parseFolderList(o.replyFolders) ?? base.replyFolders,
    persona: parsePersona(o.persona) ?? base.persona,
  }
}

export type VoiceCommand = "on" | "off" | "stop" | "toggle"

/** Parse the text after `/voice`. Returns undefined for anything unrecognised. */
export function parseVoiceCommand(text: string | undefined): VoiceCommand | undefined {
  const arg = (text ?? "")
    .trim()
    .replace(/^\/?voice\b/i, "")
    .trim()
    .toLowerCase()
  if (!arg || arg === "toggle") return "toggle"
  if (arg === "on" || arg === "off" || arg === "stop") return arg
  return undefined
}

export interface EnabledRecord {
  readonly enabled?: boolean
  readonly enabledAt?: number
}

/** Read a stored `{ enabled, enabledAt }` value defensively. */
export function readEnabledRecord(value: unknown): EnabledRecord {
  if (!value || typeof value !== "object") return {}
  const v = value as { enabled?: unknown; enabledAt?: unknown }
  const out: { enabled?: boolean; enabledAt?: number } = {}
  if (typeof v.enabled === "boolean") out.enabled = v.enabled
  if (typeof v.enabledAt === "number") out.enabledAt = v.enabledAt
  return out
}

/** The newest of the records wins; spoken replies are on by default. */
export function resolveEnabled(...records: readonly EnabledRecord[]): boolean {
  let best: EnabledRecord | undefined
  for (const record of records) {
    if (typeof record.enabled !== "boolean") continue
    if (!best || (record.enabledAt ?? 0) > (best.enabledAt ?? 0)) best = record
  }
  return best?.enabled ?? true
}

export function nextEnabled(command: VoiceCommand, current: boolean): boolean | undefined {
  if (command === "on") return true
  if (command === "off") return false
  if (command === "toggle") return !current
  return undefined
}
