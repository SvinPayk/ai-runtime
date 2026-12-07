# Allocation rule used by the demo seed

Source: `scripts/seed-netbox-demo.ps1`.

## Sites and index

1. Read all active sites from NetBox.
2. Exclude entries named `NDFC-LAB` and entries whose name starts with `Test`.
3. Sort the remaining sites alphabetically by name.
4. Assign `index = 1..N` in that order.
5. Allocate `10.200.<index>.0/24` to each site.
6. Split each `/24` into four `/26` segments: MGMT, USERS, VOICE, GUEST.
7. Create gateway IPs at `.1`, `.65`, `.129`, `.193` inside the corresponding `/26`.

The index is derived from the current site list. After a demo reset the list can change, so never assume a site's index; either query the site's block by description or recompute the index from the current alphabetical list.

## Segment details

| Segment | Offset | Role | Gateway offset |
|---|---|---|---|
| MGMT | 0 | Server Management | 1 |
| USERS | 64 | Corporate Users | 65 |
| VOICE | 128 | Voice Services | 129 |
| GUEST | 192 | Guest Access | 193 |

## Object metadata

- Tenant: `OpenCode Demo` (`opencode-demo`)
- Tag: `opencode-demo`
- Prefix descriptions:
  - site block: `OC-DEMO site <name> (<slug>)`
  - segment: `OC-DEMO <name> - <SEGMENT> (<purpose>)`
- IP descriptions: `OC-DEMO <name> - <SEGMENT> gateway`
- DNS name: `gw-<slug>-<segment>.demo.opencode.local`

## Standard mode vs custom VLSM

- **Standard mode** uses the four `/26` segments above. It is the only mode the current seed script creates.
- **Custom VLSM mode** sizes segments from requested host counts and packs them inside a `/24` (or several `/24`s). Treat it as a design proposal; the seed script and roles may need changes. Label it clearly.

## Free-space caveat

`netbox_get_available_prefixes` subtracts child prefixes only. Directly assigned IP addresses and IP ranges are not subtracted. Always cross-check `ipam.ipaddress` with `{"parent": "10.200.0.0/16"}` (and `ipam.iprange` if present) before calling a block empty.

## Reset behavior

The public demo at `demo.netbox.dev` resets nightly. The pool, tenant, tag, roles, and tokens may vanish. Recreate tokens if needed, update `.env`, restart `netbox-mcp`, and rerun the seed script. The seed is idempotent.

## Free space

The seed occupies indices `1..N`. Index 0 (`10.200.0.0/24`) is not assigned and is normally free. The next free site block is the first `/24` in `10.200.0.0/16` that has no covering prefix in NetBox. Use `netbox_get_available_prefixes` for the authoritative answer, then cross-check IPs.
