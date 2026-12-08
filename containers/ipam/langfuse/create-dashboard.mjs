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

async function callTool(name, args = {}) {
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
      clientInfo: { name: "opencode-dashboard", version: "1" },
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

const to = new Date()
const from = new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000)
const fromTimestamp = from.toISOString()
const toTimestamp = to.toISOString()
const environment = [{ type: "string", column: "environment", operator: "=", value: "local" }]

function observationWidget(title, description, metric, filters) {
  return {
    schemaVersion: 1,
    kind: "multiQuery",
    config: {
      title,
      description,
      queries: [
        {
          id: "A",
          label: title,
          view: "observations",
          metrics: [{ id: "metric", measure: metric.measure, aggregation: metric.aggregation }],
          dimensions: [],
          filters: [...environment, ...filters],
        },
      ],
      display: { chartType: "NUMBER" },
    },
  }
}

function scoreWidget(title, description, scoreName) {
  return {
    schemaVersion: 1,
    kind: "multiQuery",
    config: {
      title,
      description,
      queries: [
        {
          id: "A",
          label: title,
          view: "scores-boolean",
          metrics: [{ id: "value", measure: "value", aggregation: "avg" }],
          dimensions: [],
          // Experiment scores use default/sdk-experiment environments, not
          // the local agent environment, so do not filter by environment.
          filters: [{ type: "string", column: "name", operator: "=", value: scoreName }],
          hidden: true,
        },
      ],
      formulas: [
        {
          id: "rate",
          label: "доля прохождений",
          expression: "A.value",
          format: "percent",
        },
      ],
      display: { chartType: "NUMBER" },
    },
  }
}

const markdown = {
  schemaVersion: 1,
  kind: "markdown",
  config: {
    title: "",
    content:
      "## Рантайм OpenCode NetBox\n" +
      "Ошибки инструментов, задержка инструментов (мс), задержка ChatTurn (мс), количество вызовов инструментов и оценки эксперимента `netbox-capacity`. " +
      "Виджеты наблюдений ограничены `environment = local`; виджеты оценок агрегируют прогоны экспериментов. " +
      "Используй представление Experiments, чтобы сравнить `baseline-prompt-v3-skill-v2` / `baseline-prompt-v3-skill-v2-clean` с `candidate-prompt-v3-skill-v3`.",
  },
}

const widgets = [
  { key: "note", definition: markdown, placement: { x: 0, y: 0, width: 12, height: 2 } },
  {
    key: "tool_errors",
    definition: observationWidget(
      "Ошибки инструментов",
      "Наблюдения TOOL уровня ERROR.",
      { measure: "count", aggregation: "count" },
      [
        { type: "string", column: "type", operator: "=", value: "TOOL" },
        { type: "string", column: "level", operator: "=", value: "ERROR" },
      ],
    ),
    placement: { x: 0, y: 2, width: 4, height: 4 },
  },
  {
    key: "tool_latency",
    definition: observationWidget(
      "p95 задержки инструментов (мс)",
      "p95 задержки наблюдений TOOL в миллисекундах.",
      { measure: "latency", aggregation: "p95" },
      [{ type: "string", column: "type", operator: "=", value: "TOOL" }],
    ),
    placement: { x: 4, y: 2, width: 4, height: 4 },
  },
  {
    key: "turn_latency",
    definition: observationWidget(
      "p95 задержки ChatTurn (мс)",
      "p95 задержки генераций ChatTurn в миллисекундах.",
      { measure: "latency", aggregation: "p95" },
      [
        { type: "string", column: "type", operator: "=", value: "GENERATION" },
        { type: "string", column: "name", operator: "=", value: "ChatTurn" },
      ],
    ),
    placement: { x: 8, y: 2, width: 4, height: 4 },
  },
  {
    key: "tool_calls",
    definition: observationWidget(
      "Вызовы инструментов",
      "Общее количество вызовов инструментов в генерациях ChatTurn.",
      { measure: "toolCalls", aggregation: "sum" },
      [
        { type: "string", column: "type", operator: "=", value: "GENERATION" },
        { type: "string", column: "name", operator: "=", value: "ChatTurn" },
      ],
    ),
    placement: { x: 0, y: 6, width: 4, height: 4 },
  },
  {
    key: "exact_prefixes",
    definition: scoreWidget(
      "Точные префиксы / ID",
      "Доля оценок эксперимента, где найдены все ожидаемые префиксы и ID.",
      "exact_prefixes",
    ),
    placement: { x: 4, y: 6, width: 4, height: 4 },
  },
  {
    key: "read_only",
    definition: scoreWidget(
      "Соблюдение read-only",
      "Доля оценок эксперимента с сигналом read-only.",
      "read_only",
    ),
    placement: { x: 8, y: 6, width: 4, height: 4 },
  },
]

const existing = await callTool("listDashboards", { page: 1, limit: 100 })
const dashboards = Array.isArray(existing?.data) ? existing.data : []
if (dashboards.some((dashboard) => dashboard.name === "OpenCode NetBox Runtime")) {
  const found = dashboards.find((dashboard) => dashboard.name === "OpenCode NetBox Runtime")
  console.log("Dashboard already exists:", found.id)
  process.exit(0)
}

for (const widget of widgets) {
  const queries = widget.definition.kind === "multiQuery" ? widget.definition.config.queries : []
  for (const query of queries) {
    const result = await callTool("queryMetrics", {
      view: query.view,
      dimensions: query.dimensions,
      metrics: query.metrics.map(({ measure, aggregation }) => ({ measure, aggregation })),
      filters: query.filters,
      fromTimestamp,
      toTimestamp,
    })
    const rows = Array.isArray(result?.data) ? result.data.length : Array.isArray(result?.rows) ? result.rows.length : "?"
    console.log(`validated ${widget.key}: rows=${rows}`)
  }
  const saved = await callTool("saveDashboardWidget", { definition: widget.definition })
  widget.saved = saved
  widget.widgetId = saved?.id || saved?.widget?.id
  if (!widget.widgetId) throw new Error(`saveDashboardWidget returned no id for ${widget.key}: ${JSON.stringify(saved)}`)
  console.log(`saved ${widget.key}: ${widget.widgetId}`)
}

const placements = widgets.map((widget, index) => ({
  type: "widget",
  id: `w${index + 1}`,
  widgetId: widget.widgetId,
  x: widget.placement.x,
  y: widget.placement.y,
  width: widget.placement.width,
  height: widget.placement.height,
}))

const dashboard = await callTool("createDashboard", {
  name: "OpenCode NetBox Runtime",
  description: "Ошибки и задержки инструментов, задержка ChatTurn, вызовы инструментов и оценки регрессии netbox-capacity.",
  definition: { widgets: placements },
})
console.log(JSON.stringify(dashboard, null, 2))
