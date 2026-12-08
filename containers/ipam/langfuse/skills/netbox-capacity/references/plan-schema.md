# Схема read-only плана аллокации

План — это предложение. MCP-сервер никогда его не применяет. Объекты должен создать внешний writer.

```json
{
  "mode": "plan",
  "pool": "10.200.0.0/16",
  "pool_id": 96,
  "tenant": "opencode-demo",
  "tag": "opencode-demo",
  "site": {
    "name": "Пример сайта",
    "slug": "example-site",
    "index": 25
  },
  "block": "10.200.25.0/24",
  "style": "standard",
  "prefixes": [
    {
      "prefix": "10.200.25.0/26",
      "segment": "MGMT",
      "role": "Server Management",
      "status": "active",
      "description": "OC-DEMO Пример сайта - MGMT (management)"
    }
  ],
  "gateways": [
    {
      "address": "10.200.25.1/26",
      "status": "active",
      "description": "OC-DEMO Пример сайта - MGMT gateway",
      "dns_name": "gw-example-site-mgmt.demo.opencode.local"
    }
  ],
  "checks": {
    "available": true,
    "overlaps": [],
    "ips_in_block": 0,
    "roles_exist": true,
    "notes": []
  },
  "apply": "требуется внешний writer; MCP работает только на чтение"
}
```

## Правила

- `style` — `standard` для стандартного профиля из четырёх `/26` или `custom-vlsm` для рассчитанного плана.
- Каждый `prefixes[].prefix` должен находиться внутри `block`.
- Два префикса не могут пересекаться.
- Каждый `gateways[].address` должен находиться внутри соответствующего префикса.
- `role` должен быть именем существующей роли; если нужна пользовательская роль, укажи её в `checks.notes`, а не выдумывай ID.
- Описания и DNS-имена следуют конвенции `OC-DEMO`, когда план предназначен для демо.
- `checks.available` должен опираться на `netbox_get_available_prefixes` и сверку `ipam.ipaddress` для блока.
- `checks.overlaps` перечисляет найденные при проверке пересекающиеся существующие префиксы.
- JSON-план не доказывает, что объекты созданы; явно скажи, что он read-only.
