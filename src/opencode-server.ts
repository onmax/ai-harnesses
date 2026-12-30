/**
 * Own a private OpenCode process, or use the caller's server without sending
 * it local credentials. Detect the HTTP API before issuing any mutations.
 * OpenCode 1 can reset the probe socket after returning HTML for /api/info.
 */
import { createInterface } from "node:readline"
import { launchProcess, object, string, type InspectOptions, type OpenOptions } from "./shared.js"

function serve(options: InspectOptions, password: string, cwd?: string) {
  const command = options.command ?? string(options.settings.binaryPath) ?? "opencode"
  const environment = { ...options.environment, OPENCODE_SERVER_PASSWORD: password, OPENCODE_PASSWORD: password }
  const cli = launchProcess({ ...options, environment }, command, [
    ...options.args ?? [], "serve", "--hostname=127.0.0.1", "--port=0",
  ], cwd)
  const ready = Promise.withResolvers<string>()
  const timer = setTimeout(() => ready.reject(new Error(`OpenCode did not start within 30 seconds. Run ${command} serve in a terminal to check for startup errors.`)), 30_000)
  for (const input of [cli.child.stdout, cli.child.stderr]) {
    const lines = createInterface({ input, crlfDelay: Infinity })
    lines.on("error", ready.reject)
    lines.on("line", line => {
      const match = line.match(/server listening on\s+(http:\/\/127\.0\.0\.1:\d+)/i)
      if (match) ready.resolve(match[1])
    })
  }
  cli.child.once("close", () => ready.reject(new Error(`OpenCode exited before startup. Run ${command} serve in a terminal to check for startup errors.`)))
  void cli.spawned.catch(ready.reject)
  return { close: cli.close, url: ready.promise.finally(() => clearTimeout(timer)) }
}

export class NotFound extends Error {}

export async function server(options: InspectOptions, cwd?: string, onConnect?: OpenOptions["onConnect"]) {
  options.signal?.throwIfAborted()
  const external = string(options.settings.serverUrl)?.trim()
  const password = string(options.settings.serverPassword) ?? (external ? undefined :
    options.environment.OPENCODE_PASSWORD || options.environment.OPENCODE_SERVER_PASSWORD || crypto.randomUUID())
  const cli = external ? undefined : serve(options, password!, cwd)
  const headers: Record<string, string> = {}
  if (password) {
    const user = external ? "opencode" : options.environment.OPENCODE_SERVER_USERNAME || "opencode"
    headers.Authorization = "Basic " + Buffer.from(user + ":" + password).toString("base64")
  }
  const lifetime = new AbortController()
  const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal
  async function close() {
    lifetime.abort()
    await cli?.close()
  }
  try {
    // A throwing callback can skip the readiness await while cleanup rejects it.
    void cli?.url.catch(() => {})
    onConnect?.({ close })
    const url = (external || await cli!.url).replace(/\/+$/, "")
    async function request(path: string, method: string, body?: object, stream?: AbortSignal, cleanup = false) {
      const target = new URL(url + path)
      if (cwd && !path.startsWith("/api/")) target.searchParams.set("directory", cwd)
      if (cwd && path.startsWith("/api/experimental/mcp/")) target.searchParams.set("location[directory]", cwd)
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), cleanup ? 3000 : 30_000)
      try {
        const response = await fetch(target, {
          method, redirect: "error", body: JSON.stringify(body),
          headers: {
            ...headers, "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json",
            ...path === "/api/info" ? { Connection: "close" } : {},
          },
          signal: AbortSignal.any([cleanup ? lifetime.signal : signal, timeout.signal, ...stream ? [stream] : []]),
        })
        if (!response.ok) {
          await response.body?.cancel()
          if (response.status === 401) {
            const hint = external ? "Check settings.serverPassword for this server." : "Check the username and password used by opencode serve."
            throw new Error("OpenCode authentication failed (HTTP 401). " + hint)
          }
          if (response.status === 404) throw new NotFound("OpenCode resource not found")
          throw new Error("OpenCode returned HTTP " + response.status)
        }
        return response
      }
      finally { clearTimeout(timer) }
    }
    async function json(path: string, body?: object, method = body ? "POST" : "GET", cleanup = false) {
      const response = await request(path, method, body, undefined, cleanup)
      if (response.status === 204) return {}
      if (cleanup || path === "/api/info" && !response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel()
        return {}
      }
      const text = await response.text()
      return text ? object(JSON.parse(text)) : {}
    }
    const info = await json("/api/info").catch(error => {
      if (error instanceof NotFound) return object(null)
      throw error
    })
    const v2 = Number(string(info.version)?.split(".")[0]) >= 2
    if (!v2 && (await json("/global/health")).healthy !== true) throw new Error("OpenCode is not ready")
    const prefix = v2 ? "/api" : ""
    return {
      close, signal, v2, external, prefix, json,
      async subscribe(cancel: AbortSignal) {
        const response = await request(prefix + "/event", "GET", undefined, cancel)
        if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
          await response.body?.cancel()
          throw new Error("Expected an OpenCode event stream")
        }
        return response.body
      },
    }
  }
  catch (error) {
    const closed = lifetime.signal.aborted
    await close()
    if (closed) throw new Error("OpenCode closed during startup")
    if (error instanceof NotFound) error.message = "OpenCode health endpoint not found. Check the server URL or update OpenCode to a supported version."
    if (error instanceof SyntaxError) error.message = "OpenCode returned invalid JSON. Check the server URL and OpenCode version."
    throw error
  }
}

export type Server = Awaited<ReturnType<typeof server>>
