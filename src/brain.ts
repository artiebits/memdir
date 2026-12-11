import fs from "node:fs"
import path from "node:path"
import { WriteQueue, atomicWrite, readSafe } from "./fs-utils.js"
import { detectSecret } from "./safety.js"

// ---------------------------------------------------------------------------
// MEMORY.md — structured keyed long-term memory
// ---------------------------------------------------------------------------

export type MemoryCategory = "fact" | "preference" | "commitment"

export const MEMORY_SECTIONS = [
  "Profile & Facts",
  "Preferences",
  "Commitments",
] as const

export type MemorySection = (typeof MEMORY_SECTIONS)[number]

export interface MemoryEntry {
  key: string
  value: string
  category: MemoryCategory
}

const DEFAULT_MEMORY_MD = `# MEMORY.md

## Profile & Facts
(none yet)

## Preferences
(none yet)

## Commitments
(none yet)
`

const KEY_LINE_RE = /^[-*•]\s+(?:\*\*)?([a-zA-Z0-9_.-]+)(?:\*\*)?\s*:\s*(.+)$/

export function normalizeKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
  return cleaned || "note"
}

function sectionForCategory(category?: string): MemorySection {
  const cat = (category ?? "fact").trim().toLowerCase()
  if (cat === "preference" || cat === "preferences") return "Preferences"
  if (
    cat === "commitment" ||
    cat === "commitments" ||
    cat === "plan" ||
    cat === "plans" ||
    cat === "goal" ||
    cat === "goals"
  ) {
    return "Commitments"
  }
  return "Profile & Facts"
}

function categoryForSection(section: MemorySection): MemoryCategory {
  if (section === "Preferences") return "preference"
  if (section === "Commitments") return "commitment"
  return "fact"
}

type BucketItem = [key: string | null, value: string]

export class MemoryStore {
  readonly filePath: string
  #queue = new WriteQueue()
  #keyUpdatedMs = new Map<string, number>()
  #knownSecrets: readonly string[]

  constructor(filePath: string, options: { knownSecrets?: readonly string[] } = {}) {
    this.filePath = filePath
    this.#knownSecrets = options.knownSecrets ?? []
  }

  async ensureExists(): Promise<void> {
    try {
      await fs.promises.access(this.filePath)
    } catch {
      await atomicWrite(this.filePath, DEFAULT_MEMORY_MD)
    }
  }

  async read(): Promise<string> {
    await this.ensureExists()
    return (await readSafe(this.filePath)).trim()
  }

  /** Return MEMORY.md body nested under an H3 heading (shifts `## ` to `#### `). */
  async promptBlock(): Promise<string> {
    const raw = await this.read()
    const lines: string[] = []
    for (const line of raw.split("\n")) {
      if (line.startsWith("# ")) continue
      if (line.startsWith("## ")) {
        lines.push(`#### ${line.slice(3)}`)
      } else {
        lines.push(line)
      }
    }
    return lines.join("\n").trim()
  }

  /** True if `key` was mutated in-process after `sinceMs` (protects live edits from stale consolidation). */
  keyUpdatedAfter(key: string, sinceMs: number): boolean {
    const norm = normalizeKey(key)
    return (this.#keyUpdatedMs.get(norm) ?? 0) > sinceMs
  }

  #parse(text: string): Record<MemorySection, BucketItem[]> {
    const buckets: Record<MemorySection, BucketItem[]> = {
      "Profile & Facts": [],
      Preferences: [],
      Commitments: [],
    }
    let current: MemorySection = "Profile & Facts"
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim()
      if (!line || line.startsWith("# ") || line.toLowerCase() === "(none yet)") {
        continue
      }
      if (line.startsWith("## ")) {
        const heading = line.slice(3).trim()
        if ((MEMORY_SECTIONS as readonly string[]).includes(heading)) {
          current = heading as MemorySection
        } else {
          current = sectionForCategory(heading)
        }
        continue
      }
      const match = KEY_LINE_RE.exec(line)
      if (match) {
        const k = normalizeKey(match[1])
        const v = match[2].trim()
        if (v) buckets[current].push([k, v])
      } else if (/^[-*•]\s+/.test(line)) {
        const plain = line.replace(/^[-*•]\s+/, "").trim()
        if (plain) buckets[current].push([null, plain])
      }
    }
    return buckets
  }

  #render(buckets: Record<MemorySection, BucketItem[]>): string {
    const lines: string[] = ["# MEMORY.md", ""]
    for (const sec of MEMORY_SECTIONS) {
      lines.push(`## ${sec}`)
      const items = buckets[sec]
      if (items.length === 0) {
        lines.push("(none yet)")
      } else {
        for (const [k, v] of items) {
          lines.push(k ? `- ${k}: ${v}` : `- ${v}`)
        }
      }
      lines.push("")
    }
    return lines.join("\n").trimEnd() + "\n"
  }

  async list(): Promise<MemoryEntry[]> {
    const buckets = this.#parse(await this.read())
    const out: MemoryEntry[] = []
    for (const sec of MEMORY_SECTIONS) {
      const cat = categoryForSection(sec)
      for (const [k, v] of buckets[sec]) {
        out.push({ key: k ?? "", value: v, category: cat })
      }
    }
    return out
  }

  async upsert(
    key: string,
    value: string,
    category: MemoryCategory | string = "fact",
  ): Promise<MemoryEntry> {
    const normKey = normalizeKey(key)
    const cleanVal = value.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(" ")
    if (!cleanVal) throw new Error("Memory value cannot be empty.")

    const secretReason = detectSecret(cleanVal, this.#knownSecrets)
    if (secretReason) {
      throw new Error(`Refused to save memory containing a ${secretReason}.`)
    }

    const target = sectionForCategory(category)
    return this.#queue.run(async () => {
      const buckets = this.#parse(await this.read())
      // Keep keys unique across all sections
      for (const sec of MEMORY_SECTIONS) {
        buckets[sec] = buckets[sec].filter(([k]) => k !== normKey)
      }
      buckets[target].push([normKey, cleanVal])
      await atomicWrite(this.filePath, this.#render(buckets))
      this.#keyUpdatedMs.set(normKey, performance.now())
      return {
        key: normKey,
        value: cleanVal,
        category: categoryForSection(target),
      }
    })
  }

  async delete(keyOrText: string): Promise<boolean> {
    const rawNeedle = keyOrText.trim().replace(/^[-*•]\s+/, "").trim()
    if (!rawNeedle) return false
    const normKey = normalizeKey(rawNeedle)
    const lowerNeedle = rawNeedle.toLowerCase()

    return this.#queue.run(async () => {
      const buckets = this.#parse(await this.read())
      let removed = false
      for (const sec of MEMORY_SECTIONS) {
        const before = buckets[sec].length
        buckets[sec] = buckets[sec].filter(([k, v]) => {
          if (k && k === normKey) return false
          if (v.toLowerCase() === lowerNeedle) return false
          if (k && `${k}: ${v}`.toLowerCase() === lowerNeedle) return false
          return true
        })
        if (buckets[sec].length < before) removed = true
      }
      if (removed) {
        await atomicWrite(this.filePath, this.#render(buckets))
        this.#keyUpdatedMs.set(normKey, performance.now())
      }
      return removed
    })
  }
}

// ---------------------------------------------------------------------------
// SOUL.md — persona + editable User Style Preferences (add / replace / remove)
// ---------------------------------------------------------------------------

export const DEFAULT_SOUL_MD = `# SOUL.md

You are a persistent assistant with a steady voice across sessions.

- Be genuinely helpful, direct, and concise.
- Check context and verify facts before guessing.
- Use what you remember quietly without announcing it.

## User Style Preferences
(none yet)
`

const STYLE_HEADING = "## User Style Preferences"

export class SoulStore {
  readonly filePath: string
  readonly defaultContent: string
  #queue = new WriteQueue()

  constructor(filePath: string, options: { defaultContent?: string } = {}) {
    this.filePath = filePath
    this.defaultContent = (options.defaultContent ?? DEFAULT_SOUL_MD).trim() + "\n"
  }

  async ensureExists(): Promise<void> {
    try {
      await fs.promises.access(this.filePath)
    } catch {
      await atomicWrite(this.filePath, this.defaultContent)
    }
  }

  async read(): Promise<string> {
    await this.ensureExists()
    return (await readSafe(this.filePath)).trim()
  }

  async listPreferences(): Promise<string[]> {
    const current = await this.read()
    const idx = current.indexOf(STYLE_HEADING)
    if (idx === -1) return []
    const after = current.slice(idx + STYLE_HEADING.length)
    const prefs: string[] = []
    for (const raw of after.split("\n")) {
      const line = raw.trim()
      if (!line || line.toLowerCase() === "(none yet)") continue
      if (line.startsWith("## ")) break
      const clean = line.replace(/^[-*•]\s+/, "").trim()
      if (clean) prefs.push(clean)
    }
    return prefs
  }

  async #writePreferences(prefs: string[]): Promise<void> {
    const current = await this.read()
    const idx = current.indexOf(STYLE_HEADING)
    let prefix: string
    let suffix = ""
    if (idx !== -1) {
      prefix = current.slice(0, idx).trimEnd()
      const tail = current.slice(idx + STYLE_HEADING.length)
      const restLines: string[] = []
      let inRest = false
      for (const line of tail.split("\n")) {
        if (!inRest && line.trim().startsWith("## ")) inRest = true
        if (inRest) restLines.push(line)
      }
      if (restLines.length > 0) {
        suffix = "\n\n" + restLines.join("\n").trim()
      }
    } else {
      prefix = current.trimEnd()
    }
    const body = prefs.length > 0 ? prefs.map((p) => `- ${p}`).join("\n") : "(none yet)"
    await atomicWrite(this.filePath, `${prefix}\n\n${STYLE_HEADING}\n${body}${suffix}\n`)
  }

  #findMatchIndex(prefs: string[], target: string): number {
    const needle = target.trim().replace(/^[-*•]\s+/, "").trim().toLowerCase()
    if (!needle) return -1
    const exact = prefs.findIndex((p) => p.toLowerCase() === needle)
    if (exact !== -1) return exact
    const partials = prefs
      .map((p, i) => (p.toLowerCase().includes(needle) ? i : -1))
      .filter((i) => i !== -1)
    return partials.length === 1 ? partials[0] : -1
  }

  async addPreference(preference: string): Promise<string> {
    const clean = preference.trim().replace(/^[-*•]\s+/, "").replace(/\s+/g, " ").trim()
    if (!clean) throw new Error("Style preference cannot be empty.")
    return this.#queue.run(async () => {
      const prefs = await this.listPreferences()
      if (prefs.some((p) => p.toLowerCase() === clean.toLowerCase())) return clean
      prefs.push(clean)
      await this.#writePreferences(prefs)
      return clean
    })
  }

  async replacePreference(oldTarget: string, nextPref: string): Promise<{ rule: string; replaced: boolean }> {
    const clean = nextPref.trim().replace(/^[-*•]\s+/, "").replace(/\s+/g, " ").trim()
    if (!clean) throw new Error("Style preference cannot be empty.")
    return this.#queue.run(async () => {
      const prefs = await this.listPreferences()
      const idx = this.#findMatchIndex(prefs, oldTarget)
      if (idx === -1) {
        if (!prefs.some((p) => p.toLowerCase() === clean.toLowerCase())) {
          prefs.push(clean)
          await this.#writePreferences(prefs)
        }
        return { rule: clean, replaced: false }
      }
      prefs[idx] = clean
      const seen = new Set<string>()
      const deduped = prefs.filter((p) => {
        const k = p.toLowerCase()
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      await this.#writePreferences(deduped)
      return { rule: clean, replaced: true }
    })
  }

  async removePreference(target: string): Promise<string | null> {
    return this.#queue.run(async () => {
      const prefs = await this.listPreferences()
      const idx = this.#findMatchIndex(prefs, target)
      if (idx === -1) return null
      const [removed] = prefs.splice(idx, 1)
      await this.#writePreferences(prefs)
      return removed
    })
  }
}

// ---------------------------------------------------------------------------
// AGENTS.md — capped durable operational lessons
// ---------------------------------------------------------------------------

const DEFAULT_AGENTS_MD = `# AGENTS.md

Durable lessons, site/tool quirks, and mistakes not to repeat.

(none yet)
`

export class AgentsStore {
  readonly filePath: string
  readonly maxLessons: number
  #queue = new WriteQueue()

  constructor(filePath: string, options: { maxLessons?: number } = {}) {
    this.filePath = filePath
    this.maxLessons = Math.max(1, options.maxLessons ?? 15)
  }

  async ensureExists(): Promise<void> {
    try {
      await fs.promises.access(this.filePath)
    } catch {
      await atomicWrite(this.filePath, DEFAULT_AGENTS_MD)
    }
  }

  async read(): Promise<string> {
    await this.ensureExists()
    return (await readSafe(this.filePath)).trim()
  }

  async listLessons(): Promise<string[]> {
    const raw = await this.read()
    const lessons: string[] = []
    for (const line of raw.split("\n")) {
      const trimmed = line.trim()
      if (/^[-*•]\s+/.test(trimmed)) {
        const clean = trimmed.replace(/^[-*•]\s+/, "").trim()
        if (clean && clean.toLowerCase() !== "(none yet)") {
          lessons.push(clean)
        }
      }
    }
    return lessons
  }

  async promptBlock(): Promise<string> {
    const lessons = await this.listLessons()
    if (lessons.length === 0) return ""
    return `### Operational lessons\n${lessons.map((l) => `- ${l}`).join("\n")}`
  }

  async updateLessons(ops: {
    add?: string[]
    remove?: string[]
  }): Promise<{ added: number; removed: number; total: number }> {
    return this.#queue.run(async () => {
      const current = await this.listLessons()
      const removeSet = new Set(
        (ops.remove ?? [])
          .map((r) => r.trim().replace(/^[-*•]\s+/, "").trim().toLowerCase())
          .filter(Boolean),
      )

      const kept: string[] = []
      let removed = 0
      for (const item of current) {
        if (removeSet.has(item.toLowerCase())) {
          removed++
        } else {
          kept.push(item)
        }
      }

      const existingLower = new Set(kept.map((item) => item.toLowerCase()))
      let added = 0
      for (const raw of ops.add ?? []) {
        const clean = raw
          .trim()
          .replace(/^[-*•]\s+/, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 240)
        if (!clean || existingLower.has(clean.toLowerCase())) continue
        kept.push(clean)
        existingLower.add(clean.toLowerCase())
        added++
      }

      const capped = kept.length > this.maxLessons ? kept.slice(-this.maxLessons) : kept

      if (added > 0 || removed > 0) {
        const lines = [
          "# AGENTS.md",
          "",
          "Durable lessons, site/tool quirks, and mistakes not to repeat.",
          "",
          ...(capped.length > 0 ? capped.map((l) => `- ${l}`) : ["(none yet)"]),
        ]
        await atomicWrite(this.filePath, lines.join("\n").trimEnd() + "\n")
      }

      return { added, removed, total: capped.length }
    })
  }
}

// ---------------------------------------------------------------------------
// dreams/YYYY-MM-DD.md — dated reflection logs
// ---------------------------------------------------------------------------

export interface DreamNote {
  date: string
  path: string
  content: string
}

export class DreamStore {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  async writeDream(dayIso: string, markdown: string): Promise<string> {
    await fs.promises.mkdir(this.dir, { recursive: true })
    const target = path.join(this.dir, `${dayIso}.md`)
    const clean = markdown.trim() + "\n"
    const existing = (await readSafe(target)).trim()
    const combined = existing ? `${existing}\n\n---\n\n${clean}` : clean
    await atomicWrite(target, combined)
    return target
  }

  async listRecent(limit = 5): Promise<DreamNote[]> {
    let entries: string[]
    try {
      entries = await fs.promises.readdir(this.dir)
    } catch {
      return []
    }
    const files = entries
      .filter((f) => f.endsWith(".md"))
      .sort()
      .reverse()
      .slice(0, Math.max(1, limit))
    const notes: DreamNote[] = []
    for (const file of files) {
      const full = path.join(this.dir, file)
      notes.push({
        date: file.replace(/\.md$/, ""),
        path: full,
        content: (await readSafe(full)).trim(),
      })
    }
    return notes
  }
}
