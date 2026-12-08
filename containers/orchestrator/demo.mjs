import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { report: { type: 'string' } },
  allowPositionals: true,
});
const question = positionals.join(' ') || 'Назови один существующий /26 из демо-пула OpenCode Demo в NetBox. Отдельно по RIPEstat назови организацию и один анонсируемый префикс AS13335. Укажи источники.';
const discovery = 'http://127.0.0.1:14110/.well-known/agent-card.json';

// opencode-a2a protects the runtime surface with a bearer token. Read it from
// the environment or from the repository .env when the demo is run locally.
if (!process.env.A2A_BEARER_TOKEN) {
  try {
    const env = readFileSync(new URL('../../.env', import.meta.url), 'utf8');
    for (const line of env.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (match && !(match[1] in process.env)) process.env[match[1]] = match[2].trim();
    }
  } catch {}
}
const token = process.env.A2A_BEARER_TOKEN;
if (!token) throw new Error('A2A_BEARER_TOKEN is not set');
const headers = {
  'Content-Type': 'application/a2a+json',
  'A2A-Version': '1.0',
  Authorization: `Bearer ${token}`,
};

// Node fetch enforces a 300s headers timeout. A blocking A2A turn can take
// much longer, so use the plain HTTP client with an explicit socket budget.
function request(url, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${res.statusCode} ${url}: ${data}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(new Error(`${url}: invalid JSON: ${data.slice(0, 400)}`));
        }
      });
    });
    req.setTimeout(1_800_000, () => req.destroy(new Error(`${url}: socket timeout`)));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const card = await request(discovery);
const endpoint = card.supportedInterfaces.find((i) => i.protocolVersion === '1.0' && i.protocolBinding === 'HTTP+JSON');
if (!endpoint) throw new Error('В Agent Card нет A2A 1.0 HTTP+JSON');

const { task: submitted } = await request(`${endpoint.url}/message:send`, {
  method: 'POST',
  body: JSON.stringify({
    message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: question }] },
    configuration: { blocking: true },
  }),
});
const task = await request(`${endpoint.url}/tasks/${encodeURIComponent(submitted.id)}`);
if (task.status.state !== 'TASK_STATE_COMPLETED') {
  throw new Error(`${task.id} · ${task.status.state}: ${task.status.message?.parts?.[0]?.text ?? ''}`);
}

const textOf = (name) => task.artifacts?.find((artifact) => artifact.name === name)
  ?.parts.map((part) => part.text).join('\n');
const answer = textOf('response') ?? textOf('answer');
if (!answer) throw new Error('Оркестратор вернул пустой артефакт response');
console.log(`${card.name} · ${task.status.state} · ${task.id}\n\n${answer}`);

if (values.report) {
  const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  await writeFile(values.report, `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Прогон A2A OpenCode</title>
<style>body{margin:0;background:#f4f6f7;color:#17272d;font:16px/1.55 system-ui,sans-serif}main{max-width:820px;margin:auto;padding:3rem 1.25rem}h1{font-size:clamp(2rem,6vw,3rem);line-height:1.04}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;background:white;border:1px solid #d4dfe2;border-radius:8px;padding:1rem}</style>
<main><h1>Прогон A2A OpenCode</h1><p>${escape(question)}</p><h2>Итог</h2><pre>${escape(answer)}</pre><h2>A2A-задача</h2>
<pre>${escape(`${card.name} · ${task.status.state} · ${task.id}`)}</pre></main></html>`, 'utf8');
}
