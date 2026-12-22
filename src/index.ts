/**
 * A harness owns one provider connection per session. A turn emits only
 * its own events. Steering never authorizes a second turn. The caller owns
 * admission, durable cursors, attachment budgets and usage accounting.
 */

export { codex, nativeCodex, type CodexOptions } from "./codex.js"
export type { CodexLaunch } from "./codex-rpc.js"
export { steerAcp } from "./acp-steering.js"
export * from "./acp.js"
export { cursor, nativeCursor } from "./cursor.js"
export { opencode, nativeOpencode } from "./opencode.js"
export { getHarness, type HarnessId } from "./drivers.js"
export { pi, nativePi } from "./pi.js"
export { muse, nativeMuse } from "./muse.js"
export { claudeCode, nativeClaudeCode } from "./claude.js"
export type { ConfiguredHarness, Driver, HarnessLaunch, HarnessInspection, HarnessOptions, InspectOptions, OpenOptions } from "./shared.js"

export type SteeringResult = "accepted" | "unsupported" | "unavailable"

export interface HarnessMcpServer {
  name?: string
  endpoint: string
  authorizationHeader: string
  preapprovedTools?: readonly string[]
}

export interface Harness<Launch, Inspection> {
  inspect(options: Launch & { signal?: AbortSignal }): Promise<Inspection>
  open(options: Launch & {
    cwd: string
    threadId: string
    model?: string
    cursor?: unknown
    mcp?: () => Promise<HarnessMcpServer | undefined>
    skillRoots?: readonly string[]
    runtimeMode: "approval-required" | "auto-accept-edits" | "full-access"
    approvalPolicy?: "never"
    sandboxPolicy?: unknown
    signal?: AbortSignal
    onConnect: (connection: Pick<Session, "close">) => void
  }): Promise<Session>
}

export interface Session {
  readonly id: string
  readonly resumed: boolean
  readonly cursor?: unknown
  readonly capabilities: { steer: boolean }
  readonly attachmentsDirectory: string
  readonly cwd?: string
  readonly model?: string
  readonly createdAt?: string
  start(input: {
    text: string
    attachments?: { type: "image" | "file", id: string, mimeType: string, name: string, sizeBytes: number }[]
  }): Promise<Turn>
  close(): Promise<void>
}

export interface Turn {
  readonly id: string
  readonly events: AsyncIterable<HarnessEvent>
  steer(text: string): Promise<SteeringResult>
  respond(requestId: string, response: { approved: boolean } | { answers: object }): Promise<void>
  interrupt(): Promise<void>
}

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheCreationTokens?: number
  reasoningOutputTokens?: number
  totalProcessedTokens?: number
  usedTokens?: number
  durationMs?: number
  toolUses?: number
}

export type HarnessEvent =
  | { type: "text", id: string, messageId?: string, phase: "commentary" | "final", text: string }
  | { type: "reasoning", id: string, text: string }
  | { type: "tool-start" | "tool-end", id: string, name: string, title?: string, input: unknown, output?: unknown, error?: string, durationMs?: number }
  | { type: "approval", id: string, name: string, input: unknown, reason?: string }
  | { type: "decision", id: string, approved: boolean, reason?: string }
  | { type: "input", id: string, questions: unknown }
  | { type: "answered", id: string, answers: unknown }
  | { type: "usage", scope: "response" | "turn", responseId?: string, tokens: TokenUsage, raw: unknown }
  | { type: "plan" | "diff" | "task" | "data", id?: string, kind: string, value: unknown }
  | { type: "warning" | "failure", message: string }
  | { type: "exit", id?: string, value: unknown, reason?: string, failed: boolean, recoverable?: boolean }
  | { type: "terminal", outcome: "completed" | "aborted" | "failed", reason?: string, usage?: TokenUsage & {
      usageStatus: "complete" | "partial" | "unavailable"
      usageScope: "main_agent"
      reasoningTokens?: number
      hasSubagents: boolean
    } }
