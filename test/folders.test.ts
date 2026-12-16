import { strict as assert } from "node:assert"
import { test } from "node:test"
import { folderAllowed, normalizeFolder, parseFolderList, REPLY_FOLDERS_MAX } from "../src/folders.ts"

const LIST = ["C:\\work\\app"]

test("an empty list allows every folder", () => {
  assert.equal(folderAllowed("C:\\work\\app", [], "win32"), true)
  assert.equal(folderAllowed("D:\\elsewhere", [], "win32"), true)
  assert.equal(folderAllowed("/home/dev/app", [], "linux"), true)
})

test("an unknown folder is allowed (fail open)", () => {
  assert.equal(folderAllowed(undefined, LIST, "win32"), true)
  assert.equal(folderAllowed("", LIST, "win32"), true)
  assert.equal(folderAllowed("  ", LIST, "win32"), true)
})

test("an exactly listed folder is allowed", () => {
  assert.equal(folderAllowed("C:\\work\\app", LIST, "win32"), true)
  assert.equal(folderAllowed("C:\\work\\other", ["C:\\work\\app", "C:\\work\\other"], "win32"), true)
  assert.equal(folderAllowed("/home/dev/app", ["/home/dev/app"], "linux"), true)
})

test("on Windows, case, slashes, trailing separators and dot segments do not matter", () => {
  for (const dir of ["c:\\WORK\\App", "C:/work/app", "C:\\work\\app\\", "C:/work/app/", "C:\\work\\.\\app", "C:\\work\\x\\..\\app"]) {
    assert.equal(folderAllowed(dir, LIST, "win32"), true, dir)
  }
  for (const listed of ["c:/Work/APP/", "C:\\work\\app\\\\", " C:\\work\\app "]) {
    assert.equal(folderAllowed("C:\\work\\app", [listed], "win32"), true, listed)
  }
})

test("a subfolder or parent of a listed folder is not allowed", () => {
  assert.equal(folderAllowed("C:\\work\\app\\packages\\ui", LIST, "win32"), false)
  assert.equal(folderAllowed("C:\\work\\app\\", ["C:\\work\\app\\sub"], "win32"), false)
  assert.equal(folderAllowed("C:\\work", LIST, "win32"), false)
  assert.equal(folderAllowed("C:\\work\\app-two", LIST, "win32"), false)
  assert.equal(folderAllowed("D:\\work\\app", LIST, "win32"), false)
  assert.equal(folderAllowed("/home/dev/app/sub", ["/home/dev/app"], "linux"), false)
  assert.equal(folderAllowed("/home/dev", ["/home/dev/app"], "linux"), false)
})

test("elsewhere, names are case-sensitive but trailing slashes still do not matter", () => {
  assert.equal(folderAllowed("/home/dev/app/", ["/home/dev/app"], "linux"), true)
  assert.equal(folderAllowed("/home/dev/App", ["/home/dev/app"], "linux"), false)
})

test("normalizeFolder keeps roots whole", () => {
  assert.equal(normalizeFolder("C:\\", "win32"), "c:\\")
  assert.equal(normalizeFolder("C:/", "win32"), "c:\\")
  assert.equal(normalizeFolder("/", "linux"), "/")
  assert.equal(folderAllowed("C:/", ["c:\\"], "win32"), true)
})

test("parseFolderList takes an array of non-empty strings, trimmed and capped", () => {
  assert.deepEqual(parseFolderList([]), [])
  assert.deepEqual(parseFolderList([" C:\\work\\app ", "/home/dev/app"]), ["C:\\work\\app", "/home/dev/app"])
  for (const junk of [undefined, null, "C:\\work\\app", 1, {}, [""], ["  "], ["ok", 3], [null]]) {
    assert.equal(parseFolderList(junk), undefined, JSON.stringify(junk))
  }
  const many = Array.from({ length: REPLY_FOLDERS_MAX + 10 }, (_, i) => `C:\\p${i}`)
  assert.equal(parseFolderList(many)?.length, REPLY_FOLDERS_MAX)
})
