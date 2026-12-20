/**
 * ACP agents without HTTP MCP support can run this bridge on the same host as
 * the agent. Only the server environment carries the endpoint and bearer token.
 */
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import type { OpenOptions } from "./shared.js"

const bridge = String.raw`
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: process.env.MCP_AUTHORIZATION,
}
async function forward(line) {
  const request = JSON.parse(line)
  try {
    const response = await fetch(process.env.MCP_ENDPOINT, { method: "POST", headers, body: line, redirect: "error" })
    if (!response.ok) throw new Error("MCP HTTP " + response.status)
    const session = response.headers.get("mcp-session-id")
    if (session) headers["mcp-session-id"] = session
    if (response.status === 202 || !response.body) return
    const deliver = message => {
      if (request.method === "initialize" && message.result?.protocolVersion) headers["mcp-protocol-version"] = message.result.protocolVersion
      console.log(JSON.stringify(message))
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream")) return deliver(await response.json())
    const input = Readable.fromWeb(response.body.pipeThrough(new TextDecoderStream()))
    const data = []
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5))
        if (line === "" && data.length) {
          const payload = data.join("\n")
          data.length = 0
          if (payload) deliver(JSON.parse(payload))
        }
      }
    } finally { input.destroy() }
  } catch (error) {
    if (request.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error.message } }))
  }
}
for await (const line of createInterface({ input: process.stdin })) if (line.trim()) void forward(line)
`

export async function mcpServers(options: OpenOptions, http: boolean): Promise<McpServer[]> {
  const server = await options.mcp?.()
  if (!server) return []
  const { name = "tools", endpoint, authorizationHeader } = server
  if (http) return [{ type: "http", name, url: endpoint, headers: [{ name: "Authorization", value: authorizationHeader }] }]
  return [{
    name, command: "node", args: ["--input-type=module", "-e", bridge],
    env: [{ name: "MCP_ENDPOINT", value: endpoint }, { name: "MCP_AUTHORIZATION", value: authorizationHeader }],
  }]
}
