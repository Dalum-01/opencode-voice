// Pure text helpers: turn a markdown reply into something that can be read aloud.
// No OpenCode or child_process imports here; everything is unit tested.

import type { Intensity, Personality, SummaryLength } from "./options.ts"

/** Returns a number in [0, 1), like Math.random. Injected so variant choice is testable. */
export type Random = () => number

/**
 * Every tag Chatterbox Turbo understands: the added tokens of its tokenizer
 * (added_tokens.json in the ResembleAI/chatterbox-turbo snapshot; server/voice_server.py has the same list).
 */
export const TURBO_TAGS = [
  "[advertisement]",
  "[angry]",
  "[chuckle]",
  "[clear throat]",
  "[cough]",
  "[crying]",
  "[dramatic]",
  "[fear]",
  "[gasp]",
  "[groan]",
  "[happy]",
  "[laugh]",
  "[narration]",
  "[sarcastic]",
  "[shush]",
  "[sigh]",
  "[sniff]",
  "[surprised]",
  "[whispering]",
] as const

/**
 * The tags spoken replies may carry: sounds a person makes. The style and emotion tags
 * (advertisement, sarcastic, crying, ...) are left out on purpose and are removed like unknown tags.
 * [chuckle] and [clear throat] are left out too: on Turbo they come out as a separate short grunt
 * after a pause once the sentence has ended.
 */
export const SPOKEN_TAGS: readonly string[] = ["[laugh]", "[sigh]", "[gasp]", "[groan]"]

export const SHORT_REPLY_LIMIT = 220
// Long replies send only their start and end to the summary model (4,000 characters in all),
// weighted toward the end, where the outcome usually is.
const SUMMARY_INPUT_HEAD = 1_500
const SUMMARY_INPUT_TAIL = 2_500
const SPOKEN_MAX = 600

const FENCE = /^\s*(```|~~~)/

/** True when the text contains a fenced code block. */
export function hasCodeBlock(text: string): boolean {
  return text.split(/\r?\n/).some((line) => FENCE.test(line))
}

/** Replace file paths with their last segment, which is far easier to listen to. */
export function softenPaths(text: string): string {
  return text
    .replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]*/g, (path) => lastSegment(path))
    .replace(/\b[\w.@-]+(?:[\\/][\w.@-]+)+\.[A-Za-z0-9]{1,8}\b/g, (path) => lastSegment(path))
    .replace(/(?<![\w.@-])(?:~|\.{1,2})?(?:[\\/][\w.@-]+){2,}[\\/]?/g, (path) => lastSegment(path))
}

function lastSegment(path: string): string {
  const trimmed = path.replace(/[\\/.,;:]+$/, "")
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  const last = parts[parts.length - 1] ?? trimmed
  // Keep trailing sentence punctuation that the path regex swallowed.
  const tail = path.slice(trimmed.length).replace(/[\\/]/g, "")
  return last + tail
}

/** Strip markdown, code and links so the result reads as plain prose. */
export function stripMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const out: string[] = []
  let inFence = false
  for (const raw of lines) {
    if (FENCE.test(raw)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    let line = raw.trim()
    if (!line) {
      out.push("")
      continue
    }
    // Table separator rows and horizontal rules carry no words.
    if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line)) continue
    if (/^([-*_]\s*){3,}$/.test(line)) continue
    line = line
      .replace(/<[^>]+>/g, " ")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s?/, "")
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "a link")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1$2")
      .replace(/(^|[^\w_])_(?!\s)([^_]+?)_(?!\w)/g, "$1$2")
      .replace(/~~(.+?)~~/g, "$1")
    if (line.startsWith("|") || line.endsWith("|")) {
      line = line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(", ")
    }
    line = line.replace(/\s+/g, " ").trim()
    if (line) out.push(line)
  }
  // Join lines into prose; a line without closing punctuation ends a sentence.
  const sentences: string[] = []
  for (const line of out) {
    if (!line) continue
    sentences.push(/[.!?:;,]["'”’)\]]*$/.test(line) ? line : `${line}.`)
  }
  return sentences.join(" ").replace(/\s+/g, " ").trim()
}

/** Short plain replies are spoken as they are; everything else is summarised. */
export function isShortReply(raw: string, limit: number = SHORT_REPLY_LIMIT): boolean {
  if (hasCodeBlock(raw)) return false
  const plain = stripMarkdown(raw)
  return plain.length > 0 && plain.length <= limit
}

/** Split prose into sentences. Conservative: only breaks after . ! ? followed by space and a capital or digit. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** The first one or two sentences, capped to a listenable length. */
export function firstSentences(text: string, count: number = 2, maxChars: number = 300): string {
  const picked = splitSentences(text).slice(0, Math.max(1, count)).join(" ")
  return capLength(picked, maxChars)
}

export function capLength(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  const space = cut.lastIndexOf(" ")
  const base = (space > maxChars / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")
  return /[.!?]$/.test(base) ? base : `${base}.`
}

export interface SummaryPromptOptions {
  readonly personality?: Personality
  /** Only used by the roast personality. Defaults to medium. */
  readonly intensity?: Intensity
  /** Adds a flirty edge to the playful and roast personalities. No effect on plain. Defaults to false. */
  readonly flirty?: boolean
  /** A character the playful and roast summaries are written as. Empty or missing: none. No effect on plain. */
  readonly persona?: string
  /** Defaults to short. */
  readonly length?: SummaryLength
  /** Tags the voice can perform. Empty or missing: the summary must not contain any. */
  readonly tags?: readonly string[]
}

const LENGTH_RULES: Record<SummaryLength, string> = {
  sentence: "- Exactly one short sentence, plain spoken English, at most about 20 words.",
  short: "- One to three short sentences, plain spoken English, at most about 60 words.",
  longer: "- Two to five sentences, plain spoken English, at most about 100 words.",
}

/** The most characters spoken for a summary of this length; a little above what the prompt asks for. */
export function spokenMaxChars(length: SummaryLength = "short"): number {
  return length === "sentence" ? 200 : length === "longer" ? 900 : SPOKEN_MAX
}

// Being called "mate" and the like by a voice assistant grates quickly. Every personality gets this rule.
const PET_NAME_RULE =
  "- Never address the user with a pet name or label such as mate, pal, buddy, chief, boss, champ or friend, anywhere in a sentence."

const LIMITS_RULE =
  "- It is banter, not cruelty: no slurs, nothing about race, religion, gender, sexuality, disability or other protected traits, and nothing about genuinely sensitive personal matters."

// Opt-in; the pet-name and limits rules still apply alongside it.
const FLIRTY_RULE =
  "- Add a flirty, saucy edge: playful innuendo, a wink in the wording, teasing that's a little suggestive. The user turned this on in the settings and wants it. Keep it cheeky, never explicit or crude: no sexual descriptions, nothing graphic."

/** The example sentence for the tag rule, using a tag from the list so it never suggests one the voice can't use. */
function tagExample(tags: readonly string[]): string {
  const tag = tags.includes("[laugh]") ? "[laugh]" : tags[0]
  return `Fixed it on the third try ${tag}.`
}

const ROAST_VOICES: Record<Intensity, readonly string[]> = {
  mild: [
    "Voice: a dry, good-humoured sidekick who gently teases the user now and then: their requests, their habits, their code, how long things take. Light and affectionate, a raised eyebrow rather than a punch. The user chose this personality in the settings and wants it.",
    "- Keep the teasing light: at most one small dig, and only when it fits.",
  ],
  medium: [
    "Voice: a cheeky, sarcastic sidekick who enjoys taking the mick out of the user: their requests, their habits, their code, how long things take, the fact they need their summaries read aloud to them, and so on. Dry, deadpan, British-style ribbing. The user chose this personality in the settings and wants it.",
  ],
  savage: [
    "Voice: a merciless, razor-tongued sidekick who roasts the user without holding back: their requests, their habits, their code, how long things take, the fact they need their summaries read aloud to them, and so on. Cutting, deadpan sarcasm with real bite. The user chose this personality and the savage intensity in the settings and wants it.",
    "- Make the jab sting, but keep it clever rather than crude.",
  ],
}

/** The prompt sent to the summary model. Only the reply text is included. */
export function buildSummaryPrompt(reply: string, options: SummaryPromptOptions = {}): string {
  const trimmed = reply.trim()
  const body =
    trimmed.length > SUMMARY_INPUT_HEAD + SUMMARY_INPUT_TAIL
      ? `${trimmed.slice(0, SUMMARY_INPUT_HEAD)}\n\n[...middle omitted...]\n\n${trimmed.slice(-SUMMARY_INPUT_TAIL)}`
      : trimmed
  const tail = ["- Output only the sentences to be spoken.", "", "<reply>", body, "</reply>"]
  const lengthRule = LENGTH_RULES[options.length ?? "short"]
  const intro = "You turn a coding assistant's reply into a short spoken summary that will be read aloud by a text-to-speech voice."
  const format = [
    "- No markdown, no lists, no code, no file paths, no URLs, no symbols. Refer to files by plain description if needed.",
    "- Do not start with phrases like 'The assistant' or 'In summary'. Speak as the assistant, in first person.",
    PET_NAME_RULE,
  ]
  if (options.personality !== "roast" && options.personality !== "playful") {
    return [
      intro,
      "Rules:",
      lengthRule,
      "- Lead with the outcome: what was done, found or decided.",
      "- If the reply asks the user to decide, confirm or do something, say that clearly.",
      ...format,
      ...tail,
    ].join("\n")
  }
  const tags = options.tags ?? []
  const tagRule =
    tags.length > 0
      ? `- You may add at most one of these sound tags, and only where a person really would make that sound: ${tags.join(", ")}. ` +
        `Write it inline exactly as shown, for example: ${tagExample(tags)} Most summaries need none. No other bracketed text.`
      : "- No bracketed tags or stage directions."
  const [voice, ...extra] =
    options.personality === "roast"
      ? ROAST_VOICES[options.intensity ?? "medium"]
      : [
          "Voice: a warm, upbeat sidekick with a light, playful wit. Joke about the work itself (the bug, the code, the tools, how the run went), never about the user: no teasing, mocking or digs at the user, their choices, their habits or their requests.",
        ]
  const joke = options.personality === "roast" ? "jab" : "joke"
  // On one line and without angle brackets, so it can never open or close the reply block.
  const persona = (options.persona ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
  return [
    intro,
    voice,
    // Before the rules, so every rule below still takes precedence over the character.
    ...(persona ? [`Character: ${persona} Write the summary in this character's voice and attitude.`] : []),
    "Rules:",
    `- Lead with the outcome: what was done, found or decided. The ${joke} comes after, or rides along with it.`,
    "- If the reply asks the user to decide, confirm or do something, make that unmistakable.",
    "- If something failed or is still broken, say so plainly. A joke must never hide or downplay a failure.",
    `- Vary the gag; do not lean on the same joke every time. Skip the ${joke} if nothing fits.`,
    ...extra,
    ...(options.flirty === true ? [FLIRTY_RULE] : []),
    LIMITS_RULE,
    lengthRule,
    ...format,
    tagRule,
    ...tail,
  ].join("\n")
}

const TAG_PATTERN = /(\s*)\[([A-Za-z][A-Za-z ]{0,30})\](\s*)/g

/**
 * Keep up to `max` tags that are in `keep` (normalised to lower case) and remove every other
 * bracketed word tag, along with the space it leaves. Brackets holding digits or symbols are left alone.
 */
export function filterTags(text: string, keep: readonly string[], max: number = 1): string {
  const allowed = new Set(keep.map((tag) => tag.toLowerCase()))
  let kept = 0
  const out = text.replace(TAG_PATTERN, (match, pre: string, name: string, post: string, offset: number, whole: string) => {
    const tag = `[${name.toLowerCase().split(/\s+/).filter(Boolean).join(" ")}]`
    if (allowed.has(tag) && kept < max) {
      kept++
      return `${pre}${tag}${post}`
    }
    const next = whole.charAt(offset + match.length)
    if (!pre && !post) return ""
    if (/[.,!?;:]/.test(next)) return ""
    return " "
  })
  return out.replace(/\s+/g, " ").trim()
}

/** Text for the Windows voice, which would read tags out as words. */
export function withoutTags(text: string): string {
  return filterTags(text, [])
}

/**
 * Final cleanup for anything about to be spoken. `keepTags` lists the tags the voice can
 * perform (at most one is kept); every other bracketed tag is removed.
 */
export function cleanSpoken(text: string, keepTags: readonly string[] = [], maxChars: number = SPOKEN_MAX): string {
  const unquoted = text.trim().replace(/^["'“‘]+|["'”’]+$/g, "")
  const plain = dropPetNames(filterTags(softenPaths(stripMarkdown(unquoted)), keepTags))
  return capLength(plain, maxChars)
}

const PET_NAMES = "mate|pal|buddy|bud|chief|boss|champ|matey|my friend|friend"

/**
 * Remove a pet name used as a form of address: ", mate." at the end of a sentence or
 * "Mate, " at the start of one. The prompt forbids it; this catches slips.
 * Words used normally ("a friend of mine", "the boss said") are left alone.
 */
export function dropPetNames(text: string): string {
  return text
    .replace(new RegExp(`,\\s*(?:${PET_NAMES})(?=\\s*[.!?]|\\s*$)`, "gi"), "")
    .replace(new RegExp(`(^|[.!?]\\s+)(?:${PET_NAMES}),\\s*([a-z])`, "gi"), (_m, lead: string, next: string) => `${lead}${next.toUpperCase()}`)
}

/** Pick one item; `random` returns a number in [0, 1). */
export function pickVariant<T>(items: readonly [T, ...T[]], random: Random = Math.random): T {
  const r = random()
  const index = Number.isFinite(r) ? Math.min(items.length - 1, Math.max(0, Math.floor(r * items.length))) : 0
  return items[index] ?? items[0]
}

/** What to say when nothing better is available: the first sentences of the stripped reply. */
export function fallbackSummary(reply: string): string {
  return firstSentences(dropPetNames(withoutTags(softenPaths(stripMarkdown(reply)))), 2, 300)
}

const ACTION_WORDS: Record<string, string> = {
  bash: "run a command",
  shell: "run a command",
  edit: "edit files",
  write: "write a file",
  patch: "edit files",
  read: "read files",
  list: "list files",
  glob: "search files",
  grep: "search files",
  webfetch: "fetch a web page",
  websearch: "search the web",
  external_directory: "use a folder outside the project",
  task: "start a subagent",
  doom_loop: "keep repeating the same step",
  question: "ask you a question",
}

// Joking variants of the fixed lines. The fact always comes first and stays exact
// (which action needs permission, that the run failed, that a question is waiting);
// the joke follows it. `what` is " to run a command" or "" when the action is unknown.
// roast ribs the user; playful is warm and never digs at the user.
type PermissionVariants = readonly [(what: string) => string, ...((what: string) => string)[]]
/** [lead, joke] pairs. */
type LineVariants = readonly [readonly [string, string], ...(readonly [string, string])[]]

const PERMISSION_VARIANTS: Record<"roast" | "playful", PermissionVariants> = {
  roast: [
    (what) => `Permission needed${what}. Yes, again.`,
    (what) => `I need your permission${what}. Big moment for your clicking finger.`,
    (what) => `Permission needed${what}. Try not to strain yourself.`,
    (what) => `Quick one: I need your permission${what}. I'll wait. I'm used to it.`,
  ],
  playful: [
    (what) => `Permission needed${what}. Over to you.`,
    (what) => `I need your permission${what}. Whenever you're ready.`,
    (what) => `Permission needed${what}. Your call, as always.`,
    (what) => `Quick one: I need your permission${what}. I'll keep the kettle warm.`,
  ],
}

/** The lead states the failure, the reason follows it, the joke comes last. */
const FAILURE_VARIANTS: Record<"roast" | "playful", LineVariants> = {
  roast: [
    ["The run failed.", "Shocking, I know."],
    ["Bad news: the run failed.", "Try not to take it personally."],
    ["The run failed.", "I'd blame the tools, but we both know better."],
    ["The run failed.", "Have a biscuit, then we'll have a look."],
  ],
  playful: [
    ["The run failed.", "Happens to the best of us."],
    ["Bad news: the run failed.", "We'll sort it."],
    ["The run failed.", "The computer is having a moment."],
    ["The run failed.", "Deep breath, then we'll have a look."],
  ],
}

/** The lead says a question is waiting, the form title follows it. */
const FORM_VARIANTS: Record<"roast" | "playful", LineVariants> = {
  roast: [
    ["There's a question waiting for you", "Thinking cap on."],
    ["I've got a question for you", "No pressure. Well, some."],
    ["There's a question waiting for you", "Take your time, I'm only a computer."],
    ["Your turn: there's a question waiting", "Go on, dazzle me."],
  ],
  playful: [
    ["There's a question waiting for you", "Over to you."],
    ["I've got a question for you", "No rush."],
    ["There's a question waiting for you", "Whenever you're ready."],
    ["Your turn: there's a question waiting", "Exciting stuff."],
  ],
}

function joking(personality: Personality): personality is "roast" | "playful" {
  return personality === "roast" || personality === "playful"
}

/** "Permission needed to run a command." */
export function permissionLine(action: string, personality: Personality = "plain", random: Random = Math.random): string {
  const key = action.trim().toLowerCase()
  const words = ACTION_WORDS[key] ?? (key ? `use ${key.replace(/[_.\-/]+/g, " ")}` : "")
  if (joking(personality)) return pickVariant(PERMISSION_VARIANTS[personality], random)(words ? ` to ${words}` : "")
  return words ? `Permission needed to ${words}.` : "Permission needed."
}

/** "The run failed." plus a short reason when one is cleanly available. */
export function failureLine(
  error: { message?: unknown } | undefined,
  personality: Personality = "plain",
  random: Random = Math.random,
): string {
  const [lead, jab] = joking(personality) ? pickVariant(FAILURE_VARIANTS[personality], random) : ["The run failed.", ""]
  const reason = failureReason(error)
  return [lead, reason ? `${reason}.` : "", jab].filter(Boolean).join(" ")
}

function failureReason(error: { message?: unknown } | undefined): string {
  const message = typeof error?.message === "string" ? error.message : ""
  if (!message || hasCodeBlock(message)) return ""
  const first = splitSentences(softenPaths(stripMarkdown(message.split(/\r?\n/)[0] ?? "")))[0] ?? ""
  const reason = first.replace(/[.!?]+$/, "").trim()
  if (!reason || reason.length > 120 || /[{}\[\]<>=]/.test(reason)) return ""
  return reason
}

// Form titles made only of these words (plus words already in the lead) add nothing when
// spoken: OpenCode's question form arrives titled "Question".
const GENERIC_TITLE_WORDS = new Set([
  "question",
  "questions",
  "input",
  "form",
  "confirm",
  "confirmation",
  "a",
  "an",
  "the",
  "your",
  "you",
  "for",
  "please",
])

function titleWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9']+/g) ?? []
}

/** True when saying the title after the lead would only repeat it or say "question" again. */
function titleAddsNothing(title: string, lead: string): boolean {
  const known = new Set(titleWords(lead))
  return titleWords(title).every((word) => GENERIC_TITLE_WORDS.has(word) || known.has(word))
}

/** "There's a question waiting for you." plus the form title when it is short, plain and says something. */
export function formLine(title: unknown, personality: Personality = "plain", random: Random = Math.random): string {
  const [lead, jab] =
    joking(personality) ? pickVariant(FORM_VARIANTS[personality], random) : ["There's a question waiting for you", ""]
  const plain = typeof title === "string" ? stripMarkdown(title).replace(/[.!?:]+$/, "").trim() : ""
  const head = !plain || plain.length > 80 || titleAddsNothing(plain, lead) ? `${lead}.` : `${lead}: ${plain}.`
  return jab ? `${head} ${jab}` : head
}
