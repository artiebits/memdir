# memdir

Zero-dependency memory and context management for AI agents that learn over time.

Built on plain Markdown files, Node's built-in SQLite FTS5, append-only JSONL transcripts, and sleep-time consolidation.

## Why memdir

Sessions end and context windows fill up. Without durable memory and identity, an agent starts cold every time.

memdir gives any agent a transparent folder on disk (`~/.memdir` by default):

```text
~/.memdir/
├── SOUL.md              # Persona and editable user style preferences
├── MEMORY.md            # Structured long-term facts, preferences, commitments
├── AGENTS.md            # Capped operational lessons and site/tool quirks
├── dreams/YYYY-MM-DD.md # Dated reflection notes from nightly runs
├── search.sqlite        # Built-in SQLite FTS5 index (plus optional vector embeddings)
├── sessions.json        # Session metadata
└── session-<id>.jsonl   # Append-only raw transcripts with compaction markers
```

Zero runtime dependencies. Requires Node 22.5+ (for built-in `node:sqlite`).

## Install

```bash
npm install memdir
```

## Quick start (any LLM SDK)

```ts
import { createMemdir } from "memdir"

const mem = createMemdir({ dir: "./data/brain" })
const session = mem.session({
  onCompact: async (transcript) => myLlm(`Summarize:\n${transcript}`),
})

// Cache-optimal prompt: static SOUL.md + rules first, dynamic MEMORY.md + AGENTS.md last
const systemPrompt = await mem.buildPrompt()

// SDK-agnostic tools: memory_write, memory_delete, memory_search, style_update
const tools = mem.tools()
```

### Using with `@openai/agents`

```ts
import { Agent, run } from "@openai/agents"
import { createMemdir } from "memdir"
import { getOpenAIAgentsTools } from "memdir/openai-agents"

const mem = createMemdir()
const session = mem.session({
  compactionClient: openaiClient,
  compactionModel: "gpt-4o-mini",
})

const agent = new Agent({
  instructions: () => mem.buildPrompt(),
  tools: [...yourTools, ...getOpenAIAgentsTools(mem)],
})

await run(agent, userInput, { session })
```

## Sleep-time consolidation & dreaming

Run these in the background with any LLM callback:

```ts
// Idle consolidation: ADD / UPDATE / DELETE / NOOP (NOOP-first)
await mem.consolidate({
  complete: (prompt) => myLlmJson(prompt),
  messages: recentMessages,
})

// Nightly reflection: adds concrete tool/site quirks to AGENTS.md, writes dreams/YYYY-MM-DD.md
await mem.dream({
  complete: (prompt) => myLlmJson(prompt),
  messages: todayMessages,
})
```

Both passes receive `SOUL.md` and optional `coreRules` as read-only context so they never duplicate rules across files, and consolidation protects live edits made while the model is running.

## Hybrid search (optional embeddings)

By default, `mem.search(query)` uses SQLite FTS5 BM25 across both past conversations and `MEMORY.md`. Exact names, URLs, prices, and IDs match immediately with zero ML downloads.

Pass any `embedder` to enable hybrid BM25 + vector search (Reciprocal Rank Fusion):

```ts
const mem = createMemdir({
  embedder: async (text) => getEmbeddingFromYourProvider(text),
})
```

## Key design choices

- Prompt cache friendly: static persona and rules come first; dynamic memory and lessons come last.
- Safe compaction: never splits a tool call from its tool output, and recovers cleanly from interrupted crash turns.
- Secret guard: `memory_write` blocks API keys, private keys, JWTs, credentials, and card numbers before writing to disk.
- Full forget: `mem.forget(query)` removes matching entries from both `MEMORY.md` and the SQLite search index.
- No global singletons: every `createMemdir({ dir })` instance is isolated for multi-agent apps and testing.

## Development

```bash
npm run build
npm test
```
