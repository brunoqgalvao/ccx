# ccx — Multi-Account Orchestrator for Claude Code

**Date:** 2026-07-03
**Status:** Draft for review
**Owner:** Bruno Galvão

## Problem

Bruno runs Claude Code with two Anthropic subscription accounts (personal + work) and today switches between them by manually logging in/out, mentally tracking each account's 5-hour session window, weekly quota, and the Fable-scoped weekly cap (Fable may consume only ~50% of the weekly quota, so it tops out while general quota remains). Claude Code has no native multi-account support and no built-in failover when a limit is hit.

`ccx` is a small CLI that owns both accounts' credentials, always knows both accounts' limit status, picks the best account when launching Claude Code, and assists switching (including resuming the current conversation) when a limit is hit.

## Goals

1. Launch Claude Code on the account with the most effective headroom for the model being used — no manual login juggling.
2. Track all three limit gauges per account: 5h session, weekly-all, weekly-scoped (Fable).
3. Assist failover on a hard limit: swap account and resume the same conversation (`claude --continue`), honoring a cache-aware policy.
4. Visibility: a `status` command and statusline segment showing both accounts' gauges and reset times.
5. Warnings: macOS notifications on severity transitions (`normal → warning → critical`) for any gauge on either account.

## Non-Goals

- No proxy/interception of API traffic (no `ANTHROPIC_BASE_URL` layer). Switching happens at process boundaries only.
- No mid-session hot-swap: prompt cache is account-scoped and model-scoped, so in-flight switching buys nothing over exit-swap-resume. Accounts are interchangeable quota pools (user decision) — no project→account affinity rules.
- No usage *history* database, projections, or burn-rate analytics — onwatch (already installed) does that. ccx keeps only the latest snapshot per account.
- No support for claude.ai web/desktop sessions — Claude Code CLI only.
- No N>2 accounts in the data model design... it supports N accounts naturally, but UX is designed and tested for 2.

## Verified Mechanisms (facts this design relies on)

All verified live on this machine on 2026-07-03:

1. **Live credential slot.** Claude Code on macOS stores OAuth credentials as JSON in the Keychain generic password: service `Claude Code-credentials`, account `<username>`. Shape: `{"claudeAiOauth": {"accessToken", "refreshToken", "expiresAt", ...}}`. Claude Code reads it at startup and writes back rotated tokens.
2. **Usage endpoint.** `GET https://api.anthropic.com/api/oauth/usage` with headers `Authorization: Bearer <accessToken>`, `anthropic-beta: oauth-2025-04-20`, `User-Agent: claude-code/<version>` returns a `limits[]` array: `{kind: session|weekly_all|weekly_scoped, percent, severity: normal|warning|critical, resets_at, scope: {model: {display_name}}, is_active}`. The Fable cap appears as `weekly_scoped` with `scope.model.display_name == "Fable"`. Unofficial endpoint; aggressively rate-limited (~5 req/token; ~1 req/min without the User-Agent header).
3. **Statusline feed.** Claude Code invokes the configured `statusLine.command` with JSON on stdin that includes a `rate_limits` object (same source as `/usage`) — free real-time limit data for the *active* account while a session runs. Bruno's current statusline chain: tee to `~/.onwatch/data/anthropic-statusline.json` → `bun x ccusage statusline`.
4. **Token refresh.** `POST https://console.anthropic.com/v1/oauth/token` with Claude Code's public OAuth client ID (`9d1c250a-e61b-44d9-88ed-5944d1962f5e`) and the refresh token rotates the token pair (mechanism proven by onwatch, which writes results back to the Keychain). `invalid_grant` means the refresh token is dead → account needs interactive re-login.
5. **No native alternative.** Claude Code has no profiles, no non-interactive `/usage`, no auth fallback (verified against docs + GitHub issues, mid-2026).

## Architecture

Single TypeScript CLI on Bun (Bruno's ecosystem; fast enough startup for statusline use), installed as `ccx`. Five units:

```
┌─────────┐   launch/swap   ┌──────────┐   read gauges   ┌──────────────┐
│ Launcher │ ──────────────▶ │  Vault   │                │ Usage Service │
│  (ccx)   │                 │(Keychain)│                │ (poll+bridge) │
└────┬─────┘                 └──────────┘                └──────┬───────┘
     │            picks account via                            │
     └────────────────▶ ┌────────┐ ◀───────────────────────────┘
                        │ Picker │        snapshots
                        └────────┘
              ┌───────────┐  ┌──────────┐
              │ Statusline│  │ Notifier │   (both consume snapshots)
              └───────────┘  └──────────┘
```

### 1. Credential Vault

**Purpose:** own both accounts' OAuth credential sets; control which one occupies the live slot.

- Vault entries: Keychain generic passwords, service `ccx-vault-<name>` (`personal`, `work`), value = the exact JSON Claude Code stores. Tokens never touch disk.
- `state.json` records `active_account` plus, per account, the SHA-256 of its current refresh token — used to identify which account owns the live slot before any write (guards against clobbering after out-of-band logins).
- **Operations:**
  - `activate(name)`: sync-back live slot → its owning vault entry (matched by token hash), then copy vault entry `<name>` → live slot, update state.
  - `syncBack()`: after a Claude Code session exits, copy live slot → owning vault entry (captures tokens Claude Code rotated). Runs on launcher exit and on `ccx sync`.
  - `refreshParked(name)`: when the parked account's access token is expired/expiring (or usage poll gets 401), refresh directly against the token endpoint (mechanism #4) and update the vault entry. On `invalid_grant`: mark account `needs-login` in state, notify, stop polling it. Direct refresh is used because no non-interactive CLI path exists to refresh a *parked* account (Claude Code only refreshes the live slot, and running a throwaway turn would burn quota).
  - `import(name)`: capture the *current* live slot into vault entry `<name>` (used during setup: log in to account A normally, `ccx import personal`, log in to B, `ccx import work`).
- **Recovery path** if direct refresh ever breaks (endpoint change): `ccx swap` makes the account live; Claude Code refreshes it natively on next launch.

### 2. Usage Service

**Purpose:** maintain a fresh snapshot of all gauges for both accounts in `state.json`.

- **Active account (primary source — free, real-time):** `ccx statusline` receives Claude Code's statusline JSON on stdin, extracts `rate_limits`, writes the snapshot (atomic temp-file + rename), preserves the existing tee to onwatch's bridge file, and pipes through to the configured render command (default: `bun x ccusage statusline`), appending ccx's account segment to the rendered line.
- **Parked account (and active fallback):** on-demand poll of the usage endpoint (mechanism #2) with the required headers. Polled lazily — when `ccx` launches, on `ccx status`, and by the notifier timer — never more than once per `poll_min_interval` (default 300s, per account; last-poll timestamp in state). On 429: respect `retry-after`, exponential backoff, serve stale snapshot marked with its age. On 401: trigger `refreshParked`, retry once.
- Snapshot shape (per account): `{fetched_at, source: statusline|poll, gauges: [{kind, percent, severity, resets_at, scope_model, is_active}]}`.
- **Degraded mode:** if the endpoint breaks entirely, active-account data still flows via statusline; picking falls back to "prefer account not marked limited; on hard limit just swap" — predictive picking is disabled, orchestration still works.

### 3. Picker

**Purpose:** decide which account a new session should use.

- `effectiveHeadroom(account, model)` = min of `100 − percent` over applicable gauges: `session` and `weekly_all` always; `weekly_scoped` only when its `scope_model` matches the launch model family (e.g., Fable). Launch model comes from `--model` passthrough arg, else `model` in `~/.claude/settings.json` (currently `claude-fable-5[1m]` → Fable).
- Pick: highest effective headroom; tiebreak (within `tiebreak_margin`, default 5 points): the account whose *binding* gauge resets sooner. Stale snapshots (> `stale_after`, default 30 min) trigger a poll before picking; if polling fails, pick with stale data and say so.
- Pure function over snapshots → trivially unit-testable.

### 4. Launcher

**Purpose:** the `ccx` entry point wrapping `claude`.

- `ccx [claude args...]`: refresh snapshots → pick account → `activate` if different from current → warn if any gauge of the chosen account is `warning`+ → spawn `claude` with passthrough args → on exit, `syncBack()` → run failover assessment.
- **Failover assessment (after claude exits):** if the just-used account's binding gauge for the session's model is `critical`/`is_active` (limit hit), and `resets_at − now > switch_min_reset_wait` (default 30 min — the cache-aware rule: if the reset is near, waiting is cheaper than re-reading the whole context uncached), and the other account has headroom:
  - other account has Fable headroom → offer: `Resume on <other>? [Y/n]` → `activate(other)` + `claude --continue`.
  - both accounts' Fable pools topped but general quota remains → offer resume on the better account with a model downgrade (`claude --continue --model opus`), burning the underused general pool.
  - otherwise → print soonest reset time across accounts and exit.
- Non-interactive mode (`ccx -p ...`): same logic but auto-applies the top option instead of prompting (opt-out flag `--no-failover`).
- **Concurrency guard:** the live slot is global — one active account for all sessions. Before `activate`, detect other running `claude` processes (pgrep); if found, warn and require `--force` (a running session will later sync-back *its* account's rotated tokens; the token-hash ownership check in the Vault makes that safe, but two accounts can't be live simultaneously).

### 5. Statusline & Notifier

- **Statusline segment** (appended to existing render): compact both-account view, e.g. `⚡P 5h 23%·wk 44%·F 75%! │ W 5h 4%·wk 12%·F 30%` (active account marked, `!` = warning+, `✗` = limit active, `?` = stale data). Exact glyphs are an implementation detail.
- **Notifier:** `ccx notify` compares the previous snapshot's severities to the current one and emits a macOS notification (`osascript`/`terminal-notifier`) on any transition upward, per account/gauge, throttled to once per gauge per hour. Scheduling: invoked opportunistically from `ccx statusline` runs (which fire continuously during sessions — checks parked account at most every `poll_min_interval`); no daemon/launchd in MVP.

## CLI Surface

```
ccx [claude args...]      # pick best account, launch claude (default command)
ccx status [--json]       # both accounts: gauges, severities, resets, active marker
ccx swap [name] [-c]      # switch live slot (default: the other account); -c = claude --continue
ccx import <name>         # capture current live slot into the vault (setup)
ccx sync                  # manual live-slot → vault sync-back
ccx statusline            # stdin JSON → snapshot + render (wired into settings.json)
ccx doctor                # keychain access, endpoint reachability, token validity, settings wiring
```

Setup flow (documented in README): `claude /login` (account 1) → `ccx import personal` → `claude /login` (account 2) → `ccx import work` → `ccx doctor` → optionally replace `statusLine.command` with `ccx statusline` (ccx prints the exact settings.json edit; it does not modify settings itself).
Optional alias: `alias cc="ccx --dangerously-skip-permissions"` (Bruno's current `cc` alias points at bare `claude`).

## Configuration & State

- `~/.ccx/config.json`: account names, `switch_min_reset_wait` (30 min), `poll_min_interval` (300 s), `stale_after` (30 min), `tiebreak_margin` (5), statusline passthrough command, `claude-code` User-Agent version string for the poller.
- `~/.ccx/state.json`: active account, per-account snapshot + last-poll timestamp + refresh-token hash + `needs-login` flag, notifier's last-seen severities. **No secrets in either file** (mode 0600 regardless).

## Failure Modes

| Failure | Behavior |
|---|---|
| Usage endpoint changes/breaks | Degraded mode: statusline-only data, no predictive picking; swap-on-limit still works. `ccx doctor` flags it. |
| Direct token refresh breaks | Parked account marked `needs-login`; recovery via `ccx swap` (native refresh) or interactive `/login` + `ccx import`. |
| `invalid_grant` on parked refresh | Same: `needs-login`, notify once, stop polling that account. |
| Keychain access denied | Clear error naming the item; `ccx doctor` verifies read/write on both vault entries and the live slot. |
| Endpoint 429 | Respect `retry-after`, backoff, serve stale-marked snapshot. |
| Live slot rotated by an out-of-band login | Token-hash ownership check prevents wrong-entry sync-back; unrecognized slot → prompt `ccx import`. |
| Another claude session running during swap | Warn + require `--force`. |
| Stale snapshots at pick time | Poll first; on failure pick with stale data, visibly marked. |

## Security Notes

- Tokens live only in the macOS Keychain (vault entries + live slot); never in files, argv, or logs. `state.json` holds hashes and percentages only.
- The usage endpoint and refresh flow are the same calls Claude Code/onwatch already make with the user's own tokens for the user's own accounts — no third-party services involved.

## Testing Strategy

- **Unit (pure):** Picker (headroom math incl. Fable-scoped gauge, tiebreaks, stale handling), failover policy (reset-wait threshold, account-vs-downgrade ordering), snapshot parsing (endpoint + statusline shapes), severity-transition detection.
- **Integration (mock boundary):** Vault against a fake `security` shim (activate/sync-back/ownership checks); Usage Service against a stubbed HTTP server (200/401/429/network-fail paths).
- **Manual E2E checklist (real accounts, run once before adopting):** import both accounts → `ccx status` shows correct live gauges for both → launch lands on higher-headroom account → `ccx swap -c` resumes a real conversation → sync-back preserves rotated tokens after a session (verify with `ccx doctor`).

## Milestones

1. **MVP (usable day one):** Vault (import/activate/syncBack/refreshParked) + Usage Service polling + Picker + `ccx` launch + `ccx status` + `ccx swap -c` + `ccx doctor`. Manual swap on limit.
2. **Assisted failover:** post-exit failover assessment with resume prompt; `ccx statusline` bridge (snapshot capture + passthrough + segment); notifier on severity transitions.
3. **Polish:** headless auto-failover for `-p` mode, model-downgrade offer, config tuning, README.
