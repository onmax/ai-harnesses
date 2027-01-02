import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { pi, type HarnessOptions } from "../src/index.js"
import { collect } from "./fixtures/events.js"

async function fixture(options: HarnessOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const agent = pi({
    ...options,
    cwd, command: process.execPath, args: [fileURLToPath(new URL("fixtures/pi.mjs", import.meta.url)), "--no-approve"],
    environment: { LOG, GATEWAY: "gateway" }, model: "gateway/org/model",
    mcp: async () => ({ name: "example", endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  return { agent, cwd, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

test("Pi shares only overlapping inspections of the same configured agent", async () => {
  const { agent, frames } = await fixture()
  const other = await fixture()
  const [first, second] = await Promise.all([agent.inspect(), agent.inspect(), other.agent.inspect()])
  expect(first).toEqual(second)
  expect(first.models).not.toBe(second.models)
  expect((await frames()).filter(frame => frame.type === "get_state")).toHaveLength(1)
  expect((await other.frames()).filter(frame => frame.type === "get_state")).toHaveLength(1)
  await agent.inspect()
  expect((await frames()).filter(frame => frame.type === "get_state")).toHaveLength(2)
})

test("Pi keeps session defaults when a caller forwards undefined options", async () => {
  const { agent } = await fixture({ onConnect: undefined, threadId: undefined })
  const session = await agent.open()
  onTestFinished(() => session.close())
  expect(session.id).toBeTruthy()
})

test("Pi streams through agent_end, passes images, steers and answers extension dialogs", async () => {
  const { agent, cwd, frames } = await fixture()
  const session = await agent.open()
  onTestFinished(() => session.close())
  expect(session.cursor).toBe("/saved/file.jsonl")
  const image = { type: "image" as const, id: "harness", name: "harness.png", mimeType: "image/png", sizeBytes: 5 }
  await expect(session.start({ text: "hello", attachments: [image] })).rejects.toThrow("Missing attachment")
  await writeFile(join(session.attachmentsDirectory, image.name), "image")
  const turn = await session.start({ text: "hello", attachments: [image] })
  const seen = []
  for await (const event of turn.events) {
    seen.push(event)
    if (event.type === "reasoning") expect(await turn.steer("more")).toBe("accepted")
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { choose: "here" } })
  }
  expect(seen.map(event => event.type)).toEqual(["reasoning", "tool-start", "approval", "decision", "tool-end", "input", "answered", "text", "text", "usage", "terminal"])
  expect(seen[4]).toMatchObject({ name: "bash", output: { content: [{ text: "cwd" }] } })
  expect(seen.filter(event => event.type === "text").map(event => event.text).join("")).toBe("done")
  expect(seen.at(-1)).toMatchObject({ outcome: "completed", usage: { inputTokens: 8, cachedInputTokens: 2, outputTokens: 4 } })
  expect(await turn.steer("late")).toBe("unavailable")
  const wire = await frames()
  expect(wire[0]).toEqual({
    args: ["--no-approve", "--mode", "rpc", "--extension", expect.any(String)], cwd, gateway: "gateway",
    server: { name: "example", url: "http://localhost/mcp", headers: { Authorization: "Bearer fixture" }, exposure: "direct" },
  })
  expect(wire[2]).toMatchObject({ type: "set_model", provider: "gateway", modelId: "org/model" })
  expect(wire[3].images).toEqual([{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }])
  expect(wire[4]).toMatchObject({ type: "steer", message: "more" })
  expect(wire[6]).toMatchObject({ id: "choose", value: "here" })
  await session.close()
  await expect(access(session.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
})

test("Pi inspects without a prompt, resumes the sessionFile and interrupts only the active turn", async () => {
  const { agent, frames } = await fixture()
  expect(await agent.inspect()).toMatchObject({ status: "ready", auth: { status: "authenticated" }, models: [{ slug: "gateway/org/model" }] })
  expect((await frames())[0].args).toContain("--no-session")
  const session = await agent.open("/previous/file.jsonl")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(true)
  const turn = await session.start({ text: "wait" })
  await expect(session.start({ text: "duplicate" })).rejects.toThrow("already running")
  expect(await turn.steer("waiting")).toBe("accepted")
  await turn.interrupt()
  expect((await frames()).slice(-2).map(frame => frame.type)).toEqual(["clear_queue", "abort"])
  expect(await collect(turn.events)).toMatchObject([{ outcome: "aborted" }])
  const next = await session.start({ text: "reject" })
  expect(await collect(next.events)).toMatchObject([{ outcome: "failed", reason: "rejected" }])
  const lost = await session.start({ text: "disconnect" })
  expect(await collect(lost.events)).toMatchObject([{ outcome: "failed" }])
  expect((await frames()).filter(frame => frame.type === "prompt")).toHaveLength(3)
})

test("Pi reports a missing CLI and closes a running session without another prompt", async () => {
  const { agent, cwd } = await fixture()
  expect(await pi({ command: join(cwd, "absent"), environment: {} }).inspect()).toMatchObject({ installed: false, status: "error" })
  const session = await agent.open()
  const turn = await session.start({ text: "wait" })
  await session.close()
  expect(await collect(turn.events)).toMatchObject([{ type: "terminal", outcome: "failed" }])
})
