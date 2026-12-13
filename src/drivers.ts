/** Host-side lookup uses protocol identifiers rather than factory function names. */
import { nativeAcp, nativeAntigravity, nativeFx, nativeGemini, nativeGrok, nativeKimi, nativeKiro } from "./acp.js"
import { nativeClaudeCode } from "./claude.js"
import { codexDriver } from "./codex.js"
import { nativeCursor } from "./cursor.js"
import { nativeOpencode } from "./opencode.js"
import { nativePi } from "./pi.js"
import { nativeMuse } from "./muse.js"
import type { Driver } from "./shared.js"

const drivers: Record<string, Driver> = {
  "claude-code": nativeClaudeCode,
  codex: codexDriver, cursor: nativeCursor, opencode: nativeOpencode,
  pi: nativePi, muse: nativeMuse,
  acp: nativeAcp, antigravity: nativeAntigravity, fx: nativeFx, gemini: nativeGemini,
  grok: nativeGrok, kimi: nativeKimi, kiro: nativeKiro,
}

export function getHarness(id: string): Driver {
  if (!Object.hasOwn(drivers, id)) throw new Error("Unknown harness: " + id)
  return drivers[id]
}
