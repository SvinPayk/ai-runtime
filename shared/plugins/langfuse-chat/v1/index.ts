// @ts-nocheck
// OpenCode V1 port of the langfuse-chat plugin.
//
// V1 exposes classic plugin hooks (`config`, `tool`, `chat.*`,
// `tool.execute.*`, `event`) instead of the V2 runtime context. Registry and
// OTLP exporter are shared with the V2 plugin in the parent directory.
import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { createTraceExporter } from "../exporter"
import { createRegistry, registryID, registryLabel, registryRefreshMs } from "../registry"

type A2AAgent = { name: string; url: string; description: string }

function loadA2AAgents(): A2AAgent[] {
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

  const legacy: A2AAgent[] = []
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

const a2aDelegationCounts = new Map<string, number>()

function takeA2ADelegationSlot(sessionID: string | undefined, max: number): boolean {
  if (!sessionID) return true
  const used = a2aDelegationCounts.get(sessionID) ?? 0
  if (used >= max) return false
  a2aDelegationCounts.set(sessionID, used + 1)
  return true
}

const disabledTools = {
  bash: false,
  shell: false,
  edit: false,
  write: false,
  patch: false,
  read: false,
  glob: false,
  grep: false,
  list: false,
  webfetch: false,
  websearch: false,
  task: false,
  todowrite: false,
  todoread: false,
  question: false,
  doom_loop: false,
  skill: false,
  execute: false,
  plan_enter: false,
  plan_exit: false,
  external_directory: false,
}

const tenant =
  (process.env.OTEL_RESOURCE_ATTRIBUTES || "")
    .split(",")
    .map((item) => item.trim())
    .find((item) => item.startsWith("tenant="))
    ?.slice("tenant=".length) || "local-tenant"

const deploymentEnv = process.env.DEPLOY_ENV || process.env.NODE_ENV || "local"

type ToolSpan = {
  name: string
  arguments: string
  output: string
  error: boolean
  errorMessage?: string
  started: number
  ended: number
  toolCallId: string
}

type Meta = {
  promptName?: string
  promptLabel?: string
  promptVersion?: number
  skillName?: string
  skillLabel?: string
  skillVersion?: number
}

type Pending = {
  input: string
  model?: string
  agent?: string
  started: number
  toolSpans: ToolSpan[]
  meta: Meta
}

type AssistantState = {
  textParts: Map<string, string>
  toolCalls: { id: string; name: string; input: unknown }[]
  tokens?: { input?: number; output?: number; reasoning?: number }
  finish?: string
  error?: unknown
}

function randomHex(bytes: number) {
  return randomBytes(bytes).toString("hex")
}

function truncate(value: string, max: number) {
  return value.length > max ? value.slice(0, max) + `… [${value.length} chars]` : value
}

function attr(key: string, value: string | number) {
  return {
    key,
    value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value },
  }
}

function boolAttr(key: string, value: boolean) {
  return { key, value: { boolValue: value } }
}

function strArrayAttr(key: string, values: string[]) {
  return {
    key,
    value: { arrayValue: { values: values.map((item) => ({ stringValue: item })) } },
  }
}

function asText(value: unknown): string {
  if (value == null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join("\n")
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    if (typeof obj.text === "string") return obj.text
    if (obj.content !== undefined) return asText(obj.content)
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  const text = value.trim()
  if (!text) return value
  try {
    return JSON.parse(text)
  } catch {}
  const starts = [text.indexOf("{"), text.indexOf("[")].filter((index) => index >= 0)
  if (starts.length) {
    try {
      return JSON.parse(text.slice(Math.min(...starts)))
    } catch {}
  }
  return value
}

function hasToolError(content: string) {
  const parsed = parseMaybeJson(content)
  const isError = findKey(parsed, "isError")
  if (isError === true) return true
  const error = findKey(parsed, "error")
  if (error && typeof error !== "object" && error !== false && error !== "") return true
  const status = findKey(parsed, "status")
  if (typeof status === "string" && /error|failed|rejected/i.test(status)) return true
  return /permission\.rejected|Blocked by configuration policy|"error"\s*:/i.test(content)
}

function findKey(value: unknown, key: string, depth = 0): unknown {
  if (value == null || depth > 8) return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKey(item, key, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null) return obj[key]
    for (const child of Object.values(obj)) {
      const found = findKey(child, key, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function commonAttributes(
  sessionID: string,
  request: Pending,
  meta: Meta,
  traceName: string,
) {
  const agent = request.agent || "unknown"
  const model = request.model || "unknown"
  const promptLabel = meta.promptLabel || (meta.promptName ? "production" : undefined)
  const skillLabel = meta.skillLabel || (meta.skillName ? "production" : undefined)
  const promptRef = meta.promptName
    ? `${meta.promptName}@${meta.promptVersion ?? promptLabel ?? "unknown"}`
    : undefined
  const skillRef = meta.skillName
    ? `${meta.skillName}@${meta.skillVersion ?? skillLabel ?? "unknown"}`
    : undefined

  const tags = new Set<string>([
    `tenant:${tenant}`,
    `agent:${agent}`,
    `env:${deploymentEnv}`,
    `model:${model}`,
  ])
  if (promptRef) tags.add(`prompt:${promptRef}`)
  if (skillRef) tags.add(`skill:${skillRef}`)

  const attrs = [
    attr("session.id", sessionID),
    attr("langfuse.session.id", sessionID),
    attr("langfuse.user.id", tenant),
    attr("langfuse.trace.name", traceName),
    attr("langfuse.release", deploymentEnv),
    attr("langfuse.environment", deploymentEnv),
    attr("deployment.environment", deploymentEnv),
    attr("langfuse.trace.metadata.tenant", tenant),
    attr("langfuse.trace.metadata.agent", agent),
    attr("langfuse.trace.metadata.env", deploymentEnv),
    attr("langfuse.trace.metadata.model", model),
    strArrayAttr("langfuse.trace.tags", [...tags]),
  ]

  if (meta.promptName) attrs.push(attr("langfuse.trace.metadata.prompt_name", meta.promptName))
  if (meta.promptLabel) attrs.push(attr("langfuse.trace.metadata.prompt_label", meta.promptLabel))
  if (meta.promptVersion !== undefined)
    attrs.push(attr("langfuse.trace.metadata.prompt_version", meta.promptVersion))
  if (meta.skillName) attrs.push(attr("langfuse.trace.metadata.skill_name", meta.skillName))
  if (meta.skillLabel) attrs.push(attr("langfuse.trace.metadata.skill_label", meta.skillLabel))
  if (meta.skillVersion !== undefined)
    attrs.push(attr("langfuse.trace.metadata.skill_version", meta.skillVersion))

  const versionParts = [promptRef, skillRef].filter(Boolean)
  if (versionParts.length) attrs.push(attr("langfuse.version", versionParts.join("+")))

  return attrs
}

function toolAttributes(span: ToolSpan) {
  const attrs = [
    attr("langfuse.observation.type", "tool"),
    attr("langfuse.observation.input", span.arguments),
    attr("langfuse.observation.output", span.output),
    attr("langfuse.observation.metadata.tool_name", span.name),
    attr("langfuse.observation.metadata.tool_call_id", span.toolCallId),
    boolAttr("langfuse.observation.metadata.tool_error", span.error),
    attr(
      "langfuse.observation.metadata.duration_ms",
      Math.max(0, Math.round((span.ended - span.started) / 1_000_000)),
    ),
  ]
  if (span.error && span.errorMessage) {
    attrs.push(attr("langfuse.observation.metadata.tool_error_message", span.errorMessage))
  }
  return attrs
}

export default async function LangfuseChat(ctx) {
  const tag = process.env.LANGFUSE_DOMAIN_TAG
  if (!tag || !registryID.test(tag)) {
    throw new Error("Missing or invalid LANGFUSE_DOMAIN_TAG")
  }

  const lifetime = new AbortController()
  const sendSpans =
    process.env.LANGFUSE_TRACING_ENABLED === "false"
      ? undefined
      : createTraceExporter(lifetime.signal)
  const registry = createRegistry()

  let catalog = { agents: [], skills: [] }
  try {
    catalog = await registry.getCatalog(tag, [])
  } catch (error) {
    console.error(`[langfuse-registry] Initial catalog for ${tag} unavailable: ${error}`)
  }

  let profiles = new Map(catalog.agents.map((profile) => [profile.id, profile]))
  const sessions = new Map()
  const pending = new Map()
  const assistant = new Map()
  const sessionMeta = new Map()
  const openToolSpans = new Map()

  function skillCatalogText() {
    if (!catalog.skills.length) return undefined
    const skills = catalog.skills.map(({ name, description }) => ({ name, description }))
    return `Available Langfuse skills. Call registry_loadSkill with the exact name when a skill applies.\n${JSON.stringify(skills)}`
  }

  function finishTurn(sessionID: string, force = false) {
    const request = pending.get(sessionID)
    if (!request) return
    const state = assistant.get(sessionID)
    const text = state ? [...state.textParts.values()].join("") : ""
    if (!force && !text && !state?.error && !request.toolSpans.length) return

    pending.delete(sessionID)
    assistant.delete(sessionID)
    if (!sendSpans) return

    const meta = { ...(sessionMeta.get(sessionID) ?? {}) } as Meta
    const traceId = randomHex(16)
    const spanId = randomHex(8)
    const ended = Date.now() * 1_000_000
    const agent = request.agent || "unknown"
    const traceName = meta.promptName ? `${agent} / ${meta.promptName}` : agent
    const common = commonAttributes(sessionID, request, meta, traceName)
    const toolErrors = request.toolSpans.filter((span) => span.error).length
    const usage = state?.tokens ?? {}

    const chatAttributes = [
      ...common,
      attr("langfuse.observation.type", "generation"),
      attr("langfuse.observation.input", request.input),
      attr(
        "langfuse.observation.output",
        JSON.stringify({
          role: "assistant",
          content: text,
          ...(state?.toolCalls.length
            ? {
                tool_calls: state.toolCalls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
                })),
              }
            : {}),
          ...(state?.error ? { error: asText(state.error) } : {}),
        }),
      ),
      attr("langfuse.observation.model.name", request.model ?? process.env.LLM_MODEL_ID ?? "unknown"),
      attr("gen_ai.request.model", request.model ?? "unknown"),
      attr("gen_ai.response.finish_reasons", state?.finish ?? "stop"),
      attr("langfuse.observation.metadata.tool_call_count", request.toolSpans.length),
      attr("langfuse.observation.metadata.tool_error_count", toolErrors),
      attr(
        "langfuse.observation.metadata.tool_names",
        request.toolSpans.map((span) => span.name).join(",") || "",
      ),
      attr("langfuse.trace.metadata.tool_call_count", request.toolSpans.length),
      attr("langfuse.trace.metadata.tool_error_count", toolErrors),
    ]
    if (usage.input != null) chatAttributes.push(attr("gen_ai.usage.input_tokens", usage.input))
    if (usage.output != null) chatAttributes.push(attr("gen_ai.usage.output_tokens", usage.output))

    const spans: unknown[] = [
      {
        traceId,
        spanId,
        name: "ChatTurn",
        kind: 1,
        startTimeUnixNano: String(request.started),
        endTimeUnixNano: String(ended),
        attributes: chatAttributes,
        status: state?.error ? { code: 2, message: asText(state.error) } : { code: 1 },
      },
    ]

    for (const span of request.toolSpans) {
      spans.push({
        traceId,
        spanId: randomHex(8),
        parentSpanId: spanId,
        name: span.name,
        kind: 1,
        startTimeUnixNano: String(span.started),
        endTimeUnixNano: String(span.ended),
        attributes: [...common, ...toolAttributes(span)],
        status: span.error ? { code: 2, message: span.errorMessage || "tool error" } : { code: 1 },
      })
    }

    sendSpans({
      resourceSpans: [
        {
          resource: {
            attributes: [
              attr("service.name", "opencode-plugin"),
              attr("tenant", tenant),
              attr("deployment.environment", deploymentEnv),
            ],
          },
          scopeSpans: [{ scope: { name: "langfuse-chat" }, spans }],
        },
      ],
    })
  }

  function cleanupSession(sessionID: string) {
    sessions.delete(sessionID)
    pending.delete(sessionID)
    assistant.delete(sessionID)
    sessionMeta.delete(sessionID)
    a2aDelegationCounts.delete(sessionID)
    for (const key of [...openToolSpans.keys()]) {
      if (key.startsWith(`${sessionID}:`)) openToolSpans.delete(key)
    }
  }

  const refresh = setInterval(() => {
    void (async () => {
      try {
        const next = await registry.getCatalog(tag, catalog.agents)
        if (lifetime.signal.aborted) return
        catalog = next
        profiles = new Map(next.agents.map((profile) => [profile.id, profile]))
        for (const [sessionID, session] of sessions) {
          const profile = profiles.get(session.profile.id)
          if (profile) session.profile = profile
          session.skills = next.skills
        }
      } catch (error) {
        console.error(`[langfuse-registry] Refresh failed for ${tag}: ${error}`)
      }
    })()
  }, registryRefreshMs)
  refresh.unref()

  const a2aAgents = loadA2AAgents()
  const configuredMax = Number(process.env.A2A_MAX_DELEGATIONS)
  const a2aMaxDelegations =
    Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 8
  const configuredTimeout = Number(process.env.A2A_CALL_TIMEOUT_MS)
  const a2aTimeoutMs =
    Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 960_000

  return {
    dispose: async () => {
      clearInterval(refresh)
      lifetime.abort()
    },

    config: async (config) => {
      config.agent ??= {}
      for (const profile of profiles.values()) {
        if (config.agent[profile.id]) continue
        config.agent[profile.id] = {
          description: profile.description,
          mode: profile.mode === "all" ? "primary" : profile.mode,
          prompt: profile.prompt,
          maxSteps: profile.steps ?? 8,
          tools: {
            ...disabledTools,
            ...Object.fromEntries(profile.tools.map((name) => [name, true])),
          },
          permission: {
            edit: "deny",
            bash: "deny",
            shell: "deny",
            webfetch: "deny",
            external_directory: "deny",
          },
        }
      }
    },

    tool: {
      registry_loadSkill: tool({
        description:
          "Прочитай skill из каталога Langfuse этой сессии. Передай его точное имя и, при необходимости, путь к файлу из списка. По умолчанию — SKILL.md.",
        args: {
          name: tool.schema.string().optional(),
          path: tool.schema.string().optional(),
        },
        async execute(input, context) {
          const sessionID = context.sessionID
          let session = sessions.get(sessionID)
          const profile = profiles.get(context.agent)
          if (!session && profile) {
            session = { profile, skills: catalog.skills, loaded: new Map() }
            sessions.set(sessionID, session)
          }
          const skills = session?.skills ?? catalog.skills
          const skill = input.name
            ? skills.find((candidate) => candidate.name === input.name)
            : skills.length === 1
              ? skills[0]
              : undefined
          if (!session || !skill) {
            return {
              output: JSON.stringify({
                error: "Выбери skill из каталога этой сессии",
                skills: skills.map((item) => item.name),
              }),
            }
          }

          const filePath = input.path || "SKILL.md"
          let load = session.loaded.get(skill.name)
          if (!load) {
            load = registry.getSkill(skill.name, skill.version)
            session.loaded.set(skill.name, load)
          }
          try {
            const { name, version, files } = await load
            const file = files.find((candidate) => candidate.path === filePath)
            if (!file) {
              return { output: JSON.stringify({ error: "Неизвестный файл skill", path: filePath }) }
            }
            sessionMeta.set(sessionID, {
              ...(sessionMeta.get(sessionID) ?? {}),
              skillName: name,
              skillLabel: registryLabel,
              skillVersion: version,
            })
            return {
              output: JSON.stringify({
                name,
                version,
                label: registryLabel,
                path: filePath,
                content: file.content,
                ...(filePath === "SKILL.md"
                  ? { files: files.map((candidate) => candidate.path) }
                  : {}),
              }),
            }
          } catch (error) {
            session.loaded.delete(skill.name)
            return { output: JSON.stringify({ error: String(error) }) }
          }
        },
      }),
      ...(a2aAgents.length
        ? {
            a2a_call: tool({
              description: [
                "Отправь один вопрос доменному агенту по A2A и верни результат с ID задачи.",
                "Вызывай инструмент 0, 1 или несколько раз за запрос — только для агентов, чьи компетенции покрывают вопрос.",
                `Не более ${a2aMaxDelegations} делегирований за запрос.`,
                "Если ни один агент не подходит, не вызывай ни одного и ответь, что вопрос вне доступной области.",
                "",
                "Доступные агенты:",
                ...a2aAgents.map((agent) => `- ${agent.name}: ${agent.description || "доменный агент"}`),
              ].join("\n"),
              args: {
                domain: tool.schema.enum(a2aAgents.map((agent) => agent.name)),
                question: tool.schema.string().min(1).max(16000),
              },
              async execute(input, context) {
                const agent = a2aAgents.find((candidate) => candidate.name === input.domain)
                if (!agent) {
                  return {
                    output: JSON.stringify({
                      domain: input.domain,
                      state: "TASK_STATE_FAILED",
                      error: `Неизвестный домен; доступны: ${a2aAgents.map((item) => item.name).join(", ")}`,
                    }),
                  }
                }
                if (!takeA2ADelegationSlot(context?.sessionID, a2aMaxDelegations)) {
                  return {
                    output: JSON.stringify({
                      domain: input.domain,
                      state: "TASK_STATE_FAILED",
                      error: `Достигнут лимит делегирований (${a2aMaxDelegations})`,
                    }),
                  }
                }
                const token = process.env.A2A_BEARER_TOKEN ?? ""
                if (!token) {
                  return {
                    output: JSON.stringify({
                      domain: input.domain,
                      state: "TASK_STATE_FAILED",
                      error: "A2A_BEARER_TOKEN не настроен",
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
                      message: {
                        messageId: randomUUID(),
                        role: "ROLE_USER",
                        parts: [{ text: input.question }],
                      },
                      configuration: { blocking: true },
                    }),
                    redirect: "error",
                    signal: AbortSignal.timeout(a2aTimeoutMs),
                  })
                  if (!response.ok) throw new Error(`A2A HTTP ${response.status}`)
                  const { task } = await response.json()
                  const artifacts = task.artifacts ?? []
                  const answer = artifacts.find((artifact) => artifact.name === "response")
                    ?? artifacts.find((artifact) => artifact.name === "answer")
                  const parts = answer?.parts ?? artifacts.flatMap((artifact) => artifact.parts)
                  const text = parts.length > 0
                    ? parts.map((part) => part.text).filter(Boolean).join("\n")
                    : (task.status?.message?.parts ?? [])
                        .map((part) => part.text)
                        .filter(Boolean)
                        .join("\n")
                  return {
                    output: JSON.stringify({
                      domain: input.domain,
                      taskId: task.id,
                      state: task.status.state,
                      text,
                    }),
                  }
                } catch (error) {
                  return {
                    output: JSON.stringify({
                      domain: input.domain,
                      state: "TASK_STATE_FAILED",
                      error: String(error),
                    }),
                  }
                }
              },
            }),
          }
        : {}),
    },

    "chat.message": async (input, output) => {
      const profile = profiles.get(input.agent)
      if (!profile) return
      sessions.set(input.sessionID, { profile, skills: catalog.skills, loaded: new Map() })
      sessionMeta.set(input.sessionID, {
        promptName: profile.name,
        promptLabel: registryLabel,
        promptVersion: profile.version,
      })
      pending.set(input.sessionID, {
        input: JSON.stringify({ messages: [{ role: "user", parts: output.parts }] }),
        model: input.model
          ? `${input.model.providerID ?? "unknown"}/${input.model.modelID ?? input.model.id ?? "unknown"}`
          : undefined,
        agent: input.agent,
        started: Date.now() * 1_000_000,
        toolSpans: [],
        meta: {},
      })
      assistant.delete(input.sessionID)
    },

    "experimental.chat.messages.transform": async (input, output) => {
      let sessionID
      for (const message of output.messages ?? []) {
        if (message?.info?.sessionID) sessionID = message.info.sessionID
      }
      if (!sessionID) return
      const request = pending.get(sessionID)
      if (!request) return
      request.input = JSON.stringify({ messages: output.messages })
    },

    "experimental.chat.system.transform": async (input, output) => {
      const session = sessions.get(input.sessionID)
      const text = skillCatalogText()
      if (text && session?.profile.tools.includes("registry_loadSkill")) {
        output.system.push(text)
      }
    },

    "chat.params": async (input) => {
      const request = pending.get(input.sessionID)
      if (!request) return
      const model = input.model
      if (model) {
        request.model = `${model.providerID ?? input.provider?.info?.id ?? "unknown"}/${
          model.id ?? model.modelID ?? "unknown"
        }`
      }
    },

    "tool.execute.before": async (input, output) => {
      openToolSpans.set(`${input.sessionID}:${input.callID}`, {
        name: input.tool,
        arguments: truncate(JSON.stringify(output.args ?? {}), 12_000),
        output: "",
        error: false,
        started: Date.now() * 1_000_000,
        ended: 0,
        toolCallId: input.callID,
      })
    },

    "tool.execute.after": async (input, output) => {
      const key = `${input.sessionID}:${input.callID}`
      const span = openToolSpans.get(key)
      if (!span) return
      openToolSpans.delete(key)
      span.arguments = truncate(JSON.stringify(input.args ?? {}), 12_000)
      span.output = truncate(asText(output.output), 12_000)
      span.error = hasToolError(span.output)
      if (span.error) span.errorMessage = truncate(span.output, 500)
      span.ended = Date.now() * 1_000_000
      const request = pending.get(input.sessionID)
      if (request) request.toolSpans.push(span)
    },

    event: async ({ event }) => {
      if (!event || typeof event !== "object") return
      if (event.type === "session.deleted") {
        cleanupSession(event.properties?.sessionID)
        return
      }
      if (event.type === "message.updated") {
        const info = event.properties?.info
        if (!info || info.role !== "assistant") return
        let state = assistant.get(info.sessionID)
        if (!state) {
          state = { textParts: new Map(), toolCalls: [] }
          assistant.set(info.sessionID, state)
        }
        if (info.tokens) state.tokens = info.tokens
        if (info.finish) state.finish = info.finish
        if (info.error) state.error = info.error
        const request = pending.get(info.sessionID)
        if (request && info.providerID && info.modelID) {
          request.model = `${info.providerID}/${info.modelID}`
        }
        return
      }
      if (event.type === "message.part.updated") {
        const part = event.properties?.part
        if (!part?.sessionID) return
        let state = assistant.get(part.sessionID)
        if (!state) {
          state = { textParts: new Map(), toolCalls: [] }
          assistant.set(part.sessionID, state)
        }
        if (part.type === "text") {
          const id = part.id ?? part.textID ?? "text"
          const delta = event.properties?.delta
          if (typeof delta === "string" && delta) {
            state.textParts.set(id, (state.textParts.get(id) ?? "") + delta)
          } else if (typeof part.text === "string") {
            const current = state.textParts.get(id) ?? ""
            if (part.text.length >= current.length) state.textParts.set(id, part.text)
          }
        } else if (part.type === "tool") {
          if (!state.toolCalls.some((call) => call.id === part.callID)) {
            state.toolCalls.push({
              id: part.callID,
              name: part.tool,
              input: part.state?.input,
            })
          }
        } else if (part.type === "step-finish") {
          if (part.tokens) state.tokens = part.tokens
          if (part.reason) state.finish = part.reason
        }
        return
      }
      if (event.type === "session.idle") {
        finishTurn(event.properties?.sessionID)
        return
      }
      if (event.type === "session.error") {
        const sessionID = event.properties?.sessionID
        if (!sessionID) return
        let state = assistant.get(sessionID)
        if (!state) {
          state = { textParts: new Map(), toolCalls: [] }
          assistant.set(sessionID, state)
        }
        state.error = event.properties?.error
        finishTurn(sessionID, true)
      }
    },
  }
}
