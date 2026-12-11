import { tool } from "@openai/agents"
import type { Memdir } from "../memdir.js"
import type { CreateToolsOptions, MemoryToolDefinition } from "../tools.js"

/**
 * Wrap SDK-agnostic memdir tool definitions into `@openai/agents` tool objects.
 * Imported via `memdir/openai-agents` so core `memdir` stays zero-dependency.
 */
export function toOpenAIAgentsTools(definitions: MemoryToolDefinition[]) {
  return definitions.map((def) =>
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

/** Convenience helper: get `@openai/agents`-ready tools directly from a Memdir instance. */
export function getOpenAIAgentsTools(memdir: Memdir, options?: CreateToolsOptions) {
  return toOpenAIAgentsTools(memdir.tools(options))
}
