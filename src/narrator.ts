// Plays queued utterances one at a time and interrupts them when asked.
// Everything with side effects (speech, Hex, locks, shared stop requests) is injected,
// so the behaviour can be tested with fakes and without sound.

import { UtteranceQueue, type Utterance } from "./queue.ts"

export interface SpeechHandle {
  /** Resolves when speech ends, whether it finished or was stopped. */
  readonly done: Promise<void>
  stop(): void
}

export interface SpeakerLock {
  /** Try once to become the only speaker on this machine. */
  acquire(): Promise<boolean>
  /**
   * Called periodically while speaking so the lock does not look stale.
   * Returns false when another instance has taken the lock over; the caller must stop speaking.
   */
  refresh(): Promise<boolean>
  release(): Promise<void>
}

export interface NarratorDeps {
  speak(text: string): SpeechHandle
  /** True while the user is dictating (Hex is recording). Should never throw; errors count as false. */
  userIsTalking(): Promise<boolean>
  /** Latest stop request from any instance, as a local ms timestamp (0 if none). */
  stopEpoch(): Promise<number>
  /** Re-read on every utterance because other instances can change it. */
  isEnabled(): Promise<boolean>
  lock: SpeakerLock
  pollMs?: number
  log?(message: string): void
}

interface Current {
  readonly item: Utterance
  handle: SpeechHandle | undefined
  cancelled: boolean
}

interface Sleeper {
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: () => void
}

async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn()
  } catch {
    return fallback
  }
}

export class Narrator {
  readonly #deps: NarratorDeps
  readonly #poll: number
  readonly #queue = new UtteranceQueue()
  readonly #sleepers = new Set<Sleeper>()
  #current: Current | undefined
  #running = false
  #disposed = false
  #localStopEpoch = 0

  constructor(deps: NarratorDeps) {
    this.#deps = deps
    this.#poll = deps.pollMs ?? 200
  }

  get speaking(): boolean {
    return this.#current?.handle !== undefined
  }

  get pending(): readonly Utterance[] {
    return this.#queue.peekAll()
  }

  enqueue(item: Utterance): void {
    if (this.#disposed) return
    const current = this.#current
    // Not yet audible (waiting for the speaker lock): a newer line for the same session replaces it.
    if (current && !current.handle && current.item.key === item.key) current.cancelled = true
    this.#queue.push(item)
    void this.#pump()
  }

  /** Stop current playback and drop everything queued up to `epoch`. */
  stop(epoch: number = Date.now()): void {
    this.#localStopEpoch = Math.max(this.#localStopEpoch, epoch)
    this.#queue.dropUpTo(this.#localStopEpoch)
    const current = this.#current
    if (current && current.item.since <= this.#localStopEpoch) {
      current.cancelled = true
      current.handle?.stop()
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#queue.clear()
    const current = this.#current
    if (current) {
      current.cancelled = true
      current.handle?.stop()
    }
    for (const sleeper of this.#sleepers) {
      clearTimeout(sleeper.timer)
      sleeper.resolve()
    }
    this.#sleepers.clear()
  }

  /** Resolves when the queue has drained (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.#running) await this.#sleep(5)
  }

  #sleep(ms: number): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    return new Promise((resolve) => {
      const sleeper: Sleeper = {
        timer: setTimeout(() => {
          this.#sleepers.delete(sleeper)
          resolve()
        }, ms),
        resolve,
      }
      this.#sleepers.add(sleeper)
    })
  }

  async #pump(): Promise<void> {
    if (this.#running) return
    this.#running = true
    try {
      while (!this.#disposed) {
        const item = this.#queue.shift()
        if (!item) break
        await this.#play(item)
      }
    } catch (error) {
      this.#deps.log?.(`narrator error: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.#running = false
    }
  }

  async #stopped(item: Utterance): Promise<boolean> {
    const shared = await safe(() => this.#deps.stopEpoch(), 0)
    return Math.max(this.#localStopEpoch, shared) >= item.since
  }

  #abandoned(current: Current): boolean {
    return this.#disposed || current.cancelled
  }

  async #play(item: Utterance): Promise<void> {
    const current: Current = { item, handle: undefined, cancelled: false }
    this.#current = current
    try {
      if (!(await safe(() => this.#deps.isEnabled(), false))) return
      // Wait until no other instance is speaking.
      for (;;) {
        if (this.#abandoned(current) || (await this.#stopped(item))) return
        if (await safe(() => this.#deps.lock.acquire(), true)) break
        await this.#sleep(this.#poll)
      }
      try {
        if (this.#abandoned(current) || (await this.#stopped(item))) return
        if (!(await safe(() => this.#deps.isEnabled(), false))) return
        if (await safe(() => this.#deps.userIsTalking(), false)) return
        const handle = this.#deps.speak(item.text)
        current.handle = handle
        let finished = false
        const done = handle.done.then(
          () => {
            finished = true
          },
          () => {
            finished = true
          },
        )
        while (!finished) {
          await Promise.race([done, this.#sleep(this.#poll)])
          if (finished) break
          if (
            this.#abandoned(current) ||
            (await safe(() => this.#deps.userIsTalking(), false)) ||
            (await this.#stopped(item))
          ) {
            handle.stop()
            break
          }
          if (!(await safe(() => this.#deps.lock.refresh(), true))) {
            handle.stop()
            break
          }
        }
        await done
      } finally {
        await safe(() => this.#deps.lock.release(), undefined)
      }
    } finally {
      if (this.#current === current) this.#current = undefined
    }
  }
}
