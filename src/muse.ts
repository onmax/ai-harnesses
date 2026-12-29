/**
 * Start a Muse MSP host for inspection or one native session. All commands
 * share a UUIDv7 generator. The turn/start command ID owns notifications
 * from the first byte written, even before the acknowledgement arrives.
 */
import { realpath } from "node:fs/promises"
import { toNamespacedPath } from "node:path"
import { museTurn } from "./muse-turn.js"
import { attachments, configure, startupLifetime, startupMcp, inspectError, object, string, type Driver, type InspectOptions } from "./shared.js"
import { stdioRpc, type StdioRpc } from "./stdio-rpc.js"

function connect(options: InspectOptions, cwd?: string, unrestricted = false) {
  const environment = { ...options.environment, MUSE_NO_AUTO_UPDATE: "1" }
  const args = cwd ? ["--trust-workspace", ...unrestricted ? ["--disable-sandbox"] : []]
    : ["--disable-shell", "--disable-write", "--no-session-log"]
  return stdioRpc({ ...options, environment }, "muse", ["serve", ...args], cwd)
}

async function initialize(rpc: StdioRpc, inspect = false) {
  const result = await rpc.request("initialize", {
    clientInfo: { name: "ai_harnesses", title: "AI Harnesses", version: "1" },
    capabilities: { requestedCapabilities: inspect ? [] : ["sessionMcp"] },
  })
  const schema = object(result.schema)
  if (schema.version !== 1 || !string(schema.fingerprint)) throw new Error("Unsupported Muse MSP schema. Update Muse to a version that supports MSP v1.")
  rpc.send({ jsonrpc: "2.0", method: "initialized" })
  return result.grantedCapabilities
}

function commandIds() {
  let last = 0n
  return () => {
    const timestamp = BigInt(Date.now()) << 12n
    last = timestamp > last ? timestamp : last + 1n
    const hex = last.toString(16).padStart(15, "0")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(12)}${crypto.randomUUID().slice(18)}`
  }
}

export const nativeMuse: Driver = {
  async inspect(options) {
    const rpc = connect(options)
    try {
      await initialize(rpc, true)
      const catalog = await rpc.request("model/list")
      if (catalog.providerId !== "meta" || !Array.isArray(catalog.models)) throw new Error("Invalid Muse model catalog")
      const models = catalog.models.map(object).filter(model => model.providerId === "meta").map(model => ({
        slug: model.modelId, name: model.displayLabel, isDefault: model.isDefault,
      }))
      return {
        enabled: true, installed: true, checkedAt: new Date().toISOString(), models,
        status: models.length ? "ready" : "warning", auth: { status: "unknown" },
      }
    }
    catch (error) { return inspectError(error, options.signal) }
    finally { await rpc.close() }
  },
  async open(options) {
    const { cwd, threadId } = options
    const modelId = options.model === "default" ? undefined : options.model
    const unrestricted = options.runtimeMode === "full-access"
    const permissionProfile = unrestricted ? ":unrestricted" : ":ask-me"
    const approvalMode = unrestricted ? "allowAll" : options.approvalPolicy === "never" ? "denyUnmatched" : "promptUnmatched"
    const rpc = connect(options, cwd, unrestricted)
    const files = attachments()
    const lifetime = startupLifetime(options, "Muse")
    const close = async () => {
      lifetime.close()
      await Promise.all([rpc.close(), files.close()])
    }
    options.onConnect({ close })
    try {
      const capabilities = await initialize(rpc)
      const mcp = await startupMcp(options, lifetime.signal)
      if (mcp && !(Array.isArray(capabilities) && capabilities.includes("sessionMcp"))) throw new Error("Muse did not grant sessionMcp")
      const config = mcp && { mcpServers: { [mcp.name ?? "tools"]: {
        transport: "streamableHttp", mode: "optional", url: mcp.endpoint, headers: { Authorization: mcp.authorizationHeader },
      } } }
      const workspaceRoot = await realpath(cwd)
      const mint = commandIds()
      const resume = string(options.cursor)
      let sessionId = resume ?? mint()
      async function command(method: string, params: object, commandId = mint()) {
        const ack = await rpc.request(method, { sessionId, commandId, ...params })
        if (ack.commandId !== undefined && ack.commandId !== commandId) throw new Error(`Muse ${method} acknowledged a different command`)
        return ack
      }
      let result
      if (resume) {
        try {
          result = await command("session/resume", { excludeItems: true, permissionProfile, config })
        }
        catch (error) {
          const kind = error instanceof Error && object(error.cause).kind
          if (kind !== "sessionNotFound" && kind !== "notFound") throw error
          sessionId = mint()
        }
      }
      result ??= await command("session/start", { workspaceRoot, providerId: "meta", modelId, approvalMode, permissionProfile, config })
      const session = object(result.session)
      if (session.sessionId !== sessionId) throw new Error("Muse returned a different session")
      if (object(result.history).noneReason === "projectionUnavailable") throw new Error("Muse cannot stream this session")
      const resumed = resume === sessionId
      if (resumed) await command("session/setApprovalMode", { mode: approvalMode })
      if (modelId && session.modelId !== modelId) await command("session/setModel", { model: { modelId, providerId: "meta" } })
      return {
        id: threadId, cursor: sessionId, resumed, cwd, model: modelId ?? string(session.modelId),
        capabilities: { steer: true }, attachmentsDirectory: await files.path, close,
        async start({ text, attachments }) {
          const images = await files.images(attachments)
          const input = [
            ...text ? [{ type: "text", text }] : [],
            ...images.map(({ data, mimeType }) => ({ type: "image", base64Data: data, mediaType: mimeType })),
          ]
          if (!input.length) throw new Error("Muse needs text or an image")
          const id = mint()
          const turn = museTurn(sessionId, id, command, options)
          rpc.begin(turn)
          try {
            const ack = await command("turn/start", {
              input, displayText: text || "Image attachment", workspaceRoots: [toNamespacedPath(workspaceRoot)], ifBusy: "queue",
            }, id)
            if (ack.turnId !== id) throw new Error("Muse admitted a different turn")
            return turn.handle
          }
          catch (error) {
            await close()
            throw error
          }
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
}

export const muse = configure(nativeMuse)
