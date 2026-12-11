import fs from "node:fs"
import path from "node:path"

export class WriteQueue {
  #tail: Promise<unknown> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const op = this.#tail.then(fn)
    this.#tail = op.catch((err: unknown) => {
      console.error("[memdir:WriteQueue]", err)
    })
    return op
  }
}

export async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fs.promises.writeFile(tmp, content, "utf8")
  try {
    await fs.promises.rename(tmp, filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
      await fs.promises.unlink(tmp).catch(() => {})
      throw err
    }
    await fs.promises.writeFile(filePath, content, "utf8")
    await fs.promises.unlink(tmp).catch(() => {})
  }
}

/** O(1) append for append-only JSONL logs (never rewrites the whole file). */
export async function fastAppend(filePath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
  await fs.promises.appendFile(filePath, content, "utf8")
}

export async function readSafe(filePath: string): Promise<string> {
  try {
    return await fs.promises.readFile(filePath, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw err
  }
}

export function parseJsonl<T = unknown>(text: string): T[] {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T]
      } catch {
        return []
      }
    })
}
