[English](./README.md) | **简体中文**

---

# Benchmarks / 实证复现脚本

本目录包含用于验证 Antigravity 2.0 隐式前缀缓存（Implicit Prompt Caching）行为的三个独立复现脚本。所有脚本均采用随机盐隔离并自动清理临时会话，不会修改你的真实对话或工作区文件。

详细实测数据与结论见 [`docs/EMPIRICAL_BENCHMARK.zh-CN.md`](../docs/EMPIRICAL_BENCHMARK.zh-CN.md)。

## 1. CLI 静态 TTL 衰减与滑动续命测试

[`cli-ttl-and-keepalive.mjs`](./cli-ttl-and-keepalive.mjs) 通过 `agy` CLI 构造 9 个独立 `~122K` tokens 会话（7 个静态桶 `120s–600s` + 2 个周期保活组 `180s / 240s`），自动在 Miss 后执行 `+6s` 双探针归因。

```bash
# 1. 初始化并完成预热 + 10s 热基线验证
node benchmarks/cli-ttl-and-keepalive.mjs init

# 2. 按时间节点依次触发到期桶（可由定时器或手动按秒触发）
node benchmarks/cli-ttl-and-keepalive.mjs run-due 120
node benchmarks/cli-ttl-and-keepalive.mjs run-due 180
node benchmarks/cli-ttl-and-keepalive.mjs run-due 240
node benchmarks/cli-ttl-and-keepalive.mjs run-due 300
node benchmarks/cli-ttl-and-keepalive.mjs run-due 360
node benchmarks/cli-ttl-and-keepalive.mjs run-due 480
node benchmarks/cli-ttl-and-keepalive.mjs run-due 540
node benchmarks/cli-ttl-and-keepalive.mjs run-due 600
node benchmarks/cli-ttl-and-keepalive.mjs run-due 720

# 3. 查看汇总 JSON 并清理所有临时 CLI 会话数据库
node benchmarks/cli-ttl-and-keepalive.mjs summary
node benchmarks/cli-ttl-and-keepalive.mjs cleanup
```

## 2. 桌面端保活通道快速筛选（约 1 分钟）

[`desktop-channel-probe.mjs`](./desktop-channel-probe.mjs) 在运行中的 Antigravity 2.0 桌面端新建临时会话并预热至 `~85K` tokens，依次实测 `/btw`（`trajectoryType: 22`）、`forkConversation` 与「原会话极简探针 + `conversationOnly: true` 回滚」的命中率与 `sessionID` 变化，测完自动删除所有临时会话。

> 需在包含 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` 的 Antigravity 会话终端中运行，且桌面端已开启本地 CDP (`DevToolsActivePort`)。

```bash
node benchmarks/desktop-channel-probe.mjs
```

## 3. 桌面端 11 分钟同步 A/B 保活续期压测

[`desktop-ab-renewal.mjs`](./desktop-ab-renewal.mjs) 同时创建并预热两路独立的 `~90K` tokens 桌面端会话（实验组按固定间隔执行「探针 + `conversationOnly: true` 回滚」，对照组全程静默），在跨越目标时长后同时发起真实追问对比命中率与步数残留。

```bash
# 默认：Gemini 4 Neon (High) (enum=1532)，每 180s 保活，第 660s (11m) 发起最终 A/B 对比
node benchmarks/desktop-ab-renewal.mjs

# 可选参数：自定义总时长与间隔（单位：秒）
node benchmarks/desktop-ab-renewal.mjs --duration 900 --interval 240
```
