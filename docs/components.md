# Компоненты и эксплуатация

Одна страница: что за компонент, зачем он нужен, на чём работает, как им управлять,
где у него «морда» и как проверить, что он жив.

Все команды выполняются из корня репозитория. Для compose всегда передаём
`--env-file .env`.

## 1. Рантайм и агенты

| Компонент | Назначение | Стек | Как управлять | Морда | Как тестировать |
|---|---|---|---|---|---|
| **OpenCode IPAM** (`opencode` в `containers/ipam`) | Тенант `network-design`: NetBox, сайты, префиксы, IP-адреса, демо-пул OpenCode Demo | `opencode-runtime:local` (OpenCode 1.19.6) + плагин `langfuse-chat` | `docker compose --env-file .env -f containers/ipam/compose.yml up -d`, `logs -f opencode`, `down` | Web UI: `http://127.0.0.1:14096/`; OpenAPI JSON: `.../doc` (curl, `Accept: application/json`, Basic `opencode:<OPENCODE_SERVER_PASSWORD>`) | `docker compose --env-file .env -f containers/ipam/compose.yml exec -T opencode opencode-runtime-smoke`; `containers/ipam/scripts/ask-netbox.ps1`; `GET /api/agent` |
| **NetBox MCP** (`netbox-mcp`) | Read-only MCP-мост к NetBox для IPAM-агента | Python, FastMCP, образ `netboxlabs/netbox-mcp-server:1.5.0` | Тот же compose: `up -d netbox-mcp`, `logs netbox-mcp`, `up -d --force-recreate netbox-mcp` после смены токена | Нет; внутренний `http://netbox-mcp:8000/mcp` | `docker logs`; `GET https://demo.netbox.dev/api/` с `NETBOX_TOKEN`; `seed-netbox-demo.ps1 -DryRun`; вопрос через `ask-netbox.ps1` |
| **OpenCode Routing** (`opencode` в `containers/routing`) | Тенант `internet-routing`: RIPEstat, ASN, BGP, анонсы | `opencode-runtime:local` + MCP `ripestat` (Pipeworx) | `docker compose --env-file .env -f containers/routing/compose.yml up -d`, `logs -f opencode` | Web UI: `http://127.0.0.1:14097/`; OpenAPI JSON: `.../doc` (curl) | `docker compose --env-file .env -f containers/routing/compose.yml exec -T opencode opencode-runtime-smoke internet-routing`; вопрос про AS13335 |
| **OpenCode Orchestrator** (`orchestrator` в `containers/orchestrator`) | Консьерж: выбирает 0..N доменных агентов, вызывает их и собирает сводку | `opencode-runtime:local` + V1-плагин `langfuse-chat` (инструмент `a2a_call`) + Langfuse-профиль | `docker compose --env-file .env -f containers/orchestrator/compose.yml -f containers/orchestrator/compose.a2a.yml up -d orchestrator`; рестарт после правки `config/agents.json` или плагина | Web UI: `http://127.0.0.1:14100/`; OpenAPI JSON: `.../doc` (curl) | `node containers/orchestrator/demo.mjs`; `node containers/orchestrator/eval/run.mjs`; `GET /api/agent` |
| **A2A Orchestrator** (`a2a-orchestrator`) | A2A-фасад над OpenCode Orchestrator: task/status/artifacts | Python 3.12, FastAPI/uvicorn, upstream `opencode-a2a` (pinned commit), SQLite | `docker compose --env-file .env -f containers/orchestrator/compose.yml -f containers/orchestrator/compose.a2a.yml up -d a2a-orchestrator` | Agent Card: `http://127.0.0.1:14110/.well-known/agent-card.json`; A2A `:14110` | `demo.mjs`, `eval/run.mjs`, curl `POST /message:send` с `Authorization: Bearer $A2A_BEARER_TOKEN` |
| **A2A IPAM** (`a2a-ipam`) | A2A-адаптер к IPAM-тенанту | То же, upstream `opencode-a2a` | В составе orchestrator compose; `up -d a2a-ipam` | Agent Card: `http://127.0.0.1:14111/.well-known/agent-card.json` | Косвенно: `eval/run.mjs --case single-ipam`; логи `a2a-ipam` |
| **A2A Routing** (`a2a-routing`) | A2A-адаптер к Routing-тенанту | То же, upstream `opencode-a2a` | В составе orchestrator compose; `up -d a2a-routing` | Agent Card: `http://127.0.0.1:14112/.well-known/agent-card.json` | Косвенно: `eval/run.mjs --case single-routing`; вопрос про AS13335 |
| **Agent Gateway** (`a2a-gateway`) | A2A-политика и прокси к оркестратору, переписывание Agent Card | `agentgateway:v1.8.1`, конфиг `containers/orchestrator/a2a/gateway.yaml` | `up -d a2a-gateway`; правка YAML + рестарт | `http://127.0.0.1:14130/.well-known/agent-card.json` | `curl` карточки через gateway; `POST /message:send` через `:14130` |
| **A2A Inspector** (`a2a-inspector`) | Браузерный ручной клиент A2A: карточка, сообщения, статусы | `a2a-inspector:v1.0.0-alpha.2` | `up -d a2a-inspector`; ссылка с токеном в `docker logs a2a-inspector`; в compose уже передан `--auth Bearer $A2A_BEARER_TOKEN` | `http://127.0.0.1:14120` | Открыть Inspector, отправить вопрос, посмотреть task/artifacts; для одного ответа снять **Stream** |
| **Общий образ** (`opencode-runtime:local`) | База для всех трёх OpenCode-тенантов: OpenCode, entrypoint, smoke, плагин Langfuse | `shared/image/Dockerfile`, базовый `ghcr.io/anomalyco/opencode:1.19.6` | `docker compose --env-file .env -f containers/ipam/compose.yml build opencode`; обычно через `scripts/bootstrap.ps1` | Нет | `docker run --rm ... opencode-runtime-smoke` не нужен: smoke гоняется внутри контейнера |
| **Плагин `langfuse-chat`** | Подтягивает prompt/skill из Langfuse, добавляет `registry_loadSkill`, в V1 также `a2a_call` из `agents.json`, экспортирует трейсы по OTLP | TypeScript, OpenCode plugin; V1-версия в `shared/plugins/langfuse-chat/v1` | Меняется в `shared/plugins/langfuse-chat`; попадает в образ при сборке; промпты сидятся отдельно | Langfuse UI (трейсы, prompt-версии) | `node scripts/seed-langfuse-content.mjs --check`; смотреть трейсы в Langfuse |
| **Плагин `a2a-call`** | V2-версия инструмента `a2a_call`: реестр агентов, bearer, таймаут, лимит делегирований | TypeScript, OpenCode plugin; реестр `containers/orchestrator/config/agents.json` | Не загружается в OpenCode 1.19.6; активна V1-версия в `shared/plugins/langfuse-chat/v1`. Оставлен для перехода на V2 | Нет | `eval/run.mjs` проверяет активный V1-инструмент |
| **`experiments/v1`** | Отдельный V1-стенд для сравнения с текущим рантаймом | Отдельный compose, образ `ghcr.io/anomalyco/opencode:1.19.6` | `docker compose --env-file .env -f experiments/v1/compose.yml up -d`; сейчас остановлен | OpenCode API `:14296` | Ручные вопросы из `experiments/v1/*.json` |

## 2. Внешние зависимости

| Компонент | Назначение | Стек | Как управлять | Морда | Как тестировать |
|---|---|---|---|---|---|
| **NetBox demo** | Источник истины по IPAM: сайты, префиксы, IP, тенанты | Django/Python, `https://demo.netbox.dev/` | Токены в `.env` (`NETBOX_TOKEN`, `NETBOX_SEED_TOKEN`); seed-скрипт; демо сбрасывается ночью | Веб-UI `https://demo.netbox.dev/` | `curl -H "Authorization: Bearer <token>" https://demo.netbox.dev/api/`; `seed-netbox-demo.ps1 -DryRun` |
| **Langfuse Cloud** | Промпты, skills, датасеты, evaluator, трейсы, дашборды | SaaS, `LANGFUSE_BASE_URL` | Ключи проектов в `.env`; `node scripts/seed-langfuse-content.mjs`; датасеты/дашборды — отдельными скриптами | Веб-UI Langfuse | `seed-langfuse-content.mjs --check`; трейсы; `experiment/run.mjs`; `create-eval-rule.mjs` |
| **RIPEstat MCP** | Публичные данные BGP/ASN для Routing | Remote MCP, `https://gateway.pipeworx.io/ripe-stat/mcp?meta=0` | Внешний сервис; URL в `containers/routing/config/opencode.jsonc` | Нет (MCP) | Вопрос Routing-агенту про AS13335; логи `opencode-routing` |
| **LLM gateway** | OpenAI-compatible модель для всех агентов | Внешний API, `LLM_BASE_URL` + `LLM_MODEL_ID` | `.env`; проверить ключ и модель; после смены — рестарт тенантов | Нет | `GET /api/model` внутри OpenCode; smoke проверяет, что модель сконфигурирована |

## 3. Инструменты и тестовая обвязка

| Инструмент | Назначение | Стек | Команда |
|---|---|---|---|
| `scripts/bootstrap.ps1` / `.sh` / `.cmd` | Сборка образа, запуск IPAM/NetBox, seed Langfuse и NetBox, smoke, опционально A2A | PowerShell 5.1 / bash | `powershell -File scripts/bootstrap.ps1 -Check`; `... -WithOrchestration -RunDemo` |
| `scripts/seed-langfuse-content.mjs` | Идемпотентно синхронизирует prompts/skills из `containers/*/langfuse` в Langfuse | Node.js | `node scripts/seed-langfuse-content.mjs --check`; `--project orchestrator` |
| `containers/ipam/scripts/seed-netbox-demo.ps1` | Детерминированный демо-IPAM: пул, сайты, `/24`, `/26`, шлюзы | PowerShell | `powershell -File ... -DryRun`; без `-DryRun` — применить |
| `containers/ipam/scripts/ask-netbox.ps1` | Один вопрос IPAM-агенту через OpenCode API | PowerShell | `powershell -File ... -Question "..."` |
| `containers/orchestrator/demo.mjs` | Полный A2A-прогон через orchestrator, HTML-отчёт | Node.js | `node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html` |
| `containers/orchestrator/eval/run.mjs` | Регрессия маршрутизации: 0/1/2/N делегирований, оффтоп, частичный оффтоп | Node.js | `node containers/orchestrator/eval/run.mjs`; `--case off-topic-weather` |
| `containers/ipam/langfuse/experiment/run.mjs` | Langfuse-эксперимент по датасету NetBox capacity | Node.js + Langfuse SDK + OTel | `npm ci --prefix containers/ipam/langfuse/experiment`; `node containers/ipam/langfuse/experiment/run.mjs` |
| `containers/ipam/langfuse/seed-langfuse-dataset.ps1` | Создание/обновление датасета capacity | PowerShell | `powershell -File ... -DryRun`; без флага — применить |
| `containers/ipam/langfuse/seed-langfuse-evaluator.ps1` | Регистрация evaluator в Langfuse | PowerShell | `powershell -File ...` |
| `containers/ipam/langfuse/create-dashboard.mjs` | Дашборд метрик в Langfuse | Node.js | `node ...` |
| `containers/ipam/langfuse/create-eval-rule.mjs` | Правило запуска evaluator на эксперименты | Node.js | `node ...` |
| `shared/smoke.sh` | Health + регистрация агента + сессия без запуска модели | sh/curl/jq; в образе `opencode-runtime-smoke` | `docker compose ... exec -T opencode opencode-runtime-smoke [agent]` |
| `containers/orchestrator/a2a/gateway.yaml` | Конфиг Agent Gateway: bind 8080 → `a2a-orchestrator:8000` | YAML | Правка + `docker compose ... up -d a2a-gateway` |

## 4. Порты и доступы

| Порт | Компонент | Доступ | Авторизация |
|---|---|---|---|
| `14096` | OpenCode IPAM (web UI + API) | loopback | Basic `opencode:<OPENCODE_SERVER_PASSWORD>` |
| `14097` | OpenCode Routing (web UI + API) | loopback | Basic `opencode:<OPENCODE_SERVER_PASSWORD>` |
| `14100` | OpenCode Orchestrator (web UI + API) | loopback | Basic `opencode:<OPENCODE_SERVER_PASSWORD>` |
| `14110` | A2A Orchestrator | loopback | `Authorization: Bearer <A2A_BEARER_TOKEN>` |
| `14111` | A2A IPAM | loopback | `Authorization: Bearer <A2A_BEARER_TOKEN>` |
| `14112` | A2A Routing | loopback | `Authorization: Bearer <A2A_BEARER_TOKEN>` |
| `14120` | A2A Inspector | loopback | токен из логов Inspector |
| `14130` | Agent Gateway | loopback | проксирует в A2A Orchestrator, поэтому нужен bearer |
| `8000` | MCP / A2A внутри compose | только сеть Docker | `NETBOX_MCP_AUTH_TOKEN` / `A2A_BEARER_TOKEN` |
| `4096` | OpenCode внутри контейнера | только сеть Docker | Basic |
| `443` | NetBox, Langfuse, RIPEstat, LLM | внешний | ключи/токены сервисов |

`/` у OpenCode — это веб-клиент. `/doc` — OpenAPI JSON, а не экран: браузер
запрашивает HTML, попадает в SPA-роутер и получает `Unrecognised route!`.
Для `/doc` используйте `curl` с `Accept: application/json` и Basic auth.

## 5. Типовые операции

| Задача | Что сделать |
|---|---|
| Поднять всё с нуля | `powershell -File scripts/bootstrap.ps1 -WithOrchestration` |
| Пересобрать общий образ | `docker compose --env-file .env -f containers/ipam/compose.yml build opencode` |
| Поднять только IPAM | `docker compose --env-file .env -f containers/ipam/compose.yml up -d` |
| Поднять только Routing | `docker compose --env-file .env -f containers/routing/compose.yml up -d` |
| Поднять только A2A-стенд | `docker compose --env-file .env -f containers/orchestrator/compose.yml -f containers/orchestrator/compose.a2a.yml up -d --wait` |
| Остановить A2A, оставить тенантов | `docker compose ... stop a2a-inspector a2a-gateway a2a-orchestrator a2a-ipam a2a-routing` |
| Сменить токен NetBox | Правка `.env` → `docker compose --env-file .env -f containers/ipam/compose.yml up -d netbox-mcp` → при необходимости seed |
| Обновить промпт оркестратора | Правка `containers/orchestrator/langfuse/prompts/agent-network-orchestrator.md` → `node scripts/seed-langfuse-content.mjs --project orchestrator`; новые сессии берут `production` |
| Добавить нового A2A-агента | Добавить сервис в `compose.a2a.yml`, запись в `containers/orchestrator/config/agents.json`, затем `up -d orchestrator` |
| Посмотреть логи | `docker compose ... logs -f <service>` или `docker logs <container>` |
| Проверить здоровье | `docker compose ... ps`; OpenCode `GET /doc`; `/api/info`; Agent Card |

## 6. Тома и сети

| Ресурс | Что хранит |
|---|---|
| `opencode-v1-data` | Состояние IPAM-тенанта: сессии, SQLite, кэш |
| `routing-v1-data` | Состояние Routing-тенанта |
| `orchestrator-data` | Состояние оркестратора |
| `a2a-orchestrator-data` | SQLite задач A2A-оркестратора |
| `a2a-ipam-data` | SQLite задач A2A-IPAM |
| `a2a-routing-data` | SQLite задач A2A-Routing |
| `opencode-runtime_default` | Сеть IPAM; external для оркестратора |
| `opencode-routing_default` | Сеть Routing; external для оркестратора |
| `opencode-orchestration-demo_default` | Сеть оркестратора и A2A-сервисов |
| `opencode-orchestration-demo_a2a` | Внутренняя сеть A2A (gateway, inspector, адаптеры) |

## 7. Быстрый чек-лист

```powershell
# 1. Конфиг и зависимости
powershell -File scripts/bootstrap.ps1 -Check

# 2. Полный подъём + A2A
powershell -File scripts/bootstrap.ps1 -WithOrchestration

# 3. Smoke тенантов
docker compose --env-file .env -f containers/ipam/compose.yml exec -T opencode opencode-runtime-smoke
docker compose --env-file .env -f containers/routing/compose.yml exec -T opencode opencode-runtime-smoke internet-routing

# 4. A2A: карточка, демо, регрессия
curl.exe -s http://127.0.0.1:14110/.well-known/agent-card.json
node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
node containers/orchestrator/eval/run.mjs

# 5. Langfuse: промпты и эксперимент
node scripts/seed-langfuse-content.mjs --check
node containers/ipam/langfuse/experiment/run.mjs
```

## 8. Известные ограничения

- **NetBox demo сбрасывается в 04:00 UTC.** Вместе с ним исчезают токены,
  тенант, тег, префиксы и шлюзы. После сброса: новые токены в `.env` →
  `up -d netbox-mcp` → `seed-netbox-demo.ps1`.
- **Промпты и skills живут в Langfuse.** Правка файлов в
  `containers/*/langfuse` не влияет на новые сессии, пока не выполнен
  `node scripts/seed-langfuse-content.mjs`; рантайм читает label `production`.
- **`two-domains` в eval зависит от стрима OpenCode—LLM.** При обрыве соединения
  A2A-задача завершается `TASK_STATE_FAILED`; раннер использует non-blocking
  `message:send` + polling, чтобы это было видно как статус, а не как зависший
  HTTP-запрос.
- **A2A-адаптеры — upstream-компонент.** Локальный `server.py` удалён; поведение
  task store, cancel и artifacts задаётся версией `opencode-a2a` в
  `shared/a2a/Dockerfile`.
