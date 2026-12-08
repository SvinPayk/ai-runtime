#!/usr/bin/env node
// Idempotently sync prompts and skills from containers/*/langfuse into Langfuse.
// Each container owns a `langfuse/manifest.json` next to its prompt and skill
// files, so the tenant content lives with the container that uses it.
//
// Usage:
//   node scripts/seed-langfuse-content.mjs
//   node scripts/seed-langfuse-content.mjs --check
//   node scripts/seed-langfuse-content.mjs --project ipam
//
// The script reads .env from the repository root unless the variables are
// already present in the environment. It never prints secret values.

import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const containersDir = join(root, "containers")

const args = process.argv.slice(2)
const check = args.includes("--check")
const projectFilter = valueOf("--project")

function valueOf(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

async function loadDotEnv(path) {
  let text
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (!(key in process.env)) process.env[key] = value
  }
}

function projectConfig(prefix, fallback) {
  const read = (suffix) =>
    process.env[`${prefix}_${suffix}`] ||
    (fallback ? process.env[`${fallback}_${suffix}`] : undefined)
  const baseUrl = (read("BASE_URL") || process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com")
    .replace(/\/+$/, "")
  return {
    baseUrl,
    publicKey: read("PUBLIC_KEY"),
    secretKey: read("SECRET_KEY"),
  }
}

function client(project) {
  const auth = "Basic " + Buffer.from(`${project.publicKey}:${project.secretKey}`, "utf8").toString("base64")
  return async (method, path, body) => {
    const response = await fetch(project.baseUrl + path, {
      method,
      headers: {
        Authorization: auth,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      const text = await response.text()
      const error = new Error(`HTTP ${response.status} ${method} ${path}: ${text.slice(0, 400)}`)
      error.status = response.status
      throw error
    }
    if (response.status === 204) return null
    return response.json()
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  }
  return value
}

function jsonEqual(left, right) {
  return JSON.stringify(canonical(left ?? null)) === JSON.stringify(canonical(right ?? null))
}

function normalizeText(value) {
  return String(value ?? "").replace(/\r\n/g, "\n").trimEnd()
}

async function readFiles(directory) {
  const files = []
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        files.push({
          path: relative(directory, full).split(sep).join("/"),
          content: await readFile(full, "utf8"),
        })
      }
    }
  }
  await walk(directory)
  return files.sort((left, right) => left.path.localeCompare(right.path))
}

function filesEqual(left, right) {
  const a = [...left].sort((x, y) => x.path.localeCompare(y.path))
  const b = [...right].sort((x, y) => x.path.localeCompare(y.path))
  return (
    a.length === b.length &&
    a.every(
      (file, index) =>
        file.path === b[index].path && normalizeText(file.content) === normalizeText(b[index].content),
    )
  )
}

async function loadManifests() {
  const entries = []
  const containers = await readdir(containersDir, { withFileTypes: true })
  for (const container of containers) {
    if (!container.isDirectory()) continue
    const baseDir = join(containersDir, container.name, "langfuse")
    const manifestPath = join(baseDir, "manifest.json")
    let manifest
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    } catch (error) {
      if (error.code === "ENOENT") continue
      throw new Error(`Cannot read ${manifestPath}: ${error.message}`)
    }
    for (const entry of manifest.prompts ?? []) entries.push({ kind: "prompt", baseDir, entry })
    for (const entry of manifest.skills ?? []) entries.push({ kind: "skill", baseDir, entry })
  }
  return entries
}

async function syncPrompt(client, projectName, entry, baseDir) {
  const text = await readFile(join(baseDir, entry.file), "utf8")
  const config = JSON.parse(await readFile(join(baseDir, entry.config), "utf8"))

  let current
  try {
    current = await client(
      "GET",
      `/api/public/v2/prompts/${encodeURIComponent(entry.name)}?label=production`,
    )
  } catch (error) {
    if (error.status !== 404) throw error
  }

  const sameText = current && normalizeText(current.prompt) === normalizeText(text)
  const sameConfig = current && jsonEqual(current.config, config)
  const hasTag = current && (current.tags ?? []).includes(entry.tag)

  if (sameText && sameConfig && hasTag) {
    console.log(`  ${projectName}/${entry.name}: up to date`)
    return
  }

  const tags = [...new Set([...(current?.tags ?? []), entry.tag])]
  if (check) {
    console.log(`  ${projectName}/${entry.name}: would create a new version (tags: ${tags.join(", ")})`)
    return
  }

  const created = await client("POST", "/api/public/v2/prompts", {
    name: entry.name,
    type: "text",
    prompt: text,
    config,
    labels: ["production"],
    tags,
    commitMessage: "Sync from containers/*/langfuse",
  })
  console.log(`  ${projectName}/${entry.name}: created v${created.version}`)
}

async function syncSkill(client, projectName, entry, baseDir) {
  const files = await readFiles(join(baseDir, entry.directory))

  let current
  try {
    current = await client(
      "GET",
      `/api/public/skills/${encodeURIComponent(entry.name)}?label=production&includeContent=true`,
    )
  } catch (error) {
    if (error.status !== 404) throw error
  }

  const sameFiles = current && filesEqual(current.files ?? [], files)
  const hasTag = current && (current.tags ?? []).includes(entry.tag)
  const hasProduction = current && (current.labels ?? []).includes("production")

  if (sameFiles && hasTag && hasProduction) {
    console.log(`  ${projectName}/${entry.name}: up to date`)
    return
  }

  if (check) {
    const action = !sameFiles ? "would create a new version" : "would update labels/tags"
    console.log(`  ${projectName}/${entry.name}: ${action}`)
    return
  }

  let version = current?.version
  if (!sameFiles) {
    const created = await client("POST", "/api/public/skills", {
      files,
      commitMessage: "Sync from containers/*/langfuse",
    })
    version = created.version
    console.log(`  ${projectName}/${entry.name}: created v${version}`)
  }

  if (!hasProduction || !sameFiles) {
    await client("PATCH", `/api/public/skills/${encodeURIComponent(entry.name)}/versions/${version}`, {
      labels: ["production"],
    })
  }

  if (!hasTag) {
    const tags = [...new Set([...(current?.tags ?? []), entry.tag])]
    await client("PATCH", `/api/public/skills/${encodeURIComponent(entry.name)}`, { tags })
  }
}

async function main() {
  await loadDotEnv(join(root, ".env"))

  const projects = {
    ipam: projectConfig("LANGFUSE_IPAM", "LANGFUSE"),
    routing: projectConfig("LANGFUSE_ROUTING", "LANGFUSE"),
    orchestrator: projectConfig("LANGFUSE_ORCHESTRATOR", null),
  }

  const selected = (item) => !projectFilter || item.entry.project === projectFilter
  const entries = await loadManifests()
  const prompts = entries.filter((item) => item.kind === "prompt" && selected(item))
  const skills = entries.filter((item) => item.kind === "skill" && selected(item))

  if (projectFilter && !projects[projectFilter]) {
    throw new Error(`Unknown project: ${projectFilter} (expected ipam, routing or orchestrator)`)
  }

  console.log(`Langfuse content ${check ? "check" : "sync"}`)
  let failures = 0

  for (const { entry, baseDir } of prompts) {
    const project = projects[entry.project]
    if (!project?.publicKey || !project?.secretKey) {
      console.warn(`  ${entry.project}/${entry.name}: skipped (project credentials are not set)`)
      continue
    }
    try {
      await syncPrompt(client(project), entry.project, entry, baseDir)
    } catch (error) {
      failures++
      console.error(`  ${entry.project}/${entry.name}: FAILED: ${error.message}`)
    }
  }

  for (const { entry, baseDir } of skills) {
    const project = projects[entry.project]
    if (!project?.publicKey || !project?.secretKey) {
      console.warn(`  ${entry.project}/${entry.name}: skipped (project credentials are not set)`)
      continue
    }
    try {
      await syncSkill(client(project), entry.project, entry, baseDir)
    } catch (error) {
      failures++
      console.error(`  ${entry.project}/${entry.name}: FAILED: ${error.message}`)
    }
  }

  if (failures) {
    console.error(`${failures} item(s) failed`)
    process.exitCode = 1
  } else {
    console.log("Done.")
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
