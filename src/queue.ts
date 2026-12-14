// Ordered utterance queue. A new utterance for a key (session) replaces the
// not-yet-spoken one for that key, keeping the original position.

export interface Utterance {
  /** Grouping key, normally the session ID. */
  readonly key: string
  readonly text: string
  /** Local time (ms) the triggering event was received; stop requests after this drop it. */
  readonly since: number
}

export class UtteranceQueue {
  #items: Utterance[] = []

  get size(): number {
    return this.#items.length
  }

  push(item: Utterance): void {
    const index = this.#items.findIndex((existing) => existing.key === item.key)
    if (index >= 0) this.#items[index] = item
    else this.#items.push(item)
  }

  shift(): Utterance | undefined {
    return this.#items.shift()
  }

  clear(): void {
    this.#items = []
  }

  /** Drop everything whose triggering event happened at or before `epoch`. */
  dropUpTo(epoch: number): void {
    this.#items = this.#items.filter((item) => item.since > epoch)
  }

  peekAll(): readonly Utterance[] {
    return [...this.#items]
  }
}
