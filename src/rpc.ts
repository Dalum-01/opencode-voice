// The RPC between the Voice settings page / composer pill (the GUI) and the server part.
// The GUI imports this file, so it may only import @opencode/plugin/rpc and ./choices.ts.

import { Rpc } from "@opencode/plugin/rpc"
import { ENGINES, INTENSITIES, PERSONA_MAX, PERSONALITIES, REPLY_FOLDERS_MAX, SUMMARY_LENGTHS } from "./choices.ts"
import type { Engine, Intensity, Personality, SummaryLength } from "./choices.ts"

/** The settings the page shows and edits (see SettingsView in settings.ts). */
export interface VoiceSettingsWire {
  readonly enabled: boolean
  readonly personality: Personality
  readonly intensity: Intensity
  readonly flirty: boolean
  readonly summaryLength: SummaryLength
  readonly speakReplies: boolean
  readonly speakPermissions: boolean
  readonly speakFailures: boolean
  readonly speakQuestions: boolean
  readonly replyFolders: readonly string[]
  readonly persona: string
  readonly engine: Engine
  readonly turboVoice: string
  readonly volume: number
  readonly idleMinutes: number
}

export interface VoiceSnapshot {
  readonly settings: VoiceSettingsWire
  /** "built-in" plus the WAV files in server/voices, without the extension. */
  readonly voices: readonly string[]
}

export interface VoiceStatus {
  /** "not used" with the Windows engine. */
  readonly server: "stopped" | "starting" | "ready" | "not used"
  /** The voice the running server speaks with. */
  readonly voice?: string
  /** The voice it was started with, when that differs (for example a file it could not use). */
  readonly requestedVoice?: string
  /** GPU memory torch has allocated in the server, in MiB. */
  readonly gpuMemoryMB?: number
}

export interface TestResult {
  readonly spoken: boolean
  readonly message: string
}

const settingsProperties = {
  enabled: { type: "boolean" },
  personality: { type: "string", enum: [...PERSONALITIES] },
  intensity: { type: "string", enum: [...INTENSITIES] },
  flirty: { type: "boolean" },
  summaryLength: { type: "string", enum: [...SUMMARY_LENGTHS] },
  speakReplies: { type: "boolean" },
  speakPermissions: { type: "boolean" },
  speakFailures: { type: "boolean" },
  speakQuestions: { type: "boolean" },
  replyFolders: { type: "array", items: { type: "string", minLength: 1 }, maxItems: REPLY_FOLDERS_MAX },
  // Cleaned and checked again on the server (see parsePersona in options.ts).
  persona: { type: "string", maxLength: PERSONA_MAX },
  engine: { type: "string", enum: [...ENGINES] },
  // The name is validated again on the server (plain file name inside server/voices).
  turboVoice: { type: "string", minLength: 1, maxLength: 68 },
  volume: { type: "number", minimum: 1, maximum: 100 },
  idleMinutes: { type: "number", minimum: 1, maximum: 1440 },
}

const settingsSchema = {
  type: "object",
  properties: settingsProperties,
  required: Object.keys(settingsProperties),
  additionalProperties: false,
}

const empty = { type: "object", additionalProperties: false }

export const VoiceRpc = Rpc.define({
  id: "opencode-voice",
  methods: {
    /** The settings in effect and the Turbo voices to choose from. */
    get: {
      input: empty,
      output: {
        type: "object",
        properties: { settings: settingsSchema, voices: { type: "array", items: { type: "string" } } },
        required: ["settings", "voices"],
        additionalProperties: false,
      },
    },
    /** Save some settings; every plugin instance picks them up before its next line. */
    set: {
      input: {
        type: "object",
        properties: { patch: { type: "object", properties: settingsProperties, additionalProperties: false } },
        required: ["patch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { settings: settingsSchema },
        required: ["settings"],
        additionalProperties: false,
      },
    },
    /** The voice server's state. */
    status: {
      input: empty,
      output: {
        type: "object",
        properties: {
          server: { type: "string", enum: ["stopped", "starting", "ready", "not used"] },
          voice: { type: "string" },
          requestedVoice: { type: "string" },
          gpuMemoryMB: { type: "number" },
        },
        required: ["server"],
        additionalProperties: false,
      },
    },
    /** Stop speaking and drop queued lines; the on/off setting stays. */
    stop: { input: empty, output: empty },
    /** Speak one sample line with the current settings, through the normal narrator. */
    test: {
      input: empty,
      output: {
        type: "object",
        properties: { spoken: { type: "boolean" }, message: { type: "string" } },
        required: ["spoken", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    /** Settings changed (page, pill or /voice); read them again with `get`. */
    changed: { schema: { type: "object", additionalProperties: false } },
  },
})
