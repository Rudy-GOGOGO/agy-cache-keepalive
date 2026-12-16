**English** | [简体中文](./README.zh-CN.md)

---

# Reproducible Benchmarks

This directory contains three standalone scripts to empirically measure Antigravity 2.0 implicit prompt caching behavior locally. Every script isolates runs with random nonces and cleans up throwaway conversations automatically without modifying real conversations or workspace files.

See full empirical results in [`docs/EMPIRICAL_BENCHMARK.md`](../docs/EMPIRICAL_BENCHMARK.md).

## 1. CLI Static TTL Decay & Periodic Keep-Alive

[`cli-ttl-and-keepalive.mjs`](./cli-ttl-and-keepalive.mjs) creates 9 isolated `~122K`-token CLI sessions (7 static buckets `120s–600s` + 2 keep-alive groups `180s / 240s`) with automatic `+6s` double-retry attribution on any miss.

```bash
# 1. Warm up all buckets and verify hot baselines
node benchmarks/cli-ttl-and-keepalive.mjs init

# 2. Trigger scheduled buckets at each elapsed mark (seconds)
node benchmarks/cli-ttl-and-keepalive.mjs run-due 120
node benchmarks/cli-ttl-and-keepalive.mjs run-due 180
node benchmarks/cli-ttl-and-keepalive.mjs run-due 240
node benchmarks/cli-ttl-and-keepalive.mjs run-due 300
node benchmarks/cli-ttl-and-keepalive.mjs run-due 360
node benchmarks/cli-ttl-and-keepalive.mjs run-due 480
node benchmarks/cli-ttl-and-keepalive.mjs run-due 540
node benchmarks/cli-ttl-and-keepalive.mjs run-due 600
node benchmarks/cli-ttl-and-keepalive.mjs run-due 720

# 3. Print JSON summary & clean up all throwaway CLI DB files
node benchmarks/cli-ttl-and-keepalive.mjs summary
node benchmarks/cli-ttl-and-keepalive.mjs cleanup
```

## 2. Desktop Keep-Alive Channel Comparison (~1 min)

[`desktop-channel-probe.mjs`](./desktop-channel-probe.mjs) warms an isolated `~85K`-token Antigravity 2.0 desktop conversation and compares `/btw` (`trajectoryType: 22`), `forkConversation`, and `Direct Minimal Ping + conversationOnly: true Revert`, then cleans up all throwaway conversations.

> Run inside an Antigravity session shell with `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` set, while Antigravity Desktop is running with local CDP (`DevToolsActivePort`).

```bash
node benchmarks/desktop-channel-probe.mjs
```

## 3. Desktop Parallel A/B Renewal Benchmark (11 min)

[`desktop-ab-renewal.mjs`](./desktop-ab-renewal.mjs) warms two independent `~90K`-token desktop conversations concurrently (Test group runs periodic Ping + `conversationOnly: true` Revert; Control stays idle) and compares final real-turn hit rates.

```bash
# Default: Gemini 4 Neon (High), 180s probe interval, 660s (11m) duration
node benchmarks/desktop-ab-renewal.mjs

# Optional flags: customize duration & interval (seconds)
node benchmarks/desktop-ab-renewal.mjs --duration 900 --interval 240
```
