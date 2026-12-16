import { strict as assert } from "node:assert"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { parseOptions } from "../src/options.ts"
import { serverStatus } from "../src/server.ts"
import {
  applyPatch,
  createSettingsStore,
  listTurboVoices,
  resolveSettings,
  RUNTIME_KEYS,
  settingsPath,
  settingsView,
} from "../src/settings.ts"
import { failureLine } from "../src/text.ts"

const dirs: string[] = []
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-voice-settings-"))
  dirs.push(dir)
  return dir
}

test("settingsPath is under LOCALAPPDATA, not TEMP", () => {
  assert.equal(
    settingsPath({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }),
    join("C:\\Users\\me\\AppData\\Local", "opencode-voice", "settings.json"),
  )
  assert.match(settingsPath({}), /AppData[\\/]Local[\\/]opencode-voice[\\/]settings\.json$/)
})

test("precedence: settings file, then plugin options, then defaults", () => {
  const base = parseOptions({ personality: "plain", volume: 70, engine: "chatterbox" })
  const s = resolveSettings({ personality: "roast", volume: "very loud", serverPort: 1, uvPath: "evil.exe" }, base)
  assert.equal(s.personality, "roast") // file
  assert.equal(s.volume, 70) // invalid in the file: the plugin option
  assert.equal(s.engine, "chatterbox") // only in the plugin options
  assert.equal(s.intensity, "medium") // default
  // The file cannot change paths or ports.
  assert.equal(s.serverPort, 47811)
  assert.equal(s.uvPath, "uv")
  assert.equal(s.enabled, true)
})

test("on/off: the file wins; the old saved state only counts while the file has none", () => {
  const base = parseOptions({})
  assert.equal(resolveSettings({}, base, false).enabled, false)
  assert.equal(resolveSettings({ enabled: true }, base, false).enabled, true)
  assert.equal(resolveSettings({ enabled: false }, base, true).enabled, false)
  assert.equal(resolveSettings({}, base).enabled, true)
})

test("applyPatch validates each key, keeps the rest, ignores non-runtime keys and stamps enabledAt", () => {
  const base = parseOptions({ volume: 40 })
  const next = applyPatch({ personality: "plain", junk: 1 }, { volume: 500, turboVoice: "../../x", serverDir: "D:\\", enabled: false }, base, 1234)
  assert.equal(next.personality, "plain")
  assert.equal(next.volume, 100) // clamped
  assert.equal(next.turboVoice, undefined) // invalid: not stored, so opencode.jsonc still decides
  assert.equal(next.serverDir, undefined)
  // A key already in the file is replaced even by the value the options would give.
  const back = applyPatch({ personality: "plain" }, { personality: "playful", volume: 40 }, base, 1)
  assert.equal(back.personality, "playful")
  assert.equal(back.volume, undefined) // same as the plugin option: not pinned
  assert.equal(next.junk, undefined)
  assert.equal(next.enabled, false)
  assert.equal(next.enabledAt, 1234)
  assert.equal(next.version, 1)
})

test("flirty is a runtime setting: shown, patched, validated and persisted", async () => {
  assert.ok((RUNTIME_KEYS as readonly string[]).includes("flirty"))
  const base = parseOptions({})
  assert.equal(settingsView(resolveSettings({}, base)).flirty, false)
  assert.equal(resolveSettings({ flirty: true }, base).flirty, true)
  assert.equal(resolveSettings({ flirty: "yes" }, parseOptions({ flirty: true })).flirty, true) // invalid: the plugin option
  assert.equal(applyPatch({}, { flirty: true }, base, 1).flirty, true)
  assert.equal(applyPatch({}, { flirty: false }, base, 1).flirty, undefined) // same as in effect: not pinned
  assert.equal(applyPatch({}, { flirty: "on" }, base, 1).flirty, undefined)

  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  const store = createSettingsStore({ path, base })
  assert.equal((await store.update({ flirty: true })).flirty, true)
  assert.equal((JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>).flirty, true)
  assert.equal((await createSettingsStore({ path, base }).read()).flirty, true)
})

test("replyFolders is a runtime setting: shown, patched, validated and persisted", async () => {
  assert.ok((RUNTIME_KEYS as readonly string[]).includes("replyFolders"))
  const base = parseOptions({})
  assert.deepEqual(settingsView(resolveSettings({}, base)).replyFolders, [])
  assert.deepEqual(resolveSettings({ replyFolders: ["C:\\work\\app"] }, base).replyFolders, ["C:\\work\\app"])
  const pinned = parseOptions({ replyFolders: ["C:\\work\\app"] })
  assert.deepEqual(resolveSettings({ replyFolders: "x" }, pinned).replyFolders, ["C:\\work\\app"]) // invalid: the plugin option
  assert.deepEqual(applyPatch({}, { replyFolders: ["C:\\work\\app"] }, base, 1).replyFolders, ["C:\\work\\app"])
  assert.equal(applyPatch({}, { replyFolders: [] }, base, 1).replyFolders, undefined) // same as in effect: not pinned
  assert.equal(applyPatch({}, { replyFolders: ["C:\\work\\app"] }, pinned, 1).replyFolders, undefined) // equal list, new array
  assert.equal(applyPatch({}, { replyFolders: [3] }, base, 1).replyFolders, undefined)

  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  const store = createSettingsStore({ path, base })
  assert.deepEqual((await store.update({ replyFolders: ["C:\\work\\app"] })).replyFolders, ["C:\\work\\app"])
  assert.deepEqual((JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>).replyFolders, ["C:\\work\\app"])
  assert.deepEqual((await createSettingsStore({ path, base }).read()).replyFolders, ["C:\\work\\app"])
})

test("persona is a runtime setting: shown, patched, validated and persisted", async () => {
  assert.ok((RUNTIME_KEYS as readonly string[]).includes("persona"))
  const base = parseOptions({})
  const engineer = "a cheerful ship's engineer"
  assert.equal(settingsView(resolveSettings({}, base)).persona, "")
  assert.equal(resolveSettings({ persona: engineer }, base).persona, engineer)
  assert.equal(resolveSettings({ persona: 5 }, parseOptions({ persona: engineer })).persona, engineer) // invalid: the plugin option
  assert.equal(applyPatch({}, { persona: ` ${engineer}\n` }, base, 1).persona, engineer)
  assert.equal(applyPatch({}, { persona: "" }, base, 1).persona, undefined) // same as in effect: not pinned
  assert.equal(applyPatch({}, { persona: "x".repeat(401) }, base, 1).persona, undefined)

  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  const store = createSettingsStore({ path, base })
  assert.equal((await store.update({ persona: engineer })).persona, engineer)
  assert.equal((JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>).persona, engineer)
  assert.equal((await createSettingsStore({ path, base }).read()).persona, engineer)
})

test("a change written by one instance is seen by another before its next line", async () => {
  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  const base = parseOptions({ personality: "roast" })
  const first = createSettingsStore({ path, base })
  const second = createSettingsStore({ path, base })

  // Instance one has read (and cached) the settings and speaks a roast line.
  const before = await first.read()
  assert.equal(before.personality, "roast")
  assert.match(failureLine(undefined, before.personality, () => 0), /^The run failed\. Shocking, I know\.$/)

  // Instance two saves a change from the settings page.
  await second.update({ personality: "plain", speakFailures: false, volume: 20 })

  // Instance one's next line uses it: it reads the settings again right before speaking.
  const next = await first.read()
  assert.equal(next.personality, "plain")
  assert.equal(next.speakFailures, false)
  assert.equal(next.volume, 20)
  assert.equal(failureLine(undefined, next.personality, () => 0), "The run failed.")

  // Back-to-back writes of the same size are still seen (the rename gives the file a new id).
  await second.update({ volume: 30 })
  assert.equal((await first.read()).volume, 30)
  await second.update({ volume: 40 })
  assert.equal((await first.read()).volume, 40)

  // /voice off in one instance turns it off for the other.
  await first.update({ enabled: false })
  assert.equal((await second.read()).enabled, false)

  // Only the settings file is left: the temp files were renamed over it.
  assert.deepEqual(await readdir(join(dir, "opencode-voice")), ["settings.json"])
  const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  assert.equal(saved.personality, "plain")
  assert.equal(saved.enabled, false)
})

test("simultaneous updates from two instances both survive", async () => {
  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  const base = parseOptions({})
  const first = createSettingsStore({ path, base })
  const second = createSettingsStore({ path, base })
  for (let round = 0; round < 10; round++) {
    await Promise.all([
      first.update({ volume: 20 + round }),
      second.update({ personality: round % 2 ? "plain" : "roast" }),
    ])
    const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    assert.equal(saved.volume, 20 + round, `round ${round}: volume lost`)
    assert.equal(saved.personality, round % 2 ? "plain" : "roast", `round ${round}: personality lost`)
  }
  // No lock or temp file is left behind.
  assert.deepEqual(await readdir(join(dir, "opencode-voice")), ["settings.json"])
})

test("a stale lock left by a crashed writer does not block saving", async () => {
  const dir = await tempDir()
  const path = join(dir, "opencode-voice", "settings.json")
  await mkdir(join(dir, "opencode-voice"), { recursive: true })
  await writeFile(`${path}.lock`, "12345")
  const { utimes } = await import("node:fs/promises")
  const old = new Date(Date.now() - 60_000)
  await utimes(`${path}.lock`, old, old)
  const store = createSettingsStore({ path, base: parseOptions({}) })
  await store.update({ volume: 33 })
  assert.equal((await store.read()).volume, 33)
  assert.deepEqual(await readdir(join(dir, "opencode-voice")), ["settings.json"])
})

test("the old on/off state is read once and only while the file has none", async () => {
  const dir = await tempDir()
  const path = join(dir, "settings.json")
  let calls = 0
  const store = createSettingsStore({
    path,
    base: parseOptions({}),
    legacyEnabled: async () => {
      calls++
      return false
    },
  })
  assert.equal((await store.read()).enabled, false)
  assert.equal((await store.update({ volume: 10 })).enabled, false)
  assert.equal((await store.read()).enabled, false)
  assert.equal(calls, 1)
  assert.equal((await store.update({ enabled: true })).enabled, true)
  assert.equal((await store.read()).enabled, true)
})

test("a broken settings file falls back to the plugin options and is logged once", async () => {
  const dir = await tempDir()
  const path = join(dir, "settings.json")
  await writeFile(path, "{ not json")
  const messages: string[] = []
  const store = createSettingsStore({ path, base: parseOptions({ personality: "plain" }), log: (m) => messages.push(m) })
  assert.equal((await store.read()).personality, "plain")
  await writeFile(path, "[1, 2]")
  assert.equal((await store.read()).personality, "plain")
  assert.equal(messages.length, 1)
  // Saving replaces it with a good file.
  assert.equal((await store.update({ personality: "playful" })).personality, "playful")
  assert.equal((await store.read()).personality, "playful")
})

test("settingsView has exactly the runtime keys and enabled", () => {
  const view = settingsView(resolveSettings({}, parseOptions({})))
  assert.deepEqual(Object.keys(view).sort(), [...RUNTIME_KEYS, "enabled"].sort())
})

test("listTurboVoices lists built-in and plain WAV names only", async () => {
  const dir = await tempDir()
  await mkdir(join(dir, "voices"))
  for (const name of ["robot.wav", "Narrator.WAV", "notes.txt", ".hidden.wav", "bad.name.wav", "built-in.wav"]) {
    await writeFile(join(dir, "voices", name), "")
  }
  assert.deepEqual(await listTurboVoices(dir), ["built-in", "Narrator", "robot"])
  assert.deepEqual(await listTurboVoices(join(dir, "missing")), ["built-in"])
})

test("listTurboVoices offers only built-in when the voices folder has no WAVs", async () => {
  const dir = await tempDir()
  await mkdir(join(dir, "voices"))
  await writeFile(join(dir, "voices", ".gitkeep"), "")
  assert.deepEqual(await listTurboVoices(dir), ["built-in"])
})

test("serverStatus: stopped, starting, ready with voice and GPU memory", () => {
  assert.deepEqual(serverStatus(undefined), { server: "stopped" })
  assert.deepEqual(serverStatus({ ready: false }), { server: "starting" })
  assert.deepEqual(serverStatus({ ready: true, voice: "narrator", requestedVoice: "narrator", gpuMemoryMB: 3100 }), {
    server: "ready",
    voice: "narrator",
    gpuMemoryMB: 3100,
  })
  assert.deepEqual(serverStatus({ ready: true, voice: "built-in", requestedVoice: "narrator" }), {
    server: "ready",
    voice: "built-in",
    requestedVoice: "narrator",
  })
})
