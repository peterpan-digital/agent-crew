/**
 * Lệnh nghiệm thu (`--accept-cmd`) do gate `crew collect` tự chạy thay vì tin
 * dòng `Status:` worker tự khai.
 *
 * `collectRun` là API đồng bộ nên phần chạy `/bin/sh -c` tách sang tiến trình
 * node con (`--exec-child`): tiến trình con spawn shell ở nhóm tiến trình riêng
 * (`detached: true`) để khi quá hạn giết trọn cả nhóm (kể cả tiến trình cháu),
 * gom stdout+stderr theo thứ tự thật và chỉ giữ 20 dòng cuối (≤ 300 ký tự/dòng).
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evidenceDigest } from "../crew-guards.mjs";
import { readManifest } from "../crew-manifest.mjs";
import { resolveEvidence } from "../crew-reconcile.mjs";
import { ROLE_VARS } from "./crew-role.mjs";
import { codeStateDigest } from "./accept-code-state.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);
const MAX_TAIL_LINES = 20;
const MAX_LINE_CHARS = 300;
const KILL_GRACE_MS = 300;
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

export const DEFAULT_ACCEPT_TIMEOUT = "15m";
export const DEFAULT_ACCEPT_TIMEOUT_MS = 15 * 60_000;

/**
 * Trạng thái sổ của job mà worker báo xong nhưng lệnh nghiệm thu exit khác 0 hoặc quá
 * hạn. Evidence giữ nguyên lời worker (`reportedStatus` vẫn là `DONE`); chỉ sổ nói thật.
 * Không thuộc nhóm "xong" ở đâu cả: collect chấm FAIL, digest không đếm là xong,
 * adapter exit 3 (cần người đọc).
 */
export const ACCEPT_FAILED = "accept_failed";
/** Trạng thái sổ được phép chạy lệnh nghiệm thu: worker báo DONE / DONE_WITH_CONCERNS. */
export const ACCEPTABLE_STATUSES = new Set(["done", "done_with_concerns"]);

/** Lệnh nghiệm thu coi là đạt khi exit 0 và không quá hạn. */
export const acceptancePassed = (acceptance) => acceptance?.exitCode === 0 && !acceptance?.timedOut;

/**
 * Patch trạng thái sổ sau một lần chạy lệnh nghiệm thu: job "xong" mà lệnh hỏng thành
 * `accept_failed`; job `accept_failed` mà lần chạy lại đạt thì về trạng thái worker đã báo.
 */
export function statusAfterAcceptance(job, acceptance) {
  const passed = acceptancePassed(acceptance);
  if (!passed && ACCEPTABLE_STATUSES.has(job?.status)) return { status: ACCEPT_FAILED };
  if (passed && job?.status === ACCEPT_FAILED) {
    return { status: job.reportedStatus === "DONE_WITH_CONCERNS" ? "done_with_concerns" : "done" };
  }
  return {};
}

/**
 * Hạn của lệnh nghiệm thu khai lúc giao việc (`crew add-job --accept-timeout`). Lát của
 * chuỗi không mang field này nên lấy của job gốc. Không khai thì 15 phút.
 */
export function jobAcceptTimeout(job, manifest) {
  const root = job?.chainOf != null ? manifest?.jobs?.find((j) => j.seq === job.chainOf) : null;
  return job?.acceptTimeout ?? root?.acceptTimeout ?? DEFAULT_ACCEPT_TIMEOUT;
}

/** Bản ghi `job.acceptance` — cùng một dạng dù adapter hay collect chạy lệnh. */
export function acceptanceRecord(ran, { evidenceSha256, codeState, by }) {
  return {
    cmd: ran.cmd,
    cwd: ran.cwd,
    exitCode: ran.exitCode,
    timedOut: ran.timedOut,
    durationSec: ran.durationSec,
    ranAt: ran.ranAt,
    evidenceSha256,
    // Dấu code trong vùng ghi của job lúc lệnh chạy xong (null: không đo được).
    codeState: codeState ?? null,
    by,
    tail: ran.tail,
  };
}

/** Đọc hạn thời gian kiểu Go ("90s", "10m", "1h", "1h30m"), không bị trần 30m của job. */
export function parseAcceptTimeout(value) {
  const text = String(value ?? "").trim();
  if (!/^(?:\d+(?:\.\d+)?[hms])+$/.test(text)) {
    throw new Error(`không đọc được --accept-timeout "${value}" (dùng dạng "90s", "10m", "1h")`);
  }
  const unit = { h: 3_600_000, m: 60_000, s: 1000 };
  const ms = [...text.matchAll(/(\d+(?:\.\d+)?)(h|m|s)/g)]
    .reduce((sum, [, n, u]) => sum + Number(n) * unit[u], 0);
  if (!(ms > 0) || !Number.isFinite(ms)) {
    throw new Error(`--accept-timeout "${value}" phải dương`);
  }
  return ms;
}

/** Đổi số giây sang nhãn gọn khi dùng lại kết quả quá hạn đã lưu trong sổ. */
export function formatAcceptDuration(sec) {
  const n = Number.isFinite(sec) && sec >= 0 ? Math.round(sec) : 0;
  if (n >= 3600 && n % 3600 === 0) return `${n / 3600}h`;
  if (n >= 60 && n % 60 === 0) return `${n / 60}m`;
  return `${n}s`;
}

/** Thư mục chạy lệnh: `workspace` + `acceptCwd` (không khai thì dùng `workspace`). */
export function resolveAcceptCwd(workspace, acceptCwd) {
  return acceptCwd ? resolve(workspace, acceptCwd) : resolve(workspace);
}

/**
 * Lệnh nghiệm thu của một job trong sổ, ở dạng `appendWorkerContract` nhận. Adapter
 * gọi lúc soạn brief; chạy không có sổ hoặc job không khai lệnh thì trả `{}`.
 * Sổ không đọc được cũng trả `{}`: thiếu một dòng dặn không đáng làm hỏng lần bắn.
 */
export function jobAcceptanceForBrief({ manifest, job } = {}) {
  if (!manifest || !job) return {};
  try {
    const found = readManifest(manifest).jobs.find((j) => j.seq === Number(job));
    return found?.acceptCmd ? { acceptCmd: found.acceptCmd, acceptCwd: found.acceptCwd ?? null } : {};
  } catch {
    return {};
  }
}

/** Dòng cuối không rỗng của tail (nhận cả mảng dòng lẫn chuỗi). */
export function lastNonEmptyLine(tail) {
  const lines = Array.isArray(tail) ? tail : String(tail ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = String(lines[i] ?? "").trim();
    if (s) return s;
  }
  return null;
}

/** Bỏ biến vai worker khỏi env để test của chính crew không bị guard chặn. */
export function acceptanceEnv(baseEnv = process.env) {
  const out = { ...baseEnv };
  for (const k of ROLE_VARS) delete out[k];
  return out;
}

/** Chạy đồng bộ `/bin/sh -c "<cmd>"` qua tiến trình con quản lý nhóm tiến trình + timeout. */
export function runAcceptanceCommand({ cmd, cwd, timeoutMs = DEFAULT_ACCEPT_TIMEOUT_MS, env = process.env }) {
  const ranAt = new Date().toISOString();
  const proc = spawnSync(process.execPath, [SELF_PATH, "--exec-child"], {
    input: JSON.stringify({ cmd, cwd, timeoutMs }),
    env: acceptanceEnv(env),
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    // Trần dự phòng lớn hơn timeout của con để nhánh giết nhóm tiến trình luôn kết thúc trước.
    timeout: timeoutMs + 10_000,
  });
  if (proc.status === 0 && proc.stdout) {
    const res = JSON.parse(proc.stdout);
    return {
      cmd,
      cwd,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      durationSec: res.durationSec,
      ranAt,
      tail: Array.isArray(res.tail) ? res.tail : [],
    };
  }
  const msg = String(proc.stderr || proc.error?.message || "lỗi chạy tiến trình nghiệm thu").trim().slice(0, MAX_LINE_CHARS);
  return {
    cmd,
    cwd,
    exitCode: proc.status ?? 1,
    timedOut: proc.error?.code === "ETIMEDOUT",
    durationSec: 0,
    ranAt,
    tail: msg ? [msg] : [],
  };
}

/** Áp kết quả `acceptance` lên `row` theo luật chấm của gate. */
export function applyAcceptanceVerdict(row, acceptance, { timeoutLabel = null } = {}) {
  if (acceptance.timedOut) {
    const dur = timeoutLabel || formatAcceptDuration(acceptance.durationSec);
    const last = lastNonEmptyLine(acceptance.tail);
    row.verdict = "FAIL";
    row.detail = last ? `lệnh nghiệm thu quá hạn ${dur}: ${last}` : `lệnh nghiệm thu quá hạn ${dur}`;
    return;
  }
  if (acceptance.exitCode === 0) {
    row.detail = row.detail ? `${row.detail}; ACCEPT OK` : "ACCEPT OK";
    return;
  }
  const last = lastNonEmptyLine(acceptance.tail);
  row.verdict = "FAIL";
  row.detail = last
    ? `lệnh nghiệm thu exit ${acceptance.exitCode}: ${last}`
    : `lệnh nghiệm thu exit ${acceptance.exitCode}`;
}

/**
 * Khớp cache `job.acceptance` theo (cmd, cwd, sha evidence) và dấu code trong vùng ghi
 * của job. Đo được dấu code mà bản lưu không có (kết quả ghi trước khi có dấu) thì coi
 * là lệch: chạy lại một lần cho có dấu. Không đo được (không phải repo, git lỗi) thì chỉ
 * so phần còn lại như trước.
 */
function cachedAcceptance(job, cwd, evidenceSha256, codeState) {
  const prev = job.acceptance;
  if (!prev || typeof prev !== "object") return null;
  if (prev.cmd !== job.acceptCmd || prev.cwd !== cwd || prev.evidenceSha256 !== evidenceSha256) return null;
  if (codeState && prev.codeState !== codeState) return null;
  return prev;
}

/**
 * Dùng cho `verdictOfJob` (chỉ đọc, không chạy lệnh): nếu job đã có kết quả nghiệm thu
 * khớp bản evidence hiện tại thì phản ánh đúng verdict (để `crew hold --failed` nhận ra FAIL).
 */
export function applyCachedAcceptance(job, row, workspace) {
  if (row.verdict !== "PASS" || !job?.acceptCmd) return;
  if (!job.writeSandbox?.kind) {
    row.verdict = "NEEDS_HUMAN";
    row.detail = `không có sandbox ghi, không tự chạy: ${job.acceptCmd} — kiểm tra lệnh rồi chạy với --accept-run ${job.seq}`;
    return;
  }
  const evidenceAbs = resolveEvidence(job, workspace);
  if (!evidenceAbs) return;
  const cwd = resolveAcceptCwd(workspace, job.acceptCwd);
  const hit = cachedAcceptance(job, cwd, evidenceDigest(evidenceAbs), codeStateDigest(workspace, job.filesMayModify));
  if (hit) applyAcceptanceVerdict(row, hit);
}

/**
 * Đánh giá lệnh nghiệm thu cho một job đã ra `PASS`:
 *   1. Không có sandbox ghi và không có `--accept-run <seq>` → NEEDS_HUMAN, không chạy.
 *   2. Sổ đã có `job.acceptance` khớp (cmd, cwd, sha evidence, dấu code) → dùng lại.
 *   3. `--dry-run` → không chạy: NEEDS_HUMAN kèm "sẽ chạy: <lệnh>".
 *   4. Còn lại → chạy `/bin/sh -c`, chấm, trả `acceptance` để collect lưu sổ.
 */
export function evaluateJobAcceptance(
  job,
  row,
  { workspace, acceptRunSet = new Set(), acceptTimeoutMs = DEFAULT_ACCEPT_TIMEOUT_MS, acceptTimeoutLabel = DEFAULT_ACCEPT_TIMEOUT, dryRun = false, env = process.env },
) {
  if (row.verdict !== "PASS" || !job?.acceptCmd) return { ran: false, acceptance: null };

  // Job không sandbox ghi: worker đã có thể tự sửa lệnh trong manifest nên không tự chạy.
  if (!job.writeSandbox?.kind && !acceptRunSet.has(job.seq)) {
    row.verdict = "NEEDS_HUMAN";
    row.detail = `không có sandbox ghi, không tự chạy: ${job.acceptCmd} — kiểm tra lệnh rồi chạy với --accept-run ${job.seq}`;
    return { ran: false, acceptance: null };
  }

  const evidenceAbs = resolveEvidence(job, workspace);
  const currentSha = evidenceDigest(evidenceAbs);
  const cwd = resolveAcceptCwd(workspace, job.acceptCwd);

  const hit = cachedAcceptance(job, cwd, currentSha, codeStateDigest(workspace, job.filesMayModify));
  if (hit) {
    applyAcceptanceVerdict(row, hit);
    return { ran: false, acceptance: hit };
  }

  // `--dry-run` là xem trước: lệnh nghiệm thu hay gọi cổng, API, sửa file tạm — chạy
  // nó là có tác dụng thật. Chưa chạy thì chưa đạt, nên không được ra PASS.
  if (dryRun) {
    row.verdict = "NEEDS_HUMAN";
    row.detail = `--dry-run: chưa chạy lệnh nghiệm thu, sẽ chạy: ${job.acceptCmd} — bỏ --dry-run để chạy`;
    return { ran: false, acceptance: null };
  }

  const ran = runAcceptanceCommand({ cmd: job.acceptCmd, cwd, timeoutMs: acceptTimeoutMs, env });
  // Dấu code đo SAU khi lệnh chạy: lệnh tự sinh file trong vùng ghi thì lần collect sau
  // vẫn khớp, không chạy lại mãi.
  const acceptance = acceptanceRecord(ran, {
    evidenceSha256: currentSha, codeState: codeStateDigest(workspace, job.filesMayModify), by: "collect",
  });
  applyAcceptanceVerdict(row, acceptance, { timeoutLabel: acceptTimeoutLabel });
  return { ran: true, acceptance };
}

// --- Tiến trình con (--exec-child): chạy /bin/sh -c trong nhóm tiến trình riêng ---

function killGroup(pid, sig) {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { /* nhóm đã thoát */ }
  try { process.kill(pid, sig); } catch { /* tiến trình đã thoát */ }
}

function execChild() {
  const { cmd, cwd, timeoutMs } = JSON.parse(readFileSync(0, "utf8"));
  const lines = [];
  let partial = "";
  const pushLine = (raw) => {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    lines.push(clean.slice(0, MAX_LINE_CHARS));
    if (lines.length > MAX_TAIL_LINES) lines.shift();
  };
  const onData = (buf) => {
    const s = buf.toString("utf8");
    let start = 0;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === "\n") {
        pushLine(partial + s.slice(start, i));
        partial = "";
        start = i + 1;
      }
    }
    if (start < s.length && partial.length <= MAX_LINE_CHARS) {
      partial = (partial + s.slice(start)).slice(0, MAX_LINE_CHARS + 1);
    }
  };

  const startedMs = Date.now();
  let timedOut = false;
  let done = false;
  let softTimer = null;
  let hardTimer = null;

  const child = spawn("/bin/sh", ["-c", cmd], {
    cwd,
    env: acceptanceEnv(process.env),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const finish = (exitCode) => {
    if (done) return;
    done = true;
    clearTimeout(softTimer);
    clearTimeout(hardTimer);
    if (partial.length > 0) pushLine(partial);
    const durationSec = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
    process.stdout.write(JSON.stringify({ exitCode, timedOut, durationSec, tail: lines }));
  };

  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  softTimer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid, "SIGTERM");
    hardTimer = setTimeout(() => {
      killGroup(child.pid, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, KILL_GRACE_MS);
  }, timeoutMs);

  child.on("error", (err) => {
    pushLine(`không chạy được lệnh nghiệm thu: ${err.message}`);
    finish(127);
  });

  child.on("close", (code, signal) => {
    const exitCode = timedOut
      ? null
      : (code ?? (signal ? 128 + (SIGNALS[signal] ?? 1) : 1));
    finish(exitCode);
  });
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv.includes("--exec-child")) {
  execChild();
}
