/**
 * One Codex app-server process and its newline-delimited JSON-RPC connection.
 * Match replies by ID and keep notifications in wire order, including those
 * sent before a turn/start reply. Only the caller's environment reaches Codex.
 */
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import { jsonLines } from "./json-lines.js"
import { agentCloser, invalidReply, spawnAgent } from "./shared.js"

export interface CodexLaunch {
  command: string
  args: string[]
  environment: Record<string, string | undefined>
  signal?: AbortSignal
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Codex app-server object")
  // SAFETY: A non-null JSON object has only string keys and its values remain unknown.
  return value as Record<string, unknown>
}

export function identifier(value: unknown) {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex identifier")
  return value
}

export interface Message {
  method: string
  params: Record<string, unknown>
  id?: number | string
}

export function connectCodex({ command, args, environment, signal }: CodexLaunch, cwd?: string) {
  signal?.throwIfAborted()
  const child = spawnAgent(command, ["app-server", ...args], environment, cwd)
  const end = agentCloser(child)
  const pending = new Map<number, { resolve(value: Record<string, unknown>): void, reject(error: Error): void }>()
  let sequence = 0
  let failure: Error | undefined
  let controller: ReadableStreamDefaultController<Message>
  const messages = new ReadableStream<Message>({ start(stream) { controller = stream } })
  function fail(error: Error) {
    if (failure) return
    failure = error
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
    controller.close()
  }
  child.stderr.resume()
  child.on("error", fail)
  child.stdin.on("error", fail)
  child.stdout.on("error", fail)
  jsonLines(child.stdout, line => {
    if (failure) return
    try {
      const frame = record(JSON.parse(line))
      const { id, method } = frame
      if (typeof method === "string") {
        controller.enqueue({ method, params: record(frame.params ?? {}), id: typeof id === "string" || typeof id === "number" ? id : undefined })
      }
      else if (typeof id === "number") {
        const waiter = pending.get(id)
        if (!waiter) return
        if (frame.error) {
          const { code, message } = record(frame.error)
          const reason = code === -32601 ? `${message}. Update Codex to a version that supports this app-server method.` : String(message)
          waiter.reject(new Error(reason))
        }
        else waiter.resolve(record(frame.result ?? {}))
        pending.delete(id)
      }
    }
    catch (error) {
      fail(invalidReply(error, "Codex app-server"))
    }
  }, () => fail(new Error(`Codex app-server disconnected. Run ${command} app-server in a terminal to check for startup errors.`)))
  function send(frame: object) {
    if (failure) throw failure
    child.stdin.write(JSON.stringify(frame) + "\n")
  }
  async function request(method: string, params: object) {
    if (method !== "turn/interrupt") signal?.throwIfAborted()
    const id = ++sequence
    const timeout = setTimeout(() => fail(new Error(`Codex ${method} timed out. Run ${command} app-server in a terminal to check for startup errors.`)), 30_000)
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        send({ id, method, params })
      })
    }
    finally {
      clearTimeout(timeout)
      pending.delete(id)
    }
  }
  function abort() {
    for (const waiter of pending.values()) waiter.reject(signal?.reason)
  }
  signal?.addEventListener("abort", abort, { once: true })
  return {
    request, send,
    async initialize() {
      await request("initialize", {
        clientInfo: { name: "ai-harnesses", version: "1" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      send({ method: "initialized" })
    },
    async *messages() {
      yield* messages.values({ preventCancel: true })
      throw failure
    },
    async close() {
      signal?.removeEventListener("abort", abort)
      fail(new Error("Codex app-server closed"))
      await end()
    },
  }
}

export type CodexConnection = ReturnType<typeof connectCodex>
