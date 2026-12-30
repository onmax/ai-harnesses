/**
 * Driver-independent launch, event and attachment helpers. A host-provided
 * environment is complete, including when a launcher forwards it over SSH.
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import type { Harness, HarnessEvent, Session, Turn } from "./index.js"

export interface HarnessLaunch {
  command?: string
  args?: readonly string[]
  environment: Record<string, string | undefined>
  settings: Record<string, unknown>
}

export interface HarnessInspection {
  enabled: boolean
  installed: boolean
  status: string
  auth: { status: string }
  checkedAt: string
  message?: string
  usageLimits?: {
    checkedAt: string
    windows: readonly {
      id: string
      kind: "session" | "weekly" | "monthly" | "other"
      label: string
      model?: string
      usedPercent: number
      resetsAt?: string
      windowDurationMins?: number
    }[]
    unavailable?: { reason: "unsupported" | "probeFailed" }
  }
  workspaceCapacity?: unknown
  modelCompatibility?: unknown
  models?: unknown
}

export type Driver = Harness<HarnessLaunch, HarnessInspection>
export type OpenOptions = Parameters<Driver["open"]>[0]
export type InspectOptions = Parameters<Driver["inspect"]>[0]
export type HarnessOptions = Partial<Omit<OpenOptions, "cursor">>

export interface ConfiguredHarness {
  inspect(): Promise<HarnessInspection>
  open(cursor?: unknown): Promise<Session>
}

export function shareInspection<T>(inspect: () => Promise<T>) {
  let pending: Promise<T> | undefined
  return async () => {
    if (pending) return structuredClone(await pending)
    pending = inspect()
    try { return await pending }
    finally { pending = undefined }
  }
}

export function configure(driver: Driver): (options?: HarnessOptions) => ConfiguredHarness {
  return (options: HarnessOptions = {}) => {
    const launch = { environment: process.env, settings: {}, ...options }
    return {
      inspect: shareInspection(() => driver.inspect(launch)),
      open: (cursor?: unknown) => driver.open({
        ...launch, cursor,
        cwd: launch.cwd ?? process.cwd(), threadId: launch.threadId ?? crypto.randomUUID(),
        runtimeMode: launch.runtimeMode ?? "approval-required", onConnect: launch.onConnect ?? (() => {}),
      }),
    }
  }
}

export function string(value: unknown) {
  return typeof value === "string" && value ? value : undefined
}

const EMPTY: Record<string, unknown> = Object.freeze({})

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY
  // SAFETY: The guard excludes null, primitives and arrays. String-keyed reads remain unknown.
  return value as Record<string, unknown>
}

export function toolError(content: unknown) {
  if (!Array.isArray(content)) return string(content)
  return string(content.map(part => string(object(part).text)).filter(Boolean).join("\n"))
}

export function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function inspectError(error: unknown, signal?: AbortSignal): HarnessInspection {
  signal?.throwIfAborted()
  return {
    enabled: true, installed: object(error).code !== "ENOENT",
    checkedAt: new Date().toISOString(), status: "error", auth: { status: "unknown" },
    message: error instanceof Error ? error.message : String(error),
  }
}

export function startupLifetime(options: Pick<OpenOptions, "signal">, name: string) {
  const local = new AbortController()
  return {
    signal: options.signal ? AbortSignal.any([options.signal, local.signal]) : local.signal,
    close: () => local.abort(new Error(name + " closed during startup")),
  }
}

export async function startupMcp(options: Pick<OpenOptions, "mcp">, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!options.mcp) return
  const stopped = Promise.withResolvers<never>()
  const cancel = () => stopped.reject(signal.reason)
  signal.addEventListener("abort", cancel, { once: true })
  try {
    return await Promise.race([stopped.promise, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return options.mcp?.()
    })])
  }
  finally { signal.removeEventListener("abort", cancel) }
}

export function attachments() {
  const path = mkdtemp(join(tmpdir(), "harness-attachments-"))
  return {
    path,
    close: async () => rm(await path, { recursive: true, force: true }),
    async images(files: Parameters<Session["start"]>[0]["attachments"], fileType?: string) {
      if (!files?.length) return []
      if (files.some(file => file.type === "file" && file.mimeType !== fileType)) throw new Error("The harness does not accept this file type")
      const dir = await path
      const names = await readdir(dir)
      return Promise.all(files.map(async ({ id, mimeType }) => {
        const name = names.find(file => file.startsWith(id + "."))
        if (!name) throw new Error("Missing attachment")
        return { mimeType, data: await readFile(join(dir, name), "base64") }
      }))
    },
  }
}

export function invalidReply(error: unknown, agent: string) {
  if (!(error instanceof Error)) return new Error(`Invalid ${agent} frame`)
  if (error instanceof SyntaxError) {
    error.message = `${agent} returned invalid JSON. Check that the command supports the requested protocol and writes only JSON to stdout.`
  }
  return error
}

export function missingDirectory(cwd: string) {
  return `Working directory "${cwd}" was not found. Create it or set cwd to an existing directory.`
}

export function spawnAgent(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  const child = spawn(command, args, { cwd, env, windowsHide: true })
  child.once("error", error => {
    if (object(error).code !== "ENOENT") return
    error.message = cwd && !existsSync(cwd)
      ? missingDirectory(cwd)
      : `Could not find "${command}". Install it and add its directory to PATH, or pass its full path as command.`
  })
  return child
}

export function launchProcess(options: InspectOptions, command: string, args: string[], cwd?: string) {
  const { signal, environment } = options
  signal?.throwIfAborted()
  const child = spawnAgent(command, args, environment, cwd)
  const finished = new Promise<void>(resolve => child.once("close", () => resolve()))
  const spawned = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve)
    child.on("error", reject)
  })
  child.stderr.resume()
  child.stdin.on("error", error => child.stdout.destroy(error))
  let closing: Promise<void> | undefined
  function close() {
    if (closing) return closing
    signal?.removeEventListener("abort", close)
    child.stdin.end()
    const terminate = setTimeout(() => child.kill("SIGTERM"), 500)
    const kill = setTimeout(() => child.kill("SIGKILL"), 2500)
    return closing = finished.finally(() => {
      clearTimeout(terminate)
      clearTimeout(kill)
    })
  }
  signal?.addEventListener("abort", close, { once: true })
  return { child, spawned, close }
}

type Response = Parameters<Turn["respond"]>[1]
export function eventQueue() {
  const id = crypto.randomUUID()
  const pending = new Map<string, { input: boolean, resolve: (value?: Response) => void }>()
  let controller!: ReadableStreamDefaultController<HarnessEvent>
  const events = new ReadableStream<HarnessEvent>({ start(c) { controller = c } })
  let done = false
  function emit(event: HarnessEvent) {
    if (done) return
    controller.enqueue(event)
    if (event.type !== "terminal") return
    done = true
    for (const request of pending.values()) request.resolve()
    pending.clear()
    controller.close()
  }
  return {
    id, events: events.values({ preventCancel: true }), emit,
    get done() { return done },
    fail(error: unknown) {
      emit({ type: "terminal", outcome: "failed", reason: error instanceof Error ? error.message : String(error) })
    },
    request(event: Extract<HarnessEvent, { type: "approval" | "input" }>) {
      if (done) return
      return new Promise<Response | undefined>(resolve => {
        pending.set(event.id, { input: event.type === "input", resolve })
        emit(event)
      })
    },
    cancel(requestId: string) {
      pending.get(requestId)?.resolve()
      pending.delete(requestId)
    },
    async respond(requestId: string, response: Response) {
      const request = pending.get(requestId)
      if (!request || request.input !== ("answers" in response)) throw new Error("Unknown or mismatched request")
      pending.delete(requestId)
      request.resolve(response)
      if ("answers" in response) emit({ type: "answered", id: requestId, answers: response.answers })
      else emit({ type: "decision", id: requestId, approved: response.approved })
    },
  }
}

export type EventQueue = ReturnType<typeof eventQueue>
