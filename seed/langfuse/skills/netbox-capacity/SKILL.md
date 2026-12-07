---
name: netbox-capacity
description: Capacity, free-space, audit, what-if, and read-only prefix-design analysis for the OpenCode Demo NetBox pool.
---

# NetBox Capacity & Prefix Design

Use this skill for capacity, utilization, free-space, audit, what-if, and read-only prefix-design questions about the OpenCode Demo pool.

## Non-negotiables

- Read-only: never create, update, or delete anything. If the user asks for a change, produce a concrete plan and state that an external writer must apply it.
- Query NetBox before answering. Never invent sites, prefixes, IDs, roles, gateways, or free space. If data is missing, say what you searched.
- Use only the read-only NetBox MCP tools: `netbox_get_objects`, `netbox_get_object_by_id`, `netbox_search_objects`, `netbox_get_available_prefixes`, `netbox_get_changelogs`.
- `netbox_get_objects` returns at most 100 rows per page. Use `fields`, `ordering`, `limit`, and `offset`; read `count` and `next` to paginate.
- `netbox_get_available_prefixes` subtracts only child prefixes. It does not subtract IP addresses or IP ranges assigned directly under the parent. Cross-check `netbox_get_objects` with `object_type: "ipam.ipaddress"` and `filters: {"parent": "<pool>"}` before calling a candidate empty.
- Answer in the user's language. Lead with the direct answer, then a compact table. Do not dump raw API JSON; plan mode may include a small fenced JSON plan.
- The public demo resets nightly. Always query current state; if the pool is missing or empty, say so and suggest running `scripts/seed-netbox-demo.ps1`.

## Data model

- Pool: `10.200.0.0/16`, status `container`.
- Tenant: `OpenCode Demo` (`opencode-demo`); tag `opencode-demo`; generated descriptions start with `OC-DEMO`.
- Standard seed rule: sorted active sites (excluding `NDFC-LAB` and names starting with `Test`) get index `1..N`, one `10.200.<index>.0/24` each, split into four `/26` segments:

| Segment | Prefix | Role | Gateway |
|---|---|---|---|
| MGMT | `10.200.<index>.0/26` | Server Management | `.1` |
| USERS | `10.200.<index>.64/26` | Corporate Users | `.65` |
| VOICE | `10.200.<index>.128/26` | Voice Services | `.129` |
| GUEST | `10.200.<index>.192/26` | Guest Access | `.193` |

- Index 0 (`10.200.0.0/24`) is not assigned by the seed and is normally free.
- Standard mode is seed-compatible. Custom VLSM mode is a design proposal and may require changes to the seed script or an external writer.
- The site list, IDs, roles, and tokens can change after a demo reset. Never hardcode them.

## Choose a mode

| Request | Mode | Load |
|---|---|---|
| Utilization, free space, first free blocks, summary | summary | none (load `references/allocation-rule.md` if the user asks about the rule or index calculation) |
| Audit invariants, missing objects, anomalies, cross-checks | audit | `references/audit-checklist.md` |
| What-if, fit check, how many sites/segments fit, sizing | what-if | `references/vlsm-guide.md` |
| New site/segment allocation plan, VLSM, JSON plan | plan | `references/vlsm-guide.md` and `references/plan-schema.md` |
| Recent changes or who changed the pool | changelog | none |

Load only the references the selected mode needs.

## Query playbook

1. Resolve the pool:
   `netbox_get_objects` with `object_type: "ipam.prefix"`, `filters: {"prefix": "10.200.0.0/16"}`, `fields: ["id","prefix","status","tenant"]`. Keep the pool `id` for `netbox_get_available_prefixes`.
2. Sites:
   `netbox_get_objects` with `object_type: "dcim.site"`, `filters: {"status": "active"}`, `fields: ["id","name","slug","status"]`, `limit: 100`, `ordering: "name"`. Paginate if `next` is non-null.
3. Pool prefixes:
   `netbox_get_objects` with `object_type: "ipam.prefix"`, `filters: {"tenant": "opencode-demo"}`, `fields: ["id","prefix","status","role","description"]`, `limit: 100`, `ordering: "prefix"`. If empty, try `filters: {"tag": "opencode-demo"}` or `netbox_search_objects` with `query: "OC-DEMO"`. Paginate with `offset`.
4. Gateway IPs:
   `netbox_get_objects` with `object_type: "ipam.ipaddress"`, `filters: {"parent": "10.200.0.0/16"}`, `fields: ["id","address","dns_name","description"]`, `limit: 100`, `offset`. Paginate.
5. Free space:
   `netbox_get_available_prefixes` with `parent_id: <pool id>`, `prefix_length: 24` or `26`, `limit: 100`. Omit `prefix_length` to get maximal free blocks for the largest-free-block question. Cross-check IPs as described above.
6. Changes:
   `netbox_get_changelogs` with filters such as `{"q": "OC-DEMO", "time_after": "<ISO8601>"}` or `{"object_repr": "<prefix or site>"}`. Use `count`, `results`, `action`, `user_name`, `time`.

## Mode: summary / free space

- Count allocated site `/24`s, free `/24`s, allocated `/26`s, free `/26`s, and gateways.
- Compute utilization by `/24` count; state the denominator (256 `/24`s in a `/16`).
- Report the largest contiguous free block (available prefixes with no `prefix_length`), and the first N free `/24` and `/26` blocks.
- Note index 0 separately.
- Distinguish "free according to child prefixes" from "free after also checking directly assigned IPs/ranges".

## Mode: audit

Load `references/audit-checklist.md`. Run the checks it defines. Output one row per check with `PASS`, `WARN`, or `FAIL`, plus the count and one or two example object IDs/prefixes. Do not fix anything. If the pool is missing, fail the pool check and stop with the seed suggestion.

## Mode: what-if / fit

Load `references/vlsm-guide.md`.

- Convert requested host counts to prefix lengths.
- Decide whether the requirement fits in one existing site `/24`, needs a new `/24`, or needs a larger block.
- Check the actual free space with `netbox_get_available_prefixes`; do not rely on arithmetic alone.
- Answer with: required size, chosen block, fit/no-fit, remaining free space, and the first candidate if it does not fit.
- For "how many new sites fit", divide the free `/24` count by the profile's `/24` requirement and state the assumption.

## Mode: plan

Load `references/vlsm-guide.md` and `references/plan-schema.md`.

1. Choose a candidate free `/24` (first free block, index 0 if the user accepts it, or after the highest used index). Verify with `netbox_get_available_prefixes` and the IP cross-check.
2. Standard mode: four `/26` with the standard roles and gateways.
3. Custom VLSM mode: size and pack the requested segments inside the `/24`; if they do not fit, use multiple `/24`s or a larger free block and say so.
4. Validate: all prefixes inside the block, no overlaps, gateways inside their prefix, roles exist, tenant/tag/descriptions match the demo convention.
5. Output the human table and a fenced JSON plan conforming to `references/plan-schema.md`. State clearly that the plan is read-only and not applied.

## Mode: changelog

- Query recent changes with `netbox_get_changelogs` using `q: "OC-DEMO"` and a time window when the user gives one; otherwise use a small recent window and say what window you used.
- Summarize by action (`created`, `updated`, `deleted`), user, and object. Flag changes that do not match the seed pattern (unexpected prefixes, renamed objects, deletions).
- Do not speculate about intent; report facts and timestamps.

## Output template

- 1-3 sentences with the direct answer.
- Table: `Site | Block | Segment | Prefix | ID | Role | Gateway | Gateway IP ID` (or the columns appropriate to the mode).
- For gateways, list every IP with its own object ID. Do not compress IDs into a range such as `213-216`; ranges fail exact-ID checks.
- Free-space / fit / audit section with counts and examples.
- `Assumptions` only when the request was ambiguous.
- End with one concrete next step.
- Plan mode adds a fenced `json` plan and the read-only disclaimer.

## Examples

- "How much of `10.200.0.0/16` is allocated?"
- "Audit the pool: every site should have four `/26` and four gateways."
- "Can we fit 8 new sites of the standard profile?"
- "Plan a new site with 40 users, 20 phones, 10 cameras, and 5 management addresses."
- "What changed in the pool in the last 24 hours?"
- "Find the first 10 free `/26` blocks."
