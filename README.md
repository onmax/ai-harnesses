# ai-harnesses

Run a coding agent, stream a turn and resume the conversation later. The package
uses ESM and requires Node.js 24.15 or later. It installs the official Agent
Client Protocol SDK. Install the CLI for each agent you use, or install
`@cursor/sdk` alongside `ai-harnesses` for Cursor.

## Run Codex

Install the Codex CLI, sign in and put `codex` on your PATH. Codex defaults to a
read-only sandbox with approval requests for untrusted operations.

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

Pass a saved cursor to `agent.open(cursor)`. A missing conversation or a
provider without resume support can give you a new session. Check
`session.resumed` before deciding whether to replay history. Treat cursors as
opaque provider state and store them with the driver ID and workspace.

## Drivers

Import a factory for a standalone session or pass its ID to `getHarness(id)`
in a host. Each factory accepts a working directory, model, environment and
runtime mode. For CLI agents, `command` and `args` can select an executable or
launcher. An explicit `environment` replaces the inherited process environment.

| Factory | ID | Runtime and limits |
| --- | --- | --- |
| `codex` | `codex` | Native `codex app-server`. Reports model names, quota windows, response usage and cumulative totals. |
| `claudeCode` | `claude-code` | Claude Code CLI with stream JSON. Forwards images, PDF files, MCP and additional directories. Text can wait for a tool or result to determine its phase. |
| `opencode` | `opencode` | Starts a local OpenCode HTTP server or connects to `settings.serverUrl` with optional `settings.serverPassword`. Only a private server receives session MCP credentials. Steering requires API v2. Use a `provider/model` ID. |
| `cursor` | `cursor` | Optional in-process Cursor SDK and SQLite store. Requires `CURSOR_API_KEY`. Runs locally without a CLI launcher. |
| `pi` | `pi` | Pi RPC, with a temporary extension for permissions and HTTP MCP. The process needs access to the extension file. Use a `provider/model` ID. |
| `muse` | `muse` | Muse MSP v1 via `muse serve`. The workspace must exist locally. MCP requires the `sessionMcp` capability. |
| `antigravity` | `antigravity` | `agy acp`. Selects an auth method from the Google or Gemini environment, or from `settings.authMethod`. |
| `gemini` | `gemini` | `gemini --acp` or the Gemini ACP Registry entry. |
| `kimi` | `kimi` | `kimi acp` or the Kimi Code ACP Registry entry. |
| `grok` | `grok` | Grok agent over stdio. Uses `XAI_API_KEY` or a cached login. |
| `kiro` | `kiro` | Kiro CLI ACP with engine v3 and CLI authentication. |
| `fx` | `fx` | `fx acp` with profile MCP servers. |
| `acp` | `acp` | Any ACP v1 agent. Provide a local command or a registry agent ID. |

For a local ACP adapter use `acp({ command: "claude-agent-acp" })` or
`acp({ command: "codex-acp" })`. The native drivers preserve details that
these adapters can omit, such as Claude's commentary phase or Codex's
per-response token breakdown.

Registry selection can download and execute software. Use trusted agent IDs.
Set `settings: { source: "registry", agentId: "..." }` for generic ACP.
Gemini and Kimi supply their own IDs. Set `settings.distribution` to
`binary`, `npx` or `uvx` to select a distribution. Binary archives may
require `tar` or `unzip`. ACP sessions negotiate images, quota and resume.
For agents without HTTP MCP support, the bridge runs `node` on the agent
machine. The machine needs network access to the MCP endpoint.

## Sessions and turns

Use `agent.inspect()` to check availability, authentication, models and quota
where supported. A ready process can still have unknown authentication.
Run one turn at a time. Read `turn.events` until the terminal event, and handle
transport errors as well. Close the session in a `finally` block.

- Use the `phase` on text events to distinguish commentary from the final
  answer. Reasoning, tool starts and results, plans, diffs and tasks have
  separate events. Drivers emit only what the protocol supplies.
- Claude, Codex and OpenCode report a compacted context as a `data` event with
  the kind `context-compaction`. Claude also gives the trigger, the token counts
  before and after, and the duration. Claude API retries are `warning` events.
- Answer `approval` events with `turn.respond(id, { approved })` and `input`
  events with `turn.respond(id, { answers })`. Match the request ID.
- Call `turn.steer(text)` to send a correction to the active turn. Only
  `accepted` indicates delivery. Handle `unsupported` and `unavailable` in the
  host. ACP requires the advertised steering extension and asks the agent to
  return `promptRequired` when idle. Use `turn.interrupt()` to request cancellation.
- Read `usage.scope` before accounting for tokens. Turn totals replace earlier
  totals. Count each response once. Never add cumulative totals together.
  A context window update alone cannot establish billable usage.
- For an image, write the bytes to `session.attachmentsDirectory` as
  `<id>.png`, then supply `{ type: "image", id, name, mimeType, sizeBytes }`
  in `session.start({ text, attachments })`. Use a unique file-safe ID.
  Closing the session removes the temporary directory.
- Claude also accepts a PDF. Write `<id>.pdf` and use `type: "file"` with the
  MIME type `application/pdf`. Other harnesses reject `file` attachments.

## Host API

```ts
import { getHarness } from "ai-harnesses"

const driver = getHarness("claude-code")
const session = await driver.open({
  cwd: process.cwd(),
  threadId: "conversation-1",
  environment: process.env,
  settings: {},
  runtimeMode: "approval-required",
  onConnect(connection) {
    // Register connection.close() for cancellation during startup.
  },
})
await session.close()
```

The host owns admission, workspace setup, access policy, credentials, history,
attachment budgets, durable cursors and usage accounting. Use `signal` to
cancel startup. Provide an async `mcp` factory returning
`{ name, endpoint, authorizationHeader }` for an invocation-scoped HTTP
server. For Claude Code, set `preapprovedTools` on that server to the exact
names of tools whose approval the server handles. Other tools still use the
session policy. Use `skillRoots` for Codex, Claude Code, Pi and ACP. Claude and ACP
can expose these paths as additional workspace directories.

Choose `approval-required`, `auto-accept-edits` or `full-access` according to
your policy. Each agent enforces permissions through its own protocol.
Use an isolated workspace for untrusted code. For Codex, configure
`settings.homePath` and `settings.shadowHomePath` on the host driver to share
sessions, configuration and skills across profiles. Each profile keeps its
own credentials and model cache.

## Development

Run `corepack pnpm install --frozen-lockfile`, then `pnpm typecheck`,
`pnpm lint` and `pnpm test`. Tests use local processes and synthetic data.
`pnpm pack --pack-destination .cache` builds an archive.
`node test/package.mjs .cache/*.tgz` installs it in an empty app with a
fresh npm cache and checks the public API with and without the Cursor SDK.
