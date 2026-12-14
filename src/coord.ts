// Cross-instance coordination through small files under os.tmpdir().
// Every plugin instance (one per location, possibly in more than one process) sees
// every server event, so each event is claimed with an exclusive create, one speaker
// at a time holds speaker.lock, and stop/toggle requests are shared via control.json.

import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SpeakerLock } from "./narrator.ts"

export interface Control {
  readonly enabled?: boolean
  readonly enabledAt?: number
  readonly stopEpoch?: number
}

export interface CoordinatorOptions {
  readonly dir?: string
  readonly now?: () => number
  /** A lock not refreshed for this long belongs to a dead speaker. */
  readonly staleLockMs?: number
  readonly log?: (message: string) => void
}

export interface Coordinator {
  readonly dir: string
  /** True for exactly one caller per key across all instances and processes. */
  claim(key: string): Promise<boolean>
  /** Delete claims older than `maxAgeMs`. */
  cleanup(maxAgeMs: number): Promise<void>
  readonly lock: SpeakerLock
  readControl(): Promise<Control>
  updateControl(patch: Control): Promise<void>
}

export function defaultDir(): string {
  return join(tmpdir(), "opencode-voice")
}

export function claimFileName(key: string): string {
  return `${key.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 150)}.claim`
}

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | undefined)?.code
}

export function createCoordinator(options: CoordinatorOptions = {}): Coordinator {
  const dir = options.dir ?? defaultDir()
  const claimsDir = join(dir, "claims")
  const lockPath = join(dir, "speaker.lock")
  const controlPath = join(dir, "control.json")
  const now = options.now ?? Date.now
  const staleMs = options.staleLockMs ?? 10_000
  const owner = randomUUID()
  let ready: Promise<boolean> | undefined
  let warned = false
  let lastRefresh = 0

  const warnOnce = (message: string) => {
    if (warned) return
    warned = true
    options.log?.(message)
  }

  const ensureDirs = (): Promise<boolean> => {
    ready ??= mkdir(claimsDir, { recursive: true }).then(
      () => true,
      (error: unknown) => {
        ready = undefined
        warnOnce(`cannot create ${claimsDir}: ${String(error)}`)
        return false
      },
    )
    return ready
  }

  const readLockOwner = async (): Promise<string | undefined> => {
    try {
      const parsed = JSON.parse(await readFile(lockPath, "utf8")) as { owner?: unknown }
      return typeof parsed.owner === "string" ? parsed.owner : undefined
    } catch {
      return undefined
    }
  }

  const tryCreateLock = async (): Promise<boolean> => {
    try {
      await writeFile(lockPath, JSON.stringify({ owner, pid: process.pid, at: now() }), { flag: "wx" })
      lastRefresh = now()
      return true
    } catch (error) {
      if (errorCode(error) === "EEXIST") return false
      throw error
    }
  }

  const readControl = async (): Promise<Control> => {
    try {
      const parsed = JSON.parse(await readFile(controlPath, "utf8")) as Record<string, unknown>
      const control: { enabled?: boolean; enabledAt?: number; stopEpoch?: number } = {}
      if (typeof parsed.enabled === "boolean") control.enabled = parsed.enabled
      if (typeof parsed.enabledAt === "number") control.enabledAt = parsed.enabledAt
      if (typeof parsed.stopEpoch === "number") control.stopEpoch = parsed.stopEpoch
      return control
    } catch {
      return {}
    }
  }

  const lock: SpeakerLock = {
    async acquire() {
      if (!(await ensureDirs())) return true
      try {
        if (await tryCreateLock()) return true
        if ((await readLockOwner()) === owner) return true
        const info = await stat(lockPath).catch(() => undefined)
        if (!info) return await tryCreateLock()
        if (now() - info.mtimeMs <= staleMs) return false
        // Stale: move it aside atomically so only one instance takes over.
        try {
          await rename(lockPath, join(dir, `speaker.lock.stale-${owner}`))
          await unlink(join(dir, `speaker.lock.stale-${owner}`)).catch(() => {})
        } catch {
          return false
        }
        return await tryCreateLock()
      } catch (error) {
        warnOnce(`speaker lock unavailable, speaking without it: ${String(error)}`)
        return true
      }
    },
    async refresh() {
      if (now() - lastRefresh < 2_000) return true
      lastRefresh = now()
      // Only touch a lock we still own: after a stale takeover the file belongs to another instance.
      const holder = await readLockOwner().catch(() => undefined)
      if (holder !== undefined && holder !== owner) return false
      const at = new Date(now())
      await utimes(lockPath, at, at).catch(() => {})
      return true
    },
    async release() {
      if ((await readLockOwner()) === owner) await unlink(lockPath).catch(() => {})
    },
  }

  return {
    dir,
    lock,
    async claim(key) {
      if (!(await ensureDirs())) return true
      try {
        await writeFile(join(claimsDir, claimFileName(key)), String(now()), { flag: "wx" })
        return true
      } catch (error) {
        if (errorCode(error) === "EEXIST") return false
        // Fail open: speaking twice is better than never speaking.
        warnOnce(`claim failed, speaking without dedupe: ${String(error)}`)
        return true
      }
    },
    async cleanup(maxAgeMs) {
      let names: string[]
      try {
        names = await readdir(claimsDir)
      } catch {
        return
      }
      const cutoff = now() - maxAgeMs
      for (const name of names) {
        const path = join(claimsDir, name)
        const info = await stat(path).catch(() => undefined)
        if (info && info.mtimeMs < cutoff) await unlink(path).catch(() => {})
      }
    },
    readControl,
    async updateControl(patch) {
      if (!(await ensureDirs())) return
      const current = await readControl()
      const next: Control = {
        ...current,
        ...patch,
        stopEpoch: Math.max(current.stopEpoch ?? 0, patch.stopEpoch ?? 0) || undefined,
      }
      const temp = join(dir, `control.${owner}.tmp`)
      try {
        await writeFile(temp, JSON.stringify(next))
        await rename(temp, controlPath)
      } catch {
        await unlink(temp).catch(() => {})
        await writeFile(controlPath, JSON.stringify(next)).catch(() => {})
      }
    },
  }
}
