#!/usr/bin/env node
/**
 * Nghiệm thu ngay khi job xong (adapter chạy `--accept-cmd`, không đợi collect):
 *   (a) lệnh exit 1 → sổ ghi `accept_failed`, adapter exit 3, evidence giữ lời worker;
 *   (b) lệnh `true` → `done`, sổ có `acceptance.exitCode: 0` không cần collect, collect dùng lại;
 *   (c) đổi file trong `filesMayModify` (đã track, file mới, nội dung file mới) → collect chạy lại;
 *   (d) `collect --dry-run` không chạy lệnh;
 * cộng: công tắc `acceptAtJobEnd: false`, `--accept-timeout` của job, vòng tự sửa của
 * `--chain` (một vòng, không hơn), collect lật trạng thái theo lần chạy mới, digest.
 *
 * Codex là fake (tests/fixtures/bin/codex); sandbox ghi là seatbelt thật của máy.
 *
 * Run: node tests/accept-at-job-end.test.mjs
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addJob, createRun, readManifest, updateManifest } from "../scripts/crew-manifest.mjs";
import { codeStateDigest } from "../scripts/lib/accept-code-state.mjs";
import { statusAfterAcceptance } from "../scripts/lib/accept-command.mjs";
import { loadCrewConfig } from "../scripts/lib/crew-config.mjs";
import { crewDigest } from "../scripts/lib/crew-digest.mjs";
import { FIXTURE_BIN, MODULE_ROOT, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("accept-at-job-end");
const CODEX = join(MODULE_ROOT, "scripts", "codex-run.mjs");
const COLLECT = join(MODULE_ROOT, "scripts", "crew-collect.mjs");
const CREW = join(MODULE_ROOT, "bin", "crew.mjs");
const RUN_REL = "tasks/t/reports/crew-test";
const env = (extra = {}) => ({ ...process.env, PATH: `${FIXTURE_BIN}:${process.env.PATH}`, CREW_QUOTA_CHECK: "off", ...extra });

/** Một lệnh đếm số lần chạy (ghi một dòng vào file đếm) rồi exit theo `exit`. */
function counter(prefix) {
  const file = join(mkdtempSync(join(tmpdir(), prefix)), "runs.log");
  return {
    cmd: (exit = 0) => `echo ran >> "${file}"; exit ${exit}`,
    count: () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0),
  };
}

/** Workspace có commit đầu (để dấu code có HEAD), một run, một job codex. */
function newRun({ acceptCmd, allow, config, commit = true, extra } = {}) {
  const ws = tmpWorkspace("accept-end-");
  if (config) writeFileSync(join(ws, "crew.config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(ws, "crew.config.json"), "utf8")), ...config }));
  if (commit) {
    writeFile(join(ws, "src", "a.txt"), "v1\n");
    execFileSync("git", ["add", "src"], { cwd: ws });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: ws });
  }
  const { manifestPath } = createRun({ runDir: join(ws, ...RUN_REL.split("/")), runId: "crew-test", task: "t", workspace: ws, depth: 0 });
  addJob(manifestPath, {
    worker: "codex", role: "assist", title: "build", evidence: `${RUN_REL}/worker-codex-1.md`,
    ...(acceptCmd !== undefined ? { acceptCmd } : {}),
    ...(allow ? { filesMayModify: allow } : {}),
    ...(extra ? { extra } : {}),
  });
  const brief = writeFile(join(ws, RUN_REL, "brief.md"), "việc\n");
  return { ws, manifestPath, brief };
}

function codexJob(s, { mode = "ok" } = {}) {
  const ev = readManifest(s.manifestPath).jobs[0].evidence;
  const p = spawnSync("node", [CODEX, "--manifest", s.manifestPath, "--job", "1", "--prompt-file", s.brief, "--evidence", ev,
    "--workspace", s.ws, "--timeout", "60s"], {
    encoding: "utf8", env: env({ FAKE_MODE: mode, FAKE_EVIDENCE: join(s.ws, ev) }), timeout: 120_000,
  });
  return { exit: p.status, err: p.stderr ?? "", job: readManifest(s.manifestPath).jobs[0] };
}

function collect(manifestPath, args = []) {
  const p = spawnSync(process.execPath, [COLLECT, manifestPath, ...args], { encoding: "utf8", timeout: 120_000 });
  return { exit: p.status, out: p.stdout ?? "", err: p.stderr ?? "" };
}
const tableRow = (out, seq) => out.split("\n").find((l) => l.startsWith(`| ${seq} |`)) ?? "";

// --- (a) lệnh exit 1 → accept_failed --------------------------------------------------------
{
  const s = newRun({ acceptCmd: "echo 'thiếu bảng tổng'; exit 1" });
  const r = codexJob(s);
  t.check("(a) sandbox ghi có thật trên máy này (điều kiện để adapter tự chạy)", Boolean(r.job.writeSandbox?.kind), true);
  t.check("(a) lệnh exit 1 → sổ ghi accept_failed", r.job.status, "accept_failed");
  t.check("...evidence vẫn giữ lời worker (reportedStatus DONE)", r.job.reportedStatus, "DONE");
  t.check("...sổ có acceptance exit 1, do adapter chạy, tail giữ output", `${r.job.acceptance?.exitCode}|${r.job.acceptance?.by}|${r.job.acceptance?.tail?.[0]}`, "1|adapter|thiếu bảng tổng");
  t.check("...adapter exit 3 (cần người đọc)", r.exit, 3);
  t.check("...stderr nói lệnh hỏng và trạng thái mới", /lệnh nghiệm thu exit 1: thiếu bảng tổng/.test(r.err) && /accept_failed/.test(r.err), true);
  const c = collect(s.manifestPath);
  t.check("...collect: dùng lại kết quả, ra FAIL", `${c.exit}|${tableRow(c.out, 1).includes("| FAIL |")}`, "1|true");
  t.check("...lệnh chỉ chạy lúc job xong: ranAt không đổi sau collect",
    readManifest(s.manifestPath).jobs[0].acceptance.ranAt, r.job.acceptance.ranAt);
}

// --- (b) lệnh true → done, acceptance có sẵn, collect không chạy lại ------------------------
{
  const k = counter("accept-end-b-");
  const s = newRun({ acceptCmd: k.cmd(0) });
  const r = codexJob(s);
  t.check("(b) lệnh exit 0 → status done", r.job.status, "done");
  t.check("...sổ có acceptance.exitCode 0 mà chưa collect", `${r.job.acceptance?.exitCode}|${r.job.acceptance?.timedOut}`, "0|false");
  t.check("...adapter exit 0, lệnh chạy đúng 1 lần", `${r.exit}|${k.count()}`, "0|1");
  t.check("...sổ chưa có dấu collect", readManifest(s.manifestPath).lastCollect, undefined);
  const c = collect(s.manifestPath);
  t.check("...collect dùng lại kết quả (không chạy lại), ACCEPT OK, exit 0",
    `${c.exit}|${k.count()}|${tableRow(c.out, 1).includes("ACCEPT OK")}`, "0|1|true");
}

// --- (c) đổi file trong filesMayModify → collect chạy lại -----------------------------------
{
  const k = counter("accept-end-c-");
  const s = newRun({ acceptCmd: k.cmd(0), allow: ["src/"] });
  const r = codexJob(s);
  t.check("(c) adapter chạy lệnh 1 lần, ghi dấu code", `${k.count()}|${typeof r.job.acceptance?.codeState}`, "1|string");
  collect(s.manifestPath);
  t.check("...collect khi code chưa đổi: không chạy lại", k.count(), 1);
  writeFileSync(join(s.ws, "src", "a.txt"), "v2\n");
  collect(s.manifestPath);
  t.check("...sửa file đã track trong src/ → collect chạy lại", k.count(), 2);
  collect(s.manifestPath);
  t.check("...collect lần nữa, không đổi gì → không chạy lại", k.count(), 2);
  writeFileSync(join(s.ws, "src", "new.txt"), "x\n");
  collect(s.manifestPath);
  t.check("...tạo file mới (chưa track) trong src/ → chạy lại", k.count(), 3);
  writeFileSync(join(s.ws, "src", "new.txt"), "y\n");
  collect(s.manifestPath);
  t.check("...sửa nội dung file mới đó (tên không đổi) → chạy lại", k.count(), 4);
  writeFileSync(join(s.ws, "outside.txt"), "z\n");
  collect(s.manifestPath);
  t.check("...đổi file ngoài vùng ghi → không chạy lại", k.count(), 4);
}

// --- dấu code: trường hợp biên ---------------------------------------------------------------
{
  const ws = mkdtempSync(join(tmpdir(), "accept-end-nogit-"));
  t.check("dấu code: thư mục không phải repo → null (cache theo evidence như trước)", codeStateDigest(ws, ["src/"]), "null");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  t.check("...repo chưa commit, không khai vùng ghi → null (không có HEAD)", codeStateDigest(ws, []), "null");
  writeFile(join(ws, "src", "x.txt"), "1\n");
  const d1 = codeStateDigest(ws, ["src/"]);
  writeFileSync(join(ws, "src", "x.txt"), "2\n");
  t.check("...repo chưa commit, có vùng ghi → vẫn đo được và đổi theo nội dung", `${typeof d1}|${d1 !== codeStateDigest(ws, ["src/"])}`, "string|true");
  t.check("...đường khai ghi chưa tồn tại → vẫn đo được", typeof codeStateDigest(ws, ["chua-co/"]), "string");
}

// --- (d) collect --dry-run không chạy lệnh ----------------------------------------------------
{
  const k = counter("accept-end-d-");
  // Công tắc tắt: adapter không chạy, để collect là chỗ đầu tiên gặp lệnh.
  const s = newRun({ acceptCmd: k.cmd(0), config: { acceptAtJobEnd: false } });
  const r = codexJob(s);
  t.check("công tắc acceptAtJobEnd:false → adapter không chạy lệnh, sổ done, không acceptance",
    `${k.count()}|${r.job.status}|${r.job.acceptance}|${r.exit}`, "0|done|undefined|0");
  const dry = collect(s.manifestPath, ["--dry-run"]);
  t.check("(d) collect --dry-run: lệnh không chạy (đếm = 0)", k.count(), 0);
  t.check("...in 'sẽ chạy: <lệnh>' và chưa tính là đạt", `${tableRow(dry.out, 1).includes(`sẽ chạy: ${k.cmd(0)}`)}|${dry.exit}`, "true|1");
  const real = collect(s.manifestPath);
  t.check("...bỏ --dry-run thì chạy (đếm = 1), exit 0", `${k.count()}|${real.exit}`, "1|0");
}

// --- --accept-timeout của job: adapter dùng, quá hạn → accept_failed ------------------------
{
  const s = newRun({ acceptCmd: "sleep 5", extra: { acceptTimeout: "1s" } });
  const started = Date.now();
  const r = codexJob(s);
  t.check("hạn của job (1s) áp ở adapter: timedOut, accept_failed", `${r.job.acceptance?.timedOut}|${r.job.status}`, "true|accept_failed");
  t.check("...không đợi hết lệnh 5s", Date.now() - started < 30_000, true);
  t.check("...stderr nêu đúng hạn của job", /quá hạn 1s/.test(r.err), true);
}

// --- collect lật trạng thái theo lần chạy mới -------------------------------------------------
{
  t.check("statusAfterAcceptance: done + hỏng → accept_failed",
    statusAfterAcceptance({ status: "done" }, { exitCode: 2, timedOut: false }).status, "accept_failed");
  t.check("...accept_failed + đạt → về như worker báo (DONE_WITH_CONCERNS)",
    statusAfterAcceptance({ status: "accept_failed", reportedStatus: "DONE_WITH_CONCERNS" }, { exitCode: 0, timedOut: false }).status, "done_with_concerns");
  t.check("...blocked không bị đụng", JSON.stringify(statusAfterAcceptance({ status: "blocked" }, { exitCode: 1 })), "{}");

  const flag = join(mkdtempSync(join(tmpdir(), "accept-end-flip-")), "ok");
  const s = newRun({ acceptCmd: `test -f "${flag}"`, allow: ["src/"] });
  const r = codexJob(s);
  t.check("lật: job xong với lệnh hỏng → accept_failed", r.job.status, "accept_failed");
  writeFileSync(flag, "");
  writeFileSync(join(s.ws, "src", "a.txt"), "fixed\n");
  const c = collect(s.manifestPath);
  t.check("...sửa code rồi collect: chạy lại, đạt, sổ về done", `${c.exit}|${readManifest(s.manifestPath).jobs[0].status}`, "0|done");
}

// --- config -----------------------------------------------------------------------------------
{
  const s = newRun({ commit: false });
  t.check("config: acceptAtJobEnd mặc định true", loadCrewConfig(s.ws).acceptAtJobEnd, true);
  writeFileSync(join(s.ws, "crew.config.json"), JSON.stringify({ acceptAtJobEnd: "no" }));
  let err = "";
  try { loadCrewConfig(s.ws); } catch (e) { err = e.message; }
  t.check("...giá trị không phải boolean bị từ chối", /acceptAtJobEnd phải là true \| false/.test(err), true);
}

// --- add-job --accept-timeout ------------------------------------------------------------------
{
  const s = newRun({ commit: false });
  const add = (args) => spawnSync(process.execPath, [CREW, "add-job", s.manifestPath, "--worker", "codex", "--role", "assist", "--effort", "medium", "--title", "x", ...args], { cwd: s.ws, encoding: "utf8" });
  const ok = add(["--accept-cmd", "npm test", "--accept-timeout", "40m"]);
  t.check("add-job --accept-timeout lưu vào sổ", `${ok.status}|${readManifest(s.manifestPath).jobs.at(-1).acceptTimeout}`, "0|40m");
  t.check("...thiếu --accept-cmd → từ chối", add(["--accept-timeout", "5m"]).status !== 0, true);
  t.check("...sai định dạng → từ chối", add(["--accept-cmd", "true", "--accept-timeout", "soon"]).status !== 0, true);
}

// --- --chain: một vòng tự sửa -----------------------------------------------------------------
function chainRun({ acceptCmd, scripts }) {
  const ws = tmpWorkspace("accept-end-chain-");
  const runDir = join(ws, ...RUN_REL.split("/"));
  const { manifestPath } = createRun({ runDir, runId: "chain", task: "t", workspace: ws, depth: 0 });
  addJob(manifestPath, { worker: "codex", role: "owner", title: "build dài", evidence: `${RUN_REL}/worker-codex-1.md`, acceptCmd });
  const fake = mkdtempSync(join(tmpdir(), "accept-end-fake-"));
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(fake, name), body);
  const brief = writeFile(join(runDir, "brief-codex-1.md"), "làm bài\n");
  const p = spawnSync(process.execPath, [CREW, "run", "codex", "--manifest", manifestPath, "--job", "1", "--prompt-file", brief, "--chain", "--timeout", "1m"], {
    cwd: ws, encoding: "utf8", timeout: 180_000, env: env({ FAKE_MODE: "chain", FAKE_CHAIN_DIR: fake }),
  });
  return { exit: p.status, err: p.stderr ?? "", jobs: readManifest(manifestPath).jobs, fake, runDir };
}
{
  const DONE = "work\n\nStatus: DONE\nSummary: ok\n";
  const ws0 = mkdtempSync(join(tmpdir(), "accept-end-chain-flag-"));
  // Lát 2 (`2.work`) ghi work-2.txt vào thư mục run: lệnh chỉ đạt sau vòng sửa.
  const r = chainRun({
    acceptCmd: `ls tasks/t/reports/crew-test/work-2.txt >/dev/null 2>&1 || { echo "thiếu work-2.txt"; exit 1; }; touch "${join(ws0, "passed")}"`,
    scripts: { "1.md": DONE, "2.md": DONE, "2.work": "" },
  });
  const [j1, j2] = r.jobs;
  t.check("chain: lát 1 báo DONE mà lệnh hỏng → accept_failed", j1?.status, "accept_failed");
  t.check("...crew tự ghi lát 2 để sửa, nối cùng thread, gốc nhớ vòng sửa",
    `${j2?.chainOf}|${j2?.slice}|${j1?.acceptFixSeq}|${j2?.acceptCmd === j1?.acceptCmd}`, "1|2|2|true");
  const brief2 = existsSync(join(r.fake, "brief-2.txt")) ? readFileSync(join(r.fake, "brief-2.txt"), "utf8") : "";
  t.check("...brief lát 2 mang 20 dòng cuối và câu 'sửa cho lệnh này exit 0'",
    brief2.includes("thiếu work-2.txt") && brief2.includes("Sửa cho lệnh này exit 0"), true);
  t.check("...lát 2 resume thread của lát 1", /resume/.test(brief2) && brief2.includes(j1?.conversationId ?? "<none>"), true);
  t.check("...lát 2 sửa xong: done, lệnh đạt, chuỗi exit 0",
    `${j2?.status}|${j2?.acceptance?.exitCode}|${existsSync(join(ws0, "passed"))}|${r.exit}`, "done|0|true|0");
}
{
  const DONE = "work\n\nStatus: DONE\nSummary: ok\n";
  const r = chainRun({ acceptCmd: "echo 'vẫn hỏng'; exit 1", scripts: { "1.md": DONE, "2.md": DONE, "3.md": DONE } });
  t.check("chain: vòng sửa vẫn hỏng → dừng accept_failed, không mở vòng thứ hai",
    `${r.jobs.length}|${r.jobs[1]?.status}|${r.exit}`, "2|accept_failed|3");
  t.check("...lý do dừng ghi ở job gốc", r.jobs[0]?.chainStoppedFor, "accept_failed");
}

// --- digest ------------------------------------------------------------------------------------
{
  const s = newRun({ acceptCmd: "exit 1" });
  codexJob(s);
  const lines = crewDigest(s.ws);
  t.check("digest: job accept_failed hiện một dòng cần xử", lines.some((l) => /job 1 lệnh nghiệm thu không đạt \(accept_failed\)/.test(l)), true);
  updateManifest(s.manifestPath, (m) => ({ ...m, lastCollect: { at: new Date().toISOString(), exitCode: 0 } }));
  t.check("...run đã collect exit 0 → thôi nhắc", crewDigest(s.ws).some((l) => /accept_failed/.test(l)), false);
}

process.exit(t.finish() ? 0 : 1);
