import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AgentsStore, DreamStore, MemoryStore, SoulStore } from "../dist/src/brain.js"

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memdir-brain-"))
}

test("MemoryStore upserts keyed entries, preserves hand edits, nests H4 in promptBlock, and blocks secrets", async () => {
  const dir = mkTmpDir()
  const store = new MemoryStore(path.join(dir, "MEMORY.md"), {
    knownSecrets: ["super-secret-custom-token-999"],
  })

  await store.upsert("home_area", "Amsterdam West", "fact")
  await store.upsert("diet_pref", "Eats rice daily", "preference")
  await store.upsert("thailand_trip", "Jan-Feb 2027", "commitment")

  // Hand-edited bullet survives future structured upserts
  const raw = await store.read()
  await fs.promises.writeFile(
    store.filePath,
    raw.replace("## Commitments\n", "## Commitments\n- Hand-written note\n") + "\n",
    "utf8",
  )

  // Updating key moves/overwrites without duplicating
  await store.upsert("home_area", "Amsterdam West (office in center)", "fact")
  const text = await store.read()
  assert.match(text, /- home_area: Amsterdam West \(office in center\)/)
  assert.equal(text.match(/home_area:/g)?.length, 1)
  assert.match(text, /- Hand-written note/)

  // promptBlock shifts ## -> #### so it nests under ### Memory cleanly
  const block = await store.promptBlock()
  assert.match(block, /#### Profile & Facts/)
  assert.equal(block.split("\n").some((l) => l.startsWith("## ")), false)

  // Secret guard blocks API keys & known secrets
  await assert.rejects(
    () => store.upsert("api_key", "AIzaSyD-1234567890abcdefghijklmnopqrstuv", "fact"),
    /Google API key/,
  )
  await assert.rejects(
    () => store.upsert("custom_token", "token is super-secret-custom-token-999", "fact"),
    /known secret/,
  )

  // Delete removes by key cleanly
  assert.equal(await store.delete("diet_pref"), true)
  assert.equal(await store.delete("missing_key"), false)
  assert.doesNotMatch(await store.read(), /diet_pref/)
})

test("SoulStore deduplicates, replaces in place, and removes style preferences", async () => {
  const dir = mkTmpDir()
  const soul = new SoulStore(path.join(dir, "SOUL.md"))

  await soul.addPreference("Keep replies short and plain.")
  await soul.addPreference("keep replies short and plain.") // case-insensitive dedup
  assert.deepEqual(await soul.listPreferences(), ["Keep replies short and plain."])

  const rep = await soul.replacePreference("short and plain", "Keep replies ultra-short with side-by-side comparisons.")
  assert.equal(rep.replaced, true)
  assert.deepEqual(await soul.listPreferences(), [
    "Keep replies ultra-short with side-by-side comparisons.",
  ])

  const removed = await soul.removePreference("ultra-short")
  assert.equal(removed, "Keep replies ultra-short with side-by-side comparisons.")
  assert.deepEqual(await soul.listPreferences(), [])
  assert.match(await soul.read(), /\(none yet\)/)
})

test("AgentsStore enforces dedup, removal, and strict lesson cap; DreamStore appends dated notes", async () => {
  const dir = mkTmpDir()
  const agents = new AgentsStore(path.join(dir, "AGENTS.md"), { maxLessons: 3 })
  assert.equal(await agents.promptBlock(), "")

  const res = await agents.updateLessons({
    add: ["Lesson 1", "lesson 1", "Lesson 2", "Lesson 3", "Lesson 4"],
  })
  assert.equal(res.total, 3)
  assert.deepEqual(await agents.listLessons(), ["Lesson 2", "Lesson 3", "Lesson 4"])
  assert.match(await agents.promptBlock(), /### Operational lessons/)

  await agents.updateLessons({ remove: ["Lesson 3"] })
  assert.deepEqual(await agents.listLessons(), ["Lesson 2", "Lesson 4"])

  const dreams = new DreamStore(path.join(dir, "dreams"))
  await dreams.writeDream("2026-12-11", "# Dream (2026-12-11)\n\nFirst note.")
  await dreams.writeDream("2026-12-11", "Second note.")
  const recent = await dreams.listRecent(3)
  assert.equal(recent.length, 1)
  assert.match(recent[0].content, /First note/)
  assert.match(recent[0].content, /Second note/)
})
