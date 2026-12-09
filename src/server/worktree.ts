import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { WORKTREES_ROOT } from "./paths.js";
import type { WorkerState, WorkspaceFileChange, WorkspaceMode } from "./types.js";

const execFileAsync = promisify(execFile);

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function getGitTopLevel(dir: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(dir, ["rev-parse", "--show-toplevel"]);
    return resolve(stdout.trim());
  } catch {
    return null;
  }
}

export async function prepareWorkspace(
  workspaceRoot: string,
  swarmId: string,
  workerName: string,
  mode: WorkspaceMode,
): Promise<{ workspaceDir: string; branchName?: string; worktreePath?: string }> {
  const resolvedRoot = resolve(workspaceRoot);
  if (mode === "inherit") {
    return { workspaceDir: resolvedRoot };
  }

  const repoTop = await getGitTopLevel(resolvedRoot);
  if (!repoTop) {
    throw new Error(
      `工作区 "${resolvedRoot}" 不是 Git 仓库，无法创建 ${mode} 隔离工作区；请改用 inherit 模式。`,
    );
  }

  // 确认至少有 HEAD 提交
  try {
    await runGit(repoTop, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error(
      `Git 仓库 "${repoTop}" 尚未有初始提交 (HEAD)，无法创建 worktree；请先提交或使用 inherit 模式。`,
    );
  }

  const branchName = `dsh-swarm/${swarmId}/${workerName}`;
  const worktreePath = resolve(join(WORKTREES_ROOT, swarmId, workerName));
  mkdirSync(dirname(worktreePath), { recursive: true });

  // 如果已有残留 worktree，先清理再新建
  if (existsSync(worktreePath)) {
    try {
      await runGit(repoTop, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      rmSync(worktreePath, { recursive: true, force: true });
      try {
        await runGit(repoTop, ["worktree", "prune"]);
      } catch {
        // ignore
      }
    }
  }

  await runGit(repoTop, ["worktree", "add", "-B", branchName, worktreePath, "HEAD"]);

  if (mode === "share") {
    // 同步未提交的 tracked diff 与 untracked 文件
    try {
      const { stdout: diffPatch } = await runGit(repoTop, ["diff", "HEAD", "--binary"]);
      if (diffPatch.length > 0) {
        await new Promise<void>((resolveApply, rejectApply) => {
          const child = execFile(
            "git",
            ["apply", "--allow-empty", "--whitespace=nowarn", "-"],
            { cwd: worktreePath, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
            (err) => {
              if (err) rejectApply(err);
              else resolveApply();
            },
          );
          child.stdin?.write(diffPatch);
          child.stdin?.end();
        });
      }
    } catch {
      // 如果 diff 应用有冲突则忽略，保留基线 worktree
    }

    try {
      const { stdout: untracked } = await runGit(repoTop, [
        "ls-files",
        "--others",
        "--exclude-standard",
      ]);
      for (const rel of untracked.split(/\r?\n/)) {
        const trimmed = rel.trim();
        if (!trimmed) continue;
        const src = join(repoTop, trimmed);
        const dst = join(worktreePath, trimmed);
        try {
          const st = statSync(src);
          if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(src, dst);
        } catch {
          // ignore single file copy failure
        }
      }
    } catch {
      // ignore
    }

    // 固化 share 拷贝基准快照，确保后续变更列表与合并仅提取 Worker 自身的增量改动
    try {
      const { stdout: dirty } = await runGit(worktreePath, ["status", "--porcelain"]);
      if (dirty.trim()) {
        await runGit(worktreePath, ["add", "-A"]);
        await runGit(worktreePath, [
          "-c",
          "user.name=dsh-swarm",
          "-c",
          "user.email=dsh-swarm@local",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "[dsh-swarm] share baseline",
        ]);
      }
      await runGit(repoTop, ["update-ref", getBaselineRef(branchName), branchName]);
    } catch {
      // ignore baseline snapshot failure
    }
  }

  return {
    workspaceDir: worktreePath,
    branchName,
    worktreePath,
  };
}

function getBaselineRef(branchName: string): string {
  return `refs/dsh-swarm-baseline/${branchName.replace(/^dsh-swarm\//, "")}`;
}

export async function getWorkspaceChanges(
  worker: WorkerState,
): Promise<WorkspaceFileChange[]> {
  if (!existsSync(worker.workspaceDir)) return [];
  const inGit = await isGitRepo(worker.workspaceDir);
  if (!inGit) return [];

  try {
    const { stdout } = await runGit(worker.workspaceDir, ["status", "--porcelain"]);
    const changes: WorkspaceFileChange[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const status = line.slice(0, 2).trim() || "M";
      let relPath = line.slice(3).trim();
      if (relPath.includes(" -> ")) {
        relPath = relPath.split(" -> ").pop()!.trim();
      }
      relPath = relPath.replace(/^"|"$/g, "");
      const absPath = resolve(join(worker.workspaceDir, relPath));
      changes.push({
        status,
        path: relPath,
        uri: pathToFileURL(absPath).href,
      });
    }
    return changes;
  } catch {
    return [];
  }
}

async function applyPatchWithFallback(
  repoTop: string,
  patch: string,
  label: string,
): Promise<{ alreadyApplied?: boolean }> {
  const execApply = (extraArgs: string[]): Promise<void> =>
    new Promise<void>((resolveApply, rejectApply) => {
      const child = execFile(
        "git",
        ["apply", "--whitespace=nowarn", ...extraArgs, "-"],
        { cwd: repoTop, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = stderr?.trim() || err.message;
            rejectApply(new Error(detail));
          } else {
            resolveApply();
          }
        },
      );
      child.stdin?.write(patch);
      child.stdin?.end();
    });

  try {
    await execApply([]);
    return {};
  } catch (directErr) {
    // 幂等检查：若改动已经完全存在于主工作区（例如此前已合并过未提交修改），直接跳过而不报错
    try {
      await execApply(["--reverse", "--check"]);
      return { alreadyApplied: true };
    } catch {
      // ignore, try 3way next
    }

    try {
      await execApply(["--3way"]);
      return {};
    } catch (threeWayErr) {
      const reason =
        threeWayErr instanceof Error
          ? threeWayErr.message
          : directErr instanceof Error
            ? directErr.message
            : String(threeWayErr);
      throw new Error(
        `合并 ${label} 时发生文件冲突或补丁无法自动应用（已尝试 --3way）：${reason}`,
      );
    }
  }
}

export async function mergeWorkerWorkspace(
  worker: WorkerState,
  workspaceRoot: string,
): Promise<{ mergedFiles: number; message: string }> {
  if (worker.workspaceMode === "inherit" || !worker.worktreePath) {
    return {
      mergedFiles: 0,
      message: `成员 @${worker.name} 直接工作在主工作区 (${worker.workspaceDir})，无需合并。`,
    };
  }

  const repoTop = await getGitTopLevel(workspaceRoot);
  if (!repoTop) {
    throw new Error(`主目录 "${workspaceRoot}" 不是 Git 仓库，无法合并。`);
  }

  // 把 worktree 中的 commit 及未提交修改汇总为 patch 应用到主工作区
  const wt = worker.worktreePath;
  const changes = await getWorkspaceChanges(worker);

  // 优先相对 share 基线 ref（如有）计算增量 commit，避免把主工作区原有未提交/未追踪文件算成 Worker 改动
  let baseRef = "HEAD";
  if (worker.branchName) {
    const candidate = getBaselineRef(worker.branchName);
    try {
      await runGit(repoTop, ["rev-parse", "--verify", candidate]);
      baseRef = candidate;
    } catch {
      baseRef = "HEAD";
    }
  }

  // 先检查 worktree 分支相对基准是否已有提交
  let hasCommits = false;
  if (worker.branchName) {
    try {
      const { stdout } = await runGit(repoTop, [
        "rev-list",
        "--count",
        `${baseRef}..${worker.branchName}`,
      ]);
      hasCommits = Number.parseInt(stdout.trim(), 10) > 0;
    } catch {
      hasCommits = false;
    }
  }

  if (changes.length === 0 && !hasCommits) {
    return {
      mergedFiles: 0,
      message: `成员 @${worker.name} 的工作区 (${worker.branchName ?? wt}) 没有任何改动。`,
    };
  }

  let appliedCount = 0;
  let skippedAsAlreadyApplied = false;

  if (hasCommits && worker.branchName) {
    const { stdout: branchDiff } = await runGit(repoTop, [
      "diff",
      "--binary",
      `${baseRef}..${worker.branchName}`,
    ]);
    if (branchDiff.trim()) {
      const applyRes = await applyPatchWithFallback(
        repoTop,
        branchDiff,
        `@${worker.name} (${worker.branchName})`,
      );
      if (applyRes.alreadyApplied) {
        skippedAsAlreadyApplied = true;
      } else {
        const { stdout: nameList } = await runGit(repoTop, [
          "diff",
          "--name-only",
          `${baseRef}..${worker.branchName}`,
        ]);
        const count = nameList
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean).length;
        appliedCount += Math.max(1, count);
      }
    }
  }

  // 再把 worktree 里尚未 commit 的修改和 untracked 文件同步过去，并在 finally 里恢复 worktree 暂存区干净
  if (changes.length > 0) {
    let stagedCount = 0;
    let stagedDiff = "";
    try {
      await runGit(wt, ["add", "-A"]);
      const diffRes = await runGit(wt, ["diff", "--cached", "--binary"]);
      stagedDiff = diffRes.stdout;
      const namesRes = await runGit(wt, ["diff", "--cached", "--name-only"]);
      stagedCount = namesRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean).length;
    } finally {
      try {
        await runGit(wt, ["reset"]);
      } catch {
        // ignore reset failure
      }
    }

    if (stagedDiff.trim()) {
      const applyRes = await applyPatchWithFallback(
        repoTop,
        stagedDiff,
        `@${worker.name} (工作区 ${wt})`,
      );
      if (applyRes.alreadyApplied) {
        skippedAsAlreadyApplied = true;
      } else {
        appliedCount += Math.max(changes.length, stagedCount);
      }
    }
  }

  if (appliedCount === 0 && skippedAsAlreadyApplied) {
    return {
      mergedFiles: 0,
      message: `成员 @${worker.name} (${worker.branchName ?? wt}) 的改动已存在于主工作区 (${repoTop})，跳过重复合并。`,
    };
  }

  return {
    mergedFiles: appliedCount,
    message: `已将 @${worker.name} (${worker.branchName ?? wt}) 的 ${appliedCount} 项改动合并到主工作区 (${repoTop})。`,
  };
}

export async function cleanupWorkerWorkspace(
  worker: WorkerState,
  workspaceRoot: string,
): Promise<void> {
  if (worker.workspaceMode === "inherit" || !worker.worktreePath) return;

  const repoTop = await getGitTopLevel(workspaceRoot);
  if (repoTop) {
    try {
      await runGit(repoTop, ["worktree", "remove", "--force", worker.worktreePath]);
    } catch {
      rmSync(worker.worktreePath, { recursive: true, force: true });
      try {
        await runGit(repoTop, ["worktree", "prune"]);
      } catch {
        // ignore
      }
    }
    if (worker.branchName) {
      try {
        await runGit(repoTop, ["branch", "-D", worker.branchName]);
      } catch {
        // ignore
      }
      try {
        await runGit(repoTop, ["update-ref", "-d", getBaselineRef(worker.branchName)]);
      } catch {
        // ignore
      }
    }
  } else {
    rmSync(worker.worktreePath, { recursive: true, force: true });
  }
}
