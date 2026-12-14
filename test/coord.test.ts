import { strict as assert } from "node:assert"
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { claimFileName, createCoordinator } from "../src/coord.ts"

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-voice-test-"))
  dirs.push(dir)
  return dir
}
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

test("each event key is claimed exactly once across instances", async () => {
  const dir = await tempDir()
  const a = createCoordinator({ dir })
  const b = createCoordinator({ dir })
  const results = await Promise.all([a.claim("evt:1"), b.claim("evt:1"), a.claim("evt:1"), b.claim("evt:1")])
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(await b.claim("evt:2"), true)
})

test("claim file names are filesystem safe", () => {
  assert.equal(claimFileName("session.execution.succeeded-ab/c:d"), "session.execution.succeeded-ab_c_d.claim")
})

test("cleanup removes only old claims", async () => {
  const dir = await tempDir()
  const c = createCoordinator({ dir })
  await c.claim("old")
  await c.claim("new")
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(join(dir, "claims", claimFileName("old")), old, old)
  await c.cleanup(60 * 60 * 1000)
  assert.deepEqual(await readdir(join(dir, "claims")), [claimFileName("new")])
  assert.equal(await c.claim("old"), true)
})

test("only one instance holds the speaker lock at a time", async () => {
  const dir = await tempDir()
  const a = createCoordinator({ dir })
  const b = createCoordinator({ dir })
  assert.equal(await a.lock.acquire(), true)
  assert.equal(await b.lock.acquire(), false)
  await b.lock.release()
  assert.equal(await b.lock.acquire(), false)
  await a.lock.release()
  assert.equal(await b.lock.acquire(), true)
  await b.lock.release()
})

test("a stale lock from a dead speaker is taken over", async () => {
  const dir = await tempDir()
  const a = createCoordinator({ dir, staleLockMs: 1_000 })
  const b = createCoordinator({ dir, staleLockMs: 1_000 })
  assert.equal(await a.lock.acquire(), true)
  const old = new Date(Date.now() - 5_000)
  await utimes(join(dir, "speaker.lock"), old, old)
  assert.equal(await b.lock.acquire(), true)
  await a.lock.release()
  assert.equal(await a.lock.acquire(), false)
  await b.lock.release()
})

test("control holds the newest stop epoch and the toggle state", async () => {
  const dir = await tempDir()
  const a = createCoordinator({ dir })
  const b = createCoordinator({ dir })
  assert.deepEqual(await a.readControl(), {})
  await a.updateControl({ stopEpoch: 100 })
  await b.updateControl({ stopEpoch: 50 })
  await b.updateControl({ enabled: false, enabledAt: 7 })
  assert.deepEqual(await a.readControl(), { stopEpoch: 100, enabled: false, enabledAt: 7 })
})
