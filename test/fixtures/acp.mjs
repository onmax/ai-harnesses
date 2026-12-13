import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const log = item => appendFileSync(process.env.LOG, JSON.stringify(item) + "\n")
const send = item => console.log(JSON.stringify({ jsonrpc: "2.0", ...item }))
const sessionId = "fixture"
const update = data => send({ method: "session/update", params: { sessionId, update: data } })
const text = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const scenario = process.env.SCENARIO
let promptId
let signedIn = false
log({ args: process.argv.slice(2), key: process.env.GEMINI_API_KEY, home: process.env.GEMINI_HOME, gateway: process.env.GOOGLE_GEMINI_BASE_URL })
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  const { id, method, params } = request
  log(request)
  const respond = result => send({ id, result })
  switch (method) {
    case "initialize":
      respond({
        protocolVersion: 1, _meta: { steering: { supported: scenario !== "load" } },
        agentCapabilities: {
          loadSession: true, sessionCapabilities: scenario === "load" ? {} : { resume: {} },
          promptCapabilities: { image: true }, mcpCapabilities: { http: scenario !== "stdio" },
          auth: { status: {} }, quota: {},
        },
        authMethods: [{ id: "key", name: "API key" }],
      })
      break
    case "auth/status": respond({ state: "authenticated" }); break
    case "quota/status": respond({ pools: [{ poolId: "test", meters: [{ meterId: "main", window: "PT5H", usedPercent: 35 }] }] }); break
    case "authenticate":
      signedIn = true
      respond({})
      break
    case "session/new":
    case "session/resume":
    case "session/load":
      if (params.sessionId && scenario.startsWith("gemini-")) {
        const details = scenario === "gemini-missing" ? 'Invalid session identifier "' + params.sessionId + '".\n  Searched for sessions under this project' : "Could not read the session file"
        send({ id, error: { code: -32603, message: "Internal error", data: { details } } })
        break
      }
      if (params.sessionId === "missing") {
        send({ id, error: { code: -32602, message: "Session not found" } })
        break
      }
      if (scenario === "auth" && !signedIn) {
        send({ id, error: { code: -32000, message: "Authentication required" } })
        break
      }
      if (method === "session/load") text("replayed")
      respond({ sessionId, configOptions: [{ id: "model", category: "model", type: "select", name: "Model", currentValue: "default", options: [{ value: "chosen", name: "Chosen" }] }] })
      break
    case "session/set_config_option":
      respond({ configOptions: [] })
      break
    case "session/prompt":
      promptId = id
      if (scenario === "crash") process.exit(1)
      if (scenario === "interrupt") break
      if (scenario === "steer") break
      if (scenario === "permission") {
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } })
        update({ sessionUpdate: "plan", entries: [{ content: "Edit", priority: "medium", status: "pending" }] })
        update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit", rawInput: { path: "file" } })
        send({ id: "approval", method: "session/request_permission", params: {
          sessionId, toolCall: { toolCallId: "t", title: "Edit", rawInput: { path: "file" } },
          options: [{ optionId: "always", kind: "allow_always", name: "Allow always" }, { optionId: "allow", kind: "allow_once", name: "Allow once" }],
        } })
        break
      }
      text("done")
      update({ sessionUpdate: "usage_update", used: 100, size: 1000 })
      respond({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 4, cachedReadTokens: 2, cachedWriteTokens: 1, thoughtTokens: 1, totalTokens: 14 } })
      break
    case "_session/steering":
      respond({ outcome: "injected" })
      text(params.prompt[0].text)
      send({ id: promptId, result: { stopReason: "end_turn" } })
      break
    case "session/cancel":
      send({ id: promptId, result: { stopReason: "cancelled" } })
      break
    default:
      if (id === "approval") {
        update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content: [{ type: "diff", path: "file", oldText: "old", newText: "new" }] })
        send({ id: "question", method: "elicitation/create", params: { sessionId, mode: "form", message: "Where?", requestedSchema: { type: "object", properties: { path: { type: "string" } } } } })
      }
      else if (id === "question") {
        text("done")
        send({ id: promptId, result: { stopReason: "end_turn" } })
      }
      else if (id !== undefined) send({ id, error: { code: -32601, message: "Unsupported " + method } })
  }
}
