/**
 * `crew quota` và cổng quota của `crew run`.
 *
 * `crew quota [--worker anti|codex]`: in quota còn lại của từng worker, không tốn
 * token (cách đọc ở lib/worker-quota-readers.mjs).
 *
 * Cổng: `crew run anti|codex ...` đọc quota của đúng worker, đúng nhóm model của
 * job, trước khi gọi adapter. Cạn → exit 5, adapter không chạy, sổ không đổi, job
 * vẫn `pending`. Thấp hoặc không đọc được → cảnh báo trên stderr rồi bắn như
 * thường. Sau đó (07/12): dấu "vừa chết vì hạn mức", sàn dự trữ và nhịp tuần
 * (lib/quota-launch-rules.mjs, exit 5), rồi số job cùng lúc trên cả workspace
 * (lib/concurrent-jobs-gate.mjs, exit 6). Tắt mọi thứ cho một lệnh bằng
 * `--quota-check off`, cho cả máy/test bằng `CREW_QUOTA_CHECK=off`; lệnh tắt thì
 * bộ canh hạn mức giữa job của adapter cũng tắt (bin/crew.mjs chuyển env xuống).
 */
import { resolve } from "node:path";
import { readManifest } from "../crew-manifest.mjs";
import { CONCURRENCY_EXIT, DEFAULT_MAX_CONCURRENT, busyJobs, claimLaunch, concurrencyMessage, jobKey } from "../lib/concurrent-jobs-gate.mjs";
import { loadCrewConfig } from "../lib/crew-config.mjs";
import { noteDailyPace, weeklyPace } from "../lib/quota-budget.mjs";
import { describePace, launchQuotaRules } from "../lib/quota-launch-rules.mjs";
import { readAntiQuota, readCodexQuota } from "../lib/worker-quota-readers.mjs";
import { QUOTA_EXIT, describeGroup, quotaVerdict } from "../lib/worker-quota-verdict.mjs";
import { CliError, parseFlags, workspaceRoot } from "./run-commands.mjs";

const WORKERS = { anti: "antigravity", antigravity: "antigravity", codex: "codex" };
const READERS = { antigravity: readAntiQuota, codex: readCodexQuota };

const flagValue = (argv, name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** Bỏ `--quota-check <v>` khỏi argv (adapter từ chối cờ lạ); trả giá trị của nó. */
export function takeQuotaFlag(argv) {
  const i = argv.indexOf("--quota-check");
  if (i < 0) return { argv, value: undefined };
  const value = argv[i + 1];
  if (value !== "on" && value !== "off") throw new CliError(`--quota-check nhận on|off, nhận "${value ?? ""}"`);
  return { argv: [...argv.slice(0, i), ...argv.slice(i + 2)], value };
}

/**
 * Model mà job sẽ chạy: `--model` trên lệnh (sau khi expandRunArgs đã lấy từ sổ),
 * không có thì model ghi trong sổ (job Anti `--resume` không mang `--model`).
 */
export function runModel(argv, { cwd }) {
  const model = flagValue(argv, "model");
  if (model) return model;
  const mp = flagValue(argv, "manifest");
  const seq = flagValue(argv, "job");
  if (!mp || !seq) return null;
  try {
    return readManifest(resolve(cwd, mp)).jobs.find((j) => String(j.seq) === String(seq))?.model ?? null;
  } catch {
    return null;
  }
}

/** Job lớn: chuỗi lát (cờ --chain, hoặc sổ ghi job đang chạy chuỗi), hoặc effort high/xhigh/max/ultra. */
export function isBigJob(argv, { cwd }) {
  if (argv.includes("--chain")) return true;
  // Lát của --chain tới đây không mang cờ --chain; sổ ghi `chainStartedAt` cho job đó.
  let job = null;
  const mp = flagValue(argv, "manifest");
  const seq = flagValue(argv, "job");
  try {
    if (mp && seq) job = readManifest(resolve(cwd, mp)).jobs.find((j) => String(j.seq) === String(seq)) ?? null;
  } catch { /* không đọc được sổ: coi như job thường */ }
  if (job?.chainStartedAt) return true;
  return /^(high|xhigh|max|ultra)$/.test(String(flagValue(argv, "effort") ?? job?.effort ?? ""));
}

/**
 * Job mà lệnh `crew run` sắp bắn: workspace (sổ ghi, không thì `--workspace`,
 * không thì gốc git của cwd), khoá job, và job trong sổ (null khi không có sổ).
 */
export function launchJob(argv, { cwd }) {
  const mp = flagValue(argv, "manifest");
  const seq = flagValue(argv, "job");
  let m = null;
  let job = null;
  try {
    if (mp && seq) {
      m = readManifest(resolve(cwd, mp));
      job = m.jobs.find((j) => String(j.seq) === String(seq)) ?? null;
    }
  } catch { /* sổ không đọc được: adapter sẽ báo lỗi của nó */ }
  const ws = flagValue(argv, "workspace");
  const workspace = m?.workspace ?? (ws ? resolve(cwd, ws) : workspaceRoot(cwd));
  const key = job ? jobKey(resolve(cwd, mp), job.seq) : null;
  return { workspace, job, key, label: job ? `${m.runId ?? "?"}#${job.seq}` : null };
}

function maxConcurrentFor(workspace, worker) {
  try {
    return loadCrewConfig(workspace).maxConcurrent[worker];
  } catch {
    return DEFAULT_MAX_CONCURRENT[worker]; // config hỏng: adapter sẽ báo, cổng dùng mặc định
  }
}

/**
 * Cổng của `crew run`. Trả `{ argv, refuse, off, release }`: argv đã bỏ
 * `--quota-check`, `refuse` là exit code khi phải dừng (null = bắn tiếp), `off`
 * khi lệnh tắt cổng, `release` trả vé bắn sau khi adapter xong.
 */
export async function quotaGate(workerArg, argv, { cwd, env = process.env, readers = READERS, now } = {}) {
  let rest;
  let value;
  try {
    ({ argv: rest, value } = takeQuotaFlag(argv));
  } catch (err) {
    process.stderr.write(`crew run: ${err.message}\n`);
    return { argv, refuse: 2 };
  }
  if (value === "off" || (value === undefined && env.CREW_QUOTA_CHECK === "off")) return { argv: rest, refuse: null, off: true };
  const worker = WORKERS[workerArg];
  if (!worker) return { argv: rest, refuse: null };
  const quota = await readers[worker]();
  const model = runModel(rest, { cwd });
  const bigJob = isBigJob(rest, { cwd });
  const v = quotaVerdict(quota, { model, now, bigJob });
  if (v.message) process.stderr.write(`${v.message}\n`);
  if (v.level === "empty") return { argv: rest, refuse: QUOTA_EXIT };

  const at = now ?? new Date();
  const { workspace, job, key, label } = launchJob(rest, { cwd });
  const busy = busyJobs(workspace, worker, { self: key, now: at.getTime() });
  const rules = launchQuotaRules({ workspace, worker, quota, model, bigJob, busy: busy.length, now: at });
  if (rules.message) process.stderr.write(`${rules.message}\n`);
  if (rules.refuse !== null) return { argv: rest, refuse: rules.refuse };

  // Lát thứ hai trở đi của --chain: chuỗi đã được nhận từ lát đầu.
  const max = maxConcurrentFor(workspace, worker);
  const claim = claimLaunch(workspace, worker, { self: key, label, max, exempt: job?.chainOf != null, now: at.getTime() });
  if (!claim.ok) {
    process.stderr.write(`${concurrencyMessage(worker, max, claim.busy)}\n`);
    return { argv: rest, refuse: CONCURRENCY_EXIT };
  }
  return { argv: rest, refuse: null, release: claim.release };
}

export async function quota(argv, { cwd = null, readers = READERS, now = new Date() } = {}) {
  let flags;
  try {
    ({ flags } = parseFlags(argv, ["worker"]));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  const only = flags.worker === undefined ? null : WORKERS[flags.worker];
  if (flags.worker !== undefined && !only) {
    process.stderr.write(`--worker phải là anti|codex, nhận "${flags.worker}"\n`);
    return 2;
  }
  const order = only ? [only] : ["codex", "antigravity"];
  const results = await Promise.all(order.map((w) => readers[w]()));
  const label = { codex: "codex", antigravity: "anti" };
  const out = [`crew quota (đọc lúc ${now.toTimeString().slice(0, 5)}, không tốn token)`];
  for (const q of results) {
    const head = `  ${label[q.worker].padEnd(6)}`;
    if (!q.ok) {
      out.push(`${head}không đọc được: ${q.error}`);
      continue;
    }
    // Mốc "hôm nay đã dùng" lưu trong stateDir của workspace; không có cwd (gọi từ test) thì chỉ in nhịp.
    let ws = null;
    try { ws = cwd ? workspaceRoot(cwd) : null; } catch { ws = null; }
    q.groups.forEach((g, i) => {
      out.push(`${i ? " ".repeat(head.length) : head}${describeGroup(g, now)}`);
      const pace = weeklyPace(g, { now });
      if (pace) out.push(`${" ".repeat(head.length + 2)}${describePace(pace, ws ? noteDailyPace(ws, q.worker, g.name, pace, now) : null)}`);
    });
    if (q.resetCredits > 0) out.push(`${" ".repeat(head.length)}${q.resetCredits} lượt reset miễn phí chưa dùng (bấm trong app/CLI Codex)`);
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return results.some((q) => q.ok) ? 0 : 1;
}
