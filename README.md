# Billion Context for PI-Desktop

本仓库是 **[ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)** 的 fork，在保留上游项目源码、文档和许可证的基础上，增加了 **PI-Desktop 可安装插件**适配层。

> **来源说明**：本仓库直接从 [`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context) fork，**不是** `zszz3/pi-desktop-billion-context` 的 fork，也不带后者的 fork 关系。上游作者为 **ranxianglei**；PI-Desktop 适配与维护由 **clockclock1** 完成。本仓库不是 ranxianglei 的官方仓库。

- 上游仓库：<https://github.com/ranxianglei/billion-context>
- 上游许可证：[MIT License（含产品出处标注附加条款）](LICENSE)
- 上游原始 README：保留在 [`README.upstream.md`](README.upstream.md)（其余上游多语言 README、源码与文档均保留）
- PI-Desktop 插件 ID：`io.github.clockclock1.billion-context`
- 当前插件版本：`0.2.9`
- 内置上游内核版本：`billion-context master build 0.0.1476-master.dc40c7d（git dc40c7d，含 v0.1.219 之后更新）`

## 这个 fork 做了什么

上游 billion-context 是面向多种编码代理（pi、Codex、Claude Code 等）的上下文压缩内核与代理。本 fork 在仓库根目录新增 PI-Desktop 插件文件，不改写上游原有的源码目录，使本仓库既可作为上游的 fork 继续同步，也可直接作为 PI-Desktop 插件源码仓库发布：

| 路径 | 作用 |
| --- | --- |
| `manifest.json` | PI-Desktop 插件清单：插件 ID、版本、面板入口、权限与设置项（`proxyPort`、`autoStart`） |
| `main.js` | 插件进程：发现/拉起本地 billion-context 代理与 `pi` 通道、健康检查、看门狗、日志与诊断汇总、`billion_context_status` Agent 工具、设置面板调用、面板“启动 / 重试代理” |
| `extension/billion-context.ext.mjs` | PI-Desktop Agent 扩展入口：以静态导入方式加载内置上游 `pi-native` 扩展，支持 `spawn`（默认代理模式）、`attach`、`inline`、`disabled`；包裹多层 compaction 死锁保护，并新增 tool-activation 守卫、注册后钩子与原生 `new_context` / `compact_context` 工具的硬拦截，防止代理模式下本地历史增长到硬上限时触发 `CONTEXT_COMPACTION_FAILED` |
| `extension/proxy-env.mjs` | 在加载上游扩展前设置 `BILI_PI_INLINE` 等环境变量，确保默认走代理模式并保持压缩在请求路径上 |
| `views/index.html` | 完整设置面板：运行状态、代理通道/端口/PID、故障与告警、错误/警告日志、压缩与缓存总览、最近会话、引擎与配置诊断、原始诊断 JSON |
| `vendor/billion-context/` | 插件内置的上游 billion-context `master build 0.0.1476-master.dc40c7d`（git `dc40c7d`）运行时（`dist/`、`package.json`、`LICENSE`） |

本次 PI-Desktop 适配层的主要行为：

- 自动发现本机 billion-context 实例（读取 `~/.local/state/billion-context/instances` 与 `port-zone.json`），优先使用 PI-Desktop 的 `pi` 通道，不写死端口。
- 插件加载时以及看门狗会检查代理是否运行；未运行时自动尝试拉起（可关闭 `autoStart` 只做只读探测）。
- 自动将本地配置中的压缩可见性标记设为安静模式，减少 ACP 回执/压缩标记重复刷屏导致的干扰。
- 扩展内置多层 compaction 死锁保护（compaction guard）及 tool-activation 守卫（tool-activation guard）：按上下文预算提前 yield、保留 headroom、保护 overflow、检测取消循环与代理健康、同步代理压缩边界，并在上游注册后等待/激活 billion-context 工具、安装 `session_start` 钩子；针对 PI-Desktop 0.25，在 `session_start` 早期发现并发布本地代理 origin（`BILLION_CONTEXT_PROXY`），并将被 runner 已取消 AsyncLocalStorage 信号拒绝的 `registerTool` 调用排队后在本扩展活动上下文中重放，确保六个工具在 `runner.load()` 结束前进入注册表并进入首轮工具目录；`killNativeCompact` 模式会直接拦截 PI-Desktop 原生 `new_context` / `compact_context` 工具。状态写入 `compaction-guard-state.json`，`adapter-state.json` 同步记录 `toolActivationGuard` 等配置，诊断面板与 `billion_context_status` 可查看。
- 已针对 **PI-Desktop 0.25.1** 验证兼容性：新 runtime、插件宿主和面板 preload 无需代码适配；真实 `TrustedExtensionRunner` 加载时六个工具首轮全部注册，`new_context` / `compact_context` 拦截及 `session_before_compact` 取消保护均正常。
- 面板展示完整运行信息与故障诊断，并支持复制完整诊断 JSON、手动启动/重试代理。
- 注册 `billion_context_status` 工具，让 Agent 可查询压缩/代理状态。

除 PI-Desktop 适配层外，上游核心代码、构建脚本、测试和文档保持上游原样；`vendor/` 是固定版本的预构建运行时，便于安装后离线启动。

## 安装与使用

1. 在 PI-Desktop 中从插件市场安装 `io.github.clockclock1.billion-context`（需要 PI-Desktop `>=0.22.0`），或安装本仓库发布的 `.piplug` 包。
2. 安装后在插件设置中打开 **Billion Context** 面板，查看代理状态与故障信息。
3. 默认 `proxyPort = 0` 表示自动发现；`autoStart = true` 表示自动拉起代理。两个设置均可在插件设置中修改。

### 权限

| 权限 | 用途 |
| --- | --- |
| `agent.extension` | 在插件沙箱外加载受信任的 Agent 扩展（内置 pi-native 压缩引擎） |
| `agent.tool.register` | 注册 `billion_context_status` 工具 |
| `ui.panel` | 在 PI-Desktop 中显示 `views/index.html` 设置/诊断面板 |

插件本身不发起外部网络请求；它只管理并访问本机回环地址上的 billion-context 代理。

## 故障排查

- 打开 **Billion Context** 面板，可看到：代理健康状态、当前通道（`pi` / `dsh`）、origin/端口/PID、实例列表、配置路径、自动拉起结果、最近错误与警告日志、最近会话与压缩统计，以及完整诊断 JSON。
- 面板顶部会直接显示错误横幅和故障计数；没有发现代理、找不到内置引擎、拉起失败、端口冲突、上下文/压缩异常等都会在“故障与告警”中列出。
- 点击“复制诊断”可复制完整诊断数据用于反馈问题。
- 默认自动发现失败时，可在插件设置中临时填写固定 `proxyPort`，并在面板中点击“启动 / 重试代理”。

## 开发与发布说明

- 插件清单与适配文件都在本仓库根目录（PI-Desktop 打包时只收录 `main.js`、`extension/`、`views/`、`vendor/billion-context/`，并由平台重建 `manifest.json`）。
- 上游内核更新时，将新版上游 `dist/` 与 `package.json`、`LICENSE` 同步到 `vendor/billion-context/`，并更新 `manifest.json` 的说明/版本。
- 上游原始构建与使用文档请见 [`README.upstream.md`](README.upstream.md) 以及上游仓库的 `README.zh-CN.md`、`README.ja.md`、`README.ko.md` 和 `docs/`。
- 版本记录见 [`CHANGELOG.md`](CHANGELOG.md)；插件版本记录同时反映在市场的 0.2.3 / 0.2.4 / 0.2.5 / 0.2.6 / 0.2.7 / 0.2.8 / 0.2.9 发布说明中。

## 署名与许可证

本项目基于 **ranxianglei/billion-context**（<https://github.com/ranxianglei/billion-context>），遵循上游 **MIT License** 及其附加条款——在面向用户的产品或服务中使用本软件时，须在产品主页、文档或“关于/致谢”页面中清晰标注上游出处。本 README、插件设置面板以及插件元数据均已标注上游作者与仓库链接。

- 上游作者：ranxianglei
- 上游项目：<https://github.com/ranxianglei/billion-context>
- PI-Desktop 适配仓库：<https://github.com/clockclock1/pi-desktop-billion-context>
- 许可证副本：[`LICENSE`](LICENSE)（上游原文保留不变）

上游本身的问题请反馈至上游仓库；PI-Desktop 插件适配层的问题请反馈至本仓库 Issues。
