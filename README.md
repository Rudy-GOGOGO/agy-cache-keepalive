# Cache Timer (`agy-powertools-mods-cache-tool`)

独立的 Antigravity 2.0 前缀缓存倒计时伴生插件（兼容 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) 伴生插件规范，完全解耦，升级互不影响）。

Standalone prompt cache countdown indicator and warm-vs-cold cost estimator for Antigravity 2.0, installed side-by-side with `agy-powertools` without modifying any `agy-powertools` or Antigravity files.

---

## 主要特性 / Features

- **极简底栏倒计时胶囊**：
  - 有效期内显示**绿色动态进度圆弧 + 绿色倒计时**（如 `4:18`）
  - 临近过期预警期（默认最后 45 秒，可关闭为全程绿色）切换为**琥珀色倒计时**
  - 超期后直接显示**红色 `过期` / `Expired`**
  - 新会话尚未建立缓存时默认自动隐藏，保持界面干净
- **紧凑型 274px 决策浮窗**：
  - 实时展示状态色点、剩余倒计时与保鲜进度条、上下文 Token 体量
  - 计算当前模型的上轮缓存命中率、`趁热发 vs 冷读` 成本对比、本轮命中可省差价与本会话累计已省金额
  - 内置 **「缓存设置」** 快速抽屉与 **「隐藏胶囊」** 按钮
- **独立配置页与全局启停**：
  - 在 Antigravity **Customizations -> Plugins** 中自带插件总开关
  - 在 Antigravity 辅助面板中提供独立的 **Cache Timer** 可视化配置页（含 3 态实时预览）
  - 支持自由调节有效窗口（3m / 5m / 10m / 15m / 1h）、预警提前量、显示内容模式、悬停/点击触发、仅图标模式与静谧灰配色
- **零依赖、零侵入、抗更新**：
  - 纯 Node.js >= 22.13 内置模块（`node:sqlite` + 原生 `WebSocket`），零 `npm install`
  - 纯原生 DOM + 语义 CSS 变量注入（`data-agy-ext-root="cache-tool"`），不依赖 Antigravity 混淆 React 变量，也不改动 `agy-powertools` 任何文件

---

## 安装与卸载 / Install & Uninstall

### 环境要求 / Requirements
- Antigravity 2.0（需开启本地调试端口；若已使用 Agy Powertools，会自动满足）
- Node.js >= 22.13（或客户端自带运行环境）

### 安装 / Install
```sh
git clone https://github.com/Rudy-GOGOGO/agy-powertools-mods-cache-tool.git
cd agy-powertools-mods-cache-tool
sh ./install.sh
```

### 卸载 / Uninstall
在 Antigravity **Customizations -> Plugins** 中直接停用/卸载，或运行：
```sh
sh ./uninstall.sh
# 若需保留个人配置：
sh ./uninstall.sh --keep-settings
```

---

## 运行测试 / Tests

```sh
npm test
```

---

## 安全与权限范围说明 / Runtime Scope & Privacy

- **仅只读读取的本地路径**：
  - `~/.gemini/antigravity/conversations/<id>.db`（只读 SQLite，仅解析最新请求时间戳、模型名与输入/缓存 Token 数，不读取聊天正文）
  - `~/Library/Application Support/Antigravity/DevToolsActivePort`（或对应平台的 `DevToolsActivePort`，仅连接本机回环 `127.0.0.1`）
  - `~/.gemini/antigravity/plugin_data/agy-powertools/settings.json` 与 `exchange-rates.json`（可选只读同步界面语言与币种汇率，绝不写入）
- **自身数据目录**：
  - `~/.gemini/antigravity/plugin_data/agy-powertools-mods-cache-tool/settings.json`
- **网络访问**：仅限本机回环地址 `127.0.0.1`，**零外网请求**，不接触任何账号凭据、OAuth Token 或系统钥匙串。
- **不修改任何客户端二进制或 `app.asar`**。

---

## License

[MIT](LICENSE)
