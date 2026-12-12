export { createMemdir, Memdir, type MemdirOptions, type ForgetResult } from "./src/memdir.js"
export {
  MemoryStore,
  SoulStore,
  AgentsStore,
  DreamStore,
  DEFAULT_SOUL_MD,
  MEMORY_SECTIONS,
  normalizeKey,
  type MemoryCategory,
  type MemorySection,
  type MemoryEntry,
  type DreamNote,
} from "./src/brain.js"
export {
  SearchIndex,
  type Embedder,
  type SearchSource,
  type SearchDocument,
  type SearchResult,
} from "./src/search.js"
export { buildMemoryPrompt, type PromptPreset, type BuildPromptOptions } from "./src/prompt.js"
export {
  SleepWorker,
  parseJsonObject,
  type TextCompleter,
  type TranscriptMessage,
  type ConsolidateOptions,
  type ConsolidateResult,
  type DreamOptions,
  type DreamResult,
} from "./src/sleep.js"
export {
  PersistentSession,
  findSafeCompactionSplit,
  formatCompactionSummary,
  extractItemText,
  extractLatestExchange,
  listSessions,
  readSessionItems,
  type PersistentSessionOptions,
  type CompactionClient,
  type SessionItem,
  type SessionEntry,
} from "./src/session.js"
export {
  createAgentTools,
  createToolDefinitions,
  type MemoryToolDefinition,
  type CreateToolsOptions,
  type JsonSchemaObject,
} from "./src/tools.js"
export { detectSecret } from "./src/safety.js"
export { resolveMemoryDir } from "./src/config.js"
