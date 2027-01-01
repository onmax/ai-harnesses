import { stat, writeFile } from "node:fs/promises"
import { createServer, type ServerResponse } from "node:http"
import { join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { collect } from "./fixtures/events.js"
import { openCodeTurn } from "../src/opencode-turn.js"
import { opencode } from "../src/opencode.js"

async function fixture(v2: boolean, stallInterrupt = false) {
  const calls: { path: string, method?: string, body: unknown, connection?: string, port?: number, authorization?: string, directory: string | null }[] = []
  const prefix = v2 ? "/api" : ""
  const id = "ses_existing"
  const session = prefix + "/session/" + id
  const prompt = session + (v2 ? "/prompt" : "/prompt_async")
  const replies = new Map<string, unknown>([
    ["/api/info", v2 ? { version: "2.2.6", pid: 123 } : undefined],
    ["/global/health", { version: "1.19.6", healthy: true }],
    ["/provider", { connected: ["local"], all: [{ id: "local", models: { mock: {} } }] }],
    ["/api/model", { data: [{ providerID: "local", id: "mock" }] }],
    [prefix + "/session", v2 ? { data: { id } } : { id }],
    [session, v2 ? { data: { id, location: { directory: process.cwd() } } } : { id }],
  ])
  let stream: ServerResponse
  function send(type: string, data: object) {
    const message = JSON.stringify({ type, [v2 ? "data" : "properties"]: data })
    stream.write("event: message\r\ndata: " + message.slice(0, 5))
    stream.write(message.slice(5) + "\r\n\r\n")
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost")
    const path = url.pathname
    let body = ""
    for await (const chunk of req) body += chunk
    calls.push({
      path, method: req.method, body: body && JSON.parse(body), authorization: req.headers.authorization,
      directory: url.searchParams.get("directory"), connection: req.headers.connection, port: req.socket.remotePort,
    })
    if (path === prefix + "/event") {
      stream = res
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      return send("server.connected", {})
    }
    if (path === prompt) {
      if (!stream) return res.writeHead(409).end()
      if (body.includes("fail")) return res.writeHead(500).end()
      if (body.includes("denied reply")) send("permission.asked", { sessionID: id, id: "denied", [v2 ? "action" : "permission"]: "shell" })
      if (body.includes("disconnect")) {
        if (v2) send("session.text.delta", { sessionID: id, assistantMessageID: "m", ordinal: 1, delta: "Working" })
        else {
          send("message.updated", { info: { sessionID: id, id: "m", role: "assistant" } })
          send("message.part.delta", { sessionID: id, messageID: "m", partID: "p", field: "text", delta: "Working" })
        }
        stream.end()
      }
      if (body.includes("hi before role")) {
        send("message.part.updated", { part: { sessionID: id, messageID: "u1", id: "p", type: "text", text: "hi before role" } })
        stream.end()
      }
      if (body.includes("mixed lines")) {
        stream.write("id: 1\rdata: \r\r")
        stream.write('data:{"type":"session.idle",\rdata: "properties":{"sessionID":"' + id + '"}}\r\r')
        stream.end()
      }
      if (body.includes("compact")) {
        send("session.compacted", { sessionID: "ses_other" })
        send("session.compacted", { sessionID: id })
        send(v2 ? "session.execution.succeeded" : "session.idle", { sessionID: id })
      }
      if (body.includes("hello")) {
        send(v2 ? "session.execution.succeeded" : "session.idle", { sessionID: "ses_other" })
        if (v2) {
          send("session.tool.input.started", { sessionID: id, id: "tool", name: "shell" })
          send("session.tool.called", { sessionID: id, id: "tool", input: { command: "pwd" } })
        }
        else {
          send("message.updated", { info: { sessionID: id, id: "user", role: "user" } })
          send("message.part.updated", { part: { sessionID: id, messageID: "user", id: "u", type: "text", text: "hello" } })
          send("message.part.updated", { part: { sessionID: id, id: "tool", tool: "shell", type: "tool", state: { status: "running", input: { command: "pwd" } } } })
        }
        send("permission.asked", { sessionID: id, id: "per_1", [v2 ? "action" : "permission"]: "shell" })
      }
    }
    if (stallInterrupt && path === session + (v2 ? "/interrupt" : "/abort")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.write("{")
      return
    }
    if (path.endsWith("/permission/denied/reply")) return res.writeHead(500).end()
    if (path.endsWith("permission/per_1/reply")) {
      if (v2) {
        send("session.tool.success", { sessionID: id, id: "tool", content: [{ type: "text", text: "ok" }] })
        send("form.created", { form: { sessionID: id, id: "f", fields: [{ key: "place", type: "string", label: "Where?" }] } })
      }
      else {
        send("message.part.updated", { part: { sessionID: id, id: "tool", tool: "shell", type: "tool", state: { status: "completed", output: "ok" } } })
        send("question.asked", { sessionID: id, id: "q", questions: [{ header: "Place", question: "Where?" }] })
      }
    }
    if (path.endsWith("form/f/reply") || path === "/question/q/reply") {
      const tokens = { input: 5, output: 4, reasoning: 1, cache: { read: 3, write: 2 } }
      if (v2) {
        const part = { sessionID: id, assistantMessageID: "msg_1", ordinal: 1 }
        send("session.reasoning.delta", { ...part, delta: "thinking" })
        send("session.text.delta", { ...part, delta: "Yes" })
        send("session.text.ended", { ...part, text: "Yes!" })
        send("session.step.ended", { ...part, tokens })
        send("session.execution.succeeded", { sessionID: id })
      }
      else {
        const part = { sessionID: id, messageID: "msg_1", id: "p", type: "text" }
        send("message.part.updated", { part: { ...part, id: "r", type: "reasoning", text: "thinking" } })
        send("message.part.updated", { part: { ...part, text: "" } })
        send("message.part.delta", { sessionID: id, messageID: "msg_1", partID: "p", field: "text", delta: "Yes" })
        send("message.part.updated", { part: { ...part, text: "Yes!" } })
        send("message.updated", { info: { sessionID: id, id: "msg_1", role: "assistant", time: { completed: 1 }, tokens } })
        send("session.idle", { sessionID: id })
      }
    }
    if (path === "/api/info" && !v2) return res.writeHead(200, { "Content-Type": "text/html" }).end("<html>")
    if (path.endsWith("/missing")) return res.writeHead(404).end()
    if (!replies.has(path)) return res.writeHead(204).end()
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(replies.get(path)))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing server port")
  const serverUrl = "http://127.0.0.1:" + address.port
  const mcp = vi.fn(async () => ({ name: "bridge", endpoint: "http://localhost/tools", authorizationHeader: "Bearer fixture" }))
  const options = { model: "local/mock", settings: { serverUrl, serverPassword: "fixture" }, environment: { OPENCODE_SERVER_PASSWORD: "local" }, mcp }
  return { calls, id, session, prompt, options, agent: opencode(options), streamClosed: () => stream.destroyed }
}

test.each([false, true])("closes despite an unfinished interrupt response body (v2=%s)", async v2 => {
  const { agent, streamClosed } = await fixture(v2, true)
  const session = await agent.open()
  const turn = await session.start({ text: "wait" })
  await session.close()
  expect(await collect(turn.events)).toMatchObject([{ type: "terminal", outcome: "aborted" }])
  await expect.poll(streamClosed).toBe(true)
})

test.each([false, true])("closes the event stream when a permission reply fails (v2=%s)", async v2 => {
  const { agent, streamClosed } = await fixture(v2)
  const session = await agent.open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "denied reply" })
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: false })
  }
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "failed", reason: "OpenCode returned HTTP 500" })
  await expect.poll(streamClosed).toBe(true)
})

test.each([false, true])("reports context compaction of its own session (v2=%s)", async v2 => {
  const { agent } = await fixture(v2)
  const session = await agent.open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "compact" })
  expect(await collect(turn.events)).toMatchObject([{ type: "data", kind: "context-compaction" }, { type: "terminal", outcome: "completed" }])
})

test("receives a multiline OpenCode event after an empty event with carriage returns", async () => {
  const { agent } = await fixture(false)
  const session = await agent.open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "mixed lines" })
  expect(await collect(turn.events)).toMatchObject([{ type: "terminal", outcome: "completed" }])
})

test("isolates the HTML version probe from OpenCode 1 health checks on reopen", async () => {
  const { agent, calls } = await fixture(false)
  const session = await agent.open()
  await session.close()
  calls.length = 0
  const resumed = await agent.open(session.cursor)
  onTestFinished(() => resumed.close())
  expect(resumed.resumed).toBe(true)
  expect(calls[0]).toMatchObject({ path: "/api/info", connection: "close" })
  expect(calls[1].path).toBe("/global/health")
  expect(calls[1].port).not.toBe(calls[0].port)
  expect(calls.slice(1).some(call => call.connection === "close")).toBe(false)
})

test.each([false, true])("handles events before prompt admission, steering, requests and usage (v2=%s)", async v2 => {
  const { calls, id, session, prompt, options, agent } = await fixture(v2)
  expect(await agent.inspect()).toMatchObject({ status: "ready", models: [{ slug: "local/mock" }] })
  const opened = await agent.open("missing")
  onTestFinished(() => opened.close())
  expect(opened).toMatchObject({ cursor: id, resumed: false, capabilities: { steer: v2 } })
  expect(options.mcp).not.toHaveBeenCalled()
  await writeFile(join(opened.attachmentsDirectory, "a.png"), "image")
  const turn = await opened.start({ text: "hello", attachments: [{ id: "a", type: "image", name: "name.png", mimeType: "image/png", sizeBytes: 5 }] })
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") {
      expect(await turn.steer("correction")).toBe(v2 ? "accepted" : "unsupported")
      await turn.respond(event.id, { approved: true })
    }
    if (event.type === "input") await turn.respond(event.id, { answers: { [v2 ? "place" : "question-0-place"]: ["here"] } })
  }
  expect(events).toMatchObject([
    { type: "tool-start", name: "shell", input: { command: "pwd" } }, { type: "approval" }, { type: "decision", approved: true },
    { type: "tool-end", name: "shell" }, { type: "input" }, { type: "answered" }, { type: "reasoning", text: "thinking" },
    { type: "usage", tokens: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3, cacheCreationTokens: 2 } },
    { type: "text", phase: "final", text: "Yes!" }, { type: "terminal", outcome: "completed" },
  ])
  expect(await turn.steer("late")).toBe("unavailable")
  const uri = "data:image/png;base64,aW1hZ2U="
  expect(calls.filter(call => call.path === prompt).map(call => call.body)).toMatchObject(v2
    ? [{ files: [{ uri, name: "name.png" }] }, { text: "correction", delivery: "steer" }]
    : [{ model: { providerID: "local", modelID: "mock" }, parts: [{ text: "hello" }, { url: uri }] }])
  expect(calls.find(call => call.path.endsWith("permission/per_1/reply"))?.body).toEqual(v2 ? { decision: "once" } : { reply: "once" })
  expect(calls.at(-1)?.body).toEqual(v2 ? { answer: { place: "here" } } : { answers: [["here"]] })
  await opened.close()
  await expect(stat(opened.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
  const resumed = await agent.open(id)
  onTestFinished(() => resumed.close())
  expect(resumed.resumed).toBe(true)
  expect(calls).toContainEqual(expect.objectContaining({ path: session, method: "PATCH" }))
  const pending = await resumed.start({ text: "wait" })
  await pending.interrupt()
  expect(await collect(pending.events)).toMatchObject([{ type: "terminal", outcome: "aborted" }])
  expect(calls.at(-1)?.path).toBe(session + (v2 ? "/interrupt" : "/abort"))
  expect(calls.every(call => call.authorization === "Basic " + Buffer.from("opencode:fixture").toString("base64"))).toBe(true)
})

test.each([false, true])("launches a private server with MCP, custom argv and a private password (v2=%s)", async v2 => {
  const { calls, options, prompt } = await fixture(v2)
  const script = `
    if (process.env.MARK !== "fixture" || process.argv[1] !== "prefix" || process.argv[2] !== "serve") process.exit(1)
    if (!process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD !== process.env.OPENCODE_PASSWORD) process.exit(1)
    console.log("opencode server listening on " + process.env.URL)
    process.stdin.resume()
  `
  const opened = await opencode({
    ...options, settings: {}, command: process.execPath, args: ["-e", script, "prefix"],
    environment: { MARK: "fixture", URL: options.settings.serverUrl, OPENCODE_SERVER_PASSWORD: "private" },
  }).open()
  onTestFinished(() => opened.close())
  const mcp = calls.find(call => call.path === (v2 ? "/api/experimental/mcp/bridge" : "/mcp"))
  expect(mcp?.body).toMatchObject({ config: { url: "http://localhost/tools", headers: { Authorization: "Bearer fixture" } } })
  expect(mcp?.authorization).toBe("Basic " + Buffer.from("opencode:private").toString("base64"))
  await expect(opened.start({ text: "fail" })).rejects.toThrow("500")
  expect(calls.filter(call => call.path === prompt)).toHaveLength(1)
})

test("parses SSE frames when CRLF pairs split across stream chunks", async () => {
  const encoder = new TextEncoder()
  const parts = [
    "data: {\"type\":\"message.part.delta\",\r",
    "\ndata: \"properties\":{\"sessionID\":\"s1\",\"partID\":\"p1\",\"messageID\":\"m1\",\"field\":\"text\",\"delta\":\"ok\"}}\r",
    "\n\r",
    "\ndata: {\"type\":\"session.idle\",\"properties\":{\"sessionID\":\"s1\"}}\r\n\r\n",
  ]
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  const turn = openCodeTurn(
    { signal: new AbortController().signal, v2: false, external: undefined, prefix: "", subscribe: async () => stream, json: async () => ({}), close: async () => {} },
    "s1", undefined, "hi", [], true,
  )
  expect(await collect(turn.events)).toMatchObject([
    { type: "text", text: "ok", phase: "final" },
    { type: "terminal", outcome: "completed" },
  ])
})

test("reads an 8 MB event that arrives in 1 KB chunks without rescanning it", async () => {
  const output = "x".repeat(8 * 1024 * 1024)
  const part = { type: "tool", callID: "c1", tool: "read", sessionID: "s1", state: { status: "completed", output } }
  const bytes = new TextEncoder().encode([
    { type: "message.part.updated", properties: { sessionID: "s1", part } },
    { type: "session.idle", properties: { sessionID: "s1" } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""))
  let offset = 0
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, offset += 1024))
    },
  })
  const started = performance.now()
  const turn = openCodeTurn(
    { signal: new AbortController().signal, v2: false, external: undefined, prefix: "", subscribe: async () => stream, json: async () => ({}), close: async () => {} },
    "s1", undefined, "hi", [], true,
  )
  const events = await collect(turn.events)
  expect(events.map(event => event.type)).toEqual(["tool-start", "tool-end", "terminal"])
  expect(events[1]).toMatchObject({ output })
  // Rescanning took about 20 seconds here. One pass takes about 20 ms.
  expect(performance.now() - started).toBeLessThan(5000)
}, 60_000)

test.each([false, true])("keeps partial text when the event stream disconnects (v2=%s)", async v2 => {
  const { agent } = await fixture(v2)
  const session = await agent.open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "disconnect" })
  expect(await collect(turn.events)).toMatchObject([
    { type: "text", phase: "commentary", text: "Working" },
    { type: "terminal", outcome: "failed", reason: "OpenCode event stream disconnected" },
  ])
})

test("does not echo an unattributed OpenCode 1 prompt on disconnect", async () => {
  const { agent } = await fixture(false)
  const session = await agent.open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "hi before role" })
  expect(await collect(turn.events)).toMatchObject([
    { type: "terminal", outcome: "failed", reason: "OpenCode event stream disconnected" },
  ])
})

test("idle during an interrupt keeps assistant commentary and omits unattributed text", async () => {
  const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>()
  const writer = stream.writable.getWriter()
  const abort = Promise.withResolvers<void>()
  const turn = openCodeTurn({
    signal: new AbortController().signal, v2: false, external: undefined, prefix: "",
    subscribe: async () => stream.readable, close: async () => {},
    async json(path) {
      if (path.endsWith("/abort")) await abort.promise
      return {}
    },
  }, "s1", undefined, "hi", [], true)
  await turn.ready
  async function send(type: string, properties: object) {
    await writer.write(new TextEncoder().encode("data: " + JSON.stringify({ type, properties }) + "\n\n"))
  }
  await send("message.part.updated", { part: { sessionID: "s1", messageID: "u", id: "p", type: "text", text: "hi" } })
  await send("message.updated", { info: { sessionID: "s1", id: "m", role: "assistant" } })
  await send("message.part.delta", { sessionID: "s1", messageID: "m", partID: "a", field: "text", delta: "Working" })
  const interrupted = turn.interrupt()
  await send("session.idle", { sessionID: "s1" })
  const events = await collect(turn.events)
  abort.resolve()
  await interrupted
  expect(events).toMatchObject([
    { type: "text", phase: "commentary", text: "Working" },
    { type: "terminal", outcome: "aborted" },
  ])
})

test("late assistant attribution preserves pre-tool commentary", async () => {
  const frames = [
    { type: "message.part.delta", properties: { sessionID: "s", messageID: "m", partID: "p", field: "text", delta: "Working" } },
    { type: "message.part.updated", properties: { part: { sessionID: "s", id: "t", type: "tool", tool: "shell", state: { status: "running" } } } },
    { type: "message.updated", properties: { info: { sessionID: "s", id: "m", role: "assistant" } } },
    { type: "session.idle", properties: { sessionID: "s" } },
  ]
  const stream = new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("")).body!
  const turn = openCodeTurn(
    { signal: new AbortController().signal, v2: false, external: undefined, prefix: "", subscribe: async () => stream, json: async () => ({}), close: async () => {} },
    "s", undefined, "hi", [], true,
  )
  expect(await collect(turn.events)).toMatchObject([
    { type: "tool-start" },
    { type: "text", phase: "commentary", text: "Working" },
    { type: "terminal", outcome: "completed" },
  ])
})
