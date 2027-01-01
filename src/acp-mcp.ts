/**
 * ACP agents without HTTP MCP support can run this bridge on the same host as
 * the agent. Only the server environment carries the endpoint and bearer token.
 */
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import { startupMcp, type OpenOptions } from "./shared.js"

const bridge = String.raw`
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: process.env.MCP_AUTHORIZATION,
}
// node:readline also ends a line at U+2028 and U+2029, which JSON allows inside strings. Escape them first.
const text = stream => Readable.fromWeb(stream.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
  transform(chunk, output) { output.enqueue(chunk.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")) },
})))
async function forward(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
    return
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }))
    return
  }
  const expectsReply = request.id !== undefined && typeof request.method === "string"
  const validReply = message => {
    if (message?.jsonrpc !== "2.0" || message.id !== request.id || "method" in message) return false
    if ("error" in message) return !("result" in message) && Number.isInteger(message.error?.code) && typeof message.error?.message === "string"
    const result = message.result
    return result !== null && typeof result === "object" && !Array.isArray(result)
      && (request.method !== "tools/list" || Array.isArray(result.tools))
  }
  let answered = false
  try {
    const response = await fetch(process.env.MCP_ENDPOINT, { method: "POST", headers, body: line, redirect: "error" })
    const type = (response.headers.get("content-type") ?? "").toLowerCase()
    if (!response.ok) {
      if (type.includes("application/json")) {
        const body = await response.json().catch(() => null)
        if (expectsReply && validReply(body)) {
          console.log(JSON.stringify(body))
          return
        }
      } else {
        await response.body?.cancel().catch(() => {})
      }
      throw new Error("MCP HTTP " + response.status)
    }
    const session = response.headers.get("mcp-session-id")
    if (session) headers["mcp-session-id"] = session
    if (response.status === 202 || !response.body) return
    const deliver = message => {
      if (expectsReply && message.id === request.id && !message.method) {
        if (answered || !validReply(message)) return
        answered = true
      }
      if (request.method === "initialize" && message.result?.protocolVersion) headers["mcp-protocol-version"] = message.result.protocolVersion
      console.log(JSON.stringify(message))
    }
    const finish = () => {
      if (expectsReply && !answered) throw new Error("Incomplete JSON-RPC response")
    }
    if (!type.includes("text/event-stream")) {
      deliver(await response.json())
      return finish()
    }
    const input = text(response.body)
    const data = []
    const flush = () => {
      const payload = data.join("\n")
      data.length = 0
      if (payload) deliver(JSON.parse(payload))
    }
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5))
        if (line === "") flush()
      }
      flush()
      finish()
    } finally { input.destroy() }
  } catch (error) {
    if (expectsReply && !answered) console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }))
  }
}
for await (const line of createInterface({ input: text(Readable.toWeb(process.stdin)), crlfDelay: Infinity })) if (line.trim()) void forward(line)
`

export async function mcpServers(options: OpenOptions, signal: AbortSignal, http: boolean): Promise<McpServer[]> {
  const server = await startupMcp(options, signal)
  if (!server) return []
  const { name = "tools", endpoint, authorizationHeader } = server
  if (http) return [{ type: "http", name, url: endpoint, headers: [{ name: "Authorization", value: authorizationHeader }] }]
  return [{
    name, command: "node", args: ["--input-type=module", "-e", bridge],
    env: [{ name: "MCP_ENDPOINT", value: endpoint }, { name: "MCP_AUTHORIZATION", value: authorizationHeader }],
  }]
}
