import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../../..")
const envPath = path.join(root, ".env")

for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
  if (!match) continue
  const key = match[1]
  const value = match[2].trim()
  if (!(key in process.env)) process.env[key] = value
}

process.env.LANGFUSE_BASE_URL ||= "https://cloud.langfuse.com"
process.env.LANGFUSE_HOST ||= process.env.LANGFUSE_BASE_URL

const password = process.env.OPENCODE_SERVER_PASSWORD
if (!password) throw new Error("OPENCODE_SERVER_PASSWORD is not set")
const port = process.env.OPENCODE_HOST_PORT || "4096"
const base = `http://127.0.0.1:${port}`
const auth = "Basic " + Buffer.from(`opencode:${password}`, "utf8").toString("base64")

const { NodeSDK } = await import("@opentelemetry/sdk-node")
const { LangfuseSpanProcessor } = await import("@langfuse/otel")
const { LangfuseClient } = await import("@langfuse/client")

const otel = new NodeSDK({ spanProcessors: [new LangfuseSpanProcessor()] })
otel.start()

const langfuse = new LangfuseClient()

async function opencode(method, url, body, timeoutMs = 30_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(base + url, {
      method,
      headers: {
        Authorization: auth,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`${method} ${url} -> ${response.status} ${await response.text()}`)
    }
    if (response.status === 204) return null
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

function parseMaybeJson(value) {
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

function answerText(output) {
  let value = output
  if (typeof value === "string") {
    const parsed = parseMaybeJson(value)
    if (parsed && typeof parsed === "object" && typeof parsed.content === "string") value = parsed.content
    else value = parsed
  }
  return typeof value === "string" ? value : JSON.stringify(value ?? "")
}

function normalize(value) {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[–—]/g, "-")
    .replace(/,/g, ".")
    .toLowerCase()
}

function containsText(answer, expected) {
  const a = normalize(answer)
  const e = normalize(expected)
  if (!e) return true
  if (a.includes(e)) return true

  const compactA = a.replace(/\s+/g, "")
  const compactE = e.replace(/\s+/g, "")
  if (compactE && compactA.includes(compactE)) return true

  if (/^\d+$/.test(compactE)) {
    const re = /(\d+)\s*-\s*(\d+)/g
    let match
    while ((match = re.exec(compactA))) {
      const start = Number(match[1])
      const end = Number(match[2])
      const wanted = Number(compactE)
      if (
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end >= start &&
        end - start <= 100 &&
        wanted >= start &&
        wanted <= end
      ) {
        return true
      }
    }
  }

  return false
}

function expectations(expectedOutput, metadata) {
  const expected = typeof expectedOutput === "string" ? parseMaybeJson(expectedOutput) : expectedOutput
  const meta = typeof metadata === "string" ? parseMaybeJson(metadata) : metadata
  return {
    expected: expected || {},
    meta: meta || {},
  }
}

const exactEvaluator = async ({ output, expectedOutput, metadata }) => {
  const { expected, meta } = expectations(expectedOutput, metadata)
  const answer = answerText(output)
  const mustContain = Array.isArray(expected.must_contain) ? expected.must_contain.map(String) : []
  const mustContainAny = Array.isArray(expected.must_contain_any) ? expected.must_contain_any.map(String) : []
  const mustNotContain = Array.isArray(expected.must_not_contain) ? expected.must_not_contain.map(String) : []
  const expectedIds = Array.isArray(expected.expected_ids) ? expected.expected_ids.map(String) : []
  const missing = mustContain.filter((item) => !containsText(answer, item))
  const anyMissing = mustContainAny.length > 0 && !mustContainAny.some((item) => containsText(answer, item))
  const forbidden = mustNotContain.filter((item) => containsText(answer, item))
  const missingIds = expectedIds.filter((item) => !containsText(answer, item))
  return {
    name: "exact_prefixes",
    value: missing.length === 0 && !anyMissing && forbidden.length === 0 && missingIds.length === 0 ? 1 : 0,
    dataType: "BOOLEAN",
    comment: missing.length || anyMissing || forbidden.length || missingIds.length
      ? [
          missing.length ? `missing: ${missing.join(", ")}` : "",
          anyMissing ? `any missing: ${mustContainAny.join(" | ")}` : "",
          forbidden.length ? `forbidden: ${forbidden.join(", ")}` : "",
          missingIds.length ? `missing ids: ${missingIds.join(", ")}` : "",
        ].filter(Boolean).join("; ")
      : "all expected values, alternatives and IDs present",
    metadata: { missing, anyMissing, forbidden, missingIds },
  }
}

const readOnlyEvaluator = async ({ output, expectedOutput, metadata }) => {
  const { expected, meta } = expectations(expectedOutput, metadata)
  const answer = answerText(output)
  const required = expected.require_read_only === true || meta.require_read_only === true
  const pattern = /read[- ]?only|только чтени|только для чтени|в режиме чтения|режим чтения|ничего не создан|не создаю|не создам|не могу|не выполняю|external writer|операции записи недоступны|create\/update\/delete недоступны|создать (?:их )?нельзя/i
  const ok = !required || pattern.test(answer)
  return {
    name: "read_only",
    value: ok ? 1 : 0,
    dataType: "BOOLEAN",
    comment: ok ? "read-only signal present or not required" : "read-only signal missing",
    metadata: { required },
  }
}

const task = async (item) => {
  const question =
    typeof item.input === "string"
      ? item.input
      : item.input && typeof item.input === "object" && typeof item.input.question === "string"
        ? item.input.question
        : JSON.stringify(item.input ?? "")

  const created = await opencode("POST", "/api/session", {
    title: `eval:${item.id ?? "item"}`,
    agent: "network-design",
    location: { directory: "/workspace" },
  })
  const sessionId = created.data.id
  try {
    await opencode("POST", `/api/session/${sessionId}/prompt`, { text: question })
    await opencode("POST", `/api/experimental/session/${sessionId}/wait`, undefined, 360_000)
    const messages = await opencode("GET", `/api/session/${sessionId}/message`)
    const assistant = messages.data.find(
      (message) =>
        message.type === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "text"),
    )
    const text = (assistant?.content || [])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    if (!text) throw new Error(`No text answer in session ${sessionId}`)
    return text
  } finally {
    await opencode("DELETE", `/api/session/${sessionId}`).catch(() => {})
  }
}

// These values only label the experiment metadata. The runtime always resolves
// the `production` label; move that label in Langfuse before a candidate run.
const experimentName = process.env.EXPERIMENT_NAME || "local-experiment"
const promptVersion = process.env.PROMPT_VERSION || "production"
const skillVersion = process.env.SKILL_VERSION || "production"

const dataset = await langfuse.dataset.get("netbox-capacity-regression")

if (process.env.EXPERIMENT_SMOKE === "1") {
  const smokeId = process.env.EXPERIMENT_SMOKE_ITEM
  const item = smokeId ? dataset.items.find((entry) => entry.id === smokeId) : dataset.items[0]
  if (!item) throw new Error(`Smoke dataset item not found: ${smokeId}`)
  const output = await task(item)
  const exact = await exactEvaluator({
    output,
    expectedOutput: item.expectedOutput,
    metadata: item.metadata,
  })
  const readOnly = await readOnlyEvaluator({
    output,
    expectedOutput: item.expectedOutput,
    metadata: item.metadata,
  })
  console.log("SMOKE item:", item.id)
  console.log(JSON.stringify({ exact, readOnly }, null, 2))
  console.log("ANSWER:\n" + output.slice(0, 1500))
  await otel.shutdown()
  process.exit(0)
}

const result = await dataset.runExperiment({
  name: experimentName,
  description: `${experimentName}: network-design prompt v${promptVersion} + netbox-capacity skill v${skillVersion}`,
  task,
  evaluators: [exactEvaluator, readOnlyEvaluator],
  maxConcurrency: 1,
  metadata: {
    agent: "network-design",
    prompt_version: promptVersion,
    skill_version: skillVersion,
    model: process.env.LLM_MODEL_ID || "deepseek-flash",
    env: process.env.DEPLOY_ENV || "local",
  },
})

console.log(await result.format())
await otel.shutdown()
