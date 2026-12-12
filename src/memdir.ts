import fs from "node:fs"
import path from "node:path"
import { resolveMemoryDir } from "./config.js"
import {
  AgentsStore,
  DreamStore,
  MemoryStore,
  SoulStore,
  type MemoryCategory,
  type MemoryEntry,
} from "./brain.js"
import { SearchIndex, type Embedder, type SearchResult } from "./search.js"
import { buildMemoryPrompt, type PromptPreset } from "./prompt.js"
import {
  SleepWorker,
  type ConsolidateOptions,
  type ConsolidateResult,
  type DreamOptions,
  type DreamResult,
} from "./sleep.js"
import {
  PersistentSession,
  extractItemText,
  getCurrentSessionId,
  listSessions,
  readSessionItems,
  type PersistentSessionOptions,
} from "./session.js"
import {
  createAgentTools,
  createToolDefinitions,
  type CreateToolsOptions,
  type MemoryToolDefinition,
} from "./tools.js"

export interface MemdirOptions {
  /** Storage directory (defaults to `MEMDIR_HOME` env var or `~/.memdir`). */
  dir?: string
  /** Prompt preset for `buildPrompt()` (default: `"personal"`). */
  preset?: PromptPreset
  /** Enable SOUL.md persona & `style_update` tool (default: true). */
  soul?: boolean
  /** Optional custom default SOUL.md content when creating SOUL.md for the first time. */
  defaultSoul?: string
  /** Max durable operational lessons kept in AGENTS.md (default: 15). */
  maxLessons?: number
  /** Optional embedder callback for hybrid FTS5 + vector search (Reciprocal Rank Fusion). */
  embedder?: Embedder
  /** Optional secret values to block from ever being persisted into MEMORY.md. */
  knownSecrets?: readonly string[]
}

export interface ForgetResult {
  memoryDeleted: boolean
  indexEntriesRemoved: number
}

export class Memdir {
  readonly dir: string
  readonly preset: PromptPreset
  readonly soulEnabled: boolean
  readonly memory: MemoryStore
  readonly soul: SoulStore
  readonly agents: AgentsStore
  readonly dreams: DreamStore
  readonly searchIndex: SearchIndex
  readonly sleep: SleepWorker
  #initialized = false

  constructor(options: MemdirOptions = {}) {
    this.dir = resolveMemoryDir(options.dir)
    this.preset = options.preset ?? "personal"
    this.soulEnabled = options.soul ?? true

    this.memory = new MemoryStore(path.join(this.dir, "MEMORY.md"), {
      knownSecrets: options.knownSecrets,
    })
    this.soul = new SoulStore(path.join(this.dir, "SOUL.md"), {
      defaultContent: options.defaultSoul,
    })
    this.agents = new AgentsStore(path.join(this.dir, "AGENTS.md"), {
      maxLessons: options.maxLessons,
    })
    this.dreams = new DreamStore(path.join(this.dir, "dreams"))
    this.searchIndex = new SearchIndex(path.join(this.dir, "search.sqlite"), {
      embedder: options.embedder,
    })
    this.sleep = new SleepWorker({
      memory: this.memory,
      agents: this.agents,
      dreams: this.dreams,
      soul: this.soulEnabled ? this.soul : undefined,
    })
  }

  async ensureInitialized(): Promise<void> {
    if (this.#initialized) return
    await fs.promises.mkdir(this.dir, { recursive: true })
    await this.memory.ensureExists()
    await this.agents.ensureExists()
    if (this.soulEnabled) {
      await this.soul.ensureExists()
    }
    this.#initialized = true
  }

  /** Save/update a fact in MEMORY.md and mirror it into the SQLite FTS5 search index. */
  async remember(
    key: string,
    value: string,
    category: MemoryCategory | string = "fact",
  ): Promise<MemoryEntry> {
    await this.ensureInitialized()
    const saved = await this.memory.upsert(key, value, category)
    await this.searchIndex.upsert({
      id: `memory:${saved.key}`,
      source: "memory",
      text: `${saved.key}: ${saved.value}`,
    })
    return saved
  }

  /** Remove a fact from MEMORY.md AND scrub matching chunks from the search index. */
  async forget(keyOrQuery: string): Promise<ForgetResult> {
    await this.ensureInitialized()
    const memoryDeleted = await this.memory.delete(keyOrQuery)
    const indexEntriesRemoved = this.searchIndex.removeMatching(keyOrQuery)
    return { memoryDeleted, indexEntriesRemoved }
  }

  /** Search both indexed session exchanges and MEMORY.md entries. */
  async search(query: string, limit = 5): Promise<SearchResult[]> {
    await this.ensureInitialized()
    return this.searchIndex.search(query, limit)
  }

  /**
   * Build the cache-friendly memory system prompt (static persona + guidelines first,
   * dynamic MEMORY.md + AGENTS.md last).
   */
  async buildPrompt(options: {
    envContext?: string
    preset?: PromptPreset
    includeSoul?: boolean
    includeStyleTool?: boolean
  } = {}): Promise<string> {
    await this.ensureInitialized()
    const includeSoul = options.includeSoul ?? this.soulEnabled
    const [soulText, memoryBlock, agentsBlock] = await Promise.all([
      includeSoul ? this.soul.read() : Promise.resolve(""),
      this.memory.promptBlock(),
      this.agents.promptBlock(),
    ])
    return buildMemoryPrompt({
      preset: options.preset ?? this.preset,
      soul: soulText,
      memoryBlock,
      agentsBlock,
      envContext: options.envContext,
      includeStyleTool: options.includeStyleTool ?? includeSoul,
    })
  }

  /** Create a PersistentSession wired to this Memdir's directory and search index. */
  session(
    options: Omit<PersistentSessionOptions, "dir" | "onTurnIndexed" | "onSessionCleared"> = {},
  ): PersistentSession {
    return new PersistentSession({
      ...options,
      dir: this.dir,
      onTurnIndexed: async ({ user, assistant, sessionId }) => {
        await this.searchIndex.upsert({
          source: "session",
          sessionId,
          text: `user: ${user}\nassistant: ${assistant}`,
        })
      },
      onSessionCleared: async (sessionId) => {
        this.searchIndex.removeBySession(sessionId)
      },
    })
  }

  /** Return `@openai/agents`-ready memory tools (`memory_write`, `memory_delete`, `memory_search`, `style_update`). */
  tools(options: CreateToolsOptions = {}) {
    return createAgentTools(this, options)
  }

  /** Return raw JSON-Schema tool definitions + async handlers for custom/non-OpenAI LLM loops. */
  toolDefinitions(options: CreateToolsOptions = {}): MemoryToolDefinition[] {
    return createToolDefinitions(this, options)
  }

  /** Dispatch a tool call by name from any LLM SDK (OpenAI, Gemini, Anthropic, etc.). */
  async executeTool(
    name: string,
    args: Record<string, unknown> = {},
    options: CreateToolsOptions = {},
  ): Promise<string> {
    const def = this.toolDefinitions(options).find((t) => t.name === name)
    if (!def) return `Error: unknown memdir tool '${name}'.`
    return def.execute(args)
  }

  async #readNewSessionMessages(
    sessionId: string | undefined,
    watermarkPrefix: string,
  ): Promise<{
    sessionId: string | null
    messages: Array<{ role: string; content: string; timestamp?: string }>
    nextWatermark: number
  }> {
    const resolvedId = sessionId ?? (await getCurrentSessionId(this.dir))
    if (!resolvedId) {
      return { sessionId: null, messages: [], nextWatermark: 0 }
    }
    const items = await readSessionItems(this.dir, resolvedId)
    const metaKey = `${watermarkPrefix}:${resolvedId}`
    const prev = Number(this.searchIndex.getMeta(metaKey) ?? "0") || 0
    const slice = items.slice(prev)
    const messages: Array<{ role: string; content: string; timestamp?: string }> = []
    for (const item of slice) {
      if (item.type === "compaction_marker" || item.type === "reasoning") continue
      if (item.role !== "user" && item.role !== "assistant" && item.role !== "model") continue
      const text = extractItemText(item)
      if (!text) continue
      messages.push({
        role: item.role,
        content: text,
        timestamp: typeof item._savedAt === "string" ? item._savedAt.slice(0, 16).replace("T", " ") : undefined,
      })
    }
    return { sessionId: resolvedId, messages, nextWatermark: items.length }
  }

  /**
   * Run Idle Memory Consolidation (ADD / UPDATE / DELETE / NOOP, NOOP-first).
   * Omit `messages` to automatically read only new turns since the last run.
   */
  async consolidate(
    options: Omit<ConsolidateOptions, "messages"> & {
      messages?: ConsolidateOptions["messages"]
      sessionId?: string
    },
  ): Promise<ConsolidateResult> {
    await this.ensureInitialized()
    let messages = options.messages
    let watermarkKey: string | null = null
    let nextWatermark = 0

    if (!messages) {
      const loaded = await this.#readNewSessionMessages(options.sessionId, "consolidate")
      messages = loaded.messages
      if (loaded.sessionId) {
        watermarkKey = `consolidate:${loaded.sessionId}`
        nextWatermark = loaded.nextWatermark
      }
    }

    const res = await this.sleep.consolidate({ ...options, messages })
    if (res.status === "ok") {
      if (watermarkKey && nextWatermark > 0) {
        this.searchIndex.setMeta(watermarkKey, String(nextWatermark))
      }
      // Keep search index aligned with updated MEMORY.md
      for (const key of res.deletedKeys) {
        this.searchIndex.removeById(`memory:${key}`)
      }
      if (res.upsertedKeys.length > 0) {
        const entries = await this.memory.list()
        const upsertedSet = new Set(res.upsertedKeys)
        for (const entry of entries) {
          if (upsertedSet.has(entry.key)) {
            await this.searchIndex.upsert({
              id: `memory:${entry.key}`,
              source: "memory",
              text: `${entry.key}: ${entry.value}`,
            })
          }
        }
      }
    }
    return res
  }

  /**
   * Run Nightly Reflection / Dreaming (concrete quirks -> AGENTS.md + dated dream note).
   * Omit `messages` to automatically read only new turns since the last dream.
   */
  async dream(
    options: Omit<DreamOptions, "messages"> & {
      messages?: DreamOptions["messages"]
      sessionId?: string
    },
  ): Promise<DreamResult> {
    await this.ensureInitialized()
    let messages = options.messages
    let watermarkKey: string | null = null
    let nextWatermark = 0

    if (!messages) {
      const loaded = await this.#readNewSessionMessages(options.sessionId, "dream")
      messages = loaded.messages
      if (loaded.sessionId) {
        watermarkKey = `dream:${loaded.sessionId}`
        nextWatermark = loaded.nextWatermark
      }
    }

    const res = await this.sleep.dream({ ...options, messages })
    if (res.status === "ok" && watermarkKey && nextWatermark > 0) {
      this.searchIndex.setMeta(watermarkKey, String(nextWatermark))
    }
    return res
  }

  /** One-shot backfill of existing JSONL sessions and MEMORY.md into SQLite FTS5. */
  async reindexAll(): Promise<{ sessionsIndexed: number; memoriesIndexed: number }> {
    await this.ensureInitialized()
    let sessionsIndexed = 0
    const sessions = await listSessions(this.dir)
    for (const s of sessions) {
      const items = await readSessionItems(this.dir, s.id)
      let pendingUser: string | null = null
      for (const item of items) {
        const text = extractItemText(item)
        if (!text) continue
        if (item.role === "user") {
          pendingUser = text
        } else if ((item.role === "assistant" || item.role === "model") && pendingUser) {
          await this.searchIndex.upsert({
            source: "session",
            sessionId: s.id,
            text: `user: ${pendingUser}\nassistant: ${text}`,
          })
          sessionsIndexed++
          pendingUser = null
        }
      }
    }

    let memoriesIndexed = 0
    for (const entry of await this.memory.list()) {
      if (!entry.key && !entry.value) continue
      await this.searchIndex.upsert({
        id: entry.key ? `memory:${entry.key}` : undefined,
        source: "memory",
        text: entry.key ? `${entry.key}: ${entry.value}` : entry.value,
      })
      memoriesIndexed++
    }

    return { sessionsIndexed, memoriesIndexed }
  }

  /** Close the underlying SQLite handle cleanly. */
  close(): void {
    this.searchIndex.close()
  }
}

export function createMemdir(options: MemdirOptions = {}): Memdir {
  return new Memdir(options)
}
