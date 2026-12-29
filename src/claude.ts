/**
 * Claude Code's native streaming CLI protocol. Credentials and MCP headers
 * stay in the launch environment and the initialize request, off argv.
 */
import { createInterface } from "node:readline"
import { claudeWindows } from "./usage-limits.js"
import type { HarnessMcpServer } from "./index.js"
import { claudeEvents } from "./claude-events.js"
import { attachments, configure, startupLifetime, startupMcp, inspectError, invalidReply, launchProcess, object, string, type Driver, type InspectOptions, type OpenOptions } from "./shared.js"

class MissingConversation extends Error {}

function connect(options: InspectOptions, args: string[], cwd?: string) {
  const command = options.command ?? string(options.settings.binaryPath) ?? "claude"
  const process = launchProcess(options, command, [
    ...options.args ?? [], "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
    "--permission-prompt-tool", "stdio", "--include-partial-messages", "--await-initialize", ...args,
  ], cwd)
  const { child } = process
  const requests = new Map<string, PromiseWithResolvers<Record<string, unknown>>>()
  let active: ReturnType<typeof claudeEvents> | undefined
  const disconnected = new AbortController()
  let failure: Error | undefined
  function fail(error: Error) {
    if (failure) return
    failure = error
    if (!(error instanceof MissingConversation)) disconnected.abort(error)
    for (const pending of requests.values()) pending.reject(error)
    active?.queue.fail(error)
  }
  void process.spawned.catch(fail)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("error", fail)
  let tail = ""
  child.stderr.on("data", chunk => {
    if (active) return
    const output = tail + chunk
    tail = output.slice(-64)
    if (/unknown option ['"]?--await-initialize/i.test(output)) {
      fail(new Error("Claude Code does not support --await-initialize. Update Claude Code and retry."))
    }
  })
  lines.on("close", () => fail(new Error(`Claude Code disconnected. Run ${command} in a terminal to check for startup errors.`)))
  lines.on("line", line => {
    try {
      const frame = object(JSON.parse(line))
      if (!active && frame.type === "result" && frame.is_error !== false && Array.isArray(frame.errors)) {
        const message = frame.errors.join("\n")
        return fail(message.startsWith("No conversation found with session ID:") ? new MissingConversation(message) : new Error(message))
      }
      if (frame.type !== "control_response") return active?.receive(frame)
      const result = object(frame.response)
      const request = requests.get(String(result.request_id))
      if (result.subtype === "error") request?.reject(new Error(String(result.error)))
      else request?.resolve(object(result.response))
    }
    catch (error) {
      fail(invalidReply(error, "Claude Code"))
    }
  })
  function send(frame: object) {
    options.signal?.throwIfAborted()
    if (failure) throw failure
    child.stdin.write(JSON.stringify(frame) + "\n")
  }
  async function control(request: object) {
    await process.spawned
    const id = crypto.randomUUID()
    const result = Promise.withResolvers<Record<string, unknown>>()
    requests.set(id, result)
    const timer = setTimeout(() => result.reject(new Error(`Claude request timed out. Run ${command} in a terminal to check that Claude Code starts.`)), 30_000)
    try {
      send({ type: "control_request", request_id: id, request })
      return await result.promise
    }
    finally {
      clearTimeout(timer)
      requests.delete(id)
    }
  }
  return {
    control, disconnected: disconnected.signal,
    close() {
      if (!active) fail(new Error("Claude Code closed"))
      return process.close()
    },
    start(sessionId: string, content: object[], unattended: boolean, mcp?: HarnessMcpServer) {
      if (active && !active.queue.done) throw new Error("A Claude turn is already running")
      const turn = active = claudeEvents(send, unattended, mcp)
      const { id, events, respond } = turn.queue
      const user = { type: "user", session_id: sessionId, parent_tool_use_id: null }
      send({ ...user, uuid: id, message: { role: "user", content } })
      return {
        id, events, respond,
        async steer(text: string) {
          if (!turn.active) return "unavailable" as const
          const uuid = crypto.randomUUID()
          send({ ...user, uuid, priority: "next", message: { role: "user", content: [{ type: "text", text }] } })
          turn.steers.add(uuid)
          return "accepted" as const
        },
        async interrupt() {
          if (!turn.active) return
          turn.interrupt()
          await control({ subtype: "interrupt", cancel_queued: true })
        },
      }
    },
  }
}

function permissionArgs(options: OpenOptions) {
  const mode = options.runtimeMode === "full-access" ? "bypassPermissions"
    : options.runtimeMode === "auto-accept-edits" ? "acceptEdits"
      : options.approvalPolicy === "never" ? "dontAsk" : "default"
  return ["--permission-mode", mode, ...mode === "bypassPermissions" ? ["--allow-dangerously-skip-permissions"] : []]
}

function modelCatalog(value: unknown) {
  if (!Array.isArray(value) || !value.length) return
  const models = []
  for (const entry of value) {
    const model = object(entry)
    const alias = string(model.value)
    const slug = string(model.resolvedModel) ?? (alias?.startsWith("claude-") ? alias : undefined)
    if (!slug) return
    models.push({ slug, aliases: alias && alias !== slug ? [alias] : [] })
  }
  return models
}

export const nativeClaudeCode: Driver = {
  async inspect(options) {
    const cli = connect(options, ["--no-session-persistence"])
    try {
      const init = await cli.control({ subtype: "initialize" })
      const usage = await cli.control({ subtype: "get_usage", skip_behaviors: true }).catch(() => undefined)
      options.signal?.throwIfAborted()
      const checkedAt = new Date().toISOString()
      const windows = claudeWindows(usage)
      const credentials = options.environment.ANTHROPIC_API_KEY || options.environment.ANTHROPIC_AUTH_TOKEN || options.environment.CLAUDE_CODE_OAUTH_TOKEN
      const authenticated = credentials || usage?.subscription_type || Object.keys(object(init.account)).length
      return {
        enabled: true, installed: true, status: "ready", checkedAt,
        auth: { status: authenticated ? "authenticated" : "unknown" },
        usageLimits: { checkedAt, windows, unavailable: windows.length ? undefined : { reason: usage ? "unsupported" : "probeFailed" } },
        models: modelCatalog(init.models),
      }
    }
    catch (error) { return inspectError(error, options.signal) }
    finally { await cli.close() }
  },
  async open(options) {
    const { cwd, threadId, cursor } = options
    const model = options.model ?? "claude-sonnet-5-5"
    let sessionId = string(cursor) ?? crypto.randomUUID()
    const launch = () => connect(options, [
      ...permissionArgs(options), "--model", model, ...options.skillRoots?.flatMap(path => ["--add-dir", path]) ?? [],
      sessionId === cursor ? "--resume" : "--session-id", sessionId,
    ], cwd)
    let cli = launch()
    const files = attachments()
    const lifetime = startupLifetime(options, "Claude Code")
    const close = async () => {
      lifetime.close()
      await Promise.all([cli.close(), files.close()])
    }
    try {
      options.onConnect({ close })
      const mcp = await startupMcp(options, AbortSignal.any([lifetime.signal, cli.disconnected]))
      const server = mcp?.name ?? "tools"
      const mcpServers = mcp && { [server]: { type: "http", url: mcp.endpoint, headers: { Authorization: mcp.authorizationHeader } } }
      const initialize = () => cli.control({ subtype: "initialize", mcpServers })
      const init = await initialize().catch(async error => {
        if (!(error instanceof MissingConversation) || sessionId !== cursor) throw error
        await cli.close()
        lifetime.signal.throwIfAborted()
        sessionId = crypto.randomUUID()
        cli = launch()
        return initialize()
      })
      if (mcp && init.mcp_servers_applied !== true) {
        throw new Error("Claude Code did not apply the MCP servers, so its tools would be missing. Update Claude Code to 2.1.326 or newer (@anthropic-ai/claude-agent-sdk 0.3.326 or newer).")
      }
      const attachmentsDirectory = await files.path
      lifetime.signal.throwIfAborted()
      const actual = string(init.session_id) ?? sessionId
      return {
        id: threadId, cwd, cursor: actual, resumed: cursor === actual, model, close,
        capabilities: { steer: true }, attachmentsDirectory,
        async start({ text, attachments }) {
          const images = await files.images(attachments, "application/pdf")
          return cli.start(actual, [
            ...images.map(({ data, mimeType }) => ({ type: mimeType === "application/pdf" ? "document" : "image", source: { type: "base64", media_type: mimeType, data } })),
            { type: "text", text },
          ], options.approvalPolicy === "never", mcp)
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
}

export const claudeCode = configure(nativeClaudeCode)
