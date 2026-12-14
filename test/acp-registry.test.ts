import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import { acpLaunch } from "../src/acp-launch.js"

afterEach(() => { vi.unstubAllGlobals() })

const options = { settings: { source: "registry", agentId: "fixture" }, environment: { PATH: "fixture" } }

function registry(distribution: object) {
  const request = vi.fn(async (url: string | URL) => {
    if (String(url) === "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json") {
      return Response.json({ agents: [{ id: "fixture", distribution }] })
    }
    if (String(url) === "https://example.test/agent") return new Response("binary")
    throw new Error("Unexpected request")
  })
  vi.stubGlobal("fetch", request)
  return request
}

test("keeps registry arguments and environment with installed agents", async () => {
  registry({ npx: { package: "@example/agent@1.2.3", args: ["--acp"], env: { MODE: "test" } } })
  expect(await acpLaunch("acp", { ...options, command: "launcher" })).toMatchObject({
    command: "launcher", args: ["--acp"], environment: { MODE: "test", PATH: "fixture" },
  })
  expect(await acpLaunch("acp", options)).toMatchObject({ command: "npx", args: ["--yes", "@example/agent@1.2.3", "--acp"] })
  registry({ uvx: { package: "example-agent==1.0.0" } })
  expect(await acpLaunch("acp", options)).toMatchObject({ command: "uvx", args: ["example-agent@1.0.0"] })
  registry({ npx: { package: "example-agent@latest" } })
  await expect(acpLaunch("acp", options)).rejects.toThrow("exact version")
})

test("validates binary paths and checksums and reuses a complete install", async () => {
  const dir = await mkdtemp(join(tmpdir(), "registry-test-"))
  try {
    const launch = () => acpLaunch("acp", { ...options, environment: { XDG_CACHE_HOME: dir } })
    const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch
    const platform = process.platform === "win32" ? "windows" : process.platform
    const binary = (cmd: string, sha256: string) => registry({
      binary: { [platform + "-" + arch]: { cmd, sha256, archive: "https://example.test/agent" } },
    })
    binary("../outside", "invalid")
    await expect(launch()).rejects.toThrow("Invalid ACP binary")
    binary("./agent", "0".repeat(64))
    await expect(launch()).rejects.toThrow("checksum")
    const request = binary("./agent", createHash("sha256").update("binary").digest("hex"))
    const { command } = await launch()
    expect(await readFile(command, "utf8")).toEqual("binary")
    expect((await launch()).command).toEqual(command)
    expect(request).toHaveBeenCalledTimes(3)
  }
  finally { await rm(dir, { recursive: true, force: true }) }
})
