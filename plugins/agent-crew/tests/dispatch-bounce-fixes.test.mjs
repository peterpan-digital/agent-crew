#!/usr/bin/env node
/**
 * Những lý do job bị trả rồi phải bắn lại (đo 24/11 – 01/12/2026, Digital Project):
 *   - `--tier code` chọn `gpt-6.2-sol`, tài khoản Codex từ chối sau 9 giây;
 *   - `--timeout 40ms` gõ nhầm bị từ chối mà không gợi ý dạng đúng;
 *   - Chrome trong sandbox của worker sập, mỗi lần bật một hộp "đóng bất ngờ".
 * (`--chain` + `--workspace-cli on` nằm ở chain-runner.test.mjs.)
 *
 * Run: node plugins/agent-crew/tests/dispatch-bounce-fixes.test.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addJob, createRun, readManifest } from "../scripts/crew-manifest.mjs";
import { parseDuration } from "../scripts/crew-guards.mjs";
import { markUnavailable, unavailableModels, unavailablePath, UNAVAILABLE_TTL_MS } from "../scripts/lib/codex-model-availability.mjs";
import { liveCodexModels } from "../scripts/lib/model-tiers.mjs";
import { CHROME_WRAPPER, SEATBELT, sandboxToolEnv } from "../scripts/lib/write-sandbox.mjs";
import { FIXTURE_BIN, MODULE_ROOT, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("dispatch-bounce-fixes");
const CODEX = join(MODULE_ROOT, "scripts", "codex-run.mjs");
const RUN_REL = "tasks/t/reports/crew-test";

/** $HOME giả có catalog Codex: 6.2-sol (tài khoản không dùng được) và 6.1-sol. */
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "crew-home-"));
  mkdirSync(join(home, ".codex"));
  const lvl = [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }];
  writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({
    models: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra"].map((slug) => ({ slug, visibility: "list", supported_reasoning_levels: lvl })),
  }));
  return home;
}

// --- sổ model bị từ chối ------------------------------------------------------------------
{
  const home = fakeHome();
  t.check("sổ rỗng lúc đầu", unavailableModels({ home }).size, 0);
  t.check("catalog đủ 3 model", liveCodexModels(home).map((m) => m.slug).join(","), "gpt-6.2-sol,gpt-6.1-sol,gpt-6.1-terra");
  markUnavailable("gpt-6.2-sol", "model_not_in_accessible_catalog", { home });
  t.check("ghi rồi đọc lại", [...unavailableModels({ home })].join(","), "gpt-6.2-sol");
  t.check("catalog bỏ model bị từ chối", liveCodexModels(home).map((m) => m.slug).join(","), "gpt-6.1-sol,gpt-6.1-terra");
  t.check("hết hạn thì thử lại model đó", unavailableModels({ home, now: Date.now() + UNAVAILABLE_TTL_MS + 1 }).size, 0);
  writeFileSync(unavailablePath(home), "hỏng");
  t.check("sổ hỏng thì coi như rỗng, không throw", unavailableModels({ home }).size, 0);
}

// --- codex-run: model bị từ chối → tự đổi model kế tiếp của bậc, bắn lại một lần ----------
function codexJob({ home, model = "gpt-6.2-sol", tier = "code", bad = "gpt-6.2-sol" }) {
  const ws = tmpWorkspace("bounce-");
  const { manifestPath } = createRun({ runDir: join(ws, RUN_REL), runId: "crew-test", task: "t", workspace: ws, depth: 0 });
  const ev = `${RUN_REL}/c-1.md`;
  addJob(manifestPath, { worker: "codex", role: "owner", title: "j", evidence: ev, tier, model, effort: "high" });
  const brief = writeFile(join(ws, RUN_REL, "brief.md"), "việc\n");
  const log = join(mkdtempSync(join(tmpdir(), "crew-calls-")), "calls.log");
  const p = spawnSync("node", [CODEX, "--manifest", manifestPath, "--job", "1", "--prompt-file", brief, "--evidence", ev,
    "--workspace", ws, "--timeout", "60s", "--model", model, "--effort", "high"], {
    encoding: "utf8", timeout: 90_000,
    env: { ...process.env, HOME: home, PATH: `${FIXTURE_BIN}:${process.env.PATH}`, FAKE_MODE: "ok", FAKE_EVIDENCE: join(ws, ev), FAKE_BAD_MODEL: bad, FAKE_CALL_LOG: log },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((l) => l.includes("exec")) : [];
  return { p, ws, job: readManifest(manifestPath).jobs[0], calls };
}
{
  const home = fakeHome();
  const r = codexJob({ home });
  t.check("model bị từ chối: job vẫn xong trong cùng lần bắn", `${r.p.status}/${r.job.status}`, "0/done");
  t.check("...bắn đúng hai lượt: model cũ rồi model kế tiếp", r.calls.map((c) => /-m (\S+)/.exec(c)?.[1]).join(","), "gpt-6.2-sol,gpt-6.1-sol");
  t.check("...sổ ghi model đã chạy thật", r.job.model, "gpt-6.1-sol");
  t.check("...note nói vì sao đổi", (r.job.notes ?? []).some((n) => /từ chối gpt-6\.2-sol: đổi sang gpt-6\.1-sol/.test(n)), true);
  t.check("...model bị từ chối vào sổ cấm", unavailableModels({ home }).has("gpt-6.2-sol"), true);
  const logs = readdirSync(join(r.ws, "tasks", "t", "data", "crew-logs", "crew-test")).join(",");
  t.check("...stream lượt hỏng được giữ lại dưới tên khác", /c-1\.model-unavailable\.codex-stream\.jsonl/.test(logs), true);

  // Job tạo trước khi crew biết (sổ còn ghi 6.2): đổi trước khi bắn, không tốn lượt hỏng.
  const again = codexJob({ home });
  t.check("model trong sổ cấm: đổi trước khi bắn, chỉ một lượt", again.calls.map((c) => /-m (\S+)/.exec(c)?.[1]).join(","), "gpt-6.1-sol");

  // Model chọn tay (không tier): không tự đoán model khác, job fail và nói rõ.
  const manual = codexJob({ home: fakeHome(), tier: null });
  t.check("model chọn tay bị từ chối: không tự đổi, job fail", `${manual.p.status}/${manual.job.status}/${manual.calls.length}`, "1/failed/1");
}

// --- --timeout gõ nhầm: gợi ý dạng đúng --------------------------------------------------
{
  const hint = (v) => { try { parseDuration(v); return "parsed"; } catch (e) { return e.message; } };
  t.check("40ms → gợi ý 40m", /ý là "40m"/.test(hint("40ms")), true);
  t.check("40 → gợi ý 40m", /ý là "40m"/.test(hint("40")), true);
  t.check("2hours → gợi ý 2h", /ý là "2h"/.test(hint("2hours")), true);
  t.check("dạng đúng vẫn nhận", parseDuration("15m"), 900_000);
}

// --- Chrome qua wrapper của crew ----------------------------------------------------------
{
  const env = sandboxToolEnv("seatbelt", { CHROME_BIN: "/opt/my-chrome" });
  t.check("CHROME_BIN trỏ wrapper, Chrome riêng của máy giữ ở CREW_REAL_CHROME_BIN", `${env.CHROME_BIN === CHROME_WRAPPER}/${env.CREW_REAL_CHROME_BIN}`, "true//opt/my-chrome");
  t.check("không khoá → không đổi gì", Object.keys(sandboxToolEnv(null)).length, 0);
  t.check("đặt lại khi CHROME_BIN đã là wrapper: không tự trỏ vào mình", sandboxToolEnv("seatbelt", { CHROME_BIN: CHROME_WRAPPER }).CREW_REAL_CHROME_BIN.includes("Google Chrome"), true);

  const dir = mkdtempSync(join(tmpdir(), "crew-chrome-"));
  const argvLog = join(dir, "argv");
  const fakeChrome = writeFile(join(dir, "chrome"), `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(argvLog)}\n`);
  spawnSync("chmod", ["+x", fakeChrome]);
  const wrap = (args, kind) => {
    if (existsSync(argvLog)) writeFileSync(argvLog, "");
    const p = spawnSync(CHROME_WRAPPER, args, { encoding: "utf8", env: { ...process.env, CREW_REAL_CHROME_BIN: fakeChrome, CREW_WRITE_SANDBOX: kind } });
    return { exit: p.status, err: p.stderr, argv: existsSync(argvLog) ? readFileSync(argvLog, "utf8").trim() : "" };
  };
  const ok = wrap(["--headless=new", `--user-data-dir=${join(dir, "p")}`, "--screenshot"], "seatbelt");
  t.check("seatbelt: chạy Chrome thật với --no-sandbox đứng đầu", `${ok.exit}/${ok.argv.startsWith("--no-sandbox --headless=new")}`, "0/true");
  const perm = wrap(["--headless=new", `--user-data-dir=${join(dir, "p")}`], "codex-permissions");
  t.check("permission profile của Codex: từ chối, không mở Chrome", `${perm.exit}/${perm.argv}`, "70/");
  const noProfile = wrap(["--headless=new"], "seatbelt");
  t.check("thiếu --user-data-dir: từ chối, không đụng profile thật", `${noProfile.exit}/${/--user-data-dir/.test(noProfile.err)}`, "70/true");
  const sep = wrap(["--user-data-dir", join(dir, "q"), "--headless=new"], "seatbelt");
  t.check("dạng --user-data-dir <dir> cũng nhận", sep.exit, 0);
  const version = wrap(["--version"], "codex-permissions");
  t.check("--version luôn đi qua (công cụ dò phiên bản)", version.exit, 0);

  if (existsSync(SEATBELT)) {
    // Ghi profile bị chặn thật (trong seatbelt, ngoài vùng ghi) → từ chối thay vì sập Chrome.
    const locked = join(realpathSync(dir), "locked");
    mkdirSync(locked);
    const prof = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(locked)}))`;
    const p = spawnSync(SEATBELT, ["-p", prof, CHROME_WRAPPER, `--user-data-dir=${join(locked, "p")}`], {
      encoding: "utf8", env: { ...process.env, CREW_REAL_CHROME_BIN: fakeChrome, CREW_WRITE_SANDBOX: "seatbelt" },
    });
    t.check("profile không ghi được trong seatbelt: từ chối, nói cách sửa", `${p.status}/${/không ghi được profile/.test(p.stderr)}`, "70/true");
  }
}

process.exit(t.finish() ? 0 : 1);
