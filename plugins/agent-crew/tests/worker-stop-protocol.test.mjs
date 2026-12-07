#!/usr/bin/env node
/**
 * Giao thức dừng khi thiếu thông tin, ở ba chỗ nó phải khớp nhau: lời dặn
 * adapter nối vào brief, cách adapter lấy lệnh nghiệm thu từ sổ, và chỗ collect
 * in câu hỏi của worker.
 *
 * Ca sinh ra bộ test này: đo 07/12, 0/304 job kết bằng `NEEDS_CONTEXT`, còn
 * 28/118 evidence đọc tay là job dừng vì cần một quyết định nhưng ghi dưới
 * `BLOCKED` hoặc "xong có vướng". Lời dặn cũ liệt kê `NEEDS_CONTEXT` mà không
 * nói khi nào dùng, và không nhắc lệnh nghiệm thu.
 *
 * Run: node plugins/agent-crew/tests/worker-stop-protocol.test.mjs
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import {
  appendWorkerContract, acceptLine, ASSUMPTIONS_LINE, NEEDS_CONTEXT_LINE, STATUS_LINE,
} from "../scripts/crew-guards.mjs";
import { addJob, createRun, updateJob } from "../scripts/crew-manifest.mjs";
import { collectRun, sectionLines } from "../scripts/crew-collect.mjs";
import { jobAcceptanceForBrief } from "../scripts/lib/accept-command.mjs";
import { FIXTURE_BIN, MODULE_ROOT, makeChecker, tmpWorkspace, writeFile } from "./helpers.mjs";

const t = makeChecker("worker-stop-protocol");

const WS = `${sep}ws`;
const EV = join(WS, ".crew", "runs", "crew-261207-1000", "worker-codex-1.md");
const ctx = { evidenceAbs: EV, workspace: WS };
const CMD = "node --test \"tests/*.test.mjs\"";

{
  // (a) Job có lệnh nghiệm thu nhận đủ ba dòng.
  const out = appendWorkerContract("brief", { ...ctx, acceptCmd: CMD, acceptCwd: "plugins/agent-crew" });
  t.check("có dòng thiếu thông tin", out.includes(NEEDS_CONTEXT_LINE), true);
  t.check("có dòng giả định", out.includes(ASSUMPTIONS_LINE), true);
  t.check("có dòng lệnh nghiệm thu", out.includes(acceptLine(CMD, "plugins/agent-crew")), true);
  t.check("dòng thiếu thông tin nói khi nào dùng NEEDS_CONTEXT, ngoài dòng Status",
    /NEEDS_CONTEXT/.test(out.replace(STATUS_LINE, "")), true);
  t.check("...và tách nó khỏi BLOCKED", /Thiếu quyền hay bị chặn thì vẫn là `BLOCKED`/.test(out), true);
  t.check("...và gọi đúng tên mục collect sẽ in", NEEDS_CONTEXT_LINE.includes("`## Câu hỏi`"), true);
  t.check("lệnh nghiệm thu đi nguyên văn", out.includes(`\`${CMD}\``), true);
  t.check("thư mục chạy đi nguyên văn", out.includes("(chạy ở `plugins/agent-crew`)"), true);
  t.check("dặn chạy trước khi ghi DONE", /lệnh chưa exit 0 thì không ghi `DONE`/.test(out), true);
  t.check("chạy lại không đổi gì",
    appendWorkerContract(out, { ...ctx, acceptCmd: CMD, acceptCwd: "plugins/agent-crew" }), out);
}

{
  // (b) Dòng lệnh nghiệm thu chỉ có khi job khai lệnh.
  const plain = appendWorkerContract("brief", ctx);
  t.check("không khai acceptCmd → không có dòng lệnh nghiệm thu", /nghiệm thu bằng lệnh/.test(plain), false);
  t.check("...nhưng vẫn có dòng thiếu thông tin", plain.includes(NEEDS_CONTEXT_LINE), true);
  t.check("...và dòng giả định", plain.includes(ASSUMPTIONS_LINE), true);
  t.check("acceptCmd rỗng coi như không khai",
    appendWorkerContract("brief", { ...ctx, acceptCmd: "" }), plain);
  // Không khai thư mục thì lệnh chạy ở gốc workspace, như `resolveAcceptCwd`.
  const noCwd = appendWorkerContract("brief", { ...ctx, acceptCmd: CMD });
  t.check("không khai acceptCwd → nói rõ gốc workspace", noCwd.includes("(chạy ở gốc workspace)"), true);
}

{
  // (c) Brief đã chứa sẵn dòng nào thì dòng đó không nối trùng.
  const line = acceptLine(CMD, null);
  const out = appendWorkerContract(`brief\n${line}\n${NEEDS_CONTEXT_LINE}`, { ...ctx, acceptCmd: CMD });
  t.check("dòng lệnh nghiệm thu có sẵn không nối trùng", out.split(line).length - 1, 1);
  t.check("dòng thiếu thông tin có sẵn không nối trùng", out.split(NEEDS_CONTEXT_LINE).length - 1, 1);
  t.check("dòng còn thiếu vẫn được nối", out.split(ASSUMPTIONS_LINE).length - 1, 1);
}

{
  // (d) Phiên chat hỏi owner ngay trong conversation: không nhận ba dòng này.
  const chat = appendWorkerContract("brief", { ...ctx, chat: true, acceptCmd: CMD, acceptCwd: "x" });
  t.check("chat: không có dòng thiếu thông tin", chat.includes(NEEDS_CONTEXT_LINE), false);
  t.check("chat: không có dòng giả định", chat.includes(ASSUMPTIONS_LINE), false);
  t.check("chat: không có dòng lệnh nghiệm thu", /nghiệm thu bằng lệnh/.test(chat), false);
}

/** Run giả trong một repo git bỏ đi: collect đọc `git status` để kiểm phạm vi ghi. */
function newRun(jobs) {
  const ws = tmpWorkspace("stop-protocol-");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  const runRel = join("tasks", "t", "reports", "crew-test");
  const { manifestPath } = createRun({ runDir: join(ws, runRel), runId: "test", task: "t", workspace: ws, depth: 0 });
  const seqs = jobs.map((job) => addJob(manifestPath, {
    worker: "codex", role: "assist", title: job.title ?? "job",
    evidence: join(runRel, job.file),
    ...(job.acceptCmd ? { acceptCmd: job.acceptCmd } : {}),
    ...(job.acceptCwd ? { acceptCwd: job.acceptCwd } : {}),
  }).seq);
  return { ws, runRel, manifestPath, seqs };
}

{
  // Adapter lấy lệnh nghiệm thu từ sổ, đúng job đang bắn.
  const { manifestPath, seqs } = newRun([
    { file: "worker-codex-1.md", acceptCmd: CMD, acceptCwd: "plugins/agent-crew" },
    { file: "worker-codex-2.md", acceptCmd: "npm test" },
    { file: "worker-codex-3.md" },
  ]);
  t.check("job có lệnh và thư mục", JSON.stringify(jobAcceptanceForBrief({ manifest: manifestPath, job: String(seqs[0]) })),
    JSON.stringify({ acceptCmd: CMD, acceptCwd: "plugins/agent-crew" }));
  t.check("job có lệnh, không thư mục", JSON.stringify(jobAcceptanceForBrief({ manifest: manifestPath, job: seqs[1] })),
    JSON.stringify({ acceptCmd: "npm test", acceptCwd: null }));
  t.check("job không khai lệnh → {}", JSON.stringify(jobAcceptanceForBrief({ manifest: manifestPath, job: seqs[2] })), "{}");
  t.check("chạy không có sổ → {}", JSON.stringify(jobAcceptanceForBrief({ evidence: "x.md" })), "{}");
  t.check("sổ không đọc được → {} chứ không ném lỗi",
    JSON.stringify(jobAcceptanceForBrief({ manifest: join(tmpWorkspace("no-manifest-"), "none.json"), job: 1 })), "{}");
}

{
  // sectionLines: nguyên văn, dừng ở mục kế và ở khối Status cuối.
  const text = [
    "## Kết quả", "Đã đọc spec.", "",
    "## Câu hỏi", "- Cột Status tô kín hay viền? (A: kín, B: viền)", "", "- Giữ tab Notes không?",
    "### Bối cảnh", "Spec ghi hai chỗ khác nhau.",
    "## Giả định", "Không có",
    "Summary: dừng vì spec mâu thuẫn", "Concerns/Blockers: không", "Status: NEEDS_CONTEXT",
  ].join("\n");
  t.check("lấy đủ dòng của mục, kể cả tiêu đề con", JSON.stringify(sectionLines(text, "Câu hỏi")), JSON.stringify([
    "- Cột Status tô kín hay viền? (A: kín, B: viền)", "- Giữ tab Notes không?", "### Bối cảnh", "Spec ghi hai chỗ khác nhau.",
  ]));
  t.check("mục cuối không nuốt khối Status", JSON.stringify(sectionLines(text, "Giả định")), JSON.stringify(["Không có"]));
  t.check("không có mục → mảng rỗng", sectionLines("## Kết quả\nx\nStatus: DONE", "Câu hỏi").length, 0);
  t.check("tiêu đề đánh số và in đậm vẫn nhận", JSON.stringify(sectionLines("## 3. **Câu hỏi**:\n1. A hay B?\nStatus: NEEDS_CONTEXT", "Câu hỏi")),
    JSON.stringify(["1. A hay B?"]));
}

{
  // Collect: job NEEDS_CONTEXT mang câu hỏi lên bảng, và CLI in nguyên mục.
  const { ws, runRel, manifestPath, seqs } = newRun([
    { file: "worker-codex-1.md", title: "hỏi" },
    { file: "worker-codex-2.md", title: "hỏi mà không ghi mục" },
    { file: "worker-codex-3.md", title: "bị chặn" },
  ]);
  writeFile(join(ws, runRel, "worker-codex-1.md"),
    "## Câu hỏi\n- Cột Status tô kín hay viền? (A: kín, B: viền)\n- Giữ tab Notes không?\n\n## Giả định\nKhông có\n\nSummary: spec mâu thuẫn\nConcerns/Blockers: không\nStatus: NEEDS_CONTEXT\n");
  writeFile(join(ws, runRel, "worker-codex-2.md"), "Không rõ brief muốn gì.\n\nSummary: dừng\nConcerns/Blockers: không\nStatus: NEEDS_CONTEXT\n");
  writeFile(join(ws, runRel, "worker-codex-3.md"),
    "## Câu hỏi\n- Câu này không được in vì job là BLOCKED.\n\nSummary: sandbox chặn\nConcerns/Blockers: không ghi được\nStatus: BLOCKED\n");
  const now = new Date().toISOString();
  for (const seq of seqs) updateJob(manifestPath, seq, { status: "done", startedAt: now, endedAt: now, exitCode: 0 });

  const r = collectRun(manifestPath, { dryRun: true });
  const row = (seq) => r.rows.find((x) => x.seq === seq);
  t.check("job hỏi: verdict NEEDS_HUMAN", row(seqs[0]).verdict, "NEEDS_HUMAN");
  t.check("job hỏi: mang đủ hai câu", JSON.stringify(row(seqs[0]).questions),
    JSON.stringify(["- Cột Status tô kín hay viền? (A: kín, B: viền)", "- Giữ tab Notes không?"]));
  t.check("job hỏi: ghi chú chỉ xuống dưới bảng", /câu hỏi in dưới bảng/.test(row(seqs[0]).detail), true);
  t.check("job NEEDS_CONTEXT thiếu mục: nói rõ là thiếu", /không có mục `## Câu hỏi`/.test(row(seqs[1]).detail), true);
  t.check("job BLOCKED: không mang câu hỏi", row(seqs[2]).questions, undefined);
  t.check("job BLOCKED: verdict giữ nguyên", row(seqs[2]).verdict, "BLOCKED");

  const cli = spawnSync("node", [join(MODULE_ROOT, "scripts", "crew-collect.mjs"), manifestPath, "--dry-run"], { encoding: "utf8" });
  t.check("CLI: gate vẫn đỏ khi còn job chờ trả lời", cli.status, 1);
  t.check("CLI: in tiêu đề mục kèm số job", cli.stdout.includes(`## Câu hỏi — job ${seqs[0]} (codex, hỏi)`), true);
  t.check("CLI: in nguyên văn câu hỏi", cli.stdout.includes("- Cột Status tô kín hay viền? (A: kín, B: viền)\n- Giữ tab Notes không?"), true);
  t.check("CLI: chỉ in một mục, cho đúng job hỏi", cli.stdout.split("## Câu hỏi — job").length - 1, 1);
  t.check("CLI: không in câu hỏi của job BLOCKED", cli.stdout.includes("Câu này không được in"), false);
}

{
  // Qua adapter thật: brief Codex nhận trên stdin phải mang lệnh nghiệm thu của đúng job trong sổ.
  const { ws, runRel, manifestPath, seqs } = newRun([
    { file: "worker-codex-1.md", acceptCmd: CMD, acceptCwd: "plugins/agent-crew" },
    { file: "worker-codex-2.md" },
  ]);
  const brief = writeFile(join(ws, "brief.md"), "do the thing\n");
  const dump = (seq, file) => {
    const evidence = join(runRel, file);
    const p = spawnSync("node", [
      join(MODULE_ROOT, "scripts", "codex-run.mjs"), "--prompt-file", brief, "--evidence", evidence,
      "--workspace", ws, "--timeout", "60s", "--manifest", manifestPath, "--job", String(seq),
    ], {
      encoding: "utf8", timeout: 90_000,
      env: { ...process.env, PATH: `${FIXTURE_BIN}:${process.env.PATH}`, FAKE_MODE: "briefdump", FAKE_EVIDENCE: join(ws, evidence) },
    });
    return { exit: p.status, text: existsSync(join(ws, evidence)) ? readFileSync(join(ws, evidence), "utf8") : `(không có evidence) ${p.stderr}` };
  };
  const withCmd = dump(seqs[0], "worker-codex-1.md");
  t.check("codex-run: job có --accept-cmd → brief mang dòng lệnh nghiệm thu",
    withCmd.text.includes(acceptLine(CMD, "plugins/agent-crew")), true);
  t.check("codex-run: ...và dòng thiếu thông tin", withCmd.text.includes(NEEDS_CONTEXT_LINE), true);
  const without = dump(seqs[1], "worker-codex-2.md");
  t.check("codex-run: job không khai lệnh → không có dòng lệnh nghiệm thu", /nghiệm thu bằng lệnh/.test(without.text), false);
  t.check("codex-run: ...nhưng vẫn có dòng giả định", without.text.includes(ASSUMPTIONS_LINE), true);
}

{
  // agy giả không ghi lại brief nó nhận, nên đường Antigravity kiểm ở mức nguồn:
  // chỗ gọi `appendWorkerContract` của anti-run phải lấy lệnh nghiệm thu từ cùng một hàm.
  const src = readFileSync(join(MODULE_ROOT, "scripts", "anti-run.mjs"), "utf8");
  const call = src.slice(src.indexOf("appendWorkerContract(readPrompt(options)"));
  t.check("anti-run: chỗ soạn brief truyền lệnh nghiệm thu của job",
    call.slice(0, call.indexOf("});")).includes("...jobAcceptanceForBrief(options)"), true);
}

process.exit(t.finish() ? 0 : 1);
