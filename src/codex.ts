/**
 * Start a Codex app-server for one inspection or session. The cursor is
 * Codex's native thread ID. Only a missing rollout permits a fresh thread.
 * Images travel over stdin so the same input works through a remote launcher.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connectCodex, identifier, record, type CodexConnection, type CodexLaunch } from "./codex-rpc.js"
import { codexTurn, textInput } from "./codex-turn.js"
import type { Harness, Session } from "./index.js"
import { codexLaunch } from "./codex-home.js"
import { codexWindows } from "./usage-limits.js"
import { shareInspection, startupLifetime, startupMcp, inspectError, string, type Driver } from "./shared.js"

async function catalog(rpc: CodexConnection) {
  const models = []
  let cursor
  do {
    const page = await rpc.request("model/list", { cursor, includeHidden: true })
    if (!Array.isArray(page.data)) return
    for (const entry of page.data) {
      const model = record(entry)
      const slug = model.model ?? model.id
      if (typeof slug === "string") models.push({ slug, aliases: typeof model.id === "string" ? [model.id] : [] })
    }
    cursor = page.nextCursor
  } while (cursor)
  return models
}

async function inspect(options: CodexLaunch) {
  const rpc = connectCodex(options)
  try {
    await rpc.initialize()
    const [{ account, requiresOpenaiAuth }, limits, models] = await Promise.all([
      rpc.request("account/read", { refreshToken: false }),
      rpc.request("account/rateLimits/read", {}).catch(() => undefined),
      catalog(rpc).catch(() => undefined),
    ])
    const status = account || requiresOpenaiAuth === false ? "authenticated" : "unauthenticated"
    const windows = codexWindows(limits)
    const unavailable = windows.length ? undefined : { reason: limits ? "unsupported" as const : "probeFailed" as const }
    options.signal?.throwIfAborted()
    const checkedAt = new Date().toISOString()
    return {
      enabled: true, installed: true, status: "ready", auth: { status }, checkedAt,
      usageLimits: { checkedAt, windows, unavailable },
      models,
    }
  }
  finally {
    await rpc.close()
  }
}

const policies = {
  "approval-required": { approvalPolicy: "untrusted", sandbox: "read-only", sandboxPolicy: { type: "readOnly" } },
  "auto-accept-edits": { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite" } },
  "full-access": {
    approvalPolicy: { granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } },
    sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" },
  },
}

async function images(directory: string, attachments: Parameters<Session["start"]>[0]["attachments"]) {
  if (!attachments?.length) return []
  if (attachments.some(file => file.type === "file")) throw new Error("Codex accepts image attachments only")
  const files = await readdir(directory)
  return Promise.all(attachments.filter(file => /^image\/(gif|jpeg|png|webp)$/.test(file.mimeType)).map(async ({ id, mimeType }) => {
    const file = files.find(name => name.startsWith(id + "."))
    if (!file) throw new Error("Missing Codex image attachment")
    const data = await readFile(join(directory, file), "base64")
    return { type: "image", url: `data:${mimeType};base64,${data}` }
  }))
}

export const nativeCodex = {
  inspect,
  async open(options) {
    const { cwd, model, cursor, skillRoots } = options
    const rpc = connectCodex(options, cwd)
    const directory = mkdtemp(join(tmpdir(), "codex-attachments-"))
    let closing: Promise<void> | undefined
    const lifetime = startupLifetime(options, "Codex")
    function close() {
      lifetime.close()
      return closing ??= Promise.all([rpc.close(), directory.then(path => rm(path, { recursive: true, force: true }))]).then(() => undefined)
    }
    options.onConnect({ close })
    try {
      const attachmentsDirectory = await directory
      await rpc.initialize()
      const mcp = await startupMcp(options, lifetime.signal)
      const server = mcp?.name ?? "tools"
      if (skillRoots?.length) await rpc.request("skills/extraRoots/set", { extraRoots: skillRoots })
      const policy = policies[options.runtimeMode]
      const approvals = { approvalPolicy: options.approvalPolicy ?? policy.approvalPolicy, approvalsReviewer: "user" }
      const params = {
        cwd, model, ...approvals, sandbox: policy.sandbox,
        config: mcp && { mcp_servers: { [server]: { url: mcp.endpoint, http_headers: { Authorization: mcp.authorizationHeader } } } },
      }
      let result
      if (typeof cursor === "string" && cursor) {
        try {
          result = await rpc.request("thread/resume", { ...params, threadId: cursor, excludeTurns: true })
        }
        catch (error) {
          if (!(error instanceof Error && /no rollout found|thread (?:not found|does not exist)|unknown thread/i.test(error.message))) throw error
        }
      }
      result ??= await rpc.request("thread/start", params)
      const threadId = identifier(record(result.thread).id)
      return {
        id: options.threadId, cursor: threadId, resumed: cursor === threadId,
        capabilities: { steer: true }, attachmentsDirectory, cwd,
        model: typeof result.model === "string" ? result.model : model,
        close,
        async start({ text, attachments }) {
          const input = [textInput(text), ...await images(attachmentsDirectory, attachments)]
          const { turn } = await rpc.request("turn/start", {
            threadId, input, model, ...approvals, sandboxPolicy: options.sandboxPolicy ?? policy.sandboxPolicy,
          })
          const fullAccess = options.runtimeMode === "full-access" && options.approvalPolicy === undefined && options.sandboxPolicy === undefined
          return codexTurn(rpc, threadId, identifier(record(turn).id), mcp && server, fullAccess)
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
} satisfies Harness<CodexLaunch, Awaited<ReturnType<typeof inspect>>>

type OpenOptions = Parameters<typeof nativeCodex.open>[0]

export type CodexOptions = Partial<Omit<OpenOptions, "cursor">>

/** Configure Codex once, then inspect it or open one process per session. */
export function codex(options: CodexOptions = {}) {
  const { command = "codex", args = [], environment = process.env, signal } = options
  const launch = { command, args, environment, signal }
  return {
    inspect: shareInspection(() => nativeCodex.inspect(launch)),
    open: (cursor?: string) => nativeCodex.open({
      ...options, ...launch, cursor,
      cwd: options.cwd ?? process.cwd(), threadId: options.threadId ?? crypto.randomUUID(),
      runtimeMode: options.runtimeMode ?? "approval-required", onConnect: options.onConnect ?? (() => {}),
    }),
  }
}

export const codexDriver: Driver = {
  async inspect(options) {
    try { return await nativeCodex.inspect(await codexLaunch(options)) }
    catch (error) { return inspectError(error, options.signal) }
  },
  async open(options) {
    return nativeCodex.open({
      ...options, ...await codexLaunch(options),
      model: options.model ?? string(options.settings.model) ?? "gpt-6-astra",
    })
  },
}
