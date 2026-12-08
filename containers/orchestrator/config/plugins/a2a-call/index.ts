import { readFileSync } from "node:fs"

import { Plugin } from "@opencode/plugin"

type Agent = {
  name: string
  url: string
  description: string
}

const DEFAULT_MAX_DELEGATIONS = 8

// Delegation slots are tracked per OpenCode session so one task cannot fan out
// without bound as the registry grows.
const delegationCounts = new Map<string, number>()

function loadAgents(): Agent[] {
  const file = process.env.A2A_AGENTS_FILE || "/etc/opencode/agents.json"
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown
    if (Array.isArray(parsed)) {
      return (parsed as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item.name === "string" && typeof item.url === "string")
        .map((item) => ({
          name: item.name as string,
          url: item.url as string,
          description: typeof item.description === "string" ? item.description : "",
        }))
    }
  } catch {
    // Fall through to the legacy env-based registry.
  }

  const legacy: Agent[] = []
  if (process.env.A2A_IPAM_URL) {
    legacy.push({
      name: "ipam",
      url: process.env.A2A_IPAM_URL,
      description: "NetBox, инвентаризация, сайты и префиксы",
    })
  }
  if (process.env.A2A_ROUTING_URL) {
    legacy.push({
      name: "routing",
      url: process.env.A2A_ROUTING_URL,
      description: "RIPEstat, ASN, BGP и анонсы префиксов",
    })
  }
  return legacy
}

function takeDelegationSlot(sessionID: string | undefined, max: number): boolean {
  if (!sessionID) return true
  const used = delegationCounts.get(sessionID) ?? 0
  if (used >= max) return false
  delegationCounts.set(sessionID, used + 1)
  return true
}

export default Plugin.define({
  id: "a2a-call",
  async setup(ctx) {
    const agents = loadAgents()
    const peers = new Map(agents.map((agent) => [agent.name, agent]))
    const configuredMax = Number(process.env.A2A_MAX_DELEGATIONS)
    const maxDelegations =
      Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_MAX_DELEGATIONS
    const roster = agents
      .map((agent) => `- ${agent.name}: ${agent.description || "доменный агент"}`)
      .join("\n")

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "a2a_call",
        description: [
          "Отправь один вопрос доменному агенту по A2A и верни результат с ID задачи.",
          "Вызывай инструмент 0, 1 или несколько раз за запрос — только для агентов, чьи компетенции покрывают вопрос.",
          `Не более ${maxDelegations} делегирований за запрос.`,
          "Если ни один агент не подходит, не вызывай ни одного и ответь, что вопрос вне доступной области.",
          "",
          "Доступные агенты:",
          roster || "- (нет настроенных агентов)",
        ].join("\n"),
        input: {
          type: "object",
          properties: {
            domain: { type: "string", enum: agents.map((agent) => agent.name) },
            question: { type: "string", minLength: 1, maxLength: 16000 },
          },
          required: ["domain", "question"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input, context) {
          const { domain, question } = input as { domain: string; question: string }
          const agent = peers.get(domain)
          const token = process.env.A2A_BEARER_TOKEN
          const configuredTimeout = Number(process.env.A2A_CALL_TIMEOUT_MS)
          const timeoutMs =
            Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 960_000

          if (!agent) {
            return {
              content: JSON.stringify({
                domain,
                state: "TASK_STATE_FAILED",
                error: `Неизвестный домен; доступны: ${[...peers.keys()].join(", ")}`,
              }),
            }
          }
          if (!token) {
            return {
              content: JSON.stringify({
                domain,
                state: "TASK_STATE_FAILED",
                error: "A2A_BEARER_TOKEN не настроен",
              }),
            }
          }
          if (!takeDelegationSlot(context?.sessionID, maxDelegations)) {
            return {
              content: JSON.stringify({
                domain,
                state: "TASK_STATE_FAILED",
                error: `Достигнут лимит делегирований (${maxDelegations})`,
              }),
            }
          }

          try {
            const response = await fetch(new URL("/message:send", agent.url), {
              method: "POST",
              headers: {
                "Content-Type": "application/a2a+json",
                "A2A-Version": "1.0",
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: question }] },
                configuration: { blocking: true },
              }),
              redirect: "error",
              signal: AbortSignal.timeout(timeoutMs),
            })
            if (!response.ok) {
              const hint = response.status === 401 ? " (check A2A_BEARER_TOKEN)" : ""
              throw new Error(`A2A HTTP ${response.status}${hint}`)
            }
            const { task } = await response.json() as { task: {
              id: string
              status: { state: string; message?: { parts: { text?: string }[] } }
              artifacts?: { name?: string; parts: { text?: string }[] }[]
            } }
            const artifacts = task.artifacts ?? []
            const answer = artifacts.find((artifact) => artifact.name === "response")
              ?? artifacts.find((artifact) => artifact.name === "answer")
            const parts = answer?.parts ?? artifacts.flatMap((artifact) => artifact.parts)
            const text = parts.length > 0
              ? parts.map((part) => part.text).filter(Boolean).join("\n")
              : task.status.message?.parts.map((part) => part.text).filter(Boolean).join("\n") ?? ""
            return { content: JSON.stringify({ domain, taskId: task.id, state: task.status.state, text }) }
          } catch (error) {
            return { content: JSON.stringify({ domain, state: "TASK_STATE_FAILED", error: String(error) }) }
          }
        },
      })
    })
  },
})
