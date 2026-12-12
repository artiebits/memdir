import { tool } from "@openai/agents"
import type { MemoryCategory } from "./brain.js"
import type { Memdir } from "./memdir.js"

export interface JsonSchemaObject {
  type: "object"
  properties: Record<string, Record<string, unknown>>
  required: string[]
  additionalProperties: boolean
}

export interface MemoryToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaObject
  execute: (args: Record<string, unknown>) => Promise<string>
}

export interface CreateToolsOptions {
  /** Include `style_update` for editing SOUL.md preferences (default: true when SOUL.md is enabled). */
  includeStyleTool?: boolean
}

/**
 * Create SDK-agnostic memory tools with JSON Schema parameters and async handlers.
 * Plug into any LLM SDK or wrap with `memdir/openai-agents`.
 */
export function createToolDefinitions(
  memdir: Memdir,
  options: CreateToolsOptions = {},
): MemoryToolDefinition[] {
  const tools: MemoryToolDefinition[] = [
    {
      name: "memory_write",
      description:
        "Save or update a durable personal fact, life preference, or ongoing commitment in MEMORY.md. " +
        "NEVER save assistant behavior, tone, formatting, verification rules, or secrets.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: "Short unique snake_case key (e.g. 'home_area', 'diet_pref', 'thailand_trip')",
          },
          value: {
            type: "string",
            description: "One concise sentence or phrase describing the durable fact or plan.",
          },
          category: {
            type: "string",
            enum: ["fact", "preference", "commitment"],
            description: "Category bucket: 'fact', 'preference', or 'commitment' (default 'fact').",
          },
        },
        required: ["key", "value"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const key = String(args.key ?? "").trim()
        const value = String(args.value ?? "").trim()
        const category = (String(args.category ?? "fact").trim() || "fact") as MemoryCategory
        if (!key || !value) {
          return "Error: provide both 'key' and 'value'."
        }
        try {
          const saved = await memdir.remember(key, value, category)
          return `Saved [${saved.category}] ${saved.key}: ${saved.value}`
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`
        }
      },
    },
    {
      name: "memory_delete",
      description: "Delete an outdated or incorrect entry from MEMORY.md by its key or exact text.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: "Memory key (or exact entry text) from the Memory section to remove.",
          },
        },
        required: ["key"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const key = String(args.key ?? args.content ?? "").trim()
        if (!key) return "Error: provide 'key' to delete."
        const deleted = await memdir.memory.delete(key)
        if (deleted) {
          memdir.searchIndex.removeById(`memory:${key.toLowerCase()}`)
          return `Deleted: ${key}`
        }
        return `No matching memory found for '${key}'.`
      },
    },
    {
      name: "memory_search",
      description:
        "Search past conversations and saved memories by keyword and relevance. " +
        "Call when the user references earlier chats, details, links, or asks you to recall something.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords or natural language query to search for.",
          },
          limit: {
            type: "number",
            description: "Maximum number of results to return (1-20, default 5).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const query = String(args.query ?? "").trim()
        const limit = Number(args.limit ?? args.k ?? 5)
        if (!query) return "Provide a non-empty search query."
        const results = await memdir.search(query, Number.isFinite(limit) ? limit : 5)
        if (results.length === 0) return "No relevant history found."
        return results.map((r) => `[${r.source}]\n${r.text}`).join("\n\n---\n\n")
      },
    },
  ]

  const includeStyle = options.includeStyleTool ?? memdir.soulEnabled
  if (includeStyle) {
    tools.push({
      name: "style_update",
      description:
        "Save, replace, or remove a persistent user tone or formatting preference in SOUL.md. " +
        "Check existing SOUL.md rules first; use 'replace' to edit an existing rule in place instead of appending a duplicate.",
      parameters: {
        type: "object",
        properties: {
          preference: {
            type: "string",
            description: "Concise style rule to add (or replacement text when 'replace' is set).",
          },
          replace: {
            type: "string",
            description: "Optional existing rule from SOUL.md to overwrite in place.",
          },
          remove: {
            type: "string",
            description: "Optional existing rule from SOUL.md to delete (omit 'preference').",
          },
        },
        required: [],
        additionalProperties: false,
      },
      execute: async (args) => {
        const remove = String(args.remove ?? "").trim()
        const replace = String(args.replace ?? "").trim()
        const preference = String(args.preference ?? "").trim()
        if (remove && !preference) {
          const removed = await memdir.soul.removePreference(remove)
          return removed ? `Removed style rule: ${removed}` : `No matching style rule found for '${remove}'.`
        }
        if (!preference) {
          return "Error: provide 'preference' (or 'remove' to delete an existing rule)."
        }
        if (replace) {
          const res = await memdir.soul.replacePreference(replace, preference)
          return res.replaced
            ? `Replaced style rule with: ${res.rule}`
            : `Saved style rule: ${res.rule}`
        }
        const saved = await memdir.soul.addPreference(preference)
        return `Saved style rule: ${saved}`
      },
    })
  }

  return tools
}

/** Wrap memdir tools into `@openai/agents`-compatible `tool(...)` objects. */
export function createAgentTools(memdir: Memdir, options: CreateToolsOptions = {}) {
  return createToolDefinitions(memdir, options).map((def) =>
    tool({
      name: def.name,
      description: def.description,
      parameters: {
        ...def.parameters,
        additionalProperties: true,
      },
      strict: false,
      execute: async (input) => def.execute((input ?? {}) as Record<string, unknown>),
    }),
  )
}
