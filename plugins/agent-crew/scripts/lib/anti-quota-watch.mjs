/**
 * Canh hạn mức Antigravity khi job headless đang chạy: chỉ cảnh báo và đặt dấu,
 * KHÔNG cắt job. Và đặt dấu khi job chết vì hạn mức.
 *
 * Vì sao không cắt (07/12): `agy -p` nhận brief một lần lúc khởi động, không có
 * kênh nào gửi thêm lời nhắn. Cắt `agy` giữa chừng thì nó không in
 * `conversation_id` (anti-run.mjs, nhánh `killedByCrew`), nên không có phiên nào
 * để nối và viết handoff: cắt chỉ đổi "có thể chết" thành "chắc chắn mất".
 *
 * Mỗi ANTI_WATCH_MS (3 phút) đọc quota qua bộ đọc của `crew quota` (`agy -p /quota`,
 * không tốn token, chỉ đọc số, không đụng token hay credential của agy). Nhóm model
 * của job xuống dưới ANTI_LOW_FRACTION (5%) thì: một dòng stderr, một ghi chú trong
 * sổ, và dấu cho nhóm đó tới giờ hồi, để không job mới nào bắn vào nhóm đó. Job đang
 * chạy chạy tiếp.
 *
 * Không throw. Đọc quota hỏng thì im lặng (test chạy fake agy không có /quota).
 */
import { appendNote, readManifest } from "../crew-manifest.mjs";
import { QUOTA_ERROR } from "./codex-failure.mjs";
import { ANTI_LOW_FRACTION, belowReserve, writeMark } from "./quota-budget.mjs";
import { readAntiQuota } from "./worker-quota-readers.mjs";
import { formatReset, relevantGroups } from "./worker-quota-verdict.mjs";

export const ANTI_WATCH_MS = 3 * 60_000;

const pct = (x) => `${Math.round(x * 100)}%`;

/** Cửa sổ còn ít nhất của nhóm (qua giờ hồi coi như đầy) → `{ window, remaining, resetsAt }`. */
function lowestBucket(g, now = new Date()) {
  let low = null;
  for (const b of g.buckets ?? []) {
    const remaining = b.resetsAt && b.resetsAt <= now ? 1 : b.remaining;
    if (!low || remaining < low.remaining) low = { window: b.window, remaining, resetsAt: b.resetsAt ?? null };
  }
  return low;
}

/**
 * Bắt đầu canh. `opts` (test): `{ intervalMs, read, env, log }`.
 * → `{ stop(failure) }`: dừng canh; `failure` (runtimeDetail của job) khớp QUOTA_ERROR
 * thì đặt dấu "chết vì hạn mức" cho nhóm của job.
 */
export function watchAntiQuota({ workspace, model = null, manifestPath = null, seq = null, intervalMs = ANTI_WATCH_MS, read = readAntiQuota, env = process.env, log = (l) => process.stderr.write(`${l}\n`) } = {}) {
  let run = null;
  let jobModel = model;
  try {
    if (manifestPath) {
      const m = readManifest(manifestPath);
      run = m.runId ?? null;
      // Job --resume không mang --model: lấy model trong sổ để biết nhóm quota.
      jobModel ??= m.jobs.find((j) => j.seq === Number(seq))?.model ?? null;
    }
  } catch { /* sổ không đọc được: canh theo mọi nhóm */ }
  let last = null;
  let busy = false;
  const warned = new Set();
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const q = await read();
      if (!q?.ok) return;
      last = q;
      const { groups, known } = relevantGroups(q, jobModel);
      if (!known) return; // không biết job tiêu nhóm nào thì không đặt dấu cho nhóm của job khác
      for (const g of groups) {
        const low = lowestBucket(g);
        if (!low || !(low.remaining < ANTI_LOW_FRACTION) || warned.has(g.name)) continue;
        warned.add(g.name);
        const line = `hạn mức Anti ${g.name} ${low.window} còn ${pct(low.remaining)} < ${pct(ANTI_LOW_FRACTION)} — job chạy tiếp (Anti không dừng có handoff được), job mới vào nhóm này bị chặn tới ${formatReset(low.resetsAt)}`;
        writeMark(workspace, "antigravity", { group: g.name, reason: "low", low, run, seq, detail: line });
        if (manifestPath && seq != null) try { appendNote(manifestPath, Number(seq), line); } catch { /* sổ bận */ }
        log(`anti-run: ${line}`);
      }
    } catch { /* đọc hỏng: lần sau đọc lại */ } finally {
      busy = false;
    }
  };
  const off = env.CREW_QUOTA_CHECK === "off";
  const timer = off ? null : setInterval(tick, intervalMs);
  timer?.unref?.();

  return {
    async stop(failure = null) {
      if (timer) clearInterval(timer);
      if (!failure || !QUOTA_ERROR.test(failure)) return;
      try {
        const q = last ?? await read();
        const sel = q?.ok ? relevantGroups(q, jobModel) : null;
        if (!sel?.known) {
          writeMark(workspace, "antigravity", { group: "*", reason: "exhausted", run, seq, detail: failure });
          return;
        }
        for (const g of sel.groups) writeMark(workspace, "antigravity", { group: g.name, reason: "exhausted", low: belowReserve(g, { jobs: 1 }), run, seq, detail: failure });
      } catch { /* dấu là thêm; job đã được ghi failed ở chỗ khác */ }
    },
  };
}
