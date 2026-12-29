import { join } from "node:path"
import { expect, test } from "vitest"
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

test("preserves ACP errors when explaining how to sign in", async () => {
  const agent = gemini(fake(`
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line)
      const reply = method === "initialize" ? { result: { protocolVersion: 1, agentCapabilities: {} } }
        : { error: { code: -32000, message: "Authentication required", data: { detail: "login" } } }
      console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }))
    })
  `))
  await expect(agent.open()).rejects.toMatchObject({
    name: "RequestError", code: -32000, data: { detail: "login" }, message: expect.stringMatching(/sign in/i),
  })
})

test("explains an unsupported ACP version", async () => {
  await expect(acp(fake(`
    process.stdin.once("data", line => console.log(JSON.stringify({
      jsonrpc: "2.0", id: JSON.parse(line).id, result: { protocolVersion: 0, agentCapabilities: {} },
    })))
  `)).open()).rejects.toThrow(/update.*ACP/i)
})

test.each(Object.entries({ gemini, claudeCode, muse, pi, opencode }))("%s explains early exit", async (_name, factory) => {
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
  const agent = claudeCode(fake(`console.error("private output: unknown option '--await-initialize'"); process.exit(1)`))
  await expect(agent.open()).rejects.toThrow(/^Claude Code does not support --await-initialize\. Update Claude Code and retry\.$/)
})
