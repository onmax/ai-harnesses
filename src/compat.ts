/**
 * Optional bridge for hosts that already supply an embedded provider runtime.
 * The runtime stays in the host. This module imports only its protocol types.
 */
import type { Harness, Session } from "./index.js"
import type { createProviderRuntime, inspectProvider, ProviderInspection, ProviderRuntimeKind, ProviderRuntime, ProviderUserInputAnswers, ThreadId } from "@t3tools/provider-runtime"
import { subscribeToT3Events } from "./compat-events.js"

interface Launch {
  settings: Record<string, unknown>
  environment: Record<string, string | undefined>
  readCursor?: () => Promise<{ cursor: unknown } | undefined>
}

interface RuntimeAdapterOptions {
  provider: ProviderRuntimeKind
  createProviderRuntime: typeof createProviderRuntime
  inspectProvider: typeof inspectProvider
  nativeThreadId: (cursor: unknown) => string | undefined
  usage: "per-turn" | "cumulative-partitions"
}

export function createRuntimeAdapter({
  provider, usage, createProviderRuntime, inspectProvider, nativeThreadId,
}: RuntimeAdapterOptions): Harness<Launch, ProviderInspection> {
  return {
    inspect: options => inspectProvider({ provider, ...options }),
    async open({ settings, environment, readCursor, signal, onConnect, mcp, cursor: resumeCursor, threadId: id, ...options }) {
      const runtime = await createProviderRuntime({
        provider, environment, cwd: options.cwd,
        ...(readCursor ? { sessionStore: {
          async delete() {},
          get: async () => (await readCursor())?.cursor,
          async set() {},
        } } : {}),
        ...(Object.keys(settings).length ? { settings } : {}),
      })
      onConnect(runtime)
      signal?.throwIfAborted()
      const server = await mcp?.()
      signal?.throwIfAborted()
      const events = subscribeToT3Events(runtime.events)
      // SAFETY: The host supplies a transport thread ID or a non-empty generated UUID.
      const threadId = id as ThreadId
      const session = await runtime.startSession({ ...options, mcp: server, resumeCursor, threadId })
      const requested = nativeThreadId(resumeCursor)
      let cursor = session.resumeCursor
      const connection: Session = {
        id: session.threadId,
        resumed: resumeCursor !== undefined && (requested === undefined || requested === nativeThreadId(cursor)),
        get cursor() { return cursor },
        capabilities: { steer: true },
        cwd: session.cwd,
        createdAt: session.createdAt,
        model: session.model,
        attachmentsDirectory: runtime.attachmentsDirectory,
        async close() {
          try {
            if (signal?.aborted) await runtime.stopSession(session.threadId)
          }
          finally {
            await runtime.close()
          }
        },
        async start({ text, attachments }) {
          const turn = await runtime.sendTurn({ threadId, input: text, attachments })
          if (turn.resumeCursor !== undefined) cursor = turn.resumeCursor
          return {
            id: turn.turnId,
            events: events(threadId, turn.turnId, usage === "cumulative-partitions"),
            interrupt: () => runtime.interruptTurn(threadId, turn.turnId),
            async steer(input) {
              const result = await runtime.sendTurn({ threadId, input })
              if (result.turnId === turn.turnId) return "accepted"
              await runtime.interruptTurn(threadId, result.turnId).catch(() => undefined)
              return "unsupported"
            },
            async respond(requestId, response) {
              // SAFETY: An answer echoes the runtime request ID from the turn's event stream.
              const request = requestId as Parameters<ProviderRuntime["respondToRequest"]>[1]
              if ("approved" in response) return runtime.respondToRequest(threadId, request, response.approved ? "accept" : "decline")
              // SAFETY: The host passes the provider's opaque answer object back to the same runtime.
              return runtime.respondToUserInput(threadId, request, response.answers as ProviderUserInputAnswers)
            },
          }
        },
      }
      onConnect(connection)
      return connection
    },
  }
}
