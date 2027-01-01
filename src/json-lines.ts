/**
 * Read newline-delimited JSON. `node:readline` also ends a line at U+2028 and
 * U+2029, which JSON allows unescaped inside a string, so it cuts valid frames.
 * CR and LF each end a line. Empty lines, such as the one inside CRLF, are skipped.
 */
import type { Readable } from "node:stream"

export function jsonLines(input: Readable, onLine: (line: string) => void, onEnd: () => void) {
  let partial = ""
  function read(text: string) {
    const lines = text.split(/[\r\n]/)
    lines[0] = partial + lines[0]
    partial = lines.pop()!
    for (const line of lines) if (line) onLine(line)
  }
  input.setEncoding("utf8")
  input.on("data", read)
  input.once("end", () => {
    input.off("data", read)
    if (partial) onLine(partial)
    onEnd()
  })
}
