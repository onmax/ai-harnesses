import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const cwd = mkdtempSync(join(tmpdir(), "ai-harnesses-consumer-"))
try {
  writeFileSync(join(cwd, "package.json"), '{"type":"module","private":true}')
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", resolve(process.argv[2])], { cwd })
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { codex, steerAcp } from "ai-harnesses"
    import { createRuntimeAdapter } from "ai-harnesses/compat"
    console.log(typeof codex().open, typeof steerAcp, typeof createRuntimeAdapter)
  `], { cwd, encoding: "utf8" })
  assert.equal(output.trim(), "function function function")
}
finally {
  rmSync(cwd, { force: true, recursive: true })
}
