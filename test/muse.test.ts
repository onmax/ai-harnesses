import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { muse } from "../src/muse.js"
import { museTurn } from "../src/muse-turn.js"
import { collect } from "./fixtures/events.js"

async function fixture(mcp = true) {
  const cwd = await mkdtemp(join(tmpdir(), "muse-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const agent = muse({
    cwd, settings: { binaryPath: process.execPath },
    args: [fileURLToPath(new URL("fixtures/muse.mjs", import.meta.url)), "--option"],
    environment: { LOG, META_API_KEY: "fixture", MCP: mcp ? "yes" : "no" }, model: "muse-test",
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  return { agent, cwd, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

test("Muse owns the start command ID, streams early events and matches native approvals and input", async () => {
  const { agent, cwd, frames } = await fixture()
  const session = await agent.open()
  onTestFinished(() => session.close())
  await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
  const turn = await session.start({ text: "hello", attachments: [{ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 5 }] })
  const seen = []
  for await (const event of turn.events) {
    seen.push(event)
    if (event.type === "reasoning") {
      expect(await turn.steer("stale")).toBe("unavailable")
      expect(await turn.steer("more")).toBe("accepted")
    }
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { where: ["here", "there", "note"] } })
  }
  expect(seen.map(event => event.type)).toEqual(["reasoning", "tool-start", "approval", "decision", "tool-end", "input", "answered", "text", "text", "usage", "usage", "terminal"])
  expect(seen[4]).toMatchObject({ name: "shell", input: { command: "pwd" }, output: "cwd" })
  expect(seen.filter(event => event.type === "text").map(event => event.text).join("")).toBe("done")
  expect(seen.at(-1)).toMatchObject({ outcome: "completed", usage: { usageStatus: "complete", inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, reasoningTokens: 1, cacheCreationTokens: 1 } })
  expect(await turn.steer("late")).toBe("unavailable")
  const wire = await frames()
  expect(wire[0]).toEqual({ args: ["--option", "serve", "--trust-workspace"], cwd, key: "fixture" })
  expect(wire[1]).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { capabilities: { requestedCapabilities: ["sessionMcp"] } } })
  expect(wire[2]).toMatchObject({ method: "initialized" })
  expect(wire[3].params).toMatchObject({
    sessionId: session.cursor, modelId: "muse-test", providerId: "meta", workspaceRoot: cwd, approvalMode: "promptUnmatched",
    config: { mcpServers: { tools: { transport: "streamableHttp", url: "http://localhost/mcp", headers: { Authorization: "Bearer fixture" } } } },
  })
  expect(wire[4].params).toMatchObject({
    commandId: turn.id, sessionId: session.cursor, input: [{ type: "text", text: "hello" }, { type: "image", mediaType: "image/png", base64Data: "aW1hZ2U=" }],
  })
  expect(wire[5]).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
  expect(wire[7].params).toMatchObject({ expectedTurnId: turn.id })
  expect(wire[8].params).toMatchObject({ approvalId: "permission", requirementId: { approvalId: "permission", sourceIndex: 2 }, choiceId: "once" })
  expect(wire[9].params).toMatchObject({ userInputId: "select", answers: [{ questionId: "where", selectedLabels: ["here", "there"], note: "note" }] })
  const ids = [session.cursor, ...wire.slice(3).filter(frame => frame.method).map(frame => frame.params.commandId)]
  expect(new Set(ids).size).toBe(ids.length)
  for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  await session.close()
  await expect(access(session.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
})

test("Muse inspects read-only, resumes and interrupts the exact turn", async () => {
  const { agent, frames } = await fixture()
  expect(await agent.inspect()).toMatchObject({ status: "ready", models: [{ slug: "muse-test" }] })
  expect((await frames())[0].args).toEqual(["--option", "serve", "--disable-shell", "--disable-write", "--no-session-log"])
  const session = await agent.open("saved")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(true)
  const turn = await session.start({ text: "wait" })
  await turn.interrupt()
  expect(await collect(turn.events)).toMatchObject([{ outcome: "aborted" }])
  const wire = await frames()
  expect(wire.slice(-5).map(frame => frame.method)).toEqual(["session/resume", "session/setApprovalMode", "session/setModel", "turn/start", "turn/interrupt"])
  expect(wire.at(-1).params).toMatchObject({ sessionId: "saved", turnId: turn.id })
  const next = await session.start({ text: "deny" })
  for await (const event of next.events) {
    if (event.type === "approval") await next.respond(event.id, { approved: false })
  }
  expect((await frames()).at(-1).params.choiceId).toBe("stop")
})

test("Muse only replaces a missing session and never replays an unowned turn", async () => {
  const { agent, frames } = await fixture()
  await expect(agent.open("other")).rejects.toThrow("resume failed")
  const session = await agent.open("gone")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  await expect(session.start({ text: "mismatch" })).rejects.toThrow("different turn")
  const wire = await frames()
  expect(wire.filter(frame => frame.method === "session/start")).toHaveLength(1)
  expect(wire.filter(frame => frame.method === "turn/start")).toHaveLength(1)
})

test("Muse requires sessionMcp before sending configuration", async () => {
  const { agent, frames } = await fixture(false)
  await expect(agent.open()).rejects.toThrow("sessionMcp")
  expect((await frames()).some(frame => frame.method === "session/start")).toBe(false)
})

test("Muse stops on close while the handshake is pending", async () => {
  const options = { command: process.execPath, args: ["-e", "process.stdin.resume()", "--"], environment: {} }
  let closing: Promise<void> | undefined
  const agent = muse({ ...options, onConnect(connection) { closing = connection.close() } })
  await expect(agent.open()).rejects.toThrow("muse closed")
  await closing
})

test("Muse reports output that it only streamed, unless the finished item has its own", async () => {
  const turn = museTurn("s", "t", async () => ({}), {
    cwd: "", threadId: "t", settings: {}, environment: {}, runtimeMode: "approval-required", onConnect() {},
  })
  const send = (method: string, params: object) => turn.receive({ method, params: { sessionId: "s", turnId: "t", ...params } })
  const tool = (itemId: string, updates: object[], final: object) => {
    const item = { itemId, kind: "userShell", commandText: "ls" }
    send("item/started", { item: { ...item, status: "inProgress", revision: 1 } })
    for (const update of updates) {
      if ("delta" in update) send("item/delta", { itemId, ...update })
      else send("item/updated", { item: { ...item, status: "inProgress", ...update } })
    }
    send("item/completed", { item: { ...item, status: "completed", revision: 9, ...final } })
  }
  const deltas = [{ field: "visibleOutput", delta: "a\n" }, { field: "output", delta: "b\n" }]
  tool("streamed", deltas, {})
  tool("updated", [...deltas, { revision: 2 }, { field: "output", delta: "c\n" }], {})
  tool("repeated", [...deltas, { revision: 2, visibleOutput: "a\nb\n" }, { field: "output", delta: "c\n" }], {})
  tool("emptied", [...deltas, { revision: 2, visibleOutput: "" }, { field: "output", delta: "c\n" }], {})
  tool("empty", [...deltas, { revision: 2, visibleOutput: "" }], {})
  tool("not text", [{ field: "output", delta: { a: 1 } }, { field: "output", delta: null }], {})
  tool("again", deltas, {})
  send("item/started", { item: { itemId: "again", kind: "userShell", commandText: "ls", status: "inProgress", revision: 10 } })
  send("item/delta", { itemId: "again", field: "output", delta: "c\n" })
  send("item/completed", { item: { itemId: "again", kind: "userShell", commandText: "ls", status: "completed", revision: 11 } })
  tool("final", deltas, { visibleOutput: "all" })
  tool("result", deltas, { result: { matches: 3 } })
  tool("silent", [], {})
  send("turn/completed", { terminal: "completed" })
  const ends = (await collect(turn.queue.events)).flatMap(event => event.type === "tool-end" ? [[event.id, event.output]] : [])
  expect(ends).toEqual([
    ["streamed", "a\nb\n"], ["updated", "a\nb\nc\n"], ["repeated", "a\nb\nc\n"], ["emptied", "c\n"], ["empty", ""], ["not text", undefined],
    ["again", "a\nb\n"], ["again", "c\n"], ["final", "all"], ["result", { matches: 3 }], ["silent", undefined],
  ])
})
