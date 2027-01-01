/**
 * ACP context-window updates are observations, not billed prompt usage.
 * Historical updates from session/load are ignored before a turn starts.
 */
import { lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { CreateElicitationRequest, CreateElicitationResponse, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import { unrestricted } from "./acp-launch.js"
import { eventQueue, object, string, type OpenOptions } from "./shared.js"

function insideWorkspace(cwd: string, value: unknown, checkParent = true): boolean {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.split(/[\\/]/).includes("..")) return false
  if (!isAbsolute(value) && (/^(~|[a-z][a-z0-9+.-]*:)/i.test(value) || (sep === "/" && value.includes("\\")))) return false
  let path = resolve(cwd, value)
  // Replacing, deleting or renaming a file changes the directory entry even when the final symlink points inside.
  if (checkParent && !insideWorkspace(cwd, dirname(path), false)) return false
  try {
    while (!lstatSync(path, { throwIfNoEntry: false })) {
      const parent = dirname(path)
      if (parent === path) return false
      path = parent
    }
    const local = relative(realpathSync.native(cwd), realpathSync.native(path))
    return !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep)
  }
  catch {
    return false
  }
}

// ACP v1 strips extension fields from diffs. Carry changes through SDK validation
// in the supported metadata field, then check every path before approval.
const diffsKey = "ai-harnesses/diffs"

export function preserveDiffChanges<T>(readable: ReadableStream<T>) {
  return readable.pipeThrough(new TransformStream<T, T>({
    transform(message, controller) {
      const { method, params } = object(message)
      const call = method === "session/update" ? object(params).update
        : method === "session/request_permission" ? object(params).toolCall : undefined
      const tool = object(call)
      // Validation can drop an entire incomplete diff, so keep its paths on the tool.
      if (Array.isArray(tool.content)) {
        const diffs = tool.content.filter(item => object(item).type === "diff")
        tool._meta = { ...object(tool._meta), [diffsKey]: diffs }
      }
      controller.enqueue(message)
    },
  }))
}

// The locations of a move can name only its source, so its input must be exactly one of these pairs.
const movePairs = [["path", "destination"], ["source", "destination"], ["oldPath", "newPath"], ["oldPath", "path"], ["from", "to"]]

function autoApprove(options: OpenOptions, call: RequestPermissionRequest["toolCall"]) {
  if (unrestricted(options)) return true
  const input = object(call.rawInput)
  const moveInput = ["source", "destination", "from", "to", "oldPath", "newPath"].some(key => key in input)
  if (["read", "search", "think"].includes(call.kind ?? "")) return !moveInput && !reportedDiffs(call).length
  if (options.runtimeMode !== "auto-accept-edits" || options.sandboxPolicy || !["edit", "delete", "move"].includes(call.kind ?? "")) return false
  let hasPathPair = call.kind === "move" || moveInput
  const keys = hasPathPair
    ? movePairs.find(pair => Object.keys(input).length === pair.length && pair.every(key => key in input))
    : ["path", "filePath", "file_path"]
  if (!keys) return false
  const paths = [
    ...(call.locations ?? []).map(location => location.path),
    ...keys.flatMap(key => key in input ? [input[key]] : []),
  ]
  const rawMove = hasPathPair && keys.map(key => input[key])
  let changeCount = 0
  const diffs = call._meta?.[diffsKey]
  for (const item of Array.isArray(diffs) ? diffs : call.content ?? []) {
    const part = object(item)
    if (part.type !== "diff") continue
    paths.push(part.path)
    const changes = part.changes
    if (changes !== undefined && !Array.isArray(changes)) return false
    if (rawMove && changes === undefined) {
      // A v1 preview names only the file whose contents it shows.
      if (typeof part.newText !== "string" || !rawMove.includes(part.path)) return false
    }
    else if (rawMove) {
      const change = object(Array.isArray(changes) && changes[0])
      const matchingOperation = change.operation === "move" || (call.kind === "edit" && change.operation === "copy")
      if (!matchingOperation || change.oldPath !== rawMove[0] || change.path !== rawMove[1]) return false
    }
    changeCount += Array.isArray(changes) && changes.length ? changes.length : 1
    if (Array.isArray(changes)) for (const item of changes) {
      const change = object(item)
      paths.push(change.path)
      if (change.operation === "move" || change.operation === "copy") {
        if (!rawMove && keys.some(key => key in input && input[key] !== change.oldPath && input[key] !== change.path)) return false
        hasPathPair = true
        paths.push(change.oldPath)
      }
    }
  }
  // A rename or copy can redirect later paths through a relocated relative symlink.
  if (changeCount > 1 && hasPathPair) return false
  return paths.length > 0 && paths.length <= 256 && paths.every(path => insideWorkspace(options.cwd, path))
}

type PermissionCall = RequestPermissionRequest["toolCall"]

type PermissionFields = PermissionCall & { ambiguous: boolean }

function reportedDiffs(call: PermissionCall) {
  const diffs = call._meta?.[diffsKey]
  return Array.isArray(diffs) ? diffs : (call.content ?? []).filter(part => part.type === "diff")
}

function permissionFields(call: PermissionCall, previous?: PermissionFields): PermissionFields {
  const earlier = previous ? reportedDiffs(previous) : []
  const current = reportedDiffs(call)
  const diffs = isDeepStrictEqual(earlier, current) ? earlier : earlier.concat(current)
  const locations = [...previous?.locations ?? [], ...call.locations ?? []]
  // Conflicting inputs cannot safely replace earlier evidence for a pending tool.
  const ambiguous = !!previous?.ambiguous || locations.length > 256 || diffs.length > 256
    || (previous?.kind != null && call.kind != null && previous.kind !== call.kind)
    || (previous?.rawInput != null && call.rawInput != null && !isDeepStrictEqual(previous.rawInput, call.rawInput))
  return {
    toolCallId: call.toolCallId,
    kind: call.kind ?? previous?.kind,
    rawInput: call.rawInput ?? previous?.rawInput,
    locations: locations.slice(0, 256),
    _meta: { [diffsKey]: diffs.slice(0, 256) },
    ambiguous,
  }
}

export function acpEvents(options: OpenOptions) {
  const queue = eventQueue()
  const { emit } = queue
  const tools = new Map<string, { name: string, title?: string, input: unknown }>()
  const permissions = new Map<string, PermissionFields>()
  const pending = new Set<string>()
  let cancelled = false
  let message = crypto.randomUUID()
  let hasSubagents = false

  function update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return
        const id = update.messageId ?? message
        const text = update.content.text
        if (update.sessionUpdate === "agent_thought_chunk") emit({ type: "reasoning", id, text })
        else emit({ type: "text", id, messageId: id, phase: update._meta?.phase === "commentary" ? "commentary" : "final", text })
        break
      }
      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId
        const previous = tools.get(id)
        const tool = {
          name: update.name ?? previous?.name ?? update.title ?? update.kind ?? "tool",
          title: update.title ?? previous?.title, input: update.rawInput ?? previous?.input,
        }
        if (!previous) {
          emit({ type: "tool-start", id, ...tool })
          message = crypto.randomUUID()
        }
        for (const entry of update.content ?? []) {
          if (entry.type === "diff") emit({ type: "diff", id, kind: "file", value: entry })
        }
        if (update.status === "completed" || update.status === "failed") {
          emit({ type: "tool-end", id, ...tool, output: update.rawOutput ?? update.content,
            error: update.status === "failed" ? string(update.rawOutput) ?? tool.title ?? "Tool failed" : undefined })
          tools.delete(id)
          permissions.delete(id)
        }
        else {
          tools.set(id, tool)
          permissions.set(id, permissionFields(update, permissions.get(id)))
        }
        break
      }
      case "plan": case "plan_update": case "plan_removed":
        emit({ type: "plan", kind: update.sessionUpdate, value: update })
        break
      case "subagent_update":
        hasSubagents = true
        emit({ type: "task", kind: update.sessionUpdate, value: update })
        break
      case "notice":
        emit({ type: update.severity === "error" ? "failure" : "warning", message: update.description ?? update.title })
        break
      case "usage_update":
        emit({ type: "data", kind: "context-usage", value: update })
        break
    }
  }

  async function permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const fields = permissionFields(request.toolCall, permissions.get(request.toolCall.toolCallId))
    const toolCall = { ...request.toolCall, ...fields }
    permissions.set(fields.toolCallId, fields)
    const id = crypto.randomUUID()
    const cancel = { outcome: { outcome: "cancelled" as const } }
    if (cancelled || queue.done) return cancel
    let approved = fields.ambiguous ? unrestricted(options) : autoApprove(options, toolCall)
    if (!approved && options.approvalPolicy !== "never") {
      pending.add(id)
      const answer = await queue.request({ type: "approval", id, name: toolCall.name ?? toolCall.title ?? toolCall.kind ?? "tool", input: toolCall.rawInput, reason: toolCall.title ?? undefined })
      pending.delete(id)
      if (!answer || !("approved" in answer)) return cancel
      approved = answer.approved
    }
    const selected = request.options.find(option => option.kind === (approved ? "allow_once" : "reject_once"))
    return selected ? { outcome: { outcome: "selected", optionId: selected.optionId } } : cancel
  }

  async function elicitation(request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    if (cancelled || queue.done || request.mode !== "form") return { action: "cancel" }
    const id = crypto.randomUUID()
    const schema = object(request.requestedSchema)
    const questions = Object.entries(object(schema.properties)).map(([key, value]) => ({
      id: key, question: string(object(value).title) ?? request.message, schema: value,
    }))
    pending.add(id)
    const response = await queue.request({ type: "input", id, questions })
    pending.delete(id)
    return response && "answers" in response ? { action: "accept", content: response.answers } : { action: "cancel" }
  }

  function finish({ stopReason, usage }: PromptResponse) {
    const tokens = usage && {
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedReadTokens ?? undefined,
      cacheCreationTokens: usage.cachedWriteTokens ?? undefined, reasoningOutputTokens: usage.thoughtTokens ?? undefined,
    }
    if (tokens) emit({ type: "usage", scope: "turn", tokens, raw: usage })
    emit({ type: "terminal", reason: stopReason, outcome: cancelled || stopReason === "cancelled" ? "aborted" : stopReason === "end_turn" ? "completed" : "failed",
      usage: tokens ? { ...tokens, usageStatus: "complete", usageScope: "main_agent", hasSubagents, reasoningTokens: tokens.reasoningOutputTokens } : undefined })
  }

  return {
    queue, update, finish, permission, elicitation,
    get active() { return !cancelled && !queue.done },
    cancel() {
      cancelled = true
      for (const id of pending) queue.cancel(id)
    },
    fail(error: unknown) {
      if (cancelled) emit({ type: "terminal", outcome: "aborted" })
      else queue.fail(error)
    },
  }
}
