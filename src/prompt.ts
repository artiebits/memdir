export type PromptPreset = "personal" | "coding" | "minimal"

export interface BuildPromptOptions {
  preset?: PromptPreset
  soul?: string
  memoryBlock?: string
  agentsBlock?: string
  envContext?: string
  includeStyleTool?: boolean
}

const PRESET_RULES: Record<PromptPreset, string> = {
  personal: [
    "## Memory Guidelines",
    "Save durable personal facts, life preferences, and ongoing plans with `memory_write`. Use categories `fact`, `preference`, or `commitment`.",
    "Never save assistant behavior, tone, formatting, verification rules, secrets, or transient chatter in memory.",
    "Update or delete outdated entries with `memory_write` or `memory_delete`. Check Memory below before saying what is saved.",
    "Use `memory_search` when the user references earlier conversations or asks you to recall something not shown in context.",
  ].join("\n"),
  coding: [
    "## Memory Guidelines",
    "Save durable user preferences, explicit feedback, non-obvious project decisions, and external references with `memory_write`.",
    "Never save codebase structure, git history, debugging recipes derivable from files, secrets, or transient task state.",
    "Before recommending a remembered file path, function, or flag, verify it still exists in the current workspace.",
    "Use `memory_search` when the user references prior sessions or asks you to recall past work.",
  ].join("\n"),
  minimal: [
    "## Memory Guidelines",
    "Use `memory_write` for durable facts worth keeping across sessions, `memory_delete` for stale entries, and `memory_search` to recall older history. Never save secrets.",
  ].join("\n"),
}

/**
 * Assemble a cache-friendly memory system prompt:
 * 1. Static persona (SOUL.md) + static memory guidelines FIRST (stable prefix for prompt caching)
 * 2. Optional read-only environment context
 * 3. Dynamic runtime state (MEMORY.md + AGENTS.md) LAST
 */
export function buildMemoryPrompt(options: BuildPromptOptions): string {
  const sections: string[] = []
  const preset = options.preset ?? "personal"

  if (options.soul?.trim()) {
    sections.push(options.soul.trim())
  }

  let rules = PRESET_RULES[preset]
  if (options.includeStyleTool) {
    rules +=
      "\nSave tone or formatting preferences with `style_update`, editing existing rules in place instead of appending duplicates."
  }
  sections.push(rules)

  if (options.envContext?.trim()) {
    sections.push(`## Environment Context (read-only)\n${options.envContext.trim()}`)
  }

  const runtimeParts: string[] = []
  if (options.memoryBlock?.trim()) {
    runtimeParts.push(`### Memory\n${options.memoryBlock.trim()}`)
  }
  if (options.agentsBlock?.trim()) {
    runtimeParts.push(options.agentsBlock.trim())
  }

  if (runtimeParts.length > 0) {
    sections.push(`## Runtime Context\n\n${runtimeParts.join("\n\n")}`)
  }

  return sections.join("\n\n")
}
