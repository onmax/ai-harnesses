import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { acp, claudeCode, codex, gemini, muse, opencode, pi } from "../src/index.js"

for (const [name, factory] of Object.entries({ codex, claudeCode, opencode, pi, muse, gemini })) {
  test(`${name} distinguishes a missing executable from a missing workspace`, async () => {
    const command = "missing-" + crypto.randomUUID()
    const environment = { PATH: process.cwd() }
    await expect(factory({ command, environment }).open()).rejects.toMatchObject({
      code: "ENOENT", path: command, message: expect.stringMatching(new RegExp(command + ".*PATH")),
    })
    const cwd = join(process.cwd(), command)
    await expect(factory({ cwd, command: process.execPath, environment }).open()).rejects.toMatchObject({
      code: "ENOENT", message: expect.stringMatching(/working directory.*create/i),
    })
  })
}

test("explains how to choose an ACP agent", async () => {
  await expect(acp().open()).rejects.toThrow(/pass.*command/i)
})

function fake(program: string) {
  return { command: process.execPath, args: ["-e", program, "--"], environment: {} }
}

function requiresAuth(init: object = {}) {
  return `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line)
      const reply = method === "initialize" ? { result: { protocolVersion: 1, agentCapabilities: {}, ...${JSON.stringify(init)} } }
        : { error: { code: -32000, message: "Authentication required", data: { detail: "login" } } }
      console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }))
    })
  `
}

test("preserves ACP errors when explaining how to sign in", async () => {
  const agent = gemini(fake(requiresAuth({
    authMethods: [{ id: "key", name: "API key", description: "Set EXAMPLE_KEY in the agent environment." }],
  })))
  await expect(agent.open()).rejects.toMatchObject({
    name: "RequestError", code: -32000, data: { detail: "login" }, message: expect.stringMatching(/sign in.*API key.*Set EXAMPLE_KEY/i),
  })
})

test.skipIf(process.platform === "win32")("names the ACP agent without suggesting login through npx or a protocol adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-test-"))
  const environment = { PATH: dir, HOME: dir }
  const install = (name: string, program: string) => writeFile(join(dir, name), `#!${process.execPath}\n${program}`, { mode: 0o700 })
  try {
    vi.stubGlobal("fetch", async () => Response.json({
      agents: [{ id: "example", distribution: { npx: { package: "example@1.2.3" } } }],
    }))
    const registry = acp({ settings: { agentId: "example" }, environment })
    await install("npx", requiresAuth())
    await expect(registry.open()).rejects.toThrow("Authentication required. Check the sign-in instructions for example in this workspace.")
    await install("npx", "process.exit(1)")
    await expect(registry.open()).rejects.toThrow(/^example disconnected during ACP startup\. Check .*arguments\.$/)
    await install("claude-agent-acp", requiresAuth())
    await expect(acp({ command: "claude-agent-acp", environment }).open()).rejects.toThrow(
      "Authentication required. Check the sign-in instructions for claude-agent-acp in this workspace.",
    )
  }
  finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

test("explains a command rejected by Pi RPC", async () => {
  const agent = pi(fake(`
    process.stdin.once("data", line => {
      const { id, type } = JSON.parse(line)
      console.log(JSON.stringify({ id, type: "response", command: type, success: false, error: "Unknown command: " + type }))
    })
  `))
  await expect(agent.open()).rejects.toThrow(/Unknown command: get_state.*Update Pi/)
})

test("explains an unsupported ACP version", async () => {
  await expect(acp(fake(`
    process.stdin.once("data", line => console.log(JSON.stringify({
      jsonrpc: "2.0", id: JSON.parse(line).id, result: { protocolVersion: 0, agentCapabilities: {} },
    })))
  `)).open()).rejects.toThrow(/update.*ACP/i)
})

test("gemini explains early exit with the configured launcher", async () => {
  await expect(gemini(fake("process.exit(1)")).open()).rejects.toThrow(/^gemini disconnected during ACP startup\. Check .*arguments\.$/)
})

test.each(Object.entries({ claudeCode, muse, pi, opencode }))("%s explains early exit", async (_name, factory) => {
  await expect(factory(fake("process.exit(1)")).open()).rejects.toThrow(/run .*terminal/i)
})

test.each(Object.entries({ claudeCode, opencode }))("%s cancels while the CLI is starting", async (_name, factory) => {
  let closing: Promise<void> | undefined
  const agent = factory({
    ...fake("process.stdin.resume()"),
    onConnect(connection) { closing = connection.close() },
  })
  await expect(agent.open()).rejects.toThrow(/closed/i)
  await closing
})

test.each(Object.entries({ claudeCode, muse }))("%s explains malformed JSON without losing the error type", async (_name, factory) => {
  const agent = factory(fake('console.log("{oops")'))
  await expect(agent.open()).rejects.toMatchObject({
    name: "SyntaxError", message: expect.stringMatching(/invalid JSON.*check/i),
  })
})

test("explains an unsupported Claude Code flag without including stderr", async () => {
  const agent = claudeCode(fake(`process.stderr.write("private output: unknown option '--await-"); setTimeout(() => console.error("initialize'"), 25)`))
  await expect(agent.open()).rejects.toThrow(/^Claude Code does not support --await-initialize\. Update Claude Code and retry\.$/)
})

test("Claude launch failure interrupts a stalled MCP factory", async () => {
  const agent = claudeCode({
    command: "missing-" + crypto.randomUUID(),
    mcp: () => new Promise<undefined>(() => {}),
  })
  await expect(agent.open()).rejects.toMatchObject({ code: "ENOENT", message: expect.stringMatching(/PATH/) })
})
