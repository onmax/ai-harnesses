import type { HarnessEvent } from "../../src/index.js"

export async function collect(events: AsyncIterable<HarnessEvent>) {
  const seen = []
  for await (const event of events) seen.push(event)
  return seen
}
