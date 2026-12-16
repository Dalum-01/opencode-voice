# opencode-voice

An OpenCode V2 plugin for Windows that reads a short spoken summary of each reply aloud. Pair it with a dictation app
and you can work with OpenCode by voice in both directions.

## Status and support

- **Windows only.** Speech is played through Windows PowerShell and the built-in Windows voices. There is no macOS or
  Linux support and none is planned.
- **The optional GPU voice uses Chatterbox Turbo, which is archived.** Its authors no longer update it, so this repo
  pins every Python dependency in `server/uv.lock`. It works today on the pinned versions; it may stop working with a
  future driver or Windows release, and nobody upstream will fix it. The built-in Windows voice needs none of this.
- **This is a demo, shared as it is.** Issues and pull requests are welcome, but there is no promise of support.
- **What has and has not been tested.** Everything here was built and used on one machine: Windows 11 with an RTX
  50-series card. Two paths are covered by unit tests only and have never been run on real hardware: a machine with
  no NVIDIA card, and the `cu126` and `cu118` torch builds for other cards. Reports on either are welcome.

## What it does

- When a top-level session finishes a turn, it speaks the reply. A short plain reply (about 220 characters, no code
  block) is read as it is. A longer one goes to a summary model, which writes one to three sentences meant to be
  heard. If that call fails or takes longer than 15 s, the first one or two sentences are read instead.
- When a run fails, it says so and adds a short reason when one is available.
- When a permission prompt or a question is waiting, it says so.
- Subagent sessions are never spoken.
- With `replyFolders` set, finished replies are only spoken from sessions whose working folder is exactly one of the
  listed folders, so threads in other projects stay quiet. A subfolder of a listed folder counts as a different
  project. On Windows, letter case, `/` or `\` and a trailing separator do not matter. The Voice page does not edit
  this list; set it in the plugin `options`. Failures, permission prompts and questions
  are still spoken from every session, so nothing waits on you in silence.
- When more than one session has been active in the last 10 minutes, each line starts with a short topic for its
  session ("Parser fix thread: ..."). The summary model writes the topic once per session from the session title and
  the first prompt, so it still works when titles are never renamed; if that call fails, the title is used.
- Playback stops when you send a new prompt, and, if you use Hex, the moment you start dictating. Only this plugin's
  own speech is stopped; system audio is never touched.
- Only one line plays at a time. A newer line for a session replaces an older one that has not played yet.
- Reply text goes nowhere except the summary model call and, if you turn the GPU voice on, the local voice server on
  127.0.0.1.

## Requirements

| | |
|---|---|
| **Required** | Windows 10 or 11, OpenCode V2, Node.js with npm |
| **Optional: GPU voice** | An NVIDIA graphics card with a current driver, [uv](https://docs.astral.sh/uv/), and about 10 GB of disk (6 GB of Python packages, 4 GB of model) |
| **Optional: voice input** | [Hex](https://github.com/anomalyco/hex), a local dictation app. Recommended, not required (see Voice input) |

With no graphics card, or without the GPU setup, everything works with the built-in Windows voice.

## Install

```powershell
git clone https://github.com/Dalum-01/opencode-voice.git
cd opencode-voice
npm install
npm run build      # the Voice settings page for OpenCode Desktop; optional
```

Then add the plugin to `~/.config/opencode/opencode.jsonc`, using the folder you cloned into. Back that file up first:
a plugin entry that fails to load affects every OpenCode session.

```jsonc
{
  "plugins": [
    {
      "package": "file:///C:/path/to/opencode-voice",
      "options": {}
    }
  ]
}
```

Restart OpenCode. The next reply is spoken with the Windows voice.

`npm run build` bundles `src/gui.tsx` into `dist/gui-experimental.cjs`. `dist/` is not committed, so build again after
every pull. Without it the voice still works; only the settings page and the composer pill are missing.

## Settings

There are three ways to change things. The first two change the same settings.

- **`/voice`** switches spoken replies on or off. `/voice on`, `/voice off`, and `/voice stop` (stop what is playing,
  keep the setting) also work.
- **The Voice page** in OpenCode Desktop's Settings, and the **Voice on / Voice off** pill above the composer. Changes
  apply from the next line, in every window, without a restart.
- **Plugin `options`** in `opencode.jsonc`, for everything in the table below.

### Personality

| Personality | What you get |
|---|---|
| `playful` (default) | Warm and witty. Jokes about the work, never about you. |
| `plain` | No jokes. Just the summary. |
| `roast` | A sarcastic sidekick that teases you about your requests, habits and code. Pick `mild`, `medium` or `savage` with `intensity`. |

Roast is opt-in. Whatever the personality, the outcome and anything you must do come first, a joke never hides a
failure, there are no slurs or digs at protected traits or sensitive personal matters, and it never calls you "mate",
"pal" or the like.

`flirty` (off by default) adds cheeky, suggestive banter to `playful` and `roast`: innuendo and a wink, never explicit
or crude, with the same limits as above. It does nothing with `plain`.

`persona` (empty by default) describes a character for `playful` and `roast` summaries to be written as, for example
`"a cheerful ship's engineer"`. The rules above still come first. It does nothing with `plain`; the Voice page does not
edit it.

To turn roast on:

```jsonc
"options": { "personality": "roast", "intensity": "medium" }
```

### Options

| Option | Default | Meaning |
|---|---|---|
| `personality` | `"playful"` | `"playful"`, `"plain"` or `"roast"`. |
| `intensity` | `"medium"` | Roast only: `"mild"`, `"medium"` or `"savage"`. |
| `flirty` | `false` | Playful and roast only: `true` adds cheeky, flirty banter. |
| `persona` | `""` | Playful and roast only: a character the summaries are written as, up to 400 characters. Line breaks become spaces and `<` and `>` are removed. Empty for none. |
| `summaryLength` | `"short"` | `"sentence"` (about 20 words), `"short"` (up to about 60) or `"longer"` (about 100). |
| `speakReplies`, `speakPermissions`, `speakFailures`, `speakQuestions` | `true` | Which kinds of line are spoken. |
| `replyFolders` | `[]` | Speak finished replies only from sessions whose working folder is one of these, for example `["C:\\code\\my-app"]`. Empty speaks every session. See below. |
| `model` | your default OpenCode model | Model that writes the summaries. Set a small, cheap one if your default is expensive: `"provider/model"`, `"provider/model#variant"` or `{ "providerID": "...", "id": "..." }`. |
| `engine` | `"windows"` | `"windows"` (built-in voice) or `"chatterbox"` (the GPU voice; see below). |
| `voice` | system default | Name of an installed Windows voice, for example `"Microsoft Hazel Desktop"`. The system default is used if it is missing. |
| `rate` | `1` | Windows voice speaking rate, -10 to 10. |
| `hexPath` | `%APPDATA%\hex\bin\hex.com` | Hex command-line tool. `""` turns the Hex check off. |
| `shortReplyLimit` | `220` | Replies up to this many plain characters are read without summarising. |
| `summaryTimeoutMs` | `15000` | How long to wait for the summary model before falling back. |
| `turboVoice` | `"built-in"` | GPU voice only: `"built-in"`, or the name of a WAV in `server/voices` without `.wav`. |
| `volume` | `50` | GPU voice only: loudness, 1 to 100. 100 is -16 LUFS; each halving is about 6 dB quieter. |
| `idleMinutes` | `30` | GPU voice only: the voice server exits after this many minutes without speaking. |
| `serverPort` | `47811` | GPU voice only: port of the voice server on 127.0.0.1. |
| `serverDir` | the `server` folder next to `src` | GPU voice only: the uv project that holds `voice_server.py`. |
| `uvPath` | `"uv"` | GPU voice only: the uv executable, found on `PATH` by default. |

### Where settings live

The Voice page and `/voice` write `%LOCALAPPDATA%\opencode-voice\settings.json`. It holds only what you changed there,
plus the on/off state:

1. `settings.json` wins,
2. then the plugin `options` in `opencode.jsonc`,
3. then the defaults above.

Paths, the port, the summary model and the Windows voice are not in that file; change those in `opencode.jsonc`.
Delete the file to go back to `opencode.jsonc` entirely.

## Voice input (Hex, optional)

The plugin only speaks. For talking to OpenCode, use any dictation tool that types into the prompt box.
[Hex](https://github.com/anomalyco/hex) is the recommended one, because the plugin can tell when Hex is recording and stops speaking at once, so you are never
talked over.

- With Hex installed in its default place, this works with no configuration. The plugin only ever runs
  `hex status --json`; it never changes Hex's settings.
- Without Hex, nothing is needed. The plugin notes once in its log that Hex was not found and carries on. Speech
  still stops when you send a prompt, and `/voice stop` stops it at any time.

## GPU voice (Chatterbox Turbo, optional)

Turbo is a far more natural voice that runs locally on an NVIDIA graphics card. It is off by default, and the plugin
never downloads or installs anything for it on its own. To set it up:

```powershell
cd server
uv sync
uv run python voice_server.py --allow-download --port 47899 --idle-minutes 1
```

- `uv sync` installs Python 3.11 and the pinned packages into `server\.venv` (about 6 GB).
- The last command downloads the model from Hugging Face on first use (about 4 GB), loads it and makes one test line.
  When the log says `ready`, press Ctrl+C. If it says `CUDA is not available` instead, see Other graphics cards.

Then choose **Turbo** as the engine on the Voice page, or set `"engine": "chatterbox"` in the options.

How it behaves once it is on:

- The plugin starts the server when it is needed, hidden, with `uv run --frozen --no-sync pythonw voice_server.py`.
  Loading takes about 20 s; the Windows voice speaks in the meantime.
- The Windows voice also speaks whenever Turbo cannot: the server is not installed, is not ready, or fails.
- If the server fails to start twice, the plugin stops trying and stays on the Windows voice until you change a voice
  setting or restart OpenCode. The reason is in `%TEMP%\opencode-voice\server.log`.
- The server exits after `idleMinutes` without speaking, which frees the graphics memory. The Voice page shows how
  much it is using.
- Summaries may carry one sound tag such as `[laugh]` or `[sigh]`, which Turbo performs. Tags are removed before
  the Windows voice speaks.

### Other graphics cards

`server/pyproject.toml` pins torch 2.7.1 built for CUDA 12.8 (`cu128`). That build was chosen because it is the
closest one to Chatterbox's own pin that runs on RTX 50-series cards. It has only been tested on an RTX 50-series
card; the steps below for other cards are untested.

- **NVIDIA, and the setup command reports `ready`:** nothing to do.
- **NVIDIA, but it reports `CUDA is not available` or a kernel or architecture error:** update the graphics driver
  first. If that does not help, switch to another build torch 2.7.1 ships for Windows, `cu126` or `cu118`: in
  `server/pyproject.toml` replace `cu128` in the index name, its URL and both `[tool.uv.sources]` lines, then run
  `uv lock` and `uv sync`. PyTorch lists the builds for each release at
  <https://pytorch.org/get-started/previous-versions/>.
- **AMD or Intel graphics, or no graphics card:** Turbo is not supported. Leave `engine` on `"windows"`.

### Your own Turbo voice

Turbo can clone a voice from a short clip. Only use a voice you have the right to use.

1. Put 10 to 15 s of clean speech from one speaker, with no music or noise, in `server/voices` as a WAV, for example
   `server/voices/narrator.wav`. Turbo refuses clips of 5 s or less. WAVs in that folder are ignored by git.
2. Choose it on the Voice page, or set `"turboVoice": "narrator"`. Names may use letters, digits, spaces, `_` and
   `-`.

If the file is missing or cannot be used, the server logs the path and speaks with the built-in voice.

### Running the voice server by hand

```powershell
cd server
uv run python voice_server.py --help
uv run python voice_server.py --idle-minutes 5          # Ctrl+C to stop
uv run python voice_server.py --voice voices/narrator.wav
```

The server runs offline unless started with `--allow-download`. Started by hand without `--token-file`, it does not
ask for a token; the other request checks below still apply.

## Licence

MIT; see [LICENSE](LICENSE). That covers the code in this repository only.

The GPU voice installs third-party packages on your machine through `uv`, each under its own licence. Chatterbox is
MIT and torch is BSD-3-Clause. Two of Chatterbox's own dependencies are copyleft: `pykakasi` (GPL-3.0-or-later) and
`soxr` (LGPL-2.1-or-later). Neither is included in or distributed with this repository. Speech made by Chatterbox
carries its built-in inaudible watermark.

## How it works

### Speech

- **Windows voice:** `System.Speech` in a hidden Windows PowerShell process. The text is sent over stdin, never on
  the command line.
- **Turbo:** the plugin asks the local server for a WAV over `http://127.0.0.1:47811`, writes it to
  `%TEMP%\opencode-voice`, plays it in a hidden Windows PowerShell process (`System.Media.SoundPlayer`) and deletes
  it. Output is raised to about -16 LUFS with a peak limiter at -1 dBFS, then scaled by `volume`. Text over 250
  characters is split on sentences and joined with a short gap.
- **Fallback:** the Windows voice speaks a line whenever nothing of it has been heard yet. The player prints a
  marker just before it plays, so a line that has started is never repeated, and a stopped line is never picked up
  by the fallback.
- **Cancelling:** stopping speech aborts the request and kills the player. The server notices the closed connection
  (checked at most every 50 ms) and stops before the next speech token, so the graphics card is free for the next
  line almost at once. The final decoding step of a chunk, a fraction of a second, cannot be interrupted.
- **Logs:** plugin status lines go to `%TEMP%\opencode-voice\voice.log`, the server's to `server.log` in the same
  folder. Neither contains reply text.

### Who may talk to the voice server

The server only listens on 127.0.0.1. It refuses requests whose `Host` is not `127.0.0.1:<port>` or
`localhost:<port>` (DNS rebinding), requests that carry an `Origin` header (browsers), and `/speak` or `/shutdown`
requests that are not `application/json` or lack the token. The token is a random string the server writes to
`%TEMP%\opencode-voice\server-<port>.token` when it wins the port; the plugin reads it before each line. A whole
request must arrive within 5 s, and at most 4 connections are served at once.

`/health` reports whether the model is ready, the voice in use, the voice asked for, and the graphics memory torch
has allocated. When the plugin finds a server running with a different voice from the one set, it asks that server
to exit through `POST /shutdown` and starts one with the new voice.

### How double speech is avoided

OpenCode loads the plugin once for each location, and every instance receives the whole server's event stream. So
anything that makes sound has to be guarded:

- Before acting on an event, each instance tries to create a claim file named after the event ID (exclusive create
  under `%TEMP%\opencode-voice\claims`). Only the instance whose create succeeds handles the event.
- A second claim on the assistant message ID makes sure a reply is spoken only once.
- A `speaker.lock` file keeps two instances from talking at the same time.
- Starting the voice server uses the same claims, and the server's exclusive port bind is the final guard.
- Stop requests are shared through `control.json`; settings and the on/off state through `settings.json`, which is
  written to a temporary file and renamed, so no instance reads half a file.

The settings page talks to the plugin over its RPC (`src/rpc.ts`, id `opencode-voice`): `get`, `set`, `status`,
`stop`, `test`, and a `changed` event.

## Contributing

Run these before sending a change:

```powershell
npm run typecheck
npm test
cd server; uv run --frozen python -m unittest test_voice_server -v   # needs `uv sync`, but no graphics card
```

Things to know:

- Any new code path that makes sound must go through the claims described above, or it will speak once per open
  project.
- Plugin API facts come from the installed `@opencode/plugin` types in `node_modules` and
  <https://opencode.ai/docs/build/plugins/>.
- A plugin that fails to load affects every OpenCode session on the machine. Develop in one checkout and point
  OpenCode at a second, known-good one.
- No reply text, audio or transcript may leave the machine, apart from the summary request to the configured model.
- Logs must never contain reply text.
