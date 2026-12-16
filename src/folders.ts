// Which sessions' finished replies are spoken: `replyFolders` limits them to sessions whose
// working folder is exactly one of the listed folders. Pure.

import { posix, win32 } from "node:path"
import { REPLY_FOLDERS_MAX } from "./choices.ts"

export { REPLY_FOLDERS_MAX } from "./choices.ts"

/**
 * A folder in a form that compares equal however it was written. On Windows: either slash,
 * any letter case, and `.`/`..` segments; on other systems only the separators are tidied,
 * since names there are case-sensitive and `\` is an ordinary character. A trailing separator
 * is dropped unless the folder is a root.
 */
export function normalizeFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === "win32"
  const path = windows ? win32 : posix
  let out = path.normalize(windows ? folder.trim().replace(/\//g, "\\") : folder.trim())
  const root = path.parse(out).root
  while (out.length > root.length && out.endsWith(path.sep)) out = out.slice(0, -1)
  return windows ? out.toLowerCase() : out
}

/**
 * True when a reply from a session in `dir` may be spoken: the list is empty (no filter), the
 * session's folder is unknown (fail open), or it is exactly one of the listed folders. A
 * subfolder or parent of a listed folder is a different project and does not match.
 */
export function folderAllowed(dir: string | undefined, list: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  if (list.length === 0 || dir === undefined || !dir.trim()) return true
  const target = normalizeFolder(dir, platform)
  return list.some((folder) => normalizeFolder(folder, platform) === target)
}

/** A `replyFolders` value: an array of non-empty strings, trimmed and capped. Undefined for anything else. */
export function parseFolderList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) return undefined
    out.push(item.trim())
  }
  return out.slice(0, REPLY_FOLDERS_MAX)
}
