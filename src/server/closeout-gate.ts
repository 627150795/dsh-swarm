import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SwarmState } from "./types.js";

export type CloseoutWork = { id: string; implementer: string; reviewer: string };
export type CloseoutReceipt = { reviewer: string; pass: boolean; evidence: string; at: number };
export type CloseoutGate = {
  artifact: string;
  sha256: string;
  revision: number;
  tasks: CloseoutWork[];
  reviews: Record<string, CloseoutReceipt>;
};
type RecordValue = Record<string, unknown>;
const fields = (v: unknown): RecordValue => v && typeof v === "object" && !Array.isArray(v) ? v as RecordValue : {};
const str = (v: unknown): string => typeof v === "string" ? v.trim() : "";
const shaOk = (v: string): boolean => /^[a-f0-9]{64}$/.test(v);
const taskKey = (v: string): boolean => v.length > 0 && v.length <= 80 && v.trim() === v && !["__proto__","prototype","constructor"].includes(v) && !/[\u0000-\u001f\u007f]/.test(v);
const live = (s: SwarmState) => Object.values(s.workers).filter(w => w.status !== "killed");
const pending = (s: SwarmState) => live(s).filter(w => w.status === "working" || w.pendingWakePrompt);
const planKeys = (s: SwarmState) => Object.keys(s.plan?.tasks ?? {}).sort();
const names = (w: Array<{name: string}>) => w.map(v => "@" + v.name).join(", ");

export function artifactDigest(workspace: string, path: string): string {
  if (!path || isAbsolute(path) || path.includes(":")) throw Error("Use a project-relative artifact path.");
  const root = realpathSync(workspace);
  const target = realpathSync(resolve(root, path));
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw Error("Artifact must be a file inside this swarm workspace.");
  }
  const fd = openSync(target, "r");
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > 512 * 1024 * 1024) throw Error("Artifact must be a regular file up to 512 MiB; use a manifest for larger builds.");
    const hash = createHash("sha256"), b = Buffer.alloc(1024 * 1024);
    let count = 0;
    while (count < before.size) {
      const n = readSync(fd, b, 0, Math.min(b.length, before.size - count), count);
      if (!n) throw Error("Artifact changed while reading.");
      count += n;
      hash.update(b.subarray(0, n));
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw Error("Artifact changed while reading.");
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

function checkAssignments(s: SwarmState, tasks: CloseoutWork[]): void {
  const ids = new Set(tasks.map(t => t.id));
  if (ids.size !== tasks.length || tasks.some(t => !taskKey(t.id))) throw Error("Closeout task IDs must be valid and unique.");
  const plan = planKeys(s);
  if (plan.length && (plan.length !== ids.size || plan.some(id => !ids.has(id)))) {
    throw Error("Closeout task IDs must exactly match plan.tasks: " + plan.join(", "));
  }
  const makers = new Set(tasks.map(t => t.implementer));
  for (const t of tasks) {
    if (!Object.hasOwn(s.workers, t.implementer) || s.workers[t.implementer].status === "killed") throw Error(t.id + ": no active implementer.");
    if (!Object.hasOwn(s.workers, t.reviewer) || s.workers[t.reviewer].status === "killed" || s.workers[t.reviewer].role.trim().toLowerCase() !== "reviewer" || makers.has(t.reviewer)) {
      throw Error(t.id + ": reviewer must be an independent active member with role=reviewer, not an implementer.");
    }
  }
}

export function registerCloseout(s: SwarmState, input: unknown): CloseoutGate {
  const x = fields(input), artifact = str(x.artifact), sha256 = str(x.sha256).toLowerCase();
  if (!shaOk(sha256) || !Array.isArray(x.tasks) || x.tasks.length < 1 || x.tasks.length > 100) throw Error("Provide artifact, exact SHA-256, and 1–100 required tasks.");
  if (pending(s).length) throw Error("Wait for active work before pinning a release candidate.");
  const tasks = x.tasks.map(v => { const t = fields(v); return {id:str(t.id), implementer:str(t.implementer), reviewer:str(t.reviewer)}; });
  checkAssignments(s,tasks);
  if (artifactDigest(s.workspaceRoot,artifact) !== sha256) throw Error("Candidate file does not match the supplied SHA-256.");
  const gate: CloseoutGate = { artifact,sha256,tasks,revision:(s.closeout?.revision ?? 0)+1,reviews:{} };
  s.closeout = gate;
  delete s.closeoutStop;
  return gate;
}

export function recordCloseoutReview(s: SwarmState, worker: string, input: unknown): {id:string; receipt:CloseoutReceipt} {
  const x=fields(input), gate=s.closeout, id=str(x.taskId);
  if (!gate || s.closeoutStop || x.revision !== gate.revision || str(x.sha256).toLowerCase() !== gate.sha256) throw Error("Missing, stopped, or stale candidate/review revision.");
  const task=gate.tasks.find(t=>t.id===id);
  if (!task || task.reviewer!==worker || !Object.hasOwn(s.workers,worker) || s.workers[worker].status!=="working") throw Error("Only the assigned running reviewer may report this task.");
  checkAssignments(s,gate.tasks);
  const evidence=str(x.evidence);
  if (typeof x.pass !== "boolean" || !evidence || evidence.length>2000) throw Error("Provide a pass/fail verdict and concrete evidence (1–2000 characters).");
  const receipt:CloseoutReceipt={reviewer:worker, pass:x.pass, evidence, at:Date.now()};
  gate.reviews[id]=receipt;
  return {id,receipt};
}

export function closeoutProblems(s: SwarmState): string[] {
  if (s.closeoutStop) return ["Closed incomplete; pin a candidate to resume review: " + s.closeoutStop.reason];
  const active=pending(s);
  if (active.length) return ["Still running or queued: "+names(active)];
  const bad=live(s).filter(w=>w.status==="error" || w.status==="stopped");
  if (bad.length) return ["Failed or interrupted members: "+names(bad)];
  const g=s.closeout;
  if (!g) {
    if (live(s).length>=2 || planKeys(s).length>=2) return ["No verified candidate/checklist; run closeout_prepare."];
    if (!live(s).length) return ["No active member with a real completion report."];
    const w=live(s)[0];
    const last=[...s.messages].reverse().find(m=>m.author===w.name && m.authorKind==="worker");
    return last && /^\s*\[done\]\s+\S/i.test(last.content) && !last.syntheticCloseout ? [] : ["Missing real completion report for @" + w.name];
  }
  try {
    checkAssignments(s,g.tasks);
    if (artifactDigest(s.workspaceRoot,g.artifact)!==g.sha256) return ["Candidate file changed; register the new build and re-review."];
  } catch(e) { return [e instanceof Error ? e.message : String(e)]; }
  return g.tasks.flatMap(t=>{
    const r=Object.hasOwn(g.reviews,t.id) ? g.reviews[t.id] : undefined;
    return !r || r.reviewer!==t.reviewer || !r.evidence.trim() ? [t.id+": no independent evidence"] : r.pass !== true ? [t.id+": failed independent review"] : [];
  });
}

export function stopIncomplete(s: SwarmState, reason: unknown): void {
  if (pending(s).length) throw Error("Interrupt or wait for active work before stopping incomplete.");
  const why=str(reason);
  if (!why || why.length>500) throw Error("Provide why this swarm stopped (1–500 characters).");
  s.closeoutStop={reason:why,at:Date.now()};
}
