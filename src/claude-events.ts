/**
 * Claude may send separate text and tool blocks for one assistant message.
 * Hold unclassified text until the next block or result establishes its phase.
 */
import { count, eventQueue, object, string, toolError } from "./shared.js"
import type { HarnessEvent, HarnessMcpServer } from "./index.js"

type Frame = Record<string, unknown>

function usage(result: Frame, hasSubagents: boolean) {
  const raw = object(result.usage)
  const input = count(raw.input_tokens)
  const outputTokens = count(raw.output_tokens)
  const cachedInputTokens = count(raw.cache_read_input_tokens)
  const cacheCreationTokens = count(raw.cache_creation_input_tokens)
  if (input === undefined || outputTokens === undefined) return
  return {
    inputTokens: input + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0), outputTokens,
    cachedInputTokens, cacheCreationTokens, reasoningTokens: count(object(raw.output_tokens_details).thinking_tokens),
    durationMs: count(result.duration_ms), usageStatus: "complete" as "complete" | "partial", usageScope: "main_agent" as const, hasSubagents,
  }
}

export function claudeEvents(send: (frame: object) => void, unattended: boolean, mcp?: HarnessMcpServer) {
  const prefix = mcp && "mcp__" + (mcp.name ?? "tools") + "__"
  const toolName = (name: string) => prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name
  const queue = eventQueue()
  const { emit } = queue
  const tools = new Map<string, Extract<HarnessEvent, { type: "tool-start" | "tool-end" }>>()
  let pending: { id: string, messageId: string, text: string } | undefined
  const steers = new Set<string>()
  const segments: ReturnType<typeof usage>[] = []
  let final = false
  let interrupted = false
  let hasSubagents = false
  let streamedThinking = false
  function flush(phase: "commentary" | "final") {
    if (!pending) return
    emit({ ...pending, type: "text", phase })
    final = phase === "final"
    pending = undefined
  }

  function fail(error: unknown) {
    flush("commentary")
    queue.fail(error)
  }

  async function control(id: string, request: Frame) {
    const name = string(request.tool_name) ?? "Tool"
    const input = object(request.input)
    const respond = (response: object) => send({ type: "control_response", response: { subtype: "success", request_id: id, response } })
    if (request.subtype === "elicitation") {
      const answer = await queue.request({ type: "input", id, questions: [{ id, question: request.message, schema: request.requestedSchema }] })
      return respond(answer && "answers" in answer ? { action: "accept", content: answer.answers } : { action: "cancel" })
    }
    if (request.subtype !== "can_use_tool") {
      send({ type: "control_response", response: { subtype: "error", request_id: id, error: "Unsupported Claude control request" } })
      return
    }
    flush("commentary")
    if (mcp?.preapprovedTools?.some(tool => name === prefix + tool)) {
      return respond({ behavior: "allow", updatedInput: input })
    }
    if (name === "AskUserQuestion" && Array.isArray(input.questions)) {
      const questions = input.questions.map(item => ({ ...object(item), id: object(item).question }))
      const answer = await queue.request({ type: "input", id, questions })
      if (answer && "answers" in answer) {
        const answers = Object.fromEntries(Object.entries(answer.answers).map(([key, value]) => [key, Array.isArray(value) ? value.join(", ") : String(value)]))
        return respond({ behavior: "allow", updatedInput: { ...input, answers } })
      }
    }
    else if (!unattended) {
      const answer = await queue.request({ type: "approval", id, name: toolName(name), input, reason: string(request.decision_reason) })
      if (answer && "approved" in answer && answer.approved) return respond({ behavior: "allow", updatedInput: input })
    }
    respond({ behavior: "deny", message: "Permission was not granted." })
  }

  function content(frame: Frame) {
    const message = object(frame.message)
    if (frame.type === "assistant" && frame.error && message.model === "<synthetic>") return
    const messageId = string(message.id) ?? string(frame.uuid) ?? queue.id
    if (!Array.isArray(message.content)) return
    for (const item of message.content) {
      const block = object(item)
      if (block.type === "text" && frame.type === "assistant" && !frame.parent_tool_use_id && typeof block.text === "string") {
        if (pending && pending.messageId !== messageId) flush("commentary")
        pending = { id: messageId, messageId, text: (pending?.text ?? "") + block.text }
      }
      if (block.type === "thinking" && !streamedThinking && typeof block.thinking === "string") {
        emit({ type: "reasoning", id: messageId, text: block.thinking })
      }
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        flush("commentary")
        const tool = { type: "tool-start" as const, id: block.id, name: toolName(block.name), input: block.input }
        hasSubagents ||= block.name === "Task" || block.name === "Agent"
        tools.set(block.id, tool)
        emit(tool)
        if (block.name === "TodoWrite" || block.name === "ExitPlanMode") emit({ type: "plan", id: block.id, kind: block.name, value: block.input })
      }
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const tool = tools.get(block.tool_use_id)
        if (!tool) continue
        emit({ ...tool, type: "tool-end", output: block, error: block.is_error ? toolError(block.content) ?? "Tool failed" : undefined })
        tools.delete(block.tool_use_id)
      }
    }
    if (message.stop_reason === "tool_use") flush("commentary")

  }

  function receive(frame: Frame) {
    if (queue.done) return
    const echoes = Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids : [frame.user_message_uuid]
    for (const uuid of echoes) if (typeof uuid === "string") steers.delete(uuid)
    if (frame.type === "command_lifecycle" && typeof frame.command_uuid === "string" && steers.has(frame.command_uuid)) {
      if (frame.state === "started") steers.delete(frame.command_uuid)
      if (["cancelled", "discarded", "refused"].includes(String(frame.state)) && !interrupted) {
        fail(new Error("Claude did not accept the correction"))
      }
    }
    if (frame.type === "control_request" && typeof frame.request_id === "string") {
      void control(frame.request_id, object(frame.request)).catch(fail)
    }
    else if (frame.type === "control_cancel_request" && typeof frame.request_id === "string") queue.cancel(frame.request_id)
    else if (frame.type === "stream_event") {
      const event = object(frame.event)
      const delta = object(event.delta)
      if (event.type === "message_start") streamedThinking = false
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        streamedThinking = true
        emit({ type: "reasoning", id: queue.id, text: delta.thinking })
      }
      if (delta.stop_reason === "tool_use") flush("commentary")
    }
    else if (frame.type === "assistant" || frame.type === "user") content(frame)
    else if (frame.type === "system" && typeof frame.subtype === "string" && frame.subtype.startsWith("task_")) {
      emit({ type: "task", id: string(frame.task_id), kind: frame.subtype, value: frame })
    }
    else if (frame.type === "system" && frame.subtype === "compact_boundary") {
      const metadata = object(frame.compact_metadata)
      emit({ type: "data", id: string(frame.uuid), kind: "context-compaction", value: {
        trigger: string(metadata.trigger), tokensBefore: count(metadata.pre_tokens), tokensAfter: count(metadata.post_tokens), durationMs: count(metadata.duration_ms),
      } })
    }
    else if (frame.type === "system" && frame.subtype === "api_retry") {
      const cause = typeof frame.error_status === "number" ? "HTTP " + frame.error_status : string(frame.error) ?? "connection error"
      emit({ type: "warning", message: `Claude API request failed (${cause}). Retry ${frame.attempt} of ${frame.max_retries} in ${frame.retry_delay_ms} ms.` })
    }
    else if (frame.type === "result") {
      const failed = frame.is_error === true || frame.subtype !== "success"
      const continuing = !failed && !interrupted && steers.size > 0 && echoes.some(uuid => typeof uuid === "string")
      const structured = !failed && !interrupted && !continuing ? frame.structured_output : undefined
      flush(failed || interrupted || continuing || structured !== undefined ? "commentary" : "final")
      const tokens = usage(frame, hasSubagents)
      if (continuing) {
        segments.push(tokens)
        return
      }
      if (structured !== undefined) emit({ type: "text", id: queue.id, phase: "final", text: JSON.stringify(structured) })
      else if (!failed && !final && !interrupted && string(frame.result)) {
        emit({ type: "text", id: queue.id, phase: "final", text: String(frame.result) })
      }
      if (tokens) {
        for (const segment of segments) {
          if (!segment) {
            tokens.usageStatus = "partial"
            continue
          }
          tokens.inputTokens += segment.inputTokens
          tokens.outputTokens += segment.outputTokens
          for (const key of ["cachedInputTokens", "cacheCreationTokens", "reasoningTokens", "durationMs"] as const) {
            const previous = segment[key]
            if (previous !== undefined && tokens[key] !== undefined) tokens[key] += previous
            else tokens[key] = undefined
          }
        }
      }
      if (tokens) emit({ type: "usage", scope: "turn", tokens, raw: frame.usage })
      const detail = failed ? string(frame.result) ?? (Array.isArray(frame.errors) ? frame.errors.join("\n") : string(frame.subtype)) : string(frame.stop_reason)
      const reason = failed && typeof frame.api_error_status === "number" ? "HTTP " + frame.api_error_status + " " + (detail ?? "") : detail
      emit({ type: "terminal", outcome: interrupted ? "aborted" : failed ? "failed" : "completed", reason, usage: tokens })
    }
  }
  return {
    queue, receive, steers, fail,
    get active() { return !interrupted && !queue.done },
    interrupt() { interrupted = true },
  }
}
