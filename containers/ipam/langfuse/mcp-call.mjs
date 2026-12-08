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

const tool = process.argv[2]
const argsFile = process.env.MCP_ARGS_FILE
const args = argsFile
  ? JSON.parse(fs.readFileSync(argsFile, "utf8"))
  : process.env.MCP_ARGS
    ? JSON.parse(process.env.MCP_ARGS)
    : process.argv[3]
      ? JSON.parse(process.argv[3])
      : {}
if (!tool) throw new Error("usage: node containers/ipam/langfuse/mcp-call.mjs <tool> '<json-args>'")

const headers = {
  Authorization: auth,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
}

function parseBody(text) {
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  const payload = dataLines.length ? dataLines[dataLines.length - 1] : text
  try {
    return JSON.parse(payload)
  } catch {
    return { raw: text }
  }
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
      clientInfo: { name: "opencode-langfuse-ops", version: "1" },
    },
  }),
})
if (!init.ok) throw new Error(`initialize failed: ${init.status} ${await init.text()}`)
const sessionId = init.headers.get("mcp-session-id")
const sessionHeaders = sessionId ? { "mcp-session-id": sessionId } : {}

if (sessionId) {
  await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, ...sessionHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  })
}

const response = await fetch(endpoint, {
  method: "POST",
  headers: { ...headers, ...sessionHeaders },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: tool, arguments: args },
  }),
})
if (!response.ok) throw new Error(`tools/call failed: ${response.status} ${await response.text()}`)
const parsed = parseBody(await response.text())
const content = parsed?.result?.content
if (Array.isArray(content)) {
  for (const item of content) {
    if (item?.type === "text") console.log(item.text)
    else console.log(JSON.stringify(item, null, 2))
  }
} else {
  console.log(JSON.stringify(parsed, null, 2))
}
