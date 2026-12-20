/**
 * Translate Muse MSP notifications for one session and one native turn.
 * Item snapshots can repeat streamed deltas. Only publish the new suffix
 * and keep the latest approval requirement for each outstanding request.
 */
import type { HarnessEvent, Turn } from "./index.js"
import { count, eventQueue, object, string, type OpenOptions } from "./shared.js"
import type { Frame } from "./stdio-rpc.js"

type Command = (method: string, params: object) => Promise<Frame>
type Usage = NonNullable<Extract<HarnessEvent, { type: "terminal" }>["usage"]>

function toolArgs(value: unknown): unknown {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) }
  catch { return value }
}

function choiceId(approval: Frame, approved: boolean) {
  const choices = Array.isArray(approval.availableChoices) ? approval.availableChoices.map(object) : []
  const choice = approved ? choices.find(choice => choice.decision === "approved" && choice.scope === "once")
    : choices.find(choice => choice.decision === "denied") ?? choices.find(choice => choice.decision === "deniedPolicyAmendment")
      ?? choices.find(choice => choice.decision === "abort")
  if (!choice) throw new Error("Muse did not offer this approval decision")
  return choice.choiceId
}

function answersFor(questions: Frame[], answers: Frame) {
  return questions.map(question => {
    const questionId = String(question.id)
    const raw = answers[questionId]
    const values = [...new Set(Array.isArray(raw) ? raw : [raw])].filter((value): value is string => typeof value === "string")
    const labels = new Set(Array.isArray(question.options) ? question.options.map(option => object(option).label) : [])
    const selected = values.filter(value => labels.has(value))
    const custom = values.filter(value => !labels.has(value)).join("\n")
    const selection = object(question.selection)
    if (custom.length > 500 || !custom && !selected.length) throw new Error("Invalid Muse custom answer")
    if (selected.length && (selected.length < (count(selection.minSelections) ?? 0)
      || selected.length > (selection.mode === "single" ? 1 : count(selection.maxSelections) ?? Infinity))) {
      throw new Error("Invalid Muse selection count")
    }
    return {
      questionId,
      ...selected.length ? selection.mode === "single" ? { selectedLabel: selected[0] } : { selectedLabels: selected } : {},
      ...custom ? selected.length ? { note: custom } : { freeText: custom } : {},
    }
  })
}

export function museTurn(sessionId: string, id: string, command: Command, options: OpenOptions) {
  const queue = eventQueue()
  const { emit, events } = queue
  const items = new Map<string, Frame>()
  const requests = new Map<string, Frame>()
  let usage: Usage | undefined
  let hasSubagents = false
  let interrupted = false

  function reportUsage(raw: Frame, promptTokens?: number) {
    const complete = promptTokens === undefined
    const previous = complete ? undefined : usage
    usage = {
      usageStatus: complete ? "complete" : "partial", usageScope: "main_agent", hasSubagents,
      inputTokens: complete ? usage?.inputTokens ?? count(raw.inputTokens) : (usage?.inputTokens ?? 0) + promptTokens,
      outputTokens: (previous?.outputTokens ?? 0) + (count(raw.outputTokens) ?? 0),
      cachedInputTokens: (previous?.cachedInputTokens ?? 0) + (count(raw.cacheReadTokens) ?? count(raw.cachedTokens) ?? 0),
      cacheCreationTokens: (previous?.cacheCreationTokens ?? 0) + (count(raw.cacheWriteTokens) ?? 0),
      reasoningTokens: (previous?.reasoningTokens ?? 0) + (count(raw.reasoningTokens) ?? 0),
    }
    emit({ type: "usage", scope: "turn", tokens: { ...usage, reasoningOutputTokens: usage.reasoningTokens }, raw })
  }

  function publish(item: Frame, delta?: Frame) {
    const key = String(item.itemId)
    const previous = items.get(key)
    if (delta) {
      if (!previous || previous.status !== "inProgress") return
      const field = string(delta.field) ?? "text"
      const index = /^summary\.(\d+)$/.exec(field)?.[1]
      if (index && Number(index) < 100) {
        const summary = Array.isArray(previous.summary) ? [...previous.summary] : []
        summary[Number(index)] = (summary[Number(index)] ?? "") + delta.delta
        item = { ...previous, summary }
      }
      else if (field === "text") item = { ...previous, text: String(previous.text ?? "") + delta.delta }
      else if (field === "visibleOutput" || field === "output") {
        item = { ...previous, visibleOutput: String(previous.visibleOutput ?? "") + delta.delta }
        emit({ type: "data", id: key, kind: "item/delta", value: delta.delta })
      }
      else return
    }
    else if (previous && Number(previous.revision) >= Number(item.revision)) return
    items.set(key, item)
    if (item.kind === "agentMessage" || item.kind === "reasoning") {
      const text = (value?: Frame) => string(value?.text) ?? (Array.isArray(value?.summary) ? value.summary.join("\n") : string(value?.fallbackText) ?? "")
      const suffix = text(item).slice(text(previous).length)
      if (!suffix) return
      if (item.kind === "reasoning") emit({ type: "reasoning", id: key, text: suffix })
      else emit({ type: "text", id: key, messageId: key, phase: "final", text: suffix })
    }
    else if (item.kind === "workflow" || item.kind === "subagent") {
      hasSubagents = true
      emit({ type: "task", id: key, kind: item.kind, value: item })
    }
    else if (item.kind === "toolCall" || item.kind === "userShell") {
      const name = string(item.tool) ?? String(item.kind)
      const input = toolArgs(item.args ?? item.commandText)
      if (!previous) emit({ type: "tool-start", id: key, name, input })
      if (item.status !== "inProgress" && (!previous || previous.status === "inProgress")) {
        emit({
          type: "tool-end", id: key, name, input, durationMs: count(item.durationMs),
          output: item.visibleOutput ?? item.result ?? item.text ?? item.fallbackText,
          error: item.status === "completed" ? undefined : string(item.failureReason) ?? "Muse tool failed",
        })
      }
    }
  }

  const respond: Turn["respond"] = async (requestId, response) => {
    const request = requests.get(requestId)
    if (queue.done || !request) throw new Error("No matching Muse request")
    if ("approved" in response && request.approvalId) {
      const choice = choiceId(request, response.approved)
      requests.delete(requestId)
      emit({ type: "decision", id: requestId, approved: response.approved })
      await command("approval/decide", { approvalId: requestId, requirementId: request.currentRequirementId, choiceId: choice })
    }
    else if ("answers" in response && Array.isArray(request.questions)) {
      const answers = answersFor(request.questions.map(object), object(response.answers))
      requests.delete(requestId)
      emit({ type: "answered", id: requestId, answers: response.answers })
      await command("userInput/answer", { userInputId: requestId, answers })
    }
    else throw new Error("Mismatched Muse response")
  }

  function receive(frame: Frame) {
    const params = object(frame.params)
    const item = object(params.item)
    if (params.sessionId !== sessionId) return
    if (params.turnId && params.turnId !== id || item.turnId && item.turnId !== id) return
    switch (frame.method) {
      case "item/started":
      case "item/updated":
      case "item/completed":
        publish(item)
        break
      case "item/delta":
        publish(params, params)
        break
      case "approval/requested":
      case "approval/updated": {
        const id = String(params.approvalId)
        const previous = requests.get(id)
        requests.set(id, params)
        if (previous && object(previous.currentRequirementId).sourceIndex === object(params.currentRequirementId).sourceIndex) break
        if (options.approvalPolicy === "never") void respond(id, { approved: false }).catch(queue.fail)
        else emit({
          type: "approval", id, name: string(params.toolName) ?? String(object(params.subject).kind),
          input: toolArgs(params.rawArgs ?? params.subject), reason: string(object(params.subject).command),
        })
        break
      }
      case "userInput/requested": {
        const id = String(params.userInputId)
        requests.set(id, params)
        const questions = Array.isArray(params.questions) ? params.questions.map(object) : []
        emit({ type: "input", id, questions: questions.map(question => ({
          ...question, multiSelect: object(question.selection).mode === "multiple", required: true, allowCustomAnswer: true,
        })) })
        break
      }
      case "approval/resolved":
      case "userInput/settled":
        requests.delete(String(params.approvalId ?? params.userInputId))
        break
      case "session/tokenUsage":
        reportUsage(object(params.usage), count(params.promptTokens))
        break
      case "session/todoListChanged":
        emit({ type: "plan", kind: frame.method, value: params })
        break
      case "view/gap":
        queue.fail("Muse delivery gap requires session recovery")
        break
      case "turn/completed":
        if (params.turnId !== id) break
        if (params.usage) reportUsage(object(params.usage))
        emit({
          type: "terminal", usage, reason: string(object(params.error).message) ?? string(params.reason),
          outcome: params.terminal === "completed" ? "completed" : params.terminal === "cancelled" ? "aborted" : "failed",
        })
        break
    }
  }

  const handle: Turn = {
    id, events, respond,
    async steer(text) {
      if (queue.done || interrupted) return "unavailable"
      const ack = await command("turn/steer", { expectedTurnId: id, input: [{ type: "text", text }] })
      return ack.turnId === id ? "accepted" : "unavailable"
    },
    async interrupt() {
      if (queue.done || interrupted) return
      interrupted = true
      await command("turn/interrupt", { turnId: id })
    },
  }
  return { handle, queue, receive }
}
