import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { text as readText } from "node:stream/consumers"
import { expect, onTestFinished, test } from "vitest"
import { mcpServers } from "../src/acp-mcp.js"
import { connectCodex } from "../src/codex-rpc.js"
import { claudeCode } from "../src/index.js"
import { jsonLines } from "../src/json-lines.js"
import { stdioRpc } from "../src/stdio-rpc.js"
import { collect } from "./fixtures/events.js"

const text = "before\u2028middle\u2029after é😀"

async function script(name: string, reply: string) {
  const cwd = await mkdtemp(join(tmpdir(), "json-lines-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  await writeFile(join(cwd, name), `
let input = ""
const send = frame => console.log(JSON.stringify(frame))
process.stdin.setEncoding("utf8").on("data", chunk => {
  const lines = (input += chunk).split("\\n")
  input = lines.pop()
  for (const line of lines) {
    const frame = JSON.parse(line)
    ${reply}
  }
})`)
  return cwd
}

// Answers each request with its own fields, in the reply shapes of Codex, Muse and Pi.
const echo = `
const data = frame.params ?? frame
send({ type: "response", id: frame.id, data, result: data })`

test("Codex replies keep U+2028 and U+2029", async () => {
  // "node app-server" runs this file.
  const cwd = await script("app-server", echo)
  const codex = connectCodex({ command: process.execPath, args: [], environment: {} }, cwd)
  onTestFinished(() => codex.close())
  expect(await codex.request("echo", { text })).toEqual({ text })
})

test.each(["pi", "muse"] as const)("%s replies keep U+2028 and U+2029", async provider => {
  const cwd = await script("echo.cjs", echo)
  const rpc = stdioRpc({ command: process.execPath, args: [join(cwd, "echo.cjs")], environment: {}, settings: {} }, provider, [])
  onTestFinished(() => rpc.close())
  expect(await rpc.request("echo", { text })).toMatchObject({ text })
})

test("Claude Code messages keep U+2028 and U+2029", async () => {
  const cwd = await script("claude.cjs", `
if (frame.type === "control_request") {
  send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } })
}
if (frame.type === "user") {
  send({ type: "assistant", message: { id: "a", content: frame.message.content } })
  send({ type: "result", subtype: "success", is_error: false })
}`)
  const session = await claudeCode({ cwd, command: process.execPath, args: [join(cwd, "claude.cjs")], environment: {} }).open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text })
  expect(await collect(turn.events)).toMatchObject([{ type: "text", text }, { type: "terminal", outcome: "completed" }])
})

test("the stdio MCP bridge keeps U+2028 and U+2029 in requests and replies", async () => {
  const bodies: string[] = []
  const server = createServer(async (request, response) => {
    const body = await readText(request)
    bodies.push(body)
    response.setHeader("content-type", "text/event-stream")
    response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text } })}\r\n\r\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const [bridge] = await mcpServers({
    cwd: "", threadId: "t", settings: {}, environment: {}, runtimeMode: "approval-required", onConnect() {},
    mcp: async () => ({ endpoint: `http://127.0.0.1:${address.port}/mcp`, authorizationHeader: "Bearer fixture" }),
  }, new AbortController().signal, false)
  if (!bridge || "type" in bridge) throw new Error("Expected a stdio server")
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { text } }
  const env = Object.fromEntries(bridge.env.map(({ name, value }) => [name, value]))
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, bridge.args, { env }, (error, stdout) => error ? reject(error) : resolve(stdout))
    onTestFinished(() => { child.kill() })
    child.stdin!.end(JSON.stringify(request) + "\n")
  })
  expect(bodies.map(body => JSON.parse(body))).toEqual([request])
  expect(JSON.parse(output)).toEqual({ jsonrpc: "2.0", id: 1, result: { text } })
})

test("lines survive any chunk boundary and a last line without a newline", async () => {
  const frames = [{ text }, {}, { text }]
  const bytes = Buffer.from(frames.map(frame => JSON.stringify(frame)).join("\r\n"))
  for (let size = 1; size <= bytes.length; size++) {
    const input = new PassThrough()
    const seen: unknown[] = []
    const ended = new Promise<void>(resolve => jsonLines(input, line => seen.push(JSON.parse(line)), resolve))
    for (let start = 0; start < bytes.length; start += size) input.write(bytes.subarray(start, start + size))
    input.end()
    await ended
    expect(seen).toEqual(frames)
  }
})

test("a lone CR ends a line at once, and CRLF split between chunks ends one line", async () => {
  const input = new PassThrough()
  const seen: string[] = []
  const ended = new Promise<void>(resolve => jsonLines(input, line => seen.push(line), resolve))
  const read = async (chunk: string) => {
    input.write(chunk)
    await new Promise(setImmediate)
    return seen.splice(0)
  }
  expect(await read("{\"id\":1}\r")).toEqual(["{\"id\":1}"])
  expect(await read("\n\r\n{\"id\":2}\r{\"id\":3}\n{\"id\"")).toEqual(["{\"id\":2}", "{\"id\":3}"])
  expect(await read(":4}\r\n")).toEqual(["{\"id\":4}"])
  input.end()
  await ended
  expect(seen).toEqual([])
  expect(input.listenerCount("data")).toBe(0)
})
