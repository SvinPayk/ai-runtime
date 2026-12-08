# Как работает A2A в этом проекте

**A2A — это не MCP.** MCP даёт агенту инструменты и данные. A2A позволяет
одному агенту делегировать задачу другому агенту и получить формальный
результат: задачу, статус, артефакты.

В демо A2A разделяет вопрос между тремя OpenCode:

- **Orchestrator** решает, какие домены нужны, и собирает сводку;
- **IPAM** отвечает за NetBox, сайты, префиксы и демо-пул;
- **Routing** отвечает за RIPEstat, ASN, BGP и анонсы.

## 1. Компоненты

```mermaid
flowchart LR
  CLI["Клиент<br/>demo.mjs / inspector"]
  GW["Agent Gateway<br/>:14130"]
  AO["A2A Orchestrator<br/>:14110"]
  AI["A2A IPAM<br/>:14111"]
  AR["A2A Routing<br/>:14112"]

  OC["OpenCode Orchestrator<br/>:14100<br/>agent: network-orchestrator"]
  OI["OpenCode IPAM<br/>:14096<br/>agent: network-design"]
  OR["OpenCode Routing<br/>:14097<br/>agent: internet-routing"]

  NETBOX["NetBox MCP"]
  RIPE["RIPEstat MCP"]
  LF["Langfuse<br/>prompts + skills + traces"]

  CLI -->|Agent Card + message:send| AO
  CLI --> GW --> AO
  AO -->|a2a_call| AI
  AO -->|a2a_call| AR
  AO <-->|OpenCode API| OC
  AI <-->|OpenCode API| OI
  AR <-->|OpenCode API| OR
  OI --> NETBOX
  OR --> RIPE
  OC -.-> LF
  OI -.-> LF
  OR -.-> LF

  classDef a2a fill:#dcfce7,stroke:#16a34a,color:#14532d;
  classDef tenant fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
  classDef ext fill:#f3f4f6,stroke:#9ca3af,color:#111827;
  class AO,AI,AR,GW a2a;
  class OC,OI,OR tenant;
  class NETBOX,RIPE,LF ext;
```

## 2. Полный путь запроса

```mermaid
sequenceDiagram
  autonumber
  participant C as Клиент
  participant O as A2A Orchestrator
  participant OC as OpenCode Orchestrator
  participant AI as A2A IPAM
  participant AR as A2A Routing
  participant I as OpenCode IPAM
  participant R as OpenCode Routing

  C->>O: GET /.well-known/agent-card.json
  O-->>C: Agent Card (HTTP+JSON 1.0)
  C->>O: POST /message:send
  O->>O: task = SUBMITTED
  O->>OC: POST /api/session + prompt
  OC->>OC: LLM выбирает домены
  par независимые части вопроса
    OC->>AI: a2a_call(ipam, question)
    AI->>I: POST /api/session + prompt
    I-->>AI: ответ агента
    AI-->>OC: task COMPLETED + artifact response
  and
    OC->>AR: a2a_call(routing, question)
    AR->>R: POST /api/session + prompt
    R-->>AR: ответ агента
    AR-->>OC: task COMPLETED + artifact response
  end
  OC-->>O: финальный текст
  O->>O: artifact response
  O-->>C: task COMPLETED
  C->>O: GET /tasks/{id}
  O-->>C: статус и артефакты
```

В демо `demo.mjs` делает `message:send` с `blocking=true`, затем всё равно
читает `GET /tasks/{id}` и проверяет `TASK_STATE_COMPLETED`. Это удобно для
отладки: даже если транспорт вернул промежуточный статус, финальное состояние
читается отдельно.

## 3. Agent Card

Каждый адаптер публикует карточку:

```http
GET http://127.0.0.1:14110/.well-known/agent-card.json
```

Сокращённый ответ:

```json
{
  "name": "OpenCode Orchestrator",
  "description": "Распределение запросов между IPAM и маршрутизацией",
  "supportedInterfaces": [
    {
      "url": "http://127.0.0.1:14110",
      "protocolBinding": "HTTP+JSON",
      "protocolVersion": "1.0"
    }
  ],
  "version": "1.0.0",
  "capabilities": {
    "streaming": true,
    "pushNotifications": false
  },
  "defaultInputModes": ["text/plain"],
  "defaultOutputModes": ["text/plain"],
  "skills": [
    {
      "id": "orchestrator",
      "name": "OpenCode Orchestrator",
      "description": "Распределение запросов между IPAM и маршрутизацией",
      "tags": ["orchestrator"]
    }
  ]
}
```

За шлюзом `:14130` карточка переписывается: `supportedInterfaces[].url`
становится адресом шлюза, чтобы клиент возвращался через него, а не напрямую
в контейнер.

## 4. Сообщение и ответ

Запрос:

```json
{
  "message": {
    "messageId": "11111111-1111-1111-1111-111111111111",
    "role": "ROLE_USER",
    "parts": [{ "text": "Назови /26 из пула OpenCode Demo и AS13335 в RIPEstat" }]
  },
  "configuration": { "blocking": true }
}
```

Заголовки:

```text
Content-Type: application/a2a+json
A2A-Version: 1.0
```

Ответ — объект `task`:

```json
{
  "task": {
    "id": "7b6a8572-b1a9-4cf3-9150-4d9e3027c73f",
    "contextId": "2a54154a-e76e-4a86-97d3-f6d02fd6ade0",
    "status": { "state": "TASK_STATE_COMPLETED" },
    "artifacts": [
      {
        "name": "response",
        "parts": [{ "text": "Итоговая сводка..." }]
      }
    ]
  }
}
```

Артефакт `response` — то, что читает клиент. Отдельного артефакта `delegations`
больше нет: плагин `a2a_call` возвращает модели `{domain, taskId, state, text}`,
а промпт оркестратора требует перечислить эти `taskId` в разделе «Источники».

## 5. Состояния задачи

```mermaid
stateDiagram-v2
  [*] --> SUBMITTED
  SUBMITTED --> WORKING: start_work()
  SUBMITTED --> REJECTED: пустой или слишком длинный вопрос
  WORKING --> COMPLETED: add_artifact + complete()
  WORKING --> FAILED: исключение в адаптере
  WORKING --> CANCELED: cancel()
  COMPLETED --> [*]
  FAILED --> [*]
  CANCELED --> [*]
  REJECTED --> [*]
```

Практические правила:

- пустой вопрос или текст длиннее 16 000 символов → `TASK_STATE_REJECTED`;
- ошибка OpenCode/сети → `TASK_STATE_FAILED` с человекочитаемым сообщением;
- успех → `TASK_STATE_COMPLETED` и артефакт `response`;
- `cancel` поддерживается upstream-адаптером и переводит задачу в `TASK_STATE_CANCELED`; `demo.mjs` его не вызывает.

## 6. Три адаптера

| Адаптер | Контейнер | Публичный URL | OpenCode | Агент |
|---|---|---|---|---|
| Orchestrator | `a2a-orchestrator` | `http://127.0.0.1:14110` | `http://orchestrator:4096` | `network-orchestrator` |
| IPAM | `a2a-ipam` | `http://127.0.0.1:14111` | `http://opencode:4096` в сети IPAM | `network-design` |
| Routing | `a2a-routing` | `http://127.0.0.1:14112` | `http://opencode:4096` в сети Routing | `internet-routing` |

Адаптер — upstream `opencode-a2a`, закреплённый по коммиту в `shared/a2a/Dockerfile`:

1. принимает A2A-сообщение и проверяет bearer (`A2A_STATIC_AUTH_CREDENTIALS`);
2. создаёт или переиспользует сессию OpenCode с нужным агентом;
3. отправляет текст как prompt и ждёт завершения;
4. берёт финальный ответ ассистента и кладёт его в артефакт `response`;
5. хранит задачи в SQLite (`A2A_TASK_STORE_DATABASE_URL`), история переживает рестарт;
6. поддерживает `cancel` и проброс W3C `traceparent` в OpenCode.

## 7. Как оркестратор выбирает домены

`network-orchestrator` — обычный OpenCode-агент. Его профиль и промпт лежат в
Langfuse (`containers/orchestrator/langfuse/prompts/agent-network-orchestrator.*`).
В текущем runtime (OpenCode 1.19.6, V1 plugin API) инструмент `a2a_call`
добавляет V1-плагин `shared/plugins/langfuse-chat/v1/index.ts`, который читает
`agents.json` и копируется в `~/.config/opencode/plugins` при старте контейнера.
Отдельный `containers/orchestrator/config/plugins/a2a-call/index.ts` — V2-версия
того же инструмента для будущего перехода; в 1.19.6 она не загружается.

Список доступных агентов — это реестр `containers/orchestrator/config/agents.json`
(в контейнере `/etc/opencode/agents.json`, путь можно переопределить через
`A2A_AGENTS_FILE`):

```json
[
  { "name": "ipam", "url": "http://a2a-ipam:8000", "description": "NetBox, инвентаризация, сайты, префиксы" },
  { "name": "routing", "url": "http://a2a-routing:8000", "description": "RIPEstat, ASN, BGP" }
]
```

V1-плагин строит из реестра `enum` доменов и описание инструмента, поэтому промпт
не перечисляет агентов и не требует правок при добавлении нового домена.
Добавление агента = запись в `agents.json` + сервис в `compose.a2a.yml` +
перезапуск оркестратора.

Инструмент принимает:

```json
{
  "domain": "ipam",
  "question": "Назови один существующий /26 из пула OpenCode Demo"
}
```

и делает:

```http
POST http://a2a-ipam:8000/message:send
Content-Type: application/a2a+json
A2A-Version: 1.0
Authorization: Bearer <A2A_BEARER_TOKEN>
```

За один запрос модель может вызвать **0, 1 или несколько** агентов — только тех,
чья компетенция покрывает вопрос. Независимые части вопроса можно отправить
разным агентам; один и тот же агент дважды с одинаковым вопросом не вызывается.
Плагин ограничивает число делегирований (`A2A_MAX_DELEGATIONS`, по умолчанию 8)
и ждёт ответ до `A2A_CALL_TIMEOUT_MS` (960 с) — это больше, чем
`OPENCODE_TIMEOUT` домена (900 с), поэтому клиент не обрывает ещё живую задачу.

Если ни один агент не подходит, оркестратор не вызывает никого и отвечает, что
вопрос вне компетенции, перечисляя доступные домены. Это штатный
`TASK_STATE_COMPLETED`, а не ошибка: оффтоп — валидный вопрос без исполнителя.
Частичный оффтоп обрабатывается так же: покрытая часть уходит агенту, остальное
явно помечается как неподдержанное.

Ответ обязан содержать раздел «Источники» в машинно-читаемом виде:

```text
- ipam: taskId=<id>
- routing: taskId=<id>
```

Если вызовов не было — `- нет`. По этому формату `containers/orchestrator/eval/run.mjs`
проверяет 0/1/2/N делегирований и оффтоп.

Политика оркестратора разрешает только `a2a_call` и `registry_loadSkill`;
MCP, websearch и сторонние плагины запрещены.

## 8. Gateway и Inspector

```mermaid
flowchart LR
  I["Inspector<br/>:14120"] --> G["Agent Gateway<br/>:14130"]
  G --> O["A2A Orchestrator<br/>:14110"]
  C["demo.mjs"] --> O
  C2["curl / другой клиент"] --> G

  classDef a2a fill:#dcfce7,stroke:#16a34a,color:#14532d;
  class I,G,O a2a;
```

- **Gateway** (`agentgateway:v1.8.1`) слушает `14130`, применяет A2A-политику и
  проксирует в `a2a-orchestrator:8000`. Он же переписывает Agent Card.
- **Inspector** (`a2a-inspector:v1.0.0-alpha.2`) открывает карточку через
  gateway и позволяет отправлять сообщения вручную. В compose ему передан
  `--auth Bearer $A2A_BEARER_TOKEN`: gateway проксирует заголовок в
  `a2a-orchestrator`, иначе `message:send` вернёт `401`.
  Для обычного ответа одним блоком снимите галочку **Stream** под полем
  сообщения: streaming присылает текстовые delta отдельными parts, и Inspector
  показывает их по одной. Non-streaming `message:send` возвращает один артефакт
  `response` с одним part.
- `demo.mjs` ходит напрямую в `14110`, поэтому не зависит от gateway.

Проверено: `POST /message:send` через `14130` возвращает task так же, как
напрямую в `14110`. Inspector — alpha, в логах gateway могут быть
предупреждения о probe-запросах; на основной путь это не влияет.

## 9. Ограничения и нюансы

- **Bearer-аутентификация включена.** Адаптеры требуют `A2A_BEARER_TOKEN`, а
  `a2a_call` передаёт его в заголовке `Authorization`. Порты A2A опубликованы
  только на loopback; в кластере это дополнительно закрывается NetworkPolicy/mTLS.
- **Отмена поддерживается адаптером,** но `demo.mjs` её не вызывает: если клиент
  оборвал соединение, доменная задача может продолжить работу.
- **Задачи персистентны** в SQLite внутри volume `/data`; рестарт контейнера
  историю не теряет.
- **Лимит вопроса — 16 000 символов.**
- **`A2A_PUBLIC_URL` — loopback.** Для клиентов с другой машины нужен внешний
  URL или gateway; текущая схема рассчитана на локальный стенд.
- **Артефакт называется `response`.** Отдельного `delegations` адаптер не
  формирует: `taskId` и статусы возвращает плагин `a2a_call`, а промпт требует
  перечислить их в разделе «Источники».
- **Бюджеты таймаутов складываются.** Домен — 900 с, один `a2a_call` — до
  960 с, адаптер оркестратора — 1500 с. При нескольких последовательных
  делегированиях суммарное время может превысить 1500 с; при росте N увеличьте
  `OPENCODE_TIMEOUT` оркестратора и таймаут клиента.
- **Качество сводки — на LLM.** Код гарантирует транспорт, статусы и артефакты,
  но не правильность финального текста.

## 10. Как проверить

Запуск:

```powershell
powershell -File scripts/bootstrap.ps1 -WithOrchestration
```

Карточка:

```powershell
curl.exe -s http://127.0.0.1:14110/.well-known/agent-card.json
curl.exe -s http://127.0.0.1:14130/.well-known/agent-card.json
```

Проверка отклонения без вызова модели (пустой вопрос):

```powershell
$token = (Get-Content .env | Where-Object { $_ -match '^A2A_BEARER_TOKEN=' }) -replace '^A2A_BEARER_TOKEN=',''
$body = '{"message":{"messageId":"11111111-1111-1111-1111-111111111111","role":"ROLE_USER","parts":[{"text":""}]},"configuration":{"blocking":true}}'
curl.exe -s -X POST http://127.0.0.1:14110/message:send `
  -H "Content-Type: application/a2a+json" `
  -H "A2A-Version: 1.0" `
  -H "Authorization: Bearer $token" `
  -d $body
```

Ответ должен быть `TASK_STATE_REJECTED`.

Полный прогон:

```powershell
node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
```

`demo.mjs` печатает ответ оркестратора, а с `--report` сохраняет HTML-отчёт.
Отдельный регрессионный прогон маршрутизации и оффтопа:

```powershell
node containers/orchestrator/eval/run.mjs
node containers/orchestrator/eval/run.mjs --case off-topic-weather
```

Кейсы лежат в `containers/orchestrator/langfuse/orchestrator-routing-dataset.json`:
0 делегирований (оффтоп, мета-вопрос), 1 (IPAM или Routing), 2 (оба домена) и
частичный оффтоп. Скрипт парсит строки `- <domain>: taskId=<id>` из раздела
«Источники» и завершается с ненулевым кодом при расхождении.

## 11. A2A и MCP: кто за что отвечает

| Вопрос | MCP | A2A |
|---|---|---|
| Кто даёт данные и инструменты? | Да | Нет |
| Кто вызывает инструмент? | OpenCode-агент | Нет |
| Кто делегирует задачу другому агенту? | Нет | Да |
| Кто возвращает task/status/artifacts? | Нет | Да |
| Кто хранит Agent Card? | Нет | Да |
| Кто обеспечивает read-only? | Политики + состав MCP | Политики доменных агентов |

Проще говоря: **MCP — это руки агента, A2A — это его коллеги.**
