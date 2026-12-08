import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const prompt = fs.readFileSync(
  path.join(root, "containers/ipam/langfuse/prompts/agent-network-design.md"),
  "utf8",
)

const disabled = [
  "bash",
  "edit",
  "write",
  "patch",
  "read",
  "glob",
  "grep",
  "list",
  "webfetch",
  "websearch",
  "task",
  "todowrite",
  "todoread",
  "question",
  "doom_loop",
  "skill",
  "execute",
  "plan_enter",
  "plan_exit",
]

const netboxTools = [
  "netbox_netbox_get_objects",
  "netbox_netbox_get_object_by_id",
  "netbox_netbox_get_changelogs",
  "netbox_netbox_search_objects",
  "netbox_netbox_get_available_prefixes",
]

const tools = Object.fromEntries([
  ...disabled.map((name) => [name, false]),
  ...netboxTools.map((name) => [name, true]),
])

const config = {
  $schema: "https://opencode.ai/config.json",
  update: "disable",
  model: "gateway/default",
  default_agent: "network-design",
  provider: {
    gateway: {
      npm: "@ai-sdk/openai-compatible@2.0.96",
      name: "Tenant LLM gateway",
      options: {
        baseURL: "{env:LLM_BASE_URL}",
        apiKey: "{env:OPENAI_API_KEY}",
      },
      models: {
        default: {
          name: "Tenant default model",
          id: "{env:LLM_MODEL_ID}",
        },
      },
    },
  },
  mcp: {
    netbox: {
      type: "remote",
      url: "{env:NETBOX_MCP_URL}",
      enabled: true,
      headers: {
        Authorization: "Bearer {env:NETBOX_MCP_AUTH_TOKEN}",
      },
    },
  },
  permission: {
    edit: "deny",
    bash: "deny",
    webfetch: "deny",
    external_directory: "deny",
  },
}

fs.writeFileSync(path.join(here, "opencode.jsonc"), JSON.stringify(config, null, 2) + "\n")
console.log("wrote opencode.jsonc")
