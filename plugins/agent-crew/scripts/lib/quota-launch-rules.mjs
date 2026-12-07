/**
 * Luật hạn mức lúc bắn, thêm vào phép phán của worker-quota-verdict.mjs:
 *
 *   1. Dấu "vừa chết / vừa dừng vì hạn mức" (quota-budget.mjs) còn hiệu lực cho
 *      nhóm của job: đọc được quota và cửa sổ đã hồi thì gỡ dấu, xét tiếp; không
 *      đọc được, hoặc chưa hồi, thì từ chối kèm giờ hồi.
 *   2. Sàn lúc bắn (Codex): cửa sổ 5 giờ hoặc tuần còn dưới phần dự trữ tính cho
 *      (số job đang chạy + 1) thì từ chối. Bắn vào lúc đó thì job bị dừng ngay ở
 *      lần đọc đầu, tốn một lượt gọi mà không làm được gì.
 *   3. Nhịp tuần (Codex): job lớn bị từ chối khi phần mỗi ngày của tuần nhỏ hơn
 *      mức một job ăn (3 điểm). Lần đọc nào cũng ghi mốc đầu ngày cho `crew quota`.
 *
 * Tài khoản có credits (`overflow`) không bị sàn và nhịp chặn: hết hạn mức vẫn
 * chạy, tiêu credits. Antigravity chỉ chịu luật 1: số dự trữ và 3 điểm đo trên job
 * Codex, chưa có số đo cho Anti.
 *
 * Mọi câu từ chối đều nói sổ không đổi và đường vượt (`--quota-check off`).
 */
import {
  BIG_JOB_WEEK_POINTS, belowReserve, clearMark, markIsLive, markRecovered, noteDailyPace, readMarks, weeklyPace,
} from "./quota-budget.mjs";
import { QUOTA_EXIT, describeGroup, formatReset, relevantGroups } from "./worker-quota-verdict.mjs";

const NAMES = { codex: "Codex", antigravity: "Anti" };
const pct = (x) => `${Math.round(x * 100)}%`;
/** 2.8 → "2,8": điểm phần trăm, một chữ số lẻ. */
export const points = (x) => (Math.round(x * 1000) / 10).toFixed(1).replace(".", ",");
const TAIL = "\n  Sổ không đổi, job vẫn pending: bắn lại sau giờ hồi, đổi worker, hoặc thêm --quota-check off nếu chắc chắn.";

function markLine(m, now) {
  const why = m.reason === "exhausted" ? "chết vì hết hạn mức" : m.reason === "reserve" ? "dừng vì hạn mức xuống dưới dự trữ" : "báo hạn mức thấp";
  const where = m.run ? ` (${m.run}${m.seq != null ? `#${m.seq}` : ""})` : m.seq != null ? ` (job ${m.seq})` : "";
  const window = m.window ? `, ${m.window} còn ${pct(m.remaining ?? 0)}` : "";
  const until = m.resetsAt ? `hồi ${formatReset(new Date(m.resetsAt), now)}` : `dấu tự hết ${formatReset(new Date(Date.parse(m.at) + 30 * 60_000), now)}`;
  return `job vừa ${why} lúc ${formatReset(new Date(m.at), now)}${where}${window} — ${until}`;
}

/** Một dòng nhịp tuần cho `crew quota` và câu từ chối. `today` là kết quả noteDailyPace (có thể null). */
export function describePace(pace, today) {
  const days = (Math.round(pace.daysLeft * 10) / 10).toFixed(1).replace(".", ",");
  let line = `nhịp tuần: còn ${pct(pace.remaining)}, ${days} ngày nữa hồi → mỗi ngày ${points(pace.perDay)} điểm`;
  if (today) {
    line += `; hôm nay đã dùng ${points(today.usedToday)} điểm`;
    if (today.usedToday > today.perDayAtStart) line += " — VƯỢT phần của ngày";
  }
  return line;
}

/**
 * → `{ refuse: QUOTA_EXIT | null, message }`. `busy` là số job đang chiếm chỗ của
 * worker (trừ job này). Đọc/ghi file dấu và mốc nhịp trong `stateDir` của workspace.
 */
export function launchQuotaRules({ workspace, worker, quota, model, bigJob = false, busy = 0, now = new Date() }) {
  const name = NAMES[worker] ?? worker;
  const notes = [];
  const sel = quota?.ok ? relevantGroups(quota, model) : null;
  const names = new Set(sel?.groups.map((g) => g.name) ?? []);

  // 1. Dấu. Không đọc được quota thì không biết job tiêu nhóm nào: mọi dấu còn sống của worker đều chặn.
  for (const m of readMarks(workspace, worker)) {
    if (!markIsLive(m, now)) continue;
    if (sel && m.group !== "*" && !names.has(m.group)) continue;
    const groups = sel ? (m.group === "*" ? sel.groups : sel.groups.filter((g) => g.name === m.group)) : [];
    if (groups.length && groups.every((g) => markRecovered(m, g, now))) {
      clearMark(workspace, worker, m.group, now);
      notes.push(`crew run: gỡ dấu hạn mức ${name} (${m.group === "*" ? "mọi nhóm" : m.group}): cửa sổ đã hồi`);
      continue;
    }
    const read = sel ? `\n  ${groups.map((g) => describeGroup(g, now)).join("\n  ")}` : `\n  Không đọc được quota ${name} (${quota?.error ?? "?"}) để biết đã hồi chưa.`;
    return { refuse: QUOTA_EXIT, message: [...notes, `crew run: CHƯA BẮN — ${name}: ${markLine(m, now)}.${read}${TAIL}`].join("\n") };
  }
  if (!sel || worker !== "codex") return { refuse: null, message: notes.join("\n") || null };

  // 2. Sàn lúc bắn: phần dự trữ cho mọi job đang chạy cộng job này.
  const jobs = busy + 1;
  const lows = sel.groups.map((g) => ({ g, low: belowReserve(g, { jobs, now }) })).filter((x) => x.low);
  if (lows.length && (sel.known || lows.length === sel.groups.length)) {
    const rows = lows.map(({ g, low }) => `${g.name}: ${low.window} còn ${pct(low.remaining)} < dự trữ ${pct(low.reserve)} cho ${jobs} job (hồi ${formatReset(low.resetsAt, now)})`);
    return {
      refuse: QUOTA_EXIT,
      message: [...notes, `crew run: CHƯA BẮN — ${name} còn dưới phần dự trữ (mỗi job đang chạy cần chỗ cho một lượt viết handoff):\n  ${rows.join("\n  ")}${TAIL}`].join("\n"),
    };
  }

  // 3. Nhịp tuần. Ghi mốc đầu ngày cho mọi nhóm của job, chặn job lớn khi phần mỗi ngày quá nhỏ.
  for (const g of sel.groups) {
    const pace = weeklyPace(g, { now });
    if (!pace) continue;
    const today = noteDailyPace(workspace, worker, g.name, pace, now);
    if (bigJob && !g.overflow && pace.perDay < BIG_JOB_WEEK_POINTS) {
      return {
        refuse: QUOTA_EXIT,
        message: [...notes, `crew run: CHƯA BẮN — job lớn (chain/effort cao) mà ${name} ${g.name} chỉ còn ${points(pace.perDay)} điểm tuần mỗi ngày`
          + ` (< ${points(BIG_JOB_WEEK_POINTS)}, mức một job ăn):\n  ${describePace(pace, today)}`
          + "\n  Chẻ việc nhỏ hơn, hạ effort, hoặc giao worker khác." + TAIL].join("\n"),
      };
    }
  }
  return { refuse: null, message: notes.join("\n") || null };
}
