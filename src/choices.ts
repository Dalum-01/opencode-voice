// The fixed choices of the runtime settings. No imports: the GUI bundle, the RPC contract and
// the server part all read these, and the GUI must not pull in Node modules.

export const ENGINES = ["chatterbox", "windows"] as const
/** "chatterbox": local GPU voice server, Windows voice while it is not ready. "windows": Windows voice only. */
export type Engine = (typeof ENGINES)[number]

export const PERSONALITIES = ["roast", "playful", "plain"] as const
/** roast: ribs the user; playful: warm and witty, no digs at the user (the default); plain: no jokes. */
export type Personality = (typeof PERSONALITIES)[number]

export const INTENSITIES = ["mild", "medium", "savage"] as const
/** How hard `roast` goes. medium is the original roast. */
export type Intensity = (typeof INTENSITIES)[number]

export const SUMMARY_LENGTHS = ["sentence", "short", "longer"] as const
/** Summary length: one sentence (~20 words), short (up to ~60 words, the original), longer (~100 words). */
export type SummaryLength = (typeof SUMMARY_LENGTHS)[number]

/** The choices the settings page offers for idleMinutes. */
export const IDLE_MINUTE_CHOICES = [5, 15, 30, 60, 120] as const

export const BUILT_IN_VOICE = "built-in"

/** The most folders `replyFolders` keeps; any beyond this are dropped. */
export const REPLY_FOLDERS_MAX = 50

/** The longest `persona` text accepted, in characters; anything longer is rejected. */
export const PERSONA_MAX = 400
