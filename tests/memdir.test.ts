import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createMemdir } from "../dist/index.js"

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memdir-e2e-"))
}

test("createMemdir end-to-end: cache-optimal prompt order, tools, session indexing, and full forget", async () => {
  const dir = mkTmpDir()
  const mem = createMemdir({ dir, preset: "personal" })
  try {
    // mem.tools() returns @openai/agents-ready tools directly
    const oaTools = mem.tools()
    assert.deepEqual(
      oaTools.map((t) => t.name),
      ["memory_write", "memory_delete", "memory_search", "style_update"],
    )

    // mem.toolDefinitions() + mem.executeTool() work with any SDK
    const defs = new Map(mem.toolDefinitions().map((t) => [t.name, t]))
    const writeRes = await defs.get("memory_write")!.execute({
      key: "home_city",
      value: "Amsterdam",
      category: "fact",
    })
    assert.match(writeRes, /Saved \[fact\] home_city: Amsterdam/)

    const styleRes = await mem.executeTool("style_update", {
      preference: "Use side-by-side layouts when comparing options.",
    })
    assert.match(styleRes, /Saved style rule/)

    // Cache-optimal prompt order: static SOUL + Memory Guidelines BEFORE dynamic Runtime Context
    const prompt = await mem.buildPrompt()
    const soulPos = prompt.indexOf("# SOUL.md")
    const rulesPos = prompt.indexOf("## Memory Guidelines")
    const runtimePos = prompt.indexOf("## Runtime Context")
    const memPos = prompt.indexOf("home_city: Amsterdam")
    assert.ok(soulPos >= 0 && rulesPos > soulPos && runtimePos > rulesPos && memPos > runtimePos)

    // Session automatically indexes completed exchanges into SQLite FTS5
    const session = mem.session({ sessionId: "chat-1" })
    await session.addTurn("Compare Yum Asia Kumo vs Panda Mini", "Kumo is 89.90 EUR on Amazon.nl.")

    const searchOut = await mem.executeTool("memory_search", { query: "Kumo" })
    assert.match(searchOut, /89\.90/)

    // Full forget removes from both MEMORY.md and SQLite index
    const forgot = await mem.forget("Amsterdam")
    assert.equal(forgot.memoryDeleted, true)
    assert.ok(forgot.indexEntriesRemoved >= 1)
    assert.equal((await mem.search("Amsterdam")).length, 0)

    // Watermark-aware consolidate runs once on new turns, then skips with 0 LLM calls
    await session.addTurn("I also train Muay Thai in Rawai.", "Awesome, noted.")
    let consolidateCalls = 0
    const c1 = await mem.consolidate({
      complete: async () => {
        consolidateCalls++
        return JSON.stringify({
          upserts: [{ key: "training", value: "Trains Muay Thai in Rawai", category: "preference" }],
          deletes: [],
        })
      },
    })
    assert.equal(c1.status, "ok")
    assert.equal(c1.upserted, 1)
    assert.equal(consolidateCalls, 1)

    const c2 = await mem.consolidate({
      complete: async () => {
        consolidateCalls++
        return "{}"
      },
    })
    assert.equal(c2.status, "skipped")
    assert.equal(consolidateCalls, 1)
  } finally {
    mem.close()
  }
})
