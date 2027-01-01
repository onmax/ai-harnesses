/**
 * One ACP connection per session. Let the official SDK own framing, validation
 * and request correlation. Configure and authenticate before sending a prompt.
 */
import { Readable, Writable } from "node:stream"
import type { ClientContext, InitializeResponse, NewSessionResponse, PromptRequest, PromptResponse } from "@agentclientprotocol/sdk/unstable"
import { acpEvents, preserveDiffChanges } from "./acp-events.js"
import { acpLaunch, unrestricted, type AcpProfile } from "./acp-launch.js"
import { mcpServers } from "./acp-mcp.js"
import { steerAcp } from "./acp-steering.js"
import { attachments, configure, inspectError, launchProcess, object, string, type Driver, type InspectOptions, type OpenOptions } from "./shared.js"

let acpSdk: Promise<typeof import("@agentclientprotocol/sdk/unstable")> | undefined
const loadAcpSdk = () => (acpSdk ??= import("@agentclientprotocol/sdk/unstable"))

function timeout() {
  return { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true }
}

async function connect(profile: AcpProfile, options: InspectOptions, open?: OpenOptions) {
  const [{ client, ndJsonStream, RequestError }, launch] = await Promise.all([
    loadAcpSdk(),
    acpLaunch(profile, options, open && unrestricted(open)),
  ])
  const process = launchProcess({ ...options, environment: launch.environment }, launch.command, launch.args, open?.cwd)
  let current: ReturnType<typeof acpEvents> | undefined
  let sessionId: string | undefined
  const app = client({ name: "ai-harnesses" })
    .onNotification("session/update", ({ params }) => {
      if (params.sessionId === sessionId) current?.update(params.update)
    })
    .onRequest("session/request_permission", ({ params }) => {
      if (params.sessionId !== sessionId || !current) return { outcome: { outcome: "cancelled" } }
      return current.permission(params)
    })
    .onRequest("elicitation/create", ({ params }) => {
      if (!current || ("sessionId" in params && params.sessionId !== sessionId)) return { action: "cancel" }
      return current.elicitation(params)
    })
  const stream = ndJsonStream(Writable.toWeb(process.child.stdin), Readable.toWeb(process.child.stdout) as ReadableStream<Uint8Array>)
  const connection = app.connect({ writable: stream.writable, readable: preserveDiffChanges(stream.readable) })
  const { agent } = connection
  let closed = false
  function startupError(error: unknown, init?: InitializeResponse) {
    const name = init?.agentInfo?.title ?? init?.agentInfo?.name ?? launch.name
    if (error instanceof RequestError) {
      if (error.code === -32000) {
        const method = init?.authMethods?.find(item => launch.auth ? item.id === launch.auth : !("type" in item))
        const advice = method
          ? `Sign in to ${name} with ${method.name}${method.description ? " — " + method.description : "."}`
          : `Check the sign-in instructions for ${name} in this workspace.`
        error.message += error.message.endsWith(".") ? " " + advice : ". " + advice
      }
      if (error.code === -32800 && error.data instanceof DOMException && error.data.name === "TimeoutError") {
        error.message = `${name} timed out during startup. Check that the configured command and arguments start an ACP v1 protocol server.`
      }
    }
    else if (error instanceof Error && error === connection.signal.reason && !closed && !options.signal?.aborted) {
      error.message = `${name} disconnected during ACP startup. Check the configured command and arguments.`
    }
  }
  function close() {
    closed = true
    connection.close()
    return process.close()
  }
  open?.onConnect({ close })
  try {
    await process.spawned
    const init = await agent.request("initialize", {
      protocolVersion: 1, clientInfo: { name: "ai-harnesses", version: "1" },
      clientCapabilities: { elicitation: { form: {} }, session: { notices: {} } },
      _meta: profile === "grok" ? { clientType: "extension" } : undefined,
    }, timeout())
    if (init.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version. Update ${launch.name} to a version that supports ACP v1.`)
    return {
      agent, init, close, startupError, signal: options.signal ? AbortSignal.any([options.signal, connection.signal]) : connection.signal, auth: launch.auth, RequestError,
      begin(options: OpenOptions, id: string) {
        if (connection.signal.aborted) throw new Error("ACP agent disconnected")
        if (current && !current.queue.done) throw new Error("An ACP turn is already running")
        sessionId = id
        current = acpEvents(options)
        return current
      },
    }
  }
  catch (error) {
    startupError(error)
    await close()
    throw error
  }
}

async function setup(profile: AcpProfile, options: OpenOptions, connection: Awaited<ReturnType<typeof connect>>) {
  const { agent, init, auth, RequestError } = connection
  const caps = init.agentCapabilities
  const params = {
    cwd: options.cwd, mcpServers: await mcpServers(options, connection.signal, caps?.mcpCapabilities?.http === true),
    additionalDirectories: options.skillRoots ? [...options.skillRoots] : undefined,
    _meta: profile === "fx" ? { fx: { profileMcpServers: true } } : undefined,
  }
  const sessionId = string(options.cursor)
  async function create(): Promise<NewSessionResponse> {
    if (sessionId) {
      try {
        if (caps?.sessionCapabilities?.resume) return { sessionId, ...await agent.request("session/resume", { ...params, sessionId }, timeout()) }
        if (caps?.loadSession) return { sessionId, ...await agent.request("session/load", { ...params, sessionId }, timeout()) }
      }
      catch (error) {
        if (!(error instanceof RequestError)) throw error
        const missingProjectSession = profile === "gemini" && error.code === -32603
          && string(object(error.data).details)?.startsWith('Invalid session identifier "' + sessionId + '".\n  Searched for sessions ')
        if (!missingProjectSession && !/session (?:not found|does not exist)|unknown session|no such session/i.test(error.message)) throw error
      }
    }
    return agent.request("session/new", params, timeout())
  }
  const authenticate = (methodId: string) => agent.request("authenticate", { methodId }, timeout())
  if (profile === "antigravity" && auth) await authenticate(auth)
  try { return await create() }
  catch (error) {
    if (!(error instanceof RequestError) || error.code !== -32000 || profile === "antigravity") throw error
    const method = auth ?? init.authMethods?.find(item => !("type" in item))?.id
    if (!method) throw error
    await authenticate(method)
    return create()
  }
}

async function select(agent: ClientContext, setup: NewSessionResponse, profile: AcpProfile, options: OpenOptions) {
  const { sessionId, configOptions, modes } = setup
  const set = (configId: string, value: string) => agent.request("session/set_config_option", { sessionId, configId, value }, timeout())
  const full = unrestricted(options)
  if (profile === "kiro") await set("autopilot", full ? "on" : "off")
  if (profile === "fx" || profile === "antigravity") {
    const modeId = profile === "fx" ? full ? "full-access" : "ask" : "default"
    const option = configOptions?.find(item => item.category === "mode" || item.id === "mode")
    if (option && option.currentValue !== modeId) await set(option.id, modeId)
    else if (!option && modes && modes.currentModeId !== modeId) await agent.request("session/set_mode", { sessionId, modeId }, timeout())
  }
  const model = options.model ?? string(options.settings.model)
  const option = configOptions?.find(item => item.category === "model" || item.id === "model")
  if (model && model !== "default") {
    if (option || ["kiro", "antigravity", "grok"].includes(profile)) {
      if (model !== option?.currentValue) await set(option?.id ?? "model", model)
    }
    else await agent.request("session/set_model", { sessionId, modelId: model }, timeout())
    return model
  }
  return string(option?.currentValue)
}

async function inspect(agent: ClientContext, init: InitializeResponse) {
  const caps = init.agentCapabilities
  const checkedAt = new Date().toISOString()
  const [auth, quota] = await Promise.all([
    caps?.auth?.status ? agent.request("auth/status", {}, timeout()) : undefined,
    caps?.quota ? agent.request("quota/status", {}, timeout()).catch(() => undefined) : undefined,
  ])
  const windows = quota?.pools.flatMap(pool => pool.meters.flatMap(meter => {
    if (meter.usedPercent == null) return []
    const kind = meter.window === "PT5H" ? "session" as const : meter.window === "P7D" ? "weekly" as const : "other" as const
    return [{ id: pool.poolId + "/" + meter.meterId, kind, label: meter.label ?? pool.label ?? meter.meterId,
      usedPercent: meter.usedPercent, resetsAt: meter.resetsAt ?? undefined }]
  })) ?? []
  return {
    enabled: true, installed: true, checkedAt, status: "ready",
    auth: { status: auth?.state === "not_required" ? "authenticated" : auth?.state ?? "unknown" },
    usageLimits: { checkedAt, windows, unavailable: windows.length ? undefined : { reason: caps?.quota ? "probeFailed" as const : "unsupported" as const } },
  }
}

function driver(profile: AcpProfile): Driver {
  return {
    async inspect(options) {
      try {
        const connection = await connect(profile, options)
        try { return await inspect(connection.agent, connection.init) }
        finally { await connection.close() }
      }
      catch (error) { return inspectError(error, options.signal) }
    },
    async open(options) {
      const connection = await connect(profile, options, options)
      const { agent, init } = connection
      const files = attachments()
      const close = async () => { await Promise.all([connection.close(), files.close()]) }
      options.onConnect({ close })
      try {
        const created = await setup(profile, options, connection)
        const { sessionId } = created
        const model = await select(agent, created, profile, options)
        const steer = object(init._meta?.steering).supported === true
        return {
          id: options.threadId, cwd: options.cwd, cursor: sessionId, resumed: sessionId === options.cursor,
          capabilities: { steer }, attachmentsDirectory: await files.path, model, close,
          async start({ text, attachments }) {
            if (attachments?.length && !init.agentCapabilities?.promptCapabilities?.image) throw new Error("ACP agent does not accept images")
            const images = await files.images(attachments)
            const turn = connection.begin(options, sessionId)
            const { id, events, respond } = turn.queue
            const prompt = [...images.map(image => ({ type: "image" as const, ...image })), { type: "text" as const, text }]
            void agent.request<PromptResponse, PromptRequest>("session/prompt", { sessionId, prompt }).then(turn.finish, turn.fail)
            return {
              id, events, respond,
              async steer(text) {
                if (!steer) return "unsupported"
                if (!turn.active) return "unavailable"
                return steerAcp((method, params) => agent.request(method, params, timeout()), sessionId, text)
              },
              async interrupt() {
                if (!turn.active) return
                turn.cancel()
                await agent.notify("session/cancel", { sessionId, _meta: profile === "grok" ? { cancelTrigger: "ctrl_c" } : undefined })
              },
            }
          },
        }
      }
      catch (error) {
        connection.startupError(error, init)
        await close()
        throw error
      }
    },
  }
}

export const nativeAcp = driver("acp")
export const nativeGemini = driver("gemini")
export const nativeKimi = driver("kimi")
export const nativeAntigravity = driver("antigravity")
export const nativeGrok = driver("grok")
export const nativeKiro = driver("kiro")
export const nativeFx = driver("fx")
export const acp = configure(nativeAcp)
export const gemini = configure(nativeGemini)
export const kimi = configure(nativeKimi)
export const antigravity = configure(nativeAntigravity)
export const grok = configure(nativeGrok)
export const kiro = configure(nativeKiro)
export const fx = configure(nativeFx)
