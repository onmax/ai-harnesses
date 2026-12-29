/** Protocol-specific launch flags are kept separate from the host's launcher arguments. */
import { homedir } from "node:os"
import { join } from "node:path"
import { registryLaunch } from "./acp-registry.js"
import { string, type InspectOptions, type OpenOptions } from "./shared.js"

export type AcpProfile = "acp" | "gemini" | "kimi" | "antigravity" | "grok" | "kiro" | "fx"

export function unrestricted(options: OpenOptions) {
  return options.runtimeMode === "full-access" && options.approvalPolicy === undefined && options.sandboxPolicy === undefined
}

export async function acpLaunch(profile: AcpProfile, options: InspectOptions, full = false) {
  const { settings } = options
  const environment = { ...options.environment }
  const command = options.command ?? string(settings.commandPath) ?? string(settings.binaryPath)
  const method = string(settings.authMethodId)
  const args = [...options.args ?? []]
  function local(binary: string, flags: string[], auth = method) {
    return { name: profile === "acp" ? binary : profile, command: command ?? binary, environment, args: [...args, ...flags], auth }
  }
  switch (profile) {
    case "kiro": return local("kiro-cli", ["acp", "--agent-engine=v3", "--auth-method=cli"])
    case "fx": return local("fx", ["acp"])
    case "grok": {
      const flags = full ? ["agent", "--always-approve", "stdio"] : ["--permission-mode", "default", "agent", "stdio"]
      return local("grok", flags, method ?? (environment.XAI_API_KEY ? "xai.api_key" : "cached_token"))
    }
    case "antigravity": {
      const key = string(settings.apiKey)
      const auth = string(settings.authMethod) ?? method ?? (key || environment.GEMINI_API_KEY ? "gemini-api-key" : environment.GOOGLE_API_KEY ? "agent-platform" : "oauth-personal")
      if (key) environment[auth === "agent-platform" ? "GOOGLE_API_KEY" : "GEMINI_API_KEY"] = key
      if (string(settings.gcpProject)) environment.GOOGLE_CLOUD_PROJECT = string(settings.gcpProject)
      if (string(settings.gcpLocation)) environment.GOOGLE_CLOUD_LOCATION = string(settings.gcpLocation)
      environment.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
      environment.AGY_ACP_FORCE_FILE_STORAGE = "1"
      const home = environment.GEMINI_HOME ||= join(environment.HOME || homedir(), ".gemini")
      return local("agy", ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp"], auth)
    }
    case "gemini":
    case "kimi": {
      if (command || settings.source !== "registry") return local(profile, [profile === "gemini" ? "--acp" : "acp"])
      break
    }
    case "acp":
      if (settings.source === "local" || !settings.agentId) {
        if (!command) throw new Error("Pass command to acp() or set settings.agentId to a trusted ACP registry ID.")
        return local(command, Array.isArray(settings.commandArgs) ? settings.commandArgs.map(String) : [])
      }
  }
  const id = profile === "gemini" ? profile : profile === "kimi" ? "kimi-code" : String(settings.agentId)
  const resolved = await registryLaunch(id, options)
  return { ...resolved, name: id, auth: method, args: [...args, ...resolved.args] }
}
