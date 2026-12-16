**English** | [简体中文](./EMPIRICAL_BENCHMARK.zh-CN.md)

---

# Antigravity 2.0 Prompt Cache Empirical Benchmark & Methodology

This report documents the **three prospective controlled experiments** behind the `agy-cache-keepalive` v2.0 architecture. All measurements come directly from live Antigravity subscription channels (no retrospective guesswork), and every script is open-sourced under [`benchmarks/`](../benchmarks/README.md) for local reproduction.

---

## Key Findings at a Glance

| Dimension | Empirical Conclusion | Primary Evidence |
| :--- | :--- | :--- |
| **1. Is implicit cache TTL fixed at 5 minutes?** | **No — dynamic LRU varying with load** | On `Gemini 4 Neon (High)`: peak morning run (08:45, ~124K tok) stayed `98.2%` at `500s` (8.3m) and dropped to `0%` at `618s` (10.3m); midday run (11:54, ~90K tok) control group survived `660s` (11.0m) at `97.58%` |
| **2. Does Refresh-on-Read renewal work?** | **Confirmed** | `K_180s` spanned **13.0 minutes** across 4 periodic probes + final real question (past `S_600s`'s 10.3m eviction cliff) with **5/5 rounds at `98.2%`** |
| **3. Replica Hopping** | **Confirmed (~6.7% random miss rate)** | 2 of 30 short-gap warm calls missed at `29s` and `33s`, then recovered to `98.0%–98.2%` on `+7s` retry; **2-Strike debounce is mandatory** |
| **4. Tail Recalculation Boundary** | **Exact `2,049–2,050` tokens** | Every warm turn recalculates ~`2,050` trailing tokens + delta input, fixing the 125K hit ceiling at **`98.2%`** |
| **5. Zero-Pollution Desktop Channel** | **Only Direct Minimal Ping + `conversationOnly: true` Revert works** | `/btw` (`0%`) and `forkConversation` (`0%`) assign new `sessionID`s and alter prefixes; `agy` CLI uses an isolated DB; Scheme D achieved **`97.59%–97.72%`** across 4 turns, `21–22` out tokens, and exact step restoration (`2 → 4 → 2`) |
| **6. Quota & Cost Leverage** | **14.7× – 18.0× ROI** | One 125K warm probe ≈ `$0.0255` (~`0.01%` 5h quota) vs `$0.375` cold read; 400K context reaches **18×** leverage |

---

## 1. Methodology

1. **Unique Nonce Isolation**: Every test bucket creates a brand-new conversation seeded with incompressible structured text containing a unique timestamp + random nonce (`~90K–125K` tokens), eliminating cross-session prefix leakage.
2. **Exact Per-Turn SQLite Readings**: Reads per-generation Protobuf fields directly from local SQLite (`PRAGMA query_only=ON`): `inputTokens`, `cacheReadTokens`, `outputTokens`, `thinkingTokens`, `ttftMs`, and `sessionID`.
3. **Post-Miss Double-Retry Attribution**: Any unexpected `<75%` miss triggers `Retry-1` and `Retry-2` at `+6~7s` to distinguish true eviction from single-request replica hopping.
4. **Parallel A/B Control**: Desktop renewal runs Test (Ping+Revert) and Control (Idle) concurrently to eliminate time-of-day load variance.
5. **Auto-Cleanup**: All scripts delete throwaway conversations in `finally{}` blocks.

---

## 2. Experiment 1: Static TTL Decay, Sliding Renewal & Quota (CLI Channel)

- **Script**: [`benchmarks/cli-ttl-and-keepalive.mjs`](../benchmarks/cli-ttl-and-keepalive.mjs)
- **Setup**: 2026-12-16 08:32–08:47 (+08:00), `Gemini 4 Neon` (`--effort high`), 9 isolated `~122K–125K` token conversations, 40 requests total.
- **Observed Endpoint**: `https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`

### 2.1 Static TTL Decay Curve (7 Independent Buckets)

| Bucket | Actual Gap | `totalInput` | `cacheRead` | `uncachedIn` | **Hit Rate** | `outTok` | `TTFT` | Notes |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `S_120s` | `133s` (2.2m) | `123,221` | `120,952` | `2,269` | **98.2%** | `10` | `2,748ms` | Full hit |
| `S_180s` | `200s` (3.3m) | `121,899` | `119,621` | `2,278` | **98.1%** | `21` | `2,990ms` | Full hit |
| `S_240s` | `260s` (4.3m) | `123,099` | `120,831` | `2,268` | **98.2%** | `9` | `2,905ms` | Full hit |
| `S_300s` | `317s` (5.3m) | `121,747` | `119,479` | `2,268` | **98.1%** | `9` | `4,178ms` | Past 5m, no decay |
| `S_360s` | `387s` (6.5m) | `124,288` | `122,006` | `2,282` | **98.2%** | `19` | `2,790ms` | Full hit |
| `S_480s` | `500s` (8.3m) | `124,281` | `122,013` | `2,268` | **98.2%** | `9` | `3,862ms` | Past 8m, full hit |
| `S_600s` | `618s` (10.3m) | `124,791` | `0` | `124,791` | **0.0%** | `10` | `3,688ms` | Evicted (rebuilt on Retry-1) |

### 2.2 Periodic Sliding Renewal (12.5–13.0 Minutes)

- **`K_180s`** (4 probes @ ~180s + real follow-up at `782s`): **5/5 rounds at `98.2%`**, probe output only `9` tokens.
- **`K_240s`** (3 probes @ ~240s across `748s`, all `98.2%`): final follow-up after `33s` hit a random `0%` replica hop; `+7s` Retry-1 recovered to `98.0%`, Retry-2 `98.2%`.

### 2.3 Replica Hopping & Quota Impact

- Across 30 short-gap warm calls, 2 hit `0%` (`29s`, `33s`) → **~`6.7%`** random miss rate.
  - A 1-Strike breaker has a `24.2%` false-trip chance over 4 consecutive probes; **2-Strike debounce** drops that to `0.45%`.
- All 40 requests combined (including 9 cold 122K warmups + 3 cold misses) consumed `2.07%` of `gemini-5h` (`98.87% → 96.80%`) and only `0.02%` of `gemini-weekly` (`97.11% → 97.09%`).

---

## 3. Experiment 2: Antigravity Desktop Channel Selection

- **Script**: [`benchmarks/desktop-channel-probe.mjs`](../benchmarks/desktop-channel-probe.mjs)
- **Setup**: Isolated desktop conversation warmed to `~84.6K` tokens; each candidate channel tested at `15s` gap.

| Candidate Channel | Measured Hit (`cacheRead / totalInput`) | `sessionID` | Parent `steps` | Decision |
| :--- | :--- | :--- | :--- | :--- |
| **A. `/btw` side question** (`trajectoryType: 22`) | **`0%`** (`0 / 85,512`) | New `sessionID` | `2 → 2` | **Eliminated** |
| **B. `forkConversation`** | **`0%`** (`0 / 85,007`) | New `sessionID` | `2 → 2` | **Eliminated** (alters `Conversation ID` in system prompt) |
| **C. `agy` CLI `--resume`** | Unreachable | Separate DB store | — | **Eliminated** |
| **D. Direct Minimal Ping + `revertToIndex(..., { conversationOnly: true })`** | Ping **`97.39%`** (`82,555 / 84,767`); post-revert turn **`97.58%`** (`82,718 / 84,767`) | **Same `sessionID`** | `2 → 4 → 2` (**zero pollution**) | **Selected** |

---

## 4. Experiment 3: Desktop 11-Minute Parallel A/B Renewal & Dynamic TTL

- **Script**: [`benchmarks/desktop-ab-renewal.mjs`](../benchmarks/desktop-ab-renewal.mjs)
- **Setup**: 2026-12-16 11:43–11:54 (+08:00), `Gemini 4 Neon (High)` (`modelEnum: 1532`), two parallel `~90K`-token conversations.

| Turn | Test Group (Scheme D: Ping + `conversationOnly` Revert @ 180s) | Control Group (Idle) |
| :--- | :--- | :--- |
| `t = 0s` Warmup | `89,931` tok, `steps = 2` | `89,934` tok, `steps = 2` |
| `t = 180s` Probe #1 | **`97.59%`** (`87,874 / 90,045`), `out = 22`, `steps 2→4→2` | Idle |
| `t = 360s` Probe #2 | **`97.72%`** (`87,996 / 90,045`), `out = 22`, `steps 2→4→2` | Idle |
| `t = 540s` Probe #3 | **`97.72%`** (`87,996 / 90,045`), `out = 21`, `steps 2→4→2` | Idle |
| `t = 660s` (11.0m) Real Turn | **`97.72%`** (`87,996 / 90,052`), `in = 2,056`, `preSteps = 2` | **`97.58%`** (`87,877 / 90,053`), `in = 2,176` |

**Takeaways**:
1. Repeated Ping + `conversationOnly: true` Revert cycles never invalidate the KV cache (`87,996` tokens locked across all cycles, `21–22` output tokens per probe, `0` leftover steps).
2. Implicit cache TTL visibly shifts with server load (`10.3m` eviction at 08:45 vs `11.0m` survival at 11:54), confirming why online adaptive TTL estimation is essential.

---

## 5. Mapping to `v2.0.0` Architecture

These findings directly drive [`keepalive.mjs`](../sidecars/cache-monitor/keepalive.mjs):
1. **Channel**: Scheme D — same-model minimal ping + race-safe `conversationOnly: true` rollback.
2. **Adaptive AIMD Controller**: Starts at `360s` (6 min) and learns per-model TTL online; shrinks multiplicatively (`×0.65` to `90s` floor) on confirmed 2-Strike misses; relaxes cautiously (`+15%` to `480s` ceiling) after 10 clean hits.
   - *Additional live long-session observation*: On a heavily reused `~301K`-token desktop session during off-peak midday hours (`12:56 → 14:10 +08`, `4,433s` / `73.9m` of complete silence after AFK sleep), the first returning turn still achieved **`99.06%`** cache hit (`298,606 / 301,452`) with elevated TTFT (`11.1s` vs `~5s` hot), consistent with Google's tiered KV cache retention (up to 24h best-effort) during off-peak load.
3. **2-Strike Anti-Replica-Hopping**: Debounces transient single misses without shrinking or tripping the breaker.
4. **Automatic Circuit Breaker**: Pauses for 2 hours if misses persist at `90s` or if post-warm real turns repeatedly miss.
5. **Safety Gates**: Runs only when `status === IDLE`, composer draft is empty, context `≥ 32K` tokens, and user idle duration is within `keepaliveMaxIdleMin` (default 25 min).
