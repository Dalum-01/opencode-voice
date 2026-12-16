// OpenCode Desktop GUI: a Voice page in Settings, a quiet pill above the composer, and palette
// commands. Everything goes through the server part's RPC (src/rpc.ts); this file holds no
// settings of its own. Built by `npm run build` into dist/gui-experimental.cjs.

import { createSignal, onCleanup, Show, type JSX } from "solid-js"
import { Command, ComposerPill, createKeyed, Plugin, SettingsPage, type ComposerPillRow, type ComposerPillView } from "@opencode/plugin/gui"
import { BUILT_IN_VOICE, IDLE_MINUTE_CHOICES, type Engine, type Intensity, type Personality, type SummaryLength } from "./choices.ts"
import { VoiceRpc, type TestResult, type VoiceSettingsWire, type VoiceSnapshot, type VoiceStatus } from "./rpc.ts"

const PERSONALITY_LABELS: Record<Personality, string> = { roast: "Roast", playful: "Playful", plain: "Plain" }
const INTENSITY_LABELS: Record<Intensity, string> = { mild: "Mild", medium: "Medium", savage: "Savage" }
const LENGTH_LABELS: Record<SummaryLength, string> = { sentence: "One sentence", short: "Short", longer: "Longer" }
const ENGINE_LABELS: Record<Engine, string> = { chatterbox: "Turbo (GPU)", windows: "Windows voice" }

type Method = "get" | "set" | "status" | "stop" | "test"

function describe(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message
  return String(error)
}

/** The call reached no handler: the plugin is not loaded at that location, or the location is unknown. */
function noHandler(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const e = error as { type?: unknown; _tag?: unknown }
  return e.type === "rpc.unavailable" || e.type === "rpc.method_not_found" || e._tag === "LocationNotFoundError"
}

function voiceLabel(name: string): string {
  return name === BUILT_IN_VOICE ? "Built-in" : name
}

function statusText(status: VoiceStatus | undefined): string {
  if (!status) return "Checking…"
  if (status.server === "not used") return "Not used: the Windows voice is selected."
  const parts: string[] = []
  if (status.server === "ready") parts.push("Ready")
  else if (status.server === "starting") parts.push("Starting (loading the model)")
  else parts.push("Stopped (starts with the next line)")
  if (status.voice) parts.push(`${voiceLabel(status.voice)} voice`)
  if (status.requestedVoice) parts.push(`${voiceLabel(status.requestedVoice)} could not be used`)
  if (status.gpuMemoryMB !== undefined) {
    parts.push(status.gpuMemoryMB >= 1024 ? `${(status.gpuMemoryMB / 1024).toFixed(1)} GB GPU memory` : `${status.gpuMemoryMB} MB GPU memory`)
  }
  return parts.join(" · ")
}

export default Plugin.define({
  i18n: {
    en: {
      "page.title": "Voice",
      "page.description": "Spoken summaries of replies (opencode-voice). Changes apply from the next line, in every window.",
      "command.toggle": "Voice: Turn spoken replies on or off",
      "command.stop": "Voice: Stop speaking",
      "command.settings": "Voice: Settings",
      "command.group": "Voice",
    },
  },
  setup(ctx) {
    const ui = ctx.ui
    const page = ctx.id
    const [snapshot, setSnapshot] = createSignal<VoiceSnapshot | undefined>()
    const [loadError, setLoadError] = createSignal<string | undefined>()
    const [saveError, setSaveError] = createSignal<string | undefined>()

    /**
     * Call the server part. Every instance shares the same settings file, so any instance may
     * answer; the routed session's location is tried first, then the server's default one.
     */
    const call = async <T,>(method: Method, input: Record<string, unknown> = {}): Promise<T> => {
      const client = ctx.client.rpc(VoiceRpc)
      const directory = ctx.sessions.current()?.directory
      if (directory) {
        try {
          return (await client[method](input, { location: { directory } })) as T
        } catch (error) {
          // Only when nothing handled the call there; anything else may have run (a test line), so never repeat it.
          if (!noHandler(error)) throw error
        }
      }
      return (await client[method](input)) as T
    }

    const refresh = async () => {
      try {
        setSnapshot(await call<VoiceSnapshot>("get"))
        setLoadError(undefined)
      } catch (error) {
        setLoadError(describe(error))
      }
    }

    const save = async (patch: Partial<VoiceSettingsWire>) => {
      // Show the change at once; the server's answer then replaces it.
      setSnapshot((prev) => (prev ? { ...prev, settings: { ...prev.settings, ...patch } } : prev))
      try {
        const result = await call<{ settings: VoiceSettingsWire }>("set", { patch })
        setSnapshot((prev) => (prev ? { ...prev, settings: result.settings } : prev))
        setSaveError(undefined)
      } catch (error) {
        setSaveError(`Not saved: ${describe(error)}`)
        void refresh()
      }
    }

    const stop = () => void call("stop").catch(() => {})
    const toggle = () => {
      const s = snapshot()?.settings
      if (s) void save({ enabled: !s.enabled })
    }

    // Load now, and again whenever any instance announces a change (page, pill or /voice).
    createKeyed(
      () => ctx.client,
      (client) => {
        void refresh()
        const off = client.rpc(VoiceRpc).events.on("changed", () => void refresh())
        onCleanup(off)
      },
    )

    function Row(props: { id: string; title: string; description?: JSX.Element; children?: JSX.Element }) {
      return (
        <ui.SettingsRow id={props.id} title={props.title} description={props.description}>
          {props.children}
        </ui.SettingsRow>
      )
    }

    function VoicePage() {
      const [status, setStatus] = createSignal<VoiceStatus | undefined>()
      const [testing, setTesting] = createSignal(false)
      const [testMessage, setTestMessage] = createSignal<string | undefined>()
      const [draftVolume, setDraftVolume] = createSignal<number | undefined>()

      const pollStatus = async () => {
        try {
          setStatus(await call<VoiceStatus>("status"))
        } catch {
          setStatus(undefined)
        }
      }
      void refresh()
      void pollStatus()
      const timer = setInterval(() => void pollStatus(), 3_000)
      onCleanup(() => clearInterval(timer))

      const runTest = async () => {
        setTesting(true)
        setTestMessage(undefined)
        try {
          const result = await call<TestResult>("test")
          setTestMessage(result.message)
        } catch (error) {
          setTestMessage(`The test failed: ${describe(error)}`)
        } finally {
          setTesting(false)
        }
      }

      const muted = { "font-size": "12px", color: "var(--text-weak, #888)" }

      return (
        <ui.SettingsLayout title={ctx.t("page.title")} description={ctx.t("page.description")}>
          <Show
            when={snapshot()}
            fallback={
              <ui.SettingsSection>
                <Row
                  id="voice-loading"
                  title={loadError() ? "The voice plugin did not answer" : "Loading…"}
                  description={loadError() ? `Is opencode-voice loaded in opencode.jsonc? (${loadError()})` : undefined}
                >
                  <Show when={loadError()} fallback={<ui.Loader size="small" />}>
                    <ui.Button size="small" onClick={() => void refresh()}>
                      Retry
                    </ui.Button>
                  </Show>
                </Row>
              </ui.SettingsSection>
            }
          >
            {(snap) => {
              const s = () => snap().settings
              const voices = () => {
                const list = [...snap().voices]
                if (!list.includes(s().turboVoice)) list.push(s().turboVoice)
                return list.map((name) => ({ value: name, label: voiceLabel(name) }))
              }
              const idleChoices = () => {
                const list: number[] = [...IDLE_MINUTE_CHOICES]
                if (!list.includes(s().idleMinutes)) list.push(s().idleMinutes)
                return list.sort((a, b) => a - b).map((n) => ({ value: String(n), label: `${n} min` }))
              }
              const volume = () => draftVolume() ?? s().volume
              const turbo = () => s().engine === "chatterbox"
              const speakSwitch = (
                key: "speakReplies" | "speakPermissions" | "speakFailures" | "speakQuestions",
                title: string,
                description: string,
              ) => (
                <Row id={`voice-${key}`} title={title} description={description}>
                  <ui.Switch label={title} hideLabel checked={s()[key]} onChange={(checked) => void save({ [key]: checked })} />
                </Row>
              )
              return (
                <>
                  <ui.SettingsSection title="Spoken replies" footer={<Show when={saveError()}>{(e) => <div style={muted}>{e()}</div>}</Show>}>
                    <Row id="voice-enabled" title="Voice" description="Speak a short summary of each reply. The same switch as /voice on and off.">
                      <ui.Switch label="Voice" hideLabel checked={s().enabled} onChange={(checked) => void save({ enabled: checked })} />
                    </Row>
                    <Row
                      id="voice-test"
                      title="Test"
                      description={testMessage() ?? "Speaks one sample line with these settings. Sending a new prompt stops it, like any line, and so does dictating with Hex if Hex is installed."}
                    >
                      <ui.Button size="small" icon="outline-audio" busy={testing()} disabled={!s().enabled} onClick={() => void runTest()}>
                        {s().personality === "roast" ? "Roast me" : "Play a sample"}
                      </ui.Button>
                    </Row>
                    <Row id="voice-status" title="Voice server" description={statusText(status())}>
                      <ui.Button size="small" variant="ghost" icon="stop" onClick={stop}>
                        Stop speaking
                      </ui.Button>
                    </Row>
                  </ui.SettingsSection>

                  <ui.SettingsSection title="Personality">
                    <Row
                      id="voice-personality"
                      title="Personality"
                      description="Roast teases you. Playful jokes about the work, never at you. Plain has no jokes."
                    >
                      <ui.Select
                        label="Personality"
                        options={(["roast", "playful", "plain"] as const).map((value) => ({ value, label: PERSONALITY_LABELS[value] }))}
                        value={s().personality}
                        onChange={(value) => void save({ personality: value })}
                      />
                    </Row>
                    <Row
                      id="voice-intensity"
                      title="Roast intensity"
                      description="Only for Roast. Savage still keeps the limits: no slurs, nothing about protected traits or sensitive matters, the outcome first, and a failure is never hidden."
                    >
                      <ui.Select
                        label="Roast intensity"
                        options={(["mild", "medium", "savage"] as const).map((value) => ({ value, label: INTENSITY_LABELS[value] }))}
                        value={s().intensity}
                        disabled={s().personality !== "roast"}
                        onChange={(value) => void save({ intensity: value })}
                      />
                    </Row>
                    <Row
                      id="voice-flirty"
                      title="Flirty"
                      description="Only for Roast and Playful. Adds cheeky, suggestive banter; never explicit or crude, and the same limits still apply."
                    >
                      <ui.Switch
                        label="Flirty"
                        hideLabel
                        checked={s().flirty}
                        disabled={s().personality === "plain"}
                        onChange={(checked) => void save({ flirty: checked })}
                      />
                    </Row>
                    <Row
                      id="voice-length"
                      title="Summary length"
                      description="One sentence is about 20 words, Short up to about 60, Longer about 100. Short plain replies are read as they are."
                    >
                      <ui.Select
                        label="Summary length"
                        options={(["sentence", "short", "longer"] as const).map((value) => ({ value, label: LENGTH_LABELS[value] }))}
                        value={s().summaryLength}
                        onChange={(value) => void save({ summaryLength: value })}
                      />
                    </Row>
                  </ui.SettingsSection>

                  <ui.SettingsSection title="What gets spoken">
                    {speakSwitch("speakReplies", "Replies", "A summary when a session finishes a turn.")}
                    {speakSwitch("speakPermissions", "Permission prompts", "When a session waits for your permission.")}
                    {speakSwitch("speakFailures", "Failures", "When a run fails.")}
                    {speakSwitch("speakQuestions", "Questions", "When a session asks you a question.")}
                  </ui.SettingsSection>

                  <ui.SettingsSection title="Voice">
                    <Row
                      id="voice-engine"
                      title="Engine"
                      description="Turbo is the optional local GPU voice and needs the one-time setup from the README. The Windows voice speaks whenever Turbo is not available. Windows uses only the Windows voice."
                    >
                      <ui.Select
                        label="Engine"
                        options={(["chatterbox", "windows"] as const).map((value) => ({ value, label: ENGINE_LABELS[value] }))}
                        value={s().engine}
                        onChange={(value) => void save({ engine: value })}
                      />
                    </Row>
                    <Row
                      id="voice-turbo-voice"
                      title="Turbo voice"
                      description="WAV files in server/voices. A new voice restarts the voice server (about 20 s; the Windows voice fills in)."
                    >
                      <ui.Select
                        label="Turbo voice"
                        options={voices()}
                        value={s().turboVoice}
                        disabled={!turbo()}
                        onChange={(value) => void save({ turboVoice: value })}
                      />
                    </Row>
                    <Row id="voice-volume" title="Volume" description="Turbo loudness. Applies from the next line.">
                      <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
                        <input
                          type="range"
                          min="1"
                          max="100"
                          step="1"
                          aria-label="Volume"
                          disabled={!turbo()}
                          value={volume()}
                          style={{ width: "160px", "accent-color": "currentColor" }}
                          onInput={(event) => setDraftVolume(Number(event.currentTarget.value))}
                          onChange={(event) => {
                            const value = Number(event.currentTarget.value)
                            void save({ volume: value }).finally(() => setDraftVolume(undefined))
                          }}
                        />
                        <span style={{ "min-width": "2.5em", "text-align": "right", "font-variant-numeric": "tabular-nums" }}>{volume()}</span>
                      </div>
                    </Row>
                    <Row
                      id="voice-idle"
                      title="Keep Turbo loaded"
                      description="Minutes without speaking before the voice server exits and frees GPU memory. Takes effect the next time the server starts."
                    >
                      <ui.Select
                        label="Keep Turbo loaded"
                        options={idleChoices()}
                        value={String(s().idleMinutes)}
                        disabled={!turbo()}
                        onChange={(value) => void save({ idleMinutes: Number(value) })}
                      />
                    </Row>
                  </ui.SettingsSection>
                </>
              )
            }}
          </Show>
        </ui.SettingsLayout>
      )
    }

    ctx.add(SettingsPage, {
      id: page,
      icon: "outline-audio",
      get title() {
        return ctx.t("page.title")
      },
      get entries() {
        return [
          { id: page, title: ctx.t("page.title"), description: "Spoken replies, personality and voice", keywords: "voice speech tts speak roast" },
          { id: "voice-enabled", title: "Voice on or off", keywords: "spoken replies mute" },
          { id: "voice-test", title: "Test the voice", keywords: "roast me sample" },
          { id: "voice-personality", title: "Voice personality", keywords: "roast playful plain jokes" },
          { id: "voice-intensity", title: "Roast intensity", keywords: "mild medium savage" },
          { id: "voice-flirty", title: "Flirty banter", keywords: "flirt cheeky saucy innuendo" },
          { id: "voice-length", title: "Summary length", keywords: "sentence short longer words" },
          { id: "voice-speakReplies", title: "Speak replies", keywords: "voice" },
          { id: "voice-speakPermissions", title: "Speak permission prompts", keywords: "voice" },
          { id: "voice-speakFailures", title: "Speak failures", keywords: "voice" },
          { id: "voice-speakQuestions", title: "Speak questions", keywords: "voice" },
          { id: "voice-engine", title: "Voice engine", keywords: "turbo chatterbox windows" },
          { id: "voice-turbo-voice", title: "Turbo voice", keywords: "clone wav" },
          { id: "voice-volume", title: "Voice volume", keywords: "loudness" },
          { id: "voice-idle", title: "Keep Turbo loaded", keywords: "gpu memory idle minutes" },
        ]
      },
      render: () => <VoicePage />,
    })

    ctx.add(ComposerPill, {
      id: "voice",
      order: 50,
      show: (): ComposerPillView | undefined => {
        const s = snapshot()?.settings
        if (!s) return undefined
        const style = s.personality === "roast" ? `Roast, ${INTENSITY_LABELS[s.intensity].toLowerCase()}` : PERSONALITY_LABELS[s.personality]
        const rows: ComposerPillRow[] = [
          { id: "toggle", label: s.enabled ? "Turn voice off" : "Turn voice on", icon: "outline-audio", run: toggle },
          { id: "stop", label: "Stop speaking", icon: "stop", run: stop },
          { id: "settings", label: "Voice settings", icon: "settings-gear", detail: style, run: () => ctx.layout.settings(page) },
        ]
        return { icon: "outline-audio", label: s.enabled ? "Voice on" : "Voice off", title: "Spoken replies", rows }
      },
    })

    ctx.add(
      Command,
      (): Command => ({
        id: "toggle",
        title: ctx.t("command.toggle"),
        group: ctx.t("command.group"),
        keywords: "voice speech mute",
        enabled: snapshot() !== undefined,
        run: toggle,
      }),
    )
    ctx.add(
      Command,
      (): Command => ({
        id: "stop",
        title: ctx.t("command.stop"),
        group: ctx.t("command.group"),
        keywords: "voice speech silence",
        run: stop,
      }),
    )
    ctx.add(
      Command,
      (): Command => ({
        id: "settings",
        title: ctx.t("command.settings"),
        group: ctx.t("command.group"),
        keywords: "voice speech personality",
        run: () => ctx.layout.settings(page),
      }),
    )
  },
})
