#!/usr/bin/env node
/**
 * Ngân sách hạn mức lúc bắn (07/12): phần dự trữ tăng theo số job, sàn lúc bắn,
 * nhịp tuần chặn job lớn, dấu "vừa chết vì hạn mức" chặn rồi tự gỡ khi hồi/TTL,
 * số job cùng lúc trên cả workspace + vé bắn, khoá config `maxConcurrent`, và
 * `--quota-check off` vượt mọi cổng mới.
 *
 * Cổng được kiểm qua `bin/crew.mjs` thật với codex/agy giả (FAKE_CODEX_QUOTA,
 * FAKE_AGY_QUOTA), như worker-quota.test.mjs.
 *
 * Run: node plugins/agent-crew/tests/quota-budget-and-launch-gates.test.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addJob, createRun, readManifest, updateJob } from "../scripts/crew-manifest.mjs";
import {
  BIG_JOB_WEEK_POINTS, belowReserve, clearMark, liveMark, markIsLive, markRecovered, markerPath, noteDailyPace, readMarks,
  reserveFor, weeklyPace, writeMark,
} from "../scripts/lib/quota-budget.mjs";
import {
  CONCURRENCY_EXIT, DEFAULT_MAX_CONCURRENT, busyJobs, claimLaunch, jobKey, normalizeMaxConcurrent,
} from "../scripts/lib/concurrent-jobs-gate.mjs";
import { loadCrewConfig } from "../scripts/lib/crew-config.mjs";
import { QUOTA_EXIT } from "../scripts/lib/worker-quota-verdict.mjs";
import { quota as quotaCommand } from "../scripts/cli/quota-command.mjs";
import { CONFIG_NAME, LEGACY_LAYOUT } from "../scripts/lib/crew-layout.mjs";
import { FIXTURE_BIN, MODULE_ROOT, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("quota-budget-and-launch-gates");
const CREW = join(MODULE_ROOT, "bin", "crew.mjs");
const MIN = 60_000;
const DAY = 86_400_000;
const NOW = new Date("2026-12-07T09:00:00+07:00");
const bucket = (window, remaining, resetsAt) => ({ window, remaining, resetsAt });
const group = (b5, bw, extra = {}) => ({ name: "hạn mức chung", models: null, isDefault: true, blocked: false, overflow: false, buckets: [b5, bw].filter(Boolean), ...extra });
const near = (a, b) => Math.abs(a - b) < 1e-9;

// --- phần dự trữ theo số job --------------------------------------------------------------
t.check("dự trữ 5h: 1 job 10%, 2 job 12%, 3 job 18%",
  [1, 2, 3].map((n) => Math.round(reserveFor("5h", n) * 1000) / 10).join(","), "10,12,18");
t.check("dự trữ tuần: 1 job 3%, 2 job 3%, 3 job 4,5%",
  [1, 2, 3].map((n) => Math.round(reserveFor("tuần", n) * 1000) / 10).join(","), "3,3,4.5");
{
  const g = group(bucket("5h", 0.11, new Date(NOW.getTime() + 2 * 3600_000)), bucket("tuần", 0.5, new Date(NOW.getTime() + 3 * DAY)));
  t.check("5h còn 11%: 1 job đủ dự trữ", belowReserve(g, { jobs: 1, now: NOW }), null);
  const low = belowReserve(g, { jobs: 2, now: NOW });
  t.check("5h còn 11%: 2 job thì thiếu (dự trữ 12%)", `${low?.window}|${near(low?.reserve, 0.12)}`, "5h|true");
  t.check("nhóm có credits không bao giờ thiếu", belowReserve({ ...g, overflow: true }, { jobs: 3, now: NOW }), null);
  const passed = group(bucket("5h", 0.01, new Date(NOW.getTime() - MIN)), null);
  t.check("cửa sổ đã qua giờ hồi coi như đầy", belowReserve(passed, { jobs: 1, now: NOW }), null);
}

// --- nhịp tuần -----------------------------------------------------------------------------
{
  // Sáng 07/12: tuần còn 9%, hơn 3 ngày nữa hồi → 2,8 điểm mỗi ngày < 3: job lớn bị từ chối.
  const g = group(null, bucket("tuần", 0.09, new Date(NOW.getTime() + 3.2 * DAY)));
  const p = weeklyPace(g, { now: NOW });
  t.check("nhịp tuần: 9% / 3,2 ngày = 2,8 điểm mỗi ngày", Math.round(p.perDay * 1000) / 10, 2.8);
  t.check("...dưới mức một job ăn (3 điểm)", p.perDay < BIG_JOB_WEEK_POINTS, true);
  const last = weeklyPace(group(null, bucket("tuần", 0.09, new Date(NOW.getTime() + 0.2 * DAY))), { now: NOW });
  t.check("còn dưới một ngày thì tính một ngày", Math.round(last.perDay * 100), 9);
}

// --- dấu: ghi, sống, TTL, hồi ------------------------------------------------------------------
{
  const ws = tmpWorkspace("marks-");
  const reset = new Date(NOW.getTime() + 2 * 3600_000);
  const m = writeMark(ws, "codex", { reason: "exhausted", low: { window: "5h", remaining: 0.02, resetsAt: reset }, run: "r1", seq: 3, now: NOW });
  t.check("dấu ghi vào stateDir của layout", existsSync(markerPath(ws, "codex")) && markerPath(ws, "codex").includes("_state"), true);
  t.check("dấu còn sống tới giờ hồi", markIsLive(m, new Date(reset.getTime() - MIN)), true);
  t.check("...qua giờ hồi thì hết", markIsLive(m, new Date(reset.getTime() + MIN)), false);
  t.check("dấu `*` áp cho mọi nhóm", liveMark(readMarks(ws, "codex"), ["bất kỳ"], NOW)?.seq, 3);
  const noReset = writeMark(ws, "antigravity", { group: "Gemini Models", reason: "exhausted", now: NOW });
  t.check("dấu không rõ giờ hồi sống 30 phút", `${markIsLive(noReset, new Date(NOW.getTime() + 29 * MIN))}|${markIsLive(noReset, new Date(NOW.getTime() + 31 * MIN))}`, "true|false");
  t.check("dấu theo nhóm chỉ áp cho nhóm đó", liveMark(readMarks(ws, "antigravity"), ["Claude and GPT models"], NOW), null);
  clearMark(ws, "antigravity", "Gemini Models", NOW);
  t.check("gỡ dấu cuối cùng thì xoá file", existsSync(markerPath(ws, "antigravity")), false);

  const same = group(bucket("5h", 0.02, reset), null);
  t.check("chưa hồi: cùng cửa sổ, cùng phần còn lại", markRecovered(m, same, NOW), false);
  t.check("đã hồi: phần còn lại cao hơn lúc đặt dấu (owner dùng lượt reset)", markRecovered(m, group(bucket("5h", 0.6, reset), null), NOW), true);
  t.check("đã hồi: giờ hồi đã sang cửa sổ mới", markRecovered(m, group(bucket("5h", 0.02, new Date(reset.getTime() + 5 * 3600_000)), null), NOW), true);
  t.check("đã hồi: qua giờ hồi", markRecovered(m, same, new Date(reset.getTime() + MIN)), true);
  // Dấu dừng-vì-dự-trữ đặt lúc 2 job chạy (5h 11% < 12%): còn 1 job thì sàn 10% đã qua, nhưng cửa sổ chưa hồi.
  const reserve = { window: "5h", remaining: 0.11, resetsAt: reset.toISOString(), at: NOW.toISOString(), reason: "reserve", group: "*" };
  t.check("dấu dừng-vì-dự-trữ không gỡ khi chỉ số job giảm", markRecovered(reserve, group(bucket("5h", 0.11, reset), null), NOW), false);
}

// --- khoá config maxConcurrent ------------------------------------------------------------
{
  const fail = (msg) => { throw new Error(msg); };
  t.check("mặc định Codex 2, Antigravity 3", `${DEFAULT_MAX_CONCURRENT.codex}/${DEFAULT_MAX_CONCURRENT.antigravity}`, "2/3");
  t.check("ghi đè một worker, worker kia giữ mặc định", JSON.stringify(normalizeMaxConcurrent({ codex: 1 }, fail)), '{"codex":1,"antigravity":3}');
  const threw = (v) => { try { normalizeMaxConcurrent(v, fail); return false; } catch { return true; } };
  t.check("khoá lạ / số âm / số lẻ bị từ chối", `${threw({ claude: 1 })}|${threw({ codex: -1 })}|${threw({ codex: 1.5 })}`, "true|true|true");
  const ws = tmpWorkspace("cfg-");
  writeFileSync(join(ws, CONFIG_NAME), `${JSON.stringify({ ...LEGACY_LAYOUT, maxConcurrent: { codex: 0 } })}\n`);
  t.check("crew.config.json nhận khoá maxConcurrent", loadCrewConfig(ws).maxConcurrent.codex, 0);
}

// --- cổng qua crew run thật -----------------------------------------------------------------
const LIVE = Math.floor(Date.now() / 1000);
const codexLimits = (used5h, usedWeek, { weekDays = 6, credits = false } = {}) => ({
  limitId: "codex", limitName: null, normalModelSlug: null,
  primary: { usedPercent: used5h, windowDurationMins: 300, resetsAt: LIVE + 3 * 3600 },
  secondary: { usedPercent: usedWeek, windowDurationMins: 10080, resetsAt: LIVE + Math.round(weekDays * 86400) },
  credits: { hasCredits: credits, unlimited: false, balance: null },
  spendControlReached: false, rateLimitReachedType: null,
});
const codexQuota = (...a) => JSON.stringify({
  ordinaryUsageAllowed: true, rateLimits: codexLimits(...a), rateLimitsByLimitId: { codex: codexLimits(...a) },
  rateLimitResetCredits: { availableCount: 0, credits: [] },
});
const FULL = codexQuota(10, 10);
const REL = (run) => `tasks/t/reports/crew-${run}`;

function setup(name, { worker = "codex", effort = null, ws = null } = {}) {
  const w = ws ?? tmpWorkspace(`gate-${name}-`);
  const runDir = join(w, ...REL(name).split("/"));
  const { manifestPath } = createRun({ runDir, runId: name, task: "t", workspace: w, depth: 0 });
  const short = worker === "codex" ? "codex" : "anti";
  addJob(manifestPath, {
    worker, role: "owner", title: "việc", evidence: `${REL(name)}/worker-${short}-1.md`,
    ...(worker === "antigravity" ? { model: "gemini-3.8-flash-medium" } : {}), ...(effort ? { effort } : {}),
  });
  const brief = writeFile(join(runDir, `brief-${short}-1.md`), "làm việc\n");
  return { ws: w, manifestPath, brief, evidence: join(w, ...`${REL(name)}/worker-${short}-1.md`.split("/")) };
}
/** Một job `running` ở sổ khác của cùng workspace. */
function runningElsewhere(ws, name, { worker = "codex", startedAt = new Date(), timeoutMs = 30 * MIN } = {}) {
  const s = setup(name, { worker, ws });
  updateJob(s.manifestPath, 1, { status: "running", startedAt: startedAt.toISOString(), timeoutMs });
  return s;
}
function crewRun(s, worker, { extra = [], env = {} } = {}) {
  const p = spawnSync(process.execPath, [CREW, "run", worker, "--manifest", s.manifestPath, "--job", "1", "--prompt-file", s.brief, "--timeout", "60s", ...extra], {
    cwd: s.ws, encoding: "utf8", timeout: 90_000,
    env: { ...process.env, CREW_QUOTA_CHECK: "", PATH: `${FIXTURE_BIN}:${process.env.PATH}`, FAKE_MODE: "ok", FAKE_EVIDENCE: s.evidence, ...env },
  });
  return { exit: p.status, err: p.stderr ?? "" };
}
const manifestText = (s) => readFileSync(s.manifestPath, "utf8");
const status = (s) => readManifest(s.manifestPath).jobs[0].status;

// (a) dấu hết hạn mức còn hiệu lực → exit 5, sổ không đổi
{
  const s = setup("marked");
  writeMark(s.ws, "codex", { reason: "exhausted", low: { window: "5h", remaining: 0.02, resetsAt: new Date((LIVE + 3 * 3600) * 1000) }, run: "khac", seq: 2 });
  const before = manifestText(s);
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(98, 10) } });
  t.check("dấu còn hiệu lực → crew run codex exit 5", r.exit, QUOTA_EXIT);
  t.check("...sổ không đổi (byte như cũ)", manifestText(s) === before, true);
  t.check("...worker không chạy", existsSync(s.evidence), false);
  t.check("...nói job nào vừa chết và giờ hồi", /chết vì hết hạn mức[^\n]*khac#2[^\n]*hồi \d\d:\d\d/.test(r.err), true);
}
{
  const s = setup("unread");
  writeMark(s.ws, "codex", { reason: "exhausted", low: { window: "5h", remaining: 0.02, resetsAt: new Date((LIVE + 3 * 3600) * 1000) } });
  const r = crewRun(s, "codex");
  t.check("dấu + không đọc được quota → exit 5 kèm giờ hồi", r.exit === QUOTA_EXIT && /Không đọc được quota Codex/.test(r.err) && status(s) === "pending", true);
}
{
  // Owner dùng lượt reset: cùng giờ hồi, phần còn lại lên 90% > 8% lúc đặt dấu → dấu tự gỡ, job bắn.
  const s = setup("recovered");
  writeMark(s.ws, "codex", { reason: "reserve", low: { window: "5h", remaining: 0.08, resetsAt: new Date((LIVE + 3 * 3600) * 1000) } });
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: FULL } });
  t.check("cửa sổ đã hồi → dấu tự gỡ, bắn", `${r.exit}|${status(s)}`, "0|done");
  t.check("...file dấu đã xoá", existsSync(markerPath(s.ws, "codex")), false);
  t.check("...stderr nói đã gỡ dấu", /gỡ dấu hạn mức Codex/.test(r.err), true);
}
{
  // Dấu không rõ giờ hồi, ghi 31 phút trước: đã hết TTL, không chặn.
  const s = setup("ttl");
  writeMark(s.ws, "codex", { reason: "exhausted", now: new Date(Date.now() - 31 * MIN) });
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: FULL } });
  t.check("dấu quá TTL 30 phút → bắn", r.exit, 0);
}

// sàn lúc bắn
{
  const s = setup("floor");
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(91, 10) } });
  t.check("5h còn 9%, chưa job nào chạy → dưới sàn 10%, exit 5", `${r.exit}|${status(s)}`, `${QUOTA_EXIT}|pending`);
  t.check("...nói rõ phần dự trữ", /dưới phần dự trữ[\s\S]*5h còn 9% < dự trữ 10% cho 1 job/.test(r.err), true);
}
{
  const s = setup("floor2");
  runningElsewhere(s.ws, "other1");
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(89, 10) } });
  t.check("5h còn 11%, đã có 1 job chạy → dự trữ cho 2 job là 12%, exit 5", r.exit === QUOTA_EXIT && /dự trữ 12% cho 2 job/.test(r.err), true);
  const alone = setup("floor-alone");
  t.check("5h còn 11%, chạy một mình → bắn", crewRun(alone, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(89, 10) } }).exit, 0);
}
{
  const s = setup("credits");
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(95, 10, { credits: true }) } });
  t.check("có credits → không áp sàn, bắn", r.exit, 0);
}

// nhịp tuần
{
  const big = setup("pace-big", { effort: "high" });
  // Tuần còn 20% (trên trần 15% của luật job lớn cũ) nhưng 6,9 ngày nữa mới hồi: 2,9 điểm mỗi ngày.
  const r = crewRun(big, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(10, 80, { weekDays: 6.9 }) } });
  t.check("tuần 20% / 6,9 ngày, job effort high → exit 5", `${r.exit}|${status(big)}`, `${QUOTA_EXIT}|pending`);
  t.check("...in nhịp tuần", /job lớn[\s\S]*nhịp tuần: còn 20%, 6,9 ngày nữa hồi → mỗi ngày 2,9 điểm/.test(r.err), true);
  const small = setup("pace-small");
  t.check("...cùng hạn mức, job thường vẫn bắn", crewRun(small, "codex", { env: { FAKE_CODEX_QUOTA: codexQuota(10, 80, { weekDays: 6.9 }) } }).exit, 0);
}

// (b) số job cùng lúc
{
  const s = setup("third");
  runningElsewhere(s.ws, "run-a");
  runningElsewhere(s.ws, "run-b");
  const before = manifestText(s);
  const r = crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: FULL } });
  t.check("đã có 2 job Codex running → job thứ ba exit 6", r.exit, CONCURRENCY_EXIT);
  t.check("...sổ không đổi", manifestText(s) === before, true);
  t.check("...in các job đang chạy", /run-a#1/.test(r.err) && /run-b#1/.test(r.err) && /tối đa 2/.test(r.err), true);
  const anti = setup("anti-free", { worker: "antigravity", ws: s.ws });
  const agyFull = JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.9, reset_time: new Date((LIVE + 3600) * 1000).toISOString() }] }] } } });
  t.check("...job Anti cùng workspace không bị đếm vào Codex", crewRun(anti, "anti", { env: { FAKE_AGY_QUOTA: agyFull } }).exit, 0);
}
{
  const s = setup("stale");
  runningElsewhere(s.ws, "corpse-a", { startedAt: new Date(Date.now() - 50 * MIN), timeoutMs: 30 * MIN });
  runningElsewhere(s.ws, "live-b");
  t.check("job running quá timeout + 10 phút không tính", crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: FULL } }).exit, 0);
}
{
  const s = setup("cfg-one");
  writeFileSync(join(s.ws, CONFIG_NAME), `${JSON.stringify({ ...LEGACY_LAYOUT, maxConcurrent: { codex: 1 } })}\n`);
  runningElsewhere(s.ws, "solo");
  t.check("maxConcurrent.codex = 1 → job thứ hai exit 6", crewRun(s, "codex", { env: { FAKE_CODEX_QUOTA: FULL } }).exit, CONCURRENCY_EXIT);
  const u = setup("cfg-zero");
  writeFileSync(join(u.ws, CONFIG_NAME), `${JSON.stringify({ ...LEGACY_LAYOUT, maxConcurrent: { codex: 0 } })}\n`);
  for (const n of ["z1", "z2", "z3"]) runningElsewhere(u.ws, n);
  t.check("maxConcurrent.codex = 0 → không giới hạn", crewRun(u, "codex", { env: { FAKE_CODEX_QUOTA: FULL } }).exit, 0);
}

// vé bắn: ba lệnh cùng giây
{
  const ws = tmpWorkspace("tickets-");
  const a = setup("t-a", { ws });
  const b = setup("t-b", { ws });
  const c = setup("t-c", { ws });
  const now = Date.now();
  const key = (s) => jobKey(s.manifestPath, 1);
  const ca = claimLaunch(ws, "codex", { self: key(a), max: 2, now });
  const cb = claimLaunch(ws, "codex", { self: key(b), max: 2, now });
  const cc = claimLaunch(ws, "codex", { self: key(c), max: 2, now });
  t.check("vé bắn: hai lệnh đầu được, lệnh thứ ba (cùng giây, chưa ai running) bị chặn", `${ca.ok}|${cb.ok}|${cc.ok}|${cc.busy?.length}`, "true|true|false|2");
  t.check("...gọi lại cùng job không tự chặn mình", claimLaunch(ws, "codex", { self: key(a), max: 2, now }).ok, true);
  updateJob(a.manifestPath, 1, { status: "running", startedAt: new Date(now).toISOString(), timeoutMs: 30 * MIN });
  t.check("...job đã running không bị đếm hai lần (vé + running)", busyJobs(ws, "codex", { self: key(c), now }).length, 2);
  cb.release();
  t.check("...vé trả lại thì lệnh thứ ba được", claimLaunch(ws, "codex", { self: key(c), max: 2, now }).ok, true);
  t.check("...vé quá 90 giây hết hạn", busyJobs(ws, "codex", { self: "x", now: now + 91_000 }).length, 1);
  const slice = claimLaunch(ws, "codex", { self: "lát-2", max: 2, exempt: true, now });
  t.check("lát thứ hai của --chain không bị cổng số job chặn", slice.ok, true);
}

// --quota-check off vượt mọi cổng mới
{
  const s = setup("off");
  runningElsewhere(s.ws, "o1");
  runningElsewhere(s.ws, "o2");
  writeMark(s.ws, "codex", { reason: "exhausted", low: { window: "5h", remaining: 0.02, resetsAt: new Date((LIVE + 3 * 3600) * 1000) } });
  const r = crewRun(s, "codex", { extra: ["--quota-check", "off"], env: { FAKE_CODEX_QUOTA: codexQuota(98, 98) } });
  t.check("--quota-check off: dấu + sàn + 2 job đang chạy → vẫn bắn", `${r.exit}|${status(s)}`, "0|done");
}

// --- crew quota: dòng nhịp tuần -----------------------------------------------------------------
{
  const ws = tmpWorkspace("pace-");
  const reader = (usedWeek) => async () => ({
    ok: true, worker: "codex", resetCredits: 0,
    groups: [group(bucket("5h", 0.9, new Date(NOW.getTime() + 3600_000)), bucket("tuần", 1 - usedWeek, new Date(NOW.getTime() + 3.2 * DAY)))],
  });
  const capture = async (usedWeek, now) => {
    let out = "";
    const write = process.stdout.write;
    process.stdout.write = (c) => { out += c; return true; };
    try { await quotaCommand(["--worker", "codex"], { cwd: ws, readers: { codex: reader(usedWeek) }, now }); } finally { process.stdout.write = write; }
    return out;
  };
  const first = await capture(0.85, NOW);
  t.check("crew quota in nhịp tuần", /nhịp tuần: còn 15%, 3,2 ngày nữa hồi → mỗi ngày 4,7 điểm; hôm nay đã dùng 0,0 điểm/.test(first), true);
  const later = await capture(0.91, new Date(NOW.getTime() + 2 * 3600_000));
  t.check("dùng quá phần của ngày → cảnh báo", /hôm nay đã dùng 6,0 điểm — VƯỢT phần của ngày/.test(later), true);
  const fresh = noteDailyPace(ws, "codex", "khác", weeklyPace(group(null, bucket("tuần", 0.5, new Date(NOW.getTime() + DAY))), { now: NOW }), NOW);
  t.check("nhóm mới: mốc đầu ngày là lần đọc đầu", fresh.usedToday, 0);
}

process.exit(t.finish() ? 0 : 1);
