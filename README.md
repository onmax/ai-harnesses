# ai-harnesses

Run a coding agent, stream a turn and resume the conversation later. The
TypeScript package runs on Node.js 24.15 or later. It has no runtime dependencies.

## Run Codex

Install the Codex CLI, sign in and put `codex` on your PATH. The adapter speaks
the app-server protocol over stdin and stdout. It defaults to a read-only
sandbox with approval requests for untrusted operations.

```ts
import { codex } from "ai-harnesses"

const agent = codex({ cwd: process.cwd() })
const session = await agent.open()
try {
  const turn = await session.start({ text: "Summarize this repository." })
  for await (const event of turn.events) {
    if (event.type === "text") process.stdout.write(event.text)
    if (event.type === "approval") await turn.respond(event.id, { approved: false })
    if (event.type === "input") await turn.interrupt()
    if (event.type === "terminal" && event.outcome !== "completed") {
      throw new Error(event.reason ?? event.outcome)
    }
  }
  console.log("Save this cursor", session.cursor)
}
finally {
  await session.close()
}
```

Pass a saved cursor to `agent.open(cursor)` and check `session.resumed`. A missing
rollout starts a fresh thread. Other resume errors propagate to the caller.
Use `agent.inspect()` to check authentication, models and quota without starting
a conversation. Set `command`, `args` and `environment` to run a launcher. An
explicit environment replaces the inherited process environment.

## Host API

The low-level `nativeCodex` adapter implements `Harness`. Its `open` method takes
a host thread ID, working directory, permissions, optional Skill roots and an
optional factory for an HTTP MCP server. The host can register a close handle
through `onConnect` before startup finishes. The host stores cursors, controls
access to tools and accounts for usage. Codex reports per-response token counts
and cumulative totals. Never add cumulative totals together.

Read one turn at a time until its terminal event. Call `turn.steer(text)` to
send a follow-up to that turn. Only `accepted` indicates delivery. The
`steerAcp` helper implements the same rule for ACP clients that support
`_session/steering`.

The optional `ai-harnesses/compat` entry point adapts an embedded provider
runtime supplied by the host. Pass its `createProviderRuntime` and
`inspectProvider` functions to `createRuntimeAdapter` along with the provider,
usage mode and cursor reader. Hosts that use this bridge supply the
`@t3tools/provider-runtime` types. The main entry point runs independently.
Codex is the first native adapter. Other agents currently need a host runtime.

## Development

Run `corepack pnpm install --frozen-lockfile`, then `pnpm typecheck`,
`pnpm lint` and `pnpm test`. The tests use local processes and synthetic data.
`pnpm pack` builds an archive that can be installed in another project.
`node test/package.mjs <archive.tgz>` verifies the archive in an empty app.

## ACP compatibility

The probe used ACP v1 with `@agentclientprotocol/sdk` 2.15.0,
`@agentclientprotocol/codex-acp` 2.14.1 and
`@agentclientprotocol/claude-agent-acp` 0.117.1. It ran the adapters against
local stand-ins for the Codex app-server and Claude CLI.

Both adapters advertised resume support and reported 35% usage for a simulated
five-hour quota window. Both passed an inline PNG,
HTTP MCP headers and a stdio MCP command with arguments to the child process.
With `_meta.steering.idleBehavior` set to `promptRequired`,
`_session/steering` returned `promptRequired` while idle and `injected` during
a turn. Executable overrides passed launch arguments and gateway environment
variables through a local SSH stand-in. The probe did not contact a remote
host, gateway, account or model.

| Driver | Recommended transport | Evidence and remaining checks |
| --- | --- | --- |
| Codex | Native app-server | Two responses of 10 input and 4 output tokens each produced two context updates of 14 and one total of 28. Only the total carried cache and reasoning counts. Response identity was lost. Additional directories became writable roots. Keep private Skill roots and gateway headers in the native configuration. |
| Claude Code | Native Agent SDK for runs that need commentary | ACP delivered steering with `priority: "next"`, forwarded `--add-dir` and reported cache reads and writes. Two assistant messages had distinct IDs but no commentary or final phase. Verify phase handling, key rotation and history replay before switching. |
| Antigravity, Gemini, Kimi and generic ACP | Shared ACP SDK | Negotiate HTTP MCP and use the stdio bridge when needed. Preserve the Agent's Google gateway environment. These Drivers still need their own integration checks. |
