<div align="center">

# 缓存保活与倒计时 (`agy-powertools-mods-cache-tool`)

**Antigravity 2.0 独立自适应 Prompt Cache 主动保活引擎与底栏倒计时插件**

[English](./README.md) | **简体中文**

</div>

---

专为 **Antigravity 2.0** 打造的独立社区伴生插件，核心提供**自适应主动前缀缓存保活引擎**，同时附带底栏实时保鲜倒计时与趁热/冷读成本估算浮窗——完全脱离 `agy-powertools` 更新周期，双方升级互不影响。

> **独立伴生插件**：平级安装于 `~/.gemini/config/plugins/agy-powertools-mods-cache-tool/`，不改动 `agy-powertools/` 或 Antigravity 应用本体中的任何文件。

## 为什么做 v2.0（实证发现）

我们在 Antigravity 桌面端与 CLI（`Gemini 4 Neon (High)`，约 90K–125K tokens）上完成了三组前瞻性控制变量实测，得出以下核心结论：

1. **旁路通道均无法命中主会话 KV 缓存**：
   - `/btw` 副轨（`trajectoryType: 22`）会分配新 `sessionID` 且前缀不同 → **0% 命中**。
   - `forkConversation` 临时分支会生成新 `sessionID` 且改写系统提示中的 `Conversation ID` → **0% 命中**。
2. **「原会话极简探针 + `conversationOnly: true` 静默回滚」命中率达 ~97.7% 且零污染**：
   - 复用当前会话精确相同的 `modelEnum` 发送极简单点续期指令，实测命中 **`97.6%–97.7%`**（总输出仅 ~`21` tokens），随后立即调用 `revertToIndex(..., { conversationOnly: true })` 回滚恢复原始步数——**零聊天历史污染、零上下文膨胀、绝不触碰工作区文件**。
3. **Google 官方隐式缓存 TTL 并非固定值，而是动态 LRU**：
   - 官方文档明确隐式缓存属于无固定 SLA 的 Best-Effort 动态淘汰；我们实测早高峰约 `8.3–10.3` 分钟失效、午间超过 `11.0` 分钟仍存活，同时存在约 `6.7%` 的偶发多副本漂移（Replica Hopping）。

完整测试方法、原始数据表与本地复现脚本：
- 实证测试报告：[简体中文](./docs/EMPIRICAL_BENCHMARK.zh-CN.md) | [English](./docs/EMPIRICAL_BENCHMARK.md)
- 复现脚本套件：[`benchmarks/`](./benchmarks/README.zh-CN.md)（`cli-ttl-and-keepalive.mjs`、`desktop-channel-probe.mjs`、`desktop-ab-renewal.mjs`）

## 核心特性

- **静默主动保活（默认开启）**：
  - 定时对当前聚焦会话用精确相同的 `modelEnum` 执行极简续期，并在收到响应后立即以 `{ conversationOnly: true }` 静默回滚，飞行期间自动隐藏临时气泡，不留任何聊天痕迹。
  - **竞态安全保护**：回滚前严格校验步数增量，若飞行 ~2.5 秒内你恰好发送了新消息，自动跳过回滚绝不误删。
  - **打字与空闲守卫**：对话执行中自动顺延；检测到输入框有未发送草稿自动顺延；仅对上下文 `≥ 32K tokens` 生效；离开会话超过 `25 分钟` 自动休眠不空烧配额。
- **AIMD 在线自适应引擎（自动跟随官方策略调整）**：
  - 按模型分桶持续从真实对话与保活探针的 `cacheReadTokens` 在线学习实际有效 TTL。
  - **2-Strike 防副本漂移去抖**：单次偶发 `0%` Miss 不误缩周期、不误触熔断；连续 2 次确认失效才触发乘性收缩（`×0.65`，下探至 `90s`）。
  - **连续高命中缓步放宽**：连续 10 次高命中（`≥ 85%`）后谨慎放宽间隔 `+15%`（上限 `600s`），节省配额。
  - **自动熔断保护**：若下探至 `90s` 仍连续失效，或保活后的真实追问连续未命中（说明上游取消读续期），自动暂停 2 小时并在 UI 明确提示。
- **底栏倒计时胶囊与决策浮窗**：
  - 有效期内绿色倒计时（每次静默保活后自动重置为满格绿色）、临近边界琥珀预警、超期红色「过期」。
  - 悬停/点击展开浮窗，实时展示自适应保活状态、学习到的 TTL/周期/命中率、趁热 vs 冷读差价，并提供快捷开关与 **「立即保活」** 手动触发按钮。
  - 内置独立 Antigravity 侧栏设置页（`Cache Keep-Alive`），可按模型查看实时自适应遥测与熔断状态。

## 安装与卸载

```bash
# 克隆仓库
git clone https://github.com/Rudy-GOGOGO/agy-powertools-mods-cache-tool.git
cd agy-powertools-mods-cache-tool

# 安装至 ~/.gemini/config/plugins/agy-powertools-mods-cache-tool
sh ./install.sh

# 运行单元测试
npm test

# 完整卸载
sh ./uninstall.sh
```

## 运行权限与安全声明

- **只读访问会话数据库**：以 SQLite 只读模式（`PRAGMA query_only=ON`）读取 `~/.gemini/antigravity/conversations/*.db`，并可选只读读取 `~/.gemini/antigravity/plugin_data/agy-powertools/{settings,exchange-rates}.json`（仅同步语言与汇率，绝不触碰任何密钥或钥匙串）。
- **数据完全隔离**：仅写入 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-cache-tool/{settings,keepalive-state}.json`（权限 `0600`）。
- **纯本机通信（零第三方外网请求）**：仅连接本机 `127.0.0.1` 的 Antigravity CDP 端口与经 `SIDECAR_TOKEN` 鉴权的本地 Web UI，不向任何第三方服务器发送数据。
- **零篡改原则**：绝不修改 `app.asar`、Antigravity 客户端二进制或 `agy-powertools` 目录内任何文件；前端完全使用安全 DOM API（无 `innerHTML` 或 `eval`）。

## 开源协议

MIT
