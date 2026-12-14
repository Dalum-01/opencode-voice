// Windows speech through System.Speech in a hidden Windows PowerShell child process.
// The text goes over stdin as base64 (never on the command line); voice and rate go
// through environment variables. Stopping speech kills the child process.

import type { SpeechHandle } from "./narrator.ts"

/** The subset of a ChildProcess the speaker uses. */
export interface ChildLike {
  readonly stdin: { end(chunk: string): void; on(event: "error", listener: (error: Error) => void): unknown } | null
  /** Only there when stdout is piped. */
  readonly stdout?: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown
    on(event: "error", listener: (error: Error) => void): unknown
  } | null
  on(event: "exit", listener: (code: number | null) => void): unknown
  /** After exit, once stdout is drained. */
  on(event: "close", listener: (code: number | null) => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  kill(): boolean
}

export interface SpawnOptions {
  readonly windowsHide: boolean
  readonly stdio: ["pipe", "ignore" | "pipe", "ignore"]
  readonly env: Record<string, string | undefined>
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildLike

export interface SpeakerOptions {
  readonly voice: string
  /** -10..10, clamped. */
  readonly rate: number
  readonly command?: string
  readonly env?: Record<string, string | undefined>
  readonly log?: (message: string) => void
}

// The voice is selected only if installed; otherwise the default voice is kept.
export const SPEAK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Speech",
  "$raw = [Console]::In.ReadToEnd().Trim()",
  "if (-not $raw) { exit 0 }",
  "$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($raw))",
  "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
  "try {",
  "  $wanted = $env:OPENCODE_VOICE_NAME",
  "  if ($wanted) {",
  "    $match = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -eq $wanted } | Select-Object -First 1",
  "    if ($match) { $synth.SelectVoice($wanted) }",
  "  }",
  "  $rate = 0",
  "  if ([int]::TryParse($env:OPENCODE_VOICE_RATE, [ref]$rate)) { $synth.Rate = [Math]::Max(-10, [Math]::Min(10, $rate)) }",
  "  $synth.SetOutputToDefaultAudioDevice()",
  "  $synth.Speak($text)",
  "} finally { $synth.Dispose() }",
].join("\n")

export function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 0
  return Math.max(-10, Math.min(10, Math.round(rate)))
}

export function speechArgs(): string[] {
  return ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "Bypass", "-Command", SPEAK_SCRIPT]
}

export function createSpeaker(spawn: SpawnFn, options: SpeakerOptions): (text: string) => SpeechHandle {
  return (text: string): SpeechHandle => {
    let child: ChildLike | undefined
    let settled = false
    let resolveDone: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const finish = () => {
      if (settled) return
      settled = true
      resolveDone()
    }
    try {
      child = spawn(options.command ?? "powershell.exe", speechArgs(), {
        windowsHide: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: {
          ...(options.env ?? {}),
          OPENCODE_VOICE_NAME: options.voice,
          OPENCODE_VOICE_RATE: String(clampRate(options.rate)),
        },
      })
      child.on("exit", () => finish())
      child.on("error", (error) => {
        options.log?.(`speech process error: ${error.message}`)
        finish()
      })
      child.stdin?.on("error", () => {})
      child.stdin?.end(Buffer.from(text, "utf8").toString("base64"))
    } catch (error) {
      options.log?.(`could not start speech: ${error instanceof Error ? error.message : String(error)}`)
      finish()
    }
    return {
      done,
      stop() {
        if (settled || !child) return
        try {
          child.kill()
        } catch {
          // Already gone.
        }
      },
    }
  }
}
