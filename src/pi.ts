/**
 * One Pi RPC process per session. The cursor is Pi's persisted sessionFile.
 * Pi loads the tool policy and the optional HTTP server from a short-lived
 * extension. The authorization header stays out of argv and the extension.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { piTurn } from "./pi-turn.js"
import { attachments, configure, startupLifetime, startupMcp, inspectError, object, string, type Driver } from "./shared.js"
import { stdioRpc, type StdioRpc } from "./stdio-rpc.js"

const extension = `
export default function harness(pi) {
  const mode = process.env.AI_HARNESSES_PI_MODE
  pi.on("tool_call", async ({ toolName, input }, ctx) => {
    if (mode === "full-access" || ["read", "grep", "find", "ls"].includes(toolName)) return
    if (mode === "auto-accept-edits" && ["write", "edit"].includes(toolName)) return
    const approved = await ctx.ui.confirm("Allow " + toolName + "?", JSON.stringify(input), { signal: ctx.signal })
    if (!approved) return { block: true, reason: toolName + " was declined." }
  })
  if (process.env.AI_HARNESSES_PI_MCP) {
    const { name, endpoint, authorizationHeader } = JSON.parse(process.env.AI_HARNESSES_PI_MCP)
    pi.registerMcpServer(name ?? "tools", { url: endpoint, headers: { Authorization: authorizationHeader }, exposure: "direct" })
  }
}
`

function slug(model: unknown) {
  const { provider, id } = object(model)
  if (string(provider) && string(id)) return `${provider}/${id}`
}

export const nativePi: Driver = {
  async inspect(options) {
    const rpc = stdioRpc(options, "pi", ["--mode", "rpc", "--no-session", "--offline"])
    try {
      await rpc.request("get_state")
      const inventory = await rpc.request("get_available_models")
      if (!Array.isArray(inventory.models)) throw new Error("Missing Pi model inventory")
      const models = inventory.models.map(slug).filter(Boolean).map(slug => ({ slug }))
      return {
        enabled: true, installed: true, checkedAt: new Date().toISOString(), models,
        status: models.length ? "ready" : "warning", auth: { status: models.length ? "authenticated" : "unauthenticated" },
      }
    }
    catch (error) { return inspectError(error, options.signal) }
    finally { await rpc.close() }
  },
  async open(options) {
    const { cwd, threadId, model } = options
    const resume = string(options.cursor)
    const files = attachments()
    let connection: StdioRpc | undefined
    const lifetime = startupLifetime(options, "Pi")
    async function close() {
      lifetime.close()
      await Promise.all([connection?.close(), files.close()])
    }
    options.onConnect({ close })
    try {
      const attachmentsDirectory = await files.path
      const extensionDirectory = join(attachmentsDirectory, "extension")
      await mkdir(extensionDirectory)
      const path = join(extensionDirectory, "harness.mjs")
      await writeFile(path, extension)
      const mcp = await startupMcp(options, lifetime.signal)
      lifetime.signal.throwIfAborted()
      const environment = {
        ...options.environment, AI_HARNESSES_PI_MODE: options.runtimeMode,
        AI_HARNESSES_PI_MCP: mcp && JSON.stringify(mcp),
      }
      const rpc = connection = stdioRpc({ ...options, environment }, "pi", [
        "--mode", "rpc", ...resume ? ["--session", resume] : [],
        ...options.skillRoots?.flatMap(path => ["--skill", path]) ?? [], "--extension", path,
      ], cwd)
      const state = await rpc.request("get_state")
      const cursor = string(state.sessionFile)
      if (!cursor) throw new Error("Pi returned no sessionFile")
      const selected = model && model !== "default" ? model : slug(state.model)
      if (selected && selected !== slug(state.model)) {
        const separator = selected.indexOf("/")
        if (separator <= 0 || separator === selected.length - 1) throw new Error("Pi needs a provider/model identifier")
        await rpc.request("set_model", { provider: selected.slice(0, separator), modelId: selected.slice(separator + 1) })
      }
      return {
        id: threadId, cwd, attachmentsDirectory, cursor, resumed: resume === cursor,
        model: selected, close, capabilities: { steer: true },
        async start({ text, attachments }) {
          const images = (await files.images(attachments)).map(image => ({ type: "image", ...image }))
          return piTurn(rpc, text, images, options.approvalPolicy === "never")
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
}

export const pi = configure(nativePi)
