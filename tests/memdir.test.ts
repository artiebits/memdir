import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createMemdir } from "../dist/index.js"
import { getOpenAIAgentsTools } from "../dist/src/adapters/openai-agents.js"

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memdir-e2e-"))
}

test("createMemdir end-to-end: cache-optimal prompt order, tools, session indexing, and full forget", async () => {
  const dir = mkTmpDir()
  const mem = createMemdir({ dir, preset: "personal" })
  try {
    const tools = new Map(mem.tools().map((t) => [t.name, t]))
    assert.deepEqual([...tools.keys()], [
      "memory_write",
      "memory_delete",
      "memory_search",
      "style_update",
    ])

    // Write via tool
    const writeRes = await tools.get("memory_write")!.execute({
      key: "home_city",
      value: "Amsterdam",
      category: "fact",
    })
    assert.match(writeRes, /Saved \[fact\] home_city: Amsterdam/)

    // Style update via tool
    const styleRes = await tools.get("style_update")!.execute({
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
    await session.addItems([
      { type: "message", role: "user", content: "Compare Yum Asia Kumo vs Panda Mini" },
      { type: "message", role: "assistant", status: "completed", content: "Kumo is 89.90 EUR on Amazon.nl." },
    ])

    const searchOut = await tools.get("memory_search")!.execute({ query: "Kumo" })
    assert.match(searchOut, /89\.90/)

    // Full forget removes from both MEMORY.md and SQLite index
    const forgot = await mem.forget("Amsterdam")
    assert.equal(forgot.memoryDeleted, true)
    assert.ok(forgot.indexEntriesRemoved >= 1)
    assert.equal((await mem.search("Amsterdam")).length, 0)

    // Optional @openai/agents adapter wraps all memdir tools cleanly
    const oaTools = getOpenAIAgentsTools(mem)
    assert.equal(oaTools.length, 4)
    assert.deepEqual(
      oaTools.map((t) => t.name),
      ["memory_write", "memory_delete", "memory_search", "style_update"],
    )

    // Convenience helpers: executeTool + session.addTurn + watermark-aware consolidate/dream
    const execRes = await mem.executeTool("memory_write", {
      key: "coffee_pref",
      value: "Drinks espresso",
      category: "preference",
    })
    assert.match(execRes, /Saved \[preference\] coffee_pref/)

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

    // Second run with no new messages -> skips with 0 LLM calls!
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
