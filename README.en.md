[简体中文](./README.md) | **English**

# DSH Swarm (`dsh-swarm`)

A heterogeneous multi-model Swarm MCP plugin and interactive MCP App side-panel for **Google Antigravity**, powered by local **DeepSeek Harness (`dsh`)** worker processes.

> **Why `dsh-swarm`?** The coordinator conversation (e.g., Gemini) only plans the task, spawns workers, and merges/verifies final results. All coding, testing, peer reviews, and `@mention` handoffs between background workers (`deepseek-v4-pro`, `glm-5.4`, `kimi-k3.1-pro`, `hy4std`, etc.) run locally inside `dsh`, consuming **0 Gemini tokens** during multi-round worker collaboration while mirroring live status into Antigravity's native `Swarm` panel.

---

## Key Features

1. **Decentralized `@mention` Collaboration with 0 Gemini Tokens**
   - Every `dsh` worker receives a zero-dependency stdio MCP board bridge (`mcp__swarm__board_read`, `board_post`, `team_status`, `spawn_helper`).
   - When a worker posts `@teammate` on the shared board, the local daemon automatically wakes the target worker's persistent `dsh` session by `sessionId` to iterate or re-review—without waking the coordinator LLM.
2. **Dual-Panel Sync: Native `Swarm` Panel + Interactive `DSH Swarm` Panel**
   - Creating a swarm directly via `dsh_swarm_panel(action="new")` opens the side-panel in one step while mirroring swarm members, board messages, plan threads (auto-completing dynamically added workers), and worker transcripts into Antigravity's native **Overview, Board, Members, and Graph** views.
   - **Click-to-Chat 1-on-1 Worker Drawer**: Click any worker card on **Roster** or any worker author on **Board** to open a lightweight 1-on-1 drawer for automatic `@worker` 0-token messaging, live traces, inline model switching, and interrupt/merge/kill controls.
3. **Git Worktree Isolation & Idempotent 3-Way Merge**
   - Supports `inherit` (shared directory for reviewers), `share` (copies uncommitted changes into an isolated worktree), and `branch` (clean branch from `HEAD`), with `--3way` fallback, idempotent re-merge protection, and clear Chinese conflict diagnostics.
4. **Persistent Auto / Custom Per-Role Model Policy**
   - **Auto mode**: The coordinator picks the best `dsh` model for each subtask automatically.
   - **Custom mode**: Pin fixed models per role (`architect`, `coder`, `reviewer`, `tester`, `researcher`, `default`) or leave individual roles on `auto`. Saved persistently and enforced on every `add`.
5. **Universal Provider Adaptation & Explicit Capabilities (WorkBuddy / Official API / Proxies)**
   - Automatically inherits `dsh-connect-workbuddy` account-pool failover and other third-party provider plugin configs from `desktop/cordis.patch.yml`, enables `credentials` for official API keys, and supports custom `provider/model` identifiers directly.
   - **Capability Badges & Swarm-Level Overrides**: Clearly displays effective thinking effort, vision/image support, and context budget on worker cards and drawers, with temporary swarm-scoped overrides (`imageOverride`, `thinkingEffort`) written only to per-worker `--patch` files without touching your desktop config.
6. **Multi-Session Isolation, Zero-Timeout `wait`, Process-Tree Interrupt & Watchdog v2**
   - **Session Isolation & Continuity**: Routes commands strictly by `conversationId` / `swarmId` so concurrent Antigravity chats never collide; post-`finish` follow-up edits re-wake existing workers directly via `@worker` instead of bypassing the swarm.
   - **Zero-Timeout HTTP & Clean Process-Tree Kill**: Disables Node's 300s `requestTimeout` on the daemon server to eliminate `ECONNRESET` during long waits; `interrupt` supports batch mode (omitting `name` or `name="all"`) and kills entire child/grandchild process trees cleanly on Windows and POSIX.
   - **Watchdog v2, Worker Faults & Context Forking**: Automatically wakes `@coordinator` on worker errors, auto-wake circuit breaks, process stalls, and logical stalls (dormant after `finish`); supports `fork: "coordinator" | "<worker>"`, `AGENTS.md`/`CLAUDE.md` discovery, and `Screenshot:` mirroring.

---

## Install with an AI Agent (Recommended)

You can paste the prompt below directly into **Google Antigravity** (or any terminal-capable AI coding agent) to install and verify `dsh-swarm` automatically:

```text
Please install the Antigravity plugin from https://github.com/627150795/dsh-swarm following its README:
1. Clone it into ~/.gemini/config/plugins/dsh-swarm (or create a Windows directory junction to %USERPROFILE%\.gemini\config\plugins\dsh-swarm).
2. Run npm install and npm run build inside the plugin directory.
3. Ensure @deepseek-ai/dsh is available and run `node dist/cli.mjs models` to verify model discovery (if the desktop profile uses dsh-connect-workbuddy, ensure ~/.dsh/profiles/headless also has the matching plugin version installed).
4. Guide me to enable `DSH 蜂群` (dsh-swarm) in Plugins and restart Antigravity if needed so the MCP tools and side panel load.
```

What the Agent will execute:
1. `git clone https://github.com/627150795/dsh-swarm.git ~/.gemini/config/plugins/dsh-swarm`
2. `npm install && npm run build`
3. `node dist/cli.mjs models` (confirming local `dsh` binary and model catalog resolution)
4. Prompt you to toggle **`DSH 蜂群`** (`customization://dsh-swarm`) in Antigravity Plugins or restart Antigravity once.

---

## Workflow Overview

```text
User request
   │
   ▼
Coordinator (Gemini)
   ├── 1. action="new" + dsh_swarm_panel({}) ──▶ Opens native Swarm panel + DSH Swarm side-panel
   ├── 2. action="add" × N (applies Model Policy + Git Worktree isolation)
   └── 3. action="wait" (coordinator sleeps; no polling loop)
          │
          ▼
   Background Daemon & dsh Worker Pool (0 Gemini Tokens)
     @coder (deepseek-v4-pro) ──@reviewer──▶ @reviewer (glm-5.4)
          ▲                                       │
          └─── issues found, auto-wake @coder ◀───┘
                                                  │ all workers waiting
                                                  ▼
Coordinator (Gemini) resumes
   ├── 4. action="merge" worktrees back into main workspace
   ├── 5. Run final build / test suite verification
   └── 6. action="finish" (auto-completes missing [done] markers + summary)
```

### Dual-Panel Guide

| Goal | Which Panel | Action |
| :--- | :--- | :--- |
| Monitor overall goal, hive status, and `@mention` topology | Native **`Swarm`** panel | Read-only Overview / Board / Members / Graph |
| Inspect a worker's full reasoning & tool-call trace | **`DSH Swarm`** side-panel | Switch to **Trace** tab and select the worker |
| Nudge a worker with **0 Gemini tokens** | **`DSH Swarm`** side-panel | Post `@coder ...` from the **Board** composer |
| Open 1-on-1 worker drawer / swap model / manage lifecycle | **`DSH Swarm`** side-panel | Click any worker card on **Roster** or author on **Board** |
| Configure default Auto vs. per-role Custom models | **`DSH Swarm`** side-panel | Toggle on top chip or **Model Policy** tab |

---

## Prerequisites

- **Node.js** 20+ (22+ / 24+ recommended)
- **Git** available in `PATH` (for `share` / `branch` worktree isolation)
- **Google Antigravity** (desktop client with Plugins & MCP Apps support)
- **DeepSeek Harness (`@deepseek-ai/dsh`)** installed globally and authenticated locally (if your desktop profile uses `dsh-connect-workbuddy`, make sure the `headless` profile also has `dsh-connect-workbuddy` installed)

---

## Manual Installation & Build

### 1. Clone into Antigravity's Plugin Directory

```bash
git clone https://github.com/627150795/dsh-swarm.git ~/.gemini/config/plugins/dsh-swarm
cd ~/.gemini/config/plugins/dsh-swarm
```

**Windows PowerShell (using a directory junction from another drive):**
```powershell
git clone https://github.com/627150795/dsh-swarm.git E:\path\to\dsh-swarm
cmd /c mklink /J "$env:USERPROFILE\.gemini\config\plugins\dsh-swarm" "E:\path\to\dsh-swarm"
```

### 2. Install Dependencies & Build

```bash
npm install
npm run typecheck
npm run build
```

Build outputs in `dist/`:
- `dist/mcp-server.mjs` — Antigravity MCP server & background daemon
- `dist/cli.mjs` — Shared-daemon CLI entrypoint
- `dist/worker-board-mcp.mjs` — Zero-dependency board MCP bridge for `dsh` workers
- `dist/app.html` — Self-contained MCP App interactive panel

### 3. Enable in Antigravity

1. Open **Plugins** in Antigravity and enable **`DSH 蜂群` (`dsh-swarm`)** (if already enabled before rebuilding, toggle it off/on or restart Antigravity once).
2. Start a fresh conversation and ask naturally, e.g.:
   - *"Use DSH Swarm to refactor `src/auth` with unit tests, peer-review across models, and merge after passing."*
   - *"Launch DSH Swarm with `deepseek-v4-pro` as coder, `kimi-k3.1-pro` as tester, and `glm-5.4` as reviewer."*

---

## CLI & Verification Commands

```bash
# Inspect active swarm status & model policy
node dist/cli.mjs status

# List all discovered local dsh models
node dist/cli.mjs models

# Configure global model policy (auto or per-role custom)
node dist/cli.mjs policy --policyMode custom --roleModels '{"coder":"deepseek-v4-pro","reviewer":"glm-5.4"}'
node dist/cli.mjs policy --policyMode auto

# Run isolated 8-boundary regression suite (no real model calls required)
node scripts/verify-boundaries.mjs

# Run full MCP + Worktree + @mention end-to-end verification (calls real dsh models)
node scripts/verify-e2e.mjs
```

---

## Environment Variables

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `DSH_HOME` | Override local `.dsh` home directory | `~/.dsh` |
| `DSH_BIN_JS` | Explicit path to `@deepseek-ai/dsh/lib/bin.js` | Auto-detected via `PATH`, Node sibling dirs, or `npm root -g` |
| `DSH_SWARM_ROOT` | Override plugin root directory | Auto-resolved (follows junctions/symlinks) |
| `DSH_SWARM_DATA_DIR` | Override runtime state, worktrees, and policy directory | `<PLUGIN_ROOT>/data` |
| `DSH_SWARM_STALL_TIMEOUT_SEC` | Watchdog silent-stall alert threshold in seconds | `300` |
| `DSH_SWARM_LOGICAL_STALL_SEC` | Watchdog logical-stall alert threshold in seconds | `180` |
| `DSH_SWARM_WATCHDOG_INTERVAL_SEC` | Watchdog polling interval in seconds | `30` |
| `DSH_SWARM_VERIFY_REPO` | Temporary Git repo path for `scripts/verify-e2e.mjs` | `<os.tmpdir()>/dsh-swarm-verify` |

---

## Project Structure

```text
dsh-swarm/
├── assets/                   # Plugin icon assets
├── scripts/
│   ├── build.mjs             # esbuild bundler
│   └── verify-e2e.mjs        # End-to-end MCP + Worktree + @mention verification
├── skills/dsh-swarm/
│   └── SKILL.md              # Antigravity agent instructions
├── src/
│   ├── cli/cli.ts            # Shared-daemon CLI
│   ├── server/
│   │   ├── context-builder.ts # Fork context extraction & AGENTS.md/CLAUDE.md injection
│   │   ├── daemon-client.ts  # Daemon HTTP client
│   │   ├── dsh-catalog.ts    # dsh CLI discovery & catalog/pool reader
│   │   ├── index.ts          # MCP Server & App resource registration
│   │   ├── native-ui-sync.ts # Native Antigravity Swarm board mirror
│   │   ├── orchestrator.ts   # Swarm state machine, @mention wake & worktree orchestration
│   │   ├── paths.ts          # Cross-platform root & data path resolver
│   │   ├── state.ts          # Swarm & model-policy persistence
│   │   ├── types.ts          # Shared TypeScript types
│   │   └── worktree.ts       # Git Worktree setup, diff, and merge
│   ├── ui/                   # Custom MCP App side-panel UI
│   └── worker/               # Zero-dependency stdio MCP bridge injected into dsh workers
├── mcp_config.json           # Antigravity MCP server definition
├── plugin.json               # Antigravity plugin manifest
├── package.json
└── tsconfig.json
```

---

## License

[MIT License](./LICENSE)
