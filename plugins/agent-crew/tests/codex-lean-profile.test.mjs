#!/usr/bin/env node
/**
 * Hồ sơ gọn cho Codex: bảy khoá `-c` bật mặc định, đứng sau `resume` trên lượt
 * `exec resume`, tắt bằng `--codex-profile full` hoặc `codexLean: false`; sổ ghi
 * `leanProfile`, token lượt gọi đầu và ngữ cảnh đỉnh (đọc từ rollout), và khoá gọn
 * mà Codex báo bỏ qua. Cảnh báo khi `--resume` một thread đã vượt ngưỡng ngữ cảnh.
 *
 * Run: node plugins/agent-crew/tests/codex-lean-profile.test.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addJob, createRun, readManifest, updateJob } from "../scripts/crew-manifest.mjs";
import {
  LEAN_ARGS, LEAN_CONFIG, codexContextConfig, collectIgnoredLeanKeys, readRolloutTokens,
} from "../scripts/lib/codex-lean-profile.mjs";
import { freshThreadBrief, resumeOverThresholdWarning } from "../scripts/lib/fresh-thread.mjs";
import { CONFIG_NAME } from "../scripts/lib/crew-layout.mjs";
import { FIXTURE_BIN, MODULE_ROOT, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("codex-lean-profile");
const ADAPTER = join(MODULE_ROOT, "scripts", "codex-run.mjs");
const CREW = join(MODULE_ROOT, "bin", "crew.mjs");
const RUN_REL = join("tasks", "t", "reports", "crew-test");
const THREAD = "01a24e7a-e624-7000-8000-000000000001";

function workspace(name, config) {
  const ws = tmpWorkspace(`lean-${name}-`);
  mkdirSync(join(ws, RUN_REL), { recursive: true });
  // Thêm vào config layout cũ mà tmpWorkspace đã ghi, không thay nó.
  if (config) writeFileSync(join(ws, CONFIG_NAME), JSON.stringify({ ...JSON.parse(readFileSync(join(ws, CONFIG_NAME), "utf8")), ...config }));
  return { ws, brief: writeFile(join(ws, "brief.md"), "do the thing\n"), codexHome: mkdtempSync(join(tmpdir(), "lean-codex-home-")) };
}

function run(w, { evidence, extra = [], mode = "argvdump", env = {}, manifest, job }) {
  const p = spawnSync("node", [
    ADAPTER, "--prompt-file", w.brief, "--evidence", evidence, "--workspace", w.ws, "--timeout", "60s",
    ...(manifest ? ["--manifest", manifest, "--job", String(job)] : []),
    ...extra,
  ], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${FIXTURE_BIN}:${process.env.PATH}`, CODEX_HOME: w.codexHome, FAKE_MODE: mode, FAKE_EVIDENCE: join(w.ws, evidence), ...env },
    timeout: 90_000,
  });
  return { exit: p.status, stderr: p.stderr ?? "" };
}
const argvOf = (w, evidence) => (readFileSync(join(w.ws, evidence), "utf8").match(/^ARGV=(.*)$/m)?.[1] ?? "").split(" ");
const leanCount = (tokens) => LEAN_CONFIG.filter((kv) => tokens.some((x, i) => x === kv && tokens[i - 1] === "-c")).length;

function manifestFor(w, name, evidence) {
  const runDir = join(w.ws, RUN_REL, name);
  mkdirSync(runDir, { recursive: true });
  const { manifestPath } = createRun({ runDir, runId: `crew-${name}`, task: "t", workspace: w.ws, depth: 0 });
  addJob(manifestPath, { worker: "codex", role: "assist", title: name, evidence });
  return manifestPath;
}

// --- argv -----------------------------------------------------------------------------------
{
  const w = workspace("argv");
  const plainEv = join(RUN_REL, "plain.md");
  run(w, { evidence: plainEv });
  const plain = argvOf(w, plainEv);
  t.check("mặc định: đủ 7 khoá gọn, mỗi khoá sau một -c", leanCount(plain), 7);
  t.check("...nằm liền một khối đúng thứ tự", plain.join(" ").includes(LEAN_ARGS.join(" ")), true);
  t.check("...trước -o (vị trí cha của exec, như -c mạng)", plain.indexOf(LEAN_CONFIG[6]) < plain.indexOf("-o"), true);

  const resumeEv = join(RUN_REL, "resume.md");
  run(w, { evidence: resumeEv, extra: ["--resume", "01a0-thread"] });
  const resumed = argvOf(w, resumeEv);
  const at = resumed.indexOf("resume");
  t.check("resume: đủ 7 khoá gọn", leanCount(resumed), 7);
  t.check("...và mọi khoá đứng SAU chữ resume (đứng trước thì Codex bỏ qua)",
    LEAN_CONFIG.every((kv) => resumed.indexOf(kv) > at + 1), true);
  t.check("...mỗi khoá đúng một lần", LEAN_CONFIG.every((kv) => resumed.filter((x) => x === kv).length === 1), true);

  const fullEv = join(RUN_REL, "full.md");
  run(w, { evidence: fullEv, extra: ["--codex-profile", "full"] });
  t.check("--codex-profile full: không khoá gọn nào", leanCount(argvOf(w, fullEv)), 0);
  const fullResumeEv = join(RUN_REL, "full-resume.md");
  run(w, { evidence: fullResumeEv, extra: ["--codex-profile", "full", "--resume", "01a0-thread"] });
  t.check("--codex-profile full trên resume: không khoá gọn nào", leanCount(argvOf(w, fullResumeEv)), 0);

  const leanEv = join(RUN_REL, "lean-flag.md");
  run(w, { evidence: leanEv, extra: ["--codex-profile", "lean"] });
  t.check("--codex-profile lean: như mặc định", leanCount(argvOf(w, leanEv)), 7);

  const bad = run(w, { evidence: join(RUN_REL, "bad.md"), extra: ["--codex-profile", "tiny"] });
  t.check("--codex-profile lạ bị từ chối", bad.exit !== 0 && bad.stderr.includes("--codex-profile"), true);
}

{
  const w = workspace("cfg-off", { codexLean: false });
  const ev = join(RUN_REL, "off.md");
  run(w, { evidence: ev });
  t.check("codexLean: false trong crew.config.json: không khoá gọn nào", leanCount(argvOf(w, ev)), 0);
  const ev2 = join(RUN_REL, "off-but-flag.md");
  run(w, { evidence: ev2, extra: ["--codex-profile", "lean"] });
  t.check("...cờ --codex-profile lean thắng config", leanCount(argvOf(w, ev2)), 7);
}

{
  const w = workspace("cfg-bad", { codexLean: "no" });
  const r = run(w, { evidence: join(RUN_REL, "bad.md") });
  t.check("codexLean không phải boolean: job bị từ chối", r.exit !== 0 && r.stderr.includes("codexLean"), true);
  const typo = workspace("cfg-typo", { codexLeen: false });
  const r2 = run(typo, { evidence: join(RUN_REL, "typo.md") });
  t.check("gõ sai tên khoá: crew.config.json bị từ chối", r2.exit !== 0 && r2.stderr.includes("codexLeen"), true);
  t.check("freshThreadTokens dưới sàn bị từ chối", (() => {
    try { codexContextConfig(workspace("cfg-low", { freshThreadTokens: 1000 }).ws); return false; } catch (err) { return err.message.includes("freshThreadTokens"); }
  })(), true);
  t.check("mặc định: gọn bật, ngưỡng 150.000", JSON.stringify(codexContextConfig(workspace("cfg-none").ws)), JSON.stringify({ codexLean: true, freshThreadTokens: 150_000 }));
}

// --- sổ job -----------------------------------------------------------------------------------
{
  const w = workspace("ledger");
  const ev1 = join(RUN_REL, "ledger-1.md");
  const m1 = manifestFor(w, "l1", ev1);
  run(w, { evidence: ev1, mode: "thread", manifest: m1, job: 1, env: { FAKE_THREAD_ID: THREAD, FAKE_ROLLOUT_TOKENS: "28649 31000 45000" } });
  const j1 = readManifest(m1).jobs[0];
  t.check("sổ ghi leanProfile true", j1.leanProfile, true);
  t.check("...token lượt gọi đầu từ sự kiện token_count đầu tiên của rollout", j1.firstCallInputTokens, 28649);
  t.check("...ngữ cảnh đỉnh của thread", j1.contextPeakTokens, 45000);
  t.check("...không có khoá bị bỏ qua thì không ghi field", j1.leanIgnored, undefined);

  // Job resume trên cùng thread: rollout đã có 3 lượt của job trước, lượt đầu của
  // job này là lượt thứ 4.
  const ev2 = join(RUN_REL, "ledger-2.md");
  const m2 = manifestFor(w, "l2", ev2);
  run(w, { evidence: ev2, mode: "thread", manifest: m2, job: 1, extra: ["--resume", THREAD], env: { FAKE_THREAD_ID: THREAD, FAKE_ROLLOUT_TOKENS: "52000 61000" } });
  const j2 = readManifest(m2).jobs[0];
  t.check("resume: token lượt đầu là lượt đầu của CHÍNH job này", j2.firstCallInputTokens, 52000);
  t.check("...ngữ cảnh đỉnh tính cả thread", j2.contextPeakTokens, 61000);

  const ev3 = join(RUN_REL, "ledger-3.md");
  const m3 = manifestFor(w, "l3", ev3);
  run(w, { evidence: ev3, mode: "thread", manifest: m3, job: 1, extra: ["--codex-profile", "full"], env: { FAKE_THREAD_ID: "01a0-full" } });
  const j3 = readManifest(m3).jobs[0];
  t.check("--codex-profile full: sổ ghi leanProfile false", j3.leanProfile, false);
  t.check("...không có rollout thì token là null, job vẫn xong", `${j3.firstCallInputTokens}/${j3.status}`, "null/done");

  const ev4 = join(RUN_REL, "ledger-4.md");
  const m4 = manifestFor(w, "l4", ev4);
  const r4 = run(w, { evidence: ev4, mode: "thread", manifest: m4, job: 1, env: { FAKE_THREAD_ID: "01a0-ign", FAKE_IGNORED_CONFIG: "mcp goals" } });
  const j4 = readManifest(m4).jobs[0];
  t.check("Codex báo bỏ qua khoá gọn: sổ ghi leanIgnored (không tính `mcp` của config.toml)", JSON.stringify(j4.leanIgnored), JSON.stringify(["goals"]));
  t.check("...và báo stderr", r4.stderr.includes("hồ sơ gọn: Codex báo bỏ qua goals"), true);
}

// --- hàm lẻ -------------------------------------------------------------------------------------
{
  const line = (k) => JSON.stringify({ type: "item.completed", item: { type: "error", message: `Codex is ignoring 1 unrecognized configuration setting.\n  user (/x/config.toml): \`${k}\` is ignored.` } });
  const got = new Set();
  for (const k of ["mcp", "features.goals", "agents", "skills.include_instructions", "web_search"]) collectIgnoredLeanKeys(line(k), got);
  t.check("collectIgnoredLeanKeys: chỉ khoá thuộc hồ sơ gọn (cả bảng cha)", [...got].join(","), "features.goals,agents,skills.include_instructions");

  const home = mkdtempSync(join(tmpdir(), "lean-roll-"));
  const day = join(home, "sessions", "2026", "11", "30");
  mkdirSync(day, { recursive: true });
  const ev = (n) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: n } } } });
  writeFileSync(join(day, "rollout-2026-11-30T09-00-00-abc.jsonl"), [JSON.stringify({ type: "session_meta" }), ev(100), ev(300), ev(200), JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } })].join("\n"));
  t.check("readRolloutTokens: lượt đầu, đỉnh, số lượt", JSON.stringify(readRolloutTokens("abc", { codexHome: home })), JSON.stringify({ calls: 3, firstCallTokens: 100, peakContextTokens: 300 }));
  t.check("...skip bỏ lượt của job trước", readRolloutTokens("abc", { codexHome: home, skip: 2 }).firstCallTokens, 200);
  t.check("...thread không có rollout → null", readRolloutTokens("nope", { codexHome: home }), null);
}

{
  const evText = "phần thân không được chép\n\n## Handoff\n### Đã xong\n- a\n### Đang dở\n- b\n### Bước kế tiếp\n- c\n### File đã đụng\n- x.txt\n\nStatus: CONTINUE\nSummary: còn dở\n";
  const args = { rootSeq: 1, slice: 3, rootBrief: "r/brief.md", rootBriefText: "BRIEF GỐC\n", prevEvidence: "r/w-2.md", prevEvidenceText: evText, evidence: "r/w-3.md", peak: 160000, threshold: 150000 };
  const brief = freshThreadBrief(args);
  t.check("brief thread mới: có brief gốc và 4 mục Handoff",
    ["BRIEF GỐC", "### Đã xong", "### Đang dở", "### Bước kế tiếp", "### File đã đụng"].every((x) => brief.includes(x)), true);
  t.check("...không chép thân evidence ngoài Handoff, không chép khối Status", ["phần thân", "Status: CONTINUE", "còn dở"].some((x) => brief.includes(x)), false);
  const big = freshThreadBrief({ ...args, rootBriefText: "x".repeat(9000) });
  t.check("...quá trần byte thì trỏ tới file thay vì chép", big.includes("CHỈ mục `## Handoff` của `r/w-2.md`") && !big.includes("xxxx"), true);
}

// --- cảnh báo resume thread đã vượt ngưỡng --------------------------------------------------------
{
  const w = workspace("warn");
  const ev1 = join(RUN_REL, "warn-1.md");
  const mp = manifestFor(w, "warn", ev1);
  updateJob(mp, 1, { conversationId: THREAD, contextPeakTokens: 210000, status: "continue" });
  addJob(mp, { worker: "codex", role: "assist", title: "tiếp", evidence: join(RUN_REL, "warn-2.md") });
  const m = readManifest(mp);
  const msg = resumeOverThresholdWarning({ manifest: m, manifestPath: mp, resumeId: THREAD });
  t.check("resume thread 210k > 150k: có cảnh báo kèm cách mở thread mới",
    Boolean(msg) && msg.includes("210,000") && msg.includes("## Handoff") && msg.includes("không --resume"), true);
  t.check("...thread dưới ngưỡng thì im", resumeOverThresholdWarning({ manifest: m, manifestPath: mp, resumeId: "khac" }), null);

  const p = spawnSync(process.execPath, [CREW, "run", "codex", "--manifest", mp, "--job", "2", "--prompt-file", w.brief, "--resume", THREAD, "--timeout", "60s"], {
    cwd: w.ws, encoding: "utf8", timeout: 90_000,
    env: { ...process.env, PATH: `${FIXTURE_BIN}:${process.env.PATH}`, CODEX_HOME: w.codexHome, CREW_QUOTA_CHECK: "off", FAKE_MODE: "thread", FAKE_THREAD_ID: THREAD, FAKE_EVIDENCE: join(w.ws, RUN_REL, "warn-2.md") },
  });
  t.check("crew run --resume trên thread đã vượt ngưỡng in cảnh báo", (p.stderr ?? "").includes(`thread ${THREAD} đã có ngữ cảnh đỉnh 210,000 token`), true);
  t.check("...nhưng vẫn chạy (chỉ cảnh báo)", readManifest(mp).jobs[1].resumedFrom, THREAD);
}

process.exit(t.finish() ? 0 : 1);
