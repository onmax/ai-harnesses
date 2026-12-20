import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const log = record => appendFileSync(process.env.LOG, JSON.stringify(record) + "\n")
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }))
let turnId
let sessionId
let initialized = false
const notify = (method, params) => send({ method, params: { sessionId, turnId, ...params } })
const tool = { itemId: "tool", kind: "toolCall", tool: "shell", args: '{"command":"pwd"}' }
const usage = { inputTokens: 7, outputTokens: 4, cachedTokens: 2, reasoningTokens: 1, cacheWriteTokens: 1 }
log({ cwd: process.cwd(), args: process.argv.slice(2), key: process.env.META_API_KEY, home: process.env.HOME })
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  const { id, method, params } = frame
  log(frame)
  const reply = result => send({ id, result: { commandId: params.commandId, ...result } })
  if (!method) continue
  if (method === "initialize") {
    reply({ schema: { version: 1, fingerprint: "fixture" }, grantedCapabilities: process.env.MCP === "no" ? [] : ["sessionMcp"] })
    continue
  }
  if (method === "initialized") {
    initialized = true
    continue
  }
  if (!initialized) process.exit(1)
  switch (method) {
    case "model/list":
      reply({ providerId: "meta", models: [{ providerId: "meta", modelId: "muse-test", displayLabel: "Test", isDefault: true }] })
      break
    case "session/resume":
    case "session/start":
      if (params.sessionId === "gone" || params.sessionId === "other") {
        send({ id, error: { code: -32000, message: "resume failed", data: { kind: params.sessionId === "gone" ? "sessionNotFound" : "denied" } } })
        break
      }
      sessionId = params.sessionId
      reply({ session: { sessionId, modelId: params.modelId ?? "old" } })
      break
    case "session/setModel":
    case "session/setApprovalMode":
      reply({})
      break
    case "turn/start":
      turnId = params.commandId
      if (params.displayText === "mismatch") {
        reply({ turnId: "different" })
        break
      }
      notify("turn/completed", { sessionId: "unrelated", terminal: "failed" })
      notify("turn/completed", { turnId: "previous", terminal: "failed" })
      notify("item/completed", { item: { itemId: "old", turnId: "different", kind: "agentMessage", text: "wrong", status: "completed", revision: 1 } })
      if (params.displayText === "wait") {
        reply({ turnId })
        break
      }
      notify("item/completed", { item: { itemId: "why", kind: "reasoning", summary: ["plan"], status: "completed", revision: 1 } })
      notify("item/started", { item: { ...tool, revision: 1, status: "inProgress" } })
      send({ method: "approval/request", id: 1, params: { sessionId, turnId } })
      notify("approval/requested", {
        approvalId: "permission", currentRequirementId: { approvalId: "permission", sourceIndex: 2 },
        toolName: "shell", rawArgs: tool.args, subject: { kind: "shell", command: "pwd" },
        availableChoices: [
          { choiceId: "session", scope: "session", decision: "approvedForSession" },
          { choiceId: "once", scope: "once", decision: "approved" },
          { choiceId: "stop", scope: "once", decision: "abort" },
        ],
      })
      reply({ turnId })
      break
    case "turn/steer":
      reply({ turnId: params.input[0].text === "stale" ? "old" : turnId })
      break
    case "approval/decide":
      reply({})
      if (params.choiceId === "stop") {
        notify("turn/completed", { terminal: "cancelled" })
        break
      }
      notify("item/completed", { item: { ...tool, revision: 2, status: "completed", visibleOutput: "cwd" } })
      notify("userInput/requested", { userInputId: "select", questions: [
        { id: "where", question: "Where?", selection: { mode: "multiple" }, options: [{ label: "here" }, { label: "there" }] },
      ] })
      break
    case "userInput/answer": {
      reply({})
      const item = { itemId: "msg", kind: "agentMessage", turnId }
      notify("item/started", { item: { ...item, revision: 1, status: "inProgress" } })
      notify("item/delta", { itemId: "msg", delta: "do" })
      notify("item/completed", { item: { ...item, revision: 2, status: "completed", text: "done" } })
      notify("item/updated", { item: { ...item, revision: 1, status: "inProgress", text: "stale" } })
      notify("session/tokenUsage", { promptTokens: 10, usage })
      notify("turn/completed", { terminal: "completed", usage })
      break
    }
    case "turn/interrupt":
      notify("turn/completed", { terminal: "cancelled" })
      reply({})
      break
    default:
      process.exit(2)
  }
}
