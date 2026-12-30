import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { collect } from "./fixtures/events.js"
import { claudeCode } from "../src/index.js"

async function fixture(name?: string, preapprovedTools?: readonly string[], unattended = false) {
  const cwd = await mkdtemp(join(tmpdir(), "claude-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const agent = (key: string) => claudeCode({
    command: process.execPath, cwd, args: [fileURLToPath(new URL("fixtures/claude.mjs", import.meta.url)), "--add-dir", cwd],
    environment: { LOG, ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "https://gateway.invalid" },
    approvalPolicy: unattended ? "never" : undefined,
    runtimeMode: unattended ? "auto-accept-edits" : "approval-required",
    mcp: async () => ({ name, preapprovedTools, endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  return { agent, cwd, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

test("forwards the environment, gateway, MCP and images and steers a single Claude turn", async () => {
  const { agent, cwd, frames } = await fixture()
  const session = await agent("first").open()
  onTestFinished(() => session.close())
  await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
  const turn = await session.start({ text: "hello", attachments: [{ type: "image", id: "a", name: "old.png", mimeType: "image/png", sizeBytes: 5 }] })
  const seen = []
  for await (const event of turn.events) {
    seen.push(event)
    if (event.type === "text" && event.phase === "commentary") expect(await turn.steer("follow up")).toBe("accepted")
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { "Where?": ["here", "there"] } })
  }
  expect(seen.map(event => event.type)).toEqual(["reasoning", "text", "tool-start", "approval", "decision", "tool-end", "input", "answered", "text", "usage", "terminal"])
  expect(seen[8]).toMatchObject({ text: "Done", phase: "final" })
  expect(seen.at(-1)).toMatchObject({ outcome: "completed", usage: { inputTokens: 15, outputTokens: 4, cachedInputTokens: 2, cacheCreationTokens: 3 } })
  expect(await turn.steer("too late")).toBe("unavailable")
  const wire = await frames()
  expect(wire[0]).toMatchObject({ key: "first", gateway: "https://gateway.invalid", args: expect.arrayContaining(["--add-dir", cwd, "--session-id", session.cursor]) })
  expect(wire[1].request.mcpServers.tools.headers).toEqual({ Authorization: "Bearer fixture" })
  expect(wire[2].message.content[0].source).toEqual({ type: "base64", media_type: "image/png", data: "aW1hZ2U=" })
  expect(wire[3].priority).toEqual("next")
  expect(wire[5].response.response.updatedInput.answers).toEqual({ "Where?": "here, there" })
  await session.close()
  const next = await agent("second").open(session.cursor)
  onTestFinished(() => next.close())
  expect(next.resumed).toBe(true)
  expect((await frames())[6]).toMatchObject({ key: "second", args: expect.arrayContaining(["--resume", session.cursor]) })
  const pending = await next.start({ text: "hello" })
  const stopping = pending.interrupt()
  expect(await pending.steer("while stopping")).toBe("unavailable")
  await stopping
  const events = []
  for await (const event of pending.events) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "aborted" })
})

test("sends a PDF as a document and rejects other files", async () => {
  const { agent, frames } = await fixture()
  const session = await agent("first").open()
  onTestFinished(() => session.close())
  await writeFile(join(session.attachmentsDirectory, "a.pdf"), "pdf")
  const file = { type: "file" as const, id: "a", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 3 }
  await expect(session.start({ text: "hello", attachments: [{ ...file, mimeType: "text/csv" }] })).rejects.toThrow("does not accept this file type")
  const turn = await session.start({ text: "hello", attachments: [file] })
  await turn.interrupt()
  for await (const _ of turn.events);
  expect((await frames())[2].message.content[0]).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } })
})

test("fails when Claude Code does not report applying the MCP servers", async () => {
  const { agent } = await fixture()
  await expect(agent("legacy").open()).rejects.toThrow("Update Claude Code to 2.1.326 or newer")
})

test("reads CLI quota without sending a prompt", async () => {
  const { agent, frames } = await fixture()
  expect(await agent("fixture").inspect()).toMatchObject({ status: "ready", auth: { status: "authenticated" }, usageLimits: { windows: [{ usedPercent: 35 }] } })
  expect((await frames()).some(frame => frame.type === "user")).toBe(false)
})

test("uses a fresh session before sending input when the saved transcript has gone", async () => {
  const { agent, frames } = await fixture()
  const session = await agent("fixture").open("missing")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  expect(session.cursor).not.toBe("missing")
  expect((await frames()).filter(frame => frame.args).map(frame => frame.args.at(-1))).toEqual(["missing", session.cursor])
})

test("holds the original result until Claude answers the queued correction", async () => {
  const { agent } = await fixture()
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "initial" })
  expect(await turn.steer("correction")).toBe("accepted")
  const events = []
  for await (const event of turn.events) events.push(event)
  expect(events).toMatchObject([
    { type: "text", phase: "commentary", text: "Initial" },
    { type: "text", phase: "final", text: "Updated" },
    { type: "usage", tokens: { inputTokens: 50, outputTokens: 8, cachedInputTokens: 10, cacheCreationTokens: 6 } },
    { type: "terminal", outcome: "completed" },
  ])
})

test("keeps local MCP tools addressable and preserves other server namespaces and failure details", async () => {
  const { agent } = await fixture("catalog")
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "tools" })
  const seen = []
  for await (const event of turn.events) {
    seen.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
  }
  const input = { query: "books" }
  expect(seen).toMatchObject([
    { type: "tool-start", name: "lookup", input },
    { type: "approval", name: "lookup", input },
    { type: "decision", approved: true },
    { type: "tool-end", name: "lookup", input, error: "Denied", output: { content: [{ text: "Denied" }] } },
    { type: "tool-start", name: "mcp__outside__lookup" },
    { type: "tool-end", name: "mcp__outside__lookup", output: { content: "ok" } },
    { type: "terminal", outcome: "completed" },
  ])
})

test.each([false, true])("applies host permission only to listed tools on the injected server (unattended=%s)", async unattended => {
  const { agent, frames } = await fixture("catalog", ["lookup"], unattended)
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "check approvals" })
  const approvals = []
  for await (const event of turn.events) {
    if (event.type !== "approval") continue
    approvals.push(event.name)
    await turn.respond(event.id, { approved: false })
  }
  expect(approvals).toEqual(unattended ? [] : ["delete", "mcp__other__lookup", "Bash"])
  expect((await frames()).filter(frame => frame.type === "control_response").map(frame => frame.response.response)).toMatchObject([
    { behavior: "allow", updatedInput: { query: "books" } }, { behavior: "deny" }, { behavior: "deny" }, { behavior: "deny" },
  ])
})

test("keeps synthetic API errors out of assistant output and preserves genuine progress", async () => {
  const { agent } = await fixture()
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const events = []
  for (const text of ["401", "429"]) {
    const turn = await session.start({ text })
    for await (const event of turn.events) events.push(event)
  }
  expect(events).toMatchObject([
    { type: "terminal", outcome: "failed", reason: "HTTP 401 Invalid API key" },
    { type: "text", phase: "commentary", text: "Working" },
    { type: "terminal", outcome: "failed", reason: "HTTP 429 Too many requests" },
  ])
})

test("reports weekly model quotas, monthly spend and resolved Claude model IDs", async () => {
  const { agent } = await fixture()
  expect(await agent("scoped").inspect()).toMatchObject({
    models: [{ slug: "claude-sonnet-5-5", aliases: ["sonnet"] }],
    usageLimits: { windows: [
      { kind: "session", usedPercent: 35 },
      { id: "seven_day_sonnet", model: "sonnet", kind: "weekly", usedPercent: 100, resetsAt: "2030-01-01T00:00:00.000Z" },
      { id: "monthly_spend", kind: "monthly", usedPercent: 25 },
    ] },
  })
  const [session] = (await agent("scoped").inspect()).usageLimits!.windows
  expect(session).not.toHaveProperty("model")
  const extra = await agent("extra").inspect()
  expect(extra.models).toBeUndefined()
  expect(extra.usageLimits?.windows.at(-1)).toMatchObject({ id: "monthly_spend", kind: "monthly", usedPercent: 75 })
})

test("uses extra usage when the spend and limit have different currencies", async () => {
  const { agent } = await fixture()
  const inspection = await agent("mixed").inspect()
  expect(inspection.usageLimits?.windows.at(-1)).toMatchObject({ id: "monthly_spend", usedPercent: 90 })
})

test.each([
  ["structured", []],
  ["structured prose", [["commentary", "Here it is."]]],
])("returns the structured output as the final answer for %s", async (text, commentary) => {
  const { agent } = await fixture()
  const session = await agent("first").open()
  onTestFinished(() => session.close())
  const events = await collect((await session.start({ text })).events)
  expect(events.flatMap(event => event.type === "text" ? [[event.phase, event.text]] : [])).toEqual([...commentary, ["final", '{"format":"short"}']])
})

test("reports context compaction and API retries", async () => {
  const { agent } = await fixture()
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const events = []
  for await (const event of (await session.start({ text: "compact" })).events) events.push(event)
  expect(events).toMatchObject([
    { type: "warning", message: "Claude API request failed (HTTP 529). Retry 1 of 10 in 500 ms." },
    { type: "warning", message: "Claude API request failed (unknown). Retry 2 of 10 in 900 ms." },
    { type: "data", id: "boundary", kind: "context-compaction", value: { trigger: "auto", tokensBefore: 180000, tokensAfter: 20000, durationMs: 42 } },
    { type: "terminal", outcome: "completed" },
  ])
})

test("keeps partial text when Claude disconnects before the result", async () => {
  const { agent } = await fixture()
  const session = await agent("fixture").open()
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "disconnect" })
  expect(await collect(turn.events)).toMatchObject([
    { type: "text", phase: "commentary", text: "Working" },
    { type: "terminal", outcome: "failed", reason: expect.stringContaining("disconnected") },
  ])
})
