/**
 * Canh hạn mức Codex khi job đang chạy, và ghi dấu khi job chết vì hạn mức.
 *
 * Vì sao (đo 07/12, Digital Project): 22 job Codex chết giữa chừng vì hết hạn mức,
 * không kèm handoff. Luồng `codex exec --json` không mang số hạn mức (0/40 file
 * stream có `rate_limits`); số đó nằm trong file phiên của chính job
 * (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<giờ>-<threadId>.jsonl`, sự kiện
 * `token_count`, trường `rate_limits.primary/secondary`). Đọc đuôi file trên đĩa
 * không tốn gì, còn bể hạn mức có lúc tụt 12 điểm mỗi phút khi 3 job cùng chạy,
 * nên đọc mỗi CODEX_WATCH_MS (20 giây).
 *
 * Cửa sổ 5 giờ hoặc tuần xuống dưới phần dự trữ (quota-budget.mjs, tính theo số
 * job Codex đang chạy trên workspace) thì gọi `onLow`: codex-run cắt lượt và chạy
 * lượt cứu handoff như khi hết giờ. Trước đó module này đã ghi `quotaStop` + một
 * dòng ghi chú vào sổ và đặt dấu tới giờ hồi, nên lát kế của chuỗi và mọi job mới
 * bị cổng của `crew run` từ chối trước giờ đó.
 *
 * Không canh (và nói một lần) khi không thấy file phiên hoặc file đổi hình. Tài
 * khoản có credits không bị dừng. `CREW_QUOTA_CHECK=off` tắt phần canh, không tắt
 * phần ghi dấu khi job chết vì hạn mức (đó là sự thật đã xảy ra, không phải cổng).
 *
 * Không throw: canh hỏng thì job chạy như trước khi có module này.
 */
import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendNote, readManifest, updateJob } from "../crew-manifest.mjs";
import { busyJobs, jobKey } from "./concurrent-jobs-gate.mjs";
import { QUOTA_ERROR } from "./codex-failure.mjs";
import { belowReserve, writeMark } from "./quota-budget.mjs";
import { normalizeCodexQuota } from "./worker-quota-readers.mjs";
import { formatReset } from "./worker-quota-verdict.mjs";

export const CODEX_WATCH_MS = 20_000;
/** Đọc chừng này byte cuối file phiên: một sự kiện token_count nằm trong vài lượt gọi cuối. */
const TAIL_BYTES = 256 * 1024;
/** File phiên của thread được nối có thể nằm ở ngày cũ; quét chừng này thư mục ngày gần nhất. */
const MAX_DAY_DIRS = 45;
/** Không thấy file phiên sau chừng này lượt đọc thì ghi một dòng và thôi tìm. */
const FIND_TRIES = 6;

const pct = (x) => `${Math.round(x * 100)}%`;
const dirsDesc = (dir) => {
  try {
    return readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort((a, b) => Number(b) - Number(a));
  } catch {
    return [];
  }
};

/** File phiên của `threadId` trong `$CODEX_HOME/sessions`, ngày mới nhất trước; không thấy → null. */
export function findRollout(threadId, { home = process.env.CODEX_HOME || join(homedir(), ".codex") } = {}) {
  if (!threadId) return null;
  const root = join(home, "sessions");
  let seen = 0;
  for (const y of dirsDesc(root)) {
    for (const m of dirsDesc(join(root, y))) {
      for (const d of dirsDesc(join(root, y, m))) {
        if ((seen += 1) > MAX_DAY_DIRS) return null;
        const dir = join(root, y, m, d);
        let names = [];
        try { names = readdirSync(dir); } catch { continue; }
        const hit = names.find((n) => n.startsWith("rollout-") && n.endsWith(`-${threadId}.jsonl`));
        if (hit) return join(dir, hit);
      }
    }
  }
  return null;
}

/** `rate_limits` của file phiên (snake_case) → một nhóm theo hình chung của worker-quota-readers. */
export function rolloutGroup(rl) {
  if (!rl || typeof rl !== "object") return null;
  const bucket = (b) => (b && Number.isFinite(b.used_percent)
    ? { usedPercent: b.used_percent, windowDurationMins: b.window_minutes, resetsAt: b.resets_at }
    : null);
  const q = normalizeCodexQuota({
    rateLimits: {
      limitId: rl.limit_id ?? null, limitName: rl.limit_name ?? null,
      primary: bucket(rl.primary), secondary: bucket(rl.secondary),
      credits: { hasCredits: rl.credits?.has_credits === true, unlimited: rl.credits?.unlimited === true },
      spendControlReached: rl.spend_control_reached === true, rateLimitReachedType: rl.rate_limit_reached_type ?? null,
    },
  });
  const g = q.ok ? q.groups[0] : null;
  return g?.buckets.length ? g : null;
}

/**
 * Số hạn mức mới nhất trong đuôi file phiên → `{ group, at }`; file có
 * `token_count` mà không có `rate_limits` đọc được → `{ group: null, reshaped: true }`;
 * chưa có sự kiện nào / không đọc được → null.
 */
export function readRolloutLimits(path) {
  let text;
  try {
    const size = statSync(path).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const fd = openSync(path, "r");
    try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
    text = buf.toString("utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  let sawTokenCount = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].includes("token_count")) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; } // dòng đầu của đuôi có thể bị cắt
    if (e?.payload?.type !== "token_count") continue;
    sawTokenCount = true;
    const group = rolloutGroup(e.payload.rate_limits);
    if (group) return { group, at: e.timestamp ?? null };
  }
  return sawTokenCount ? { group: null, reshaped: true } : null;
}

/** Job Codex đang chạy trên workspace, kể cả job này. */
function jobsNow(workspace, key) {
  try {
    return busyJobs(workspace, "codex", { self: key }).length + 1;
  } catch {
    return 1;
  }
}

/**
 * Bắt đầu canh một job. `threadId()` trả thread hiện tại (null tới khi có
 * `thread.started`). `options.quotaWatch` cho test: `{ intervalMs, home, env }`.
 * → `{ stop(streamError) }`: dừng canh; `streamError` khớp QUOTA_ERROR thì đặt dấu "chết vì hạn mức".
 */
export function watchCodexQuota({ options = {}, workspace, threadId, stream = null, onLow = () => {} }) {
  const cfg = options.quotaWatch ?? {};
  const env = cfg.env ?? process.env;
  const home = cfg.home ?? env.CODEX_HOME ?? join(homedir(), ".codex");
  const manifest = options.manifest && options.job ? options.manifest : null;
  const seq = manifest ? Number(options.job) : null;
  const key = manifest ? jobKey(manifest, seq) : null;
  const note = (line) => { try { stream?.note(line); } catch { /* sidecar chỉ để đọc lại */ } };
  let run = null;
  try { if (manifest) run = readManifest(manifest).runId ?? null; } catch { /* sổ không đọc được: dấu không ghi run */ }
  // Lượt bắn lại của cùng job: `quotaStop` của lượt trước không thuộc lượt này.
  if (manifest) try { updateJob(manifest, seq, { quotaStop: undefined }); } catch { /* bookkeeping */ }

  let path = null;
  let tries = 0;
  let gaveUp = false;
  let warnedShape = false;
  let last = null;
  let fired = false;
  const tick = () => {
    if (fired || gaveUp) return;
    const id = threadId();
    if (!id) return;
    if (!path) {
      path = findRollout(id, { home });
      if (!path) {
        tries += 1;
        if (tries >= FIND_TRIES) {
          gaveUp = true;
          note(`không thấy file phiên Codex của thread ${id} trong ${join(home, "sessions")} — không canh hạn mức giữa job`);
        }
        return;
      }
    }
    const r = readRolloutLimits(path);
    if (r?.reshaped && !warnedShape) {
      warnedShape = true;
      note("file phiên Codex có token_count nhưng không đọc được rate_limits (đổi hình?) — không canh hạn mức giữa job");
    }
    if (!r?.group) return;
    last = r.group;
    const jobs = jobsNow(workspace, key);
    const low = belowReserve(r.group, { jobs });
    if (!low) return;
    fired = true;
    const reason = `hạn mức Codex ${low.window} còn ${pct(low.remaining)} < dự trữ ${pct(low.reserve)} cho ${jobs} job — dừng, viết handoff`;
    const quotaStop = {
      window: low.window, remaining: Math.round(low.remaining * 1000) / 1000, reserve: Math.round(low.reserve * 1000) / 1000,
      jobs, resetsAt: low.resetsAt ? low.resetsAt.toISOString() : null, at: new Date().toISOString(),
    };
    writeMark(workspace, "codex", { reason: "reserve", low, run, seq, detail: reason });
    if (manifest) {
      try {
        updateJob(manifest, seq, { quotaStop });
        appendNote(manifest, seq, `dừng vì hạn mức: ${low.window} còn ${pct(low.remaining)} < dự trữ ${pct(low.reserve)} (${jobs} job), giờ hồi ${formatReset(low.resetsAt)}; job mới và lát kế bị chặn tới giờ đó`);
      } catch { /* sổ bận: dấu đã ghi, codex-run vẫn ghi killedFor */ }
    }
    note(reason);
    try { onLow({ ...quotaStop, reason, why: `hạn mức Codex sắp cạn (${low.window} còn ${pct(low.remaining)})` }); } catch { /* codex-run tự lo phần cắt */ }
  };
  const off = env.CREW_QUOTA_CHECK === "off";
  const timer = off ? null : setInterval(tick, cfg.intervalMs ?? CODEX_WATCH_MS);
  timer?.unref?.();

  return {
    stop(streamError = null) {
      if (timer) clearInterval(timer);
      if (fired || !streamError || !QUOTA_ERROR.test(streamError)) return;
      // Chết vì hạn mức: giờ hồi lấy từ số đọc cuối cùng, chưa có thì đọc file phiên một lần.
      if (!last) {
        const p = path ?? findRollout(threadId(), { home });
        last = p ? readRolloutLimits(p)?.group ?? null : null;
      }
      const low = last ? belowReserve(last, { jobs: 1 }) : null;
      writeMark(workspace, "codex", { reason: "exhausted", low, run, seq, detail: streamError });
    },
  };
}
