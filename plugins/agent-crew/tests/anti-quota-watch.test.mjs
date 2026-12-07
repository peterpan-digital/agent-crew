#!/usr/bin/env node
/**
 * Antigravity giữa job (07/12): nhóm model của job xuống dưới 5% thì adapter chỉ
 * cảnh báo, ghi chú vào sổ và đặt dấu cho nhóm đó; job KHÔNG bị cắt (cắt agy thì
 * mất conversation_id, không nối được để viết handoff). Job chết vì hạn mức thì
 * đặt dấu "exhausted". Dấu chặn job mới vào nhóm đó ở cổng `crew run`.
 *
 * Bộ đọc quota được tiêm (`options.quotaWatch.read`), agy là fake-agy.
 *
 * Run: node plugins/agent-crew/tests/anti-quota-watch.test.mjs
 */
import { join } from "node:path";
import { addJob, createRun, readManifest } from "../scripts/crew-manifest.mjs";
import { antiRun } from "../scripts/anti-run.mjs";
import { ANTI_WATCH_MS } from "../scripts/lib/anti-quota-watch.mjs";
import { readMarks } from "../scripts/lib/quota-budget.mjs";
import { launchQuotaRules } from "../scripts/lib/quota-launch-rules.mjs";
import { QUOTA_EXIT } from "../scripts/lib/worker-quota-verdict.mjs";
import { FIXTURE_BIN, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("anti-quota-watch");
const MODEL = "gemini-3.8-flash-medium";
const inH = (h) => new Date(Date.now() + h * 3600_000);
const quota = (gemini5h, claude5h = 0.9) => ({
  ok: true, worker: "antigravity", resetCredits: 0,
  groups: [
    { name: "Gemini Models", labels: ["Gemini Models"], models: null, isDefault: false, blocked: false, overflow: false,
      buckets: [{ window: "5h", remaining: gemini5h, resetsAt: inH(2) }, { window: "tuần", remaining: 0.5, resetsAt: inH(80) }] },
    { name: "Claude and GPT models", labels: ["Claude and GPT models"], models: null, isDefault: false, blocked: false, overflow: false,
      buckets: [{ window: "5h", remaining: claude5h, resetsAt: inH(2) }] },
  ],
});

process.env.PATH = `${FIXTURE_BIN}:${process.env.PATH}`;
async function antiJob(name, mode, { read, env = {}, sleepSec = "1.5" } = {}) {
  const ws = tmpWorkspace(`anti-qw-${name}-`);
  const runDir = join(ws, "tasks", "t", "reports", `crew-${name}`);
  const { manifestPath } = createRun({ runDir, runId: name, task: "t", workspace: ws, depth: 0 });
  const ev = `tasks/t/reports/crew-${name}/worker-anti-1.md`;
  addJob(manifestPath, { worker: "antigravity", role: "owner", title: name, evidence: ev, model: MODEL });
  const brief = writeFile(join(runDir, "brief-anti-1.md"), "làm việc\n");
  Object.assign(process.env, { FAKE_MODE: mode, FAKE_EVIDENCE: join(ws, ev), FAKE_SLEEP_SEC: sleepSec });
  const logs = [];
  let r;
  try {
    r = await antiRun({
      mode: "headless", promptFile: brief, evidence: ev, workspace: ws, timeout: "60s", model: MODEL,
      manifest: manifestPath, job: "1",
      quotaWatch: { intervalMs: 100, read, env, log: (l) => logs.push(l) },
    });
  } catch (err) {
    r = { status: "error", error: err.message };
  }
  return { ws, r, logs, job: readManifest(manifestPath).jobs[0] };
}

t.check("nhịp đọc Anti khi job chạy: 3 phút", ANTI_WATCH_MS, 180_000);
{
  let reads = 0;
  const { ws, r, logs, job } = await antiJob("low", "slow_ok", { read: async () => { reads += 1; return quota(0.03); } });
  t.check("nhóm Gemini của job còn 3% < 5% → job KHÔNG bị cắt, chạy xong DONE", r.status, "done");
  t.check("...đã đọc quota giữa job", reads >= 2, true);
  t.check("...cảnh báo đúng một lần", logs.filter((l) => l.includes("hạn mức Anti Gemini Models 5h còn 3%")).length, 1);
  t.check("...ghi chú vào sổ", (job.notes ?? []).some((n) => n.includes("job chạy tiếp (Anti không dừng có handoff được)")), true);
  const marks = readMarks(ws, "antigravity");
  t.check("...đặt dấu cho đúng nhóm Gemini", marks.map((m) => `${m.group}:${m.reason}:${m.window}`).join(","), "Gemini Models:low:5h");
  const gate = (g5h) => launchQuotaRules({ workspace: ws, worker: "antigravity", quota: quota(g5h), model: MODEL });
  t.check("...dấu chặn job Gemini mới ở cổng (exit 5)", gate(0.03).refuse, QUOTA_EXIT);
  t.check("...job Claude không bị dấu nhóm Gemini chặn", launchQuotaRules({ workspace: ws, worker: "antigravity", quota: quota(0.03), model: "claude-sonnet-5-5" }).refuse, null);
  t.check("...nhóm Gemini hồi thì dấu tự gỡ", `${gate(0.95).refuse}|${readMarks(ws, "antigravity").length}`, "null|0");
}
{
  const { ws, logs } = await antiJob("ok", "slow_ok", { read: async () => quota(0.6), sleepSec: "0.5" });
  t.check("nhóm còn nhiều → không cảnh báo, không dấu", `${logs.length}|${readMarks(ws, "antigravity").length}`, "0|0");
}
{
  const { ws, logs } = await antiJob("off", "slow_ok", { read: async () => quota(0.01), env: { CREW_QUOTA_CHECK: "off" }, sleepSec: "0.5" });
  t.check("--quota-check off → không canh giữa job", `${logs.length}|${readMarks(ws, "antigravity").length}`, "0|0");
}
{
  const { ws } = await antiJob("unreadable", "slow_ok", { read: async () => ({ ok: false, worker: "antigravity", error: "agy: not signed in" }), sleepSec: "0.5" });
  t.check("không đọc được quota → im lặng, không dấu", readMarks(ws, "antigravity").length, 0);
}
{
  const { ws, r } = await antiJob("died", "quota_exhausted", { read: async () => quota(0) });
  const m = readMarks(ws, "antigravity");
  t.check("agy chết vì hết hạn mức → job failed", r.status, "error");
  t.check("...đặt dấu exhausted cho nhóm Gemini", m.map((x) => `${x.group}:${x.reason}`).join(","), "Gemini Models:exhausted");
}

process.exit(t.finish() ? 0 : 1);
