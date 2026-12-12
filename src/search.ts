import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

export type Embedder = (text: string) => Promise<number[]>

export type SearchSource = "session" | "memory"

export interface SearchDocument {
  id?: string
  source: SearchSource
  sessionId?: string
  text: string
  createdAt?: string
}

export interface SearchResult {
  id: string
  source: SearchSource
  sessionId: string | null
  text: string
  score: number
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let ma = 0
  let mb = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    ma += a[i] * a[i]
    mb += b[i] * b[i]
  }
  return ma === 0 || mb === 0 ? 0 : dot / (Math.sqrt(ma) * Math.sqrt(mb))
}

function buildFtsQuery(raw: string, mode: "AND" | "OR"): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((tok) => tok.replace(/["']/g, "").trim())
    .filter(Boolean)
  if (tokens.length === 0) return null
  const escaped = tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`)
  return escaped.join(` ${mode} `)
}

/**
 * Zero-dependency local search engine powered by Node's built-in `node:sqlite` FTS5 (BM25).
 * Supply an optional `embedder` to enable hybrid BM25 + vector search (Reciprocal Rank Fusion).
 */
export class SearchIndex {
  readonly dbPath: string
  #db: DatabaseSync
  #embedder?: Embedder

  constructor(dbPath: string, options: { embedder?: Embedder } = {}) {
    this.dbPath = dbPath
    this.#embedder = options.embedder
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.#db = new DatabaseSync(dbPath)
    this.#initSchema()
  }

  #initSchema(): void {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        session_id TEXT,
        text TEXT NOT NULL,
        embedding TEXT,
        created_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        id UNINDEXED,
        text,
        tokenize = 'unicode61'
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  }

  getMeta(key: string): string | null {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  setMeta(key: string, value: string): void {
    this.#db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value)
  }

  async upsert(doc: SearchDocument): Promise<string> {
    const cleanText = doc.text.trim()
    if (!cleanText) return ""
    const id = doc.id ?? sha256(`${doc.source}:${doc.sessionId ?? ""}:${cleanText}`)
    const existing = this.#db
      .prepare("SELECT id, text, embedding FROM chunks WHERE id = ?")
      .get(id) as { id: string; text: string; embedding: string | null } | undefined

    if (existing && existing.text === cleanText && (!this.#embedder || existing.embedding)) {
      return id
    }

    let embeddingJson: string | null = existing?.embedding ?? null
    if (this.#embedder) {
      try {
        const vec = await this.#embedder(cleanText)
        if (Array.isArray(vec) && vec.length > 0) {
          embeddingJson = JSON.stringify(vec)
        }
      } catch (err) {
        console.error("[memdir:SearchIndex] embedder failed:", err)
      }
    }

    const createdAt = doc.createdAt ?? new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO chunks (id, source, session_id, text, embedding, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           embedding = COALESCE(excluded.embedding, chunks.embedding),
           created_at = excluded.created_at`,
      )
      .run(id, doc.source, doc.sessionId ?? null, cleanText, embeddingJson, createdAt)

    this.#db.prepare("DELETE FROM chunks_fts WHERE id = ?").run(id)
    this.#db.prepare("INSERT INTO chunks_fts (id, text) VALUES (?, ?)").run(id, cleanText)
    return id
  }

  async upsertMany(docs: SearchDocument[]): Promise<number> {
    let count = 0
    for (const doc of docs) {
      const id = await this.upsert(doc)
      if (id) count++
    }
    return count
  }

  removeById(id: string): boolean {
    const info = this.#db.prepare("DELETE FROM chunks WHERE id = ?").run(id)
    this.#db.prepare("DELETE FROM chunks_fts WHERE id = ?").run(id)
    return Number(info.changes) > 0
  }

  removeBySession(sessionId: string): number {
    const rows = this.#db
      .prepare("SELECT id FROM chunks WHERE source = 'session' AND session_id = ?")
      .all(sessionId) as Array<{ id: string }>
    if (rows.length === 0) return 0
    this.#db
      .prepare("DELETE FROM chunks WHERE source = 'session' AND session_id = ?")
      .run(sessionId)
    const delFts = this.#db.prepare("DELETE FROM chunks_fts WHERE id = ?")
    for (const row of rows) {
      delFts.run(row.id)
    }
    return rows.length
  }

  /** Remove all indexed chunks containing `substring` (used by `forget()`). */
  removeMatching(substring: string): number {
    const needle = substring.trim().toLowerCase()
    if (!needle) return 0
    const rows = this.#db
      .prepare("SELECT id, text FROM chunks")
      .all() as Array<{ id: string; text: string }>
    const delChunk = this.#db.prepare("DELETE FROM chunks WHERE id = ?")
    const delFts = this.#db.prepare("DELETE FROM chunks_fts WHERE id = ?")
    let removed = 0
    for (const row of rows) {
      if (row.text.toLowerCase().includes(needle)) {
        delChunk.run(row.id)
        delFts.run(row.id)
        removed++
      }
    }
    return removed
  }

  count(): number {
    const row = this.#db.prepare("SELECT count(*) AS n FROM chunks").get() as { n: number }
    return Number(row.n)
  }

  #ftsSearch(query: string, limit: number): SearchResult[] {
    const runMatch = (ftsExpr: string): SearchResult[] => {
      try {
        const rows = this.#db
          .prepare(
            `SELECT c.id, c.source, c.session_id, c.text, bm25(chunks_fts) AS rank
             FROM chunks_fts
             JOIN chunks c ON c.id = chunks_fts.id
             WHERE chunks_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?`,
          )
          .all(ftsExpr, limit) as Array<{
          id: string
          source: SearchSource
          session_id: string | null
          text: string
          rank: number
        }>
        return rows.map((r) => ({
          id: r.id,
          source: r.source,
          sessionId: r.session_id,
          text: r.text,
          // SQLite bm25() returns negative numbers where more negative = better match
          score: 1 / (1 + Math.abs(Number(r.rank))),
        }))
      } catch {
        return []
      }
    }

    const andExpr = buildFtsQuery(query, "AND")
    if (!andExpr) return []
    const exact = runMatch(andExpr)
    if (exact.length >= limit) return exact

    const orExpr = buildFtsQuery(query, "OR")
    if (!orExpr || orExpr === andExpr) return exact
    const broad = runMatch(orExpr)
    const seen = new Set(exact.map((r) => r.id))
    for (const item of broad) {
      if (!seen.has(item.id)) {
        exact.push(item)
        seen.add(item.id)
        if (exact.length >= limit) break
      }
    }
    return exact
  }

  async search(query: string, limit = 5): Promise<SearchResult[]> {
    const safeLimit = Math.min(Math.max(1, limit), 20)
    const cleanQuery = query.trim()
    if (!cleanQuery) return []

    const ftsHits = this.#ftsSearch(cleanQuery, safeLimit * 2)
    if (!this.#embedder) {
      return ftsHits.slice(0, safeLimit)
    }

    // Hybrid search: combine BM25 ranking + cosine similarity via Reciprocal Rank Fusion (RRF)
    let queryVec: number[] | null = null
    try {
      queryVec = await this.#embedder(cleanQuery)
    } catch (err) {
      console.error("[memdir:SearchIndex] query embedding failed:", err)
      return ftsHits.slice(0, safeLimit)
    }

    if (!queryVec || queryVec.length === 0) {
      return ftsHits.slice(0, safeLimit)
    }

    const rows = this.#db
      .prepare("SELECT id, source, session_id, text, embedding FROM chunks WHERE embedding IS NOT NULL")
      .all() as Array<{
      id: string
      source: SearchSource
      session_id: string | null
      text: string
      embedding: string
    }>

    const vecHits: SearchResult[] = rows
      .map((r) => {
        let vec: number[] = []
        try {
          vec = JSON.parse(r.embedding) as number[]
        } catch {
          vec = []
        }
        return {
          id: r.id,
          source: r.source,
          sessionId: r.session_id,
          text: r.text,
          score: cosineSimilarity(queryVec!, vec),
        }
      })
      .filter((r) => r.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit * 2)

    const kRrf = 60
    const rrfScores = new Map<string, { result: SearchResult; score: number }>()
    ftsHits.forEach((res, idx) => {
      const add = 1 / (kRrf + idx + 1)
      const prev = rrfScores.get(res.id)
      rrfScores.set(res.id, { result: res, score: (prev?.score ?? 0) + add })
    })
    vecHits.forEach((res, idx) => {
      const add = 1 / (kRrf + idx + 1)
      const prev = rrfScores.get(res.id)
      rrfScores.set(res.id, { result: res, score: (prev?.score ?? 0) + add })
    })

    return [...rrfScores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit)
      .map(({ result, score }) => ({ ...result, score }))
  }

  close(): void {
    this.#db.close()
  }
}
