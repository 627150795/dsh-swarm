---
name: dsh-swarm
description: >-
  当用户想启动“不消耗或极少消耗 Gemini Token 的多模型蜂群”、“用 dsh 里的模型组建多 Agent 团队协作”、
  在复杂编程任务中让多个外部模型（如 deepseek-v4-pro、glm-5.4、kimi-k3.1-pro 等）互相审查接力，
  以及在已启动蜂群的会话中继续进行后续修改、返工、换语言或二次迭代时激活。
---

# DSH 异构蜂群协作指南

`dsh_swarm` 是由本机 DeepSeek Harness (`dsh`) 驱动的去中心化多模型蜂群系统。Worker 之间的共享看板读取、发帖互 `@` 唤醒、以及全部代码推理和工具调用均在 `dsh` 进程内闭环完成，**中间协作消耗 0 Gemini Token**，并实时镜像到反重力官方原装 **[Swarm](sidecar://swarm/swarm_board/)** 侧边栏面板。

## 核心原则（省 Token + 官方原装 UI + 会话粘性）

1. **会话内蜂群粘性（后续返工严禁主控绕过蜂群代劳）**：
   - **只要当前 Antigravity 会话建立过 `dsh-swarm` 蜂群，之后用户提出的任何代码修改、返工、换语言、修 Bug、补测试或重渲染请求（哪怕之前已经调用过 `finish` 结案），主控都严禁自己直接 `edit_file` / `write_file` 修改业务代码！**
   - 正确做法：主控只负责拆解指令，并调用 `dsh_swarm(action="post", conversationId=..., content="@对应成员 ...")` 唤醒原班 Worker（或 `add` 新成员）在后台接力执行，再 `wait` 验收与 `finish` 结案——除非用户明确说“这次你直接改，不用蜂群”。
2. **多会话隔离路由（防并发串台）**：
   - 多个 Antigravity 对话并发运行各自蜂群时，每次调用 `dsh_swarm` / `dsh_swarm_panel`（包括 `new` / `add` / `post` / `wait` / `interrupt` / `merge` / `finish`）**务必传入 `conversationId`（或明确传 `swarmId`）**，系统会自动路由并隔离各会话状态，避免串台到其他窗口的蜂群。
3. **双面板同步开启（官方原装 Swarm + DSH 蜂群交互面板）**：
   - 若当前会话已挂载 `dsh_swarm_panel`，**新建蜂群时务必直接调用 `dsh_swarm_panel({ action: "new", conversationId, title, workspaceRoot, plan })`**（把当前会话的 `Conversation ID` 或 `$ANTIGRAVITY_CONVERSATION_ID` 传入 `conversationId`），**一步完成建群并自动在右侧边栏打开「DSH 蜂群」交互面板**（不要拆成 `dsh_swarm(new)` + `dsh_swarm_panel({})` 两步以免漏调）；随后 `add` / `post` / `wait` / `merge` / `finish` 继续使用 `dsh_swarm`，并在回复中附上官方原装面板链接 `[Swarm](sidecar://swarm/swarm_board/)`，实现双面板并排协作。
4. **双通道调用 & 批量中断**：
   - 若当前对话已挂载 `mcp_dsh-swarm_swarm_dsh_swarm`，直接调用该 MCP 工具；
   - 若因尚未重启客户端导致当前对话暂未注入新插件工具声明，直接通过终端调用等价共享守护 CLI（插件目录通常位于 `~/.gemini/config/plugins/dsh-swarm`，以下以 `<PLUGIN_ROOT>` 代指；Windows PowerShell 下请用位置参数 `--key value` 或通过 stdin `-` 传 JSON，避免引号被剥离）：
     `node "<PLUGIN_ROOT>/dist/cli.mjs" status --conversationId "<CONV_ID>"`
     或 `@' ...JSON... '@ | node "<PLUGIN_ROOT>/dist/cli.mjs" -`（两者连接同一后台守护进程，状态与官方 UI 100% 互通）。
   - 需要一次性终止全部运行中成员时，可直接调用 `dsh_swarm(action="interrupt", conversationId=...)`（省略 `name` 或传 `name="all"`），系统会自动强杀整棵子孙进程树不留僵尸进程。
5. **异步休眠等待 & 静默调度（还原官方 `swarm_wait` + `fork` 体验）**：
   - **上下文继承与项目规范**：`add` 支持传 `fork: "coordinator"`（自动从当前 Antigravity 会话抽取最新诉求与已定决策）或 `fork: "<worker>"`（交接队友进度），同时系统会自动探测注入工作区的 `AGENTS.md` / `CLAUDE.md`（也可通过 `contextFiles` 追加参考文档）。
   - **异步后台等待（强烈推荐用于多阶段/长耗时任务）**：一次性 `add` 所有异构 Worker（显式传 `workspaceRoot` 和 `conversationId`）后，直接通过 `run_command`（`WaitMsBeforeAsync: 500`，`NotificationTimeoutSeconds: 3600`）在后台挂起：
     `node "<PLUGIN_ROOT>/dist/cli.mjs" wait --conversationId "<CONV_ID>" --timeoutSec 3600`
     随后**立刻停止调用工具结束本回合进入休眠（0 Token，用户随时可插话）**；一旦全员收敛、有成员 `@coordinator` 求助、Worker 执行异常/达到互`@`上限熔断、或后台看门狗发出告警，系统都会自动唤醒主控！（短小快任务也可直接调用一次 `dsh_swarm(action="wait", conversationId=..., timeoutSec=300)`）。
   - **静默调度与最小主控开销**：
     - 挂起后台 `wait` 进入休眠后，**严禁主动轮询 `status` / `board` 或使用 `Get-Process` 等命令盯梢**，也**不要在主会话里向用户发送流水账式阶段进度播报**（用户直接通过右侧原装 `Swarm` 面板或「DSH 蜂群」面板查看实时进度）。
     - 前期代码/文件摸底、批量探查、长脚本验证等重活优先交由工蜂完成，主控仅保留顶层拆解、阻塞拍板与最终结案验收职责。
     - 仅在发生需要用户拍板的阻塞、全局异常/额度耗尽、或任务彻底完成时才向用户汇报。
6. **前端/视觉任务截图回传**：涉及 UI/页面/视觉产出的任务，可在 Worker `brief` 中指示其在验收截图后于 `board_post` 单独一行写 `Screenshot: <图片路径> | <简短说明>`，系统会自动把图片镜像至官方目录并在双面板提供预览。
7. **收尾合并与结案**：`share` / `branch` 模式下的成果在全员 `waiting` 后通过 `merge` 合并回主工作区；终验应以用户最终可观察/可运行的真实产物为准（如端到端运行结果或最终渲染画面抽检，避免仅凭脚本退出码或同源校验全绿直接放行）；全部合并与验收通过后，调用 `action="finish"`（可传 `content` 摘要）向看板发布 `[done]` 结案帖，即可让官方原装 `Swarm` 面板的 `Running` 卡片清零、全部任务标记为 `✓ Done` 并保留完整复盘现场（无需调用 `kill`）。
8. **执行与裁判分离（默认配独立 `reviewer`）**：凡涉及多模块、多成员协作的常规或复杂任务，编队时**默认应包含 1 名独立的 `reviewer` 成员**（不兼任编码、打包、出图等执行工作），等执行与测试收尾后独立复审最终产物、挑错打回，确认无误再 `@coordinator` 放行结案；仅极小的单点修复/局部返工可省略。
9. **尊重用户模型分配策略**：插件支持全局「模型策略」（`action="policy"`，或在「DSH 蜂群」交互面板的「模型策略」标签页切换）：
   - **自动**（默认）或某角色设为 **auto**：由 Agent 根据任务复杂度自主选择最适合的 `dsh` 模型；
   - **自定义**：用户在面板或配置中为特定角色（`architect` / `coder` / `reviewer` / `tester` / `researcher` / `default`）固定了模型时，`add` 成员会自动强制采用该角色配置模型；**严禁擅自绕过**（仅当用户在当前对话明确口头要求临时换用其他模型时，才可传 `overridePolicy: true`）。
10. **Plan Mode 提示**：在 Plan Mode（规划阶段）下，写类工具会因只读隔离暂不出现在工具列表中，进入执行阶段后即可直接调用。

### 结案校验（不以面板显示为证据）

- 多成员或多项计划默认要有独立复审。主控在合并并生成最终文件后调用 `closeout_prepare`：`acceptance={artifact,sha256,tasks:[{id,implementer,reviewer}]}`。artifact 是当前工作区内的相对文件路径（大产物可用记录所有文件版本的清单）；任务 ID 必须与计划一致。reviewer 必须是独立工蜂，不同时作为任何必做项的执行人。
- 在看板 `@` 已指定的 reviewer，给出候选版本、revision、任务和标准。reviewer 应用工作台工具 `closeout_review({taskId,revision,sha256,pass,evidence})` 回传可复核证据；[done] 发帖不算复审。不需要为每次报告唤醒 Gemini。
- `closeout_status` 会列出未通过的任务。报错、被中断、缺证据、错版本都不能 `finish`，也不会假补 [done]。提前停止用 `closeout_stop` 并说明原因，保留未完成状态。返工后重新登记候选和复核。单人单点工作可走轻量流程，但必须有工蜂真实完成报告，不能由系统自动伪造完成。
