<div align="center">

# agy-cache-keepalive

**Adaptive Prompt-Cache Keep-Alive Engine & Countdown Timer for Antigravity 2.0**

**English** | [简体中文](./README.zh-CN.md)

</div>

---

Standalone **Antigravity 2.0** plugin providing an **active, adaptive prompt-cache keep-alive engine**, plus a bottom-bar cache freshness countdown and warm-vs-cold cost estimator.

> **100% Standalone**: Installed at `~/.gemini/config/plugins/agy-cache-keepalive/` with zero external dependencies and without modifying Antigravity's application bundle.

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

- **Probe Ledger, Real Cost & Net ROI Attribution (v2.2–v2.3)**:
  - **Persistent probe history & error visibility**: Records the latest 60 auto/manual probe events (timestamp, conversation, hit/miss/error, gap, cache-read / uncached-input / output tokens, rollback status, failure reason) and persists per-conversation `virtualLastWarmAtMs` across sidecar restarts.
  - **Honest 3-part cost accounting**: Calculates every probe's true estimated spend (`cacheRead + uncachedInput + output`), exposing both per-probe estimates (`Hit` vs `Miss` cost) and cumulative model/session spend.
  - **Strict savings separation**: Clearly distinguishes **All cache saved** (natural back-to-back turns & tool calls) from **Keep-alive saved** (only credits returning real turns that hit `≥75%` after idling *beyond* the estimated TTL) and shows **Keep-alive Net ROI** (`Keep-alive saved − Probe spend`).
  - **Estimated vs. observed clarity**: Distinguishes local timer estimates (`Exp?` / `Likely Expired (Est.)`) from observed cold reads (`hit < 50%`) and displays the remaining AFK idle keep-alive window separately from single-turn TTL.
- **Global Defaults + Per-Conversation Policy Overrides (v2.1)**:
  - All keep-alive & TTL policy settings (active keep-alive switch, adaptive AIMD, interval ceiling / fixed interval, min context tokens, max idle cutoff, manual TTL, and expiry warning) support per-conversation overrides with automatic pruning when matching global defaults; UI display preferences remain global and hiding the pill never stops background keep-alive.
  - Supports bidirectional overrides & background renewal: keep global keep-alive OFF and enable specific high-context threads, or keep global ON and mute specific threads; active threads with effective keep-alive ON continue staying warm even after switching tabs.
  - **Strict AIMD & TTL isolation**: Passive real turns continue refining per-model TTL estimates across chats, while natural expirations on non-keep-alive chats and manual non-adaptive probes never shrink the shared AIMD interval or falsely trip the circuit breaker.
- **Active Silent Keep-Alive (Default ON)**:
  - Periodically renews the focused conversation's KV prefix cache using the exact parent `modelEnum` and immediately reverts the ping turn with `{ conversationOnly: true }` (never touches workspace files).
  - Race-safe rollback: only reverts if no concurrent user turn was appended during the ~2.5s probe flight.
  - Typing-safe & idle-only: automatically defers if the conversation is running or if you have unsent text in the composer; automatically sleeps after `keepaliveMaxIdleMin` (default 25 min) of user inactivity.
- **AIMD Adaptive TTL Engine (Follows Upstream Policy Changes)**:
  - Learns per-model empirical TTL online from both real turns and probes.
  - **2-Strike Anti-Replica-Hopping Debounce**: a single `0%` miss is ignored as a transient replica hop; 2 consecutive misses trigger multiplicative interval shrink (`×0.65` down to `90s`).
  - **Sustained-Streak Relaxation**: Starts at `360s` (6 min); 10 consecutive clean hits (`≥75%`) cautiously widen the interval (`+15%` up to `480s` / 8 min) to save quota.
  - **Automatic Circuit Breaker**: trips for 2 hours if misses persist at the `90s` floor or if real turns after keep-alive stop hitting (e.g., if upstream stops honoring sliding renewal).
- **Bottom-Bar Countdown & Decision Popover**:
  - Green countdown while fresh (resets automatically after each silent renewal), amber warning near boundary, red `Expired` after expiry.
  - Popover displays live keep-alive status, learned TTL/interval/hit-rate, warm-vs-cold cost delta, a quick toggle, and a **Keep Warm** manual trigger.
  - Dedicated Antigravity side-pane settings page (`Cache Keep-Alive`) with per-model adaptive telemetry.

## Install & Uninstall

### Option 1: Install via Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/Rudy-GOGOGO/agy-cache-keepalive
```

### Option 2: Install from Local Clone

```bash
# Clone the repo
git clone https://github.com/Rudy-GOGOGO/agy-cache-keepalive.git
cd agy-cache-keepalive

# Install locally into ~/.gemini/config/plugins/agy-cache-keepalive
sh ./install.sh

# Run unit tests
npm test

# Uninstall cleanly
sh ./uninstall.sh
```

## Runtime Scope & Security Disclosure

- **Read-only filesystem access**: reads `~/.gemini/antigravity/conversations/*.db` (SQLite `PRAGMA query_only=ON`) and optional local language/currency preferences (never touches credentials or Keychain).
- **Plugin data directory**: writes only to `~/.gemini/antigravity/plugin_data/agy-cache-keepalive/{settings,keepalive-state}.json` (`0600`).
- **Localhost only**: connects exclusively to Antigravity's local CDP endpoint (`127.0.0.1` via `DevToolsActivePort`) and serves its sidecar Web UI on `127.0.0.1` authenticated with `SIDECAR_TOKEN`. Makes **zero** external network requests.
- **Zero tampering**: never modifies `app.asar` or Antigravity binaries; uses safe DOM APIs only (no `innerHTML` or `eval`).

## Related Antigravity Plugins

- **[agy-context-inspector](https://github.com/Rudy-GOGOGO/agy-context-inspector)** — Purely local, zero-pollution context browser for Antigravity 2.0 (Full Context Browser, File Activity, Subagent Network, MCP call traces, Hooks audit, Rules budget, and Skills timeline).

## License

MIT
