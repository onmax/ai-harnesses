/** Host-side lookup uses protocol identifiers rather than factory function names. */
import { nativeAcp, nativeAntigravity, nativeFx, nativeGemini, nativeGrok, nativeKimi, nativeKiro } from "./acp.js"
import { nativeClaudeCode } from "./claude.js"
import { codexDriver } from "./codex.js"
import { nativeCursor } from "./cursor.js"
import { nativeOpencode } from "./opencode.js"
import { nativePi } from "./pi.js"
import { nativeMuse } from "./muse.js"
import type { Driver } from "./shared.js"

const drivers = {
  "claude-code": nativeClaudeCode,
  codex: codexDriver, cursor: nativeCursor, opencode: nativeOpencode,
  pi: nativePi, muse: nativeMuse,
  acp: nativeAcp, antigravity: nativeAntigravity, fx: nativeFx, gemini: nativeGemini,
  grok: nativeGrok, kimi: nativeKimi, kiro: nativeKiro,
} satisfies Record<string, Driver>

export type HarnessId = keyof typeof drivers

const registry: Record<string, Driver> = drivers

export function getHarness(id: HarnessId | (string & {})): Driver {
  if (!Object.hasOwn(registry, id)) {
    throw new Error(`Unknown harness: ${id}. Available harnesses: ${Object.keys(registry).join(", ")}`)
  }
  return registry[id]
}
