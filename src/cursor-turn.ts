/**
 * Register callbacks before send. The SDK can deliver deltas before it
 * returns a run. Only a delivered steer belongs to the current run.
 */
import { count, eventQueue, object, string, toolError } from "./shared.js"
import type { Turn } from "./index.js"

interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens?: number
}

interface Run {
  id: string
  steer?(text: string): Promise<unknown>
  cancel(): Promise<void>
  wait(): Promise<{
    status: "finished" | "cancelled" | "error"
    result?: string
    error?: { message: string }
    durationMs?: number
    usage?: Usage
  }>
}

interface Authorization {
  serverName: string
  toolCallId: string
}

type Decision = { kind: "approved" } | { kind: "rejected", reason: string }

export interface SendOptions {
  onDelta(frame: { update: unknown }): void
  local: { onMcpAuthRequest(request: Authorization): Promise<Decision> }
}

export function cursorTurn(send: (options: SendOptions) => Promise<Run>, unattended: boolean, localServer?: string) {
  const queue = eventQueue()
  const { emit, events, respond } = queue
  const tools = new Set<string>()
  let text = ""
  let segment = 0
  let usage: Usage | undefined
  let hasSubagents = false
  let cancelling: Promise<void> | undefined
  function flush(phase: "final" | "commentary") {
    if (!text) return
    const id = queue.id + ":" + ++segment
    emit({ type: "text", id, messageId: id, phase, text })
    text = ""
  }
  function onDelta({ update }: { update: unknown }) {
    if (queue.done) return
    const frame = object(update)
    switch (frame.type) {
      case "text-delta":
        text += string(frame.text) ?? ""
        break
      case "thinking-delta":
        flush("commentary")
        emit({ type: "reasoning", id: queue.id + ":reasoning:" + segment, text: String(frame.text) })
        break
      case "tool-call-started":
      case "tool-call-completed": {
        flush("commentary")
        const id = String(frame.callId)
        const tool = object(frame.toolCall)
        const args = object(tool.args)
        const name = tool.type !== "mcp" ? String(tool.type)
          : localServer && args.providerIdentifier === localServer ? String(args.toolName)
            : "mcp__" + args.providerIdentifier + "__" + args.toolName
        if (tool.type === "task") hasSubagents = true
        const input = tool.type === "mcp" ? args.args : tool.args
        if (!tools.has(id)) {
          tools.add(id)
          emit({ type: "tool-start", id, name, input })
        }
        if (frame.type === "tool-call-completed") {
          const result = object(tool.result)
          const output = result.value ?? result.error
          const value = object(output)
          const failed = result.status === "error" || value.isError === true || tool.type === "shell" && typeof value.exitCode === "number" && value.exitCode !== 0
          const error = failed ? string(value.message) ?? string(value.stderr) ?? string(result.error) ?? toolError(value.content) ?? "Cursor tool failed" : undefined
          emit({ type: "tool-end", id, name, input, output, error, durationMs: count(value.executionTime) })
          tools.delete(id)
        }
        break
      }
      case "shell-tool-call-delta":
        emit({ type: "data", kind: frame.type, id: string(frame.callId), value: frame.content })
        break
      case "turn-ended": {
        const raw = object(frame.usage)
        const input = count(raw.inputTokens)
        const output = count(raw.outputTokens)
        if (input === undefined || output === undefined) break
        usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
        usage.inputTokens += input
        usage.outputTokens += output
        usage.cacheReadTokens += count(raw.cacheReadTokens) ?? 0
        usage.cacheWriteTokens += count(raw.cacheWriteTokens) ?? 0
        const reasoning = count(raw.reasoningTokens)
        if (reasoning !== undefined) usage.reasoningTokens = (usage.reasoningTokens ?? 0) + reasoning
        break
      }
    }
  }
  async function onMcpAuthRequest(request: Authorization): Promise<Decision> {
    const answer = unattended ? undefined : await queue.request({
      type: "approval", id: request.toolCallId, name: "mcp_auth", input: request,
    })
    return answer && "approved" in answer && answer.approved
      ? { kind: "approved" } : { kind: "rejected", reason: "Permission was not granted." }
  }
  const starting = send({ onDelta, local: { onMcpAuthRequest } })
  async function listen() {
    const run = await starting
    const result = await run.wait()
    const outcome = cancelling || result.status === "cancelled" ? "aborted" : result.status === "finished" ? "completed" : "failed"
    text ||= result.result ?? ""
    flush(outcome === "completed" ? "final" : "commentary")
    usage ??= result.usage
    const tokens = usage && {
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheWriteTokens, reasoningOutputTokens: usage.reasoningTokens, durationMs: result.durationMs,
    }
    if (tokens) emit({ type: "usage", scope: "turn", tokens, raw: usage })
    emit({ type: "terminal", outcome, reason: result.error?.message, usage: tokens && {
      ...tokens, usageStatus: outcome === "completed" ? "complete" : "partial", usageScope: "main_agent",
      reasoningTokens: usage?.reasoningTokens, hasSubagents,
    } })
  }
  void listen().catch(error => {
    flush("commentary")
    queue.fail(error)
  })
  return {
    id: queue.id, events, respond, get done() { return queue.done },
    async steer(text: string) {
      if (queue.done || cancelling) return "unavailable"
      const current = await starting
      if (queue.done || cancelling) return "unavailable"
      if (!current.steer) return "unsupported"
      return await current.steer(text) === "complete_delivered" ? "accepted" : "unavailable"
    },
    async interrupt() {
      if (cancelling) return cancelling
      if (queue.done) return
      flush("commentary")
      emit({ type: "terminal", outcome: "aborted" })
      return cancelling = starting.then(current => current.cancel())
    },
  } satisfies Turn & { done: boolean }
}

export type CursorRun = Run
