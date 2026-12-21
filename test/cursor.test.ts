import { stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { cursor } from "../src/cursor.js"
import { collect } from "./fixtures/events.js"
import type { SendOptions } from "../src/cursor-turn.js"

const load = vi.hoisted(() => vi.fn())
vi.mock("node:module", async importOriginal => ({
  ...await importOriginal<typeof import("node:module")>(),
  createRequire: () => load,
}))

function fixture() {
  const wait = Promise.withResolvers<{ status: string, result?: string }>()
  const cancel = vi.fn(async () => wait.resolve({ status: "cancelled" }))
  const steer = vi.fn(async (_text: string) => "complete_delivered")
  const run = { id: "run", cancel, steer, wait: () => wait.promise }
  const send = vi.fn(async (_message: unknown, callbacks: SendOptions) => {
    callbacks.onDelta({ update: { type: "thinking-delta", text: "checking" } })
    return run
  })
  const close = vi.fn()
  const agent = { agentId: "native-id", send, close }
  const dispose = vi.fn(async () => {})
  const store = { dispose }
  const open = vi.fn(async () => store)
  const create = vi.fn(async () => agent)
  const resume = vi.fn(async () => agent)
  const me = vi.fn(async () => ({}))
  const list = vi.fn(async () => [{ id: "mock", aliases: ["other"] }])
  load.mockReset().mockImplementation((name: string) => {
    if (name === "@cursor/sdk") return { Agent: { create, resume }, Cursor: { me, models: { list } } }
    if (name === "@cursor/sdk/sqlite") return { SqliteLocalAgentStore: { open } }
    throw new Error("Unexpected module " + name)
  })
  const mcp = { name: "bridge", endpoint: "http://localhost/tools", authorizationHeader: "Bearer fixture" }
  const harness = cursor({ environment: { CURSOR_API_KEY: "fixture" }, model: "auto", mcp: async () => mcp })
  return { harness, create, resume, open, store, send, close, cancel, steer, wait, me, list }
}

test("loads the optional SDK only when used and checks credentials and models", async () => {
  const { harness, me, list } = fixture()
  expect(load).not.toHaveBeenCalled()
  expect(await harness.inspect()).toMatchObject({ status: "ready", auth: { status: "authenticated" }, models: [{ slug: "mock", aliases: ["other"] }] })
  expect(me).toHaveBeenCalledWith({ apiKey: "fixture" })
  expect(list).toHaveBeenCalledWith({ apiKey: "fixture" })
  expect(await cursor({ environment: {} }).inspect()).toMatchObject({ auth: { status: "unauthenticated" } })
  expect(me).toHaveBeenCalledTimes(1)
  load.mockImplementation(() => { throw Object.assign(new Error("Missing SDK"), { code: "MODULE_NOT_FOUND" }) })
  expect(await harness.inspect()).toMatchObject({ installed: false, status: "error", message: "Install @cursor/sdk" })
})

test("keeps callbacks before send resolves, forwards MCP, images and decisions, and totals usage once", async () => {
  const { harness, create, send, steer, store, wait } = fixture()
  const session = await harness.open()
  onTestFinished(() => session.close())
  expect(session).toMatchObject({ cursor: "native-id", resumed: false })
  const mcpServers = { bridge: { type: "http", url: "http://localhost/tools", headers: { Authorization: "Bearer fixture" } } }
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    apiKey: "fixture", model: { id: "default" }, mcpServers,
    local: expect.objectContaining({ store, cwd: process.cwd(), autoReview: true, sandboxOptions: { enabled: true }, settingSources: ["user", "team", "mdm", "plugins"] }),
  }))
  await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
  const turn = await session.start({ text: "hello", attachments: [{ id: "a", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: 5 }] })
  expect(send).toHaveBeenCalledWith({ text: "hello", images: [{ data: "aW1hZ2U=", mimeType: "image/png" }] }, expect.objectContaining({ mcpServers }))
  expect(await turn.steer("change")).toBe("accepted")
  steer.mockResolvedValueOnce("revert_to_followup")
  expect(await turn.steer("late")).toBe("unavailable")
  expect(send).toHaveBeenCalledTimes(1)
  const { onDelta, local } = send.mock.calls[0][1]
  const tool = { type: "mcp", args: { providerIdentifier: "bridge", toolName: "echo", args: { x: 1 } } }
  onDelta({ update: { type: "text-delta", text: "checking" } })
  onDelta({ update: { type: "tool-call-started", callId: "call", toolCall: tool } })
  const approval = local.onMcpAuthRequest({ toolCallId: "call", serverName: "bridge" })
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type !== "approval") continue
    await turn.respond(event.id, { approved: true })
    expect(await approval).toEqual({ kind: "approved" })
    onDelta({ update: { type: "tool-call-completed", callId: "call", toolCall: { ...tool, result: { status: "success", value: { content: [] } } } } })
    const external = { ...tool, args: { ...tool.args, providerIdentifier: "other" }, result: { status: "success", value: { isError: true, content: [{ text: "Denied" }] } } }
    onDelta({ update: { type: "tool-call-completed", callId: "external", toolCall: external } })
    const usage = { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 1, reasoningTokens: 2 }
    onDelta({ update: { type: "turn-ended", usage } })
    onDelta({ update: { type: "text-delta", text: "done" } })
    onDelta({ update: { type: "turn-ended", usage } })
    wait.resolve({ status: "finished", result: "done" })
  }
  expect(events).toMatchObject([
    { type: "reasoning", text: "checking" }, { type: "text", phase: "commentary" },
    { type: "tool-start", name: "echo", input: { x: 1 } }, { type: "approval" }, { type: "decision", approved: true },
    { type: "tool-end", id: "call", name: "echo" },
    { type: "tool-start", name: "mcp__other__echo" }, { type: "tool-end", name: "mcp__other__echo", error: "Denied" },
    { type: "text", text: "done", phase: "final" },
    { type: "usage", scope: "turn", tokens: { inputTokens: 20, outputTokens: 8, cachedInputTokens: 6, cacheCreationTokens: 2, reasoningOutputTokens: 4 } },
    { type: "terminal", outcome: "completed", usage: { reasoningTokens: 4, usageStatus: "complete" } },
  ])
  expect(await turn.steer("after")).toBe("unavailable")
})

test("resumes raw IDs and closes the shared store after the final session", async () => {
  const { harness, resume, open, close, store, cancel } = fixture()
  const [first, second] = await Promise.all([harness.open("native-id"), harness.open()])
  onTestFinished(() => Promise.all([first.close(), second.close()]).then(() => {}))
  expect(first.resumed).toBe(true)
  expect(resume).toHaveBeenCalledWith("native-id", expect.objectContaining({ local: expect.objectContaining({ store }) }))
  expect(open).toHaveBeenCalledExactlyOnceWith({ workspaceRef: process.cwd() })
  const turn = await first.start({ text: "wait" })
  await turn.interrupt()
  expect((await collect(turn.events)).at(-1)).toMatchObject({ outcome: "aborted" })
  await first.close()
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(store.dispose).not.toHaveBeenCalled()
  await expect(stat(first.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
  await second.close()
  expect(store.dispose).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(2)
})

test("only replaces a missing agent and never retries a failed send", async () => {
  const { harness, create, resume, send, store } = fixture()
  resume.mockRejectedValueOnce(new Error("offline"))
  await expect(harness.open("native-id")).rejects.toThrow("offline")
  expect(create).not.toHaveBeenCalled()
  expect(store.dispose).toHaveBeenCalledOnce()
  resume.mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "AgentNotFoundError" }))
  const session = await harness.open("missing")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  send.mockRejectedValueOnce(new Error("send failed"))
  const turn = await session.start({ text: "hello" })
  expect(await collect(turn.events)).toMatchObject([{ type: "terminal", outcome: "failed", reason: "send failed" }])
  expect(send).toHaveBeenCalledOnce()
  expect(create).toHaveBeenCalledOnce()
})

test("cancels a run that arrives after the caller aborts during send", async () => {
  const { send, cancel, close, store, steer } = fixture()
  const controller = new AbortController()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof send>>>()
  send.mockReturnValueOnce(pending.promise)
  const session = await cursor({ environment: { CURSOR_API_KEY: "fixture" }, signal: controller.signal }).open()
  const turn = await session.start({ text: "wait" })
  controller.abort()
  const stopped = session.close()
  expect(close).not.toHaveBeenCalled()
  pending.resolve({ id: "run", cancel, steer, wait: async () => ({ status: "cancelled" }) })
  await stopped
  expect(await collect(turn.events)).toMatchObject([{ outcome: "aborted" }])
  expect(cancel).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(store.dispose).toHaveBeenCalledOnce()
})

test("waits for an in-flight workspace store dispose before reopening the same workspace", async () => {
  const { harness, open, store } = fixture()
  const disposeStarted = Promise.withResolvers<void>()
  const disposed = Promise.withResolvers<void>()
  store.dispose.mockImplementationOnce(() => {
    disposeStarted.resolve()
    return disposed.promise
  })
  const first = await harness.open()
  const closing = first.close()
  await disposeStarted.promise

  const secondPromise = harness.open()
  const thirdPromise = harness.open()
  await Promise.resolve()
  await Promise.resolve()
  try {
    expect(open).toHaveBeenCalledTimes(1)
  }
  finally {
    disposed.resolve()
    const [second, third] = await Promise.all([secondPromise, thirdPromise])
    await closing
    await Promise.all([second.close(), third.close()])
  }
  expect(open).toHaveBeenCalledTimes(2)
})
