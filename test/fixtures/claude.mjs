import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const send = value => console.log(JSON.stringify(value))
const log = value => appendFileSync(process.env.LOG, JSON.stringify(value) + "\n")
log({ args: process.argv.slice(2), gateway: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY })
const ask = (request_id, tool_name, input) => send({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_name, input } })
const assistant = (id, stop_reason, ...content) => send({ type: "assistant", message: { id, stop_reason, content } })
let original
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  log(frame)
  if (frame.type === "control_request") {
    if (process.argv.includes("missing")) {
      send({ type: "result", subtype: "error_during_execution", errors: ["No conversation found with session ID: missing"] })
      break
    }
    const scoped = process.env.ANTHROPIC_API_KEY === "scoped"
    const model = scoped ? { value: "sonnet", resolvedModel: "claude-sonnet-5-5" } : { value: "sonnet" }
    const limits = scoped ? {
      model_scoped: [{ display_name: "Sonnet", utilization: 100, resets_at: "2030-01-01T00:00:00Z" }],
      spend: { enabled: true, used: { currency: "USD", exponent: 2, amount_minor: 125 }, limit: { currency: "USD", exponent: 2, amount_minor: 500 } },
      extra_usage: { is_enabled: true, utilization: 99 },
    } : process.env.ANTHROPIC_API_KEY === "mixed" ? {
      spend: { enabled: true, used: { currency: "EUR", exponent: 2, amount_minor: 125 }, limit: { currency: "USD", exponent: 2, amount_minor: 500 } },
      extra_usage: { is_enabled: true, utilization: 90 },
    } : process.env.ANTHROPIC_API_KEY === "extra" ? {
      extra_usage: { is_enabled: true, used_credits: 75, monthly_limit: 100, utilization: 1 },
    } : {}
    const response = frame.request.subtype === "get_usage"
      ? { rate_limits: { ...limits, five_hour: { utilization: 35, resets_at: "2030-01-01T00:00:00Z" } } }
      : { models: [model], ...(process.env.ANTHROPIC_API_KEY === "legacy" ? {} : { mcp_servers_applied: true }) }
    send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response } })
    if (frame.request.subtype === "interrupt") send({ type: "result", subtype: "error", is_error: true })
  }
  if (frame.type === "user" && frame.message.content[0]?.text === "disconnect") {
    assistant("a", null, { type: "text", text: "Working" })
    process.stdin.destroy()
    break
  }
  if (frame.type === "user" && frame.message.content[0]?.text === "compact") {
    send({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded" })
    send({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 900, error_status: null, error: "unknown" })
    send({ type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "auto", pre_tokens: 180000, post_tokens: 20000, duration_ms: 42 } })
    send({ type: "result", subtype: "success" })
    continue
  }
  if (frame.type === "user" && ["structured", "structured prose"].includes(frame.message.content[0]?.text)) {
    if (frame.message.content[0].text === "structured prose") assistant("a", "end_turn", { type: "text", text: "Here it is." })
    send({ type: "result", subtype: "success", result: "", structured_output: { format: "short" } })
    continue
  }
  if (frame.type === "user" && frame.message.content[0]?.text === "check approvals") {
    ask("injected", "mcp__catalog__lookup", { query: "books" })
    continue
  }
  if (frame.response?.request_id === "injected") ask("unlisted", "mcp__catalog__delete", {})
  if (frame.response?.request_id === "unlisted") ask("external", "mcp__other__lookup", {})
  if (frame.response?.request_id === "external") ask("shell", "Bash", { command: "pwd" })
  if (frame.response?.request_id === "shell") send({ type: "result", subtype: "success" })
  if (frame.type === "user" && ["401", "429"].includes(frame.message.content[0]?.text)) {
    const status = Number(frame.message.content[0].text)
    if (status === 429) assistant("genuine", null, { type: "text", text: "Working" })
    const text = status === 401 ? "Invalid API key" : "Too many requests"
    const error = status === 401 ? "authentication_failed" : "rate_limit"
    send({ type: "assistant", error, message: { model: "<synthetic>", content: [{ type: "text", text }] } })
    send({ type: "result", is_error: true, subtype: "success", api_error_status: status, result: text })
    continue
  }
  if (frame.type === "user" && frame.message.content[0]?.text === "initial") {
    original = frame.uuid
    continue
  }
  if (original && frame.priority === "next") {
    for (const [uuid, text] of [[original, "Initial"], [frame.uuid, "Updated"]]) {
      assistant(uuid, "end_turn", { type: "text", text })
      send({ type: "result", subtype: "success", user_message_uuids: [uuid], result: text, usage: { input_tokens: 17, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 } })
    }
    continue
  }
  if (frame.type === "user" && frame.message.content[0]?.text === "tools") {
    const name = "mcp__catalog__lookup"
    const input = { query: "books" }
    assistant("a", "tool_use", { type: "tool_use", id: "tool", name, input })
    ask("local", name, input)
    continue
  }
  if (frame.response?.request_id === "local") {
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool", is_error: true, content: [{ type: "text", text: "Denied" }] }] } })
    assistant("b", "tool_use", { type: "tool_use", id: "other", name: "mcp__outside__lookup", input: {} })
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "other", content: "ok" }] } })
    send({ type: "result", subtype: "success" })
    continue
  }
  if (frame.type === "user" && !frame.priority) {
    send({ type: "stream_event", event: { delta: { type: "thinking_delta", thinking: "Maybe" } } })
    assistant("a", null, { type: "text", text: "Checking" })
    assistant("a", "tool_use", { type: "tool_use", id: "tool", name: "Bash", input: { command: "pwd" } })
  }
  if (frame.priority === "next") ask("req", "Bash", { command: "pwd" })
  if (frame.response?.request_id === "req") {
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "ok" }] } })
    ask("q", "AskUserQuestion", { questions: [{ question: "Where?" }] })
  }
  if (frame.response?.request_id === "q") {
    assistant("b", "end_turn", { type: "text", text: "Done" })
    send({ type: "result", subtype: "success", result: "Done", usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } })
  }
}
