import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { attachments } from "../src/shared.js"

test("finds an attachment by its whole ID, also when another ID starts with it", async () => {
  const files = attachments()
  onTestFinished(() => files.close())
  const directory = await files.path
  const image = (id: string) => ({ id, type: "image" as const, name: id + ".png", mimeType: "image/png", sizeBytes: 5 })
  await writeFile(join(directory, "photo.detail.png"), "other")
  await expect(files.images([image("photo")])).rejects.toThrow("Missing attachment")
  await writeFile(join(directory, "photo.png"), "image")
  const images = await files.images([image("photo"), image("photo.detail")])
  expect(images.map(({ data }) => Buffer.from(data, "base64").toString())).toEqual(["image", "other"])
})
