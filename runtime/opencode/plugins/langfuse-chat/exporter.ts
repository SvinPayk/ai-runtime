import { setTimeout as delay } from "node:timers/promises"

const queueLimit = 64
const retryDelays = [1_000, 2_000, 4_000]

export function createTraceExporter(signal: AbortSignal) {
  const auth = process.env.LANGFUSE_AUTH
  const registryBase = (process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(/\/+$/, "")
  const endpoint = (process.env.LANGFUSE_OTLP_ENDPOINT || `${registryBase}/api/public/otel`).replace(/\/+$/, "")
  const url = `${endpoint}/v1/traces`
  const queue: string[] = []
  let draining = false

  if (!auth) console.warn("[langfuse-chat] Trace export disabled: missing Langfuse project credentials")

  async function send(body: string) {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) return
      let failure: string
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Basic ${auth}`,
            "content-type": "application/json",
            "x-langfuse-ingestion-version": "4",
          },
          body,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        })
        if (response.ok) {
          const result = await response.json().catch(() => undefined)
          const rejected = Number(result?.partialSuccess?.rejectedSpans)
          if (rejected > 0) console.warn(`[langfuse-chat] Langfuse rejected ${rejected} spans`)
          return
        }

        await response.body?.cancel().catch(() => {})
        failure = `HTTP ${response.status}`
        if (response.status < 500 && response.status !== 429) {
          console.error(`[langfuse-chat] OTLP export failed: ${failure}`)
          return
        }
      } catch (error) {
        if (signal.aborted) return
        failure = String(error)
      }

      const wait = retryDelays[attempt]
      if (wait === undefined) {
        console.error(`[langfuse-chat] OTLP export failed after retries: ${failure}`)
        return
      }
      await delay(wait, undefined, { signal }).catch(() => {})
    }
  }

  async function drain() {
    draining = true
    try {
      while (queue.length && !signal.aborted) {
        const body = queue.shift()!
        await send(body)
      }
    } finally {
      draining = false
    }
  }

  signal.addEventListener("abort", () => { queue.length = 0 }, { once: true })

  return (payload: unknown) => {
    if (!auth || signal.aborted) return
    if (queue.length >= queueLimit) {
      console.warn("[langfuse-chat] OTLP export queue full; dropping new payload")
      return
    }
    queue.push(JSON.stringify(payload))
    if (!draining) void drain()
  }
}
