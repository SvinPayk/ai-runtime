import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "a2a-call",
  async setup(ctx) {
    const peers = new Map([
      ["ipam", process.env.A2A_IPAM_URL],
      ["routing", process.env.A2A_ROUTING_URL],
    ])

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "a2a_call",
        description: "Send a read-only question to a domain agent over A2A and return its result with the task ID.",
        input: {
          type: "object",
          properties: {
            domain: { type: "string", enum: [...peers.keys()] },
            question: { type: "string", minLength: 1, maxLength: 16000 },
          },
          required: ["domain", "question"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input) {
          const { domain, question } = input as { domain: string; question: string }
          const endpoint = peers.get(domain)
          if (!endpoint) return { content: JSON.stringify({ domain, state: "TASK_STATE_FAILED", error: "Unknown or unavailable domain" }) }

          try {
            const response = await fetch(new URL("/message:send", endpoint), {
              method: "POST",
              headers: { "Content-Type": "application/a2a+json", "A2A-Version": "1.0" },
              body: JSON.stringify({
                message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: question }] },
                configuration: { blocking: true },
              }),
              redirect: "error",
              signal: AbortSignal.timeout(140_000),
            })
            if (!response.ok) throw new Error(`A2A HTTP ${response.status}`)
            const { task } = await response.json() as { task: {
              id: string
              status: { state: string; message?: { parts: { text?: string }[] } }
              artifacts?: { parts: { text?: string }[] }[]
            } }
            const parts = task.artifacts?.flatMap((artifact) => artifact.parts) ?? task.status.message?.parts ?? []
            const text = parts.map((part) => part.text).filter(Boolean).join("\n")
            return { content: JSON.stringify({ domain, taskId: task.id, state: task.status.state, text }) }
          } catch (error) {
            return { content: JSON.stringify({ domain, state: "TASK_STATE_FAILED", error: String(error) }) }
          }
        },
      })
    })
  },
})
