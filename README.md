# opencode-runtime

Локальный образ и Compose-стенд для изолированного тенанта на OpenCode V2.
Один контейнер = один тенант: свой процесс, свой том с сессиями, свой конфиг и
свои секреты. Наружу публикуется только loopback-порт.

## Что внутри

Один образ OpenCode запускается с тремя конфигурациями в одном репозитории.
Каждый контейнер обслуживает свой сетевой домен и получает его профили
агентов и скиллы из Langfuse через один общий плагин.

| Домен | OpenCode | MCP | Тег в Langfuse | Конфигурация |
|---|---|---|---|---|
| Инвентаризация и IPAM | `localhost:14096` в текущем демо | NetBox, только чтение | `opencode-ipam` | `containers/ipam/compose.yml`, `containers/ipam/config/opencode.jsonc` |
| Публичная маршрутизация | `localhost:14097` | RIPEstat через Pipeworx | `opencode-routing` | `containers/routing/compose.yml`, `containers/routing/config/opencode.jsonc` |
| A2A-оркестрация | `localhost:14100` | IPAM/Routing через A2A | `opencode-orchestrator` | `containers/orchestrator/*` |

```mermaid
flowchart LR
    LF1["netbox-opencode-runtime"] -->|REST| IPAM["OpenCode IPAM · 14096"]
    IPAM -->|MCP| NetBox["NetBox"]
    LF2["ripe-opencode-runtime"] -->|REST| Routing["OpenCode Routing · 14097"]
    Routing -->|MCP| RIPE["RIPEstat"]
    LF3["orchestrator-opencode-runtime"] -->|REST| ORCH["OpenCode Orchestrator · 14100"]
    ORCH -->|A2A| IPAM
    ORCH -->|A2A| Routing
```

В текущем демо используются проекты Langfuse `netbox-opencode-runtime`,
`ripe-opencode-runtime` и `orchestrator-opencode-runtime`. Для нового
развёртывания задайте ключи проекта IPAM в
`LANGFUSE_IPAM_PUBLIC_KEY` / `LANGFUSE_IPAM_SECRET_KEY`, ключи проекта
Routing — в `LANGFUSE_ROUTING_PUBLIC_KEY` / `LANGFUSE_ROUTING_SECRET_KEY`, а
ключи оркестратора — в `LANGFUSE_ORCHESTRATOR_PUBLIC_KEY` /
`LANGFUSE_ORCHESTRATOR_SECRET_KEY`. Для разных регионов также задайте
соответствующие `*_BASE_URL`. Вариант с общим проектом использует общую пару
`LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` и теги для отбора содержимого.
Каждый контейнер живёт в своей папке `containers/<unit>/`: compose-файл,
managed-конфиг, рабочие скрипты и Langfuse-контент тенанта лежат рядом. Общие
артефакты (образ, плагин, smoke) вынесены в `shared/`.

```text
containers/ipam/          OpenCode IPAM + netbox-mcp
containers/routing/       OpenCode Routing
containers/orchestrator/  A2A-оркестратор, адаптеры, gateway, inspector
shared/image/             общий Dockerfile и entrypoint
shared/plugins/           общий плагин langfuse-chat
scripts/                  bootstrap.* и seed-langfuse-content.mjs
```

- `shared/image/Dockerfile` — образ на базе официального `ghcr.io/anomalyco/opencode`,
  версия закреплена (`1.19.6`), не `latest`.
- `containers/ipam/compose.yml` — сервисы `opencode` и `netbox-mcp`,
  healthcheck, named volume для данных, read-only bind-mount конфига и рабочей
  директории.
- `containers/ipam/config/opencode.jsonc` — managed-конфигурация:
  - провайдер только один — OpenAI-совместимый шлюз тенанта;
  - промпты и скиллы загружаются из Langfuse REST API с Basic auth;
  - NetBox MCP подключён как соседний контейнер по внутренней сети;
  - policies разрешают нужного провайдера, чтение реестра Langfuse
    и инструментов NetBox.
- `agent-network-design` и `agent-internet-routing` — опубликованные профили
  OpenCode в проектах NetBox и RIPEstat.
- `shared/plugins/langfuse-chat/index.ts` — локальный плагин,
  который загружает процедуры и отправляет в Langfuse `ChatTurn`.
- `shared/plugins/langfuse-chat/exporter.ts` — прямая отправка
  трейсов в Langfuse по OTLP/HTTP.
- `shared/image/entrypoint.sh` — обязательный пароль, сборка `LANGFUSE_AUTH` из
  пары ключей, запуск `opencode serve` на `0.0.0.0:4096`.
- `shared/smoke.sh` — проверка health, регистрации агента, создания сессии и
  постановки промпта в очередь.
- `containers/ipam/scripts/seed-netbox-demo.ps1` — идемпотентный сид демо-IPAM: пул `10.200.0.0/16`,
  по `/24` на сайт и по четыре `/26` на площадку.
- `containers/ipam/scripts/ask-netbox.ps1` — один запрос на естественном языке к агенту
  `network-design` через API, с автоматической уборкой временной сессии.
- `containers/<unit>/langfuse/` — версионируемые тексты промптов, профили
  агентов и skill рядом с контейнером; каждый каталог содержит свой
  `manifest.json`, а `scripts/seed-langfuse-content.mjs` обходит их все.
- `scripts/seed-langfuse-content.mjs` — идемпотентная заливка prompt/skill в
  Langfuse с тегами домена и меткой `production`.
- `scripts/bootstrap.ps1` / `scripts/bootstrap.sh` / `scripts/bootstrap.cmd` —
  сборка, запуск, seed и smoke-тесты на чистой машине.

## Документация

- [Архитектура и схемы](docs/architecture.md) — топология, путь запроса,
  границы доверия, разделение «код vs LLM», порты.
- [Компоненты и эксплуатация](docs/components.md) — назначение, стек,
  управление, «морды» и тесты всех компонентов.
- [Как работает A2A](docs/a2a.md) — Agent Card, `message:send`,
  task/status/artifacts, три адаптера, gateway и inspector.
- [Индекс документации](docs/README.md) — карта репозитория и три команды.

## Требования

- Docker Desktop (Windows/macOS) или Docker Engine с Compose v2 (Linux).
- OpenAI-совместимый LLM-шлюз (chat completions + tool calls).
- Проект Langfuse Cloud (EU по умолчанию) и его public/secret key. Для
  раздельных IPAM/Routing/Orchestrator — три проекта; можно начать с одного
  общего проекта.
- NetBox с API-токеном: публичное демо `https://demo.netbox.dev/` или свой
  инстанс. Демо сбрасывается ночью, поэтому для стабильного стенда лучше свой.
- Свободные loopback-порты `14096`, `14097`, `14100` и `14110–14130` для A2A;
  порты OpenCode меняются в `.env`.

## Быстрый старт на чистой машине

```powershell
Copy-Item .env.example .env
# заполните .env: OPENCODE_SERVER_PASSWORD, LLM_API_KEY, ключи Langfuse,
# NETBOX_URL, NETBOX_TOKEN, NETBOX_MCP_AUTH_TOKEN.
# Для A2A также LANGFUSE_ORCHESTRATOR_PUBLIC_KEY/SECRET_KEY.
powershell -ExecutionPolicy Bypass -File scripts/bootstrap.ps1
```

Если запускаете из `cmd.exe` или PowerShell блокирует `.ps1`:

```cmd
scripts\bootstrap.cmd
```

На Linux/macOS:

```bash
cp .env.example .env
# заполните .env
./scripts/bootstrap.sh
```

`bootstrap` идемпотентен: собирает образ, поднимает IPAM и NetBox MCP, заливает
промпты и skill из `containers/*/langfuse` в Langfuse, сидит демо-IPAM, запускает
Routing и оба smoke-теста. Повторный запуск не создаёт дубликаты. Если Node.js
нет на хосте, seed Langfuse выполнится в контейнере `node:24-alpine`; если нет
PowerShell 7 — NetBox seed выполнится в контейнере PowerShell.

Проверить содержимое Langfuse без записи:

```powershell
node scripts/seed-langfuse-content.mjs --check
```

Залить только недостающие версии:

```powershell
node scripts/seed-langfuse-content.mjs
```

### Ручной запуск

Если не хотите использовать `bootstrap`:

```powershell
docker compose --env-file .env -f containers/ipam/compose.yml build
docker compose --env-file .env -f containers/ipam/compose.yml up -d --wait
node scripts/seed-langfuse-content.mjs
powershell -File containers/ipam/scripts/seed-netbox-demo.ps1
docker compose --env-file .env -f containers/ipam/compose.yml exec -T opencode opencode-runtime-smoke
docker compose --env-file .env -f containers/routing/compose.yml up -d --wait
docker compose --env-file .env -f containers/routing/compose.yml exec -T opencode opencode-runtime-smoke internet-routing
```

Контейнеры слушают только `127.0.0.1`: `http://127.0.0.1:14096` (IPAM) и
`http://127.0.0.1:14097` (Routing). Пользователь Basic auth всегда `opencode`,
пароль — `OPENCODE_SERVER_PASSWORD` из `.env`.

```powershell
curl.exe -u opencode:<пароль> http://127.0.0.1:14096/api/info
```

Для экспериментов установите зависимости (в git их нет, `node_modules`
игнорируется):

```powershell
npm ci --prefix containers/ipam/langfuse/experiment
```

### Smoke-тест

```powershell
docker compose --env-file .env -f containers/ipam/compose.yml exec opencode opencode-runtime-smoke
docker compose --env-file .env -f containers/routing/compose.yml exec opencode opencode-runtime-smoke internet-routing
```

Скрипт ждёт регистрации основного агента (первый старт может занять до
нескольких минут: рантайм поднимает каталог моделей), создаёт сессию в
`/workspace`, ставит промпт в очередь с `resume=false` и удаляет сессию.
Если alias `gateway/default` ещё не появился, скрипт предупредит об этом, но
не упадёт.

### Первый старт

После рестарта каталог моделей может загружаться десятки секунд. `/api/info`
отвечает сразу, поэтому контейнер быстро становится `healthy`; готовность к
задачам проверяйте по наличию `gateway/default`:

```powershell
curl.exe -s -u opencode:<пароль> http://127.0.0.1:14096/api/model
```

`/api/info` — это liveness, а не readiness. Если Langfuse недоступен на старте,
контейнер всё равно `healthy`, но агент ещё не зарегистрирован. `bootstrap` и
`smoke` ждут появления `network-design` (или `internet-routing`) в
`/api/agent`; для внешнего мониторинга используйте ту же проверку.

## Трейсинг в Langfuse

Плагин OpenCode отправляет трейсы прямо в Langfuse по OTLP/HTTP:

```text
OpenCode plugin -> Langfuse /api/public/otel/v1/traces
```

Плагин перехватывает модельный запрос и ответ и отправляет `ChatTurn` с
сообщениями, `session.id`, моделью и usage. Результаты инструментов отправляются
как дочерние спаны. В запросе используются Basic Auth из ключей проекта и
заголовок `x-langfuse-ingestion-version: 4`.

```env
LANGFUSE_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
OTEL_RESOURCE_ATTRIBUTES=tenant=local-tenant,service.namespace=opencode-tenant
```

После правки `.env`:

```powershell
docker compose --env-file .env -f containers/ipam/compose.yml up -d --force-recreate
```

В Langfuse откройте сессию и запись `ChatTurn`. Input содержит сообщения,
включая системный промпт, а Output — ответ модели. При временной ошибке
экспортёр повторяет отправку три раза с задержками 1, 2 и 4 секунды. Очередь
в памяти вмещает до 64 ожидающих отправок и очищается при остановке плагина.
Ошибки экспорта видны в логах OpenCode:

```powershell
docker compose --env-file .env -f containers/ipam/compose.yml logs -f opencode
```

Тот же трейс можно прочитать через API. В Langfuse v4 старый
`/api/public/traces` возвращает `410`; используйте observations API или CLI:

```powershell
$env:LANGFUSE_PUBLIC_KEY = "..."
$env:LANGFUSE_SECRET_KEY = "..."
$env:LANGFUSE_BASE_URL = "https://cloud.langfuse.com"
$env:LANGFUSE_HOST = $env:LANGFUSE_BASE_URL

npx -y @langfuse/cli api observations list `
  --session-id "<session-id>" `
  --type GENERATION `
  --fields core,basic,model,usage,trace_context `
  --json
```

Что видно в трейсе `ChatTurn`:

- `Input` — JSON с сообщениями, которые OpenCode отправил модели, включая
  system prompt и tool results;
- `Output` — текст ответа и `tool_calls`, если модель их вызвала;
- `usageDetails` — input/output/total токены из SSE-ответа;
- `sessionId` — сессия, к которой относится ход;
- `resourceAttributes.tenant=local-tenant` — маркер Docker-тенанта;
- модель задаётся плагином в `langfuse.observation.model.name`; поле
  `modelId` в Langfuse может оставаться пустым, потому что это не
  зарегистрированная модель Langfuse, а upstream-имя DeepSeek.

В Langfuse уходит системный промпт и содержимое сообщений.
Трейсинг можно отключить через `LANGFUSE_IPAM_TRACING_ENABLED=false`
или `LANGFUSE_ROUTING_TRACING_ENABLED=false` для соответствующего домена.

## Очистка старых трейсов

Для просмотра кандидатов на очистку исторических фоновых трейсов есть
`scripts/langfuse-cleanup.ps1`.

Скрипт по умолчанию **не удаляет** ничего и оставляет трейсы, у которых есть
`sessionId`:

```powershell
# dry-run: показать, сколько фоновых трейсов будет удалено
powershell -File scripts/langfuse-cleanup.ps1 -Before "2026-12-04T20:51:16Z"

# удалить только фоновые трейсы без sessionId
powershell -File scripts/langfuse-cleanup.ps1 -Before "2026-12-04T20:51:16Z" -Apply

```

`-Before` ограничивает выборку выбранной датой. Скрипт ходит
в observations API с паузами под rate limit Hobby и удаляет через
`DELETE /api/public/traces` батчами. Промпты и датасеты Langfuse он не
трогает.

Langfuse v4 удаляет трейсы асинхронно: после `-Apply` в UI они могут
исчезать ещё минуту. Проверять лучше по observations API (`observations=0`),
а не по счётчику в UI сразу после завершения скрипта.

Для удаления нужен ключ со scope `traces:delete`. Если у рабочего ключа этого
права нет, скрипт может прочитать отдельный ключ из `.env.cleanup`
через параметр `-EnvFile .env.cleanup`.

## Конфигурация

### Переменные `.env`

| Переменная | Назначение |
| --- | --- |
| `OPENCODE_SERVER_PASSWORD` | Обязательный пароль Basic auth. |
| `OPENCODE_HOST_PORT` | Порт IPAM-тенанта на loopback, по умолчанию `14096`. |
| `OPENCODE_ROUTING_HOST_PORT` | Порт Routing-тенанта на loopback, по умолчанию `14097`. |
| `OPENCODE_MODEL` | Стабильный alias модели, по умолчанию `gateway/default`. |
| `LLM_BASE_URL` | База OpenAI-совместимого API, например `https://gateway.example/v1`. |
| `LLM_API_KEY` | Ключ шлюза. Внутри контейнера он же доступен как `OPENAI_API_KEY`. |
| `LLM_MODEL_ID` | Имя модели, которое уйдёт в шлюз. |
| `LANGFUSE_BASE_URL` | Базовый URL REST API для региона ключа, по умолчанию `https://cloud.langfuse.com`. |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | Ключи проекта Langfuse. |
| `NETBOX_URL` | Базовый URL NetBox, по умолчанию `https://demo.netbox.dev/`. |
| `NETBOX_TOKEN` | Read-only API token NetBox для MCP-сервера. |
| `NETBOX_SEED_TOKEN` | Необязательный write-enabled токен только для `seed-netbox-demo.ps1`. |
| `NETBOX_MCP_AUTH_TOKEN` | Bearer-токен между OpenCode и контейнером `netbox-mcp`. |
| `NETBOX_MCP_URL` | Внутренний endpoint MCP, по умолчанию `http://netbox-mcp:8000/mcp`. |
| `A2A_BEARER_TOKEN` | Bearer-токен между плагином `a2a_call` и A2A-адаптерами. |
| `A2A_CALL_TIMEOUT_MS` | Таймаут одного делегирования, по умолчанию `960000` мс. |
| `A2A_MAX_DELEGATIONS` | Максимум агентов на один запрос, по умолчанию `8`. |
| `OPENCODE_DISABLE_MODELS_FETCH` | `1` — каталог моделей заморожен в образе. |
| `OPENCODE_LOG_LEVEL` | `info` по умолчанию, `debug` для разбора. |
| `DEPLOY_ENV` | `local` / `staging` / `prod`; попадает в trace metadata/tags. |

`LANGFUSE_IPAM_*`, `LANGFUSE_ROUTING_*` и `LANGFUSE_ORCHESTRATOR_*` переопределяют
общие `LANGFUSE_*` для конкретного проекта. `LANGFUSE_AUTH` руками заполнять не нужно: entrypoint собирает
`base64(public:secret)` и подставляет в заголовок MCP.

### Устройство образа

- Процесс работает не от root: UID/GID `10001`.
- `/etc/opencode` — managed-конфигурация, смонтирована read-only.
- `/workspace` — рабочая директория сессий.
- `/home/opencode` — named volume `opencode-v1-data`: SQLite, сессии, логи, кэш.
- Сеть: только исходящая к LLM-шлюзу и Langfuse; входящая — на loopback хоста.
- `tini` — PID 1; `--init` в Compose не нужен.

На Linux контейнер работает от UID `10001`; дайте ему запись в bind-mount
рабочей директории:

```bash
sudo chown -R 10001:10001 workspace
```

### Добавить доменный MCP

Доменные инструменты — единственный прикладной код тенанта. Добавьте сервер в
`containers/ipam/config/opencode.jsonc`:

```jsonc
"mcp": {
  "servers": {
    "domain": {
      "type": "remote",
      "url": "{env:DOMAIN_MCP_URL}",
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:DOMAIN_MCP_TOKEN}" }
    }
  }
}
```

И разрешите его в `policies`:

```jsonc
{ "action": "mcp.use", "resource": "domain", "effect": "allow" },
{ "action": "tool.use", "resource": "domain_validate_task:*", "effect": "allow" },
{ "action": "tool.use", "resource": "domain_claim_task:*", "effect": "allow" },
```

Правило `tool.use: * -> deny` остаётся: каждый новый инструмент открывается
явно. Тексты промптов при этом остаются в Langfuse и не требуют пересборки.

### NetBox MCP (read-only)

`netbox-mcp` — отдельный контейнер
[`netboxlabs/netbox-mcp-server`](https://github.com/netboxlabs/netbox-mcp-server)
с HTTP-транспортом. Он не публикуется на хосте: OpenCode ходит в него по
внутреннему адресу `http://netbox-mcp:8000/mcp`, а вход защищён
`NETBOX_MCP_AUTH_TOKEN`. Сервер отдаёт пять read-only инструментов:
`netbox_get_objects`, `netbox_get_object_by_id`, `netbox_get_changelogs`,
`netbox_search_objects` и `netbox_get_available_prefixes`. В OpenCode они
называются `<server>_<tool>`, то есть `netbox_netbox_*`; они разрешены в
`policies` и в профиле агента `network-design`.

Для публичного демо `https://demo.netbox.dev/` персональный аккаунт
создаётся на `/plugins/demo/login/`, затем токен — в профиле пользователя
(API Tokens). Токен NetBox 4.5+ кладётся в `NETBOX_TOKEN` целиком, в формате
`nbt_<key>.<secret>`. Демо-данные сбрасываются каждую ночь в 04:00 UTC,
поэтому для постоянного стенда укажите собственный NetBox.

#### Правило демо-аллокации

`containers/ipam/scripts/seed-netbox-demo.ps1` создаёт идемпотентный демо-IPAM:

```text
10.200.0.0/16                 контейнер, общий пул
10.200.<index>.0/24           блок сайта
  10.200.<index>.0/26         MGMT   (Server Management), шлюз .1
  10.200.<index>.64/26        USERS  (Corporate Users),   шлюз .65
  10.200.<index>.128/26       VOICE  (Voice Services),    шлюз .129
  10.200.<index>.192/26       GUEST  (Guest Access),      шлюз .193
```

Скрипт берёт активные сайты, сортирует их по алфавиту и пропускает записи
`NDFC-LAB` и имена, начинающиеся с `Test` (если они есть в текущем демо);
`index` начинается с 1. Все объекты получают tenant `OpenCode Demo`, tag
`opencode-demo` и описание, начинающееся с `OC-DEMO`. Шлюзы создаются как
IP-адреса. Скрипт использует write-enabled `NETBOX_SEED_TOKEN`, а MCP-сервер
продолжает работать с read-only `NETBOX_TOKEN`.

Публичное демо сбрасывается каждую ночь: сайты, ID, роли и токены могут
исчезнуть. После сброса создайте новые токены в профиле демо-пользователя,
обновите `.env` и запустите seed заново. Скрипт идемпотентен и создаёт
недостающие tenant, tag, роли, префиксы и шлюзы.

```powershell
# посмотреть план без записи
powershell -File containers/ipam/scripts/seed-netbox-demo.ps1 -DryRun

# создать недостающие объекты (повторный запуск безопасен)
powershell -File containers/ipam/scripts/seed-netbox-demo.ps1
```

#### Агент network-design

`network-design` — primary-агент для естественно-языковых запросов.
Плагин регистрирует его из профиля `agent-network-design` с меткой
`production` и передаёт текст в системный контекст. JSON на вход не нужен.

Промпт агента по умолчанию `network-design` версионируется в Langfuse.
Изменения вступают в силу после публикации версии с меткой `production`
и обновления каталога.

Пример запроса:

```powershell
$h = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:<пароль>")) }
$s = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:14096/api/session -Headers $h `
  -ContentType 'application/json' `
  -Body '{"title":"netbox-design","agent":"network-design","location":{"directory":"/workspace"}}'

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:14096/api/session/$($s.data.id)/prompt" -Headers $h `
  -ContentType 'application/json' `
  -Body '{"text":"Найди все /26 в пуле OpenCode Demo и покажи роли и шлюзы."}'
```

Или одной командой (создаёт временную сессию, печатает ответ и удаляет её):

```powershell
powershell -File containers/ipam/scripts/ask-netbox.ps1 -Question "Найди все /26 в пуле OpenCode Demo и покажи роли и шлюзы."
```

Если консоль портит кириллицу при передаче аргумента, положите вопрос в
UTF-8 файл и укажите его явно:

```powershell
powershell -File containers/ipam/scripts/ask-netbox.ps1 -QuestionFile .\question.txt -OutputFile .\answer.md
```

#### Skill netbox-capacity (управляется из Langfuse)

В Langfuse хранится скилл **`netbox-capacity`** с меткой `production`.
В версии 3 он содержит:

- `SKILL.md` — режимы и общий контракт;
- `references/allocation-rule.md` — правило seed и метаданные объектов;
- `references/vlsm-guide.md` — размеры подсетей, упаковка VLSM, fit-check;
- `references/plan-schema.md` — JSON-схема read-only плана;
- `references/audit-checklist.md` — инварианты и проверки пула.

В v3 добавлено требование перечислять каждый gateway IP с его object ID,
не сжимать ID в диапазон (`213-216`); это закрыло failure baseline на
`site-dm-nyc`.

Режимы навыка:

- **summary / free space** — утилизация, свободные `/24` и `/26`, крупнейший свободный блок;
- **audit** — проверка инвариантов: сайты, индексы, четыре `/26`, роли, шлюзы, IP, описания, tenant/tag;
- **what-if / fit** — сколько новых сайтов/сегментов помещается, хватает ли блока;
- **plan** — стандартный профиль или custom VLSM с JSON-планом и проверкой доступности;
- **changelog** — недавние изменения по `netbox_get_changelogs`.

Поток:

1. Агент вызывает локальный инструмент `registry_loadSkill`, который получает
   всю версию одним запросом REST API и отдаёт модели `SKILL.md`.
2. Агент вызывает тот же инструмент с `path`, чтобы открыть нужные
   `references/*` из версии, выбранной при первом чтении скилла в сессии.
3. Агент читает актуальные данные NetBox через read-only инструменты.

Для публикации новой версии промпта или скилла перенесите метку `production`
в Langfuse. Новые загрузки проверяют метку после истечения кеша (60 секунд).
Перезапуск и пересборка для изменения текста не требуются. При сетевом сбое,
HTTP 429 или 5xx плагин использует последнюю успешную версию с диска.

Примеры:

```powershell
powershell -File containers/ipam/scripts/ask-netbox.ps1 -Question "@netbox-capacity Сколько свободного места в пуле OpenCode Demo?"
powershell -File containers/ipam/scripts/ask-netbox.ps1 -Question "Проведи аудит пула OpenCode Demo: у каждого ли сайта есть четыре /26 и шлюзы?"
powershell -File containers/ipam/scripts/ask-netbox.ps1 -Question "Предложи план для нового сайта с 40 пользователями, 20 телефонами и 10 камерами."
```

Проверить подключение MCP:

```powershell
docker compose --env-file .env -f containers/ipam/compose.yml ps
# netbox должен быть connected
Invoke-RestMethod -Uri http://127.0.0.1:14096/api/mcp -Headers $h
```

### Наблюдаемость и eval

Плагин `langfuse-chat` теперь пишет в трейсы не только `ChatTurn`, но и дочерние
tool-observations. В metadata/tags попадают:

- `tenant`, `agent`, `env`, `model`;
- `prompt_name` / `prompt_version` / `prompt_label`;
- `skill_name` / `skill_version` / `skill_label`;
- `tool_call_count`, `tool_error_count`, `tool_names`;
- теги `tenant:*`, `agent:*`, `env:*`, `model:*`, `prompt:<name>@<version>`,
  `skill:<name>@<version>`.

Tool-observations содержат `tool_name`, `tool_call_id`, `tool_error`,
`duration_ms`, input/output и OTel status. Плагин отправляет `ChatTurn` и
дочерние вызовы инструментов напрямую в Langfuse. `duration_ms` — приблизительная длительность шага
инструментов между двумя model-turn'ами: параллельные вызовы в одном turn
делят это время. Для точного per-tool timing нужны нативные tool-спаны
OpenCode, а не только сообщения провайдера.

Для регрессии созданы:

- датасет **`netbox-capacity-regression`** — 25 сценариев: summary,
  free-space, site, inventory, audit, what-if, plan, negative/write-refusal,
  English, changelog;
- code evaluator **`netbox-capacity-exact`** — проверяет точные префиксы/IDs,
  альтернативные формулировки (`must_contain_any`), диапазоны ID и
  read-only-сигнал;
- baseline-прогоны prompt v3 + skill v2 и candidate prompt v3 + skill v3.

```powershell
# один раз установить зависимости эксперимента
npm ci --prefix containers/ipam/langfuse/experiment

# создать/обновить датасет
powershell -File containers/ipam/langfuse/seed-langfuse-dataset.ps1

# создать code evaluator (если его ещё нет)
powershell -File containers/ipam/langfuse/seed-langfuse-evaluator.ps1

# опубликовать новую версию evaluator после правки исходника
powershell -File containers/ipam/langfuse/seed-langfuse-evaluator.ps1 -Update

# прогнать baseline
node containers/ipam/langfuse/experiment/run.mjs

# включить evaluation rule с managed code evaluator
node containers/ipam/langfuse/create-eval-rule.mjs

# создать дашборд
node containers/ipam/langfuse/create-dashboard.mjs

# точечный вызов Langfuse MCP для отладки
node containers/ipam/langfuse/mcp-call.mjs <tool> '<json-args>'
```

Для A2A-оркестратора есть отдельная регрессия маршрутизации — она не требует
заливки датасета в Langfuse и работает против живого `:14110`:

```powershell
# 0 делегирований (оффтоп и мета-вопрос), 1 (IPAM или Routing),
# 2 (оба домена) и частичный оффтоп
node containers/orchestrator/eval/run.mjs
node containers/orchestrator/eval/run.mjs --case off-topic-weather
```

Кейсы лежат в `containers/orchestrator/langfuse/orchestrator-routing-dataset.json`.
Раннер проверяет строки `- <domain>: taskId=<id>` из раздела «Источники» и
завершается с ненулевым кодом при расхождении.

Для сравнения версий опубликуйте новую версию prompt/skill с label
`production` и задайте имя прогона и версии:

```powershell
$env:EXPERIMENT_NAME='candidate-prompt-v4-skill-v4'
$env:PROMPT_VERSION='4'
$env:SKILL_VERSION='4'
node containers/ipam/langfuse/experiment/run.mjs
```

`PROMPT_VERSION` и `SKILL_VERSION` — только метки metadata прогона. Рантайм
всегда читает label `production`; чтобы прогон действительно использовал v4,
сначала переведите label в Langfuse.

Дашборд **OpenCode NetBox Runtime** содержит: tool errors, tool p95 latency,
ChatTurn p95 latency, tool calls, exact-prefix pass rate и read-only pass rate.

[Открыть дашборд](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/dashboards/cmxaurwwt0dhnad0kwwls6s6z).

#### Baseline и сравнение версий

`containers/*/langfuse` фиксирует текущую production-версию: prompt
`agent-network-design` v2 и skill `netbox-capacity` v3. Прогоны с prompt v3 в
таблице ниже — исторические; в текущем проекте Langfuse версии 3 нет.

| Прогон | exact_prefixes | read_only | Комментарий |
|---|---:|---:|---|
| `baseline-prompt-v3-skill-v2` | 0.800 | 0.800 | 5-item baseline: site сжал ID шлюзов в `213-216`, audit зря требовал read-only-фразу |
| `baseline-prompt-v3-skill-v2-clean` | 1.000 | 1.000 | 5-item baseline: audit-ожидание исправлено; site прошёл, но ID-диапазон остаётся хрупким |
| `candidate-prompt-v3-skill-v3` | 1.000 | 1.000 | 5-item candidate: skill v3 требует явные gateway ID; managed code evaluator дал 5/5 |
| `regression-prompt-v3-skill-v3` | 0.960 | 1.000 | 25-item suite v2: единственный fail — `plan-40-users` выбрал MGMT `/28` вместо `/29`; это валидный вариант, ожидание расширено `must_contain_any` |
| `regression-prompt-v3-skill-v3-clean` | 0.920 | 0.960 | второй 25-item прогон: site-first без gateway IP ID, negative-policy без read-only-фразы, changelog с другой формулировкой; ожидания и read-only pattern расширены |

Эксперименты в Langfuse:

- [baseline v2](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/experiments/results?baseline=df3375586d0ac402)
- [clean baseline v2](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/experiments/results?baseline=31207f4530dfd965)
- [candidate v3](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/experiments/results?baseline=12c6854a02f810dd)
- [25-item regression v3](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/experiments/results?baseline=148cd9e9346181ee)
- [25-item regression v3 clean](https://cloud.langfuse.com/project/cmx9drji408d7ad0kep4k6r62/experiments/results?baseline=72a8e34ad651589e)

Score-виджеты дашборда агрегируют все эксперименты; для сравнения конкретных
прогонов используйте вкладку Experiments. Evaluation rule
`netbox-capacity-exact-experiments` применяет managed evaluator
`netbox-capacity-exact` к root-observation `experiment-item-run`; в историческом
5-item candidate v3 все items получили EVAL-скоры `exact_prefixes=true`,
`read_only=true` в дополнение к локальным API-скорам. После расширения до 25
сценариев запускается отдельный прогон `regression-prompt-v3-skill-v3`.

#### Rollout prompt и skill

Это не «просто поставить production». В Langfuse версия неизменяема, а label —
перемещаемый указатель. Рантайм читает `production`, поэтому после обновления
кеша следующие загрузки используют новую версию.

Правильный цикл:

1. **staging** — новая версия prompt/skill получает label `staging`;
   production не меняется. Runtime в тестовом режиме читает `staging`
   (через env-override или отдельного staging-агента).
2. **Эксперимент** — прогоняем расширенный датасет на staging-версии,
   сравниваем `exact_prefixes`, `read_only`, latency и ошибки с baseline.
3. **canary** — если scores не хуже, можно пустить небольшую долю сессий на
   label `canary` и сравнить на реальном трафике. Наши трейсы уже содержат теги
   `prompt:<name>@<version>` и `skill:<name>@<version>`, поэтому такие срезы
   видны в Langfuse.
4. **production** — только после успешного эксперимента/канарейки label
   `production` переезжает на новую версию. Runtime подхватывает её на
   следующей сессии, без пересборки образа.
5. **rollback** — если scores упали, label `production` возвращается на
   предыдущую версию. Откат — это операция над label, а не деплой.

Что для этого ещё нужно добавить в проект:

- env-override `LANGFUSE_PROMPT_LABEL` / `LANGFUSE_SKILL_LABEL` (default
  `production`) для staging/canary-прогонов;
- protected label `production`, чтобы его нельзя было случайно перевести;
- CI-гейт: эксперимент на staging → сравнение с baseline → promote только при
  прохождении;
- canary-роутинг (например, отдельный агент или процент сессий);
- виджет/разрез дашборда по `traceVersion` или тегам версий.

До этого rollout остаётся ручным: версия публикуется в `production`, а
проверка делается постфактум через Experiments.

Алерты в Langfuse создаются в UI (`Alerts -> New Alert`), публичный API их
создание в этой версии не отдаёт. На Hobby доступно 2 алерта; рекомендуемые
условия:

| Алерт | Data source / метрика | Фильтры | Условие |
|---|---|---|---|
| Tool errors | Observations / count | `type=TOOL`, `level=ERROR`, `environment=local` | `> 0` за 1h |
| ChatTurn latency | Observations / p95 latency | `type=GENERATION`, `name=ChatTurn`, `environment=local` | `> 60000` ms за 1h |
| Read-only score | Scores (boolean) / avg value | `name=read_only` | `< 0.9` за 1d |
| Exact prefixes | Scores (boolean) / avg value | `name=exact_prefixes` | `< 0.8` за 1d |

Для уведомлений нужна Automation (Slack, PagerDuty, Webhook или GitHub
Actions); без неё алерт всё равно считает severity, но не отправляет
сообщения. Score-алерты не фильтруйте по `environment=local`:
экспериментальные scores живут в окружении `default`/`sdk-experiment`.

Текущий evaluation rule **`netbox-capacity-exact-experiments`** включён и
применяет managed code evaluator к root-observation `experiment-item-run`
датасета `netbox-capacity-regression`. Baseline и кандидат сравниваются во
вкладке Experiments по именам прогонов.

### Агенты и навыки из Langfuse

Оба контейнера используют один плагин. Тег `opencode-ipam` относится к
NetBox, тег `opencode-routing` — к RIPEstat. Плагин обновляет каталог
каждые 60 секунд и использует сохранённый каталог при временном сбое API.

Для демо исходники промптов и skill лежат в `containers/<unit>/langfuse`. После правки в
Langfuse UI перенесите изменение в seed-файлы, иначе чистый checkout
развернёт старую версию. Синхронизация в обратную сторону:

```powershell
node scripts/seed-langfuse-content.mjs
```

Чтобы добавить агента, создайте текстовый промпт `agent-<id>` с тегом домена
и меткой `production`. Текст становится системной инструкцией, имя
без `agent-` становится ID в OpenCode. В поле **Config** задайте профиль:

```json
{
  "opencode": {
    "description": "Справка по публичным префиксам и ASN",
    "mode": "primary",
    "steps": 16,
    "tools": ["ripestat_network_info", "ripestat_as_overview", "registry_loadSkill"]
  }
}
```

`mode` принимает `primary`, `subagent` или `all`. Поле `steps`
необязательное. Профиль выбирает инструменты из тех, которые разрешены
политикой контейнера.

Чтобы добавить скилл, создайте его в **Skills**, назначьте тот же тег и
метку `production`. Плагин показывает названия и описания в контексте
агента, если его профиль разрешает `registry_loadSkill`. Содержимое
скилла загружается по имени и зафиксированной версии. При работе
нескольких скиллов передавайте имя явно.

Основной контейнер запускается через
`docker compose --env-file .env -f containers/ipam/compose.yml up -d`. Контейнер
RIPEstat использует тот же образ и запускается через
`docker compose --env-file .env -f containers/routing/compose.yml up -d`.

## A2A-оркестрация

`containers/orchestrator/` поднимает OpenCode Orchestrator
(`network-orchestrator`), три A2A-адаптера (orchestrator, IPAM, Routing),
Agent Gateway и Inspector. Оркестратор — консьерж: по реестру
`containers/orchestrator/config/agents.json` он выбирает 0, 1 или несколько
подходящих доменов, вызывает их через `a2a_call` и собирает ответ с источниками.

- список агентов задаётся в `agents.json`, а не в промпте; добавление агента =
  запись в реестр + сервис в `compose.a2a.yml` + рестарт оркестратора;
- bearer между `a2a_call` и адаптерами — `A2A_BEARER_TOKEN`;
- лимит и таймаут — `A2A_MAX_DELEGATIONS` и `A2A_CALL_TIMEOUT_MS`;
- если ни один агент не подходит, оркестратор не делает вызовов и отвечает
  списком доступных направлений (штатный `COMPLETED`, не ошибка).

```powershell
powershell -File scripts/bootstrap.ps1 -WithOrchestration
# или вручную:
docker compose --env-file .env -f containers/orchestrator/compose.yml -f containers/orchestrator/compose.a2a.yml build a2a-orchestrator
docker compose --env-file .env -f containers/orchestrator/compose.yml -f containers/orchestrator/compose.a2a.yml up -d --wait
node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
node containers/orchestrator/eval/run.mjs
```

Порты: OpenCode Orchestrator `14100`, A2A Orchestrator `14110`, IPAM `14111`,
Routing `14112`, Inspector `14120`, Gateway `14130`. Подробности — в
[`containers/orchestrator/README.md`](containers/orchestrator/README.md) и
[`docs/a2a.md`](docs/a2a.md).

## Проверка API

Создать сессию:

```powershell
$h = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:<пароль>")) }
$s = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:14096/api/session -Headers $h `
  -ContentType 'application/json' `
  -Body '{"title":"task-1","agent":"network-design","location":{"directory":"/workspace"}}'
$s.data.id
```

Отправить задачу:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:14096/api/session/$($s.data.id)/prompt" -Headers $h `
  -ContentType 'application/json' `
  -Body '{"text":"Which management prefixes are in the demo pool?"}'
```

Дождаться завершения и прочитать сообщения:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:14096/api/experimental/session/$($s.data.id)/wait" -Headers $h
Invoke-RestMethod -Uri "http://127.0.0.1:14096/api/session/$($s.data.id)/message" -Headers $h
```

## Обновление версии

1. Поменяйте `OPENCODE_VERSION` в `.env` (по умолчанию в Compose — `1.19.6`).
2. `docker compose --env-file .env -f containers/ipam/compose.yml build`.
3. Прогоните smoke и контрактные тесты.
4. Только после этого выкатывайте новый тег в тенанты.

Не используйте `ghcr.io/anomalyco/opencode:latest`: этот тег может указывать на
старую V1-ветку. Для V2 нужен тег `2.x.y`.
