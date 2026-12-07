# A2A для OpenCode

Можно ли поручить отдельному OpenCode разделить один вопрос между IPAM и публичной маршрутизацией и собрать сводку из двух независимых ответов?

Самый короткий путь из корня репозитория:

```powershell
powershell -File scripts/bootstrap.ps1 -WithOrchestration
```

Скрипт собирает образ, заливает `agent-network-orchestrator` из
`seed/langfuse` в проект Langfuse оркестратора, поднимает три A2A-адаптера и
запускает smoke-тесты IPAM/Routing.

Подробная схема протокола, состояний задачи и ограничений:
[`docs/a2a.md`](../../docs/a2a.md).

Стенд использует работающие OpenCode IPAM и OpenCode Routing из корневого README. Compose поднимает третий OpenCode из того же локального образа и три отдельных контейнера A2A. Адаптеры используют официальный Python SDK A2A и OpenCode V2 API.

Профиль `agent-network-orchestrator` в проекте Langfuse `orchestrator-opencode-runtime` управляет выбором доменов и сводкой. Профиль должен иметь метку `production` и тег `opencode-orchestrator`. В `config.opencode.tools` указаны `a2a_call` для вызовов доменов и `registry_loadSkill` для чтения навыков из того же проекта. Чтобы навык был доступен агенту, опубликуйте его с тем же тегом и меткой `production`.

Для подключения проекта задайте в `.env` значения `LANGFUSE_ORCHESTRATOR_BASE_URL`, `LANGFUSE_ORCHESTRATOR_PUBLIC_KEY` и `LANGFUSE_ORCHESTRATOR_SECRET_KEY`. Экспорт трассировки можно отключить через `LANGFUSE_ORCHESTRATOR_TRACING_ENABLED=false`.

Из корня проекта в PowerShell:

```powershell
docker compose --env-file .env -f scripts/orchestration-demo/compose.yml -f scripts/orchestration-demo/compose.a2a.yml build a2a-orchestrator
docker compose --env-file .env -f scripts/orchestration-demo/compose.yml -f scripts/orchestration-demo/compose.a2a.yml up -d --wait --pull never a2a-orchestrator
node scripts/orchestration-demo/demo.mjs --report scripts/orchestration-demo/demo-run.html
```

| Агент | A2A по HTTP+JSON 1.0 |
| --- | --- |
| Orchestrator | `http://127.0.0.1:14110` |
| IPAM | `http://127.0.0.1:14111` |
| Routing | `http://127.0.0.1:14112` |

Каждый агент публикует `GET /.well-known/agent-card.json`, `POST /message:send`, `POST /message:stream` и `GET /tasks/{id}`. В режиме **Stream** Inspector получает события статуса задачи и готовые артефакты. Порты опубликованы на loopback. Задачи хранятся в памяти контейнера A2A.

CLI обращается только к A2A Orchestrator. OpenCode получает вопрос, выбирает домены, вызывает `a2a_call` и составляет сводку. A2A-адаптер передаёт вопрос в OpenCode и возвращает итог в артефакте `answer`. В артефакт `delegations` попадают статусы и ID из фактических результатов `a2a_call`. Вопрос можно передать в CLI позиционным аргументом. `--report` записывает результат прогона в HTML.

## Inspector и Gateway

```powershell
docker compose --env-file .env -f scripts/orchestration-demo/compose.yml -f scripts/orchestration-demo/compose.a2a.yml up -d --wait a2a-inspector
docker logs opencode-orchestration-demo-a2a-inspector-1
```

Для входа в Inspector откройте ссылку из логов, заменив порт `8080` на `14120` и сохранив параметр `token`. Inspector открывает Agent Card оркестратора через Gateway. Для других локальных клиентов Gateway доступен на `http://127.0.0.1:14130`, а его Agent Card на `http://127.0.0.1:14130/.well-known/agent-card.json`.

Чтобы остановить A2A-сервисы и браузерный стенд, сохранив работающие рантаймы OpenCode, выполните:

```powershell
docker compose --env-file .env -f scripts/orchestration-demo/compose.yml -f scripts/orchestration-demo/compose.a2a.yml stop a2a-inspector a2a-gateway a2a-orchestrator a2a-ipam a2a-routing
```
