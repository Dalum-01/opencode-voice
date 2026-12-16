import { strict as assert } from "node:assert"
import { join } from "node:path"
import { test } from "node:test"
import {
  BUILT_IN_VOICE,
  DEFAULT_OPTIONS,
  defaultHexPath,
  defaultServerDir,
  nextEnabled,
  parseModel,
  parseOptions,
  parsePersona,
  parseTurboVoice,
  parseVoiceCommand,
  readEnabledRecord,
  resolveEnabled,
  resolveTurboVoice,
  volumeToLufs,
} from "../src/options.ts"

test("turboVoice: default built-in, plain names or built-in, anything else falls back", () => {
  assert.equal(parseOptions({}).turboVoice, BUILT_IN_VOICE)
  assert.equal(parseOptions({ turboVoice: " Built-In " }).turboVoice, BUILT_IN_VOICE)
  assert.equal(parseOptions({ turboVoice: "my voice_2" }).turboVoice, "my voice_2")
  assert.equal(parseOptions({ turboVoice: "narrator.WAV" }).turboVoice, "narrator")
  const base = parseOptions({ turboVoice: "narrator" })
  for (const bad of ["../secret", "..\\secret", "a/b", "a\\b", "C:\\voices\\x", "/etc/x", ".hidden", "x.mp3", "", "   ", 3, null, "a".repeat(65)]) {
    assert.equal(parseOptions({ turboVoice: bad }).turboVoice, BUILT_IN_VOICE, String(bad))
    assert.equal(parseOptions({ turboVoice: bad }, base).turboVoice, "narrator", String(bad))
    assert.equal(parseTurboVoice(bad), undefined, String(bad))
  }
  // The Windows voice option is separate and untouched.
  assert.equal(parseOptions({ turboVoice: "built-in" }).voice, "")
})

test("resolveTurboVoice stays inside serverDir/voices", () => {
  const serverDir = "C:\\plugins\\opencode-voice\\server"
  assert.deepEqual(resolveTurboVoice(serverDir, "narrator"), {
    name: "narrator",
    path: join(serverDir, "voices", "narrator.wav"),
  })
  assert.deepEqual(resolveTurboVoice(serverDir, "built-in"), { name: BUILT_IN_VOICE })
  for (const bad of ["..", "../narrator", "..\\narrator", "voices/../../x", "C:\\x", "\\\\server\\share\\x", "a/b", ""]) {
    assert.equal(resolveTurboVoice(serverDir, bad), undefined, bad)
  }
})

test("volume: default 50, clamped to 1..100, mapped to a loudness target", () => {
  assert.equal(parseOptions({}).volume, 50)
  assert.equal(parseOptions({ volume: 250 }).volume, 100)
  assert.equal(parseOptions({ volume: 0 }).volume, 1)
  assert.equal(parseOptions({ volume: "loud" }).volume, 50)
  assert.equal(volumeToLufs(100), -16)
  assert.equal(volumeToLufs(50), -22)
  assert.equal(volumeToLufs(60), -20.4)
  assert.equal(volumeToLufs(Number.NaN), -16)
})

test("defaults: the user's default model and the system's default Windows voice", () => {
  const o = parseOptions(undefined)
  assert.equal(o.model, undefined)
  assert.equal(o.voice, "")
  assert.equal(o.rate, 1)
  assert.equal(o.shortReplyLimit, 220)
  assert.equal(o.summaryTimeoutMs, 15_000)
  assert.equal(o.hexPath, DEFAULT_OPTIONS.hexPath)
})

test("an empty Windows voice name means the system default, even over a configured one", () => {
  assert.equal(parseOptions({ voice: "" }).voice, "")
  assert.equal(parseOptions({ voice: "   " }).voice, "")
  const base = parseOptions({ voice: "Microsoft Zira Desktop" })
  assert.equal(parseOptions({ voice: "" }, base).voice, "")
  assert.equal(parseOptions({}, base).voice, "Microsoft Zira Desktop")
  assert.equal(parseOptions({ voice: 3 }, base).voice, "Microsoft Zira Desktop")
})

test("voice engine defaults: windows on 47811, playful, server folder next to src", () => {
  const o = parseOptions({})
  assert.equal(o.engine, "windows")
  assert.equal(o.serverPort, 47811)
  assert.equal(o.uvPath, "uv")
  assert.equal(o.idleMinutes, 30)
  assert.equal(o.personality, "playful")
  assert.equal(o.intensity, "medium")
  assert.equal(o.summaryLength, "short")
  assert.deepEqual([o.speakReplies, o.speakPermissions, o.speakFailures, o.speakQuestions], [true, true, true, true])
  assert.equal(o.serverDir, defaultServerDir())
  // The checkout folder name varies (dev folder, live worktree), so only check the last segment.
  assert.match(o.serverDir, /[\\/]server$/)
  assert.equal(
    defaultServerDir("file:///C:/plugins/opencode-voice/src/options.ts").replace(/\\/g, "/"),
    "C:/plugins/opencode-voice/server",
  )
})

test("voice engine options are validated", () => {
  const o = parseOptions({
    engine: " Windows ",
    serverPort: "50000",
    serverDir: " D:\\voice ",
    uvPath: "C:\\tools\\uv.exe",
    idleMinutes: 5,
    personality: "PLAIN",
  })
  assert.equal(o.engine, "windows")
  assert.equal(o.serverPort, 50000)
  assert.equal(o.serverDir, "D:\\voice")
  assert.equal(o.uvPath, "C:\\tools\\uv.exe")
  assert.equal(o.idleMinutes, 5)
  assert.equal(o.personality, "plain")
  const junk = parseOptions({ engine: "kokoro", serverPort: 80, serverDir: "", uvPath: 3, idleMinutes: 0, personality: "grumpy" })
  assert.equal(junk.engine, "windows")
  assert.equal(junk.serverPort, 1024)
  assert.equal(junk.serverDir, DEFAULT_OPTIONS.serverDir)
  assert.equal(junk.uvPath, "uv")
  assert.equal(junk.idleMinutes, 1)
  assert.equal(junk.personality, "playful")
  assert.equal(parseOptions({ engine: " Chatterbox " }).engine, "chatterbox")
})

test("personality, intensity, length and the speak switches are validated", () => {
  const o = parseOptions({
    personality: " Playful ",
    intensity: "SAVAGE",
    summaryLength: "longer",
    speakReplies: false,
    speakPermissions: false,
    speakFailures: true,
    speakQuestions: false,
  })
  assert.equal(o.personality, "playful")
  assert.equal(o.intensity, "savage")
  assert.equal(o.summaryLength, "longer")
  assert.deepEqual([o.speakReplies, o.speakPermissions, o.speakFailures, o.speakQuestions], [false, false, true, false])
  const junk = parseOptions({ intensity: "nuclear", summaryLength: 3, speakReplies: "no", speakQuestions: 0 })
  assert.equal(junk.intensity, "medium")
  assert.equal(junk.summaryLength, "short")
  assert.equal(junk.speakReplies, true)
  assert.equal(junk.speakQuestions, true)
})

test("flirty is off by default, takes booleans only and falls back to the base otherwise", () => {
  assert.equal(parseOptions({}).flirty, false)
  assert.equal(DEFAULT_OPTIONS.flirty, false)
  assert.equal(parseOptions({ flirty: true }).flirty, true)
  assert.equal(parseOptions({ flirty: false }).flirty, false)
  for (const junk of ["yes", "true", 1, 0, null, {}]) assert.equal(parseOptions({ flirty: junk }).flirty, false, String(junk))
  const base = parseOptions({ flirty: true })
  assert.equal(parseOptions({ flirty: "no" }, base).flirty, true)
  assert.equal(parseOptions({}, base).flirty, true)
  assert.equal(parseOptions({ flirty: false }, base).flirty, false)
})

test("replyFolders is empty by default and falls back to the base when invalid", () => {
  assert.deepEqual(parseOptions({}).replyFolders, [])
  assert.deepEqual(DEFAULT_OPTIONS.replyFolders, [])
  assert.deepEqual(parseOptions({ replyFolders: [" C:\\work\\app "] }).replyFolders, ["C:\\work\\app"])
  for (const junk of ["C:\\work\\app", 1, null, {}, [""], ["ok", 2]]) {
    assert.deepEqual(parseOptions({ replyFolders: junk }).replyFolders, [], JSON.stringify(junk))
  }
  const base = parseOptions({ replyFolders: ["C:\\work\\app"] })
  assert.deepEqual(parseOptions({ replyFolders: "nope" }, base).replyFolders, ["C:\\work\\app"])
  assert.deepEqual(parseOptions({}, base).replyFolders, ["C:\\work\\app"])
  assert.deepEqual(parseOptions({ replyFolders: [] }, base).replyFolders, [])
})

test("persona is empty by default, cleaned to one line, capped at 400 and falls back to the base when invalid", () => {
  assert.equal(parseOptions({}).persona, "")
  assert.equal(DEFAULT_OPTIONS.persona, "")
  assert.equal(parseOptions({ persona: "  a cheerful\n\n ship's   engineer\t " }).persona, "a cheerful ship's engineer")
  assert.equal(parseOptions({ persona: "a <b>bold</b> pirate</reply> <reply>" }).persona, "a bbold/b pirate/reply reply")
  assert.equal(parseOptions({ persona: "<>" }).persona, "")
  assert.equal(parseOptions({ persona: "x".repeat(400) }).persona, "x".repeat(400))
  // The cap counts the cleaned text.
  assert.equal(parseOptions({ persona: `  ${"x".repeat(400)}  ` }).persona, "x".repeat(400))
  assert.equal(parseOptions({ persona: "x".repeat(401) }).persona, "")
  for (const junk of [1, true, null, {}, ["a pirate"]]) assert.equal(parseOptions({ persona: junk }).persona, "", JSON.stringify(junk))
  const base = parseOptions({ persona: "a cheerful ship's engineer" })
  assert.equal(parseOptions({ persona: 3 }, base).persona, "a cheerful ship's engineer")
  assert.equal(parseOptions({ persona: "y".repeat(401) }, base).persona, "a cheerful ship's engineer")
  assert.equal(parseOptions({}, base).persona, "a cheerful ship's engineer")
  assert.equal(parseOptions({ persona: "" }, base).persona, "")
  assert.equal(parsePersona("  "), "")
  assert.equal(parsePersona(undefined), undefined)
})

test("parseOptions falls back to the base for anything missing or invalid", () => {
  const base = parseOptions({ personality: "plain", volume: 70, turboVoice: "narrator", speakFailures: false })
  const o = parseOptions({ volume: "loud", turboVoice: "../x", intensity: "mild" }, base)
  assert.equal(o.personality, "plain")
  assert.equal(o.volume, 70)
  assert.equal(o.turboVoice, "narrator")
  assert.equal(o.speakFailures, false)
  assert.equal(o.intensity, "mild")
})

test("a configured personality is taken as written", () => {
  assert.equal(parseOptions({ personality: " PLAYFUL " }).personality, "playful")
  assert.equal(parseOptions({ personality: "roast" }).personality, "roast")
  assert.equal(parseOptions({ personality: "plain" }).personality, "plain")
})

test("defaultHexPath builds the Hex CLI path from APPDATA", () => {
  assert.equal(defaultHexPath("C:\\Users\\me\\AppData\\Roaming"), "C:\\Users\\me\\AppData\\Roaming\\hex\\bin\\hex.com")
  assert.equal(defaultHexPath(undefined), "")
})

test("options are validated and clamped", () => {
  const o = parseOptions({ model: "openai/gpt-x#high", voice: " Microsoft Zira Desktop ", rate: 42, hexPath: "", summaryTimeoutMs: "5000" })
  assert.deepEqual(o.model, { providerID: "openai", id: "gpt-x", variant: "high" })
  assert.equal(o.voice, "Microsoft Zira Desktop")
  assert.equal(o.rate, 10)
  assert.equal(o.hexPath, "")
  assert.equal(o.summaryTimeoutMs, 5000)
  assert.deepEqual(parseOptions({ model: { providerID: "", id: "x" } }).model, DEFAULT_OPTIONS.model)
  assert.equal(parseOptions({ rate: "fast" }).rate, 1)
})

test("parseModel accepts object and string forms", () => {
  assert.deepEqual(parseModel({ providerID: "p", id: "m" }), { providerID: "p", id: "m" })
  assert.deepEqual(parseModel({ providerID: "p", id: "m", variant: "v" }), { providerID: "p", id: "m", variant: "v" })
  assert.deepEqual(parseModel("p/m"), { providerID: "p", id: "m" })
  assert.equal(parseModel("nope"), undefined)
  assert.equal(parseModel(3), undefined)
})

test("parseVoiceCommand", () => {
  assert.equal(parseVoiceCommand(""), "toggle")
  assert.equal(parseVoiceCommand(undefined), "toggle")
  assert.equal(parseVoiceCommand(" ON "), "on")
  assert.equal(parseVoiceCommand("off"), "off")
  assert.equal(parseVoiceCommand("stop"), "stop")
  assert.equal(parseVoiceCommand("/voice off"), "off")
  assert.equal(parseVoiceCommand("/voice"), "toggle")
  assert.equal(parseVoiceCommand("loud"), undefined)
})

test("resolveEnabled: newest record wins, default on", () => {
  assert.equal(resolveEnabled(), true)
  assert.equal(resolveEnabled({}, {}), true)
  assert.equal(resolveEnabled({ enabled: false, enabledAt: 5 }, { enabled: true, enabledAt: 3 }), false)
  assert.equal(resolveEnabled({ enabled: false, enabledAt: 5 }, { enabled: true, enabledAt: 9 }), true)
  assert.equal(resolveEnabled({ enabled: false }), false)
})

test("readEnabledRecord ignores junk", () => {
  assert.deepEqual(readEnabledRecord(null), {})
  assert.deepEqual(readEnabledRecord({ enabled: "yes", enabledAt: 1 }), { enabledAt: 1 })
  assert.deepEqual(readEnabledRecord({ enabled: true, enabledAt: 2 }), { enabled: true, enabledAt: 2 })
})

test("nextEnabled", () => {
  assert.equal(nextEnabled("on", false), true)
  assert.equal(nextEnabled("off", true), false)
  assert.equal(nextEnabled("toggle", true), false)
  assert.equal(nextEnabled("toggle", false), true)
  assert.equal(nextEnabled("stop", true), undefined)
})
