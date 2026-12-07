# Pool audit checklist

Run these checks against current data. Output `PASS`, `WARN`, or `FAIL` with a count and one or two example IDs/prefixes. Do not fix anything.

## Checks

1. **Pool exists**: `10.200.0.0/16` exists, status `container`, tenant `opencode-demo`.
2. **Tenant/tag**: tenant `OpenCode Demo` and tag `opencode-demo` exist.
3. **Site coverage**: number of active sites (excluding `NDFC-LAB` and names starting with `Test`) equals the number of site `/24`s under the pool.
4. **Index continuity**: site indices are `1..N`, with no gaps or duplicates. Index 0 is allowed to be unassigned.
5. **Site block shape**: each site `/24` has exactly four child `/26` with offsets 0, 64, 128, 192.
6. **Segment roles**: MGMT → Server Management, USERS → Corporate Users, VOICE → Voice Services, GUEST → Guest Access. Roles must exist in `ipam.role`.
7. **Descriptions**: site blocks match `OC-DEMO site <name> (<slug>)`; segments contain `OC-DEMO <name> - <SEGMENT>`.
8. **Gateways**: each `/26` has one gateway IP at `.1`, `.65`, `.129`, or `.193`, status active, description `OC-DEMO <name> - <SEGMENT> gateway`, DNS name `gw-<slug>-<segment>.demo.opencode.local`.
9. **IP containment**: every IP under the pool belongs to one of the `/26` prefixes; no IPs sit outside a covering prefix.
10. **No overlaps/extra**: no overlapping prefixes, no duplicate CIDRs, no unexpected prefixes in the pool.
11. **Tenant/tag consistency**: generated prefixes and IPs carry tenant `opencode-demo` and tag `opencode-demo`.
12. **Recent changes** (optional): query changelogs for `OC-DEMO` in the last window; flag changes that do not match the seed pattern.

## Query recipes

- Sites: `netbox_get_objects("dcim.site", {"status": "active"}, fields=["id","name","slug"], limit=100, ordering="name")`, paginate with `offset`.
- Prefixes: `netbox_get_objects("ipam.prefix", {"tenant": "opencode-demo"}, fields=["id","prefix","status","role","description"], limit=100, ordering="prefix")`, paginate.
- IPs: `netbox_get_objects("ipam.ipaddress", {"parent": "10.200.0.0/16"}, fields=["id","address","dns_name","description"], limit=100, offset=...)`, paginate.
- Roles: `netbox_get_objects("ipam.role", {}, fields=["id","name","slug"], limit=100)`.
- Changelogs: `netbox_get_changelogs({"q": "OC-DEMO", "time_after": "<ISO8601>"})`.

## Evidence and remediation

- For each `FAIL`, include the object ID/prefix and what was expected.
- Suggested remediation is read-only text: rerun `scripts/seed-netbox-demo.ps1`, create missing roles/objects with an external writer, or fix descriptions/tags.
- Never claim you changed anything.
