/**
 * Ngân sách hạn mức: phần dự trữ, nhịp tuần, và dấu "worker vừa chết vì hạn mức".
 *
 * Vì sao (đo 07/12, Digital Project, 158 job Codex thật sự chạy): 22 job chết giữa
 * chừng vì hết hạn mức, không kèm handoff. Cổng cũ chỉ nhìn phần trăm còn lại lúc
 * bắn, từng job một: nó không nhớ một job vừa chết (5/22 job chết được bắn sau khi
 * job khác đã chết trong cùng cửa sổ 5 giờ), và không chia hạn mức tuần theo ngày.
 *
 * Mọi ngưỡng ở đây có số đo đi kèm; số đo đầy đủ nằm ở report thiết kế của dự án
 * (`plans/reports/agent-crew-phase-4-design-261207.md`).
 *
 * Phần tính là hàm thuần. Phần đọc/ghi file dấu không throw: không ghi được dấu
 * không phải lý do làm hỏng một job.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./state-file.mjs";

/**
 * Phần dự trữ của cửa sổ 5 giờ: đủ cho mỗi job đang chạy một lượt viết handoff.
 * Một lượt gọi model ăn trung vị 1 điểm, p90 2 điểm của cửa sổ 5 giờ (1.429 lượt
 * gọi); lượt viết handoff ước 3 lượt gọi → 6 điểm mỗi job. Các job dùng chung một
 * bể và cùng đọc một con số, nên dự trữ TĂNG theo số job chứ không chia.
 */
export const RESERVE_5H_MIN = 0.10;
export const RESERVE_5H_PER_JOB = 0.06;
/** Cửa sổ tuần: một lượt gọi ăn p90 1 điểm, lớn nhất 3 điểm. */
export const RESERVE_WEEK_MIN = 0.03;
export const RESERVE_WEEK_PER_JOB = 0.015;
/**
 * Một job ăn trung vị 3 điểm của cửa sổ tuần (53 job). Phần mỗi ngày của tuần nhỏ
 * hơn mức này thì một job lớn ăn hết phần của cả ngày: cổng từ chối job lớn.
 */
export const BIG_JOB_WEEK_POINTS = 0.03;
/**
 * Biên làm tròn khi so phần còn lại lúc đặt dấu với lần đọc mới: Codex báo
 * `used_percent` theo số nguyên, hai lần đọc cùng cửa sổ có thể lệch một điểm.
 */
export const RECOVERED_MARGIN = 0.01;
/** Dấu không rõ giờ hồi tự hết sau chừng này, để một lần đọc hỏng không khoá worker vô hạn. */
export const MARK_TTL_MS = 30 * 60_000;
/** Antigravity: nhóm model của job đang chạy xuống dưới mức này thì cảnh báo và đặt dấu (không cắt job). */
export const ANTI_LOW_FRACTION = 0.05;

const DAY_MS = 86_400_000;
const isoOrNull = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);

/** Phần dự trữ (0..1) của một cửa sổ khi có `jobs` job cùng tiêu nó; cửa sổ lạ thì 0. */
export function reserveFor(window, jobs = 1) {
  const n = Math.max(1, Number(jobs) || 1);
  if (window === "5h") return Math.max(RESERVE_5H_MIN, RESERVE_5H_PER_JOB * n);
  if (window === "tuần") return Math.max(RESERVE_WEEK_MIN, RESERVE_WEEK_PER_JOB * n);
  return 0;
}

/** Phần còn lại hiệu lực: cửa sổ đã qua giờ hồi thì đầy, dù con số đọc được còn cũ. */
const effective = (b, now) => (b.resetsAt && b.resetsAt <= now ? 1 : b.remaining);

/**
 * Cửa sổ thiếu nhất so với phần dự trữ của nó, hoặc null khi nhóm còn đủ.
 * Nhóm có credits (`overflow`) không bao giờ thiếu: hết hạn mức vẫn chạy, tiêu credits.
 * → `{ window, remaining, reserve, resetsAt }`
 */
export function belowReserve(group, { jobs = 1, now = new Date() } = {}) {
  if (!group || group.overflow) return null;
  let worst = null;
  for (const b of group.buckets ?? []) {
    const reserve = reserveFor(b.window, jobs);
    const remaining = effective(b, now);
    if (!(reserve > 0) || !(remaining < reserve)) continue;
    const gap = reserve - remaining;
    if (!worst || gap > worst.gap) worst = { window: b.window, remaining, reserve, resetsAt: b.resetsAt ?? null, gap };
  }
  if (!worst) return null;
  const { gap: _gap, ...low } = worst;
  return low;
}

/**
 * Nhịp tuần của một nhóm: còn bao nhiêu, mấy ngày nữa hồi, mỗi ngày được bao nhiêu.
 * Còn dưới một ngày thì tính là một ngày (không phóng đại phần mỗi ngày).
 * Nhóm không có cửa sổ tuần, không rõ giờ hồi hoặc đã qua giờ hồi → null.
 */
export function weeklyPace(group, { now = new Date() } = {}) {
  const b = (group?.buckets ?? []).find((x) => x.window === "tuần");
  if (!b || !b.resetsAt || b.resetsAt <= now) return null;
  const daysLeft = (b.resetsAt.getTime() - now.getTime()) / DAY_MS;
  return { remaining: b.remaining, resetsAt: b.resetsAt, daysLeft, perDay: b.remaining / Math.max(1, daysLeft) };
}

// --- file dấu ---------------------------------------------------------------

export function markerPath(workspace, worker) {
  return join(stateDir(workspace), `quota-exhausted-${worker}.json`);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/** Mọi dấu của một worker (kể cả đã hết hiệu lực); file hỏng hay thiếu → []. */
export function readMarks(workspace, worker) {
  const raw = readJson(markerPath(workspace, worker));
  return Array.isArray(raw?.entries) ? raw.entries.filter((e) => e && typeof e === "object") : [];
}

/** Dấu còn hiệu lực: chưa tới giờ hồi; không rõ giờ hồi thì trong MARK_TTL_MS kể từ lúc ghi. */
export function markIsLive(mark, now = new Date()) {
  const until = mark.resetsAt ? Date.parse(mark.resetsAt) : Date.parse(mark.at) + MARK_TTL_MS;
  return Number.isFinite(until) && now.getTime() < until;
}

/**
 * Dấu còn hiệu lực áp cho job tiêu các nhóm `groups` (tên nhóm). Dấu nhóm `*` áp
 * cho mọi job của worker (Codex: hết credit là của cả tài khoản).
 */
export function liveMark(marks, groups, now = new Date()) {
  const names = new Set(groups ?? []);
  return marks.find((m) => markIsLive(m, now) && (m.group === "*" || names.has(m.group))) ?? null;
}

/**
 * Ghi (hoặc thay) dấu của một nhóm. `low` là kết quả `belowReserve` hoặc null khi
 * không biết cửa sổ nào cạn. → dấu đã ghi, hoặc null khi không ghi được.
 */
export function writeMark(workspace, worker, { group = "*", reason, low = null, run = null, seq = null, detail = null, now = new Date() }) {
  const entry = {
    group,
    reason,
    at: now.toISOString(),
    window: low?.window ?? null,
    remaining: low ? Math.round(low.remaining * 1000) / 1000 : null,
    resetsAt: isoOrNull(low?.resetsAt),
    ...(run ? { run } : {}),
    ...(seq != null ? { seq: Number(seq) } : {}),
    ...(detail ? { detail: String(detail).slice(0, 200) } : {}),
  };
  try {
    const keep = readMarks(workspace, worker).filter((m) => m.group !== group && markIsLive(m, now));
    return writeJson(markerPath(workspace, worker), { worker, entries: [...keep, entry] }) ? entry : null;
  } catch {
    return null;
  }
}

/** Gỡ dấu của một nhóm (và mọi dấu đã hết hiệu lực); không còn dấu nào thì xoá file. */
export function clearMark(workspace, worker, group, now = new Date()) {
  try {
    const path = markerPath(workspace, worker);
    if (!existsSync(path)) return;
    const keep = readMarks(workspace, worker).filter((m) => m.group !== group && markIsLive(m, now));
    if (keep.length) writeJson(path, { worker, entries: keep });
    else rmSync(path, { force: true });
  } catch { /* dấu thừa chỉ làm cổng hỏi lại quota lần nữa */ }
}

/**
 * Cửa sổ mà dấu ghi đã hồi chưa, theo lần đọc quota mới của nhóm đó.
 *
 * Trong một cửa sổ, hạn mức chỉ đi xuống; nó chỉ lên lại khi cửa sổ hồi (hoặc
 * owner dùng lượt reset). Nên "đã hồi" = qua giờ hồi, giờ hồi đã sang cửa sổ mới,
 * hoặc phần còn lại cao hơn lúc đặt dấu. Sau khi gỡ, luật sàn lúc bắn vẫn xét
 * như thường. Không so với mức sàn ở đây: dấu dừng-vì-dự-trữ đặt lúc 2 job cùng
 * chạy (dự trữ 12%) sẽ bị gỡ ngay khi còn 1 job (sàn 10%) mà cửa sổ chưa hồi,
 * trái với "dấu đặt tới giờ hồi" của thiết kế.
 *
 * Dấu không ghi cửa sổ nào (chết mà không có số đọc dưới dự trữ) → hồi khi nhóm
 * không còn cửa sổ nào dưới phần dự trữ của một job.
 */
export function markRecovered(mark, group, now = new Date()) {
  if (!group) return false;
  if (group.overflow) return true;
  if (!mark.window) return !belowReserve(group, { jobs: 1, now });
  const b = (group.buckets ?? []).find((x) => x.window === mark.window);
  if (!b) return false;
  if (b.resetsAt && b.resetsAt <= now) return true;
  const markedReset = mark.resetsAt ? Date.parse(mark.resetsAt) : null;
  // Giờ hồi mới muộn hơn giờ hồi lúc đặt dấu quá 1 phút: cửa sổ cũ đã đóng, đây là cửa sổ mới.
  if (markedReset && b.resetsAt && b.resetsAt.getTime() > markedReset + 60_000) return true;
  if (!Number.isFinite(mark.remaining)) return !belowReserve(group, { jobs: 1, now });
  return b.remaining > mark.remaining + RECOVERED_MARGIN;
}

// --- nhịp trong ngày ---------------------------------------------------------

const localDay = (d) => d.toLocaleDateString("sv-SE");

/**
 * "Hôm nay đã dùng bao nhiêu của tuần": phần còn lại ở lần đọc đầu tiên trong ngày
 * trừ phần còn lại bây giờ. Mốc đầu ngày lưu ở `quota-pace-<worker>.json`, một mục
 * mỗi nhóm; sang ngày hoặc sang cửa sổ tuần mới thì đặt lại mốc.
 * → `{ usedToday, perDayAtStart }` hoặc null khi không lưu được mốc.
 */
export function noteDailyPace(workspace, worker, groupName, pace, now = new Date()) {
  if (!pace) return null;
  try {
    const path = join(stateDir(workspace), `quota-pace-${worker}.json`);
    const all = readJson(path) ?? {};
    const day = localDay(now);
    const reset = pace.resetsAt.toISOString();
    let base = all[groupName];
    // Giờ hồi của cùng một cửa sổ có thể xê dịch vài giây giữa hai lần đọc.
    const sameWindow = base && Math.abs(Date.parse(base.resetsAt) - pace.resetsAt.getTime()) < 60_000;
    if (!base || base.day !== day || !sameWindow) {
      base = { day, resetsAt: reset, remaining: pace.remaining, perDay: pace.perDay };
      all[groupName] = base;
      writeJson(path, all);
    }
    return { usedToday: Math.max(0, base.remaining - pace.remaining), perDayAtStart: base.perDay };
  } catch {
    return null;
  }
}
