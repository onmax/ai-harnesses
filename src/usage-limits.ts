/**
 * Convert account snapshots into admission windows. A context window or
 * another product's quota cannot tell a host whether this agent can run.
 */
import { count, object, string, type HarnessInspection } from "./shared.js"

type Window = NonNullable<HarnessInspection["usageLimits"]>["windows"][number]
const week = 7 * 24 * 60
const month = 30 * 24 * 60

function percent(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.min(100, value))
}

function reset(value: unknown) {
  const ms = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : 0
  if (ms > 0) return new Date(ms).toJSON() ?? undefined
}

export function codexWindows(limits: Record<string, unknown> | undefined) {
  const snapshot = object(object(limits?.rateLimitsByLimitId).codex ?? limits?.rateLimits)
  const windows: Window[] = []
  if (snapshot.limitId && snapshot.limitId !== "codex") return windows
  const monthly = snapshot.planType === "go" || snapshot.planType === "free"
  for (const id of ["primary", "secondary"]) {
    const entry = object(snapshot[id])
    const usedPercent = percent(entry.usedPercent)
    if (usedPercent === undefined) continue
    const minutes = count(entry.windowDurationMins) ?? (id === "secondary" ? week : monthly ? month : 300)
    const kind = minutes >= month ? "monthly" : minutes >= week ? "weekly" : "session"
    windows.push({
      id, kind, label: kind === "monthly" ? "Monthly" : kind === "weekly" ? "Weekly" : "Session",
      usedPercent, windowDurationMins: minutes, resetsAt: reset(entry.resetsAt),
    })
  }
  const credit = object(snapshot.individualLimit)
  const remaining = percent(credit.remainingPercent)
  if (remaining !== undefined) windows.push({
    id: "individual", kind: "monthly", label: "Monthly credit limit", usedPercent: 100 - remaining, resetsAt: reset(credit.resetsAt),
  })
  return windows
}

function ratio(used: unknown, limit: unknown) {
  if (typeof used === "number" && used >= 0 && typeof limit === "number" && limit > 0) return percent(used / limit * 100)
}

function monthlySpend(limits: Record<string, unknown>) {
  const spend = object(limits.spend)
  const used = object(spend.used)
  const limit = object(spend.limit)
  if (spend.enabled === true && string(used.currency)?.trim() && used.currency === limit.currency
    && count(used.exponent) !== undefined && used.exponent === limit.exponent) {
    const value = ratio(used.amount_minor, limit.amount_minor)
    if (value !== undefined) return value
  }
  const extra = object(limits.extra_usage)
  if (extra.is_enabled === true) return ratio(extra.used_credits, extra.monthly_limit) ?? percent(extra.utilization)
}

export function claudeWindows(usage: Record<string, unknown> | undefined) {
  const windows: Window[] = []
  if (usage?.rate_limits_available === false) return windows
  const limits = object(usage?.rate_limits)
  function add(id: string, label: string, entry: Record<string, unknown>, model?: string) {
    const usedPercent = percent(entry.utilization)
    if (usedPercent === undefined) return
    const session = id === "five_hour"
    windows.push({
      id, label, kind: session ? "session" : "weekly", ...(model && { model }), usedPercent,
      windowDurationMins: session ? 300 : week, resetsAt: reset(entry.resets_at),
    })
  }
  add("five_hour", "Session", object(limits.five_hour))
  add("seven_day", "Weekly", object(limits.seven_day))
  if (Array.isArray(limits.model_scoped)) for (const entry of limits.model_scoped) {
    const scoped = object(entry)
    const name = string(scoped.display_name)
    if (name) {
      const model = name.toLowerCase().replace(/[^a-z0-9]+/g, "_")
      add("seven_day_" + model, "Weekly · " + name, scoped, model)
    }
  }
  const usedPercent = monthlySpend(limits)
  if (usedPercent !== undefined) windows.push({ id: "monthly_spend", label: "Monthly spend", kind: "monthly", usedPercent })
  return windows
}
