import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../../..")
const envPath = path.join(root, ".env")

for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
  if (!match) continue
  if (!(match[1] in process.env)) process.env[match[1]] = match[2].trim()
}

const publicKey = process.env.LANGFUSE_PUBLIC_KEY
const secretKey = process.env.LANGFUSE_SECRET_KEY
if (!publicKey || !secretKey) throw new Error("LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are required")
const base = (process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(/\/$/, "")
const auth = "Basic " + Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64")
const endpoint = `${base}/api/public/mcp`

async function api(pathname) {
  const response = await fetch(`${base}${pathname}`, {
    headers: { Authorization: auth, Accept: "application/json" },
  })
  if (!response.ok) throw new Error(`GET ${pathname}: ${response.status} ${await response.text()}`)
  return response.json()
}

const datasetName = "netbox-capacity-regression"
const evaluatorName = "netbox-capacity-exact"
const ruleName = "netbox-capacity-exact-experiments"

const datasets = await api("/api/public/v2/datasets?limit=100")
const dataset = (datasets.data || []).find((item) => item.name === datasetName)
if (!dataset) throw new Error(`Dataset not found: ${datasetName}`)

const evaluators = await api("/api/public/v2/evaluators?limit=100")
const evaluator = (evaluators.data || []).find((item) => item.name === evaluatorName)
if (!evaluator) throw new Error(`Evaluator not found: ${evaluatorName}`)

const headers = {
  Authorization: auth,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
}

function parseBody(text) {
  const data = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  return JSON.parse(data.length ? data[data.length - 1] : text)
}

let sessionId
async function callTool(name, args) {
  const sessionHeaders = sessionId ? { "mcp-session-id": sessionId } : {}
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, ...sessionHeaders },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  if (!response.ok) throw new Error(`${name}: ${response.status} ${await response.text()}`)
  const parsed = parseBody(await response.text())
  if (parsed.error) throw new Error(`${name}: ${JSON.stringify(parsed.error)}`)
  const content = parsed?.result?.content
  if (Array.isArray(content)) {
    const text = content.filter((item) => item?.type === "text").map((item) => item.text).join("\n")
    if (text) {
      try {
        return JSON.parse(text)
      } catch {
        return text
      }
    }
  }
  return parsed?.result
}

const init = await fetch(endpoint, {
  method: "POST",
  headers,
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "opencode-eval-rule", version: "1" },
    },
  }),
})
if (!init.ok) throw new Error(`initialize: ${init.status} ${await init.text()}`)
sessionId = init.headers.get("mcp-session-id") || undefined
if (sessionId) {
  await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, "mcp-session-id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  })
}

const existing = await callTool("listEvaluationRules", { page: 1, limit: 100 })
const rules = Array.isArray(existing?.data) ? existing.data : []
const found = rules.find((rule) => rule.name === ruleName)
if (found) {
  console.log("Evaluation rule already exists:", found.id)
  process.exit(0)
}

const rule = await callTool("createEvaluationRule", {
  name: ruleName,
  sampling: 1,
  enabled: true,
  evaluatorAssignments: [{ evaluatorId: evaluator.id }],
  filter: [
    { column: "datasetId", operator: "=", value: dataset.id, type: "string" },
    { column: "name", operator: "=", value: "experiment-item-run", type: "string" },
  ],
})

console.log(JSON.stringify({ dataset: dataset.id, evaluator: evaluator.id, rule }, null, 2))
