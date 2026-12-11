# memdir

Zero-dependency memory and context management for AI agents that learn over time.

Built on plain Markdown files, Node's built-in SQLite FTS5, append-only JSONL transcripts, and sleep-time consolidation.

## The problem

Sessions end and context windows fill up. Without durable memory and identity, an agent starts cold every time.

memdir gives your agent a transparent folder on disk (`~/.memdir` by default):

```text
~/.memdir/
├── SOUL.md              # Persona and editable user style preferences
├── MEMORY.md            # Curated facts, preferences, and commitments
├── AGENTS.md            # Capped operational lessons and site/tool quirks
├── dreams/YYYY-MM-DD.md # Dated reflection notes from nightly runs
├── search.sqlite        # Built-in SQLite FTS5 index (plus optional embeddings)
├── sessions.json        # Session metadata
└── session-<id>.jsonl   # Append-only raw transcripts with compaction markers
```

Zero runtime dependencies. Requires Node 22.5+ (for built-in `node:sqlite`).

## Installation

```bash
npm install memdir
```

## Usage

### With `@openai/agents`

```ts
import { Agent, run } from "@openai/agents"
import { createMemdir } from "memdir"
import { getOpenAIAgentsTools } from "memdir/openai-agents"

const mem = createMemdir()

// `mem.session()` persists conversation history and summarises older turns automatically.
const session = mem.session({
  compactionClient: client,
  compactionModel: "gpt-4o-mini",
})

const buildSystemPrompt = async () => {
  const memoryPrompt = await mem.buildPrompt()
  return `You are a helpful assistant.\n\n${memoryPrompt}`
}

const agent = new Agent({
  instructions: buildSystemPrompt,
  // Gives your agent memory_write, memory_delete, memory_search, and style_update.
  tools: [...yourTools, ...getOpenAIAgentsTools(mem)],
})

await run(agent, userInput, { session })
```

### With any LLM SDK (Gemini, Anthropic, OpenAI, Ollama)

```ts
import { createMemdir } from "memdir"

const mem = createMemdir({ dir: "./data/brain" })
const session = mem.session({
  onCompact: (transcript) => myLlm(`Summarize:\n${transcript}`),
})

const systemPrompt = await mem.buildPrompt()
const tools = mem.tools() // JSON Schema tool definitions

// When your model calls a memdir tool:
const toolOutput = await mem.executeTool(call.name, call.args)

// Persist and index each exchange in one line:
await session.addTurn(userInput, assistantReply)
```

## Sleep-time consolidation & dreaming

Run these on a timer or idle hook with any LLM callback. memdir tracks watermarks automatically and skips with zero LLM calls when nothing is new:

```ts
// Idle consolidation: extracts missed facts into MEMORY.md (ADD / UPDATE / DELETE / NOOP)
await mem.consolidate({ complete: myLlmJson })

// Nightly reflection: adds concrete quirks to AGENTS.md and writes dreams/YYYY-MM-DD.md
await mem.dream({ complete: myLlmJson })
```

Both passes read `SOUL.md` and optional `coreRules` as read-only context so rules are never duplicated across files. Consolidation also protects live edits made while the model is running.

## Hybrid search (optional embeddings)

By default, `mem.search(query)` runs SQLite FTS5 BM25 across both past conversations and `MEMORY.md`. Exact names, URLs, prices, and SKUs match instantly with zero ML downloads.

Pass any `embedder` callback to enable hybrid BM25 + vector search (Reciprocal Rank Fusion):

```ts
const mem = createMemdir({
  embedder: async (text) => getEmbedding(text),
})
```

## Key design choices

- Prompt cache friendly: static persona and rules come first; dynamic memory and lessons come last.
- Safe compaction: never splits a tool call from its tool output, and skips incomplete turns after a crash.
- Secret guard: `memory_write` blocks API keys, private keys, JWTs, credentials, and card numbers.
- Full forget: `mem.forget(query)` removes matching entries from both `MEMORY.md` and the SQLite search index.
- No global singletons: every `createMemdir({ dir })` instance is isolated for multi-agent apps and tests.

## Development

```bash
npm run build
npm test
```
