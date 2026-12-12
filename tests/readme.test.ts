import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

function extractTsBlocks(markdown: string): string[] {
  const blocks: string[] = []
  const re = /```ts\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = re.exec(markdown)) !== null) {
    blocks.push(match[1])
  }
  return blocks
}

test("README TypeScript examples all typecheck strictly and Quick start runs cleanly as-is", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..")
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")
  const blocks = extractTsBlocks(readme)
  assert.equal(blocks.length, 4)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memdir-readme-"))
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }), "utf8")
  // Symlink node_modules so `@openai/agents` and `@types/node` resolve just like a user project
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmpDir, "node_modules"))

  const distIndex = path.join(repoRoot, "dist", "index.js")

  const files: string[] = []
  blocks.forEach((raw, idx) => {
    const rewritten = raw.replaceAll('from "memdir"', `from "${distIndex}"`)
    const file = path.join(tmpDir, `example-${idx}.ts`)
    fs.writeFileSync(file, rewritten, "utf8")
    files.push(file)
  })

  fs.writeFileSync(
    path.join(tmpDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        skipLibCheck: true,
        types: ["node"],
      },
      include: ["*.ts"],
    }),
    "utf8",
  )

  const tscBin = path.join(repoRoot, "node_modules", ".bin", "tsc")
  execFileSync(tscBin, ["-p", path.join(tmpDir, "tsconfig.json")], {
    cwd: tmpDir,
    stdio: "pipe",
  })

  // Actually execute the zero-API-key core API snippet (block 1) verbatim in an isolated MEMDIR_HOME
  const runHome = path.join(tmpDir, "home")
  const stdout = execFileSync(process.execPath, [files[1]], {
    cwd: tmpDir,
    env: { ...process.env, MEMDIR_HOME: runHome },
    encoding: "utf8",
  })
  assert.match(stdout, /# SOUL\.md/)
  assert.match(stdout, /home_city: Amsterdam/)
  assert.match(stdout, /89\.90 EUR/)
})
