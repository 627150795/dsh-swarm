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
            { cwd: worktreePath, maxBuffer: 16 * 1024 * 1024 },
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
  }

  return {
    workspaceDir: worktreePath,
    branchName,
    worktreePath,
  };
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

  // 把 worktree 中的所有未提交修改暂存并生成一个临时 commit，然后 cherry-pick / diff-apply 到主目录
  const wt = worker.worktreePath;
  const changes = await getWorkspaceChanges(worker);

  // 先检查 worktree 分支相对主仓库 HEAD 是否已有提交
  let hasCommits = false;
  if (worker.branchName) {
    try {
      const { stdout } = await runGit(repoTop, [
        "rev-list",
        "--count",
        `HEAD..${worker.branchName}`,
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

  // 将未提交修改打包为 diff 应用到主工作区
  let appliedCount = 0;
  if (hasCommits && worker.branchName) {
    const { stdout: branchDiff } = await runGit(repoTop, [
      "diff",
      "--binary",
      `HEAD..${worker.branchName}`,
    ]);
    if (branchDiff.trim()) {
      await new Promise<void>((resolveApply, rejectApply) => {
        const child = execFile(
          "git",
          ["apply", "--whitespace=nowarn", "-"],
          { cwd: repoTop, maxBuffer: 16 * 1024 * 1024 },
          (err) => {
            if (err) rejectApply(err);
            else resolveApply();
          },
        );
        child.stdin?.write(branchDiff);
        child.stdin?.end();
      });
      appliedCount += 1;
    }
  }

  // 再把 worktree 里尚未 commit 的修改和 untracked 文件同步过去
  if (changes.length > 0) {
    await runGit(wt, ["add", "-A"]);
    const { stdout: stagedDiff } = await runGit(wt, ["diff", "--cached", "--binary"]);
    if (stagedDiff.trim()) {
      await new Promise<void>((resolveApply, rejectApply) => {
        const child = execFile(
          "git",
          ["apply", "--whitespace=nowarn", "-"],
          { cwd: repoTop, maxBuffer: 16 * 1024 * 1024 },
          (err) => {
            if (err) rejectApply(err);
            else resolveApply();
          },
        );
        child.stdin?.write(stagedDiff);
        child.stdin?.end();
      });
    }
    appliedCount += changes.length;
  }

  return {
    mergedFiles: appliedCount,
    message: `已将 @${worker.name} (${worker.branchName ?? wt}) 的改动合并到主工作区 (${repoTop})。`,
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
    }
  } else {
    rmSync(worker.worktreePath, { recursive: true, force: true });
  }
}
