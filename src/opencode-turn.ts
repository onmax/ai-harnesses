/**
 * Subscribe before admitting input. OpenCode 1 emits both part snapshots
 * and deltas. OpenCode 2 emits step and execution events on a global stream.
 */
import { count, eventQueue, object, string } from "./shared.js"
import type { Server } from "./opencode-server.js"
import type { Turn } from "./index.js"

type Frame = Record<string, unknown>
type Image = { mimeType: string, name?: string, uri: string }

async function readFrames(
  stream: Awaited<ReturnType<Server["subscribe"]>>,
  onFrame: (frame: Frame) => boolean,
) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const data: string[] = []
  const newline = /\r\n?|\n/g
  let buffer = ""
  let skipLf = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (!text && !done) continue
      newline.lastIndex = buffer.length
      buffer += text
      let start = skipLf && text.startsWith("\n") ? 1 : 0
      if (start) newline.lastIndex = start
      skipLf = text.endsWith("\r")
      for (let match = newline.exec(buffer); match; match = newline.exec(buffer)) {
        const end = match.index
        if (end === start) {
          if (data.length) {
            const payload = data.length === 1 ? data[0] : data.join("\n")
            data.length = 0
            if (payload && onFrame(object(JSON.parse(payload)))) return
          }
        }
        else if (
          end - start >= 5
          && buffer.charCodeAt(start) === 100
          && buffer.startsWith("data:", start)
        ) {
          const offset = start + (buffer.charCodeAt(start + 5) === 32 ? 6 : 5)
          data.push(buffer.slice(offset, end))
        }
        start = newline.lastIndex
      }
      if (start) buffer = buffer.slice(start)
      if (done) break
    }
  }
  finally { await reader.cancel().catch(() => {}) }
  throw new Error("OpenCode event stream disconnected")
}

export function openCodeTurn(api: Server, session: string, model: unknown, text: string, images: Image[], unattended: boolean) {
  const queue = eventQueue()
  const { emit, id, events, respond } = queue
  const path = api.prefix + "/session/" + encodeURIComponent(session)
  const cancel = new AbortController()
  const roles = new Map<string, "user" | "assistant">()
  const blocks = new Map<string, { type: "text" | "reasoning", messageId: string, length: number, chunks: string[], deferred?: boolean }>()
  const tools = new Map<string, { name: string, input: unknown }>()
  const responses = new Set<string>()
  let interrupting: Promise<void> | undefined
  let submitted = false

  function flush(phase: "final" | "commentary", attributed?: string) {
    for (const [id, block] of blocks) {
      if (block.type !== "text" || !block.length) continue
      if (attributed !== undefined && (!block.deferred || block.messageId !== attributed)) continue
      const role = roles.get(block.messageId)
      if (role === "user") continue
      if (!api.v2 && role === undefined && (phase === "commentary" || block.deferred)) {
        block.deferred = true
        continue
      }
      const text = block.chunks.length === 1 ? block.chunks[0] : block.chunks.join("")
      emit({ type: "text", id, phase, messageId: block.messageId, text })
      blocks.delete(id)
    }
  }
  function fail(error: unknown) {
    flush("commentary")
    queue.fail(error)
    cancel.abort()
  }
  function finish(requested: "completed" | "aborted" | "failed", error?: unknown) {
    const outcome = interrupting ? "aborted" : requested
    flush(outcome === "completed" ? "final" : "commentary")
    const reason = string(object(object(error).data).message) ?? string(object(error).message) ?? string(object(error).name)
    emit({ type: "terminal", outcome, reason })
  }
  function usage(responseId: string, value: unknown) {
    const raw = object(value)
    const input = count(raw.input)
    const output = count(raw.output)
    if (responses.has(responseId) || input === undefined || output === undefined) return
    responses.add(responseId)
    const cache = object(raw.cache)
    const cachedInputTokens = count(cache.read) ?? 0
    const cacheCreationTokens = count(cache.write) ?? 0
    const reasoningOutputTokens = count(raw.reasoning) ?? 0
    emit({ type: "usage", scope: "response", responseId, raw, tokens: {
      inputTokens: input + cachedInputTokens + cacheCreationTokens, outputTokens: output + reasoningOutputTokens,
      cachedInputTokens, cacheCreationTokens, reasoningOutputTokens,
    } })
  }
  async function ask(type: string, data: Frame) {
    flush("commentary")
    const id = String(data.id)
    const encoded = encodeURIComponent(id)
    if (type === "permission.asked") {
      const name = String(data.action ?? data.permission)
      const answer = unattended ? undefined : await queue.request({ type: "approval", id, name, input: data, reason: string(data.message) })
      if (queue.done || !answer && !unattended) return
      const decision = answer && "approved" in answer && answer.approved ? "once" : "reject"
      await api.json((api.v2 ? path : "") + "/permission/" + encoded + "/reply", api.v2 ? { decision } : { reply: decision })
      return
    }
    const fields = api.v2 ? data.fields : data.questions
    if (!Array.isArray(fields)) throw new Error("Invalid OpenCode questions")
    const questions = fields.map(object).map((field, index) => {
      const header = string(field.header)?.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")
      return { ...field, id: string(field.key) ?? "question-" + index + (header ? "-" + header : ""), question: field.question ?? field.label }
    })
    const response = await queue.request({ type: "input", id, questions })
    if (!response || !("answers" in response)) return
    const answers = object(response.answers)
    const values = questions.map(field => {
      const value = answers[field.id]
      return Array.isArray(value) ? value : value === undefined ? [] : [value]
    })
    if (api.v2) {
      const answer = Object.fromEntries(questions.map((field, i) => [field.id, object(field).type === "multiselect" ? values[i] : values[i].join(", ")]))
      await api.json(path + "/form/" + encoded + "/reply", { answer })
    }
    else await api.json("/question/" + encoded + "/reply", { answers: values })
  }
  function tool(id: string, name: string, state: Frame, done: boolean) {
    flush("commentary")
    if (!tools.has(id)) {
      const entry = { name, input: state.input }
      tools.set(id, entry)
      emit({ type: "tool-start", id, ...entry })
    }
    if (done) {
      const entry = tools.get(id)!
      const time = object(state.time)
      const durationMs = typeof time.end === "number" && typeof time.start === "number" ? time.end - time.start : undefined
      emit({ type: "tool-end", id, ...entry, title: string(state.title), output: state.output ?? state.content,
        error: string(state.error) ?? string(object(state.error).message), durationMs })
      tools.delete(id)
    }
  }
  function receive(frame: Frame) {
    const type = String(frame.type)
    const data = object(api.v2 ? frame.data : frame.properties)
    const part = object(data.part)
    const info = object(data.info)
    const form = object(data.form)
    if ((data.sessionID ?? part.sessionID ?? info.sessionID ?? form.sessionID) !== session) return
    if (type === "permission.asked" || type === "question.asked" || type === "form.created") {
      void ask(type, type === "form.created" ? form : data).catch(fail)
    }
    else if (type === "permission.replied" || type === "question.replied" || type === "question.rejected" || type === "form.cancelled" || type === "form.replied") {
      queue.cancel(String(data.requestID ?? data.id))
    }
    else if (type === "message.updated") {
      if (info.role === "user" || info.role === "assistant") roles.set(String(info.id), info.role)
      if (!api.v2 && info.role === "assistant") flush("commentary", String(info.id))
      if (info.role !== "user") {
        if (object(info.time).completed) usage(String(info.id), info.tokens)
        if (info.error) finish("failed", info.error)
      }
    }
    else if (type === "message.part.updated" && part.type === "tool") {
      const state = object(part.state)
      if (state.status !== "pending") tool(String(part.callID ?? part.id), String(part.tool), state, state.status !== "running")
    }
    else if (type === "session.compacted") emit({ type: "data", id: string(frame.id), kind: "context-compaction", value: {} })
    else if (type === "session.tool.input.started") tools.set(String(data.id), { name: String(data.name), input: undefined })
    else if (type === "session.tool.called" || type === "session.tool.success" || type === "session.tool.failed") {
      const id = String(data.id)
      const name = tools.get(id)?.name ?? String(data.name)
      if (type === "session.tool.called") tools.delete(id)
      tool(id, name, data, type !== "session.tool.called")
    }
    else if (type === "session.step.ended" || type === "session.step.failed") usage(String(data.assistantMessageID), data.tokens)
    else if (type === "message.part.updated" || type === "message.part.delta" || /^session\.(text|reasoning)\./.test(type)) {
      const messageId = String(data.assistantMessageID ?? part.messageID ?? data.messageID)
      if (roles.get(messageId) === "user" || part.synthetic || part.ignored) return
      const kind = api.v2 ? type.split(".")[1] : string(part.type)
      const id = api.v2 ? [messageId, kind, data.ordinal].join(":") : String(part.id ?? data.partID)
      const previous = blocks.get(id)
      const blockType = kind ?? previous?.type ?? data.field
      if (blockType !== "text" && blockType !== "reasoning") return
      const beforeLen = previous?.length ?? 0
      const snapshot = string(part.text ?? data.text)
      if (snapshot !== undefined) {
        if (blockType === "reasoning") {
          if (snapshot.length > beforeLen) emit({ type: "reasoning", id, text: snapshot.slice(beforeLen) })
          if (previous) {
            previous.type = blockType
            previous.messageId = messageId
            previous.length = snapshot.length
            previous.chunks.length = 0
          }
          else blocks.set(id, { type: blockType, messageId, length: snapshot.length, chunks: [] })
        }
        else if (previous) {
          previous.type = blockType
          previous.messageId = messageId
          previous.length = snapshot.length
          previous.chunks = [snapshot]
        }
        else blocks.set(id, { type: blockType, messageId, length: snapshot.length, chunks: [snapshot] })
      }
      else {
        const delta = string(data.delta) ?? ""
        if (blockType === "reasoning") {
          if (delta) emit({ type: "reasoning", id, text: delta })
          if (previous) {
            previous.type = blockType
            previous.messageId = messageId
            previous.length = beforeLen + delta.length
          }
          else blocks.set(id, { type: blockType, messageId, length: delta.length, chunks: [] })
        }
        else if (previous) {
          previous.type = blockType
          previous.messageId = messageId
          if (delta) {
            previous.chunks.push(delta)
            previous.length = beforeLen + delta.length
          }
        }
        else blocks.set(id, { type: blockType, messageId, length: delta.length, chunks: delta ? [delta] : [] })
      }
    }
    else if (type === "session.execution.succeeded" || type === "session.idle" || type === "session.status" && object(data.status).type === "idle") finish("completed")
    else if (type === "session.execution.interrupted") finish("aborted")
    else if (type === "session.execution.failed" || type === "session.error") finish("failed", data.error)
  }

  async function listen(stream: Awaited<ReturnType<Server["subscribe"]>>) {
    try {
      await readFrames(stream, frame => {
        receive(frame)
        return queue.done
      })
    }
    catch (error) {
      if (!interrupting) fail(error)
    }
    finally { cancel.abort() }
  }
  function prompt(text: string, images: Image[], steer = false) {
    if (api.v2) return api.json(path + "/prompt", {
      text, delivery: steer ? "steer" : undefined, files: images.map(({ name, uri }) => ({ name, uri })),
    })
    return api.json(path + "/prompt_async", { model, parts: [
      { type: "text", text }, ...images.map(({ name, mimeType, uri }) => ({ type: "file", filename: name, mime: mimeType, url: uri })),
    ] })
  }
  async function start() {
    try {
      const stream = await api.subscribe(cancel.signal)
      cancel.signal.throwIfAborted()
      void listen(stream)
      submitted = true
      await prompt(text, images)
    }
    catch (error) {
      fail(error)
      throw error
    }
  }
  async function abort() {
    try {
      if (submitted) await api.json(path + (api.v2 ? "/interrupt" : "/abort"), undefined, "POST", true)
    }
    finally {
      finish("aborted")
      cancel.abort()
    }
  }
  return {
    id, events, respond, ready: start(), get done() { return queue.done },
    async steer(text: string) {
      if (interrupting || queue.done) return "unavailable"
      if (!api.v2) return "unsupported"
      await prompt(text, [], true)
      return "accepted"
    },
    async interrupt() {
      if (interrupting) return interrupting
      if (!queue.done) return interrupting = abort()
    },
  } satisfies Turn & { done: boolean, ready: Promise<void> }
}
