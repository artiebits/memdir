import os from "node:os"
import path from "node:path"

export const MEMORY_DIR = process.env.MEMDIR_HOME
  ? path.resolve(process.env.MEMDIR_HOME)
  : path.join(os.homedir(), ".memdir")
