/**
 * Resolve an explicitly selected ACP Registry agent. An installed executable
 * override keeps the registry arguments. Package runners get exact versions.
 * Binary downloads are staged outside the workspace before an atomic rename.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { chmod, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative } from "node:path"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import { object, string, type InspectOptions } from "./shared.js"

const registry = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
const execute = promisify(execFile)

function safe(name: string) {
  return !name.startsWith("/") && !name.includes("\\") && !name.includes(":") && !name.split("/").includes("..")
}

async function unpack(file: string, url: URL, root: string, executable: string, signal?: AbortSignal) {
  const zip = url.pathname.endsWith(".zip") && process.platform !== "win32"
  if (!/\.(?:zip|tar\.(?:gz|bz2)|tgz)$/i.test(url.pathname)) {
    await mkdir(dirname(executable), { recursive: true })
    await rename(file, executable)
    return
  }
  const options = { signal, cwd: root, maxBuffer: 8 * 1024 * 1024 }
  const command = zip ? "unzip" : "tar"
  const listing = await execute(command, [zip ? "-Z1" : "-tf", file], options)
  if (!listing.stdout.split(/\r?\n/).every(safe)) throw new Error("Unsafe ACP archive path")
  await execute(command, [zip ? "-q" : "-xf", file], options)
}

async function install(target: Record<string, unknown>, options: InspectOptions) {
  const url = new URL(String(target.archive))
  const cmd = string(target.cmd) ?? ""
  if (url.protocol !== "https:" || url.username || url.password || !cmd || !safe(cmd)) throw new Error("Invalid ACP binary distribution")
  const cache = join(options.environment.XDG_CACHE_HOME || join(options.environment.HOME || homedir(), ".cache"), "ai-harnesses", "acp")
  const key = createHash("sha256").update(JSON.stringify([url, cmd, target.sha256])).digest("hex")
  const root = join(cache, key)
  async function executable(directory: string) {
    const path = await realpath(join(directory, cmd))
    if (relative(await realpath(directory), path).startsWith("..") || !(await stat(path)).isFile()) throw new Error("Invalid ACP executable")
    return path
  }
  if (await stat(root, { throwIfNoEntry: false })) return executable(root)
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const tmp = await mkdtemp(join(cache, "install-"))
  try {
    const file = join(tmp, "download")
    const staging = join(tmp, "staging")
    await mkdir(staging)
    const timeout = AbortSignal.timeout(120_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body) throw new Error("ACP binary download failed")
    const hash = createHash("sha256")
    await pipeline(response.body, async function* (chunks) {
      let size = 0
      for await (const chunk of chunks) {
        size += chunk.length
        if (size > 1024 ** 3) throw new Error("ACP binary is too large")
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(file), { signal })
    if (target.sha256 !== undefined && hash.digest("hex") !== String(target.sha256).toLowerCase()) {
      throw new Error("ACP binary checksum mismatch")
    }
    await unpack(file, url, staging, join(staging, cmd), signal)
    await chmod(await executable(staging), 0o700)
    try { await rename(staging, root) }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes(String(object(error).code))) throw error
    }
    return await executable(root)
  }
  finally { await rm(tmp, { recursive: true, force: true }) }
}

export async function registryLaunch(id: string, options: InspectOptions) {
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const response = await fetch(registry, { signal })
  if (!response.ok) throw new Error("ACP registry unavailable")
  const { agents } = object(await response.json())
  const agent = Array.isArray(agents) && agents.find(entry => object(entry).id === id)
  if (!agent) throw new Error("Unknown ACP registry agent: " + id)
  const dist = object(object(agent).distribution)
  const platform = process.platform === "win32" ? "windows" : process.platform
  const target = platform + "-" + (process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch)
  const binary = object(dist.binary)[target]
  const preference = options.settings.distribution
  const kind = preference === "npx" || preference === "uvx" || preference === "binary" ? preference : binary ? "binary" : dist.npx ? "npx" : "uvx"
  const selected = kind === "binary" ? binary : dist[kind]
  if (!selected) throw new Error("No compatible ACP distribution for " + id)
  const spec = object(selected)
  const args = Array.isArray(spec.args) ? spec.args.map(String) : []
  const environment = { ...options.environment }
  for (const [key, value] of Object.entries(object(spec.env))) if (typeof value === "string") environment[key] = value
  const override = options.command ?? string(options.settings.commandPath)
  if (override) return { command: override, args, environment }
  if (kind === "binary") return { command: await install(spec, options), args, environment }
  const pkg = string(spec.package)
  if (!pkg || !/^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*(?:@|==)v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/i.test(pkg)) throw new Error("ACP package requires an exact version")
  if (kind === "npx") return { command: "npx", args: ["--yes", pkg, ...args], environment }
  return { command: "uvx", args: [pkg.replace("==", "@"), ...args], environment }
}
