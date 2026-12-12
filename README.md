# memdir

Memory and context management for AI agents that learn over time.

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

Requires Node 22.5+ (for built-in `node:sqlite`, no native builds or ML downloads).

## Installation

```bash
npm install memdir
```

## Quick start

Set `OPENAI_API_KEY` and run as-is:

```ts
import { Agent, run } from "@openai/agents"
import { createMemdir } from "memdir"

const mem = createMemdir()

// Persists conversation history on disk and restores it on restart.
const session = mem.session()

const agent = new Agent({
  name: "Assistant",
  instructions: async () =>
    `You are a helpful assistant.\n\n${await mem.buildPrompt()}`,
  // Gives your agent memory_write, memory_delete, memory_search, and style_update.
  tools: mem.tools(),
})

const result = await run(agent, "Remember that I live in Amsterdam.", { session })
console.log(result.finalOutput)

mem.close()
```

## Using the core API directly

No API key needed. Copy, paste, and run to save turns, build a prompt, and search history:

```ts
import { createMemdir } from "memdir"

const mem = createMemdir()
const session = mem.session()

await mem.remember("home_city", "Amsterdam", "fact")
await session.addTurn("What rice cooker fits a small kitchen?", "Yum Asia Kumo is 89.90 EUR.")

const systemPrompt = await mem.buildPrompt()
const hits = await mem.search("rice cooker")

console.log(systemPrompt)
console.log(hits)

mem.close()
```

When wiring another LLM SDK (Gemini, Anthropic, OpenAI, Ollama), pass `mem.toolDefinitions()` as your JSON Schema tools and dispatch calls with `await mem.executeTool(name, args)`.

## Sleep-time consolidation & dreaming

Run these on a timer or idle hook with any LLM. memdir tracks watermarks automatically and skips with zero LLM calls when nothing is new:

```ts
import { createMemdir } from "memdir"

const mem = createMemdir()

async function complete(prompt: string): Promise<string> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: prompt }],
    }),
  })
  const data = (await res.json()) as {
    choices: [{ message: { content: string } }]
  }
  return data.choices[0].message.content
}

// Extracts missed durable facts into MEMORY.md (ADD / UPDATE / DELETE / NOOP).
await mem.consolidate({ complete })

// Adds concrete site/tool quirks to AGENTS.md and writes dreams/YYYY-MM-DD.md.
await mem.dream({ complete })

mem.close()
```

## Hybrid search (optional embeddings)

By default, `mem.search(query)` uses SQLite FTS5 BM25 across both past conversations and `MEMORY.md` with zero ML downloads.

Pass any `embedder` callback to enable hybrid BM25 + vector search (Reciprocal Rank Fusion):

```ts
import { createMemdir } from "memdir"

async function embedder(text: string): Promise<number[]> {
  const res = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
  })
  const data = (await res.json()) as { data: [{ embedding: number[] }] }
  return data.data[0].embedding
}

const mem = createMemdir({ embedder })
console.log(await mem.search("kitchen appliance"))
mem.close()
```

## Key design choices

- Prompt cache friendly: static persona and rules come first; dynamic memory and lessons come last.
- Safe compaction: never splits a tool call from its tool output, and skips incomplete turns after a crash.
- Secret guard: `memory_write` blocks API keys, private keys, JWTs, credentials, and card numbers.
- Full forget: `mem.forget(query)` removes matching entries from both `MEMORY.md` and the SQLite search index.
- No global singletons: pass `{ dir }` to `createMemdir()` when you need isolated folders for multiple agents or tests.

## Development

```bash
npm run build
npm test
```
