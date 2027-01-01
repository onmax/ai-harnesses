/**
 * A shadow home shares Codex sessions, configuration and skills with the
 * main home. The shadow account and model cache remain private. Never
 * overwrite an existing regular file or alias the two account directories.
 */
import { lstat, mkdir, readdir, readlink, realpath, symlink, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { string, type InspectOptions } from "./shared.js"
import type { CodexLaunch } from "./codex-rpc.js"

const sharedDirectories = [
  "sessions", "archived_sessions", "sqlite", "shell_snapshots", "worktrees", "skills",
  "plugins", "cache", "logs", "mcp-oauth-locks", "thread-writer-locks",
]
const local = new Set(["auth.json", "auth.lock", "models_cache.json", "log", "memories", "tmp", ".DS_Store"])

function missing(error: unknown) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
}

async function link(from: string, to: string, directory: boolean) {
  for (;;) {
    const current = await readlink(to).catch(missing)
    if (current !== undefined) {
      if (resolve(dirname(to), current) === from) return
      await unlink(to).catch(missing)
    }
    try { return await symlink(from, to, directory ? "junction" : "file") }
    catch (error) {
      // Another session starting at the same time got here first. Look at its link.
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
  }
}

async function linkSharedHome(home: string, shadow: string) {
  const create = (path: string) => mkdir(path, { recursive: true, mode: 0o700 })
  await Promise.all([create(home), create(shadow)])
  const [shared, target] = await Promise.all([realpath(home), realpath(shadow)])
  if (shared === target) throw new Error("Codex shadow home must be different from the shared home")
  const auth = await lstat(join(target, "auth.json")).catch(missing)
  if (auth && (!auth.isFile() || auth.nlink > 1)) throw new Error("Codex shadow auth.json must be a private file")
  const entries = new Map((await readdir(shared, { withFileTypes: true })).map(entry => [entry.name, entry.isDirectory()]))
  for (const name of sharedDirectories) entries.set(name, true)
  const links = [...entries].filter(([name]) => !local.has(name) && join(shared, name) !== target)
  // Check every entry before changing any, so a conflict leaves the shadow home as it was.
  for (const [name] of links) {
    const existing = await lstat(join(target, name)).catch(missing)
    if (existing && !existing.isSymbolicLink()) throw new Error("Conflicting Codex shadow home entry: " + name)
  }
  for (const name of ["models_cache.json", "auth.lock"]) {
    const path = join(target, name)
    if ((await lstat(path).catch(missing))?.isSymbolicLink()) await unlink(path).catch(missing)
  }
  await Promise.all(sharedDirectories.map(name => create(join(shared, name))))
  for (const [name, directory] of links) await link(join(shared, name), join(target, name), directory)
}

export async function codexLaunch(options: InspectOptions): Promise<CodexLaunch> {
  const { environment, settings, signal } = options
  signal?.throwIfAborted()
  const base = environment.HOME || homedir()
  const expand = (path: string) => resolve(path === "~" ? base : path.startsWith("~/") ? join(base, path.slice(2)) : path)
  const home = string(settings.homePath)?.trim()
  const shadow = string(settings.shadowHomePath)?.trim()
  const args = [...options.args ?? []]
  if (shadow) {
    await linkSharedHome(expand(home || environment.CODEX_HOME || join(base, ".codex")), expand(shadow))
    const source = join(expand(shadow), ".tmp", "bundled-marketplaces", "openai-bundled")
    args.unshift("-c", "marketplaces.openai-bundled.source=" + JSON.stringify(source))
  }
  const path = shadow || home
  return {
    command: options.command ?? string(settings.binaryPath) ?? "codex", args, signal,
    environment: path ? { ...environment, CODEX_HOME: expand(path) } : environment,
  }
}
