# AgentFlagship · v1.4.0 候选版

> [!IMPORTANT]
> **版权声明与非商业使用限定（Copyright & Non-Commercial Notice）**
>
> **AgentFlagship 完整版程序（含本仓库全部源代码及已打包发布的桌面安装包 `.dmg` / `.app`）均归作者个人（`19871017`）独占所有，严禁任何形式的商业用途。**
> 未经作者本人明确书面许可，禁止用于商业售卖、付费分发、商业 SaaS 托管、商业产品集成或企业商业生产等盈利活动，详情请参阅 [LICENSE](./LICENSE)。

多 CLI 智能体旗舰研发工作站（Multi-Agent Local Engineering Cockpit）——将本机安装的 **12 款主流大厂 AI CLI 工具**（Claude Code、Codex CLI、OpenCode、Aider、Antigravity CLI、Grok CLI、Cursor CLI、Tencent CodeBuddy、Gemini CLI、Qwen Code、Kimi Code CLI、GitHub Copilot CLI）与一键 API 模型预设收编到统一桌面指挥台，在主控的完整架构拆解下并行协作、隔离验收并实时追踪模型用量与交付落地状态；**现已正式更名为 AgentFlagship 并发布原生 macOS Electron 桌面客户端完整版**。

> 最新版本变更与升级详情请查看 [CHANGELOG.md](./CHANGELOG.md)。

---

## 完整版桌面程序下载

- **macOS (Apple Silicon `arm64`) 完整版安装包**：前往 [GitHub 最新稳定版](https://github.com/19871017/agent-office/releases/latest) 下载该版本的 arm64.dmg，双击打开后将 `AgentFlagship.app` 拖入「应用程序（Applications）」文件夹即可使用。
- **macOS 首次打开提示说明**：当前个人完整版暂未接入 Apple Developer 商业付费公证签名；如首次启动时系统提示“无法验证开发者”或“已损坏”，在终端执行以下命令移除隔离属性后即可正常打开：
  ```bash
  xattr -cr /Applications/AgentFlagship.app
  ```

---

## v1.4.0 · 只重验，不重做

**例子：接口写好了，验证目录却少一个包。** 交接单先区分缺依赖、授权不全、真实检查失败和无法确认，显示可信基线的锁、检查脚本与运行状态。有明确缺包证据、原计划已批准、现场可核对且所有任务可复用时，选择「准备依赖并仅重验」，核对 SHA 后单独确认。安装失败不会派成员修改代码。通过后仍要单独确认合入。

- **支持边界**：试点只支持单包项目、唯一且未变的 npm v3 锁、扁平依赖、npm 官方源 SHA512 完整性与本地缓存。独立临时克隆运行 `npm ci --offline --ignore-scripts`，再执行已授权脚本；不复用根目录 node_modules。Git 副本不是安全沙箱，脚本能运行本机代码，主控复核可能计费。缺缓存、锁变化或其他包管理器请人工核对并重新确认。
- **差异范围**：列出候选文件大小、改名、删除、二进制与依赖。64 KiB 以内仍须全文检查和主控复核。超限或不可读时保留候选，按 32 KiB 记录只读摘要，绝不据此合入。单次 Git 输出上限 4 MiB，最多 2000 项；超限显示未知或不完整。启动内核前设置 `AF_SHADOW_DIFF=0` 可停用摘要。
- **定位影响**：点击交接单中未过的验收项，2D 与 3D 同步高亮责任任务及后继。原始快照与新候选分开，归因不明不自动返工。设置的路由页可查看 24 个 CLI 的版本、最近扫描、本会话通过回执与角色适配；扫描不是实跑证明。
- **动手验收**：[最后一席](./examples/last-seat/README.md)。在项目根执行 `node --test examples/last-seat/seat.test.mjs`。装有 Chrome、Python Playwright、FFmpeg 时，可执行 `python3 scripts/verify-last-seat.py /tmp/af-last-seat` 重放成功与失败两条路径。

## v1.3.0 交付接班单

**验收通过，不等于已经合入。** 例如，成员已完成接口改动且检查通过，但你在原工作区还有草稿。此时回执会显示「已回传 → 通过 → 待合入」，保留候选提交，不把成员标成失败。

从「等我处理」打开对应批次，展开「提交与检查」比对分支与完整 SHA。保存好草稿、手工快进后，点击「只核对目标」。如果还有下一阶段，核对成功后会生成一张待确认卡，不会直接派工。

这是源码候选版，**不是新的 GitHub Release**。稳定安装包以下载页为准。参见[本轮变更、验收范围和回退说明](./CHANGELOG.md#delivery-130)。

- 执行、验收、合入分开记录。聊天与拓扑看同一份交付回执，历史里的「等我处理」可以找到未结候选。可导出不含指令、工作区绝对路径及日志的 JSON。
- 「只核对目标」不会修改 Git、运行验证脚本或调用模型。仅当原仓库、分支、完整提交、验收证据和授权相符，且工作区干净时才记为合入。压缩合并、授权撤回、目标漂移必须重新核验。
- 缺依赖时不自动安装。用户批准的验证脚本可执行项目代码，只对可信隔离项目授权。应用升级前请在退出后备份本地数据库及配套文件。数据库升级到 schema 5；降级时恢复旧备份。
- `pnpm typecheck`、`pnpm test`、`pnpm build`。测试默认不调用真实 CLI；交接测试采用临时 Git 仓库和模拟执行器。合入不等于发布。

## v1.2.0 任务编排

- 默认并行 3 项，可在「设置 → 路由策略」修改为 1–6 项；每阶段最多 12 项，后续阶段须在上一阶段成功后重新确认，任务依赖就绪后才会派发。明确点名不静默换人。
- 「只做方案」不会写入；「开始执行方案」确认当前会话唯一待审批方案。复杂任务无法生成有效计划时会显示具体诊断。
- 自动验收与合入需在当前工作区授权候选脚本检查，并明确选择 API 主控，或选择 Claude Code 主控并在当前工作区单独开启 CLI 复核（默认关闭）；Diff 可能发送到该主控的已选服务商。未授权、未通过、缺少依赖或主控不支持时，保留候选供人工核对。Git worktree 只分离检出目录，不是系统权限沙箱；只对信任的项目授权执行检查。
- 在路由策略中调整规划时限。默认低、中、高分别为 15、60、120 秒，总时限 180 秒；结构错误最多修复一次。受阻卡可重新规划。锁定成员不可用时等待，重启后不自动重跑中断任务。
- 本地验证：`pnpm test`。下载页版本以实际发布记录为准。

## 解决的核心痛点与 v1.0.2 核心特性

1. **12 款大厂 CLI 预集成与一键 API 预设**
   - 自动扫描本机已安装的 **Claude Code**、**Codex CLI**、**OpenCode**、**Aider**、**Antigravity (`agy`)**、**Grok (`grok`)**、**Cursor**、**Tencent CodeBuddy / WorkBuddy**、**Gemini**、**Qwen Code**、**Kimi Code** 与 **GitHub Copilot**，支持各家原版 App Icon 瓷砖可视化纳管。
   - 模型设置支持 **DeepSeek、Kimi、Qwen、GLM、OpenRouter** 一键预设与自动生成虚拟成员开关，左侧栏仅显示已安装或已配置成员，保持清爽无噪。
2. **主聊天区极简聚焦汇报与流式降噪**
   - **主聊天窗与执行视图彻底解耦**：主聊天区仅保留「指令输入 → 方案确认 → 主控任务汇报」，高噪 PTY 终端日志、工作区代码树与 Diff 变更统一收纳于右侧监视栏。
   - **当前任务聚焦汇报**：自动剥离工具调用前的中间旁白与冗余思考过程，状态与任务汇报仅聚焦当前/最新一轮执行结果。
3. **极简 2D 多 Agent 协作链路与隔离验收**
   - 每个子任务均在独立的 **Git Worktree** 隔离目录中并行执行，完成后自动抓取 Diff 并运行通用交付核验引擎（校验文本回答、有效链接、图片、完整 HTML/SVG 与文件落盘），未落地自动触发最多 3 轮精准返工质检。
   - **精简 2D 协同拓扑（`Flow2DView`）**：节点卡片（`206×96px`）去除冗余终端预览噪音，仅保留**品牌官方 Logo、当前消费模型名、Token 用量与完成度进度条**，通过贝塞尔曲线与粒子动画直观展示主控 ↔ 子 Agent 的真实派发与回传验收链路。
4. **秒开原生桌面体验与全局阅读字号升级**
   - **启动秒开与后台暗标画布**：移除冗余开屏等待视频，启动直达主工作台；精简主界面空状态，将定制 `AgentFlagship` Logo 作为低透明度暗标融入背景画布。
   - **桌面 IDE 级排版**：升级 `44px` 沉浸式标题栏（融合 macOS 交通灯与 `⌘O` 原生目录选择）、`260px` 折叠双模式侧栏、`30px` 状态底栏与系统设置中心，全面放大正文、Markdown 汇报与交互控件字号。
   - **按需浮窗工作台**：一键切换 **2D 协同拓扑**、**3D 沙盘办公室**（PBR 家具、昼夜光影、DIY 装扮与模拟小人）、**完整办公花名册** 与 **分屏协同视图**。
5. **自适应思考、分层成本路由与省 Token 引擎**
   - 按任务复杂度自动分档思考深度（`low` / `medium` / `high`），并按 Tier 优先级路由免费/经济/兜底模型；底栏、侧栏、2D 节点及监视栏实时精准计量各模型 Token 消耗。
   - 内置增量 AST 代码骨架索引（`Repo Map`）、精准 `Context Pack`、错误日志源码行压缩器、SQLite FTS5 四层长记忆跨会话召回与 5 段结构化 Checkpoint 压缩。
6. **全链路持久化诊断日志**
   - 内核与桌面主进程运行日志统一落盘至 `~/.agenthub/logs/`（5MB 自动轮转），提供 `GET /api/logs/recent` 接口与菜单栏「打开运行日志目录」快捷入口，运行排障一目了然。

---

## 目录结构（Monorepo）

```text
packages/
├── shared/   # 共享协议 DTO、复杂度评估、分层路由规则与脱敏本地中转类型
├── kernel/   # Hono + WebSocket 调度内核、SQLite 持久化、PTY/Worktree 管理、AST 索引与静态 UI 托管
├── ui/       # React + Tailwind + ReactFlow + Three.js 旗舰桌面前端界面
└── desktop/  # Electron 桌面客户端壳子、登录 Shell PATH 恢复、运行日志与 .app/.dmg 打包脚本
```

---

## 快速开始（源码开发与打包）

### 环境要求
- Node.js >= 22（内置 `node:sqlite`）
- pnpm >= 9
- 本机已安装至少一个受支持的 AI CLI（或配置 API 预设）

### 安装与启动

```bash
# 1. 安装依赖
pnpm install

# 2. 启动全栈开发环境（Kernel :3001 + UI :5173）
pnpm dev

# 3. 静态类型检查与生产构建
pnpm typecheck
pnpm build

# 4. 调试与打包 macOS Electron 桌面客户端
pnpm dev:desktop      # 桌面端开发调试（配合 pnpm dev 使用）
pnpm build:desktop    # 生成免安装 packages/desktop/release/mac-arm64/AgentFlagship.app
pnpm package:mac      # 一键打包 macOS .app 与 .dmg 安装镜像
```

启动开发版后访问 `http://localhost:5173`，或直接运行安装后的 `/Applications/AgentFlagship.app` 进入指挥台。

---

## 版本规划（SemVer）

日常 UI/交互优化与 Bug 修复按 `PATCH` 位递增，仅在引入成体系的重大架构或核心引擎特性时晋升 `MINOR` 位：

- **`v1.0.0`**（✅ 已发布）：**AgentFlagship** 正式版 — 全新旗舰品牌、秒开启动、全局阅读字号优化、极简 2D 链路拓扑、暗标背景画布与 12 款大厂 CLI 协同引擎
- **`v1.0.1`**（✅ 已发布）：正式版后续体验修复 — 任务总结极简折叠、工作汇报一问一答化、底部状态栏静默聚合、12 款 CLI 品牌补强与左侧折叠按钮就近迁移
- **`v1.0.2`**（历史版本）：发布任务默认留在主窗口执行、侧栏折叠入口归位、版本信息与 GitHub Release 检查更新
- **`v1.1.0`**：多项目并行工作台（多标签工作区同时驻留调度）与可视化 Skill / MCP 插件工作流生态

---

## 数据与隐私安全说明

- 所有会话历史、项目记忆、路由策略与服务商配置均保存在用户本机 `~/.agenthub/history.db`，**代码仓库不包含任何密钥或数据库文件**。
- 本地中转扫描对外部配置与 `CC Switch` 数据库采用只读与接口全脱敏策略，不向前端或日志输出明文 API Key。

---

## 版权与许可（License）

- **Copyright (c) 2026 19871017. All Rights Reserved.**
- 本项目为作者**个人专有版权软件**，**AgentFlagship 完整版程序（含全部源码及已打包发布的桌面程序）仅限个人学习与非商业体验使用，严禁任何个人、团队或机构将其用于任何商业用途**。完整条款请查阅 [LICENSE](./LICENSE)。
