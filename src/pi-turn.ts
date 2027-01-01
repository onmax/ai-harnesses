/**
 * A Pi prompt can start several agent runs. Only agent_settled ends the
 * turn. Extension dialogs use native request IDs and can precede acceptance.
 */
import type { Turn } from "./index.js"
import { count, eventQueue, newText, object, string, type EventQueue } from "./shared.js"
import type { Frame, StdioRpc } from "./stdio-rpc.js"

async function dialog(queue: EventQueue, rpc: StdioRpc, frame: Frame, unattended: boolean) {
  const { method, id } = frame
  if (method === "notify") {
    if (frame.notifyType === "warning" || frame.notifyType === "error") queue.emit({ type: "warning", message: String(frame.message) })
    else queue.emit({ type: "data", kind: "notify", value: frame.message })
    return
  }
  if (typeof id !== "string") return
  const title = string(frame.title) ?? "Question"
  const reply = { type: "extension_ui_response", id }
  if (method === "confirm") {
    const name = /^Allow (.+)\?$/.exec(title)?.[1] ?? title
    const response = unattended ? { approved: false } : await queue.request({ type: "approval", name, input: frame.message, reason: title, id })
    if (response && "approved" in response) rpc.send({ ...reply, confirmed: response.approved })
  }
  else if (method === "select" || method === "editor" || method === "input") {
    const options = Array.isArray(frame.options) ? frame.options.map(label => ({ label, description: label, value: label })) : []
    const response = await queue.request({ type: "input", id, questions: [{
      id, header: title, question: string(frame.message) ?? string(frame.placeholder) ?? title,
      initialAnswer: frame.prefill, options,
    }] })
    if (!response || !("answers" in response)) return
    const answer = object(response.answers)[id]
    const value = Array.isArray(answer) ? answer[0] : answer
    rpc.send(typeof value === "string" ? { ...reply, value } : { ...reply, cancelled: true })
  }
}

export function piTurn(rpc: StdioRpc, text: string, images: object[], unattended: boolean): Turn {
  const queue = eventQueue()
  const { id, emit, events, respond } = queue
  const tools = new Map<string, unknown>()
  const streamed = new Map<number, number>()
  let sequence = 0
  let interrupted = false
  let hasSubagents = false
  let failure: string | undefined
  let lastUsage: Frame | undefined
  let totals: { inputTokens: number, outputTokens: number, cachedInputTokens: number, cacheCreationTokens: number, reasoningTokens: number } | undefined

  function content(index: number, thinking: boolean, value: unknown, snapshot = false) {
    if (typeof value !== "string") return
    const previous = streamed.get(index) ?? 0
    const text = snapshot ? newText(value, previous) : value
    if (!text) return
    streamed.set(index, previous + text.length)
    const messageId = `${id}:${sequence}`
    const key = `${messageId}:${index}`
    if (thinking) emit({ type: "reasoning", id: key, text })
    else emit({ type: "text", id: key, messageId, text, phase: "final" })
  }
  function usage(raw: Frame) {
    const input = count(raw.input)
    const output = count(raw.output)
    if (input === undefined || output === undefined) return
    const cached = count(raw.cacheRead) ?? 0
    const writes = count(raw.cacheWrite) ?? 0
    totals ??= { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }
    totals.inputTokens += input + cached + writes
    totals.outputTokens += output
    totals.cachedInputTokens += cached
    totals.cacheCreationTokens += writes
    totals.reasoningTokens += count(raw.reasoning) ?? 0
    emit({ type: "usage", scope: "turn", tokens: { ...totals, reasoningOutputTokens: totals.reasoningTokens }, raw })
  }
  function finish() {
    emit({
      type: "terminal", outcome: interrupted ? "aborted" : failure ? "failed" : "completed", reason: failure,
      usage: totals && { ...totals, usageScope: "main_agent", usageStatus: "complete", hasSubagents },
    })
  }
  function receive(frame: Frame) {
    switch (frame.type) {
      case "message_update": {
        const part = object(frame.assistantMessageEvent)
        const index = count(part.contentIndex) ?? 0
        if (part.type === "text_delta" || part.type === "thinking_delta") content(index, part.type === "thinking_delta", part.delta)
        if (part.type === "text_end" || part.type === "thinking_end") content(index, part.type === "thinking_end", part.content ?? part.thinking, true)
        if (frame.usage) lastUsage = object(frame.usage)
        break
      }
      case "message_end": {
        const message = object(frame.message)
        if (message.role !== "assistant") break
        if (Array.isArray(message.content)) message.content.forEach((value, index) => {
          const block = object(value)
          content(index, block.type === "thinking", block.text ?? block.thinking, true)
        })
        failure = message.stopReason === "error" ? string(message.errorMessage) ?? "Pi model error" : undefined
        interrupted ||= message.stopReason === "aborted"
        usage(message.usage ? object(message.usage) : lastUsage ?? {})
        lastUsage = undefined
        sequence++
        streamed.clear()
        break
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end": {
        const id = String(frame.toolCallId)
        const name = String(frame.toolName)
        if (frame.type === "tool_execution_start") {
          hasSubagents ||= name === "subagent"
          tools.set(id, frame.args)
          emit({ type: "tool-start", id, name, input: frame.args })
        }
        else if (frame.type === "tool_execution_update") emit({ type: "data", id, kind: frame.type, value: frame.partialResult })
        else {
          const parts = object(frame.result).content
          const error = Array.isArray(parts) && string(object(parts[0]).text)
          emit({ type: "tool-end", id, name, input: tools.get(id), output: frame.result, error: frame.isError ? error || "Pi tool failed" : undefined })
          tools.delete(id)
        }
        break
      }
      case "extension_ui_request":
        void dialog(queue, rpc, frame, unattended).catch(queue.fail)
        break
      case "extension_error":
        emit({ type: "warning", message: String(frame.error) })
        break
      case "agent_settled":
        interrupted ||= frame.aborted === true
        finish()
        break
    }
  }
  rpc.begin({ queue, receive })
  void rpc.request("prompt", { message: text, streamingBehavior: "steer", images: images.length ? images : undefined })
    .then(({ disposition }) => { if (disposition === "handled") finish() }, queue.fail)
  return {
    id, events, respond,
    async steer(message) {
      if (queue.done || interrupted) return "unavailable"
      await rpc.request("steer", { message })
      return "accepted"
    },
    async interrupt() {
      if (queue.done || interrupted) return
      interrupted = true
      await rpc.request("clear_queue")
      if (!queue.done) await rpc.request("abort")
    },
  }
}
