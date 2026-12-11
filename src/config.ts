import os from "node:os"
import path from "node:path"

/**
 * Resolve the storage directory for a Memdir instance.
 * Reads `optionsDir`, then `MEMDIR_HOME`, then `~/.memdir`.
 */
export function resolveMemoryDir(optionsDir?: string): string {
  if (optionsDir && optionsDir.trim()) {
    return path.resolve(optionsDir.trim())
  }
  const envDir = process.env.MEMDIR_HOME?.trim()
  if (envDir) {
    return path.resolve(envDir)
  }
  return path.join(os.homedir(), ".memdir")
}
