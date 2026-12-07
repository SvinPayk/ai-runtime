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
    AI-->>OC: task COMPLETED + artifact answer
  and
    OC->>AR: a2a_call(routing, question)
    AR->>R: POST /api/session + prompt
    R-->>AR: ответ агента
    AR-->>OC: task COMPLETED + artifact answer
  end
  OC-->>O: финальный текст
  O->>O: artifact answer + delegations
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
        "name": "delegations",
        "parts": [
          {
            "text": "[{\"domain\":\"ipam\",\"taskId\":\"...\",\"state\":\"TASK_STATE_COMPLETED\"}]"
          }
        ]
      },
      {
        "name": "answer",
        "parts": [{ "text": "Итоговая сводка..." }]
      }
    ]
  }
}
```

Артефакт `answer` — то, что читает клиент. Артефакт `delegations` — машинная
трассировка: какие домены реально вызывались и с каким `taskId`/статусом.

## 5. Состояния задачи

```mermaid
stateDiagram-v2
  [*] --> SUBMITTED
  SUBMITTED --> WORKING: start_work()
  SUBMITTED --> REJECTED: пустой или слишком длинный вопрос
  WORKING --> COMPLETED: add_artifact + complete()
  WORKING --> FAILED: исключение в адаптере
  COMPLETED --> [*]
  FAILED --> [*]
  REJECTED --> [*]
```

Практические правила:

- пустой вопрос или текст длиннее 16 000 символов → `TASK_STATE_REJECTED`;
- ошибка OpenCode/сети → `TASK_STATE_FAILED` с человекочитаемым сообщением;
- успех → `TASK_STATE_COMPLETED` и артефакты;
- `cancel` не поддерживается: `UnsupportedOperationError`.

## 6. Три адаптера

| Адаптер | Контейнер | Публичный URL | OpenCode | Агент |
|---|---|---|---|---|
| Orchestrator | `a2a-orchestrator` | `http://127.0.0.1:14110` | `http://orchestrator:4096` | `network-orchestrator` |
| IPAM | `a2a-ipam` | `http://127.0.0.1:14111` | `http://opencode:4096` в сети IPAM | `network-design` |
| Routing | `a2a-routing` | `http://127.0.0.1:14112` | `http://opencode:4096` в сети Routing | `internet-routing` |

Адаптер — тонкая прослойка на Python:

1. принимает A2A-сообщение;
2. создаёт временную сессию OpenCode с нужным агентом;
3. отправляет текст как prompt;
4. ждёт завершения через `/api/experimental/session/{id}/wait`;
5. читает сообщения и берёт текст ассистента;
6. складывает `answer` и `delegations` в артефакты;
7. удаляет временную сессию.

Задача хранится в `InMemoryTaskStore`: рестарт контейнера теряет историю задач.

## 7. Как оркестратор выбирает домены

`network-orchestrator` — обычный OpenCode-агент. Его профиль и промпт лежат в
Langfuse (`seed/langfuse/prompts/agent-network-orchestrator.*`), а инструмент
`a2a_call` добавляет плагин `scripts/orchestration-demo/config/plugins/a2a-call`.

Инструмент принимает:

```json
{
  "domain": "ipam",
  "question": "Назови один существующий /26 из пула OpenCode Demo"
}
```

и делает:

```http
POST http://a2a-ipam:8080/message:send
Content-Type: application/a2a+json
A2A-Version: 1.0
```

Если вопрос содержит независимые части для двух доменов, модель может вызвать
`a2a_call` дважды за один шаг. Дальше она обязана собрать сводку, сохранить
источники и явно указать ошибки доменов.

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
  проксирует в `a2a-orchestrator:8080`. Он же переписывает Agent Card.
- **Inspector** (`a2a-inspector:v1.0.0-alpha.2`) открывает карточку через
  gateway и позволяет отправлять сообщения вручную.
- `demo.mjs` ходит напрямую в `14110`, поэтому не зависит от gateway.

Проверено: `POST /message:send` через `14130` возвращает task так же, как
напрямую в `14110`. Inspector — alpha, в логах gateway могут быть
предупреждения о probe-запросах; на основной путь это не влияет.

## 9. Ограничения и нюансы

- **Нет аутентификации между агентами.** Порты A2A опубликованы только на
  loopback; в кластере это нужно закрывать NetworkPolicy/mTLS.
- **Нет отмены задач.** `cancel` возвращает `UnsupportedOperationError`.
- **Нет persistence.** `InMemoryTaskStore` живёт до рестарта.
- **Лимит вопроса — 16 000 символов.**
- **`A2A_PUBLIC_URL` — loopback.** Для клиентов с другой машины нужен внешний
  URL или gateway; текущая схема рассчитана на локальный стенд.
- **`ask_opencode` берёт первый assistant-текст.** Если модель сначала пишет
  преамбулу, в артефакт может попасть она; это известное ограничение демо.
- **`delegations` парсится из tool-результатов.** Формат зависит от сообщений
  OpenCode; при изменении API адаптер нужно обновить.
- **`/api/experimental/session/{id}/wait`** — экспериментальный endpoint
  OpenCode 2.4.4. При обновлении рантайма проверяйте контракт.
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
$body = '{"message":{"messageId":"11111111-1111-1111-1111-111111111111","role":"ROLE_USER","parts":[{"text":""}]},"configuration":{"blocking":true}}'
curl.exe -s -X POST http://127.0.0.1:14110/message:send `
  -H "Content-Type: application/a2a+json" `
  -H "A2A-Version: 1.0" `
  -d $body
```

Ответ должен быть `TASK_STATE_REJECTED`.

Полный прогон:

```powershell
node scripts/orchestration-demo/demo.mjs --report scripts/orchestration-demo/demo-run.html
```

`demo.mjs` печатает ответ оркестратора и таблицу делегирований, а с `--report`
сохраняет HTML-отчёт.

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
