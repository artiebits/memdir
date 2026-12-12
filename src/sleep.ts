import { AgentsStore, DreamStore, MemoryStore, SoulStore } from "./brain.js"

export type TextCompleter = (prompt: string) => Promise<string>

export interface TranscriptMessage {
  role: "user" | "assistant" | string
  content: string
  timestamp?: string
}

export interface ConsolidateOptions {
  complete: TextCompleter
  messages: TranscriptMessage[]
  coreRules?: string
  todayIso?: string
  timezone?: string
}

export interface ConsolidateResult {
  status: "ok" | "skipped" | "error"
  upserted: number
  deleted: number
  upsertedKeys: string[]
  deletedKeys: string[]
  reason?: string
}

export interface DreamOptions {
  complete: TextCompleter
  messages: TranscriptMessage[]
  activitySummary?: string[]
  coreRules?: string
  dayIso?: string
  timezone?: string
}

export interface DreamResult {
  status: "ok" | "skipped" | "error"
  summary: string
  lessonsAdded: number
  lessonsRemoved: number
  dreamFile?: string
  reason?: string
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  let text = (raw ?? "").trim()
  if (!text) return null
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim()
  }
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (start === -1 || end <= start) return null
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
}

function formatTranscript(messages: TranscriptMessage[]): string {
  return messages
    .map((m) => {
      const who = m.role === "assistant" || m.role === "model" ? "Assistant" : "User"
      const prefix = m.timestamp ? `[${m.timestamp}] ${who}` : who
      return `${prefix}: ${m.content.slice(0, 900)}`
    })
    .join("\n")
}

/**
 * Sleep-time compute worker:
 * - `consolidate()`: Idle Memory Consolidation (ADD / UPDATE / DELETE / NOOP, NOOP-first)
 * - `dream()`: Nightly reflection pass (concrete quirks -> AGENTS.md, dated dream note)
 */
export class SleepWorker {
  readonly memory: MemoryStore
  readonly agents: AgentsStore
  readonly dreams: DreamStore
  readonly soul?: SoulStore

  constructor(stores: {
    memory: MemoryStore
    agents: AgentsStore
    dreams: DreamStore
    soul?: SoulStore
  }) {
    this.memory = stores.memory
    this.agents = stores.agents
    this.dreams = stores.dreams
    this.soul = stores.soul
  }

  async consolidate(options: ConsolidateOptions): Promise<ConsolidateResult> {
    if (options.messages.length === 0) {
      return { status: "skipped", upserted: 0, deleted: 0, upsertedKeys: [], deletedKeys: [], reason: "no_messages" }
    }

    const snapshotMs = performance.now()
    const today = options.todayIso ?? new Date().toISOString().slice(0, 10)
    const currentMemory = await this.memory.read()
    const currentSoul = this.soul ? await this.soul.read() : "(none)"
    const coreRules = options.coreRules?.trim() || "(none provided)"
    const transcript = formatTranscript(options.messages.slice(-80))

    const prompt = [
      "You are the background memory consolidator for a personal AI agent.",
      `Today's date: ${today}${options.timezone ? ` (timezone: ${options.timezone})` : ""}.`,
      "",
      "Review Current MEMORY.md, Current SOUL.md, and the New messages below.",
      "For every candidate detail, decide ADD, UPDATE, DELETE, or NOOP. Default to NOOP.",
      "",
      "What belongs in MEMORY.md (personal context about the user ONLY):",
      "- category 'fact': profile and durable facts (name, area, household, setup, devices)",
      "- category 'preference': personal likes, dislikes, and life preferences",
      "- category 'commitment': ongoing trips, plans, or goals (convert relative dates to exact dates)",
      "",
      "What NEVER belongs in MEMORY.md (always NOOP, and DELETE if already present):",
      "- Assistant behavior, tone, formatting, verification, or tool-use rules. Those belong in SOUL.md or core rules.",
      "- Anything whose intent is already captured in MEMORY.md, SOUL.md, or core rules, even in different words.",
      "- Secrets, passwords, API keys, or transient one-off chatter.",
      "",
      "Cleanup rules:",
      "- Merge duplicate or overlapping keys by updating one key and listing redundant keys in 'deletes'.",
      "- Delete completed/cancelled commitments or misplaced assistant-behavior rules.",
      "- Keep values concise (one clear sentence or phrase).",
      "- If nothing durable changed, return empty lists (NOOP).",
      "",
      'Return strict JSON with exactly these keys: {"upserts": [{"key": "snake_case", "value": "...", "category": "fact|preference|commitment"}], "deletes": ["old_key"]}',
      "",
      `Core rules (read-only, never copy into MEMORY.md):\n${coreRules}`,
      "",
      `Current SOUL.md (read-only, never duplicate into MEMORY.md):\n${currentSoul}`,
      "",
      `Current MEMORY.md:\n${currentMemory}`,
      "",
      `New messages:\n${transcript}`,
    ].join("\n")

    let raw: string
    try {
      raw = await options.complete(prompt)
    } catch {
      return { status: "error", upserted: 0, deleted: 0, upsertedKeys: [], deletedKeys: [], reason: "model_failed" }
    }

    const data = parseJsonObject(raw)
    if (!data) {
      return { status: "error", upserted: 0, deleted: 0, upsertedKeys: [], deletedKeys: [], reason: "invalid_json" }
    }

    const deletedKeys: string[] = []
    for (const rawKey of Array.isArray(data.deletes) ? data.deletes : []) {
      const key = String(rawKey ?? "").trim()
      if (!key || this.memory.keyUpdatedAfter(key, snapshotMs)) continue
      if (await this.memory.delete(key)) {
        deletedKeys.push(key)
      }
    }

    const upsertedKeys: string[] = []
    for (const item of Array.isArray(data.upserts) ? data.upserts : []) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      const key = String(rec.key ?? "").trim()
      const val = String(rec.value ?? "").trim()
      const cat = String(rec.category ?? "fact").trim()
      if (!key || !val) continue
      if (this.memory.keyUpdatedAfter(key, snapshotMs)) continue
      try {
        const saved = await this.memory.upsert(key, val, cat)
        upsertedKeys.push(saved.key)
      } catch {
        // Secret guard or invalid value — skip safely
      }
    }

    return {
      status: "ok",
      upserted: upsertedKeys.length,
      deleted: deletedKeys.length,
      upsertedKeys,
      deletedKeys,
    }
  }

  async dream(options: DreamOptions): Promise<DreamResult> {
    if (options.messages.length === 0) {
      return { status: "skipped", summary: "", lessonsAdded: 0, lessonsRemoved: 0, reason: "no_messages" }
    }

    const dayIso = options.dayIso ?? new Date().toISOString().slice(0, 10)
    const currentAgents = await this.agents.read()
    const currentMemory = await this.memory.read()
    const currentSoul = this.soul ? await this.soul.read() : "(none)"
    const coreRules = options.coreRules?.trim() || "(none provided)"
    const activity = options.activitySummary?.length ? options.activitySummary.join("\n") : "(none)"
    const transcript = formatTranscript(options.messages.slice(-100))

    const prompt = [
      "You are running a nightly reflection pass for an AI agent.",
      `Date: ${dayIso}${options.timezone ? ` (timezone: ${options.timezone})` : ""}.`,
      "",
      "Review the conversation and tool activity to identify:",
      "1. What worked well.",
      "2. Any ruptures: user corrections, mistakes, or failed tools.",
      "3. At most 0 to 2 specific, discovered operational lessons worth adding to AGENTS.md. Default to NOOP (empty list).",
      "   - ONLY add concrete site/tool quirks or workflow discoveries NOT already covered by Core rules or SOUL.md.",
      "   - NEVER restate generic core rules or store personal user facts/tone preferences here.",
      "4. Prune any existing line in AGENTS.md that duplicates Core rules, SOUL.md, or another lesson (copy exact line text in 'lessons_remove').",
      "",
      'Return strict JSON: {"summary": "2-3 sentence recap", "worked_well": ["..."], "ruptures": ["..."], "lessons_add": ["..."], "lessons_remove": ["..."]}',
      "",
      `Core rules (read-only, NEVER repeat in AGENTS.md):\n${coreRules}`,
      "",
      `Current SOUL.md (read-only, NEVER repeat in AGENTS.md):\n${currentSoul}`,
      "",
      `Current AGENTS.md:\n${currentAgents}`,
      "",
      `Current MEMORY.md (read-only context):\n${currentMemory}`,
      "",
      `Recent tool activity:\n${activity}`,
      "",
      `Conversation:\n${transcript}`,
    ].join("\n")

    let raw: string
    try {
      raw = await options.complete(prompt)
    } catch {
      return { status: "error", summary: "", lessonsAdded: 0, lessonsRemoved: 0, reason: "model_failed" }
    }

    const data = parseJsonObject(raw)
    if (!data) {
      return { status: "error", summary: "", lessonsAdded: 0, lessonsRemoved: 0, reason: "invalid_json" }
    }

    const summary = String(data.summary ?? "").trim()
    const worked = (Array.isArray(data.worked_well) ? data.worked_well : [])
      .map((x) => String(x ?? "").trim())
      .filter(Boolean)
      .slice(0, 5)
    const ruptures = (Array.isArray(data.ruptures) ? data.ruptures : [])
      .map((x) => String(x ?? "").trim())
      .filter(Boolean)
      .slice(0, 5)
    const lessonsAdd = (Array.isArray(data.lessons_add) ? data.lessons_add : [])
      .map((x) => String(x ?? "").trim())
      .filter(Boolean)
      .slice(0, 2)
    const lessonsRemove = (Array.isArray(data.lessons_remove) ? data.lessons_remove : [])
      .map((x) => String(x ?? "").trim())
      .filter(Boolean)

    const lessonRes = await this.agents.updateLessons({
      add: lessonsAdd,
      remove: lessonsRemove,
    })

    const dreamLines = [`# Dream (${dayIso})`, ""]
    if (summary) dreamLines.push(summary, "")
    if (worked.length > 0) {
      dreamLines.push("## Worked well", ...worked.map((w) => `- ${w}`), "")
    }
    if (ruptures.length > 0) {
      dreamLines.push("## Ruptures & corrections", ...ruptures.map((r) => `- ${r}`), "")
    }
    if (lessonsAdd.length > 0) {
      dreamLines.push("## Lessons added to AGENTS.md", ...lessonsAdd.map((l) => `- ${l}`), "")
    }
    const dreamFile = await this.dreams.writeDream(dayIso, dreamLines.join("\n"))

    return {
      status: "ok",
      summary,
      lessonsAdded: lessonRes.added,
      lessonsRemoved: lessonRes.removed,
      dreamFile,
    }
  }
}
