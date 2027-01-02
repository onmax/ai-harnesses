/**
 * Driver-independent launch, event and attachment helpers. A host-provided
 * environment is complete, including when a launcher forwards it over SSH.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, readlinkSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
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

/**
 * `value.slice(from)` for a snapshot that repeats text already sent. V8 keeps the whole
 * snapshot in memory while a slice of it is in use, so a short slice of a large one is
 * copied. Splitting into UTF-16 units also preserves half of a surrogate pair.
 */
export function newText(value: string, from: number) {
  const text = value.slice(from)
  return from > text.length ? text.split("").join("") : text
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
        const name = names.find(file => parse(file).ext && parse(file).name === id)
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
  const child = spawn(command, args, { cwd, env, windowsHide: true, detached: process.platform !== "win32" })
  child.once("error", error => {
    if (object(error).code !== "ENOENT") return
    error.message = cwd && !existsSync(cwd)
      ? missingDirectory(cwd)
      : `Could not find "${command}". Install it and add its directory to PATH, or pass its full path as command.`
  })
  return child
}

const run = promisify(execFile)
const lookupOptions = { timeout: 500, killSignal: "SIGKILL" } as const

// Node's stdio pipes are Unix sockets. Compare the child-side endpoints,
// since a sibling with redirected output must survive even if close stalls.
async function outputs(pid: number) {
  if (process.platform === "linux") {
    const links = [1, 2].map(fd => {
      try { return readlinkSync(`/proc/${pid}/fd/${fd}`) }
      catch { return "" }
    })
    return links.filter(link => link.startsWith("socket:") || link.startsWith("pipe:"))
  }
  // On macOS lsof reports the socket's kernel address as its device.
  const { stdout } = await run("lsof", ["-nP", "-a", "-p", String(pid), "-d", "1,2", "-FftD"], lookupOptions).catch(() => ({ stdout: "" }))
  return stdout.split(/^f/m).flatMap(file => {
    const device = file.match(/^D(0x[0-9a-f]+)$/im)?.[1]
    return device && Number(device) && /^tunix$/im.test(file) ? [device] : []
  })
}

// A dedicated process group survives wrapper exit and excludes detached
// servers. Only signal its top-level survivors so agents can clean up first.
async function survivors(group: number) {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], lookupOptions).catch(() => ({ stdout: "" }))
  const members = new Map<number, number>()
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, pgid, state] = line.trim().split(/\s+/)
    if (Number(pgid) === group && !state.startsWith("Z")) members.set(Number(pid), Number(parent))
  }
  return [...members].filter(([, parent]) => !members.has(parent)).map(([pid]) => pid)
}

// Agents have their own process group, so the terminal's Ctrl+C misses them.
// Independently loaded copies must recognize the same library listener.
const key = Symbol.for("ai-harnesses.process.interrupt.v2")
interface Interrupts {
  groups: Map<number, (() => void) | undefined>
  interrupt: () => void
  listenerRemoved: (event: string | symbol) => void
  hostHandled?: boolean
}
const host: NodeJS.Process & { [key]?: Interrupts } = process
const interrupts: Interrupts = host[key] ??= { groups: new Map(), interrupt, listenerRemoved }
const { groups } = interrupts

// Node removes a prepended once listener before calling it. Remember it
// until synchronous signal dispatch finishes, even if it was the last one.
function listenerRemoved(event: string | symbol) {
  if (event !== "SIGINT") return
  interrupts.hostHandled = true
  queueMicrotask(() => { interrupts.hostHandled = false })
}

// Pass Ctrl+C on as the terminal would have, and step aside before any other
// listener runs. signal-exit (in ora) ends the host only when no other
// listener is left, so waiting here for the agents would block both.
function interrupt() {
  const { hostHandled } = interrupts
  process.off("SIGINT", interrupts.interrupt)
  for (const [group, cancel] of groups) {
    try { process.kill(-group, "SIGINT") }
    catch { /* The agent may already have exited. */ }
    if (cancel) continue
    // EOF signals host exit, even after asynchronous shutdown. Keep one
    // watcher per interrupted group until its agent closes.
    const cleanup = spawn("/bin/sh", ["-c", 'read _; sleep 2; kill -s TERM -- "$1"; sleep 2; kill -s KILL -- "$1"', "sh", `-${group}`], { detached: true, stdio: ["pipe", "ignore", "ignore"] })
    cleanup.on("error", () => {})
    cleanup.unref()
    if ("unref" in cleanup.stdin && typeof cleanup.stdin.unref === "function") cleanup.stdin.unref()
    groups.set(group, () => { cleanup.kill() })
  }
  if (!hostHandled && !process.listenerCount("SIGINT")) process.kill(process.pid, "SIGINT")
  setImmediate(listen)
}

function listen() {
  if (groups.size && !process.listeners("SIGINT").includes(interrupts.interrupt)) process.prependListener("SIGINT", interrupts.interrupt)
}

export function agentCloser(child: ChildProcessWithoutNullStreams) {
  const closed = new Promise<true>(resolve => child.once("close", () => resolve(true)))
  const closedWithin = (ms: number) => Promise.race([closed, sleep(ms, false, { ref: false })])
  const group = process.platform !== "win32" && child.pid
  // Capture before the wrapper redirects its own output or exits.
  const initial = group ? outputs(group) : Promise.resolve<string[]>([])
  async function end() {
    child.stdin.end()
    if (await closedWithin(500)) return
    const pipes = await initial
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      child.kill(signal)
      const signaled = new Set<number>()
      const deadline = performance.now() + 2000
      while (performance.now() < deadline) {
        if (await closedWithin(200)) return
        if (!group || (child.exitCode === null && child.signalCode === null)) continue
        const remaining = await survivors(group)
        await Promise.all(remaining.map(async pid => {
          if (signaled.has(pid)) return
          signaled.add(pid)
          const current = await outputs(pid)
          // A fast launcher can exit before the initial lookup completes.
          if (!current.some(pipe => !pipes.length || pipes.includes(pipe))) return
          try { process.kill(pid, signal) }
          catch { /* The process may already have exited. */ }
        }))
      }
    }
    child.stdout.destroy()
    child.stderr.destroy()
  }
  let ending: Promise<void> | undefined
  if (group) {
    if (!groups.size) process.on("removeListener", interrupts.listenerRemoved)
    groups.set(group, undefined)
    listen()
    void closed.then(() => {
      groups.get(group)?.()
      groups.delete(group)
      if (groups.size) return
      process.off("removeListener", interrupts.listenerRemoved)
      process.off("SIGINT", interrupts.interrupt)
    })
  }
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
