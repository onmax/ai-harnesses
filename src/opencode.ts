/**
 * OpenCode stores sessions under their native IDs. Only a missing session
 * permits creation on resume. MCP registrations belong to private servers.
 */
import { attachments, startupMcp, configure, inspectError, object, string, type Driver, type OpenOptions } from "./shared.js"
import { NotFound, server, type Server } from "./opencode-server.js"
import { openCodeTurn } from "./opencode-turn.js"

function permissions(options: OpenOptions, v2: boolean, mcp?: string) {
  const sandbox = object(options.sandboxPolicy)
  const full = options.runtimeMode === "full-access" && (!sandbox.type || sandbox.type === "dangerFullAccess" || sandbox.type === "externalSandbox")
  const restricted = options.approvalPolicy === "never" ? "deny" : "ask"
  const rule = (action: string, effect: string, resource = "*") => v2
    ? { action, effect, resource }
    : { permission: action, action: effect, pattern: resource }
  const rules = [rule("*", full ? "allow" : restricted)]
  if (!full) {
    for (const name of ["question", "read", "glob", "grep", "lsp", "todowrite", "task", "skill"]) rules.push(rule(name, "allow"))
    rules.push(rule("read", restricted, "*.env"), rule("read", restricted, "*.env.*"), rule("read", "allow", "*.env.example"))
    if (options.runtimeMode === "auto-accept-edits" || sandbox.type === "workspaceWrite") rules.push(rule("edit", "allow"))
    if (sandbox.networkAccess === true) for (const name of ["webfetch", "websearch", "codesearch"]) rules.push(rule(name, "allow"))
    if (mcp) rules.push(rule(mcp + "_*", "allow"))
  }
  return v2 ? { permissions: rules } : { permission: rules }
}

async function setup(api: Server, options: OpenOptions) {
  const { cwd, cursor } = options
  const mcp = api.external ? undefined : await startupMcp(options, api.signal)
  const name = mcp && (mcp.name ?? "tools")
  if (mcp && name) {
    const config = { type: "remote", url: mcp.endpoint, headers: { Authorization: mcp.authorizationHeader }, oauth: false }
    if (api.v2) await api.json("/api/experimental/mcp/" + encodeURIComponent(name), { config }, "PUT")
    else await api.json("/mcp", { name, config })
  }
  const slug = options.model ?? string(options.settings.model)
  const separator = slug?.indexOf("/") ?? -1
  if (slug && (separator < 1 || separator === slug.length - 1)) throw new Error("OpenCode expects provider/model")
  const model = slug && { providerID: slug.slice(0, separator), [api.v2 ? "id" : "modelID"]: slug.slice(separator + 1) }
  const rules = permissions(options, api.v2, name)
  const sessions = api.prefix + "/session"
  if (typeof cursor === "string" && cursor) {
    const path = sessions + "/" + encodeURIComponent(cursor)
    const result = await api.json(path).catch(error => {
      if (!(error instanceof NotFound)) throw error
    })
    if (result) {
      const session = api.v2 ? object(result.data) : result
      if (session.id !== cursor) throw new Error("OpenCode returned a different session")
      await api.json(path, rules, "PATCH")
      if (api.v2) {
        if (object(session.location).directory !== cwd) await api.json(path + "/move", { directory: cwd })
        if (model) await api.json(path + "/model", { model })
      }
      return { id: cursor, resumed: true, model, slug }
    }
  }
  const result = await api.json(sessions, api.v2 ? { location: { directory: cwd }, model, ...rules } : rules)
  const id = string(api.v2 ? object(result.data).id : result.id)
  if (!id) throw new Error("Missing OpenCode session ID")
  return { id, resumed: false, model, slug }
}

export const nativeOpencode: Driver = {
  async inspect(options) {
    let api
    try {
      api = await server(options)
      const catalog = await api.json(api.v2 ? "/api/model" : "/provider")
      const connected = Array.isArray(catalog.connected) ? catalog.connected : []
      const models = api.v2
        ? (Array.isArray(catalog.data) ? catalog.data.map(object).map(model => ({ slug: model.providerID + "/" + model.id })) : [])
        : (Array.isArray(catalog.all) ? catalog.all.map(object).filter(provider => connected.includes(provider.id))
          .flatMap(provider => Object.keys(object(provider.models)).map(id => ({ slug: provider.id + "/" + id }))) : [])
      return {
        enabled: true, installed: true, status: models.length ? "ready" : "warning", checkedAt: new Date().toISOString(), models,
        auth: { status: models.length ? "authenticated" : "unknown" },
      }
    }
    catch (error) { return inspectError(error, options.signal) }
    finally { await api?.close() }
  },
  async open(options) {
    const { cwd, threadId, signal } = options
    let stop: () => Promise<void>
    const api = await server(options, cwd, connection => {
      stop = connection.close
      options.onConnect({ close: () => stop() })
    })
    const files = attachments()
    let active: ReturnType<typeof openCodeTurn> | undefined
    let closing: Promise<void> | undefined
    function onAbort() {
      void close().catch(() => {
        // The caller awaits the same cleanup through close().
      })
    }
    function close() {
      signal?.removeEventListener("abort", onAbort)
      return closing ??= (async () => {
        try { await active?.interrupt() }
        finally { await Promise.all([files.close(), api.close()]) }
      })()
    }
    stop = close
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const session = await setup(api, options)
      const attachmentsDirectory = await files.path
      api.signal.throwIfAborted()
      return {
        id: threadId, cwd, cursor: session.id, resumed: session.resumed, model: session.slug, close,
        capabilities: { steer: api.v2 }, attachmentsDirectory,
        async start({ text, attachments }) {
          const images = (await files.images(attachments)).map(({ data, mimeType }, i) => ({
            name: attachments?.[i].name, mimeType, uri: "data:" + mimeType + ";base64," + data,
          }))
          if (closing || active && !active.done) throw new Error("OpenCode session is closed or busy")
          const turn = active = openCodeTurn(api, session.id, session.model, text, images, options.approvalPolicy === "never")
          await turn.ready
          return turn
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
}

export const opencode = configure(nativeOpencode)
