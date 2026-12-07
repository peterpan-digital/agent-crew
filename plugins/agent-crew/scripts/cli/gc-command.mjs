/**
 * `crew gc` — dọn sổ và đĩa của workspace. Mặc định chỉ in việc sẽ làm; `--apply` mới ghi.
 *
 *   1. Huỷ job `pending` chưa từng bắn (không `startedAt`) mà sổ không đổi quá 24 giờ:
 *      ghi `cancelled` kèm ghi chú. Không chạy cổng collect; chỉ job chưa từng chạy mới
 *      đủ điều kiện, nên không có evidence nào bị bỏ.
 *   2. `--data-older-than <N>d`: xoá thư mục `data/` (chỗ worker để nháp) của run mà sổ
 *      không đổi quá N ngày. Giữ manifest, brief, evidence, report và `.crew/logs`.
 *      Bỏ qua run còn job đang chạy, đã bắn mà chưa xong, `continue` hay `accept_failed`:
 *      mấy loại này là việc còn dở, nháp có thể còn cần.
 *
 * Xoá `data/` không khôi phục được. Vì vậy chỉ `--apply` mới xoá, và người chạy phải
 * xem bản in trước.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { appendNote, updateJob } from "../crew-manifest.mjs";
import { UNFIRED_EXPIRE_MS } from "../lib/crew-digest.mjs";
import { listRuns, loadLayout } from "../lib/crew-layout.mjs";
import { CliError, workspaceRoot } from "./run-commands.mjs";

const DAY_MS = 86_400_000;
const GC_NOTE = "gc: huỷ job ghi sổ chưa bắn quá 24 giờ";
/** Trạng thái job coi là việc còn dở: run có job như vậy thì giữ nguyên `data/`. */
const OPEN_STATUS = new Set(["running", "pending", "continue", "accept_failed"]);

const mb = (bytes) => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** Tổng kích thước thật (byte) của một cây; không đi theo symlink. */
export function treeBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else total += lstatSync(p).size;
      } catch { /* file vừa biến mất */ }
    }
  }
  return total;
}

function parseArgs(argv) {
  const out = { apply: false, workspace: null, olderDays: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--dry-run") out.apply = false;
    else if (a === "--workspace" || a === "--data-older-than") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new CliError(`${a} thiếu giá trị`);
      i += 1;
      if (a === "--workspace") out.workspace = v;
      else {
        const m = /^(\d{1,4})d$/.exec(v);
        if (!m || Number(m[1]) < 1) throw new CliError(`--data-older-than cần dạng <số ngày>d, ví dụ 14d (nhận "${v}")`);
        out.olderDays = Number(m[1]);
      }
    } else throw new CliError(`cờ lạ ${a} (nhận: --apply --dry-run --workspace <đường> --data-older-than <N>d)`);
  }
  return out;
}

/** Việc cần làm trên một run, tính từ sổ ở thời điểm `now`. Thuần: không ghi gì. */
export function planRun(manifest, now) {
  const lastTouch = Date.parse(manifest.updatedAt ?? "") || Date.parse(manifest.createdAt ?? "") || 0;
  const cancel = manifest.jobs
    .filter((j) => j.status === "pending" && !j.startedAt && lastTouch && now - lastTouch > UNFIRED_EXPIRE_MS)
    .map((j) => j.seq);
  const open = manifest.jobs.some((j) => OPEN_STATUS.has(j.status) && !cancel.includes(j.seq));
  return { cancel, open, lastTouch };
}

export function gc(argv, { cwd, now = Date.now() }) {
  try {
    const opt = parseArgs(argv);
    const ws = opt.workspace ? resolve(opt.workspace) : workspaceRoot(cwd);
    const runs = listRuns(ws, loadLayout(ws));
    const cancels = [];
    const deletes = [];
    for (const run of runs) {
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(run.dir, "manifest.json"), "utf8"));
        if (!Array.isArray(manifest.jobs)) continue;
      } catch { continue; }
      const { cancel, open, lastTouch } = planRun(manifest, now);
      const manifestPath = join(run.dir, "manifest.json");
      for (const seq of cancel) cancels.push({ manifestPath, run: String(manifest.runId), seq });
      if (opt.olderDays !== null) {
        const dataDir = join(run.dir, "data");
        let isDir = false;
        try { isDir = lstatSync(dataDir).isDirectory(); } catch { /* không có data/ */ }
        if (!isDir) continue;
        const old = lastTouch && now - lastTouch > opt.olderDays * DAY_MS;
        if (!old || open) continue;
        // Phòng thủ: đường xoá phải nằm đúng trong thư mục run.
        if (!resolve(dataDir).startsWith(resolve(run.dir) + sep)) continue;
        deletes.push({ dataDir, run: String(manifest.runId), bytes: treeBytes(dataDir) });
      }
    }
    const freed = deletes.reduce((n, d) => n + d.bytes, 0);
    const verb = opt.apply ? "ĐÃ LÀM" : "SẼ LÀM (xem trước, chưa ghi gì)";
    console.log(`crew gc — ${verb}`);
    console.log(`  job ghi sổ chưa bắn quá 24 giờ → huỷ: ${cancels.length}`);
    for (const c of cancels) console.log(`    ${c.run} job ${c.seq}`);
    if (opt.olderDays !== null) {
      console.log(`  data/ của run cũ hơn ${opt.olderDays} ngày, không còn job dở → xoá: ${deletes.length} thư mục, ${mb(freed)}`);
      for (const d of [...deletes].sort((a, b) => b.bytes - a.bytes).slice(0, 10)) console.log(`    ${d.run}: ${mb(d.bytes)}`);
      if (deletes.length > 10) console.log(`    …và ${deletes.length - 10} thư mục nhỏ hơn`);
    }
    if (!opt.apply) {
      console.log("  Thêm --apply để ghi. Xoá data/ không khôi phục được.");
      return 0;
    }
    for (const c of cancels) {
      updateJob(c.manifestPath, c.seq, { status: "cancelled", endedAt: new Date(now).toISOString() });
      appendNote(c.manifestPath, c.seq, GC_NOTE);
    }
    for (const d of deletes) rmSync(d.dataDir, { recursive: true, force: true });
    if (opt.olderDays !== null) {
      const left = deletes.filter((d) => existsSync(d.dataDir)).length;
      const after = deletes.reduce((n, d) => n + (existsSync(d.dataDir) ? treeBytes(d.dataDir) : 0), 0);
      console.log(`  data/ trước: ${mb(freed)} → sau: ${mb(after)}${left ? ` (còn ${left} thư mục chưa xoá hết)` : ""}`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`crew gc: ${err.message}\n`);
    return err instanceof CliError ? 2 : 1;
  }
}
