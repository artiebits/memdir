import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AgentsStore, DreamStore, MemoryStore, SoulStore } from "../dist/src/brain.js"
import { SleepWorker } from "../dist/src/sleep.js"

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memdir-sleep-"))
}

test("SleepWorker consolidate enforces NOOP-first cross-file context and protects live edits", async () => {
  const dir = mkTmpDir()
  const memory = new MemoryStore(path.join(dir, "MEMORY.md"))
  const soul = new SoulStore(path.join(dir, "SOUL.md"))
  const agents = new AgentsStore(path.join(dir, "AGENTS.md"))
  const dreams = new DreamStore(path.join(dir, "dreams"))
  await memory.upsert("web_search_rule", "Always run live web searches", "preference")

  const worker = new SleepWorker({ memory, agents, dreams, soul })
  let capturedPrompt = ""

  const res = await worker.consolidate({
    messages: [
      { role: "user", content: "I live in Amsterdam West with 2 people." },
      { role: "assistant", content: "Noted!" },
    ],
    coreRules: "- Ground every fact in tool output.",
    complete: async (prompt) => {
      capturedPrompt = prompt
      // Simulate a concurrent live edit while the model call is in flight
      await memory.upsert("household", "Live concurrent edit", "fact")
      return JSON.stringify({
        upserts: [
          { key: "home_area", value: "Amsterdam West", category: "fact" },
          { key: "household", value: "Stale consolidation value", category: "fact" },
        ],
        deletes: ["web_search_rule"],
      })
    },
  })

  assert.equal(res.status, "ok")
  assert.equal(res.upserted, 1)
  assert.equal(res.deleted, 1)
  assert.match(capturedPrompt, /Default to NOOP/)
  assert.match(capturedPrompt, /Current SOUL\.md/)
  assert.match(capturedPrompt, /Core rules/)

  const memText = await memory.read()
  assert.match(memText, /home_area: Amsterdam West/)
  assert.match(memText, /household: Live concurrent edit/)
  assert.doesNotMatch(memText, /web_search_rule/)
})

test("SleepWorker dream updates AGENTS.md with concrete quirks, prunes duplicates, and writes dream note", async () => {
  const dir = mkTmpDir()
  const memory = new MemoryStore(path.join(dir, "MEMORY.md"))
  const soul = new SoulStore(path.join(dir, "SOUL.md"))
  const agents = new AgentsStore(path.join(dir, "AGENTS.md"))
  const dreams = new DreamStore(path.join(dir, "dreams"))
  await agents.updateLessons({ add: ["Never invent URLs."] })

  const worker = new SleepWorker({ memory, agents, dreams, soul })
  const res = await worker.dream({
    dayIso: "2026-12-11",
    coreRules: "- Never invent URLs.",
    messages: [
      { role: "user", content: "Check Rawai Boxing Camp pricing" },
      { role: "assistant", content: "The Wix pricing page rendered empty on static fetch." },
    ],
    complete: async () =>
      JSON.stringify({
        summary: "Static fetch returned empty on a Wix gym site.",
        worked_well: ["Checked multiple sources."],
        ruptures: ["Static fetch returned empty on JS page."],
        lessons_add: ["Wix gym pricing pages require a headless browser instead of static fetch."],
        lessons_remove: ["Never invent URLs."],
      }),
  })

  assert.equal(res.status, "ok")
  assert.equal(res.lessonsAdded, 1)
  assert.equal(res.lessonsRemoved, 1)
  assert.deepEqual(await agents.listLessons(), [
    "Wix gym pricing pages require a headless browser instead of static fetch.",
  ])
  const notes = await dreams.listRecent(1)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].date, "2026-12-11")
  assert.match(notes[0].content, /Wix gym pricing pages/)
})
