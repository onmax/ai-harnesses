import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
const log = record => appendFileSync(process.env.LOG, JSON.stringify(record) + "\n")
const send = frame => console.log(JSON.stringify(frame))
const ui = (method, id, fields) => send({ type: "extension_ui_request", id, method, ...fields })
let toolCall
let confirm
let server
if (args.includes("--extension")) {
  const extension = await import(args[args.indexOf("--extension") + 1])
  extension.default({
    on(name, handler) { if (name === "tool_call") toolCall = handler },
    registerMcpServer(name, config) { server = { name, ...config } },
  })
}
log({ args, cwd: process.cwd(), gateway: process.env.GATEWAY, server, home: process.env.HOME })
const tool = { toolCallId: "tool", toolName: "bash", args: { command: "pwd" } }
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  log(frame)
  const reply = data => send({ type: "response", command: frame.type, success: true, id: frame.id, data })
  switch (frame.type) {
    case "get_state":
      reply({ sessionFile: args.includes("--session") ? args[args.indexOf("--session") + 1] : "/saved/file.jsonl" })
      break
    case "get_available_models":
      reply({ models: [{ provider: "gateway", id: "org/model" }] })
      break
    case "clear_queue":
    case "set_model":
      reply()
      break
    case "prompt":
      if (frame.message === "disconnect") process.exit(1)
      if (frame.message === "reject") {
        send({ type: "response", command: "prompt", id: frame.id, success: false, error: "rejected" })
        break
      }
      reply({ disposition: "started" })
      if (frame.message === "wait") break
      send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "plan" } })
      send({ type: "tool_execution_start", ...tool })
      void toolCall({ toolName: "bash", input: tool.args }, {
        ui: { confirm(title, message) {
          ui("confirm", "approve", { title, message })
          return new Promise(resolve => { confirm = resolve })
        } },
      }).then(blocked => {
        send({ type: "tool_execution_end", ...tool, result: { content: [{ text: blocked ? "blocked" : "cwd" }] }, isError: !!blocked })
        ui("select", "choose", { title: "Where?", options: ["here", "there"] })
      })
      break
    case "extension_ui_response":
      if (frame.id === "approve") confirm(frame.confirmed)
      if (frame.id === "choose") {
        send({ type: "agent_end" })
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "do" } })
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "done" }], usage: { input: 5, cacheRead: 2, cacheWrite: 1, output: 4 } } })
        send({ type: "agent_settled" })
      }
      break
    case "steer":
      reply({ disposition: "queued" })
      break
    case "abort":
      send({ type: "agent_settled", aborted: true })
      reply()
      break
  }
}
