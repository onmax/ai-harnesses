import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { getHarness } from "../src/index.js"

const root = fileURLToPath(new URL("../", import.meta.url))
const tsc = join(root, "node_modules/.bin/tsc")

describe("public API ergonomics and declarations", () => {
  it("lists available harness IDs when getHarness receives an unknown ID", () => {
    expect(() => getHarness("claudeCode")).toThrow(/Unknown harness: claudeCode/)
    expect(() => getHarness("claudeCode")).toThrow(/claude-code/)
    expect(() => getHarness("claudeCode")).toThrow(/codex/)
  })

  it("emits portable declarations without .ts imports or TS2883 errors for consumers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-harnesses-types-"))
    try {
      const pkgDir = join(dir, "node_modules", "ai-harnesses")
      const distDir = join(pkgDir, "dist")
      mkdirSync(distDir, { recursive: true })
      copyFileSync(join(root, "package.json"), join(pkgDir, "package.json"))
      symlinkSync(join(root, "node_modules", "@types"), join(dir, "node_modules", "@types"), "dir")

      execFileSync(tsc, ["-p", join(root, "tsconfig.json"), "--emitDeclarationOnly", "--outDir", distDir], {
        stdio: "pipe",
      })

      for (const file of ["index.d.ts", "acp.d.ts", "claude.d.ts", "codex.d.ts", "cursor.d.ts", "drivers.d.ts", "muse.d.ts", "opencode.d.ts", "pi.d.ts", "shared.d.ts"]) {
        expect(readFileSync(join(distDir, file), "utf8"), file).not.toMatch(/\.ts["']/)
      }

      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }))
      writeFileSync(
        join(dir, "index.ts"),
        [
          'import { acp, codex, getHarness, nativeClaudeCode, type Driver, type HarnessId, type InspectOptions, type OpenOptions } from "ai-harnesses"',
          "",
          'export const id: HarnessId = "claude-code"',
          "export const myDriver = () => getHarness(id)",
          "export const myNativeClaude: Driver = nativeClaudeCode",
          'export const myAcp = () => acp({ cwd: "." })',
          'export const myCodex = () => codex({ cwd: "." })',
          "export type ConsumerTypes = [Driver, OpenOptions, InspectOptions, HarnessId]",
          "",
        ].join("\n"),
      )
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            module: "nodenext",
            moduleResolution: "nodenext",
            target: "esnext",
            declaration: true,
            emitDeclarationOnly: true,
            outDir: "./out",
            types: ["node"],
          },
          files: ["index.ts"],
        }),
      )

      execFileSync(tsc, ["-p", join(dir, "tsconfig.json")], { stdio: "pipe" })
      const emitted = readFileSync(join(dir, "out/index.d.ts"), "utf8")
      expect(emitted).not.toContain("/dist/shared.js")
      expect(emitted).not.toMatch(/\.ts["']/)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
