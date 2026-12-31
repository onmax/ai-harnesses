/**
 * Driver-independent launch, event and attachment helpers. A host-provided
 * environment is complete, including when a launcher forwards it over SSH.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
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

function signalProcess(pid: number, signal: NodeJS.Signals | 0) {
  try { return process.kill(pid, signal) }
  catch { return false }
}

const run = promisify(execFile)
const lookupOptions = { timeout: 500, killSignal: "SIGKILL" } as const

// Node's stdio pipes are Unix sockets. Compare the child-side endpoints,
// since a sibling with redirected output must survive even if close stalls.
async function outputs(pid: number) {
  if (process.platform === "linux") {
    const links = await Promise.all([1, 2].map(fd => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")))
    return links.filter(link => link.startsWith("socket:") || link.startsWith("pipe:"))
  }
  // On macOS lsof reports the socket's kernel address as its device.
  const { stdout } = await run("lsof", ["-nP", "-a", "-p", String(pid), "-d", "1,2", "-FtD"], lookupOptions).catch(() => ({ stdout: "" }))
  return stdout.split(/^f/m).flatMap(file => {
    const device = file.match(/^D(0x[0-9a-f]+)$/im)?.[1]
    return device && Number(device) && /^tunix$/im.test(file) ? [device] : []
  })
}

async function stillParented(pid: number, parent: number) {
  if (process.platform !== "linux") return signalProcess(parent, 0)
  // An unreaped wrapper still answers signal 0, but its children have moved.
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "")
  return Number(status.match(/^PPid:\s+(\d+)/m)?.[1]) === parent
}

async function processesBelow(root: number, below: Map<number, number>) {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid="], lookupOptions).catch(() => ({ stdout: "" }))
  const all = stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number))
  const tree = new Set([root])
  for (const pid of tree) {
    for (const [child, parent] of all) {
      if (parent !== pid || tree.has(child)) continue
      tree.add(child)
      below.set(child, parent)
    }
  }
}

/**
 * Ends the agent once. `npx` or a shell script dies on a signal and leaves the
 * agent below it running, with the output open. So when that output outlives the
 * process we started, signal the highest process left: it ends its own children.
 */
export function agentCloser(child: ChildProcessWithoutNullStreams) {
  const closed = new Promise<true>(resolve => child.once("close", () => resolve(true)))
  const closedWithin = (ms: number) => Promise.race([closed, sleep(ms, false, { ref: false })])
  async function end() {
    // EOF can make the wrapper exit and orphan its children immediately.
    const root = process.platform !== "win32" && child.exitCode === null && child.signalCode === null && child.pid
    const below = new Map<number, number>()
    async function refresh() {
      if (root && child.exitCode === null && child.signalCode === null) await processesBelow(root, below)
    }
    const [pipes] = await Promise.all([root ? outputs(root) : Array<string>(), refresh()])
    child.stdin.end()
    // A launcher may still be starting the agent when close is requested.
    if (await closedWithin(250)) return
    await refresh()
    if (await closedWithin(250)) return
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      await refresh()
      child.kill(signal)
      const signaled = new Set<number>()
      const deadline = performance.now() + 2000
      while (performance.now() < deadline) {
        const exited = child.exitCode !== null || child.signalCode !== null
        if (await closedWithin(200)) return
        if (!exited) continue
        await Promise.all(Array.from(below, async ([pid, parent]) => {
          if (signaled.has(pid) || await stillParented(pid, parent)) return
          signaled.add(pid)
          if ((await outputs(pid)).some(pipe => pipes.includes(pipe))) signalProcess(pid, signal)
        }))
      }
    }
    child.stdout.destroy()
    child.stderr.destroy()
  }
  let ending: Promise<void> | undefined
  return () => ending ??= end()
}

export function launchProcess(options: InspectOptions, command: string, args: string[], cwd?: string) {
  const { signal, environment } = options
  signal?.throwIfAborted()
  const child = spawnAgent(command, args, environment, cwd)
  const end = agentCloser(child)
  const spawned = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve)
    child.on("error", reject)
  })
  child.stderr.resume()
  child.stdin.on("error", error => child.stdout.destroy(error))
  function close() {
    signal?.removeEventListener("abort", close)
    return end()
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
