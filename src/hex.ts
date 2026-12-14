// Read-only Hex probe: `hex status --json`, looking at capture.state.
// Only ever runs the `status` subcommand. Failures switch the probe off quietly.

/** Runs a command and resolves with stdout; rejects on failure or timeout. */
export type RunFn = (file: string, args: readonly string[]) => Promise<string>

export interface HexProbeOptions {
  readonly path: string
  readonly run: RunFn
  readonly now?: () => number
  readonly log?: (message: string) => void
  /** How long to stay quiet after an unexpected failure before trying again. */
  readonly backoffMs?: number
}

export interface HexProbe {
  /** True when Hex is capturing (not idle). False when idle or when Hex is unavailable. */
  isRecording(): Promise<boolean>
}

export function captureState(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { capture?: { state?: unknown } }
    const state = parsed?.capture?.state
    return typeof state === "string" ? state : undefined
  } catch {
    return undefined
  }
}

export function createHexProbe(options: HexProbeOptions): HexProbe {
  const now = options.now ?? Date.now
  const backoff = options.backoffMs ?? 60_000
  let disabled = !options.path
  let quietUntil = 0
  let warned = false

  const warnOnce = (message: string) => {
    if (warned) return
    warned = true
    options.log?.(message)
  }

  return {
    async isRecording() {
      if (disabled || now() < quietUntil) return false
      try {
        const stdout = await options.run(options.path, ["status", "--json"])
        const state = captureState(stdout)
        if (state === undefined) {
          quietUntil = now() + backoff
          warnOnce("hex status returned unexpected output; dictation interrupt paused")
          return false
        }
        return state !== "idle"
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        if (code === "ENOENT") {
          disabled = true
          warnOnce(`Hex not found at ${options.path}; dictation interrupt is off (Hex is optional)`)
        } else {
          quietUntil = now() + backoff
          warnOnce(`hex status failed; dictation interrupt paused (${error instanceof Error ? error.message : String(error)})`)
        }
        return false
      }
    },
  }
}
