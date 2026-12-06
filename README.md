**简体中文** | [English](./README.en.md)

# DSH 蜂群 (`dsh-swarm`)

<p align="center">
    <a href="https://linux.do" alt="LINUX DO">
            <img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni.44Di0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM5LjI1OCA3Ljc3NiA4LjIxNTYgOC4Ljg4NzUgMjU1NWXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiIA3Ljg4NS0yNS40NDUgOC44NzhoLTYuMjVxLTIzLjk3LTIuMDY0NC0LTM4LjAwNC0yMS4xMDEuOTkxMDMxLjAzMC0uMC4IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjkNTN3eyMi41MS0uNjUgMzcuNzc3ODE1NTLjczOGE0IDQOS43IDQOS43IDAgMCAwIDEgNi44NjcgMTAuMTU3cS00MS41OTkwMTkyLTgzLjkzIDAgLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lOm5vZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojIzE5MTkxOTtmaWxsLW9wY2l0eToxIi8+PHBhdGggZD0iTTcuOTggNzAuOTI2YzI3Ljk3Ny0uMDM1IDU1Ljk1NCAwIDgzLjkzLjExM1E4My40MjYgODcuNDczIDY2LjEzIDk0LjA4NnEtMTguODEgNi41NDQtMzYuODMyLTEuODk4LTE0LjIwMy03LjA5LTIxLjMxNy0yMS4yNjIiIHN0eWxlPSJzdHJva2U6bm9uZTtmaWxsLXJ1bGU6ZXZlbm9kZDtmaWxsOiNmOWFmMDA7ZmlsbC1vcGFjaXR5OjEiLz48L3N2Zz4=" /></a>
</p>

面向 **Google Antigravity** 的异构多模型蜂群（Swarm）MCP 插件与交互面板，由本机 **DeepSeek Harness (`dsh`)** 驱动后台 Worker 协作。

> **核心价值**：主对话（如 Gemini）仅负责**任务编排与最终验收**；所有后台 Worker（`deepseek-v4-pro`、`glm-5.4`、`kimi-k3.1-pro`、`hy4std` 等）之间的编码、测试、互审与 `@mention` 自动接力全部在本机 `dsh` 进程内闭环完成，**中间多轮协作消耗 0 Gemini Token**，并实时镜像到 Antigravity 官方原装 `Swarm` 侧边栏面板。

---

## 核心特性

1. **0 Gemini Token 去中心化 `@mention` 协作**
   - 每个 `dsh` Worker 自动注入轻量级 stdio 看板桥接工具（`mcp__swarm__board_read` / `board_post` / `team_status` / `spawn_helper`）。
   - 成员在共享看板发帖 `@队友` 时，后台守护进程自动按持久化 `sessionId` 唤醒目标 `dsh` 会话接力修改或复审，主对话无需介入。
2. **官方原装 `Swarm` 面板 + 自研 `DSH 蜂群` 双面板协同**
   - 新建蜂群直接调用 `dsh_swarm_panel(action="new")` 一步触发右侧打开交互面板，同时零侵入向 `.system_generated/swarm/` 写入镜像，点亮 Antigravity 官方 `Swarm` 面板的 **Overview、Board、Members、Graph**，并自动补齐动态新增成员的 `plan.json`。
   - **点击小蜜蜂直达 1 对 1 专属抽屉**：在「蜂群成员」卡片或「共享看板」作者名上点击任意成员，立刻弹出专属对话抽屉（1 对 1 自动 `@` 零 Token 对话、实时 Trace、在线切换模型、中断/合并/解散）。
3. **Git Worktree 安全隔离与三路幂等合并**
   - 支持 `inherit`（共享工作区，适合审查/只读）、`share`（携带未提交改动隔离）、`branch`（从 `HEAD` 拉取独立干净分支并行写码）三种模式，收敛后自动合并回主工作区；支持 `git apply --3way` 三路合并与重复合并幂等跳过，冲突时给出清晰中文定位提示。
4. **持久化的「自动 / 按角色自定义」模型策略**
   - **自动模式**：由主 Agent 根据子任务性质自动挑最合适的 `dsh` 模型。
   - **自定义模式**：按 `architect` / `coder` / `reviewer` / `tester` / `researcher` / `default` 六个角色槽位绑定固定模型（单个角色仍可设回 `auto`），持久化落盘并自动校验生效。
5. **全 Provider 通用适配与能力透明化（WorkBuddy / 官方 API / 第三方反代）**
   - 自动继承 `dsh-connect-workbuddy` 双区账号池并共享 `$DSH_HOME` 实时冷却状态（限频或额度耗尽自动切号），同时扫描继承其他同名第三方 provider 插件配置；非 WorkBuddy 场景自动开启 `credentials` 读取本地 API Key，并支持直接手填 `provider/model`。
   - **能力明牌与蜂群级临时覆写**：成员卡片、抽屉与 `models` 列表直接显示生效的推理强度、识图状态与上下文预算；支持单成员临时覆写识图开关与推理强度（仅作用于当前蜂群临时 `--patch`，绝不修改桌面端配置）。
6. **多会话防串台、长 `wait` 零超时与看门狗 v2 巡检**
   - **多会话并发隔离与粘性**：按 `conversationId` / `swarmId` 精准路由，多窗口并发不串台；同一会话内结案后的二次返工仍可直接通过 `@成员` 唤醒原班 Worker 续接上下文。
   - **长连接零超时 & 进程树强杀**：服务端彻底关闭默认 300s `requestTimeout` 杜绝 `ECONNRESET`；支持不传 `name`（或 `name="all"`）批量中断并强杀整棵子孙进程树（Windows 下零僵尸残留）。
   - **异步 `@coordinator` 秒级唤醒 & 看门狗 v2**：支持最长 3600s 后台挂起等待（0 Token）；Worker 报错、互`@`熔断、进程静默或全员空闲未结案（逻辑卡死）均会自动 `@coordinator` 唤醒总控（`finish` 结案后自动静默）；支持 `fork` 上下文继承、`AGENTS.md`/`CLAUDE.md` 自动探测与 `Screenshot:` 双面板镜像预览。

---

## 工作流程概览

```text
用户下达复杂需求
   │
   ▼
主对话 (Gemini)
   ├── 1. action="new" + dsh_swarm_panel({}) ──▶ 同步点亮 官方 Swarm 面板 + DSH 蜂群交互面板
   ├── 2. action="add" × N（按全局模型策略分配模型 + Git Worktree 隔离）
   └── 3. action="wait"（主对话静默等待，不轮询）
          │
          ▼
   后台守护进程 & dsh Worker 进程池（0 Gemini Token）
     @coder (deepseek-v4-pro) ──@reviewer──▶ @reviewer (glm-5.4)
          ▲                                       │
          └──────── 发现边界问题，自动 @coder 返工 ◀┘
                                                  │ 全员进入 waiting
                                                  ▼
主对话 (Gemini) 醒来收尾
   ├── 4. action="merge" 合并所有 Worktree 代码回主工作区
   ├── 5. 运行构建/单测最终验收
   └── 6. action="finish"（自动补全 [done] + 发布结案摘要）
```

### 双面板职责对照

| 使用场景 | 推荐面板 | 说明 |
| :--- | :--- | :--- |
| 全局目标、蜂巢状态、谁在 `@` 谁的拓扑图 | 官方原装 **`Swarm`** 面板 | 纯监控展示，实时同步步骤与 `@mention` 连线 |
| 查看单只小蜜蜂完整推理过程与工具调用 | **`DSH 蜂群`** 交互面板 | 「实时追踪」标签页选择对应成员 |
| **0 Gemini Token** 直接指挥某成员改需求 | **`DSH 蜂群`** 交互面板 | 「共享看板」底部直接输入 `@coder ...` 发送 |
| 招募/管理成员 · 查看 1对1 专属对话抽屉 · 改模型 | **`DSH 蜂群`** 交互面板 | 在「蜂群成员」点任意卡片或作者名直达抽屉 |
| 配置以后默认的自动或分角色模型规则 | **`DSH 蜂群`** 交互面板 | 「模型策略」标签页一键切换 |

---

## 环境要求

- **Node.js**：20 及以上（建议 22+ / 24+）
- **Git**：已安装并可在命令行调用（用于 `share` / `branch` Worktree 隔离）
- **Google Antigravity**：支持插件与 MCP Apps 的桌面端
- **DeepSeek Harness (`@deepseek-ai/dsh`)**：已全局安装 `dsh`，且在本机完成了模型登录与账号配置（如 `dsh-connect-workbuddy`）

---

## AI Agent 一键安装（推荐）

用户可以直接把下面这段话发给 **Google Antigravity**（或任意支持终端的 AI Coding Agent），让 Agent 自动拉取、构建并自检：

```text
请帮我从 https://github.com/627150795/dsh-swarm 安装这个 Antigravity 插件：
1. 克隆仓库到 ~/.gemini/config/plugins/dsh-swarm（Windows 如需放其他盘，请同时用 mklink /J 目录联接到 %USERPROFILE%\.gemini\config\plugins\dsh-swarm）；
2. 进入插件目录执行 npm install 和 npm run build；
3. 检查本机 @deepseek-ai/dsh 是否可用，并运行 node dist/cli.mjs models 确认能读出模型列表（若桌面端使用 dsh-connect-workbuddy 插件，请确认 ~/.dsh/profiles/headless 也安装了同版本插件）；
4. 完成后引导我在 Plugins 里启用 `DSH 蜂群`（必要时提示重启 Antigravity 以加载 MCP 工具与侧边栏）。
```

Agent 将自动完成：
1. `git clone https://github.com/627150795/dsh-swarm.git ~/.gemini/config/plugins/dsh-swarm`
2. `npm install && npm run build`
3. `node dist/cli.mjs models` 验证本机 `dsh` 发现与模型目录读取
4. 提示你在 Antigravity 的 **Plugins** 页面启用 **`DSH 蜂群`**（或重启一次客户端挂载 MCP 工具）

---

## 安装与启用

### 1. 克隆到 Antigravity 插件目录

将仓库克隆到 Antigravity 的默认配置插件目录（Windows 亦可通过 `mklink /J` 目录联接挂载）：

```bash
git clone https://github.com/627150795/dsh-swarm.git ~/.gemini/config/plugins/dsh-swarm
cd ~/.gemini/config/plugins/dsh-swarm
```

> **Windows PowerShell 目录联接示例**（如源码存放在其他盘符）：
> ```powershell
> git clone https://github.com/627150795/dsh-swarm.git E:\path\to\dsh-swarm
> cmd /c mklink /J "$env:USERPROFILE\.gemini\config\plugins\dsh-swarm" "E:\path\to\dsh-swarm"
> ```

### 2. 安装依赖并构建

```bash
npm install
npm run typecheck
npm run build
```

构建完成后会在 `dist/` 目录产出：
- `dist/mcp-server.mjs`（MCP 服务及后台守护进程入口）
- `dist/cli.mjs`（等价 CLI 入口，与守护进程互通）
- `dist/worker-board-mcp.mjs`（注入 Worker 的看板 MCP 桥）
- `dist/app.html`（单文件自包含交互面板）

### 3. 在 Antigravity 中启用

1. 打开 Antigravity 的 **Plugins** 管理页面，启用 **`DSH 蜂群` (`dsh-swarm`)**（如已打开过请重新开关一次或重启客户端以刷新 MCP 工具挂载）。
2. 开始新对话后，直接用自然语言提出协作需求即可，例如：
   - “用 DSH 蜂群帮我重构 `src/auth` 模块并补齐单元测试，审查通过后合并。”
   - “用 DSH 蜂群，本次临时用 `deepseek-v4-pro` 写代码、`kimi-k3.1-pro` 写测试、`glm-5.4` 审查。”

---

## CLI 与守护进程快捷命令

`cli.mjs` 与 MCP Server 共享同一后台守护进程，适合脚本化检查或备用调用：

```bash
# 查看当前活跃蜂群状态与模型策略
node dist/cli.mjs status

# 列出本机 dsh 可用模型目录
node dist/cli.mjs models

# 切换模型分配策略（自动 / 按角色自定义）
node dist/cli.mjs policy --policyMode custom --roleModels '{"coder":"deepseek-v4-pro","reviewer":"glm-5.4"}'
node dist/cli.mjs policy --policyMode auto

# 运行全自动八大边界压测（使用独立隔离临时目录，不调用真实付费模型）
node scripts/verify-boundaries.mjs

# 运行端到端冒烟验证（会真实调用本机 dsh 模型）
node scripts/verify-e2e.mjs
```

---

## 可选环境变量

| 变量名 | 用途 | 默认值 |
| :--- | :--- | :--- |
| `DSH_HOME` | 指定本机 `.dsh` 配置根目录 | `~/.dsh` |
| `DSH_BIN_JS` | 手动指定 `@deepseek-ai/dsh/lib/bin.js` 路径 | 自动从 `PATH` / Node 同级 / `npm root -g` 探测 |
| `DSH_SWARM_ROOT` | 手动覆盖插件根目录 | 自动识别（穿透软链接/目录联接） |
| `DSH_SWARM_DATA_DIR` | 自定义运行状态、Worktree 与策略存储目录 | `<PLUGIN_ROOT>/data` |
| `DSH_SWARM_STALL_TIMEOUT_SEC` | 后台看门狗判定静默卡顿的超时秒数 | `300` |
| `DSH_SWARM_LOGICAL_STALL_SEC` | 后台看门狗判定全员空闲逻辑卡死的秒数 | `180` |
| `DSH_SWARM_WATCHDOG_INTERVAL_SEC` | 看门狗巡检间隔秒数 | `30` |
| `DSH_SWARM_VERIFY_REPO` | 指定 `verify-e2e.mjs` 临时测试仓库路径 | 系统临时目录下的 `dsh-swarm-verify` |

---

## 目录结构

```text
dsh-swarm/
├── assets/                   # 插件图标资源
├── scripts/
│   ├── build.mjs             # esbuild 构建脚本
│   └── verify-e2e.mjs        # MCP + Worktree + @mention 端到端验证脚本
├── skills/dsh-swarm/
│   └── SKILL.md              # Antigravity Skill 行为指引
├── src/
│   ├── cli/cli.ts            # 共享守护 CLI 入口
│   ├── server/
│   │   ├── context-builder.ts # fork 上下文抽取与 AGENTS.md/CLAUDE.md 规范注入
│   │   ├── daemon-client.ts  # 守护进程 HTTP 客户端
│   │   ├── dsh-catalog.ts    # dsh CLI 发现、模型目录与账号池读取
│   │   ├── index.ts          # MCP Server 与 App 资源注册
│   │   ├── native-ui-sync.ts # Antigravity 官方 Swarm 面板协议镜像
│   │   ├── orchestrator.ts   # 蜂群状态机、@mention 唤醒与 Worktree 编排
│   │   ├── paths.ts          # 跨平台统一路径与数据目录解析
│   │   ├── state.ts          # 蜂群状态与模型策略持久化
│   │   ├── types.ts          # 核心类型定义
│   │   └── worktree.ts       # Git Worktree 创建、Diff 与合并
│   ├── ui/                   # 自研 MCP App 交互侧边栏源码
│   └── worker/               # 注入 dsh Worker 的零依赖 stdio MCP 桥
├── mcp_config.json           # Antigravity MCP 服务清单
├── plugin.json               # Antigravity 插件元信息
├── package.json
└── tsconfig.json
```

---

## 开源协议

[MIT License](./LICENSE)
