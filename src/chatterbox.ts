// Speech through the local Chatterbox voice server: POST the text to 127.0.0.1, write the
// WAV to a temp file, play it in a hidden Windows PowerShell child with
// System.Media.SoundPlayer.PlaySync(), then delete the file. stop() aborts the request
// and kills the player, so speech can be cut off while it is still being generated.
// Whenever nothing has started playing yet (server not ready or failing, the WAV cannot
// be written, the player cannot start or fails before it plays), the line is spoken by
// the fallback (the Windows voice) instead - unless the line was stopped. The player
// prints PLAYING_MARKER just before PlaySync() and exits PLAYER_REFUSED when PlaySync()
// rejects the audio, so a failure after sound has started never repeats the line.

import { randomUUID } from "node:crypto"
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { SpeechHandle } from "./narrator.ts"
import type { Engine } from "./options.ts"
import { serverUrl, TOKEN_HEADER, type FetchFn } from "./server.ts"
import type { ChildLike, SpawnFn } from "./speaker.ts"
import { withoutTags } from "./text.ts"

const WAV_PREFIX = "speech-"
export const PLAYING_MARKER = "opencode-voice:playing"

/**
 * Exit code of the player when PlaySync() threw. For a file path, SoundPlayer checks the
 * WAV header inside PlaySync() before any sound is made, and does not throw once playing
 * has begun, so this code means nothing was heard.
 */
export const PLAYER_REFUSED = 3

// The file path comes in through an environment variable; nothing is read from stdin.
export const PLAY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$path = $env:OPENCODE_VOICE_WAV",
  "if (-not $path -or -not (Test-Path -LiteralPath $path)) { exit 2 }",
  "$player = New-Object System.Media.SoundPlayer $path",
  "try {",
  "  $player.Load()",
  `  [Console]::Out.WriteLine('${PLAYING_MARKER}')`,
  "  [Console]::Out.Flush()",
  `  try { $player.PlaySync() } catch { exit ${PLAYER_REFUSED} }`,
  "} finally { $player.Dispose() }",
].join("\n")

export function playArgs(): string[] {
  return ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "Bypass", "-Command", PLAY_SCRIPT]
}

export interface ChatterboxOptions {
  readonly port: number
  /** Loudness target sent with each line; the server uses its own default when omitted. */
  readonly targetLufs?: number
  /** The server's token (from its token file), sent with /speak when there is one. */
  readonly token?: () => Promise<string | undefined>
  /** Folder for the temporary WAV files (%TEMP%\opencode-voice). */
  readonly dir: string
  readonly fetch: FetchFn
  readonly spawn: SpawnFn
  /** True when the server answers and is warm. Should never throw. */
  readonly isReady: () => Promise<boolean>
  /** Speaks the line some other way when Chatterbox cannot. */
  readonly fallback: (text: string) => SpeechHandle
  /** Called whenever the server could not be used, so a start gets under way. */
  readonly onUnavailable?: () => void
  /** Upper bound for one /speak request (generation included). */
  readonly timeoutMs?: number
  readonly command?: string
  readonly env?: Record<string, string | undefined>
  readonly log?: (message: string) => void
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown; cause?: { code?: unknown } }).cause?.code ?? (error as { code?: unknown }).code
    return typeof code === "string" ? `${error.name} ${code}` : `${error.name}: ${error.message}`
  }
  return String(error)
}

export function createChatterboxSpeaker(options: ChatterboxOptions): (text: string) => SpeechHandle {
  const timeoutMs = options.timeoutMs ?? 30_000
  const log = options.log ?? (() => {})

  return (text: string): SpeechHandle => {
    const controller = new AbortController()
    let stopped = false
    let child: ChildLike | undefined
    let inner: SpeechHandle | undefined

    /** Speak the line with the fallback unless it was stopped. `serverProblem` also asks for a server start. */
    const useFallback = async (reason: string, serverProblem = true) => {
      log(`chatterbox not used (${reason}); speaking with the Windows voice`)
      if (serverProblem) {
        try {
          options.onUnavailable?.()
        } catch {
          // Never let a start request break speech.
        }
      }
      if (stopped) return
      inner = options.fallback(text)
      await inner.done
    }

    /** "played" once the player got as far as playing (or finished cleanly); "not started" when nothing was heard. */
    const play = (path: string) =>
      new Promise<"played" | "not started">((resolve) => {
        let started = false
        let output = ""
        let settled = false
        const finish = (outcome: "played" | "not started") => {
          if (settled) return
          settled = true
          resolve(outcome)
        }
        try {
          child = options.spawn(options.command ?? "powershell.exe", playArgs(), {
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
            env: { ...(options.env ?? {}), OPENCODE_VOICE_WAV: path },
          })
          child.stdout?.on("data", (chunk) => {
            if (started) return
            output = (output + String(chunk)).slice(-256)
            started = output.includes(PLAYING_MARKER)
          })
          child.stdout?.on("error", () => {})
          // close, not exit: it comes after stdout has been read, so the marker is never missed.
          child.on("close", (code) => {
            if (code === 0 || (started && code !== PLAYER_REFUSED)) return finish("played")
            log(`audio player exited with code ${code} before playing`)
            finish("not started")
          })
          child.on("error", (error) => {
            log(`audio player error: ${error.message}`)
            finish(started ? "played" : "not started")
          })
          child.stdin?.on("error", () => {})
          child.stdin?.end("")
          if (stopped) child.kill()
        } catch (error) {
          log(`could not start the audio player: ${describe(error)}`)
          finish("not started")
        }
      })

    const run = async () => {
      if (!(await options.isReady().catch(() => false))) return useFallback("server not ready")
      if (stopped) return
      const token = options.token ? await options.token().catch(() => undefined) : undefined
      if (stopped) return
      let wav: Buffer
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await options.fetch(serverUrl(options.port, "/speak"), {
          method: "POST",
          headers: token ? { "content-type": "application/json", [TOKEN_HEADER]: token } : { "content-type": "application/json" },
          body: JSON.stringify(options.targetLufs === undefined ? { text } : { text, lufs: options.targetLufs }),
          signal: controller.signal,
        })
        if (!response.ok) return await useFallback(`server answered ${response.status}`)
        wav = Buffer.from(await response.arrayBuffer())
      } catch (error) {
        if (stopped) return
        return await useFallback(controller.signal.aborted ? `no audio after ${timeoutMs} ms` : describe(error))
      } finally {
        clearTimeout(timer)
      }
      if (stopped) return
      if (wav.length < 44) return useFallback("empty audio")
      const path = join(options.dir, `${WAV_PREFIX}${randomUUID()}.wav`)
      try {
        try {
          await mkdir(options.dir, { recursive: true })
          await writeFile(path, wav)
        } catch (error) {
          return await useFallback(`could not write the audio file: ${describe(error)}`, false)
        }
        if (stopped) return
        if ((await play(path)) === "not started") await useFallback("the audio player did not play", false)
      } finally {
        await unlink(path).catch(() => {})
      }
    }

    const done = run().catch((error: unknown) => log(`chatterbox speech failed: ${describe(error)}`))

    return {
      done,
      stop() {
        if (stopped) return
        stopped = true
        controller.abort()
        try {
          child?.kill()
        } catch {
          // Already gone.
        }
        inner?.stop()
      },
    }
  }
}

/** Delete WAVs left behind by a crashed or killed instance. Never throws. */
export async function cleanupWavs(dir: string, maxAgeMs: number, now: number = Date.now()): Promise<void> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(WAV_PREFIX) || !name.endsWith(".wav")) continue
    const path = join(dir, name)
    const info = await stat(path).catch(() => undefined)
    if (info && now - info.mtimeMs > maxAgeMs) await unlink(path).catch(() => {})
  }
}

export interface EngineSpeakerOptions {
  readonly engine: Engine
  readonly windows: (text: string) => SpeechHandle
  /** Builds the Chatterbox speaker around the given fallback. Only used for the chatterbox engine. */
  readonly chatterbox?: (fallback: (text: string) => SpeechHandle) => (text: string) => SpeechHandle
}

/** Chatterbox when the engine is chatterbox (it falls back to Windows on its own); tags never reach the Windows voice. */
export function createEngineSpeaker(options: EngineSpeakerOptions): (text: string) => SpeechHandle {
  const windows = (text: string) => options.windows(withoutTags(text))
  if (options.engine !== "chatterbox" || !options.chatterbox) return windows
  return options.chatterbox(windows)
}
