#!/usr/bin/env node
/**
 * Codex giữa job (07/12): adapter đọc hạn mức trong file phiên của chính job; cửa
 * sổ 5 giờ hoặc tuần xuống dưới phần dự trữ thì cắt lượt, chạy lượt cứu handoff,
 * ghi `quotaStop` + ghi chú vào sổ và đặt dấu tới giờ hồi. Job chết vì hạn mức thì
 * đặt dấu "exhausted". Kèm hai sửa của lượt cứu/canh im: lượt cứu ghi awakeSec/
 * sleptSec và kết thúc chắc chắn sau lệnh cắt; lượt chưa có phản hồi đầu tiên sau
 * 5 phút giờ máy thức thì cắt, không lượt cứu.
 *
 * File phiên giả nằm trong CODEX_HOME tạm (`options.quotaWatch.home`), không đụng
 * `~/.codex` thật. Codex là fake-codex của tests/fixtures.
 *
 * Run: node plugins/agent-crew/tests/codex-quota-stop-and-rescue.test.mjs
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { addJob, createRun, readManifest } from "../scripts/crew-manifest.mjs";
import { codexRun, parseArgv } from "../scripts/codex-run.mjs";
import { RESCUE_END_AFTER_KILL_MS, runHandoffRescue } from "../scripts/codex-handoff-rescue.mjs";
import { FIRST_RESPONSE_MAX_MS, createLivenessProbe, isFirstResponse } from "../scripts/lib/codex-liveness.mjs";
import { CODEX_WATCH_MS, findRollout, readRolloutLimits, rolloutGroup, watchCodexQuota } from "../scripts/lib/codex-quota-watch.mjs";
import { readMarks } from "../scripts/lib/quota-budget.mjs";
import { FIXTURE_BIN, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("codex-quota-stop-and-rescue");
const THREAD = "01a04169-2763-79d1-9037-6dc85981fad1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIVE = Math.floor(Date.now() / 1000);

/** Một sự kiện token_count như file phiên Codex thật (hình đo 07/12). */
const tokenCount = (used5h, usedWeek, { credits = false } = {}) => JSON.stringify({
  timestamp: new Date().toISOString(), type: "event_msg",
  payload: {
    type: "token_count", info: { total_token_usage: { input_tokens: 1 } },
    rate_limits: {
      limit_id: "codex", limit_name: null,
      primary: { used_percent: used5h, window_minutes: 300, resets_at: LIVE + 2 * 3600 },
      secondary: { used_percent: usedWeek, window_minutes: 10080, resets_at: LIVE + 4 * 86400 },
      credits: { has_credits: credits, unlimited: false, balance: null },
      spend_control_reached: null, plan_type: "team", rate_limit_reached_type: null,
    },
  },
});
function codexHome(lines, { thread = THREAD, day = "2026/12/07" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  const dir = join(home, "sessions", ...day.split("/"));
  mkdirSync(dir, { recursive: true });
  // Dòng đầu bị cắt giả lập đuôi file đọc giữa chừng.
  writeFileSync(join(dir, `rollout-2026-12-07T10-10-54-${thread}.jsonl`), `{"cut": tru\n${lines.join("\n")}\n`);
  return home;
}

// --- đọc file phiên ---------------------------------------------------------------------
{
  const home = codexHome([tokenCount(20, 50), '{"type":"response_item"}', tokenCount(91, 60)], { day: "2026/11/30" });
  mkdirSync(join(home, "sessions", "2026", "12", "07"), { recursive: true });
  const path = findRollout(THREAD, { home });
  t.check("tìm file phiên theo threadId, cả ở thư mục ngày cũ (thread được nối)", path?.endsWith(`-${THREAD}.jsonl`), true);
  t.check("thread lạ → không có file", findRollout("khong-co", { home }), null);
  const r = readRolloutLimits(path);
  t.check("đọc số mới nhất trong đuôi file: 5h còn 9%, tuần còn 40%",
    r.group.buckets.map((b) => `${b.window}=${Math.round(b.remaining * 100)}`).join(","), "5h=9,tuần=40");
  t.check("có credits → nhóm overflow", rolloutGroup(JSON.parse(tokenCount(99, 0, { credits: true })).payload.rate_limits).overflow, true);
  const shaped = codexHome([JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { other: 1 } } })], { thread: "t-reshaped" });
  t.check("token_count không có rate_limits đọc được → báo đổi hình", readRolloutLimits(findRollout("t-reshaped", { home: shaped })).reshaped, true);
  t.check("nhịp đọc khi job chạy: 20 giây", CODEX_WATCH_MS, 20_000);
}

// --- bộ canh: dưới dự trữ thì báo một lần, ghi dấu + sổ ---------------------------------------
function runWith(name, ws = tmpWorkspace(`qwatch-${name}-`)) {
  const runDir = join(ws, "tasks", "t", "reports", `crew-${name}`);
  const { manifestPath } = createRun({ runDir, runId: name, task: "t", workspace: ws, depth: 0 });
  const ev = `tasks/t/reports/crew-${name}/worker-codex-1.md`;
  addJob(manifestPath, { worker: "codex", role: "owner", title: name, evidence: ev });
  return { ws, manifestPath, ev };
}
{
  const s = runWith("unit");
  const home = codexHome([tokenCount(95, 30)]);
  const fired = [];
  const w = watchCodexQuota({
    options: { manifest: s.manifestPath, job: "1", quotaWatch: { intervalMs: 30, home, env: {} } },
    workspace: s.ws, threadId: () => THREAD, onLow: (stop) => fired.push(stop),
  });
  await sleep(250);
  w.stop();
  t.check("5h còn 5% < dự trữ 10% → báo đúng một lần", `${fired.length}|${fired[0]?.window}|${fired[0]?.jobs}`, "1|5h|1");
  const job = readManifest(s.manifestPath).jobs[0];
  t.check("...sổ ghi quotaStop (cửa sổ, còn, dự trữ, giờ hồi)", `${job.quotaStop?.window}|${job.quotaStop?.remaining}|${job.quotaStop?.reserve}|${Boolean(job.quotaStop?.resetsAt)}`, "5h|0.05|0.1|true");
  t.check("...và một dòng ghi chú dừng vì hạn mức", (job.notes ?? []).some((n) => n.startsWith("dừng vì hạn mức: 5h còn 5% < dự trữ 10%")), true);
  const m = readMarks(s.ws, "codex")[0];
  t.check("...đặt dấu reserve tới giờ hồi", `${m?.reason}|${m?.window}|${m?.resetsAt === job.quotaStop.resetsAt}|${m?.run}|${m?.seq}`, "reserve|5h|true|unit|1");
}
{
  const s = runWith("credits");
  const home = codexHome([tokenCount(99, 99, { credits: true })]);
  let fired = 0;
  const w = watchCodexQuota({ options: { quotaWatch: { intervalMs: 30, home, env: {} } }, workspace: s.ws, threadId: () => THREAD, onLow: () => { fired += 1; } });
  await sleep(200);
  w.stop();
  t.check("tài khoản có credits → không dừng giữa job", fired, 0);
  const off = watchCodexQuota({ options: { quotaWatch: { intervalMs: 30, home: codexHome([tokenCount(99, 99)]), env: { CREW_QUOTA_CHECK: "off" } } }, workspace: s.ws, threadId: () => THREAD, onLow: () => { fired += 1; } });
  await sleep(200);
  off.stop();
  t.check("CREW_QUOTA_CHECK=off (từ --quota-check off) → không canh", fired, 0);
}
{
  const s = runWith("nofile");
  const notes = [];
  const w = watchCodexQuota({
    options: { quotaWatch: { intervalMs: 20, home: mkdtempSync(join(tmpdir(), "codex-empty-")), env: {} } },
    workspace: s.ws, threadId: () => THREAD, stream: { note: (l) => notes.push(l) },
  });
  await sleep(250);
  w.stop();
  t.check("không thấy file phiên → ghi một dòng, không canh", notes.filter((n) => n.startsWith("không thấy file phiên Codex")).length, 1);
}

// --- codex-run thật: cắt lượt khi rollout xuống dưới dự trữ, rồi lượt cứu ----------------------
process.env.PATH = `${FIXTURE_BIN}:${process.env.PATH}`;
async function codexJob(name, mode, { home, extraArgs = [], env = {}, options = {} } = {}) {
  const s = runWith(name);
  const brief = writeFile(join(s.ws, `brief-${name}.md`), "làm việc dài\n");
  const mark = join(tmpdir(), `crew-quota-rescue-${process.pid}-${name}.mark`);
  Object.assign(process.env, { FAKE_MODE: mode, FAKE_EVIDENCE: join(s.ws, s.ev), FAKE_RESCUE_MARK: mark, ...env });
  const opts = {
    ...parseArgv(["--prompt-file", brief, "--evidence", s.ev, "--workspace", s.ws, "--timeout", "60s", "--manifest", s.manifestPath, "--job", "1", ...extraArgs]),
    quotaWatch: { intervalMs: 200, home, env: {} },
    ...options,
  };
  let r;
  const t0 = Date.now();
  try { r = await codexRun(opts); } catch (err) { r = { status: "error", error: err.message, handoffRescue: err.handoffRescue }; }
  const calls = existsSync(mark) ? readFileSync(mark, "utf8").trim().split("\n").filter(Boolean) : [];
  return { s, r, ms: Date.now() - t0, calls, job: readManifest(s.manifestPath).jobs[0] };
}
{
  const { r, calls, job, s, ms } = await codexJob("cut", "hang_handoff", { home: codexHome([tokenCount(94, 20)]) });
  t.check("rollout 5h còn 6% < 10% → Codex bị cắt giữa job (trước --timeout 60s)", ms < 30_000 && /hạn mức Codex 5h còn 6% < dự trữ 10%/.test(r.killedFor ?? ""), true);
  t.check("...chạy lượt cứu handoff đúng một lần trên cùng thread", calls.length === 1 && calls[0].includes(`resume ${THREAD}`), true);
  t.check("...job ra continue (cần người nối), không failed", r.status, "continue");
  t.check("...kết quả mang quotaStop", r.quotaStop?.window, "5h");
  t.check("...sổ ghi quotaStop và ghi chú", `${job.quotaStop?.window}|${(job.notes ?? []).some((n) => n.startsWith("dừng vì hạn mức"))}`, "5h|true");
  t.check("...dấu chặn job mới tới giờ hồi", readMarks(s.ws, "codex")[0]?.reason, "reserve");
  t.check("...lượt cứu ghi awakeSec/sleptSec", Number.isFinite(r.handoffRescue?.awakeSec) && r.handoffRescue?.sleptSec === 0, true);
}
{
  const { r, calls } = await codexJob("enough", "thread", { home: codexHome([tokenCount(40, 20)]) });
  t.check("rollout còn đủ → job chạy tới cuối, không cắt, không lượt cứu", `${r.status}|${calls.length}|${r.quotaStop ?? null}`, "done|0|null");
}
{
  const { r, s } = await codexJob("died", "out_of_credits", { home: codexHome([tokenCount(100, 30)]) });
  const m = readMarks(s.ws, "codex")[0];
  t.check("job chết vì hạn mức → failed", r.status, "error");
  t.check("...đặt dấu exhausted với giờ hồi từ file phiên", `${m?.reason}|${m?.window}|${Boolean(m?.resetsAt)}`, "exhausted|5h|true");
}

// --- lượt chưa có phản hồi đầu tiên ------------------------------------------------------------
{
  t.check("thread.started/turn.started không phải phản hồi", `${isFirstResponse('{"type":"thread.started"}')}|${isFirstResponse('{"type":"turn.started"}')}`, "false|false");
  t.check("item.started / turn.completed là phản hồi", `${isFirstResponse('{"type":"item.started"}')}|${isFirstResponse('{"type":"turn.completed"}')}`, "true|true");
  t.check("trần phản hồi đầu: 5 phút", FIRST_RESPONSE_MAX_MS, 300_000);
  // ps/lsof/nettop giả: cây đang tốn CPU — trước đây là "còn sống".
  let cpu = 0;
  const probe = createLivenessProbe(100, {
    ps: () => { cpu += 5; return `100 1 0:${String(cpu).padStart(2, "0")}.00 codex`; }, hasSockets: () => false, nettop: async () => null, wait: async () => {},
  });
  const dead = await probe.check({ silentMs: 5 * 60_000, answered: false });
  t.check("chưa phản hồi đầu sau 5 phút giờ thức → chết dù còn CPU", `${dead.alive}|${dead.kind}`, "false|no-first-response");
  t.check("...lý do nói rõ", /không có phản hồi đầu tiên sau 300s giờ máy thức/.test(dead.reason), true);
  t.check("đã có phản hồi → xét CPU như cũ", (await probe.check({ silentMs: 5 * 60_000, answered: true })).alive, true);
  t.check("chưa phản hồi mà mới 4 phút → xét CPU như cũ", (await probe.check({ silentMs: 4 * 60_000, answered: false })).alive, true);

  const seen = [];
  const liveness = { check: async (a) => { seen.push(a.answered); return { alive: false, reason: "không có phản hồi đầu tiên (giả)" }; } };
  const { r, calls } = await codexJob("first", "hang_silent", { home: codexHome([]), extraArgs: ["--idle-timeout", "1s"], options: { liveness } });
  t.check("codex-run hỏi canh im với answered=false khi mới có thread.started", seen[0], false);
  t.check("...cắt vì không phản hồi đầu thì không có lượt cứu", `${calls.length}|${r.handoffRescue ?? null}`, "0|null");
}

// --- lượt cứu kết thúc chắc chắn sau lệnh cắt ---------------------------------------------------
{
  t.check("trần kết thúc sau lệnh cắt: 10 giây", RESCUE_END_AFTER_KILL_MS, 10_000);
  // Tiến trình con giả không bao giờ báo thoát, kể cả sau SIGKILL.
  const fakeChild = () => {
    const c = new EventEmitter();
    Object.assign(c, { pid: 999_999_999, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
    return c;
  };
  const ws = tmpWorkspace("rescue-end-");
  const notes = [];
  const t0 = Date.now();
  const res = await runHandoffRescue({
    args: [], prompt: "x", workspace: ws, evidenceAbs: join(ws, "khong-co.md"), stream: { note: (l) => notes.push(l), write: () => {} },
    hardMs: 150, idleMs: 60_000, sleepTickMs: 20, spawnFn: fakeChild, endAfterKillMs: 300,
  });
  const took = Date.now() - t0;
  t.check("tiến trình không báo thoát → lượt cứu vẫn kết thúc ngay sau trần sau lệnh cắt", took < 2_000 && /exceeded/.test(res.killedFor ?? ""), true);
  t.check("...ghi rõ lý do kết thúc", notes.some((n) => n.includes("không báo thoát")), true);
  t.check("...có awakeSec/sleptSec", `${Number.isFinite(res.awakeSec)}|${res.sleptSec}`, "true|0");
}

process.exit(t.finish() ? 0 : 1);
