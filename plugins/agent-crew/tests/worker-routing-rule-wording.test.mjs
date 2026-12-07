#!/usr/bin/env node
/**
 * Luật chọn worker (07/12): việc có spec và lệnh kiểm giao Anti trước; Codex nhận
 * việc còn mở, hoặc khi Anti cạn. Đo trên bậc `code`: Anti báo xong sạch 28/41 job,
 * Codex 9/90, token mỗi job gần bằng nhau. Câu cũ "chọn bên còn quota" không dùng
 * số đó. Hook định tuyến và bảng phân việc phải nói cùng một câu.
 *
 * Run: node plugins/agent-crew/tests/worker-routing-rule-wording.test.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../scripts/lib/routing-gate.mjs";
import { MODULE_ROOT, makeChecker } from "./helpers.mjs";

const t = makeChecker("worker-routing-rule-wording");
const flat = (s) => s.replace(/\s*\n\s*/g, " ");

for (const branch of ["consider", "delegate"]) {
  const text = flat(render(branch, [{ id: "code", kind: "code" }]));
  t.check(`render(${branch}) in câu luật mới`,
    text.includes("Việc có spec và lệnh kiểm (`--accept-cmd`) giao Anti trước; Codex nhận việc còn mở, hoặc khi Anti cạn"), true);
  t.check(`render(${branch}) bỏ câu "chọn bên còn quota"`, text.includes("chọn bên còn quota"), false);
}
{
  const table = flat(readFileSync(join(MODULE_ROOT, "skills", "agent-crew", "references", "routing-table.md"), "utf8"));
  t.check("routing-table.md: cùng luật", table.includes("việc có spec và lệnh kiểm (`--accept-cmd`) giao Anti trước; Codex nhận việc còn mở, hoặc khi Anti cạn"), true);
  t.check("routing-table.md: tối đa 2 job Codex cùng lúc", table.includes("Tối đa 2 job Codex cùng lúc trên cả workspace"), true);
  t.check("routing-table.md: bỏ \"chọn theo quota\"", /chọn theo quota|bên còn nhiều quota hơn nhận/.test(table), false);
}

process.exit(t.finish() ? 0 : 1);
