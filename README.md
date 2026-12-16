<div align="center">

# Cache Keep-Alive & Timer (`agy-powertools-mods-cache-tool`)

**Adaptive Prompt-Cache Keep-Alive Engine & Countdown Timer for Antigravity 2.0**

**English** | [简体中文](./README.zh-CN.md)

</div>

---

Standalone **Antigravity 2.0** companion plugin providing an **active, adaptive prompt-cache keep-alive engine** plus a bottom-bar cache freshness countdown and warm-vs-cold cost estimator — 100% decoupled from `agy-powertools` updates.

> **Independent Community Mod**: Installed side-by-side at `~/.gemini/config/plugins/agy-powertools-mods-cache-tool/` without modifying a single file inside `agy-powertools/` or Antigravity's application bundle.

## Why v2.0 Exists (Empirical Findings)

Controlled prospective tests on Antigravity Desktop & CLI (`Gemini 4 Neon (High)`, ~90K–125K tokens) showed:

1. **Side-channel probes fail to hit the parent KV cache**:
   - `/btw` (`trajectoryType: 22`) gets a new `sessionID` and divergent system prefix → **0% hit**.
   - `forkConversation` gets a new `sessionID` and `Conversation ID` prefix → **0% hit**.
2. **Silent Ping + `conversationOnly: true` Rollback hits ~97.7% with zero pollution**:
   - Sending a minimal single-token turn on the active conversation using the exact parent `modelEnum` hits **97.6%–97.7%** cache (`~21` output tokens total), then immediately rolling back via `revertToIndex(..., { conversationOnly: true })` restores `steps` to the exact pre-probe count (**zero chat history pollution**, **zero workspace file changes**).
3. **Upstream implicit caching TTL is dynamic**:
   - Google's implicit caching is best-effort with no fixed SLA; our tests observed eviction around `8.3–10.3m` during peak hours and survival past `11.0m` during off-peak hours, plus ~`6.7%` single-request replica hopping.

Full methodology, raw tables, and reproducible scripts:
- Empirical report: [English](./docs/EMPIRICAL_BENCHMARK.md) | [简体中文](./docs/EMPIRICAL_BENCHMARK.zh-CN.md)
- Benchmark suite: [`benchmarks/`](./benchmarks/README.md) (`cli-ttl-and-keepalive.mjs`, `desktop-channel-probe.mjs`, `desktop-ab-renewal.mjs`)

## Core Capabilities

- **Active Silent Keep-Alive (Default ON)**:
  - Periodically renews the focused conversation's KV prefix cache using the exact parent `modelEnum` and immediately reverts the ping turn with `{ conversationOnly: true }` (never touches workspace files).
  - Race-safe rollback: only reverts if no concurrent user turn was appended during the ~2.5s probe flight.
  - Typing-safe & idle-only: automatically defers if the conversation is running or if you have unsent text in the composer; automatically sleeps after `keepaliveMaxIdleMin` (default 25 min) of user inactivity.
- **AIMD Adaptive TTL Engine (Follows Upstream Policy Changes)**:
  - Learns per-model empirical TTL online from both real turns and probes.
  - **2-Strike Anti-Replica-Hopping Debounce**: a single `0%` miss is ignored as a transient replica hop; 2 consecutive misses trigger multiplicative interval shrink (`×0.65` down to `90s`).
  - **Sustained-Streak Relaxation**: 10 consecutive clean hits (`≥85%`) cautiously widen the interval (`+15%` up to `600s`) to save quota.
  - **Automatic Circuit Breaker**: trips for 2 hours if misses persist at the `90s` floor or if real turns after keep-alive stop hitting (e.g., if upstream stops honoring sliding renewal).
- **Bottom-Bar Countdown & Decision Popover**:
  - Green countdown while fresh (resets automatically after each silent renewal), amber warning near boundary, red `Expired` after expiry.
  - Popover displays live keep-alive status, learned TTL/interval/hit-rate, warm-vs-cold cost delta, a quick toggle, and a **Keep Warm** manual trigger.
  - Dedicated Antigravity side-pane settings page (`Cache Keep-Alive`) with per-model adaptive telemetry.

## Install & Uninstall

```bash
# Clone the repo
git clone https://github.com/Rudy-GOGOGO/agy-powertools-mods-cache-tool.git
cd agy-powertools-mods-cache-tool

# Install locally into ~/.gemini/config/plugins/agy-powertools-mods-cache-tool
sh ./install.sh

# Run unit tests
npm test

# Uninstall cleanly
sh ./uninstall.sh
```

## Runtime Scope & Security Disclosure

- **Read-only filesystem access**: reads `~/.gemini/antigravity/conversations/*.db` (SQLite `PRAGMA query_only=ON`) and optionally `~/.gemini/antigravity/plugin_data/agy-powertools/{settings,exchange-rates}.json` (language & currency preferences only; never touches credentials or Keychain).
- **Plugin data directory**: writes only to `~/.gemini/antigravity/plugin_data/agy-powertools-mods-cache-tool/{settings,keepalive-state}.json` (`0600`).
- **Localhost only**: connects exclusively to Antigravity's local CDP endpoint (`127.0.0.1` via `DevToolsActivePort`) and serves its sidecar Web UI on `127.0.0.1` authenticated with `SIDECAR_TOKEN`. Makes **zero** external network requests.
- **Zero tampering**: never modifies `app.asar`, Antigravity binaries, or any `agy-powertools` files; uses safe DOM APIs only (no `innerHTML` or `eval`).

## License

MIT
