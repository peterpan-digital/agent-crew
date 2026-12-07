/**
 * `crew new-run`, `crew add-job`, `crew digest`.
 *
 * Hai lệnh đầu thay cho hai đoạn `node -e 'import(...)'` mà skill từng bắt
 * dispatcher gõ: đoạn đó tự dựng đường thư mục run bằng tay, nên nó viết cứng
 * bố cục `tasks/`. Ở đây đường dẫn đi từ layout của workspace.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { addJob, appendNote, createRun, readManifest, updateJob } from "../crew-manifest.mjs";
import { resolveLogDir } from "../crew-guards.mjs";
import { crewDigest } from "../lib/crew-digest.mjs";
import { resumeOverThresholdWarning } from "../lib/fresh-thread.mjs";
import { layoutOf, loadLayout, normalizeTask, runDirRel, usesTask } from "../lib/crew-layout.mjs";
import { isWorkerRole } from "../lib/crew-role.mjs";
import { tierFields } from "./add-job-tier-flags.mjs";
import { CODEX_EFFORT_CEILING, codexEffortOverCeiling } from "../lib/model-tiers.mjs";
import { parseAcceptTimeout } from "../lib/accept-command.mjs";

export class CliError extends Error {}

/**
 * Cờ dạng `--tên giá trị`. Cờ lạ bị từ chối, không bị bỏ qua: một lần gõ sai
 * `--model` từng làm job chạy âm thầm ở tier mặc định. Cờ trong `repeatable`
 * được lặp và gom thành mảng.
 */
export function parseFlags(argv, allowed, { positional = 0, repeatable = [] } = {}) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!allowed.includes(name)) throw new CliError(`cờ lạ --${name} (nhận: ${allowed.map((x) => `--${x}`).join(" ")})`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new CliError(`--${name} thiếu giá trị`);
    i += 1;
    if (repeatable.includes(name)) (flags[name] ??= []).push(value);
    else if (name in flags) throw new CliError(`--${name} khai hai lần`);
    else flags[name] = value;
  }
  if (pos.length !== positional) throw new CliError(`cần ${positional} tham số vị trí, nhận ${pos.length}: ${pos.join(" ") || "(không có)"}`);
  return { pos, flags };
}

/** Gốc workspace: gốc git của thư mục hiện tại, không thì chính nó (createRun sẽ từ chối thư mục không phải git). */
export function workspaceRoot(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return resolve(cwd);
  }
}

/**
 * Workspace ngoài khai `workspace` là repo lồng (`nestedRepos` trong crew.config.json
 * của nó), hoặc null. `workspaceRoot` lấy gốc git của cwd, nên đứng trong repo lồng thì
 * crew im lặng dùng layout mặc định của repo con. Đo 19/11/2026: session đứng ở `tasks/`
 * của mwg-ai-worker, run rơi vào `tasks/.crew/runs/` thay vì thư mục task theo layout cha.
 * Chỉ cảnh báo, không tự đổi workspace: `--workspace` vẫn là cách chọn tường minh.
 */
export function outerWorkspaceClaiming(workspace) {
  let dir = dirname(resolve(workspace));
  // Vài tầng là đủ: repo lồng khai ở nestedRepos luôn nằm ngay trong workspace ngoài.
  for (let hop = 0; hop < 4; hop += 1) {
    let outer;
    try {
      outer = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
    if (!outer || outer === resolve(workspace)) return null;
    try {
      const rel = relative(outer, workspace).split(sep).join("/");
      const nested = (loadLayout(outer).nestedRepos ?? []).map((n) => n.replace(/\/+$/, ""));
      if (existsSync(join(outer, "crew.config.json")) && nested.includes(rel)) return outer;
    } catch { /* config hỏng của repo ngoài: không phải việc của lệnh này */ }
    const up = dirname(outer);
    if (up === outer) return null;
    dir = up;
  }
  return null;
}

/** Một dòng cảnh báo cho doctor và new-run, hoặc null. */
export function nestedRepoWarning(workspace) {
  const outer = outerWorkspaceClaiming(workspace);
  if (!outer) return null;
  return `${workspace} là repo lồng (nestedRepos) của ${outer} — crew.config.json của repo đó không áp dụng ở đây. `
    + `Chạy crew từ ${outer}, hoặc thêm --workspace "${outer}"`;
}

/** yymmdd-HHMM theo giờ máy: cùng dạng runId mọi run cũ đã dùng. */
export function runStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(now.getFullYear() % 100)}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

const fail = (err) => {
  process.stderr.write(`${err.message}\n`);
  return err instanceof CliError ? 2 : 1;
};

export function newRun(argv, { cwd }) {
  try {
    const { flags } = parseFlags(argv, ["task", "run", "workspace", "depth"]);
    const workspace = flags.workspace ? resolve(flags.workspace) : workspaceRoot(cwd);
    const layout = loadLayout(workspace);
    if (!flags.workspace) {
      const warn = nestedRepoWarning(workspace);
      if (warn) process.stderr.write(`CẢNH BÁO: ${warn}\n`);
    }
    if (usesTask(layout) && !flags.task) throw new CliError(`layout của workspace này cần --task (thư mục task: ${layout.taskDir})`);
    const run = flags.run ?? runStamp();
    if (!/^[\w.-]+$/.test(run)) throw new CliError(`--run chỉ nhận chữ, số, ".", "_", "-": "${run}"`);
    const depth = flags.depth === undefined ? 0 : Number(flags.depth);
    // Không bỏ qua --task ở layout không có task: createRun từ chối kèm lý do.
    const task = flags.task;
    // createRun kiểm task lần nữa; ở đây chỉ cần bản chuẩn hoá để dựng đường thư mục.
    const runDir = join(workspace, ...runDirRel(layout, { task: task && normalizeTask(layout, task), run }).split("/"));
    const existed = existsSync(runDir);
    mkdirSync(runDir, { recursive: true });
    try {
      const { manifestPath } = createRun({ runDir, runId: run, task, workspace, depth });
      process.stdout.write(`${manifestPath}\n`);
      return 0;
    } catch (err) {
      // Run không tạo được thì đừng để lại thư mục rỗng trông như một run.
      if (!existed) try { rmdirSync(runDir); } catch { /* không rỗng: không phải của mình */ }
      throw err;
    }
  } catch (err) {
    return fail(err);
  }
}

const WORKER_NAMES = { anti: "antigravity", antigravity: "antigravity", codex: "codex", claude: "claude" };
const SHORT = { antigravity: "anti", codex: "codex", claude: "claude" };

/**
 * In `seq<TAB>evidence`. Không khai `--evidence` thì evidence là
 * `{thư mục run}/worker-{worker}-{seq}.md` — hai job không bao giờ trùng file.
 * `--tier`/`--bump-from` chọn model/effort theo bậc (add-job-tier-flags.mjs).
 */
export function addJobCli(argv, { cwd }) {
  try {
    const { pos, flags } = parseFlags(argv,
      ["worker", "role", "title", "evidence", "model", "effort", "transport", "note", "allow", "tier", "bump-from", "accept-cmd", "accept-cwd", "accept-timeout"],
      { positional: 1, repeatable: ["allow"] });
    const manifestPath = resolve(cwd, pos[0]);
    const worker = WORKER_NAMES[flags.worker];
    if (!worker) throw new CliError(`--worker phải là anti|codex|claude, nhận "${flags.worker ?? ""}"`);
    if (!flags.title) throw new CliError("thiếu --title");
    const m = readManifest(manifestPath);
    const tiered = tierFields({ worker, flags, manifest: m });
    const model = flags.model ?? tiered.model;
    const effort = flags.effort ?? tiered.effort;
    // Trần effort Codex chặn ngay lúc ghi sổ, không để tới lúc bắn mới biết.
    const overCeiling = worker === "codex" && effort ? codexEffortOverCeiling(effort) : null;
    if (overCeiling) throw new CliError(`${overCeiling} — truyền --effort ${CODEX_EFFORT_CEILING} hoặc thấp hơn`);
    // Hạn lệnh nghiệm thu, dùng cả lúc job xong lẫn ở collect (collect `--accept-timeout` vẫn ghi đè).
    if (flags["accept-timeout"] !== undefined) {
      if (flags["accept-cmd"] === undefined) throw new CliError("--accept-timeout cần đi cùng --accept-cmd");
      parseAcceptTimeout(flags["accept-timeout"]);
    }
    const runRel = typeof m.runDir === "string" ? m.runDir : relative(m.workspace, dirname(manifestPath)).split(sep).join("/");
    const evidence = flags.evidence ?? `${runRel}/worker-${SHORT[worker]}-${m.jobs.length + 1}.md`;
    const job = addJob(manifestPath, {
      worker, role: flags.role, title: flags.title, evidence,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(tiered.tier ? { tier: tiered.tier } : {}),
      ...(flags.transport ? { transport: flags.transport } : {}),
      ...(flags.note ? { note: flags.note } : {}),
      ...(flags.allow ? { filesMayModify: flags.allow } : {}),
      ...(flags["accept-cmd"] !== undefined ? { acceptCmd: flags["accept-cmd"] } : {}),
      ...(flags["accept-cwd"] !== undefined ? { acceptCwd: flags["accept-cwd"] } : {}),
      ...(flags["accept-timeout"] !== undefined ? { extra: { acceptTimeout: flags["accept-timeout"].trim() } } : {}),
    });
    for (const note of tiered.notes) appendNote(manifestPath, job.seq, note);
    process.stdout.write(`${job.seq}\t${job.evidence}\n`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function digest(argv, { cwd }) {
  try {
    const { flags } = parseFlags(argv, ["workspace"]);
    const lines = crewDigest(flags.workspace ? resolve(flags.workspace) : workspaceRoot(cwd));
    if (lines.length) process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

const flagValue = (argv, name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** Job `seq` trong sổ, hoặc null khi sổ không đọc được / không có job đó. */
function jobOf(manifestPath, seq) {
  try {
    const m = readManifest(manifestPath);
    const job = m.jobs.find((j) => String(j.seq) === String(seq));
    return job ? { m, job } : null;
  } catch {
    return null;
  }
}

/**
 * `crew run anti|codex --manifest M --job N ...`: cờ nào sổ đã ghi mà lệnh không
 * truyền thì lấy từ sổ — `--evidence`, `--workspace`, `--mode`, `--model`,
 * `--effort`. Gõ tay mấy cờ đó là chỗ lệch hay gặp nhất (evidence khác sổ, mode
 * khác transport, model khác cái đã ghi). Cờ truyền tay vẫn thắng.
 * Không có `--manifest`/`--job` thì không đụng gì.
 */
export function expandRunArgs(argv, { cwd }) {
  const mp = flagValue(argv, "manifest");
  const seq = flagValue(argv, "job");
  if (!mp || !seq) return argv;
  const manifestPath = resolve(cwd, mp);
  const found = jobOf(manifestPath, seq);
  if (!found) return argv;
  const { m, job } = found;
  const out = [...argv];
  const idx = out.indexOf("--manifest");
  out[idx + 1] = manifestPath;
  if (flagValue(argv, "workspace") === undefined) out.push("--workspace", m.workspace);
  if (flagValue(argv, "evidence") === undefined) out.push("--evidence", join(m.workspace, ...job.evidence.split("/")));
  if (flagValue(argv, "mode") === undefined && job.transport) out.push("--mode", job.transport);
  // Adapter không đối chiếu model với sổ, nên "phải khớp Bước 4" từng chỉ là chữ.
  // Lấy từ sổ thì khớp theo cấu tạo. Job resume của Anti không nhận --model (guard chặn).
  // Job resume của Codex thì PHẢI nhận lại: `codex exec resume` không giữ model của
  // thread mà rơi về config.toml (đo 24/11–01/12: sổ ghi sol/high, chạy thật astra/xhigh).
  // Job resume chưa ghi model thì lấy của job cùng thread trong sổ.
  const resumeId = flagValue(argv, "resume");
  const codexResume = resumeId !== undefined && job.worker === "codex";
  // Thread đã vượt ngưỡng ngữ cảnh: chỉ cảnh báo kèm cách mở thread mới (lib/fresh-thread.mjs).
  const overWarning = codexResume ? resumeOverThresholdWarning({ manifest: m, manifestPath, resumeId }) : null;
  if (overWarning) process.stderr.write(`${overWarning}\n`);
  if (resumeId === undefined || codexResume) {
    const origin = codexResume && !job.model
      ? m.jobs.find((j) => j.worker === "codex" && j.conversationId === resumeId && j.model)
      : null;
    const model = job.model ?? origin?.model;
    const effort = job.effort ?? origin?.effort;
    if (flagValue(argv, "model") === undefined && model) out.push("--model", model);
    if (flagValue(argv, "effort") === undefined && effort) out.push("--effort", effort);
  }
  return out;
}

/**
 * `crew paths <manifest> --job N`: các đường của một job theo layout của run —
 * evidence, brief nên lưu ở đâu, thư mục log thô, sidecar anti-watch. Skill và
 * lệnh Monitor đọc ở đây thay vì tự ghép đường theo một bố cục đoán trước.
 */
export function paths(argv, { cwd }) {
  try {
    const { pos, flags } = parseFlags(argv, ["job"], { positional: 1 });
    if (!flags.job) throw new CliError("thiếu --job");
    const manifestPath = resolve(cwd, pos[0]);
    const found = jobOf(manifestPath, flags.job);
    if (!found) throw new Error(`không đọc được job ${flags.job} trong ${manifestPath}`);
    const { m, job } = found;
    const evidence = join(m.workspace, ...job.evidence.split("/"));
    const logs = resolveLogDir(evidence, m.workspace, layoutOf(m));
    const stem = job.evidence.split("/").pop().replace(/\.[^.]+$/, "");
    const short = SHORT[job.worker] ?? job.worker;
    const rows = [
      ["manifest", manifestPath],
      ["evidence", evidence],
      ["brief", join(dirname(manifestPath), `brief-${short}-${job.seq}.md`)],
      ["logs", logs],
      ...(job.worker === "antigravity" ? [["anti-watch", join(logs, `${stem}.anti-watch.jsonl`)]] : []),
      // Sidecar của chuỗi `--chain` (một dòng mỗi lát/checkpoint), theo job gốc.
      ["chain", join(logs, `chain-${job.chainOf ?? job.seq}.jsonl`)],
    ];
    process.stdout.write(`${rows.map(([k, v]) => `${k}\t${v}`).join("\n")}\n`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * `crew amend <manifest> --job N [--allow <prefix>]... --note "..."`: owner cho
 * một job ghi thêm chỗ ngoài thư mục run giữa chừng, hoặc dispatcher ghi chú vào
 * job (review chưa đạt, lời owner). Nới phạm vi bắt buộc kèm `--note` — lời
 * owner là thứ người đọc sổ cần thấy cạnh quyền vừa được nới. Control plane và
 * file bảo vệ vẫn bị sổ từ chối như lúc add-job. Worker không được gọi.
 */
export function amend(argv, { cwd }) {
  try {
    const { pos, flags } = parseFlags(argv, ["job", "allow", "note"], { positional: 1, repeatable: ["allow"] });
    if (isWorkerRole()) throw new Error("worker không được sửa sổ (CREW_ROLE=worker)");
    if (!flags.job) throw new CliError("thiếu --job");
    if (!flags.allow && !flags.note) throw new CliError("cần --allow hoặc --note");
    if (flags.allow && !flags.note) throw new CliError("nới phạm vi phải kèm --note (ai cho, vì sao)");
    const manifestPath = resolve(cwd, pos[0]);
    const found = jobOf(manifestPath, flags.job);
    if (!found) throw new Error(`không đọc được job ${flags.job} trong ${manifestPath}`);
    const seq = found.job.seq;
    if (flags.allow) {
      const merged = [...new Set([...(found.job.filesMayModify ?? []), ...flags.allow])];
      updateJob(manifestPath, seq, { filesMayModify: merged });
    }
    const job = appendNote(manifestPath, seq, flags.allow ? `${flags.note} (nới phạm vi: ${flags.allow.join(", ")})` : flags.note);
    process.stdout.write(`${seq}\t${(job.filesMayModify ?? []).join(",")}\n`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}
