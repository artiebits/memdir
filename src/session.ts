import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { AgentInputItem, Session } from "@openai/agents"
import { WriteQueue, atomicWrite, fastAppend, readSafe, parseJsonl } from "./fs-utils.js"
import { resolveMemoryDir } from "./config.js"

// ---------------------------------------------------------------------------
// SDK-agnostic session item types (duck-type compatible with @openai/agents)
// ---------------------------------------------------------------------------

export interface ContentPart {
  type: string
  text?: string
  [key: string]: unknown
}

export interface SessionItem {
  type?: string
  role?: string
  status?: string
  content?: string | ContentPart[]
  call_id?: string
  [key: string]: unknown
}

export interface SessionEntry {
  id: string
  createdAt: string
  lastActiveAt: string
}

interface SessionIndexData {
  current: string | null
  sessions: SessionEntry[]
}

interface CompactionMarker {
  type: "compaction_marker"
  timestamp: string
  summary: string
  keptSince?: string
  retainCount: number
}

type PersistedItem = (SessionItem & { _savedAt?: string }) | CompactionMarker

export interface CompactionClient {
  chat: {
    completions: {
      create(options: {
        model: string
        messages: { role: string; content: string }[]
      }): Promise<{ choices: [{ message: { content: string } }] }>
    }
  }
}

export interface PersistentSessionOptions {
  sessionId?: string
  dir?: string
  initialItems?: SessionItem[]
  onCompact?: (text: string) => Promise<string | null | undefined>
  /** Optional OpenAI-compatible client for built-in summarization. */
  compactionClient?: CompactionClient
  compactionModel?: string
  /** Optional hook called whenever a completed assistant turn is added. */
  onTurnIndexed?: (exchange: { user: string; assistant: string; sessionId: string }) => Promise<void> | void
  /** Optional hook called when clearSession() runs. */
  onSessionCleared?: (sessionId: string) => Promise<void> | void
  /** Trigger compaction when non-user items reach this count (default 25). */
  compactionThreshold?: number
  /** Target number of recent items to retain verbatim after compaction (default 12). */
  retainItems?: number
  /** Max items restored into context on restart (default 50). */
  maxContextItems?: number
}

const COMPACTION_PROMPT = [
  "Respond with plain text only. Do not call any tools.",
  "Summarize the conversation so far inside <summary>...</summary> tags so the agent can continue naturally.",
  "Preserve: user facts/constraints, key decisions, open threads, exact dates/prices/URLs, and what was being worked on at the end.",
  "Be concise and factual.",
].join("\n")

export function formatCompactionSummary(raw: string): string {
  let text = raw.replace(/<analysis>[\s\S]*?<\/analysis>/gi, "")
  const match = text.match(/<summary>([\s\S]*?)<\/summary>/i)
  if (match) text = match[1]
  return text.trim()
}

export function extractItemText(item: SessionItem): string | null {
  const content = item.content
  if (!content) return null
  if (typeof content === "string") return content.trim() || null
  if (Array.isArray(content)) {
    const joined = content
      .filter((c) => c && (c.type === "input_text" || c.type === "output_text" || c.type === "text"))
      .map((c) => c.text ?? "")
      .join(" ")
      .trim()
    return joined || null
  }
  return null
}

export function extractLatestExchange(
  items: SessionItem[],
): { user: string; assistant: string } | null {
  let assistant: string | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    const text = extractItemText(item)
    if (!text) continue
    if (assistant === null && (item.role === "assistant" || item.role === "model")) {
      assistant = text
    } else if (assistant !== null && item.role === "user") {
      return { user: text, assistant }
    }
  }
  return null
}

function isToolOutputItem(item: SessionItem): boolean {
  const t = String(item.type ?? "").toLowerCase()
  const role = String(item.role ?? "").toLowerCase()
  return (
    t === "function_call_output" ||
    t === "tool_result" ||
    t === "tool_response" ||
    role === "tool"
  )
}

function isToolCallItem(item: SessionItem): boolean {
  const t = String(item.type ?? "").toLowerCase()
  return t === "function_call" || t === "tool_call"
}

/**
 * Find a compaction split index near `items.length - retainItems` that NEVER
 * severs a tool call from its tool output.
 */
export function findSafeCompactionSplit(items: SessionItem[], retainItems: number): number {
  if (items.length <= retainItems) return 0
  let split = items.length - retainItems

  // Walk backward while the kept prefix starts on an orphaned tool output
  // or while the compacted tail ends on a dangling tool call.
  while (
    split > 0 &&
    (isToolOutputItem(items[split]) || isToolCallItem(items[split - 1]))
  ) {
    split--
  }
  return split
}

function stripInternalMeta(item: SessionItem & { _savedAt?: string }): SessionItem {
  if (!("_savedAt" in item)) return item
  const copy = { ...item }
  delete copy._savedAt
  return copy
}

// ---------------------------------------------------------------------------
// SessionIndex — owns sessions.json
// ---------------------------------------------------------------------------

class SessionIndex {
  #dir: string
  #queue = new WriteQueue()

  constructor(dir: string) {
    this.#dir = dir
  }

  get #indexPath(): string {
    return path.join(this.#dir, "sessions.json")
  }

  async #ensureDir(): Promise<void> {
    await fs.promises.mkdir(this.#dir, { recursive: true })
  }

  async read(): Promise<SessionIndexData> {
    await this.#ensureDir()
    const text = await readSafe(this.#indexPath)
    if (text) {
      try {
        return JSON.parse(text) as SessionIndexData
      } catch {
        // corrupt file — fall through to bootstrap
      }
    }
    const bootstrapped = await this.#bootstrap()
    if (bootstrapped) return this.read()
    return { current: null, sessions: [] }
  }

  async #bootstrap(): Promise<boolean> {
    let dirents: fs.Dirent[]
    try {
      dirents = await fs.promises.readdir(this.#dir, { withFileTypes: true })
    } catch {
      return false
    }
    const sessionFiles = dirents.filter(
      (d) => d.isFile() && /^session-[a-zA-Z0-9_-]+\.jsonl$/.test(d.name),
    )
    if (sessionFiles.length === 0) return false

    const entries = await Promise.all(
      sessionFiles.map(async (d) => {
        const id = d.name.replace(/^session-/, "").replace(/\.jsonl$/, "")
        const fp = path.join(this.#dir, d.name)
        const { mtimeMs, birthtimeMs } = await fs.promises.stat(fp)
        return {
          id,
          createdAt: new Date(birthtimeMs).toISOString(),
          lastActiveAt: new Date(mtimeMs).toISOString(),
        }
      }),
    )
    entries.sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt))
    const data: SessionIndexData = { current: entries[0].id, sessions: entries }
    await atomicWrite(this.#indexPath, JSON.stringify(data, null, 2) + "\n")
    return true
  }

  async currentSessionId(): Promise<string | null> {
    return (await this.read()).current ?? null
  }

  async create(sessionId: string): Promise<void> {
    await this.#queue.run(async () => {
      await this.#ensureDir()
      const data = await this.read()
      const now = new Date().toISOString()
      data.sessions.push({ id: sessionId, createdAt: now, lastActiveAt: now })
      data.current = sessionId
      await atomicWrite(this.#indexPath, JSON.stringify(data, null, 2) + "\n")
    })
  }

  async activate(sessionId: string): Promise<void> {
    await this.#queue.run(async () => {
      await this.#ensureDir()
      const data = await this.read()
      if (!data.sessions.some((s) => s.id === sessionId)) {
        const now = new Date().toISOString()
        data.sessions.push({ id: sessionId, createdAt: now, lastActiveAt: now })
      }
      data.current = sessionId
      await atomicWrite(this.#indexPath, JSON.stringify(data, null, 2) + "\n")
    })
  }

  async touch(sessionId: string): Promise<void> {
    await this.#queue.run(async () => {
      await this.#ensureDir()
      const data = await this.read()
      const entry = data.sessions.find((s) => s.id === sessionId)
      if (entry) entry.lastActiveAt = new Date().toISOString()
      await atomicWrite(this.#indexPath, JSON.stringify(data, null, 2) + "\n")
    })
  }
}

export async function getCurrentSessionId(dir: string): Promise<string | null> {
  const text = await readSafe(path.join(dir, "sessions.json"))
  if (!text) return null
  try {
    return (JSON.parse(text) as SessionIndexData).current ?? null
  } catch {
    return null
  }
}

export async function listSessions(dir: string): Promise<SessionEntry[]> {
  const text = await readSafe(path.join(dir, "sessions.json"))
  if (!text) return []
  try {
    return (JSON.parse(text) as SessionIndexData).sessions ?? []
  } catch {
    return []
  }
}

export async function readSessionItems(dir: string, sessionId: string): Promise<SessionItem[]> {
  const fp = path.join(dir, `session-${sessionId}.jsonl`)
  return parseJsonl<SessionItem>(await readSafe(fp))
}

// ---------------------------------------------------------------------------
// JsonlSessionStore — append-only session-<id>.jsonl
// ---------------------------------------------------------------------------

class JsonlSessionStore {
  #dir: string

  constructor(dir: string) {
    this.#dir = dir
  }

  getFilePath(sessionId: string): string {
    return path.join(this.#dir, `session-${sessionId}.jsonl`)
  }

  async load(sessionId: string): Promise<PersistedItem[]> {
    await fs.promises.mkdir(this.#dir, { recursive: true })
    return parseJsonl<PersistedItem>(await readSafe(this.getFilePath(sessionId)))
  }

  async append(sessionId: string, items: PersistedItem[]): Promise<void> {
    if (items.length === 0) return
    const jsonl = items.map((i) => JSON.stringify(i)).join("\n") + "\n"
    await fastAppend(this.getFilePath(sessionId), jsonl)
  }

  async replace(sessionId: string, items: PersistedItem[]): Promise<void> {
    const jsonl = items.length ? items.map((i) => JSON.stringify(i)).join("\n") + "\n" : ""
    await atomicWrite(this.getFilePath(sessionId), jsonl)
  }
}

// ---------------------------------------------------------------------------
// PersistentSession
// ---------------------------------------------------------------------------

export class PersistentSession implements Session {
  #items: Array<SessionItem & { _savedAt?: string }> = []
  #sessionId!: string
  #store: JsonlSessionStore
  #index: SessionIndex
  #queue = new WriteQueue()
  #readyPromise: Promise<void>
  #onCompact?: (text: string) => Promise<string | null | undefined>
  #onTurnIndexed?: PersistentSessionOptions["onTurnIndexed"]
  #onSessionCleared?: PersistentSessionOptions["onSessionCleared"]
  #compactionThreshold: number
  #retainItems: number
  #maxContextItems: number
  #compacting = false

  constructor(options: PersistentSessionOptions = {}) {
    const dir = resolveMemoryDir(options.dir)
    this.#store = new JsonlSessionStore(dir)
    this.#index = new SessionIndex(dir)
    this.#compactionThreshold = Math.max(4, options.compactionThreshold ?? 25)
    this.#retainItems = Math.max(2, options.retainItems ?? 12)
    this.#maxContextItems = Math.max(this.#retainItems, options.maxContextItems ?? 50)
    this.#onTurnIndexed = options.onTurnIndexed
    this.#onSessionCleared = options.onSessionCleared

    if (options.onCompact) {
      this.#onCompact = options.onCompact
    } else if (options.compactionClient && options.compactionModel) {
      const client = options.compactionClient
      const model = options.compactionModel
      this.#onCompact = async (text: string) => {
        const res = await client.chat.completions.create({
          model,
          messages: [
            { role: "system", content: COMPACTION_PROMPT },
            { role: "user", content: text },
          ],
        })
        return formatCompactionSummary(res.choices[0].message.content)
      }
    }

    this.#readyPromise = this.#init(options.sessionId, options.initialItems ?? [])
  }

  async #init(sessionId: string | undefined, initialItems: SessionItem[]): Promise<void> {
    let resolvedId: string
    if (sessionId) {
      resolvedId = sessionId
      await this.#index.activate(resolvedId)
    } else {
      const current = await this.#index.currentSessionId()
      if (!current) {
        resolvedId = randomUUID()
        await this.#index.create(resolvedId)
      } else {
        resolvedId = current
        await this.#index.activate(resolvedId)
      }
    }
    this.#sessionId = resolvedId

    const rawPersisted = await this.#store.load(resolvedId)

    // Find safe replay boundary: last completed assistant message or compaction marker.
    // Excludes orphaned tool calls from an interrupted crash turn.
    let safeEndIdx = -1
    for (let i = rawPersisted.length - 1; i >= 0; i--) {
      const item = rawPersisted[i]
      if (item.type === "compaction_marker") {
        safeEndIdx = i
        break
      }
      const role = (item as SessionItem).role
      const status = (item as SessionItem).status
      if (
        (role === "assistant" || role === "model") &&
        (status === undefined || status === "completed")
      ) {
        safeEndIdx = i
        break
      }
    }
    const safeItems = safeEndIdx >= 0 ? rawPersisted.slice(0, safeEndIdx + 1) : []

    let lastMarkerIdx = -1
    for (let i = safeItems.length - 1; i >= 0; i--) {
      if (safeItems[i].type === "compaction_marker") {
        lastMarkerIdx = i
        break
      }
    }

    if (lastMarkerIdx >= 0) {
      const marker = safeItems[lastMarkerIdx] as CompactionMarker
      const beforeMarker = safeItems
        .slice(0, lastMarkerIdx)
        .filter((i) => i.type !== "reasoning" && i.type !== "compaction_marker") as Array<
        SessionItem & { _savedAt?: string }
      >
      const afterMarker = safeItems
        .slice(lastMarkerIdx + 1)
        .filter((i) => i.type !== "reasoning" && i.type !== "compaction_marker") as Array<
        SessionItem & { _savedAt?: string }
      >

      const keptBefore = marker.keptSince
        ? beforeMarker.filter((i) => i._savedAt && i._savedAt >= marker.keptSince!)
        : beforeMarker.slice(-marker.retainCount)

      const summaryMsg: SessionItem & { _savedAt?: string } = {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: `[Summary of earlier conversation]\n\n${marker.summary}`,
          },
        ],
        _savedAt: marker.timestamp,
      }

      const combined = [...keptBefore, ...afterMarker]
      const tail = combined.slice(-this.#maxContextItems)
      this.#items = [summaryMsg, ...tail]
    } else {
      const persisted = safeItems.filter(
        (i) => i.type !== "reasoning" && i.type !== "compaction_marker",
      ) as Array<SessionItem & { _savedAt?: string }>

      if (persisted.length > 0) {
        this.#items = persisted.slice(-this.#maxContextItems)
      } else if (initialItems.length > 0) {
        const ts = new Date().toISOString()
        const stamped = initialItems.slice(-this.#maxContextItems).map((i) => ({ ...i, _savedAt: ts }))
        this.#items = stamped
        await this.#store.replace(resolvedId, stamped)
      }
    }
  }

  async getSessionId(): Promise<string> {
    await this.#readyPromise
    return this.#sessionId
  }

  async getItems(limit?: number): Promise<AgentInputItem[]> {
    await this.#readyPromise
    const visible = this.#items
      .filter((item) => item.type !== "reasoning")
      .map(stripInternalMeta)
    const slice = limit !== undefined && limit > 0 ? visible.slice(-limit) : visible
    return slice as unknown as AgentInputItem[]
  }

  /** Convenience helper for any LLM SDK: append one user + assistant turn cleanly. */
  async addTurn(userText: string, assistantText: string): Promise<void> {
    const items: SessionItem[] = []
    if (userText.trim()) {
      items.push({ type: "message", role: "user", content: userText })
    }
    if (assistantText.trim()) {
      items.push({
        type: "message",
        role: "assistant",
        status: "completed",
        content: assistantText,
      })
    }
    if (items.length > 0) {
      await this.addItems(items as unknown as AgentInputItem[])
    }
  }

  /** Convenience helper for any LLM SDK: append a single user or assistant message. */
  async addMessage(role: "user" | "assistant", content: string): Promise<void> {
    if (!content.trim()) return
    const item: SessionItem =
      role === "assistant"
        ? { type: "message", role: "assistant", status: "completed", content }
        : { type: "message", role: "user", content }
    await this.addItems([item] as unknown as AgentInputItem[])
  }

  async addItems(items: AgentInputItem[] | SessionItem[]): Promise<void> {
    await this.#readyPromise
    if (items.length === 0) return

    const normalized = items as SessionItem[]
    await this.#queue.run(async () => {
      const ts = new Date().toISOString()
      const stamped = normalized.map((i) => ({ ...i, _savedAt: ts }))
      this.#items.push(...stamped)
      await this.#store.append(this.#sessionId, stamped)
      await this.#index.touch(this.#sessionId)
    })

    if (
      this.#onTurnIndexed &&
      normalized.some((i) => i.role === "assistant" || i.role === "model")
    ) {
      const exchange = extractLatestExchange(this.#items)
      if (exchange) {
        await Promise.resolve(
          this.#onTurnIndexed({ ...exchange, sessionId: this.#sessionId }),
        ).catch((err) => console.error("[memdir:PersistentSession] index hook failed:", err))
      }
    }

    await this.compact()
  }

  async popItem(): Promise<AgentInputItem | undefined> {
    await this.#readyPromise
    return this.#queue.run(async () => {
      const popped = this.#items.pop()
      await this.#store.replace(this.#sessionId, this.#items)
      return popped ? (stripInternalMeta(popped) as unknown as AgentInputItem) : undefined
    })
  }

  async clearSession(): Promise<void> {
    await this.#readyPromise
    await this.#queue.run(async () => {
      this.#items = []
      await this.#store.replace(this.#sessionId, [])
    })
    if (this.#onSessionCleared) {
      await this.#onSessionCleared(this.#sessionId)
    }
  }

  /** Run context compaction if threshold is reached (or unconditionally with `{ force: true }`). */
  async compact({ force = false }: { force?: boolean } = {}): Promise<boolean> {
    if (!this.#onCompact || this.#compacting) return false
    await this.#readyPromise

    const nonUserCount = this.#items.filter((item) => item.role !== "user").length
    if (!force && nonUserCount < this.#compactionThreshold) return false

    const splitIdx = findSafeCompactionSplit(this.#items, this.#retainItems)
    if (splitIdx < 2) return false

    this.#compacting = true
    try {
      const toCompact = this.#items.slice(0, splitIdx)
      const toKeep = this.#items.slice(splitIdx)

      const transcript = toCompact
        .map((item) => {
          const text = extractItemText(item)
          if (!text) return null
          const who = item.role === "user" ? "User" : "Assistant"
          return `${who}: ${text}`
        })
        .filter((line): line is string => line !== null)
        .join("\n")

      if (!transcript.trim()) return false

      const summary = await this.#onCompact(transcript)
      if (!summary || !summary.trim()) return false

      const now = new Date().toISOString()
      const summaryItem: SessionItem & { _savedAt?: string } = {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: `[Summary of earlier conversation]\n\n${summary.trim()}`,
          },
        ],
        _savedAt: now,
      }

      const marker: CompactionMarker = {
        type: "compaction_marker",
        timestamp: now,
        summary: summary.trim(),
        keptSince: toKeep[0]?._savedAt,
        retainCount: toKeep.length,
      }

      await this.#queue.run(async () => {
        await this.#store.append(this.#sessionId, [marker])
        this.#items = [summaryItem, ...toKeep]
      })
      return true
    } finally {
      this.#compacting = false
    }
  }
}
