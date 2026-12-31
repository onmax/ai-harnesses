import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { expect, test, vi, type TestContext } from "vitest"
import { acp, claudeCode, codex, muse, opencode, pi, type HarnessOptions } from "../src/index.js"

type Agent = (options: Pick<HarnessOptions, "cwd" | "command" | "environment" | "onConnect">) => { open(): Promise<unknown> }

function running(pid: number) {
  try { return process.kill(pid, 0) }
  catch { return false }
}

/** Opens an agent whose program is `code`, closes it once `ready` exists, and returns how to read the files it wrote. */
async function closeWhenReady({ onTestFinished }: TestContext, agent: Agent, code: string, wrap: boolean | "eof" | "late" | "orphan" | "redirect") {
  const cwd = await mkdtemp(join(tmpdir(), "harness-close-"))
  const read = (name: string) => readFile(join(cwd, name), "utf8")
  onTestFinished(async () => {
    const pid = Number(await read("ready"))
    if (running(pid)) process.kill(pid, "SIGKILL")
    await rm(cwd, { force: true, recursive: true })
  })
  await writeFile(join(cwd, "agent.cjs"), `const { spawn } = require("node:child_process"), { writeFileSync } = require("node:fs")\n${code}`)
  // The last line keeps the shell from replacing itself with the agent.
  const command = `"${process.execPath}" "${cwd}/agent.cjs"`
  const script = wrap === "orphan" ? `${command} &`
    : wrap === "redirect" ? `${command} &\nexec >/dev/null 2>&1\nwait`
    : wrap === "late" ? `echo $$ > ready\nsleep 0.25\n${command}`
    : wrap === "eof" ? `${command} &\nwhile read -r line; do :; done` : `${wrap ? "" : "exec "}${command}`
  await writeFile(join(cwd, "agent"), `#!/bin/sh\n${script}\nexit\n`, { mode: 0o700 })
  let close!: () => Promise<void>
  const opening = agent({ cwd, command: join(cwd, "agent"), environment: {}, onConnect(connection) { close = connection.close } }).open().catch(() => {})
  await vi.waitFor(async () => expect(await read("ready")).not.toBe(""), 5000)
  await Promise.all([close(), opening])
  return read
}

const waits = `setInterval(() => {}, 1000); writeFileSync("ready", String(process.pid))\n`

for (const [name, agent] of Object.entries({ codex, acp, opencode, claudeCode, pi, muse })) {
  test.skipIf(process.platform === "win32").concurrent(`${name} closes an agent that a shell script started`, async context => {
    const read = await closeWhenReady(context, agent, `process.on("SIGTERM", () => { writeFileSync("asked", "to stop"); process.exit() })\n${waits}`, true)
    expect(await read("asked")).toBe("to stop")
    const pid = Number(await read("ready"))
    await vi.waitFor(() => expect(running(pid)).toBe(false))
  })
}

const leaves = (output: string) => `
  const server = spawn("sleep", ["60"], { detached: true, stdio: ["ignore", ${output}, ${output}] })
  server.unref()
  writeFileSync("ready", String(server.pid))`

test.skipIf(process.platform === "win32").concurrent("a server that the agent started with its own output outlives close", async context => {
  const read = await closeWhenReady(context, acp, `setInterval(() => {}, 1000)\n${leaves('"ignore"')}`, false)
  expect(running(Number(await read("ready")))).toBe(true)
})

test.skipIf(process.platform === "win32").concurrent("close ends when the agent is gone and a server it left holds its output", async context => {
  await closeWhenReady(context, acp, leaves('"inherit"'), false)
}, 8000)

test.skipIf(process.platform === "win32").concurrent("close preserves a server with independent output alongside a pipe holder", async context => {
  const read = await closeWhenReady(context, acp, `
    setInterval(() => {}, 1000)
    spawn("sleep", ["8"], { stdio: "inherit" })
    ${leaves('"ignore"')}`, false)
  expect(running(Number(await read("ready")))).toBe(true)
})

test.skipIf(process.platform === "win32").concurrent("close finds the agent before its wrapper exits on EOF", async context => {
  const read = await closeWhenReady(context, acp, waits, "eof")
  await vi.waitFor(async () => expect(running(Number(await read("ready")))).toBe(false))
}, 8000)

test.skipIf(process.platform === "win32").concurrent("close catches an agent started during the EOF grace period", async context => {
  const read = await closeWhenReady(context, acp, `
    process.on("SIGTERM", () => { writeFileSync("asked", "to stop"); process.exit() })
    ${waits}`, "late")
  expect(await read("asked")).toBe("to stop")
}, 8000)

for (const mode of ["orphan", "redirect"] as const) {
  test.skipIf(process.platform === "win32").concurrent(`close stops a background agent after wrapper ${mode}`, async context => {
    const read = await closeWhenReady(context, acp, waits, mode)
    await vi.waitFor(async () => expect(running(Number(await read("ready")))).toBe(false))
  }, 8000)
}

/** Runs `setup` in a host with one agent (a shell script), sends Ctrl+C to the host's group and returns the host's exit and the agent's files. */
async function interruptHost({ onTestFinished }: TestContext, script: string, setup = "") {
  const cwd = await mkdtemp(join(tmpdir(), "harness-interrupt-"))
  const read = (name: string) => readFile(join(cwd, name), "utf8")
  const shared = new URL("../src/shared.ts", import.meta.url)
  const host = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawnAgent, agentCloser } from ${JSON.stringify(shared.href)}
    const close = agentCloser(spawnAgent("/bin/sh", ["-c", ${JSON.stringify(script)}], process.env))
    ${setup}
    process.getBuiltinModule("fs").writeFileSync("listening", "yes")
  `], { cwd, detached: true })
  const exit = once(host, "exit")
  let pid = 0
  onTestFinished(async () => {
    host.kill("SIGKILL")
    if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL")
    await rm(cwd, { force: true, recursive: true })
  })
  await vi.waitFor(async () => {
    pid = Number(await read("ready"))
    await read("listening")
    expect(pid).toBeGreaterThan(0)
  }, 5000)
  const interrupt = () => process.kill(-host.pid!, "SIGINT")
  interrupt()
  return { exit, interrupt, pid, read }
}

// signal-exit, which ora loads, ends the host only when no other listener is left.
const signalExit = `process.on("SIGINT", function last() {
  if (process.listenerCount("SIGINT") > 1) return
  process.off("SIGINT", last)
  process.kill(process.pid, "SIGINT")
})`

for (const [name, script, setup] of [
  ["a direct agent", "echo $$ > ready; exec sleep 60", ""],
  // A shell starts background commands with SIGINT ignored.
  ["an agent that ignores it", "sleep 60 & echo $! > ready", ""],
  ["the agent of a host with signal-exit loaded", "echo $$ > ready; exec sleep 60", signalExit],
] as const) {
  test.skipIf(process.platform === "win32").concurrent(`Ctrl+C ends ${name}`, async context => {
    const { exit, pid } = await interruptHost(context, script, setup)
    expect(await exit).toEqual([null, "SIGINT"])
    await vi.waitFor(() => expect(running(pid)).toBe(false), 5000)
  }, 12000)
}

test.skipIf(process.platform === "win32").concurrent("an agent ignoring Ctrl+C ends after asynchronous host shutdown", async context => {
  const { exit, pid } = await interruptHost(context, "sleep 60 & echo $! > ready", `process.on("SIGINT", () => setTimeout(() => process.exit(42), 100))`)
  expect(await exit).toEqual([42, null])
  await vi.waitFor(() => expect(running(pid)).toBe(false), 5000)
}, 12000)

test.skipIf(process.platform === "win32").concurrent("a host busy after Ctrl+C keeps an agent that ignores it", async context => {
  const { pid, read } = await interruptHost(context, "sleep 60 & echo $! > ready", `process.on("SIGINT", () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
    process.getBuiltinModule("fs").writeFileSync("done", "yes")
  })`)
  await vi.waitFor(() => read("done"), 8000)
  expect(running(pid)).toBe(true)
}, 15000)

test.skipIf(process.platform === "win32").concurrent("every Ctrl+C reaches an agent behind a shell script while the host stays", async context => {
  const agent = `process.on("SIGINT", () => require("fs").appendFileSync("told", "SIGINT ")); setInterval(() => {}, 1000); require("fs").writeFileSync("ready", String(process.pid))`
  const { exit, interrupt, read } = await interruptHost(context, `trap : INT; "${process.execPath}" -e '${agent}'; exit`, `
    process.once("SIGINT", () => setTimeout(() => {
      process.on("SIGINT", close)
      process.getBuiltinModule("fs").writeFileSync("stays", "yes")
    }))`)
  await vi.waitFor(async () => {
    await read("stays")
    expect(await read("told")).toBe("SIGINT ")
  }, 5000)
  interrupt()
  await vi.waitFor(async () => expect(await read("told")).toBe("SIGINT SIGINT "), 5000)
  // Nothing started for Ctrl+C keeps the host open after close.
  expect(await exit).toEqual([0, null])
}, 15000)

test.skipIf(process.platform === "win32").concurrent("close leaves the host's other programs running", async context => {
  const other = spawn("sleep", ["60"])
  context.onTestFinished(() => { other.kill("SIGKILL") })
  await closeWhenReady(context, acp, waits, "orphan")
  expect(running(other.pid!)).toBe(true)
  expect(other.signalCode).toBe(null)
}, 8000)

test.skipIf(process.platform === "win32").concurrent("a server with its own output outlives an agent behind a shell script", async context => {
  // The agent is gone while its output stays held, so close looks at the server it left.
  const read = await closeWhenReady(context, acp, `
    spawn("sleep", ["8"], { stdio: "inherit" }).unref()
    const server = spawn("sleep", ["60"], { stdio: "ignore" })
    server.unref()
    writeFileSync("ready", String(server.pid))`, true)
  expect(running(Number(await read("ready")))).toBe(true)
}, 8000)

test.skipIf(process.platform === "win32")("close ends when ps never answers", async context => {
  const bin = await mkdtemp(join(tmpdir(), "harness-ps-"))
  context.onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(bin, { force: true, recursive: true })
  })
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 })
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
  await closeWhenReady(context, acp, waits, true)
}, 10000)

test.skipIf(process.platform === "win32")("a prepended one-shot SIGINT handler controls host shutdown", async () => {
  const shared = new URL("../src/shared.ts", import.meta.url)
  const host = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawnAgent, agentCloser } from ${JSON.stringify(shared.href)}
    const close = agentCloser(spawnAgent("sleep", ["5"], process.env))
    process.prependOnceListener("SIGINT", async () => {
      await close()
      setTimeout(() => process.exit(42), 100)
    })
    process.kill(process.pid, "SIGINT")
  `])
  expect(await once(host, "exit")).toEqual([42, null])
})
