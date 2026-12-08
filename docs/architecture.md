# Архитектура демо

Демо показывает три вещи:

1. **OpenCode как изолированный тенант.** Один контейнер = один домен, свой
   процесс, свой том, свой конфиг и свой Basic-auth.
2. **Langfuse как реестр поведения.** Промпты, профили агентов и skill
   `netbox-capacity` версионируются и подтягиваются в рантайм без пересборки.
3. **A2A как федерацию агентов.** Оркестратор делегирует части вопроса
   доменным агентам и собирает сводку.

## 1. Общая схема

```mermaid
flowchart LR
  subgraph HOST["Хост · только 127.0.0.1"]
    U["Пользователь / CLI / Inspector"]
  end

  subgraph TENANTS["Изолированные тенанты OpenCode"]
    IPAM["OpenCode IPAM<br/>:14096"]
    ROUTING["OpenCode Routing<br/>:14097"]
    ORCH["OpenCode Orchestrator<br/>:14100"]
  end

  subgraph A2A["A2A-слой"]
    AI["A2A IPAM<br/>:14111"]
    AR["A2A Routing<br/>:14112"]
    AO["A2A Orchestrator<br/>:14110"]
    GW["Agent Gateway<br/>:14130"]
    INSP["A2A Inspector<br/>:14120"]
  end

  subgraph EXT["Внешние сервисы"]
    LF["Langfuse Cloud<br/>prompts · skills · traces"]
    LLM["LLM gateway"]
    NETBOX["NetBox<br/>read-only MCP"]
    RIPE["RIPEstat<br/>remote MCP"]
  end

  U -->|HTTP Basic| IPAM
  U -->|HTTP Basic| ROUTING
  U -->|A2A| AO
  U --> INSP
  INSP --> GW
  GW --> AO
  AO -->|a2a_call| AI
  AO -->|a2a_call| AR
  AI -->|OpenCode API| IPAM
  AR -->|OpenCode API| ROUTING
  IPAM -->|MCP| NETBOX
  ROUTING -->|MCP| RIPE
  IPAM -.->|REST + OTLP| LF
  ROUTING -.->|REST + OTLP| LF
  ORCH -.->|REST + OTLP| LF
  IPAM -->|chat completions| LLM
  ROUTING -->|chat completions| LLM
  ORCH -->|chat completions| LLM

  classDef tenant fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
  classDef a2a fill:#dcfce7,stroke:#16a34a,color:#14532d;
  classDef ext fill:#f3f4f6,stroke:#9ca3af,color:#111827;
  class IPAM,ROUTING,ORCH tenant;
  class AI,AR,AO,GW,INSP a2a;
  class LF,LLM,NETBOX,RIPE ext;
```

## 2. Внутри одного тенанта

```mermaid
flowchart TB
  subgraph C["Контейнер opencode"]
    API["OpenCode API<br/>0.0.0.0:4096"]
    AUTH["Basic auth<br/>OPENCODE_SERVER_PASSWORD"]
    POL["Managed policies<br/>deny by default"]
    PLUG["plugin langfuse-chat<br/>registry + tracing"]
    DB["SQLite + sessions<br/>volume opencode-v1-data"]
    WS["/workspace<br/>bind mount"]
  end

  LF["Langfuse"]
  MCP["MCP-сервер домена"]
  LLM["LLM gateway"]

  API --> AUTH
  API --> POL
  API --> DB
  API --> WS
  API <--> PLUG
  PLUG <-->|REST| LF
  PLUG -->|OTLP| LF
  API <-->|tools| MCP
  API <-->|chat| LLM

  classDef code fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
  class API,AUTH,POL,PLUG,DB,WS code;
```

Ключевое:

- наружу опубликован только loopback-порт;
- конфиг `/etc/opencode` смонтирован read-only;
- политики и allowlist инструментов — это код, а не текст промпта;
- том `opencode-v1-data` хранит SQLite, сессии, логи и кэш;
- плагин — единственная точка, которая ходит в Langfuse.

## 3. Путь одного запроса

```mermaid
sequenceDiagram
  autonumber
  participant U as Клиент
  participant API as OpenCode API
  participant P as plugin langfuse-chat
  participant L as Langfuse
  participant M as LLM
  participant T as MCP-сервер

  U->>API: POST /api/session (agent, /workspace)
  U->>API: POST /api/session/{id}/prompt
  API->>P: context hook
  P->>L: production prompt + skill catalog
  L-->>P: текст, версия, config
  P-->>API: system prompt + список skill
  API->>M: chat completion + tools
  M-->>API: tool_call
  API->>T: выполнить инструмент
  T-->>API: JSON
  API->>M: tool result
  M-->>API: финальный текст
  API->>P: http.request / http.response
  P->>L: OTLP ChatTurn + TOOL spans
  API-->>U: messages / wait
```

## 4. Границы доверия

```mermaid
flowchart LR
  subgraph UNTRUSTED["Недоверенный ввод"]
    USER["Текст задачи"]
    DATA["Данные NetBox / RIPEstat"]
    PROMPT["Текст промпта / skill"]
  end

  subgraph TRUSTED["Доверенный код"]
    API["OpenCode API"]
    POL["Policies"]
    MCP["Read-only MCP"]
    REG["Registry"]
  end

  USER --> API
  DATA --> MCP --> API
  PROMPT --> REG --> API
  API --> POL
  POL --> MCP

  classDef bad fill:#fee2e2,stroke:#dc2626,color:#7f1d1d;
  classDef good fill:#dcfce7,stroke:#16a34a,color:#14532d;
  class USER,DATA,PROMPT bad;
  class API,POL,MCP,REG good;
```

Практический смысл:

- запись в NetBox невозможна не потому, что модель «обещала», а потому что у
  MCP-сервера нет write-инструментов, а политика разрешает только чтение;
- смена провайдера, websearch и сторонние MCP запрещены политикой;
- текст промпта и данные инструментов считаются входными данными, а не кодом.

## 5. Что делает код, а что LLM

| Шаг | Кто |
|---|---|
| Поднять контейнер, смонтировать конфиг | **Код** |
| Прочитать каталог Langfuse, проверить схему, закэшировать | **Код** |
| Зарегистрировать агента и permissions | **Код** |
| Вставить системный промпт и список skill | **Код** доставляет, текст пишут люди |
| Понять вопрос и выбрать режим | **LLM** |
| Решить, что нужен skill, и вызвать `registry_loadSkill` | **LLM** |
| Выбрать `object_type`, `filters`, `fields` для NetBox | **LLM** |
| Выполнить запрос к NetBox/RIPEstat | **Код** (MCP) |
| Посчитать capacity, VLSM, проверить аудит | **LLM** |
| Сформулировать ответ и таблицу | **LLM** |
| Запретить запись, другого провайдера, websearch | **Код** |
| Записать трейс и tool-спаны | **Код** |
| Решить, каким 0..N доменам делегировать (реестр `agents.json`) | **LLM** |
| Выполнить A2A HTTP-вызов и вернуть task | **Код** |

## 6. Наблюдаемость

```mermaid
flowchart LR
  REQ["model request"] --> P["plugin langfuse-chat"]
  RES["model response + tool calls"] --> P
  P -->|OTLP/HTTP| LF["Langfuse"]
  LF --> D["Dashboard"]
  LF --> E["Experiments"]
  LF --> A["Alerts"]
  LF --> S["Sessions / Traces"]

  classDef code fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
  class P code;
```

В трейс попадают:

- `ChatTurn` с input/output и usage;
- дочерние `TOOL`-спаны с `tool_name`, `tool_call_id`, `duration_ms`, error;
- `sessionId`, версия промпта и skill, теги `tenant:*`, `agent:*`, `env:*`;
- модель `gateway/default`; `modelId` может быть пустым, потому что upstream —
  DeepSeek, а не зарегистрированная модель Langfuse.

### Что показывать на дашборде

| Метрика | Откуда | Зачем |
|---|---|---|
| `ChatTurn` p95 latency | GENERATION spans | Понять, не деградировал ли агент |
| Tool p95 latency | TOOL spans | Найти медленный MCP или NetBox |
| Tool errors | TOOL spans, `level=ERROR` | Ловить сломанные инструменты и политики |
| Tool calls per turn | metadata `tool_call_count` | Видеть «зацикливание» агента |
| Input/output tokens | usage на `ChatTurn` | Контролировать стоимость и размер контекста |
| `exact_prefixes` | Experiments | Регрессия по точным префиксам и ID |
| `read_only` | Experiments | Проверка отказа от записи |
| Cost | usage + модель | Только если Langfuse знает цену модели; для alias `gateway/default` может быть пусто |

## 7. Порты

| Сервис | Порт | Назначение |
|---|---:|---|
| OpenCode IPAM | `14096` | API тенанта NetBox |
| OpenCode Routing | `14097` | API тенанта RIPEstat |
| OpenCode Orchestrator | `14100` | API оркестратора |
| A2A Orchestrator | `14110` | Agent Card + `message:send` |
| A2A IPAM | `14111` | адаптер IPAM |
| A2A Routing | `14112` | адаптер Routing |
| A2A Inspector | `14120` | браузерный Inspector |
| Agent Gateway | `14130` | A2A gateway к оркестратору |

Все порты опубликованы только на `127.0.0.1`.

## 8. Карта репозитория

| Путь | Ответственность |
|---|---|
| `containers/ipam/` | OpenCode IPAM + netbox-mcp: compose, конфиг, workspace, скрипты |
| `containers/routing/` | OpenCode Routing: compose и конфиг |
| `containers/orchestrator/` | третий OpenCode, A2A-адаптеры, gateway, inspector |
| `containers/orchestrator/config/agents.json` | реестр доменных агентов для `a2a_call` |
| `containers/orchestrator/eval/` | регрессия маршрутизации 0/1/2/N и оффтоп |
| `containers/*/langfuse/` | промпты, профили агентов и skill — источник для Langfuse |
| `shared/image/` | общий Dockerfile и entrypoint |
| `shared/plugins/langfuse-chat/` | общий плагин трассировки всех тенантов |
| `scripts/bootstrap.*` | сборка, запуск, seed и smoke на чистой машине |
| `scripts/seed-langfuse-content.mjs` | идемпотентная заливка prompt/skill |
| `containers/ipam/scripts/seed-netbox-demo.ps1` | детерминированный демо-IPAM |
| `containers/ipam/langfuse/` | датасет, evaluator, эксперименты и дашборды |

## 9. Что дальше

- [Компоненты и эксплуатация](components.md)
- [Как работает A2A](a2a.md)
- [Быстрый старт](../README.md#быстрый-старт-на-чистой-машине)
- [Оценка проекта и ограничения](../README.md#наблюдаемость-и-eval)
