import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { acp, antigravity, fx, gemini, getHarness, grok, kimi, kiro, type HarnessOptions, type Turn } from "../src/index.js"

async function fixture(scenario = "basic", overrides: HarnessOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "acp-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const options = {
    cwd, command: process.execPath, args: [fileURLToPath(new URL("fixtures/acp.mjs", import.meta.url)), "--launcher"],
    environment: { LOG, SCENARIO: scenario, GEMINI_HOME: cwd, GEMINI_API_KEY: "fixture", GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid" },
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
    skillRoots: [cwd], model: "chosen", ...overrides,
  }
  return { cwd, options, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

async function collect(turn: Turn) {
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { path: "file" } })
  }
  return events
}

const profiles = { acp, antigravity, fx, gemini, grok, kimi, kiro }
for (const [name, factory] of Object.entries(profiles)) {
  test("opens, configures and prompts " + name, async () => {
    const { cwd, options, frames } = await fixture("basic", { runtimeMode: "full-access" })
    const session = await factory(options).open()
    onTestFinished(() => session.close())
    expect(getHarness(name).open).toBeTypeOf("function")
    expect(session.cursor).toBe("fixture")
    expect(session.resumed).toBe(false)
    await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
    const events = await collect(await session.start({ text: "hello", attachments: [{ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 5 }] }))
    expect(events).toMatchObject([
      { type: "text", text: "done" }, { type: "data", kind: "context-usage" },
      { type: "usage", scope: "turn", tokens: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, cacheCreationTokens: 1, reasoningOutputTokens: 1 } },
      { type: "terminal", outcome: "completed" },
    ])
    const wire = await frames()
    const flags: Record<string, string[]> = {
      gemini: ["--acp"], kimi: ["acp"], acp: [], fx: ["acp"],
      antigravity: ["acp", "--gemini-dir", cwd, "--app-data-dir", "antigravity-acp"],
      grok: ["agent", "--always-approve", "stdio"], kiro: ["acp", "--agent-engine=v3", "--auth-method=cli"],
    }
    expect(wire[0]).toMatchObject({ args: ["--launcher", ...flags[name]], key: "fixture", gateway: "https://gateway.invalid" })
    const setup = wire.find(item => item.method === "session/new").params
    expect(setup).toMatchObject({ cwd, additionalDirectories: [cwd], mcpServers: [{ name: "tools", type: "http", headers: [{ name: "Authorization", value: "Bearer fixture" }] }] })
    expect(wire).toContainEqual(expect.objectContaining({ method: "session/set_config_option", params: expect.objectContaining({ configId: "model", value: "chosen" }) }))
    expect(wire.at(-1).params.prompt).toEqual([{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }, { type: "text", text: "hello" }])
    if (name === "fx") expect(setup._meta.fx.profileMcpServers).toBe(true)
    if (name === "grok") expect(wire[1].params._meta.clientType).toBe("extension")
    if (name === "antigravity") expect(wire[2].params.methodId).toBe("gemini-api-key")
    if (name === "kiro") expect(wire[3].params).toMatchObject({ configId: "autopilot", value: "on" })
  })
}

test("selects only the one-time permission and delivers tool, diff and input events", async () => {
  const { options, frames } = await fixture("permission")
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  const events = await collect(await session.start({ text: "edit" }))
  expect(events.map(item => item.type)).toEqual(["reasoning", "plan", "tool-start", "approval", "decision", "diff", "tool-end", "input", "answered", "text", "terminal"])
  const wire = await frames()
  expect(wire.find(item => item.id === "approval").result.outcome).toEqual({ outcome: "selected", optionId: "allow" })
  expect(wire.find(item => item.id === "question").result).toEqual({ action: "accept", content: { path: "file" } })
})

test("resumes and steers without sending a second prompt", async () => {
  const { options, frames } = await fixture("steer")
  const session = await kimi(options).open("fixture")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(true)
  const turn = await session.start({ text: "hello" })
  expect(await turn.steer("correction")).toBe("accepted")
  expect(await collect(turn)).toMatchObject([{ type: "text", text: "correction" }, { type: "terminal" }])
  const wire = await frames()
  expect(wire[2].method).toBe("session/resume")
  expect(wire.filter(item => item.method === "session/prompt")).toHaveLength(1)
  expect(wire.at(-1).params._meta.steering.idleBehavior).toBe("promptRequired")
})

test("keeps loaded history out of the new turn and reports unsupported steering", async () => {
  const { options } = await fixture("load")
  const session = await gemini(options).open("fixture")
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "hello" })
  expect(await turn.steer("correction")).toBe("unsupported")
  expect((await collect(turn)).filter(item => item.type === "text")).toMatchObject([{ text: "done" }])
})

test("inspects auth and quota without starting a session", async () => {
  const { options, frames } = await fixture()
  expect(await acp(options).inspect()).toMatchObject({ auth: { status: "authenticated" }, usageLimits: { windows: [{ usedPercent: 35, kind: "session" }] } })
  expect((await frames()).map(item => item.method)).toEqual([undefined, "initialize", "auth/status", "quota/status"])
})

test("handles reported auth requirements before prompting", async () => {
  const { options, frames } = await fixture("auth", { settings: { authMethodId: "key" } })
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  expect((await frames()).find(item => item.method === "authenticate").params.methodId).toBe("key")
})

test("starts fresh on missing cursors and cancels Grok prompts explicitly", async () => {
  const { options, frames } = await fixture("interrupt")
  const session = await grok(options).open("missing")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  const turn = await session.start({ text: "hello" })
  const stopping = turn.interrupt()
  expect(await turn.steer("while stopping")).toBe("unavailable")
  await stopping
  expect(await collect(turn)).toMatchObject([{ type: "terminal", outcome: "aborted" }])
  expect((await frames()).at(-1).params._meta.cancelTrigger).toBe("ctrl_c")
})

test("reports a disconnected agent once without replaying the input", async () => {
  const { options, frames } = await fixture("crash")
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  expect(await collect(await session.start({ text: "hello" }))).toMatchObject([{ type: "terminal", outcome: "failed" }])
  expect((await frames()).filter(frame => frame.method === "session/prompt")).toHaveLength(1)
})

test.each([
  { eol: "\n", malformed: false },
  { eol: "\r", malformed: false },
  { eol: "\r\n", malformed: false },
  { eol: "\n", malformed: false, last: "" },
  { eol: "\n", malformed: false, last: "", prefix: 'data: {"jsonrpc":"2.0","id":1}\n\n' },
  { eol: "\n", malformed: false, last: "", prefix: 'data: {"jsonrpc":"2.0","id":1,"error":{}}\n\n' },
  { eol: "\n", malformed: false, last: "", prefix: 'data: {"jsonrpc":"2.0","id":1,"result":null}\n\n' },
  { eol: "\n", malformed: true, prefix: ": keep-alive\n\n" },
  { eol: "\n", malformed: true, last: "", incomplete: true },
  { eol: "\n", malformed: true, last: "" },
  { eol: "\n", malformed: false, last: "\n\ndata:" },
  { eol: "\n", malformed: false, last: '\n\ndata: {"jsonrpc":"2.0","id":1' },
  { eol: "\n", malformed: false, last: '\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}' },
  { eol: "\n", malformed: true },
])("runs the stdio bridge with SSE %j", async ({ eol, malformed, incomplete = false, prefix = "", last = eol + eol }) => {
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer fixture") return response.writeHead(401).end()
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (malformed) {
      if (prefix) return response.end(prefix)
      if (incomplete) return response.end('data: {"jsonrpc":"2.0","id":1}')
      if (last === "") return response.end('data: {"jsonrpc":"2.0","id":1')
      response.write("data: bad-json\n\n")
      return
    }
    response.write([": keep-alive", "", "id: 1", "data: ", "", "event: message", ""].join(eol))
    response.end(prefix + ['data:{"jsonrpc":"2.0",', 'data: "id":1,"result":{"tools":[]}}'].join(eol) + last)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const { options, frames } = await fixture("stdio", { mcp: async () => ({ endpoint: "http://127.0.0.1:" + address.port + "/mcp", authorizationHeader: "Bearer fixture" }) })
  const session = await antigravity(options).open()
  onTestFinished(() => session.close())
  const bridge = (await frames()).find(frame => frame.method === "session/new").params.mcpServers[0]
  expect(bridge.command).toBe("node")
  expect(bridge.args.join(" ")).not.toContain("Bearer fixture")
  const env = Object.fromEntries(bridge.env.map(({ name, value }: { name: string, value: string }) => [name, value]))
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, bridge.args, { env }, (error, stdout) => error ? reject(error) : resolve(stdout))
    onTestFinished(() => { child.kill() })
    child.stdin!.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
  })
  expect(JSON.parse(output)).toMatchObject(malformed
    ? { id: 1, error: { code: -32603 } }
    : { id: 1, result: { tools: [] } })
})

test("stdio bridge recovers from malformed stdin lines and preserves HTTP JSON-RPC errors", async () => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", chunk => chunks.push(chunk))
    request.on("end", () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number, method: string }
      if (rpc.method === "tools/call") {
        response.writeHead(400, { "content-type": "application/json" })
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32602, message: "Missing required param: query", data: { field: "query" } },
        }))
        return
      }
      if (rpc.method === "bad/error") {
        response.writeHead(400, { "content-type": "application/json" })
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: {} }))
        return
      }
      if (rpc.method === "bad/gateway") {
        response.writeHead(502, { "content-type": "text/plain" })
        response.end("Bad Gateway")
        return
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { ok: true } }))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const { options, frames } = await fixture("stdio", { mcp: async () => ({ endpoint: "http://127.0.0.1:" + address.port + "/mcp", authorizationHeader: "Bearer fixture" }) })
  const session = await antigravity(options).open()
  onTestFinished(() => session.close())
  const bridge = (await frames()).find(frame => frame.method === "session/new").params.mcpServers[0]
  const env = Object.fromEntries(bridge.env.map(({ name, value }: { name: string, value: string }) => [name, value]))
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, bridge.args, { env }, (error, stdout) => error ? reject(error) : resolve(stdout))
    onTestFinished(() => { child.kill() })
    child.stdin!.end([
      "not-json",
      "null",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "bad/gateway" }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "bad/error" }),
    ].join("\n") + "\n")
  })
  const replies = output.trim().split("\n").map(line => JSON.parse(line) as { id: number | null, result?: unknown, error?: unknown })
  expect(replies).toEqual(expect.arrayContaining([
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    { jsonrpc: "2.0", id: 1, result: { ok: true } },
    { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Missing required param: query", data: { field: "query" } } },
    { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "MCP HTTP 502" } },
  ]))
  expect(replies).toContainEqual({ jsonrpc: "2.0", id: 4, error: { code: -32603, message: "MCP HTTP 400" } })
  expect(replies).toHaveLength(6)
})

test.each(["request", "update", "local", "incomplete", "empty"])("checks move diff paths over ACP for %s", async scenario => {
  const { cwd } = await fixture()
  const { client } = await import("@agentclientprotocol/sdk/unstable")
  const { acpEvents, preserveDiffChanges } = await import("../src/acp-events.js")
  const turn = acpEvents({
    cwd, threadId: "test", settings: {}, environment: {}, runtimeMode: "auto-accept-edits", approvalPolicy: "never", onConnect() {},
  })
  const input = new TransformStream()
  const output = new TransformStream()
  const connection = client({ name: "test" })
    .onNotification("session/update", ({ params }) => turn.update(params.update))
    .onRequest("session/request_permission", ({ params }) => turn.permission(params))
    .connect({ readable: preserveDiffChanges(input.readable), writable: output.writable })
  onTestFinished(() => connection.close())
  const writer = input.writable.getWriter()
  const content = [{ type: "diff", ...(scenario === "incomplete" ? {} : { path: "file", newText: "" }), changes: [
    { operation: "move", oldPath: "file", path: scenario === "local" ? "new" : "../outside" },
  ] }]
  const toolCall = { toolCallId: "t", title: "Edit", kind: "edit", rawInput: { path: "file" } }
  const sessionId = "session"
  if (scenario === "update" || scenario === "empty") await writer.write({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId, update: { sessionUpdate: "tool_call", ...toolCall, content },
  } })
  await writer.write({ jsonrpc: "2.0", id: 1, method: "session/request_permission", params: {
    sessionId, toolCall: scenario === "update" ? toolCall : { ...toolCall, content: scenario === "empty" ? [] : content },
    options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }],
  } })
  const response = await output.readable.getReader().read()
  expect(response.value.result.outcome.optionId).toBe(scenario === "local" ? "allow" : "deny")
})

test.each([
  ["target", "allow"],
  ["source", "allow"],
  ["other", "deny"],
  ["../outside", "deny"],
])("checks v1 previews for a local move at %s", async (path, expected) => {
  const { cwd } = await fixture()
  const { acpEvents } = await import("../src/acp-events.js")
  const turn = acpEvents({
    cwd, threadId: "test", settings: {}, environment: {}, runtimeMode: "auto-accept-edits", approvalPolicy: "never", onConnect() {},
  })
  const { outcome } = await turn.permission({
    sessionId: "session", toolCall: {
      kind: "move", toolCallId: "t", rawInput: { from: "source", to: "target" },
      content: [{ type: "diff", path, newText: "" }],
    },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  })
  expect(outcome).toMatchObject({ optionId: expected })
})

test("allows unattended edits only when every path stays in the workspace", async () => {
  const { cwd } = await fixture()
  const { acpEvents } = await import("../src/acp-events.js")
  const turn = acpEvents({
    cwd, threadId: "test", settings: {}, environment: {}, runtimeMode: "auto-accept-edits", approvalPolicy: "never", onConnect() {},
  })
  let sequence = 0
  const request = async (kind: "edit" | "move" | "delete" | undefined, rawInput?: unknown, locations?: { path: string }[], moves?: { operation?: "move" | "copy", oldPath: string, path: string }[], toolCallId = String(++sequence)) => {
    const content = moves && [{ type: "diff" as const, path: "target", newText: "", changes: moves.map(move => ({ operation: "move" as const, ...move })) }]
    const { outcome } = await turn.permission({
      sessionId: "session", toolCall: { kind, toolCallId, rawInput, locations, content },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    })
    return outcome.outcome === "selected" && outcome.optionId
  }
  expect(await request("edit", { path: "src/file" })).toBe("allow")
  expect(await request("edit", { path: "../outside" })).toBe("deny")
  for (const [from, to] of [["path", "destination"], ["source", "destination"], ["oldPath", "newPath"], ["oldPath", "path"], ["from", "to"]]) {
    expect(await request("edit", { [from]: "src/file", [to]: "../outside" })).toBe("deny")
    expect(await request("move", { [from]: "src/file", [to]: "src/new" })).toBe("allow")
    expect(await request("move", { [from]: "src/file", [to]: "../outside" })).toBe("deny")
    expect(await request("move", { [from]: "../outside", [to]: "src/new" })).toBe("deny")
  }
  expect(await request("move", { oldPath: "src/file", newPath: "src/new" }, [{ path: "../outside" }])).toBe("deny")
  const outside = await fixture()
  const link = join(outside.cwd, "link")
  await writeFile(join(cwd, "target"), "")
  await symlink(join(cwd, "target"), link)
  expect(await request("delete", { path: "target" })).toBe("allow")
  expect(await request("delete", { path: link })).toBe("deny")
  expect(await request("edit", { oldPath: link, newPath: "new" })).toBe("deny")
  const copy = { operation: "copy" as const, oldPath: "target", path: "new" }
  expect(await request("edit", undefined, undefined, [copy])).toBe("allow")
  const pair = { oldPath: copy.oldPath, path: copy.path }
  expect(await request("edit", pair, undefined, [copy])).toBe("allow")
  expect(await request("move", pair, undefined, [copy])).toBe("deny")
  expect(await request("edit", pair, undefined, [{ ...copy, path: "other" }])).toBe("deny")
  expect(await request("edit", undefined, undefined, [{ ...copy, oldPath: link }])).toBe("deny")
  expect(await request("edit", undefined, undefined, [copy, { ...copy, path: "new/file" }])).toBe("deny")
  const outsideMove = [{ oldPath: "target", path: "../outside" }]
  expect(await request("edit", { path: "target" }, undefined, outsideMove, "retry")).toBe("deny")
  expect(await request("edit", { path: "target" }, undefined, undefined, "retry")).toBe("deny")
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "retry", status: "failed" })
  expect(await request("edit", { path: "target" }, undefined, undefined, "retry")).toBe("allow")
  turn.update({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read" })
  expect(await request(undefined, undefined, undefined, outsideMove, "read")).toBe("deny")
  const deletion = { type: "diff" as const, path: "target", newText: "", changes: [{ operation: "delete", path: link }] }
  turn.update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Delete", kind: "edit", content: [deletion] })
  expect(await request("edit", undefined, undefined, undefined, "t")).toBe("deny")
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" })
  const editMove = (oldPath: string, path: string) => request("edit", undefined, undefined, [{ oldPath, path }])
  expect(await editMove("target", "new")).toBe("allow")
  expect(await editMove(link, "new")).toBe("deny")
  expect(await editMove("target", link)).toBe("deny")
  expect(await request("move", { from: link, to: "new" })).toBe("deny")
  expect(await request("move", { from: "target", to: link })).toBe("deny")
  if (process.platform !== "win32") {
    const sub = await mkdtemp(join(cwd, "sub-"))
    await symlink("..", join(sub, "link"))
    const raw = { from: join(sub, "link"), to: "link" }
    expect(await request("move", raw, undefined, [{ oldPath: raw.from, path: raw.to }])).toBe("allow")
    expect(await request("move", raw, undefined, [{ oldPath: "target", path: "link/file" }])).toBe("deny")
    expect(await request("move", raw, undefined, [])).toBe("deny")
    expect(await request("edit", undefined, undefined, [
      { oldPath: join(sub, "link"), path: "link" },
      { oldPath: "target", path: "link/file" },
    ])).toBe("deny")
    await symlink(await mkdtemp(join(outside.cwd, "subdir-")), join(cwd, "jump"))
    await symlink("jump/..", join(cwd, "nested"))
    expect(await request("move", { from: "target", to: "nested/new" })).toBe("deny")
  }
  // Without one clear pair of paths, the destination is unknown.
  expect(await request("move", undefined, [{ path: "src/file" }])).toBe("deny")
  expect(await request("move", { path: "src/file" })).toBe("deny")
  expect(await request("move", { path: "src/file", destination: "src/new", to: "src/other" })).toBe("deny")
  const diff = { type: "diff" as const, path: "target", newText: "", changes: [
    { operation: "move" as const, oldPath: "target", path: "new" },
    { operation: "move" as const, oldPath: "new", path: "other" },
  ] }
  turn.update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit", kind: "edit", content: [diff] })
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" })
  expect(await request("edit", { path: "target" }, undefined, undefined, "t")).toBe("deny")
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" })
  expect(await request("edit", { path: "target" }, undefined, undefined, "t")).toBe("allow")
})

test("starts fresh only for Gemini's missing project session response", async () => {
  const cursor = crypto.randomUUID()
  const missing = await fixture("gemini-missing")
  const session = await gemini(missing.options).open(cursor)
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  expect((await missing.frames()).map(frame => frame.method).filter(method => method?.startsWith("session/"))).toEqual([
    "session/resume", "session/new", "session/set_config_option",
  ])
  const other = await fixture("gemini-read-error")
  await expect(gemini(other.options).open(cursor)).rejects.toThrow("Internal error")
  expect((await other.frames()).some(frame => frame.method === "session/new")).toBe(false)
})
