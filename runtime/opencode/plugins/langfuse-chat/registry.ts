import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const registryLabel = "production"
export const registryRefreshMs = 60_000
export const registryID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

type Version = { name: string; version: number }
type Prompt = Version & { prompt: string; config?: { opencode?: unknown } }
type Skill = Version & { files: { path: string; content: string }[] }
type CatalogItem = { name: string; tags: string[]; productionVersion: number | null }
export type CatalogSkill = Version & { description: string }
export type AgentProfile = Prompt & {
  id: string
  description: string
  mode: "primary" | "subagent" | "all"
  steps?: number
  tools: string[]
}
export type DomainCatalog = { agents: AgentProfile[]; skills: CatalogSkill[] }

function isProfileFields(value: unknown): value is Pick<AgentProfile, "description" | "mode" | "steps" | "tools"> {
  if (!value || typeof value !== "object") return false
  const { description, mode, steps, tools } = value as AgentProfile
  return typeof description === "string" && Boolean(description.trim()) &&
    (mode === "primary" || mode === "subagent" || mode === "all") &&
    (steps === undefined || (Number.isSafeInteger(steps) && steps > 0)) &&
    Array.isArray(tools) && tools.every((tool) => typeof tool === "string" && /^[\w-]+$/.test(tool))
}

function isCatalog(value: unknown): value is DomainCatalog {
  if (!value || typeof value !== "object") return false
  const { agents, skills } = value as DomainCatalog
  return Array.isArray(agents) && agents.every((agent) =>
    isPrompt(agent, agent?.name) && registryID.test(agent.id) && isProfileFields(agent)) &&
    Array.isArray(skills) && skills.every((skill) =>
      isVersion(skill, skill?.name) && registryID.test(skill.name) && typeof skill.description === "string")
}

function isVersion(value: unknown, name: string): value is Version {
  if (!value || typeof value !== "object") return false
  const entry = value as Version
  return entry.name === name && Number.isSafeInteger(entry.version) && entry.version > 0
}

function isPrompt(value: unknown, name: string): value is Prompt {
  return isVersion(value, name) &&
    typeof (value as Prompt).prompt === "string" && Boolean((value as Prompt).prompt.trim())
}

function isSkill(value: unknown, name: string): value is Skill {
  if (!isVersion(value, name)) return false
  const { files } = value as Skill
  return Array.isArray(files) &&
    files.every((file) => file && typeof file.path === "string" && typeof file.content === "string") &&
    files.some((file) => file.path === "SKILL.md" && file.content.trim())
}

class RegistryResponseError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Langfuse API returned HTTP ${status}`)
    this.status = status
  }
}

export function createRegistry() {
  const baseURL = (process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(/\/+$/, "")
  const auth = process.env.LANGFUSE_AUTH
  const project = createHash("sha256")
    .update(JSON.stringify([baseURL, process.env.LANGFUSE_PUBLIC_KEY ?? auth]))
    .digest("hex")
  const cacheDirectory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "langfuse-registry", project)
  const entries = new Map<string, { expires: number; value: Promise<unknown> }>()

  async function request(path: string) {
    if (!auth) throw new Error("Missing Langfuse project credentials")
    const response = await fetch(baseURL + path, {
      headers: { Authorization: `Basic ${auth}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new RegistryResponseError(response.status)
    return response.json()
  }

  async function fetchWithFallback<T>(
    key: string,
    load: () => Promise<unknown>,
    valid: (value: unknown) => value is T,
  ): Promise<T> {
    if (!auth) throw new Error("Missing Langfuse project credentials")
    const cacheFile = join(cacheDirectory, createHash("sha256").update(key).digest("hex") + ".json")
    let data: unknown
    try {
      data = await load()
    } catch (error) {
      if (error instanceof RegistryResponseError && error.status < 500 && error.status !== 429) throw error
      const cached: unknown = await readFile(cacheFile, "utf8").then(JSON.parse).catch(() => undefined)
      if (!valid(cached)) throw error
      console.warn(`[langfuse-registry] Using cached ${key}: ${error}`)
      return cached
    }

    if (!valid(data)) throw new Error(`Invalid Langfuse response for ${key}`)
    const temporaryFile = `${cacheFile}.${randomUUID()}.tmp`
    try {
      await mkdir(cacheDirectory, { mode: 0o700, recursive: true })
      await writeFile(temporaryFile, JSON.stringify(data), { mode: 0o600 })
      await rename(temporaryFile, cacheFile)
    } catch (error) {
      console.warn(`[langfuse-registry] Could not save ${key}: ${error}`)
      await rm(temporaryFile, { force: true }).catch(() => {})
    }
    return data
  }

  function get<T>(
    key: string,
    path: string,
    name: string,
    valid: (value: unknown, name: string) => value is T,
  ): Promise<T> {
    const now = Date.now()
    for (const [id, entry] of entries) {
      if (entry.expires <= now) entries.delete(id)
    }
    const existing = entries.get(key)
    if (existing) return existing.value as Promise<T>

    const entry = {
      expires: Infinity,
      value: fetchWithFallback(key, () => request(path), (value): value is T => valid(value, name)),
    }
    entries.set(key, entry)
    void entry.value.then(
      () => { entry.expires = Date.now() + registryRefreshMs },
      () => { entries.delete(key) },
    )
    return entry.value
  }

  async function listAgents(tag: string) {
    const result: CatalogItem[] = []
    let cursor: string | undefined
    do {
      const options = new URLSearchParams({ tag, label: registryLabel, limit: "100" })
      if (cursor) options.set("cursor", cursor)
      const { data, meta } = await request(`/api/public/v3/prompts?${options}`)
      result.push(...data)
      cursor = meta.cursor ?? undefined
    } while (cursor)
    return result
  }

  async function listSkills(tag: string) {
    const result: CatalogSkill[] = []
    let page = 1
    let more: boolean
    do {
      const options = new URLSearchParams({ tag, limit: "100", page: String(page++) })
      const { data, meta } = await request(`/api/public/skills?${options}`)
      for (const skill of data as (CatalogItem & { description: string })[]) {
        if (skill.tags.includes(tag) && skill.productionVersion)
          result.push({ name: skill.name, version: skill.productionVersion, description: skill.description })
      }
      more = meta.hasNextPage
    } while (more)
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  async function loadAgents(tag: string, previous: readonly AgentProfile[]) {
    const previousByName = new Map(previous.map((profile) => [profile.name, profile]))
    const items = (await listAgents(tag)).filter((item) =>
      item.tags.includes(tag) && item.productionVersion && item.name.startsWith("agent-") &&
      registryID.test(item.name.slice("agent-".length)))
    const result: AgentProfile[] = []

    // Load only new production versions, with bounded parallelism at cold start.
    for (let offset = 0; offset < items.length; offset += 8) {
      const profiles = await Promise.all(items.slice(offset, offset + 8).map(async (item) => {
        const existing = previousByName.get(item.name)
        if (existing?.version === item.productionVersion) return existing
        const prompt = await request(`/api/public/v2/prompts/${encodeURIComponent(item.name)}?version=${item.productionVersion}`)
        if (!isPrompt(prompt, item.name) || prompt.version !== item.productionVersion || !isProfileFields(prompt.config?.opencode)) {
          console.warn(`[langfuse-registry] Skipped invalid agent profile ${item.name}`)
          return
        }
        const { description, mode, steps, tools } = prompt.config!.opencode as AgentProfile
        return {
          name: prompt.name, version: prompt.version, prompt: prompt.prompt, id: prompt.name.slice("agent-".length),
          description, mode, steps, tools,
        }
      }))
      for (const profile of profiles) if (profile) result.push(profile)
    }
    return result.sort((a, b) => a.id.localeCompare(b.id))
  }

  return {
    getSkill(name: string, version: number) {
      return get(`skill:${name}:${version}`, `/api/public/skills/${encodeURIComponent(name)}?version=${version}&includeContent=true`, name,
        (value, skillName): value is Skill => isSkill(value, skillName) && value.version === version)
    },
    getCatalog(tag: string, previous: readonly AgentProfile[]) {
      return fetchWithFallback(`catalog:${tag}`, async () => {
        const [agents, skills] = await Promise.all([loadAgents(tag, previous), listSkills(tag)])
        return { agents, skills }
      }, isCatalog)
    },
  }
}
