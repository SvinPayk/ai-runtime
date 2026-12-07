# Read-only allocation plan schema

The plan is a proposal. It is never applied by the MCP server. An external writer must create the objects.

```json
{
  "mode": "plan",
  "pool": "10.200.0.0/16",
  "pool_id": 96,
  "tenant": "opencode-demo",
  "tag": "opencode-demo",
  "site": {
    "name": "Example Site",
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
      "description": "OC-DEMO Example Site - MGMT (management)"
    }
  ],
  "gateways": [
    {
      "address": "10.200.25.1/26",
      "status": "active",
      "description": "OC-DEMO Example Site - MGMT gateway",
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
  "apply": "external writer required; MCP is read-only"
}
```

## Rules

- `style` is `standard` for the four `/26` seed profile or `custom-vlsm` for a sized plan.
- Every `prefixes[].prefix` must be inside `block`.
- No two prefixes may overlap.
- Every `gateways[].address` must be inside its matching prefix.
- `role` must be an existing role name; if a custom role is needed, put it in `checks.notes` instead of inventing an ID.
- Descriptions and DNS names follow the `OC-DEMO` convention when the plan is for the demo.
- `checks.available` must be backed by `netbox_get_available_prefixes` and an `ipam.ipaddress` cross-check for the block.
- `checks.overlaps` lists any overlapping existing prefixes found during the check.
- The JSON plan is not evidence that the objects were created; say explicitly that it is read-only.
