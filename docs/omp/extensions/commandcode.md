# OMP extension: commandcode

`/cmd` — one command covering Command Code session state (zero-data-retention
headers) and account usage for the current billing period.

## Files

| Target | Source |
| --- | --- |
| `~/.omp/agent/extensions/commandcode.ts` | `dot_omp/private_agent/private_extensions/commandcode.ts` |

## State model

ZDR state is per session and lives in memory only. A new session is seeded from
the environment: `CMD_ZDR=1` starts it enabled, anything else (including unset)
starts it disabled. `CMD_ZDR` is read at session start, not set by this
extension or any file this repo manages. Changes made with `/cmd zdr on` /
`off` apply to the current session only and are never written to disk; subagent
requests inherit the root session's choice.

## Header injection

The header is injected at the `fetch` layer, so it covers every request the
process makes to `api.commandcode.ai` — subagents, title generation,
compaction, cache warming, usage probes — not just the active chat model.

A model with no ZDR-capable upstream fails with HTTP 422
(`cmd_zdr_no_providers`) rather than falling back, and routing may change cost.

## Commands

### `/cmd`

Prints the subcommand list, in this order: `usage`, `zdr on`, `zdr off`,
`zdr status`. No network call.

### `/cmd zdr [on|off|status]`

`on` and `off` set the choice for this session only; `status`, or a bare
`/cmd zdr`, reports the current state. Every form prints the same one-line
message, e.g. `Command Code ZDR: On.` / `Command Code ZDR: Off.` Every other
argument — including `toggle`, which the previous `/commandcode-zdr` command
accepted — prints the usage line. There is no keyboard shortcut.

### `/cmd usage`

Transcript message showing, top to bottom:

| Row group | Meaning |
| --- | --- |
| 5h / 7d | Five-hour and weekly credit windows from `windowLimits` |
| month | Derived: `billed ÷ (billed + remaining)`, matching Studio's Usage page |
| bal | Credit balance split by monthly / purchased / free |
| period | Subscription window and days remaining |
| requests / tokens / spend / basis | Billing-period totals from `usage/summary` |

Rows whose source data is absent are omitted, not shown as zero — pay-as-you-go
accounts see no 5h/7d rows at all, and a failed endpoint contributes a line like
`credits unavailable (key rejected (HTTP 401))` instead of zeroing the numbers.

`quota` is accepted as an alias for `usage`. The snapshot is memoized for 30
seconds, so `/cmd usage` immediately after `/cmd quota` costs one round trip.
Re-run `/cmd usage` to refetch; the sheet's muted footer and the plain
content's `as of …` line carry the snapshot time.

The rows are posted as a `Command Code usage` custom message: `display: true`
renders it in the transcript and `excludeFromContext: true` keeps it out of
model context, so it never starts or extends a turn. It scrolls with the chat
and needs no key to dismiss, so the composer and virtual keyboard stay
available.

In the terminal the message's registered renderer draws the snapshot in
`details` as a boxed sheet matching the `/btw` view: a rounded border in
`border`, the bold accent `Command Code usage` title on the top edge, one cell
of padding inside, and a muted footer `as of … · /cmd usage to refresh`, all
wrapped to the terminal width. The sheet mirrors `/usage`: each window has its
own muted label line (`5-hour limit`, `Weekly limit`, `Monthly limit`) above a
shared bar/percentage/amount/reset grid, the balance and billing period are
stacked label-then-value blocks, and the usage totals (`Requests`, `Tokens`,
`Spend`, `Basis`) share one label column. Window rows use an up-to-12-cell
`█`/`░` bar whose width shrinks to fit, percentages right-aligned in five
cells, the `used/cap cr` amount and reset aligned to the widest entry, and
success/warning/error tones; the sheet falls back to the compact plain rows
when the terminal is too narrow for the grid. `content` carries the same rows
as compact plain text (`5h 50% 1.00/2.00 cr · resets in 59m`,
`bal 6.00 cr · monthly 1.00 · purchased 2.00 · free 3.00`, then `as of …`) for
Tern, exports, and the non-UI `ctx.ui.notify` fallback.

## API access

Reads four endpoints with the stored Command Code key. `whoami` runs first
because its `org.id` scopes the two billing reads; `credits`,
`subscriptions`, and `usage/summary` then run in parallel.

Credential resolution, in order:

1. omp's stored key for the `commandcode` provider (`/login`)
2. `COMMAND_CODE_API_KEY`
3. `COMMANDCODE_API_KEY`
4. `~/.commandcode/auth.json` (`apiKey` field)

If none resolve, the command reports the miss instead of prompting. Timeout is
20 seconds per request; other failures surface in the message rather than as
crashes.

The base URL is fixed to `https://api.commandcode.ai`. Account routes live at
the host root, so a `models.yml` inference `baseUrl` override must not be
forwarded to them.

## Related files

`status-line.ts` shows this session's token and cost statistics from the
session manager; it does not read the account data this extension drafts from
the Command Code API. For per-session totals use that widget's numbers; for
account-wide billing use `/cmd usage`.
