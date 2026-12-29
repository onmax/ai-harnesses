/**
 * Cursor is an optional in-process SDK. Keep its entry points out of the
 * static module graph and share one SQLite store per active workspace.
 */
import { createRequire } from "node:module"
import { cursorTurn, type CursorRun, type SendOptions } from "./cursor-turn.js"
import { attachments, configure, startupLifetime, startupMcp, inspectError, missingDirectory, object, string, type Driver, type OpenOptions } from "./shared.js"

interface Store { dispose(): Promise<void> }
interface Agent {
  agentId: string
  close(): void
  send(message: { text: string, images: { data: string, mimeType: string }[] }, options: SendOptions & Pick<ReturnType<typeof agentOptions>, "model" | "mode" | "mcpServers">): Promise<CursorRun>
}
interface Sdk {
  Agent: {
    create(options: ReturnType<typeof agentOptions>): Promise<Agent>
    resume(id: string, options: ReturnType<typeof agentOptions>): Promise<Agent>
  }
  Cursor: {
    me(options: { apiKey: string }): Promise<unknown>
    models: { list(options: { apiKey: string }): Promise<{ id: string, aliases?: string[] }[]> }
  }
}

function sdk() {
  const load = createRequire(import.meta.url)
  try {
    const { Agent, Cursor }: Sdk = load("@cursor/sdk")
    const { SqliteLocalAgentStore }: { SqliteLocalAgentStore: { open(options: { workspaceRef: string }): Promise<Store> } } = load("@cursor/sdk/sqlite")
    return { Agent, Cursor, SqliteLocalAgentStore }
  }
  catch (error) {
    if (error instanceof Error) {
      if (object(error).code === "MODULE_NOT_FOUND") error.message = "Install @cursor/sdk"
      if (object(error).code === "ERR_PACKAGE_PATH_NOT_EXPORTED") error.message = "The Cursor SDK lacks SQLite support. Update @cursor/sdk to a version with the sqlite export."
    }
    throw error
  }
}

const stores = new Map<string, { store: Promise<Store>, users: number }>()
const disposing = new Map<string, Promise<void>>()
async function acquire(workspaceRef: string, sqlite: ReturnType<typeof sdk>["SqliteLocalAgentStore"]) {
  let entry = stores.get(workspaceRef)
  if (!entry) {
    const prior = disposing.get(workspaceRef)
    const store = prior
      ? prior.catch(() => {}).then(() => sqlite.open({ workspaceRef }))
      : sqlite.open({ workspaceRef })
    entry = { store, users: 0 }
    stores.set(workspaceRef, entry)
  }
  entry.users++
  let released = false
  try {
    const store = await entry.store
    return {
      store,
      async release() {
        if (released) return
        released = true
        if (--entry.users > 0) return
        if (stores.get(workspaceRef) === entry) stores.delete(workspaceRef)
        const done = store.dispose()
        disposing.set(workspaceRef, done)
        try { await done }
        finally { if (disposing.get(workspaceRef) === done) disposing.delete(workspaceRef) }
      },
    }
  }
  catch (error) {
    entry.users--
    if (entry.users <= 0 && stores.get(workspaceRef) === entry) stores.delete(workspaceRef)
    throw error
  }
}

function agentOptions(options: OpenOptions, store: Store, apiKey: string, mcp: Awaited<ReturnType<NonNullable<OpenOptions["mcp"]>>>) {
  const { cwd, runtimeMode, sandboxPolicy } = options
  const model = options.model ?? string(options.settings.model) ?? "auto"
  const autoReview = runtimeMode === "approval-required" && options.approvalPolicy !== "never"
  const enabled = sandboxPolicy ? object(sandboxPolicy).type !== "dangerFullAccess" : runtimeMode !== "full-access" && !(process.platform === "win32" && autoReview)
  const project = runtimeMode === "full-access" && !enabled
  return {
    apiKey, mode: "agent" as const, model: { id: model === "auto" ? "default" : model },
    local: {
      cwd, store, autoReview, sandboxOptions: { enabled }, enableAgentRetries: true,
      settingSources: (["project", "user", "team", "mdm", "plugins"] as const).filter(source => project || source !== "project"),
    },
    mcpServers: mcp && { [mcp.name ?? "tools"]: { type: "http" as const, url: mcp.endpoint, headers: { Authorization: mcp.authorizationHeader } } },
  }
}

export const nativeCursor: Driver = {
  async inspect(options) {
    const apiKey = options.environment.CURSOR_API_KEY
    const snapshot = { enabled: true, installed: true, checkedAt: new Date().toISOString() }
    try {
      options.signal?.throwIfAborted()
      const { Cursor } = sdk()
      if (!apiKey) return { ...snapshot, status: "error", auth: { status: "unauthenticated" }, message: "Set CURSOR_API_KEY" }
      await Cursor.me({ apiKey })
      const models = await Cursor.models.list({ apiKey })
      options.signal?.throwIfAborted()
      return { ...snapshot, status: "ready", auth: { status: "authenticated" }, models: models.map(({ id, aliases }) => ({ slug: id, aliases })) }
    }
    catch (error) {
      const result = inspectError(error, options.signal)
      if (object(error).code === "MODULE_NOT_FOUND") return { ...result, installed: false }
      if (error instanceof Error && error.name === "AuthenticationError") return { ...result, auth: { status: "unauthenticated" } }
      return result
    }
  },
  async open(options) {
    const { cwd, cursor, threadId, signal } = options
    signal?.throwIfAborted()
    const apiKey = options.environment.CURSOR_API_KEY
    if (!apiKey) throw new Error("Set CURSOR_API_KEY")
    const { Agent, SqliteLocalAgentStore } = sdk()
    const pending = acquire(cwd, SqliteLocalAgentStore)
    let lease: Awaited<typeof pending> | undefined
    const files = attachments()
    let agent: Agent | undefined
    let active: ReturnType<typeof cursorTurn> | undefined
    let closing: Promise<void> | undefined
    function onAbort() {
      void close().catch(() => {
        // The caller awaits the same cleanup through close().
      })
    }
    const lifetime = startupLifetime(options, "Cursor")
    const stopped = Promise.withResolvers<never>()
    let starting = false
    async function release() {
      try { if (typeof agent?.close === "function") agent.close() }
      finally {
        if (lease) await lease.release()
        else void pending.then(late => late.release()).catch(() => {})
      }
    }
    function close() {
      signal?.removeEventListener("abort", onAbort)
      lifetime.close()
      return closing ??= (async () => {
        if (starting) return files.close()
        try { await active?.interrupt() }
        finally { await Promise.all([files.close(), release()]) }
      })()
    }
    async function connect(config: ReturnType<typeof agentOptions>) {
      starting = true
      try {
        if (typeof cursor === "string" && cursor) {
          try { agent = await Agent.resume(cursor, config) }
          catch (error) {
            if (closing || !(error instanceof Error && error.name === "AgentNotFoundError")) throw error
          }
        }
        agent ??= await Agent.create(config)
        if (!agent?.agentId || typeof agent.send !== "function" || typeof agent.close !== "function") {
          throw new TypeError("Cursor returned an invalid agent. Update @cursor/sdk and retry.")
        }
        return agent
      }
      finally {
        starting = false
        // The SDK cannot cancel create or resume. Keep its store alive until it settles.
        if (closing) await release()
      }
    }
    const timer = setTimeout(() => stopped.reject(new Error("Cursor timed out during startup. Check your connection and CURSOR_API_KEY, then retry.")), 30_000)
    try {
      signal?.addEventListener("abort", onAbort, { once: true })
      options.onConnect({ close })
      lifetime.signal.throwIfAborted()
      lifetime.signal.addEventListener("abort", () => stopped.reject(lifetime.signal.reason), { once: true })
      void files.path.catch(stopped.reject)
      lease = await Promise.race([pending, stopped.promise])
      const mcp = await Promise.race([startupMcp(options, lifetime.signal), stopped.promise])
      signal?.throwIfAborted()
      if (closing) throw new Error("Cursor closed during startup")
      const config = agentOptions(options, lease.store, apiKey, mcp)
      const current = await Promise.race([connect(config), stopped.promise])
      clearTimeout(timer)
      const attachmentsDirectory = await files.path
      signal?.throwIfAborted()
      if (closing) throw new Error("Cursor closed during startup")
      return {
        id: threadId, cwd, cursor: current.agentId, resumed: current.agentId === cursor,
        model: options.model ?? string(options.settings.model), close, capabilities: { steer: true }, attachmentsDirectory,
        async start({ text, attachments }) {
          const images = await files.images(attachments)
          signal?.throwIfAborted()
          if (closing || active && !active.done) throw new Error("Cursor session is closed or busy")
          active = cursorTurn(callbacks => current.send({ text, images }, {
            ...callbacks, model: config.model, mode: config.mode, mcpServers: config.mcpServers,
          }), options.approvalPolicy === "never", mcp && (mcp.name ?? "tools"))
          return active
        },
      }
    }
    catch (error) {
      clearTimeout(timer)
      await close()
      if (error instanceof Error && object(error).code === "ENOENT" && object(error).path === cwd) error.message = missingDirectory(cwd)
      throw error
    }
  },
}

export const cursor = configure(nativeCursor)
