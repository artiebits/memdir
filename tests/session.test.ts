import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PersistentSession, findSafeCompactionSplit, type SessionItem } from "../dist/src/session.js"

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memdir-session-"))
}

test("findSafeCompactionSplit never severs a function_call from its function_call_output", () => {
  const items: SessionItem[] = [
    { type: "message", role: "user", content: "q1" },
    { type: "message", role: "assistant", content: "a1" },
    { type: "message", role: "user", content: "q2" },
    { type: "function_call", call_id: "c1", name: "web_search" },
    { type: "function_call_output", call_id: "c1", output: "result" },
    { type: "message", role: "assistant", content: "a2" },
  ]
  // Naive retainItems=2 would split at index 4 (starting kept items on function_call_output!)
  const split = findSafeCompactionSplit(items, 2)
  assert.equal(split, 3)
  assert.equal(items[split].type, "function_call")
})

test("PersistentSession persists JSONL, compacts safely, restores on restart, and skips crashed turns", async () => {
  const dir = mkTmpDir()
  const compactPrompts: string[] = []

  const session1 = new PersistentSession({
    dir,
    sessionId: "main",
    compactionThreshold: 4,
    retainItems: 2,
    onCompact: async (transcript) => {
      compactPrompts.push(transcript)
      return "User asked about rice cookers and Phuket flights."
    },
  })

  await session1.addItems([
    { type: "message", role: "user", content: "Turn 1 user" },
    { type: "message", role: "assistant", status: "completed", content: "Turn 1 assistant" },
  ])
  await session1.addItems([
    { type: "message", role: "user", content: "Turn 2 user" },
    { type: "message", role: "assistant", status: "completed", content: "Turn 2 assistant" },
  ])
  await session1.addItems([
    { type: "message", role: "user", content: "Turn 3 user" },
    { type: "message", role: "assistant", status: "completed", content: "Turn 3 assistant" },
  ])
  await session1.addItems([
    { type: "message", role: "user", content: "Turn 4 user" },
    { type: "message", role: "assistant", status: "completed", content: "Turn 4 assistant" },
  ])

  assert.equal(compactPrompts.length, 1)
  const itemsAfter = await session1.getItems()
  assert.equal(itemsAfter.length, 3) // 1 summary + 2 retained
  assert.match(String((itemsAfter[0].content as Array<{ text: string }>)[0].text), /Summary of earlier conversation/)

  // Simulate an interrupted crash turn (orphaned tool call after last completed message)
  const jsonlPath = path.join(dir, "session-main.jsonl")
  await fs.promises.appendFile(
    jsonlPath,
    JSON.stringify({ type: "message", role: "user", content: "Crashed turn" }) +
      "\n" +
      JSON.stringify({ type: "function_call", call_id: "orphan", name: "web_search" }) +
      "\n",
    "utf8",
  )

  // Reopen session -> restores summary + retained items and skips crashed orphan turn
  const session2 = new PersistentSession({ dir, sessionId: "main" })
  const restored = await session2.getItems()
  assert.equal(restored.length, 3)
  assert.equal(restored.some((i) => i.type === "function_call"), false)
})
