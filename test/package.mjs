import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const cwd = mkdtempSync(join(tmpdir(), "ai-harnesses-consumer-"))
const install = (spec) => execFileSync("npm", ["install", "--cache", join(cwd, "cache"), "--ignore-scripts", "--no-audit", "--no-fund", spec], { cwd })
const check = (installed) => execFileSync(process.execPath, ["--input-type=module", "-e", `
  import assert from "node:assert/strict"
  import * as api from "ai-harnesses"
  const ids = ["codex", "claude-code", "opencode", "cursor", "pi", "muse", "acp", "antigravity", "fx", "gemini", "grok", "kimi", "kiro"]
  for (const id of ids) {
    const factory = api[id === "claude-code" ? "claudeCode" : id]
    const agent = factory()
    const host = api.getHarness(id)
    for (const method of ["inspect", "open"]) {
      assert.equal(typeof agent[method], "function", id)
      assert.equal(typeof host[method], "function", id)
    }
  }
  assert.throws(() => api.getHarness("constructor"), /Unknown harness/)
  const inspection = await api.cursor({ environment: {} }).inspect()
  assert.equal(inspection.installed, ${installed}, inspection.message)
  if (${installed}) assert.equal(inspection.auth.status, "unauthenticated", inspection.message)
`], { cwd, stdio: "inherit" })

try {
  writeFileSync(join(cwd, "package.json"), '{"type":"module","private":true}')
  install(resolve(process.argv[2]))
  check(false)
  install("@cursor/sdk@1.5.0")
  check(true)
}
finally {
  rmSync(cwd, { force: true, recursive: true })
}
