# VLSM and fit-check guide

## Hosts to prefix length

Use the smallest prefix whose usable host count is at least the requested number. Usable hosts are `2^(32-length) - 2` for lengths up to `/30`.

| Required usable hosts | Prefix | Usable hosts |
|---:|---|---:|
| 2 | `/30` | 2 |
| 6 | `/29` | 6 |
| 14 | `/28` | 14 |
| 30 | `/27` | 30 |
| 62 | `/26` | 62 |
| 126 | `/25` | 126 |
| 254 | `/24` | 254 |
| 510 | `/23` | 510 |

- Add the gateway and any reserved addresses to the requirement before choosing.
- If the requirement is "40 users", `/26` is the smallest standard prefix (62 usable).
- If the profile asks for both users and guests in one segment, sum them.

## Packing inside a `/24`

1. Convert each segment to a prefix length.
2. Sort segments from largest to smallest.
3. Allocate each segment on its natural alignment boundary (for example `/26` at `.0`, `.64`, `.128`, `.192`).
4. Never overlap; leave unused space as free.
5. If the total does not fit, use another `/24` or a larger free block and say so.

## Standard demo profile

The seed-compatible profile is fixed:

| Segment | Prefix | Role | Gateway |
|---|---|---|---|
| MGMT | `/26` at offset 0 | Server Management | `.1` |
| USERS | `/26` at offset 64 | Corporate Users | `.65` |
| VOICE | `/26` at offset 128 | Voice Services | `.129` |
| GUEST | `/26` at offset 192 | Guest Access | `.193` |

## Example custom profile

Request: 40 users, 20 phones, 10 cameras, 5 management addresses, 10 guest addresses.

| Segment | Size | Prefix | Offset | Role |
|---|---|---|---|---|
| USERS | 40 hosts | `/26` | `.0` | Corporate Users |
| VOICE | 20 hosts | `/27` | `.64` | Voice Services |
| CAMERAS | 10 hosts | `/28` | `.96` | Guest Access (or a dedicated role if it exists) |
| MGMT | 5 hosts | `/29` | `.112` | Server Management |
| GUEST | 10 hosts | `/28` | `.128` | Guest Access |

This fits in one `/24` (136 addresses used before alignment padding). It is a **custom VLSM plan**, not the current seed rule: the seed script only creates the standard four `/26` segments. If the user wants it applied, an external writer or a seed-script change is required.

## Fit checks

- "How many standard sites fit?" → free `/24` count divided by 1 (each standard site needs one `/24`).
- "How many custom sites fit?" → free `/24` count divided by the number of `/24`s one profile needs.
- "Can this fit in the existing site block?" → compare the required prefix lengths and alignment with the site's four `/26`; if the request changes roles/sizes, it is a custom plan.
- Always verify with `netbox_get_available_prefixes` and the IP cross-check; arithmetic alone is not evidence.
