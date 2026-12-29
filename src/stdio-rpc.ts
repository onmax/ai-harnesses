/**
 * Correlate Pi RPC and Muse MSP replies on one child process. Deliver events
 * immediately, including requests that arrive before a command is acknowledged.
 * A lost reply leaves command ownership uncertain, so close on timeout.
 */
import { createInterface } from "node:readline"
import { invalidReply, launchProcess, object, string, type EventQueue, type InspectOptions } from "./shared.js"

export type Frame = Record<string, unknown>

export function stdioRpc(options: InspectOptions, provider: "pi" | "muse", args: string[], cwd?: string) {
  const command = options.command ?? string(options.settings.binaryPath) ?? provider
  const process = launchProcess(options, command, [...options.args ?? [], ...args], cwd)
  const pending = new Map<number | string, PromiseWithResolvers<Frame>>()
  let sequence = 0
  let failure: Error | undefined
  let active: { queue: EventQueue, receive(frame: Frame): void } | undefined
  function fail(error: Error) {
    if (failure) return
    failure = error
    for (const request of pending.values()) request.reject(error)
    active?.queue.fail(error)
    void process.close()
  }
  function send(frame: object) {
    options.signal?.throwIfAborted()
    if (failure) throw failure
    process.child.stdin.write(JSON.stringify(frame) + "\n")
  }
  void process.spawned.catch(fail)
  const lines = createInterface({ input: process.child.stdout, crlfDelay: Infinity })
  lines.on("error", fail)
  lines.on("close", () => fail(new Error(`${provider} disconnected. Run ${command} in a terminal to check for startup errors.`)))
  lines.on("line", line => {
    if (failure || !line.trim()) return
    try {
      const frame = object(JSON.parse(line))
      const { id, method } = frame
      if (provider === "muse" && method && id !== undefined) {
        const reply = method === "approval/request" || method === "userInput/request"
          ? { result: {} } : { error: { code: -32601, message: "Unsupported Muse request" } }
        return send({ jsonrpc: "2.0", id, ...reply })
      }
      if (provider === "pi" ? frame.type === "response" : !method) {
        if (typeof id !== "string" && typeof id !== "number") return
        const request = pending.get(id)
        if (frame.success === false || frame.error) {
          const error = object(frame.error)
          let message = string(error.message) ?? string(frame.error) ?? `${provider} rejected request`
          if (provider === "pi" && message.startsWith("No API key for ") && !message.includes("/login")) {
            message += ". Run pi and use /login for this provider."
          }
          if (provider === "pi" && message.startsWith("Unknown command")) message += ". Update Pi to a version that supports RPC."
          if (provider === "muse" && message === "Authentication required") message += ". Run muse in a terminal and sign in."
          request?.reject(new Error(message, { cause: error.data }))
        }
        else request?.resolve(object(provider === "pi" ? frame.data : frame.result))
      }
      else if (active && !active.queue.done) active.receive(frame)
      else if (frame.type === "extension_ui_request" && ["confirm", "select", "input", "editor"].includes(String(frame.method))) {
        send({ type: "extension_ui_response", id, cancelled: true })
      }
    }
    catch (error) {
      if (provider === "pi" && error instanceof SyntaxError) return
      fail(invalidReply(error, provider))
    }
  })
  return {
    send,
    begin(turn: NonNullable<typeof active>) {
      if (failure) throw failure
      if (active && !active.queue.done) throw new Error(`A ${provider} turn is already running`)
      active = turn
    },
    async request(method: string, params: object = {}) {
      const id = provider === "pi" ? String(++sequence) : ++sequence
      const result = Promise.withResolvers<Frame>()
      const timer = setTimeout(() => fail(new Error(`${provider} ${method} timed out. Check that ${command} supports the ${provider === "pi" ? "Pi RPC" : "Muse MSP"} protocol.`)), 30_000)
      try {
        send(provider === "pi" ? { id, type: method, ...params } : { id, jsonrpc: "2.0", method, params })
        pending.set(id, result)
        return await result.promise
      }
      finally {
        clearTimeout(timer)
        pending.delete(id)
      }
    },
    close() {
      fail(new Error(`${provider} closed`))
      return process.close()
    },
  }
}

export type StdioRpc = ReturnType<typeof stdioRpc>
