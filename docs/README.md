# Документация

Короткий индекс по демо. Схемы написаны на Mermaid и рендерятся в GitHub,
GitLab, VS Code и большинстве Markdown-просмотрщиков.

| Документ | О чём |
|---|---|
| [Архитектура и схемы](architecture.md) | Общая топология, один тенант, путь запроса, границы доверия, код vs LLM, порты |
| [Компоненты и эксплуатация](components.md) | Назначение, стек, управление, порты, «морды» и тесты всех компонентов |
| [Как работает A2A](a2a.md) | Agent Card, `message:send`, task/status/artifacts, три адаптера, gateway и inspector, ограничения |
| [Быстрый старт](../README.md#быстрый-старт-на-чистой-машине) | `bootstrap`, `.env`, seed Langfuse и NetBox |
| [Наблюдаемость и eval](../README.md#наблюдаемость-и-eval) | Трейсы, датасет, evaluator, эксперименты и A2A-регрессия |

## Карта репозитория

```mermaid
flowchart LR
  subgraph CONTAINERS["Контейнеры"]
    B1["containers/ipam/*"]
    B2["containers/routing/*"]
    B3["containers/orchestrator/*"]
  end

  subgraph SHARED["Общее"]
    R1["shared/image"]
    R2["shared/plugins/langfuse-chat"]
    B4["scripts/bootstrap.*"]
  end

  subgraph DATA["Langfuse-контент"]
    R4["containers/*/langfuse"]
    D1["containers/ipam/scripts/seed-netbox-demo.ps1"]
    D2["containers/ipam/langfuse/*"]
    D3["containers/ipam/scripts/ask-netbox.ps1"]
  end

  B4 --> B1
  B4 --> B2
  B4 --> B3
  B4 --> R4
  B1 --> R1
  B2 --> R1
  B3 --> R1
  R1 --> R2
  R4 -->|seed| R2
  D1 --> B1
  D2 --> R2
  D3 --> B1

  classDef code fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
  classDef seed fill:#fef3c7,stroke:#d97706,color:#78350f;
  class B1,B2,B3,B4,R1,R2 code;
  class R4,D1,D2,D3 seed;
```

## Три команды

```powershell
# 1. проверить .env
powershell -File scripts/bootstrap.ps1 -Check

# 2. поднять демо с A2A
powershell -File scripts/bootstrap.ps1 -WithOrchestration

# 3. прогнать A2A-демо и сохранить HTML-отчёт
node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
```

## Легенда схем

| Цвет | Значение |
|---|---|
| Синий | доверенный код и рантайм |
| Зелёный | A2A-слой |
| Жёлтый | seed-данные и eval |
| Серый | внешние сервисы (Langfuse, LLM, NetBox, RIPEstat) |

## Что почитать дальше

- [OpenCode runtime](../README.md) — контейнеры, политики, плагин, smoke.
- [A2A demo](../containers/orchestrator/README.md) — как запускать и
  отлаживать сам стенд.
- [Спецификация](../spec.md) — исходный замысел и границы v1.
