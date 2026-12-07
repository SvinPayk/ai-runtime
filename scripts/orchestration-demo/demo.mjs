import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { report: { type: 'string' } },
  allowPositionals: true,
});
const question = positionals.join(' ') || 'Назови один существующий /26 из демо-пула OpenCode Demo в NetBox. Отдельно по RIPEstat назови организацию и один анонсируемый префикс AS13335. Укажи источники.';
const discovery = 'http://127.0.0.1:14110/.well-known/agent-card.json';
const headers = { 'Content-Type': 'application/a2a+json', 'A2A-Version': '1.0' };

async function request(url, options = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(240_000), ...options });
  if (!response.ok) throw new Error(`${response.status} ${url}: ${await response.text()}`);
  return response.json();
}

const card = await request(discovery);
const endpoint = card.supportedInterfaces.find((i) => i.protocolVersion === '1.0' && i.protocolBinding === 'HTTP+JSON');
if (!endpoint) throw new Error('В Agent Card нет A2A 1.0 HTTP+JSON');

const { task: submitted } = await request(`${endpoint.url}/message:send`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: question }] },
    configuration: { blocking: true },
  }),
});
const task = await request(`${endpoint.url}/tasks/${encodeURIComponent(submitted.id)}`, { headers });
if (task.status.state !== 'TASK_STATE_COMPLETED') {
  throw new Error(`${task.id} · ${task.status.state}: ${task.status.message?.parts?.[0]?.text ?? ''}`);
}

const textOf = (name) => task.artifacts?.find((artifact) => artifact.name === name)
  ?.parts.map((part) => part.text).join('\n');
const answer = textOf('answer');
if (!answer) throw new Error('Оркестратор вернул пустой артефакт answer');
const delegations = JSON.parse(textOf('delegations') ?? '[]');
const details = delegations.map(({ domain, taskId, state }) => `${domain} · ${state} · ${taskId ?? '—'}`).join('\n');
console.log(`${card.name} · ${task.status.state} · ${task.id}\n${details}\n\n${answer}`);

if (values.report) {
  const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  await writeFile(values.report, `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Прогон A2A OpenCode</title>
<style>body{margin:0;background:#f4f6f7;color:#17272d;font:16px/1.55 system-ui,sans-serif}main{max-width:820px;margin:auto;padding:3rem 1.25rem}h1{font-size:clamp(2rem,6vw,3rem);line-height:1.04}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;background:white;border:1px solid #d4dfe2;border-radius:8px;padding:1rem}</style>
<main><h1>Прогон A2A OpenCode</h1><p>${escape(question)}</p><h2>Итог</h2><pre>${escape(answer)}</pre><h2>A2A-задачи</h2>
<pre>${escape(`${card.name} · ${task.status.state} · ${task.id}\n${details}`)}</pre></main></html>`, 'utf8');
}
