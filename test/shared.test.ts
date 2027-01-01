import { expect, test } from "vitest"
import { newText } from "../src/shared.js"

test("newText matches slice around its limits and for any UTF-16 text", () => {
  const endings = ["", "a", "é🔔".repeat(10), "\ud800", "\udc00 after half a pair", "i".repeat(1023), "i".repeat(1024), "🔔".repeat(600)]
  for (const length of [0, 1, 16_383, 16_384, 16_385, 100_000]) {
    for (const ending of endings) {
      const value = "x".repeat(length) + ending
      expect(newText(value, length) === ending).toBe(true)
      expect(newText(value, 0) === value).toBe(true)
      expect(newText(value, value.length + 1)).toBe("")
    }
  }
})
