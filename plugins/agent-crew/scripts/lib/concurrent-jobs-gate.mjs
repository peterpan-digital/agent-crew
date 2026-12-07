/**
 * Số job cùng lúc của một worker trên cả workspace, và "vé bắn" chặn đua lúc bắn.
 *
 * Vì sao (đo 07/12, Digital Project, 158 job Codex thật sự chạy): tỉ lệ job chết vì
 * hết hạn mức là 11% khi chạy một mình, 13% khi 2 job cùng chạy, 21% khi 3, 33% khi
 * 4 và 67% từ 5 job. Sáng 02/12 tám job Codex bắn trong 7 phút đều chết. Trần cũ
 * (`MAX_PARALLEL` trong `claimRunSlot`) chỉ đếm trong một sổ.
 *
 * Mặc định Codex 2, Antigravity 3 (3 là trần mỗi sổ đang có; job Anti chết vì hạn
 * mức chỉ 5/107). Khoá `maxConcurrent` trong `crew.config.json` ghi đè; 0 là không
 * giới hạn.
 *
 * Đếm job `running` của worker trong mọi sổ của workspace, bỏ job đã quá
 * `timeout + 10 phút` (cùng ngưỡng nhả slot của `claimRunSlot`). Ba lệnh `crew run`
 * gõ cùng một giây đều thấy "chưa ai chạy", nên cổng phát một vé có khoá, sống
 * TICKET_TTL_MS, và đếm cả vé. Vé của job đã `running` không tính hai lần.
 *
 * Không throw ra ngoài: không đọc được sổ hay không lấy được khoá thì đếm phần đọc
 * được và cho bắn. Chặn nhầm một job tốn hơn để nó chạy như trước đây.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readManifest } from "../crew-manifest.mjs";
import { listRuns, loadLayout } from "./crew-layout.mjs";
import { stateDir } from "./state-file.mjs";

export const DEFAULT_MAX_CONCURRENT = Object.freeze({ codex: 2, antigravity: 3 });
/** Exit của `crew run` khi đủ số job cùng lúc. Sổ không đổi, job vẫn `pending`. */
export const CONCURRENCY_EXIT = 6;
/** Vé sống chừng này: đủ cho adapter claim slot (ghi `running`) sau khi cổng cho bắn. */
export const TICKET_TTL_MS = 90_000;
/** Trùng `SLOT_STALE_GRACE_MS`/`SLOT_FALLBACK_SPAN_MS` của crew-manifest (không export ở đó). */
const STALE_GRACE_MS = 10 * 60_000;
const FALLBACK_SPAN_MS = 35 * 60_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 15_000;
const LOCK_POLL_MS = 15;

/** Giá trị khoá `maxConcurrent` → `{ codex, antigravity }`; `fail(msg)` ném lỗi config. */
export function normalizeMaxConcurrent(value, fail) {
  if (value === undefined || value === null) return DEFAULT_MAX_CONCURRENT;
  if (typeof value !== "object" || Array.isArray(value)) fail("maxConcurrent phải là { codex, antigravity }");
  const extra = Object.keys(value).filter((k) => !(k in DEFAULT_MAX_CONCURRENT));
  if (extra.length) fail(`maxConcurrent: khoá lạ ${extra.join(", ")} (nhận: codex, antigravity)`);
  const out = { ...DEFAULT_MAX_CONCURRENT };
  for (const [k, v] of Object.entries(value)) {
    if (!Number.isInteger(v) || v < 0) fail(`maxConcurrent.${k} phải là số nguyên ≥ 0 (0 = không giới hạn), nhận ${JSON.stringify(v)}`);
    out[k] = v;
  }
  return Object.freeze(out);
}

export const jobKey = (manifestPath, seq) => `${resolve(manifestPath)}#${Number(seq)}`;

/** Job `running` còn sống của `worker` trong mọi sổ của workspace. */
export function runningJobs(workspace, worker, { now = Date.now() } = {}) {
  let layout;
  try {
    layout = loadLayout(workspace);
  } catch {
    return [];
  }
  const out = [];
  let runs = [];
  try { runs = listRuns(workspace, layout); } catch { /* cây task đọc hỏng: không có gì để đếm */ }
  for (const r of runs) {
    const mp = join(r.dir, "manifest.json");
    let m;
    try { m = readManifest(mp); } catch { continue; } // sổ hỏng không được chặn job lành
    for (const j of m.jobs ?? []) {
      if (j.worker !== worker || j.status !== "running") continue;
      const started = Date.parse(j.startedAt);
      if (Number.isFinite(started) && now - started >= (j.timeoutMs ?? FALLBACK_SPAN_MS) + STALE_GRACE_MS) continue;
      out.push({ key: jobKey(mp, j.seq), label: `${m.runId ?? r.rel}#${j.seq}`, title: j.title ?? "", startedAt: j.startedAt ?? null });
    }
  }
  return out;
}

const ticketPath = (workspace, worker) => join(stateDir(workspace), `launch-tickets-${worker}.json`);

function readTickets(path, now) {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return (Array.isArray(raw?.tickets) ? raw.tickets : []).filter((t) => t?.key && now - Date.parse(t.at) < TICKET_TTL_MS);
  } catch {
    return [];
  }
}

function writeTickets(path, tickets) {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ tickets }, null, 2)}\n`);
    renameSync(tmp, path);
  } catch { /* vé chỉ để chặn đua; ghi hỏng thì lần sau đếm thiếu một vé */ }
}

/** Khoá mkdir như crew-manifest. Không lấy được trong LOCK_WAIT_MS thì chạy không khoá. */
function withLock(path, fn) {
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  try { mkdirSync(join(path, ".."), { recursive: true }); } catch { /* fn tự xử thư mục thiếu */ }
  while (!held) {
    try {
      mkdirSync(lock);
      held = true;
    } catch (err) {
      if (err.code !== "EEXIST") break;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) break;
      const until = Date.now() + LOCK_POLL_MS;
      while (Date.now() < until) { /* chờ ngắn, lệnh CLI đồng bộ */ }
    }
  }
  try {
    return fn();
  } finally {
    if (held) try { rmSync(lock, { recursive: true, force: true }); } catch { /* đã mất */ }
  }
}

/**
 * Job đang chiếm chỗ của worker: job `running` (trừ `self`) cộng vé còn sống của
 * job chưa `running`. `self` là `jobKey` của job đang được xét, hoặc null.
 */
export function busyJobs(workspace, worker, { self = null, now = Date.now() } = {}) {
  const running = runningJobs(workspace, worker, { now }).filter((j) => j.key !== self);
  const seen = new Set(running.map((j) => j.key));
  const tickets = readTickets(ticketPath(workspace, worker), now)
    .filter((t) => t.key !== self && !seen.has(t.key))
    .map((t) => ({ key: t.key, label: t.label ?? "vé bắn", title: "vừa được cổng cho bắn, chưa ghi running", startedAt: t.at }));
  return [...running, ...tickets];
}

/**
 * Xin chỗ cho một job. Đủ `max` thì `{ ok: false, busy }`; còn chỗ thì phát vé và
 * trả `{ ok: true, busy, release }`. `exempt` (lát thứ hai trở đi của `--chain`,
 * chuỗi đã được nhận từ lát đầu) và `max` = 0 luôn được.
 */
export function claimLaunch(workspace, worker, { self = null, label = null, max, exempt = false, now = Date.now() } = {}) {
  const path = ticketPath(workspace, worker);
  const key = self ?? `anon:${randomUUID()}`;
  return withLock(path, () => {
    const busy = busyJobs(workspace, worker, { self: key, now });
    if (!exempt && max > 0 && busy.length >= max) return { ok: false, busy };
    if (exempt || !(max > 0)) return { ok: true, busy, release: () => {} };
    const tickets = readTickets(path, now).filter((t) => t.key !== key);
    writeTickets(path, [...tickets, { key, label: label ?? key, at: new Date(now).toISOString() }]);
    const release = () => withLock(path, () => writeTickets(path, readTickets(path, Date.now()).filter((t) => t.key !== key)));
    return { ok: true, busy, release };
  });
}

/** Câu từ chối cho stderr của `crew run`. */
export function concurrencyMessage(worker, max, busy) {
  const name = worker === "codex" ? "Codex" : "Anti";
  const hm = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : d.toTimeString().slice(0, 5); };
  const rows = busy.map((b) => `  ${b.label}${b.title ? ` — ${b.title}` : ""}${hm(b.startedAt) ? ` (từ ${hm(b.startedAt)})` : ""}`);
  return `crew run: CHƯA BẮN — đã có ${busy.length} job ${name} đang chạy trên workspace (tối đa ${max} cùng lúc):\n${rows.join("\n")}\n`
    + `  Sổ không đổi, job vẫn pending: bắn lại khi một job xong, đổi worker, hoặc thêm --quota-check off nếu chắc chắn.`
    + "\n  Đổi trần: khoá maxConcurrent trong crew.config.json (0 = không giới hạn).";
}
