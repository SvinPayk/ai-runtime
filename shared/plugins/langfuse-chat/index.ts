import { Plugin } from "@opencode/plugin"
import { randomBytes } from "node:crypto"
import { createTraceExporter } from "./exporter"
import { createRegistry, registryID, registryLabel, registryRefreshMs, type AgentProfile, type DomainCatalog } from "./registry"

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
  traceparent?: string
  toolSpans: ToolSpan[]
  meta: Meta
}

type ToolCall = { id: string; name: string; arguments: string }
type ToolResult = { id: string; content: string; error: boolean }
type ToolPair = { call: ToolCall; result?: ToolResult }

const pending = new Map<string, Pending>()
const sessionMeta = new Map<string, Meta>()
const seenToolCalls = new Map<string, Set<string>>()
const lastTurnEnd = new Map<string, number>()

const tenant =
  (process.env.OTEL_RESOURCE_ATTRIBUTES || "")
    .split(",")
    .map((item) => item.trim())
    .find((item) => item.startsWith("tenant="))
    ?.slice("tenant=".length) || "local-tenant"

const deploymentEnv = process.env.DEPLOY_ENV || process.env.NODE_ENV || "local"

function randomHex(bytes: number) {
  return randomBytes(bytes).toString("hex")
}

function traceIdFromTraceparent(value: string | undefined) {
  if (!value) return
  return /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}/.exec(value)?.[1]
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
  if (Array.isArray(value)) {
    return value.map((item) => asText(item)).filter(Boolean).join("\n")
  }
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

function extractToolPairs(messages: unknown): Map<string, ToolPair> {
  const calls = new Map<string, ToolCall>()
  const results = new Map<string, ToolResult>()

  const addResult = (id: string, content: unknown) => {
    const text = asText(content)
    results.set(id, {
      id,
      content: text,
      error: hasToolError(text),
    })
  }

  if (!Array.isArray(messages)) return new Map()

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const message = raw as Record<string, unknown>

    const toolCalls = message.tool_calls
    if (Array.isArray(toolCalls)) {
      for (const rawCall of toolCalls) {
        if (!rawCall || typeof rawCall !== "object") continue
        const call = rawCall as Record<string, unknown>
        const fn = (call.function ?? {}) as Record<string, unknown>
        const id = typeof call.id === "string" ? call.id : typeof call.tool_call_id === "string" ? call.tool_call_id : undefined
        const name = typeof fn.name === "string" ? fn.name : typeof call.name === "string" ? call.name : undefined
        const args = fn.arguments ?? call.arguments
        if (id && name) {
          calls.set(id, {
            id,
            name,
            arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
          })
        }
      }
    }

    const toolCallId =
      typeof message.tool_call_id === "string"
        ? message.tool_call_id
        : typeof message.toolCallId === "string"
          ? message.toolCallId
          : undefined
    if (message.role === "tool" || toolCallId) {
      if (toolCallId) addResult(toolCallId, message.content)
    }

    // OpenCode's internal message shape, in case a provider adapter exposes it.
    const parts = message.parts
    if (Array.isArray(parts)) {
      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue
        const part = rawPart as Record<string, unknown>
        if (part.type === "tool-call") {
          const id = typeof part.toolCallId === "string" ? part.toolCallId : undefined
          const name = typeof part.toolName === "string" ? part.toolName : undefined
          if (id && name) {
            calls.set(id, { id, name, arguments: JSON.stringify(part.input ?? {}) })
          }
        }
        if (part.type === "tool-result") {
          const id = typeof part.toolCallId === "string" ? part.toolCallId : undefined
          if (id) addResult(id, part.output)
        }
      }
    }
  }

  return new Map([...calls].map(([id, call]) => [id, { call, result: results.get(id) }]))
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

function updateMeta(sessionID: string, messages: unknown): Meta {
  const meta: Meta = { ...(sessionMeta.get(sessionID) ?? {}) }

  for (const { call, result } of extractToolPairs(messages).values()) {
    const args = parseMaybeJson(call.arguments)
    const parsedResult = result ? parseMaybeJson(result.content) : undefined
    const lower = call.name.toLowerCase()

    if ((lower.includes("getskill") || lower.includes("loadskill")) && !lower.includes("skillresource")) {
      const name = findKey(parsedResult, "name") ?? findKey(args, "name")
      const label = findKey(args, "label") ?? findKey(parsedResult, "label")
      const version = findKey(parsedResult, "version") ?? findKey(args, "version")
      if (typeof name === "string") meta.skillName = name
      if (typeof label === "string") meta.skillLabel = label
      if (typeof version === "number") meta.skillVersion = version
    }

    if ((lower === "skill" || lower.endsWith("_skill")) && !meta.skillName) {
      const id = findKey(args, "id") ?? findKey(args, "name")
      if (typeof id === "string") meta.skillName = id
    }
  }

  sessionMeta.set(sessionID, meta)
  return meta
}

function collectToolSpans(sessionID: string, messages: unknown, requestStart: number): ToolSpan[] {
  const seen = seenToolCalls.get(sessionID) ?? new Set<string>()
  const spans: ToolSpan[] = []
  const previousEnd = lastTurnEnd.get(sessionID)
  const started = previousEnd && previousEnd < requestStart ? previousEnd : requestStart - 1_000_000

  for (const [id, { call, result }] of extractToolPairs(messages)) {
    if (!result || seen.has(id)) continue
    seen.add(id)
    spans.push({
      name: call.name,
      arguments: truncate(call.arguments, 12_000),
      output: truncate(result.content, 12_000),
      error: result.error,
      errorMessage: result.error ? truncate(result.content, 500) : undefined,
      started,
      ended: requestStart,
      toolCallId: id,
    })
  }

  seenToolCalls.set(sessionID, seen)
  return spans
}

function parseResponse(raw: string) {
  try {
    const json = JSON.parse(raw)
    const choice = json.choices?.[0]
    if (choice?.message) {
      return {
        text: typeof choice.message.content === "string" ? choice.message.content : "",
        toolCalls: Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [],
        usage: json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined,
        finish: choice.finish_reason as string | undefined,
      }
    }
  } catch {}

  let text = ""
  const toolCalls: unknown[] = []
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined
  let finish: string | undefined

  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const json = JSON.parse(data)
      const choice = json.choices?.[0]
      if (typeof choice?.delta?.content === "string") text += choice.delta.content
      if (Array.isArray(choice?.delta?.tool_calls)) toolCalls.push(...choice.delta.tool_calls)
      if (choice?.finish_reason) finish = choice.finish_reason
      if (json.usage) usage = json.usage
    } catch {}
  }

  return { text, toolCalls, usage, finish }
}

function commonAttributes(sessionID: string, request: Pending, meta: Meta, traceName: string) {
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

  if (agent === "network-design") {
    const available = [
      {
        name: meta.skillName || "netbox-capacity",
        ...(meta.skillVersion !== undefined ? { version: meta.skillVersion } : {}),
      },
    ]
    attrs.push(attr("langfuse.observation.skills_available", JSON.stringify(available)))
  }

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
    attr("langfuse.observation.metadata.duration_ms", Math.max(0, Math.round((span.ended - span.started) / 1_000_000))),
  ]
  if (span.error && span.errorMessage) {
    attrs.push(attr("langfuse.observation.metadata.tool_error_message", span.errorMessage))
  }
  return attrs
}

export default Plugin.define({
  id: "langfuse-chat",
  async setup(ctx) {
    const tag = process.env.LANGFUSE_DOMAIN_TAG
    if (!tag || !registryID.test(tag)) throw new Error("Missing or invalid LANGFUSE_DOMAIN_TAG")
    const lifetime = new AbortController()
    const sendSpans = process.env.LANGFUSE_TRACING_ENABLED === "false" ? undefined : createTraceExporter(lifetime.signal)
    const registry = createRegistry()
    type Session = {
      profile: AgentProfile
      skills: DomainCatalog["skills"]
      loaded: Map<string, ReturnType<typeof registry.getSkill>>
    }
    const sessions = new Map<string, Session>()
    let catalog: DomainCatalog = { agents: [], skills: [] }
    try {
      catalog = await registry.getCatalog(tag, [])
    } catch (error) {
      console.error(`[langfuse-registry] Initial catalog for ${tag} unavailable: ${error}`)
    }
    let registered = new Map<string, AgentProfile>()

    await ctx.agent.transform((editor) => {
      const profiles = new Map<string, AgentProfile>()
      for (const profile of catalog.agents) {
        if (editor.get(profile.id)) {
          console.warn(`[langfuse-registry] Agent ID already in use: ${profile.id}`)
          continue
        }
        editor.update(profile.id, (agent) => {
          agent.description = profile.description
          agent.mode = profile.mode
          agent.steps = profile.steps
          agent.permissions = [
            { action: "*", resource: "*", effect: "deny" },
            ...profile.tools.map((action) => ({ action, resource: "*", effect: "allow" as const })),
          ]
        })
        profiles.set(profile.id, profile)
      }
      registered = profiles
    })

    await ctx.session.hook("context", (event) => {
      const profile = registered.get(event.agent)
      if (!profile) {
        for (const name of Object.keys(event.tools)) delete event.tools[name]
        throw new Error(`Agent ${event.agent} has no published Langfuse profile in ${tag}`)
      }
      let session = sessions.get(event.sessionID)
      if (session?.profile.id !== profile.id) {
        session = { profile, skills: catalog.skills, loaded: new Map() }
        sessions.set(event.sessionID, session)
      }

      event.system.push({ type: "text", text: session.profile.prompt })
      if (profile.tools.includes("registry_loadSkill") && session.skills.length) {
        const skills = session.skills.map(({ name, description }) => ({ name, description }))
        event.system.push({
          type: "text",
          text: `Available Langfuse skills. Call registry_loadSkill with the exact name when a skill applies.\n${JSON.stringify(skills)}`,
        })
      }
      sessionMeta.set(event.sessionID, {
        ...sessionMeta.get(event.sessionID),
        promptName: session.profile.name,
        promptLabel: registryLabel,
        promptVersion: session.profile.version,
      })
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "registry_loadSkill",
        description: "Прочитай skill из каталога Langfuse этой сессии. Передай его точное имя и, при необходимости, путь к файлу из списка. По умолчанию — SKILL.md.",
        input: {
          type: "object",
          properties: { name: { type: "string" }, path: { type: "string" } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const { name, path = "SKILL.md" } = input as { name?: string; path?: string }
          const session = sessions.get(context.sessionID)
          const skills = session?.skills ?? []
          const skill = name ? skills.find((candidate) => candidate.name === name) :
            skills.length === 1 ? skills[0] : undefined
          if (!session || !skill) {
            return { content: JSON.stringify({ error: "Выбери skill из каталога этой сессии", skills: skills.map((item) => item.name) }) }
          }
          let load = session.loaded.get(skill.name)
          if (!load) {
            load = registry.getSkill(skill.name, skill.version)
            session.loaded.set(skill.name, load)
          }
          try {
            const { name, version, files } = await load
            const file = files.find((candidate) => candidate.path === path)
            if (!file) return { content: JSON.stringify({ error: "Неизвестный файл skill", path }) }
            return { content: JSON.stringify({
              name, version, label: registryLabel, path, content: file.content,
              ...(path === "SKILL.md" ? { files: files.map((candidate) => candidate.path) } : {}),
            }) }
          } catch (error) {
            session.loaded.delete(skill.name)
            return { content: JSON.stringify({ error: String(error) }) }
          }
        },
      })
    })

    const resourceAttributes = [
      attr("service.name", "opencode-plugin"),
      attr("tenant", tenant),
      attr("deployment.environment", deploymentEnv),
    ]

    await ctx.session.hook("http.request", async (event) => {
      if (!sendSpans || event.kind !== "primary") return
      try {
        const body = await event.request.clone().json()
        const messages = body.messages ?? body.input ?? []
        const meta = updateMeta(event.sessionID, messages)
        const started = Date.now() * 1_000_000
        const model =
          (event as any).model && typeof (event as any).model === "object"
            ? `${(event as any).model.providerID ?? "unknown"}/${(event as any).model.id ?? body.model ?? "unknown"}`
            : typeof body.model === "string"
              ? body.model
              : undefined

        pending.set(event.sessionID, {
          input: JSON.stringify({ messages: body.messages ?? body.input ?? null }),
          model,
          agent: typeof (event as any).agent === "string" ? (event as any).agent : undefined,
          started,
          traceparent: event.request.headers.get("traceparent") ?? undefined,
          toolSpans: collectToolSpans(event.sessionID, messages, started),
          meta,
        })
      } catch (error) {
        console.error("[langfuse-chat] could not read request", error)
      }
    })

    await ctx.session.hook("http.response", (event) => {
      if (!sendSpans || event.kind !== "primary") return
      const request = pending.get(event.sessionID)
      if (!request) return
      pending.delete(event.sessionID)

      const response = event.response.clone()
      void (async () => {
        const raw = await response.text()
        const parsed = parseResponse(raw)
        const traceId = traceIdFromTraceparent(request.traceparent) ?? randomHex(16)
        const spanId = randomHex(8)
        const ended = Date.now() * 1_000_000
        const meta = { ...request.meta, ...(sessionMeta.get(event.sessionID) ?? {}) }
        const agent = request.agent || "unknown"
        const traceName = meta.promptName ? `${agent} / ${meta.promptName}` : agent
        const common = commonAttributes(event.sessionID, request, meta, traceName)
        const toolSpans = request.toolSpans ?? []
        const toolErrors = toolSpans.filter((span) => span.error).length

        const chatAttributes = [
          ...common,
          attr("langfuse.observation.type", "generation"),
          attr("langfuse.observation.input", request.input),
          attr("langfuse.observation.output", JSON.stringify({
            role: "assistant",
            content: parsed.text,
            ...(parsed.toolCalls.length ? { tool_calls: parsed.toolCalls } : {}),
          })),
          attr("langfuse.observation.model.name", request.model ?? process.env.LLM_MODEL_ID ?? "unknown"),
          attr("gen_ai.request.model", request.model ?? "unknown"),
          attr("gen_ai.response.finish_reasons", parsed.finish ?? "stop"),
          attr("langfuse.observation.metadata.tool_call_count", toolSpans.length),
          attr("langfuse.observation.metadata.tool_error_count", toolErrors),
          attr(
            "langfuse.observation.metadata.tool_names",
            toolSpans.map((span) => span.name).join(",") || "",
          ),
          attr("langfuse.trace.metadata.tool_call_count", toolSpans.length),
          attr("langfuse.trace.metadata.tool_error_count", toolErrors),
        ]
        if (parsed.usage?.prompt_tokens != null)
          chatAttributes.push(attr("gen_ai.usage.input_tokens", parsed.usage.prompt_tokens))
        if (parsed.usage?.completion_tokens != null)
          chatAttributes.push(attr("gen_ai.usage.output_tokens", parsed.usage.completion_tokens))

        const spans: unknown[] = [
          {
            traceId,
            spanId,
            name: "ChatTurn",
            kind: 1,
            startTimeUnixNano: String(request.started),
            endTimeUnixNano: String(ended),
            attributes: chatAttributes,
            status: { code: 1 },
          },
        ]

        for (const span of toolSpans) {
          spans.push({
            traceId,
            spanId: randomHex(8),
            parentSpanId: spanId,
            name: span.name,
            kind: 1,
            startTimeUnixNano: String(span.started),
            endTimeUnixNano: String(span.ended),
            attributes: [...common, ...toolAttributes(span)],
            status: span.error
              ? { code: 2, message: span.errorMessage || "tool error" }
              : { code: 1 },
          })
        }

        sendSpans({
          resourceSpans: [
            {
              resource: { attributes: resourceAttributes },
              scopeSpans: [
                {
                  scope: { name: "langfuse-chat" },
                  spans,
                },
              ],
            },
          ],
        })
        lastTurnEnd.set(event.sessionID, ended)
      })().catch((error) => console.error("[langfuse-chat] response export failed", error))
    })

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: lifetime.signal })) {
        const { sessionID } = event.data
        sessions.delete(sessionID)
        sessionMeta.delete(sessionID)
        pending.delete(sessionID)
        lastTurnEnd.delete(sessionID)
      }
    })().catch((error) => {
      if (!lifetime.signal.aborted) console.error("[langfuse-chat] event subscription failed", error)
    })
    let refreshing = false
    let applied = JSON.stringify(catalog.agents.map(({ name, version }) => [name, version]))
    const refresh = setInterval(() => {
      if (refreshing) return
      refreshing = true
      void (async () => {
        const next = await registry.getCatalog(tag, catalog.agents)
        if (lifetime.signal.aborted) return
        catalog = next
        const fingerprint = JSON.stringify(next.agents.map(({ name, version }) => [name, version]))
        if (fingerprint !== applied) {
          await ctx.agent.reload()
          applied = fingerprint
        }
      })().catch((error) => console.error(`[langfuse-registry] Refresh failed for ${tag}: ${error}`))
        .finally(() => { refreshing = false })
    }, registryRefreshMs)
    refresh.unref()
    return () => {
      clearInterval(refresh)
      lifetime.abort()
    }
  },
})
