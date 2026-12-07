#!/usr/bin/env node
/**
 * Phase 5 (07/12/2026): hook định tuyến nói ít lại, nhắc giữa lượt bớt, `crew gc`.
 *
 * Hook im với tin session khác và câu hỏi thuần; im ở session con mà brief cấm giao việc;
 * lời nhắc giữa lượt im khi lượt đã ghi "tự làm hết — <lý do>". `crew gc` mặc định chỉ in;
 * `--apply` mới huỷ job chưa bắn và xoá data/, và không đụng run còn việc dở.
 *
 * Run: node plugins/agent-crew/tests/digest-hook-and-gc.test.mjs
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scratchLine } from "../scripts/crew-guards.mjs";
import { forbidsDelegation } from "../scripts/cli/hook.mjs";
import { isPureQuestion, render } from "../scripts/lib/routing-gate.mjs";
import { declaredSelfOnly } from "../scripts/lib/turn-nudge.mjs";
import { planRun } from "../scripts/cli/gc-command.mjs";
import { MODULE_ROOT, makeChecker, writeLegacyConfig } from "./helpers.mjs";

const t = makeChecker("digest-hook-and-gc");
const CREW = join(MODULE_ROOT, "bin", "crew.mjs");
const TURN_DIR = realpathSync(mkdtempSync(join(tmpdir(), "p5-turns-")));

// ---------------------------------------------------------------- chữ hook
t.check("consider dưới 400 ký tự", render("consider", []).length < 400, true);
t.check("delegate dưới 450 ký tự", render("delegate", [{ id: "default-code", kind: "code" }]).length < 450, true);
t.check("câu hỏi thuần (không động từ việc) → true", isPureQuestion("Có cần review lại agent-crew không?"), true);
t.check("câu hỏi có động từ việc → false", isPureQuestion("Anh sửa giúp em chỗ này được không?"), false);
t.check("câu không có dấu hỏi cuối → false", isPureQuestion("giải thích giúp tao chỗ này"), false);

// ---------------------------------------------------------------- hook thật
function repo(config) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "p5-ws-")));
  execFileSync("git", ["init", "-q"], { cwd: ws });
  writeFileSync(join(ws, "crew.config.json"), JSON.stringify(config));
  return ws;
}
const env = (extra = {}) => {
  const e = { ...process.env, CREW_TURN_DIR: TURN_DIR, ...extra };
  for (const k of ["CLAUDE_PROJECT_DIR", "CREW_ROLE", "MWG_CREW_ROLE", "CREW_GATE_LOG", "CREW_NO_DELEGATE"]) if (!(k in extra)) delete e[k];
  return e;
};
const fire = (ws, prompt, extraEnv = {}) => spawnSync(process.execPath, [CREW, "hook", "prompt"], {
  cwd: ws, encoding: "utf8", env: env(extraEnv),
  input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: ws, prompt, session_id: "p5-sid" }),
}).stdout;
const AGG = repo({ delegate: "aggressive" });
const WORK = "làm cái dashboard doanh thu cho team sale";
t.check("tin owner gõ: hook vẫn nói", /Định tuyến crew/.test(fire(AGG, WORK)), true);
t.check("tin của session khác: im", fire(AGG, `Another Claude session sent a message: <cross-session-message from="x">${WORK}</cross-session-message>`).trim(), "");
t.check("tin app tự chèn: im", fire(AGG, "<task-notification><task-id>a</task-id></task-notification>").trim(), "");
t.check("câu hỏi thuần: im", fire(AGG, "Có cần review lại toàn bộ plugin agent-crew không?").trim(), "");
t.check("brief có dòng dấu crew: no-delegate: im", fire(AGG, `crew: no-delegate\n${WORK}`).trim(), "");
t.check("biến CREW_NO_DELEGATE=1: im", fire(AGG, WORK, { CREW_NO_DELEGATE: "1" }).trim(), "");
t.check("forbidsDelegation: dấu nằm giữa câu không tính", forbidsDelegation("đừng viết crew: no-delegate ở đây", {}), false);
t.check("...dấu có dòng riêng thì tính", forbidsDelegation("việc X\n  crew: no-delegate  \nviệc Y", {}), true);

// ---------------------------------------------------------------- nhắc giữa lượt
{
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "p5-tr-")));
  const turn = (text) => {
    const p = join(dir, `${Math.random()}.jsonl`);
    writeFileSync(p, [
      { type: "user", message: { content: WORK } },
      { type: "assistant", message: { content: [{ type: "text", text }] } },
    ].map((e) => JSON.stringify(e)).join("\n"));
    return p;
  };
  t.check("đã ghi 'tự làm hết — lý do' → declaredSelfOnly", declaredSelfOnly(turn("Định tuyến: tự làm hết — 2 file, việc nhỏ")), true);
  t.check("ghi 'tự làm hết' không lý do → không tính", declaredSelfOnly(turn("Định tuyến: tự làm hết")), false);
  t.check("ghi có giao Codex → không tính", declaredSelfOnly(turn("Định tuyến: Codex: build · tự làm: duyệt — nhiều file")), false);
  t.check("không có transcript → false", declaredSelfOnly(undefined), false);
  t.check("transcript không tồn tại → false", declaredSelfOnly(join(dir, "none.jsonl")), false);
}
{
  // Qua hook thật: đủ 40 lượt gọi tool; có dòng quyết định thì im, không thì nhắc.
  const mk = (line) => {
    const p = join(TURN_DIR, `tr-${Math.random()}.jsonl`);
    writeFileSync(p, [{ type: "user", message: { content: WORK } }, ...(line ? [{ type: "assistant", message: { content: [{ type: "text", text: line }] } }] : [])].map((e) => JSON.stringify(e)).join("\n"));
    return p;
  };
  const run = (sid, tr) => {
    spawnSync(process.execPath, [CREW, "hook", "prompt"], { cwd: AGG, encoding: "utf8", env: env(), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: AGG, prompt: WORK, session_id: sid }) });
    let out = "";
    for (let i = 0; i < 40; i += 1) {
      out += spawnSync("sh", [join(MODULE_ROOT, "bin", "crew-hook.sh"), "tool"], { encoding: "utf8", env: env(), input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: sid, transcript_path: tr, tool_name: "Bash", tool_input: { command: "ls" } }) }).stdout;
    }
    return out;
  };
  t.check("40 lượt tự làm, chưa ghi dòng quyết định: nhắc", /giữa lượt/.test(run("p5-nudge-a", mk(null))), true);
  t.check("40 lượt, đã ghi 'tự làm hết — lý do': im", run("p5-nudge-b", mk("Định tuyến: tự làm hết — việc nhỏ")).trim(), "");
  t.check("40 lượt ở session con có dấu no-delegate: im", (() => {
    const sid = "p5-nudge-c";
    spawnSync(process.execPath, [CREW, "hook", "prompt"], { cwd: AGG, encoding: "utf8", env: env(), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: AGG, prompt: `crew: no-delegate\n${WORK}`, session_id: sid }) });
    let out = "";
    for (let i = 0; i < 40; i += 1) out += spawnSync("sh", [join(MODULE_ROOT, "bin", "crew-hook.sh"), "tool"], { encoding: "utf8", env: env(), input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: sid, tool_name: "Bash", tool_input: { command: "ls" } }) }).stdout;
    return out.trim();
  })(), "");
}

// ---------------------------------------------------------------- lời dặn nháp
{
  const line = scratchLine(".crew/runs/r1/job-1.md");
  t.check("lời dặn chỗ nháp nhắc xoá file nháp > 50 MB", /lớn hơn 50 MB thì xoá trước khi kết thúc, trừ khi brief bảo giữ/.test(line), true);
}

// ---------------------------------------------------------------- crew gc
const NOW = Date.parse("2026-12-07T12:00:00+07:00");
const DAY = 86_400_000;
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
function gcWs() {
  const ws = writeLegacyConfig(mkdtempSync(join(tmpdir(), "p5-gc-")));
  return ws;
}
function addRun(ws, runId, { ageDays, jobs, data = 0 }) {
  const dir = join(ws, "tasks", "t", "reports", `crew-${runId}`);
  mkdirSync(join(dir, "data"), { recursive: true });
  const at = iso(ageDays * DAY);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    version: 3, runId, task: "t", workspace: ws, createdAt: at, updatedAt: at,
    jobs: jobs.map((j, i) => ({ seq: i + 1, worker: "codex", title: "j", evidence: "x", status: "done", ...j })),
  }));
  writeFileSync(join(dir, "evidence-1.md"), "giữ");
  if (data) writeFileSync(join(dir, "data", "big.bin"), Buffer.alloc(data));
  return dir;
}
const gc = (ws, ...args) => spawnSync(process.execPath, [CREW, "gc", "--workspace", ws, ...args], { encoding: "utf8", env: env() });

{
  const ws = gcWs();
  const unfired = addRun(ws, "unfired", { ageDays: 3, jobs: [{ status: "pending" }], data: 1000 });
  const oldDone = addRun(ws, "old-done", { ageDays: 20, jobs: [{ status: "done" }], data: 5000 });
  const newDone = addRun(ws, "new-done", { ageDays: 2, jobs: [{ status: "done" }], data: 3000 });
  const oldRunning = addRun(ws, "old-running", { ageDays: 30, jobs: [{ status: "running", startedAt: iso(30 * DAY) }], data: 7000 });
  const oldContinue = addRun(ws, "old-continue", { ageDays: 30, jobs: [{ status: "continue" }], data: 7000 });
  const oldFired = addRun(ws, "old-fired-pending", { ageDays: 30, jobs: [{ status: "pending", startedAt: iso(30 * DAY) }], data: 7000 });
  const oldAcceptFailed = addRun(ws, "old-accept-failed", { ageDays: 30, jobs: [{ status: "accept_failed" }], data: 7000 });
  const m = (d) => JSON.parse(readFileSync(join(d, "manifest.json"), "utf8"));

  const plan = planRun(m(unfired), NOW);
  t.check("planRun: job chưa bắn quá 24 giờ → nằm trong danh sách huỷ", plan.cancel.join(), "1");
  t.check("planRun: run chỉ còn job đã huỷ thì không coi là còn việc dở", plan.open, false);

  const dry = gc(ws, "--data-older-than", "14d");
  t.check("gc xem trước: exit 0", dry.status, 0);
  t.check("...nói rõ chưa ghi gì", /xem trước, chưa ghi gì/.test(dry.stdout), true);
  t.check("...mọi thứ còn nguyên", existsSync(join(oldDone, "data", "big.bin")) && m(unfired).jobs[0].status === "pending", true);
  t.check("...kể ra thư mục sẽ xoá và dung lượng", /xoá: \d+ thư mục/.test(dry.stdout) && /old-done/.test(dry.stdout), true);

  const bad = gc(ws, "--data-older-than", "14");
  t.check("--data-older-than thiếu chữ d → exit 2", bad.status, 2);
  t.check("cờ lạ → exit 2", gc(ws, "--force").status, 2);

  // Job chưa bắn tuổi 3 ngày cũng quá 24 giờ. Chạy --apply thật.
  const run = gc(ws, "--apply", "--data-older-than", "14d");
  t.check("gc --apply: exit 0", run.status, 0);
  t.check("job chưa bắn quá 24 giờ → cancelled kèm ghi chú", m(unfired).jobs[0].status === "cancelled" && /gc: huỷ job ghi sổ chưa bắn/.test((m(unfired).jobs[0].notes ?? []).join(" ")), true);
  t.check("data/ của run cũ đã xong bị xoá", existsSync(join(oldDone, "data")), false);
  t.check("...evidence và manifest còn", existsSync(join(oldDone, "evidence-1.md")) && existsSync(join(oldDone, "manifest.json")), true);
  t.check("data/ của run mới giữ nguyên", existsSync(join(newDone, "data", "big.bin")), true);
  t.check("data/ của run chỉ vừa huỷ job (tuổi 3 ngày) giữ nguyên", existsSync(join(unfired, "data", "big.bin")), true);
  t.check("run còn job running: giữ data/", existsSync(join(oldRunning, "data", "big.bin")), true);
  t.check("run còn job continue: giữ data/", existsSync(join(oldContinue, "data", "big.bin")), true);
  t.check("run có job pending đã bắn: giữ data/ và không huỷ", existsSync(join(oldFired, "data", "big.bin")) && m(oldFired).jobs[0].status === "pending", true);
  t.check("run accept_failed: giữ data/", existsSync(join(oldAcceptFailed, "data", "big.bin")), true);
  t.check("in dung lượng trước và sau", /data\/ trước: [\d.]+ MB → sau: [\d.]+ MB/.test(run.stdout), true);
  const again = gc(ws, "--apply", "--data-older-than", "14d");
  t.check("chạy lại không còn gì để làm", /huỷ: 0/.test(again.stdout) && /xoá: 0 thư mục/.test(again.stdout), true);
}
{
  const ws = gcWs();
  const d = addRun(ws, "only-cancel", { ageDays: 5, jobs: [{ status: "pending" }], data: 100 });
  const r = gc(ws, "--apply");
  t.check("không có --data-older-than: chỉ huỷ job, không xoá gì", existsSync(join(d, "data", "big.bin")) && /huỷ: 1/.test(r.stdout) && !/xoá:/.test(r.stdout), true);
}

process.exit(t.finish() ? 0 : 1);
