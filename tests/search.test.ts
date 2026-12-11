import test from "node:test"
import assert from "node:assert/strict"
import { SearchIndex } from "../dist/src/search.js"

test("SearchIndex FTS5 matches exact SKUs, punctuation-heavy queries, and supports session cleanup", async () => {
  const index = new SearchIndex(":memory:")
  try {
    await index.upsert({
      source: "session",
      sessionId: "s1",
      text: "user: Check Yum Asia Kumo YUM-EN05 price\nassistant: Found it at Amazon.nl for 89.90 EUR.",
    })
    await index.upsert({
      source: "session",
      sessionId: "s2",
      text: "user: Flights AMS to HKT\nassistant: Qatar Airways business class is 2516 EUR.",
    })
    await index.upsert({
      id: "memory:home_area",
      source: "memory",
      text: "home_area: Amsterdam West",
    })

    // Exact model code with hyphen (would break unescaped FTS5!)
    const skuHits = await index.search("YUM-EN05 price?")
    assert.equal(skuHits.length, 1)
    assert.match(skuHits[0].text, /89\.90/)

    // Searches MEMORY.md entries too
    const memHits = await index.search("Amsterdam")
    assert.equal(memHits.length, 1)
    assert.equal(memHits[0].source, "memory")

    // Removing a session deletes only that session's chunks
    assert.equal(index.removeBySession("s1"), 1)
    assert.equal((await index.search("YUM-EN05")).length, 0)
    assert.equal((await index.search("Qatar")).length, 1)
  } finally {
    index.close()
  }
})

test("SearchIndex supports optional hybrid FTS5 + vector search (RRF)", async () => {
  // Toy deterministic embedder where "rice/cooker" maps to [1,0] and "flight/airline" maps to [0,1]
  const mockEmbedder = async (text: string): Promise<number[]> => {
    const t = text.toLowerCase()
    if (t.includes("rice") || t.includes("cooker") || t.includes("kitchen")) return [1, 0]
    if (t.includes("flight") || t.includes("airline") || t.includes("phuket")) return [0, 1]
    return [0.5, 0.5]
  }

  const index = new SearchIndex(":memory:", { embedder: mockEmbedder })
  try {
    await index.upsert({
      source: "session",
      sessionId: "s1",
      text: "user: Best small rice cooker\nassistant: Yum Asia Kumo fits a tiny kitchen.",
    })
    await index.upsert({
      source: "session",
      sessionId: "s1",
      text: "user: Flight to Phuket\nassistant: Qatar Airways has lie-flat seats.",
    })

    // Pure semantic query with no overlapping keyword ("kitchen" -> hits rice cooker via vector RRF!)
    const hits = await index.search("kitchen appliance")
    assert.ok(hits.length >= 1)
    assert.match(hits[0].text, /Yum Asia Kumo/)
  } finally {
    index.close()
  }
})
