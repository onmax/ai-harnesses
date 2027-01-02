import { access, copyFile, chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { collect } from "./fixtures/events.js"
import { codexLaunch } from "../src/codex-home.js"
import { codex, getHarness, nativeCodex } from "../src/index.ts"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture(scenario = "") {
  const cwd = await mkdtemp(join(tmpdir(), "harness-"))
  cleanup.push(() => rm(cwd, { force: true, recursive: true }))
  const command = join(cwd, "codex")
  const log = join(cwd, "frames")
  await copyFile(new URL("./fixtures/codex.cjs", import.meta.url), command)
  await chmod(command, 0o700)
  const options = {
    command, cwd, threadId: "app", args: ["-c", 'model_provider="fixture"'],
    environment: { PATH: process.env.PATH, GATEWAY: "fixture", CODEX_HOME: cwd, LOG: log, SCENARIO: scenario },
    runtimeMode: "approval-required" as const,
    onConnect({ close }: { close(): Promise<void> }) { cleanup.push(close) },
  }
  return { options, frames: async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

const test = it.skipIf(process.platform === "win32")

test("Codex shares concurrent probes and retries after a disconnect", async () => {
  const { options, frames } = await fixture("disconnect")
  const agent = codex(options)
  const results = await Promise.allSettled([agent.inspect(), agent.inspect()])
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"])
  expect((await frames()).filter(frame => frame.method === "initialize")).toHaveLength(1)
  await expect(agent.inspect()).rejects.toThrow()
  expect((await frames()).filter(frame => frame.method === "initialize")).toHaveLength(2)
})

test("inspects auth, quota windows and model names without starting a thread", async () => {
  const { options, frames } = await fixture()
  expect(await nativeCodex.inspect(options)).toMatchObject({
    auth: { status: "authenticated" }, models: [{ slug: "fixture", aliases: ["model"] }, { slug: "other" }],
    usageLimits: { windows: [{ kind: "session", usedPercent: 35, resetsAt: new Date(1900000000000).toISOString() }, { kind: "weekly", usedPercent: 100 }] },
  })
  expect((await frames()).map(frame => frame.method)).not.toContain("thread/start")
})

test("asks for the account, limits and models at once", async () => {
  const { options } = await fixture("together")
  expect(await nativeCodex.inspect(options)).toMatchObject({
    auth: { status: "authenticated" }, models: [{ slug: "fixture" }, { slug: "other" }],
    usageLimits: { windows: [{ kind: "session", usedPercent: 35 }, { kind: "weekly", usedPercent: 100 }] },
  })
})

test("passes inline images, MCP headers and Skill roots and steers only the current turn", async () => {
  const { options, frames } = await fixture()
  const session = await nativeCodex.open({
    ...options, cursor: "thread", skillRoots: [options.cwd],
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  expect(session.resumed).toBe(true)
  await writeFile(join(session.attachmentsDirectory, "pic.detail.png"), "other")
  await writeFile(join(session.attachmentsDirectory, "pic.png"), "image")
  const turn = await session.start({ text: "Hello", attachments: [{ id: "pic", type: "image", name: "test", mimeType: "image/png", sizeBytes: 5 }] })
  expect(await turn.steer("more")).toBe("accepted")
  expect(await turn.steer("late")).toBe("unavailable")
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: false })
    if (event.type === "input") await turn.respond(event.id, { answers: { scope: "workspace" } })
  }
  expect(events).toMatchObject([
    { type: "text", text: "Checking", phase: "commentary" },
    { type: "approval", id: "7" }, { type: "decision", approved: false },
    { type: "input", id: "q" }, { type: "answered", answers: { scope: "workspace" } },
    { type: "tool-start", name: "lookup", input: { scope: "workspace" } },
    { type: "tool-end", output: "ok", durationMs: 42 },
    { type: "reasoning", text: "Thinking" }, { type: "text", text: "Ready", phase: "final" },
    { type: "usage", scope: "response", responseId: "r2", tokens: { inputTokens: 10, outputTokens: 4, usedTokens: 14, totalProcessedTokens: 28, cachedInputTokens: 2, cacheCreationTokens: 3, reasoningOutputTokens: 1 } },
    { type: "terminal", outcome: "completed" },
  ])
  expect(await turn.steer("after")).toBe("unavailable")
  const wire = await frames()
  expect(wire.filter(frame => frame.method === "turn/start")).toHaveLength(1)
  expect(wire.filter(frame => frame.method === "turn/steer")).toHaveLength(2)
  expect(wire).toEqual(expect.arrayContaining([
    { args: ["app-server", ...options.args], gateway: "fixture", home: options.cwd },
    expect.objectContaining({ method: "skills/extraRoots/set", params: { extraRoots: [options.cwd] } }),
    expect.objectContaining({ method: "thread/resume", params: expect.objectContaining({ config: { mcp_servers: { tools: { url: "http://localhost/mcp", http_headers: { Authorization: "Bearer fixture" } } } } }) }),
    expect.objectContaining({ method: "turn/start", params: expect.objectContaining({ input: [expect.objectContaining({ text: "Hello" }), { type: "image", url: "data:image/png;base64,aW1hZ2U=" }], sandboxPolicy: { type: "readOnly" }, approvalPolicy: "untrusted" }) }),
    expect.objectContaining({ method: "turn/steer", params: expect.objectContaining({ expectedTurnId: "active" }) }),
    { id: 7, result: { decision: "decline" } },
    { id: "q", result: { answers: { scope: { answers: ["workspace"] } } } },
  ]))
})

test("starts fresh on a missing rollout and can still interrupt after the caller aborts", async () => {
  const { options, frames } = await fixture("interrupt")
  const controller = new AbortController()
  const sandboxPolicy = { type: "workspaceWrite", networkAccess: true }
  const session = await nativeCodex.open({ ...options, signal: controller.signal, runtimeMode: "auto-accept-edits", sandboxPolicy, approvalPolicy: "never", cursor: "missing" })
  expect(session.resumed).toBe(false)
  const turn = await session.start({ text: "Hello" })
  controller.abort()
  const stopping = turn.interrupt()
  expect(await turn.steer("while stopping")).toBe("unavailable")
  await stopping
  let last
  for await (const event of turn.events) last = event
  expect(last).toMatchObject({ type: "terminal", outcome: "aborted" })
  expect((await frames()).find(frame => frame.method === "turn/start").params).toMatchObject({ approvalPolicy: "never", sandboxPolicy })
  await session.close()
  await expect(access(session.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
})

test("does not replace a busy thread or replay a disconnected launch", async () => {
  for (const scenario of ["busy", "disconnect"]) {
    const { options, frames } = await fixture(scenario)
    await expect(nativeCodex.open({ ...options, cursor: "busy" })).rejects.toThrow(scenario === "busy" ? "busy" : "disconnected")
    expect((await frames()).map(frame => frame.method)).not.toContain("thread/start")
  }
})

test("opens a standalone Codex session with read-only defaults and a reusable cursor", async () => {
  const { options, frames } = await fixture()
  const agent = codex({ command: options.command, environment: options.environment, cwd: options.cwd })
  const session = await agent.open()
  const cursor = session.cursor
  await session.close()
  expect(typeof cursor).toBe("string")
  const resumed = await agent.open(cursor)
  try {
    expect(resumed.resumed).toBe(true)
    expect((await frames()).find(frame => frame.method === "thread/start").params.sandbox).toBe("read-only")
  }
  finally {
    await resumed.close()
  }
})

test("uses the same private Codex credentials and shared sessions to inspect and run", async () => {
  const { options, frames } = await fixture()
  const homePath = join(options.cwd, "shared")
  const shadowHomePath = join(options.cwd, "account")
  const driver = getHarness("codex")
  for (const path of [homePath, shadowHomePath]) {
    await mkdir(path)
    await writeFile(join(path, "auth.json"), path)
  }
  await writeFile(join(homePath, "config.toml"), "config")
  await symlink(join(homePath, "models_cache.json"), join(shadowHomePath, "models_cache.json"))
  const launch = { ...options, settings: { homePath, shadowHomePath } }
  expect(await driver.inspect(launch)).toMatchObject({ status: "ready" })
  const session = await driver.open({ ...launch, cursor: "thread" })
  expect(session.resumed).toBe(true)
  expect(session.model).toBe("gpt-6-astra")
  await session.close()
  expect(await realpath(join(shadowHomePath, "sessions"))).toBe(join(homePath, "sessions"))
  expect(await readFile(join(shadowHomePath, "config.toml"), "utf8")).toBe("config")
  expect(await readFile(join(shadowHomePath, "auth.json"), "utf8")).toBe(shadowHomePath)
  await writeFile(join(homePath, "models_cache.json"), "private")
  await expect(access(join(shadowHomePath, "models_cache.json"))).rejects.toMatchObject({ code: "ENOENT" })
  const source = join(shadowHomePath, ".tmp", "bundled-marketplaces", "openai-bundled")
  const wire = await frames()
  const launchArgs = ["app-server", "-c", "marketplaces.openai-bundled.source=" + JSON.stringify(source), ...options.args]
  expect(wire.filter(frame => frame.args)).toMatchObject([
    { home: shadowHomePath, args: launchArgs }, { home: shadowHomePath, args: launchArgs },
  ])
  expect(wire.find(frame => frame.method === "thread/resume").params.model).toBe("gpt-6-astra")
})

test("rejects account aliases, credential links and home conflicts without spawning Codex", async () => {
  const { options } = await fixture()
  const homePath = join(options.cwd, "shared")
  const shadowHomePath = join(options.cwd, "shadow")
  const open = (path: string) => getHarness("codex").open({ ...options, settings: { homePath, shadowHomePath: path } })
  await mkdir(homePath)
  await symlink(homePath, shadowHomePath)
  await expect(open(homePath)).rejects.toThrow("different")
  await expect(open(shadowHomePath)).rejects.toThrow("different")
  await rm(shadowHomePath)
  await mkdir(shadowHomePath)
  await symlink(join(homePath, "auth.json"), join(shadowHomePath, "auth.json"))
  await expect(open(shadowHomePath)).rejects.toThrow("private file")
  await rm(join(shadowHomePath, "auth.json"))
  await writeFile(join(shadowHomePath, "sessions"), "keep")
  await expect(open(shadowHomePath)).rejects.toThrow("Conflicting")
  expect(await readFile(join(shadowHomePath, "sessions"), "utf8")).toBe("keep")
  await expect(access(options.environment.LOG)).rejects.toMatchObject({ code: "ENOENT" })
})

async function staleShadowHome() {
  const { options } = await fixture()
  const homePath = join(options.cwd, "shared")
  const shadowHomePath = join(options.cwd, "shadow")
  await Promise.all([homePath, shadowHomePath].map(path => mkdir(path)))
  const names = Array.from({ length: 20 }, (_, index) => `file-${index}`)
  for (const name of names) {
    await writeFile(join(homePath, name), name)
    await symlink(join("moved", name), join(shadowHomePath, name))
  }
  return { names, shadowHomePath, launch: () => codexLaunch({ ...options, settings: { homePath, shadowHomePath } }) }
}

test("leaves the shadow home as it was when one of its files conflicts", async () => {
  const { names, shadowHomePath, launch } = await staleShadowHome()
  await writeFile(join(shadowHomePath, "sessions"), "keep")
  await expect(launch()).rejects.toThrow("Conflicting")
  expect((await readdir(shadowHomePath)).sort()).toEqual([...names, "sessions"].sort())
  for (const name of names) expect(await readlink(join(shadowHomePath, name))).toBe(join("moved", name))
})

test("repairs a shadow home that several sessions open at once", async () => {
  const { names, shadowHomePath, launch } = await staleShadowHome()
  await Promise.all(Array.from({ length: 8 }, launch))
  for (const name of names) expect(await readFile(join(shadowHomePath, name), "utf8")).toBe(name)
})

test.each([
  [String.raw`/bin/bash -lc 'echo '\''hi'\'''`, "echo 'hi'"],
  [String.raw`/bin/zsh -lc "printf \"%s\" \$HOME"`, 'printf "%s" $HOME'],
  ["pnpm test", "pnpm test"],
])("unwraps %s and preserves named MCP calls, durations and failures", async (command, title) => {
  const { options } = await fixture("tools")
  const session = await nativeCodex.open({
    ...options, mcp: async () => ({ name: "app", endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  const turn = await session.start({ text: command })
  const events = []
  for await (const event of turn.events) if (event.type === "tool-start" || event.type === "tool-end") events.push(event)
  const call = { name: "lookup", input: { query: "books" }, title: "catalog · lookup" }
  expect(events).toMatchObject([
    { type: "tool-start", name: "command_execution", title, input: { command } },
    { type: "tool-start", ...call },
    { type: "tool-end", ...call, error: "Denied", durationMs: 42, output: { content: [{ text: "Denied" }] } },
    { type: "tool-end", name: "lookup", error: "Invalid", output: null },
  ])
  expect(events.at(-1)?.title).toBeUndefined()
})

test("uses Codex-specific windows and includes exhausted monthly credit limits", async () => {
  const { options } = await fixture("monthly")
  expect((await nativeCodex.inspect(options)).usageLimits.windows).toMatchObject([
    { kind: "monthly", usedPercent: 25 },
    { id: "individual", kind: "monthly", usedPercent: 100, resetsAt: new Date(1900000000000).toISOString() },
  ])
  expect((await nativeCodex.inspect((await fixture("other")).options)).usageLimits.windows).toEqual([])
})

test("full access approves plain commands and external MCP confirm forms but keeps the rest interactive", async () => {
  const { options, frames } = await fixture("approvals")
  const session = await nativeCodex.open({ ...options, runtimeMode: "full-access", mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }) })
  const turn = await session.start({ text: "Go" })
  const asked = []
  for await (const event of turn.events) {
    if (event.type !== "approval") continue
    asked.push(event.id)
    await turn.respond(event.id, { approved: true })
  }
  expect(asked).toEqual(["network", "extra", "local"])
  const wire = await frames()
  const answer = (id: string) => wire.find(frame => frame.id === id && !frame.method)?.result
  expect(answer("command")).toEqual({ decision: "accept" })
  expect(answer("external")).toEqual({ action: "accept", content: { confirm: "allow_once" }, _meta: null })
  expect(answer("local")).toEqual({ action: "accept", content: { confirm: "allow_once" }, _meta: null })
})

test("approval-required keeps every command and MCP form interactive", async () => {
  const { options } = await fixture("approvals")
  const session = await nativeCodex.open(options)
  const turn = await session.start({ text: "Go" })
  const asked = []
  for await (const event of turn.events) {
    if (event.type !== "approval") continue
    asked.push(event.id)
    await turn.respond(event.id, { approved: false })
  }
  expect(asked).toEqual(["command", "network", "extra", "external", "local"])
})

test("reports context compaction once", async () => {
  const { options } = await fixture("compaction")
  const turn = await (await nativeCodex.open(options)).start({ text: "Hello" })
  const events = []
  for await (const event of turn.events) if (event.type === "data") events.push(event)
  expect(events).toEqual([{ type: "data", id: "compaction", kind: "context-compaction", value: {} }])
})

test("keeps initial Codex text once with and without intervening deltas", async () => {
  const { options } = await fixture("initial-text")
  const turn = await (await nativeCodex.open(options)).start({ text: "Hello" })
  const events = await collect(turn.events)
  const text = events.filter(event => event.type === "text")
  expect(text.filter(event => event.phase === "commentary").map(event => event.text).join("")).toBe("abHello")
  expect(text.filter(event => event.phase === "final").map(event => event.text).join("")).toBe("Ready")
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "completed" })
})
