#!/usr/bin/env node
// Run the orchestrator routing regression suite against a live A2A endpoint.
//
// Usage:
//   node containers/orchestrator/eval/run.mjs
//   node containers/orchestrator/eval/run.mjs --case off-topic-weather
//   node containers/orchestrator/eval/run.mjs --json
//
// Each case asserts which agents the orchestrator delegated to (parsed from the
// mandatory "Источники" lines), plus optional must/must-not contain checks.

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../../..")
const envPath = path.join(root, ".env")
const datasetPath = path.join(root, "containers/orchestrator/langfuse/orchestrator-routing-dataset.json")

for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
  if (!match) continue
  if (!(match[1] in process.env)) process.env[match[1]] = match[2].trim()
}

const args = process.argv.slice(2)
const onlyCase = valueOf("--case")
const asJson = args.includes("--json")
const timeout = Number(valueOf("--timeout")) || 1_800_000

function valueOf(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const token = process.env.A2A_BEARER_TOKEN
if (!token) throw new Error("A2A_BEARER_TOKEN is not set in .env")
const base = (process.env.A2A_PUBLIC_URL || "http://127.0.0.1:14110").replace(/\/+$/, "")
const baseUrl = new URL(base)
const transport = baseUrl.protocol === "https:" ? https : http

const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf8"))
const items = (dataset.items ?? []).filter((item) => !onlyCase || item.id === onlyCase)
if (items.length === 0) throw new Error(`No cases matched: ${onlyCase ?? "(all)"}`)

function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = transport.request(new URL(pathname, base), {
      method,
      headers: {
        "A2A-Version": "1.0",
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/a2a+json" }),
      },
    }, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { data += chunk })
      res.on("end", () => {
        let parsed
        try {
          parsed = data ? JSON.parse(data) : null
        } catch {
          parsed = data
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${method} ${pathname} -> ${res.statusCode}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`))
          return
        }
        resolve(parsed)
      })
    })
    req.setTimeout(timeout, () => req.destroy(new Error(`${method} ${pathname}: socket timeout`)))
    req.on("error", reject)
    if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
}

function artifactText(task) {
  const artifacts = task.artifacts ?? []
  const answer = artifacts.find((artifact) => artifact.name === "response")
    ?? artifacts.find((artifact) => artifact.name === "answer")
  const parts = answer?.parts ?? artifacts.flatMap((artifact) => artifact.parts)
  const text = parts.map((part) => part.text).filter(Boolean).join("\n")
  if (text) return text
  return (task.status?.message?.parts ?? []).map((part) => part.text).filter(Boolean).join("\n")
}

function sourceDomains(text) {
  const names = new Set()
  const pattern = /^\s*[-*]\s*[*`]*([a-z0-9_-]+)[*`]*\s*:\s*taskId\s*=\s*[*`]*[0-9a-zA-Z-]+/gim
  for (const match of text.matchAll(pattern)) names.add(match[1].toLowerCase())
  return [...names].sort()
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const results = []
for (const item of items) {
  const started = Date.now()
  try {
    const { task: submitted } = await request("POST", "/message:send", {
      message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text: item.input }] },
      configuration: { blocking: false },
    })
    if (!submitted?.id) throw new Error("no task returned")

    const terminal = new Set([
      "TASK_STATE_COMPLETED",
      "TASK_STATE_FAILED",
      "TASK_STATE_REJECTED",
      "TASK_STATE_CANCELED",
    ])
    let task = submitted
    const deadline = Date.now() + timeout
    while (!terminal.has(task?.status?.state)) {
      if (Date.now() > deadline) {
        throw new Error(`task ${submitted.id} timed out in ${task?.status?.state}`)
      }
      await sleep(2_000)
      task = await request("GET", `/tasks/${encodeURIComponent(submitted.id)}`)
    }
    if (task.status?.state !== "TASK_STATE_COMPLETED") {
      throw new Error(`task state ${task.status?.state}: ${task.status?.message?.parts?.[0]?.text ?? ""}`)
    }

    const text = artifactText(task)
    const domains = sourceDomains(text)
    const expected = [...(item.expectedOutput.domains ?? [])].sort()
    const failures = []
    if (JSON.stringify(domains) !== JSON.stringify(expected)) {
      failures.push(`domains expected [${expected}] got [${domains}]`)
    }
    for (const needle of item.expectedOutput.must_contain ?? []) {
      if (!text.toLowerCase().includes(String(needle).toLowerCase())) failures.push(`missing "${needle}"`)
    }
    for (const needle of item.expectedOutput.must_not_contain ?? []) {
      if (text.toLowerCase().includes(String(needle).toLowerCase())) failures.push(`unexpected "${needle}"`)
    }

    const result = { id: item.id, pass: failures.length === 0, domains, failures, ms: Date.now() - started, taskId: task.id }
    results.push(result)
    if (!asJson) {
      console.log(`${result.pass ? "PASS" : "FAIL"} ${item.id} domains=[${domains}] ${Math.round(result.ms / 1000)}s`)
      if (failures.length) console.log(`     ${failures.join("; ")}\n     ${text.slice(0, 600).replace(/\n/g, " ")}`)
    }
  } catch (error) {
    const result = { id: item.id, pass: false, domains: [], failures: [String(error)], ms: Date.now() - started }
    results.push(result)
    if (!asJson) console.log(`FAIL ${item.id}: ${error}`)
  }
}

if (asJson) console.log(JSON.stringify({ dataset: dataset.name, results }, null, 2))
const failed = results.filter((result) => !result.pass).length
if (!asJson) console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
