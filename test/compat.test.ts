import { expect, test, vi } from "vitest"
import type { ProviderRuntime } from "@t3tools/provider-runtime"
import { createRuntimeAdapter } from "../src/compat.ts"

test("bridges existing providers and rejects steering that starts a different turn", async () => {
  const threadId = "thread"
  const turnId = "active"
  const interruptTurn = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const runtime = {
    async *events() {
      yield { threadId, turnId: "old", type: "turn.completed", payload: { state: "completed" } }
      yield { threadId, turnId, type: "content.delta", payload: { streamKind: "assistant_text", delta: "Hi" } }
      yield { threadId, turnId, type: "turn.completed", payload: { state: "completed" } }
    },
    startSession: async () => ({ threadId }),
    sendTurn: vi.fn().mockResolvedValueOnce({ turnId, resumeCursor: "next" }).mockResolvedValueOnce({ turnId: "new" }),
    interruptTurn, close,
  }
  const adapter = createRuntimeAdapter({
    provider: "acp", usage: "per-turn", nativeThreadId: () => undefined,
    inspectProvider: vi.fn(),
    createProviderRuntime: async () => ({ ...runtime, events: runtime.events() }) as unknown as ProviderRuntime,
  })
  const session = await adapter.open({
    settings: { agentId: "gemini" }, environment: {}, cwd: process.cwd(), threadId,
    runtimeMode: "approval-required", onConnect() {},
  })
  const turn = await session.start({ text: "Hello" })
  expect(session.cursor).toBe("next")
  expect(await turn.steer("Follow up")).toBe("unsupported")
  expect(interruptTurn).toHaveBeenCalledWith(threadId, "new")
  const events = []
  for await (const event of turn.events) events.push(event)
  expect(events).toMatchObject([
    { type: "diagnostic" },
    { type: "text", text: "Hi" },
    { type: "terminal", outcome: "completed" },
  ])
  await session.close()
  expect(close).toHaveBeenCalledOnce()
})
