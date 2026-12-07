/**
 * Hồ sơ gọn cho job Codex: bảy khoá `-c` bỏ phần lời nhắc worker crew không dùng.
 *
 * Đo 07/12/2026 trên codex-cli 0.164.0 (lượt gọi thật, lời nhắc một dòng, Digital
 * Project): lượt gọi đầu của một job là 56.982 token khi không cờ, 28.649 token với
 * bộ dưới đây. Phần bỏ đi: công cụ `spawn_agent` 54 KB (41 vai agent trong
 * config.toml), danh sách 139 skill 40 KB, khối memory 15 KB, công cụ plugin
 * (`mcp__cua_repl`) 7 KB, và ba tính năng (tạo ảnh, goals, gợi ý plugin) khoảng
 * 5,6 KB. Trên 50 thread `exec` từ 01/11 không thread nào gọi `spawn_agent`, plugin
 * hay ba tính năng kia; worker vẫn đọc `SKILL.md` theo đường brief nêu (36/50 thread
 * đọc bằng lệnh shell), nên bỏ danh sách skill không làm mất skill.
 *
 * Tìm web được giữ (4/50 thread đã dùng, bỏ chỉ được khoảng 2.450 token).
 * `~/.codex/AGENTS.md` và hook đầu phiên của AgentKit không có khoá tắt ở bản này;
 * hướng `CODEX_HOME` riêng và `--ignore-user-config` bị loại vì đụng file đăng nhập
 * và làm mất trust của hook dự án.
 *
 * Mọi khoá là `-c`: trên lượt `exec resume` chúng phải đứng SAU chữ `resume`, nếu
 * không Codex bỏ qua (xem buildArgs trong codex-run.mjs, mảng POLICY).
 *
 * Tắt: `--codex-profile full` cho một job, `codexLean: false` trong crew.config.json
 * cho cả repo.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GuardError } from "../crew-guards.mjs";
import { CONFIG_NAME, readConfigRaw } from "./crew-layout.mjs";

export const LEAN_CONFIG = Object.freeze([
  "agents.enabled=false",
  "skills.include_instructions=false",
  "memories.use_memories=false",
  "features.plugins=false",
  "features.image_generation=false",
  "features.goals=false",
  "features.tool_suggest=false",
]);

/** Cờ `-c` của hồ sơ gọn, theo đúng thứ tự trên. */
export const LEAN_ARGS = Object.freeze(LEAN_CONFIG.flatMap((kv) => ["-c", kv]));

export const CODEX_PROFILES = Object.freeze(["lean", "full"]);

/** Ngưỡng ngữ cảnh đỉnh (token) mà lát kế của chuỗi mở thread mới thay vì resume. */
export const DEFAULT_FRESH_THREAD_TOKENS = 150_000;
/** Dưới mức này thread mới sẽ mở ngay sau lượt đầu (hồ sơ gọn còn khoảng 28 nghìn). */
const MIN_FRESH_THREAD_TOKENS = 50_000;

/**
 * Hai khoá của crew.config.json thuộc phần này. Đọc ở đây, không qua loadCrewConfig,
 * để không đụng bộ đọc chung; khoá vẫn được khai trong RULE_KEYS (crew-layout.mjs)
 * nên gõ sai tên vẫn bị từ chối.
 *
 *   codexLean          true (mặc định) | false
 *   freshThreadTokens  số nguyên ≥ 50.000, mặc định 150.000
 */
export function codexContextConfig(workspace) {
  const raw = readConfigRaw(workspace) ?? {};
  const codexLean = raw.codexLean ?? true;
  if (typeof codexLean !== "boolean") {
    throw new GuardError(`${CONFIG_NAME}: codexLean phải là true | false, nhận ${JSON.stringify(raw.codexLean)}`);
  }
  const freshThreadTokens = raw.freshThreadTokens ?? DEFAULT_FRESH_THREAD_TOKENS;
  if (!Number.isInteger(freshThreadTokens) || freshThreadTokens < MIN_FRESH_THREAD_TOKENS) {
    throw new GuardError(
      `${CONFIG_NAME}: freshThreadTokens phải là số nguyên ≥ ${MIN_FRESH_THREAD_TOKENS}, nhận ${JSON.stringify(raw.freshThreadTokens)}`,
    );
  }
  return { codexLean, freshThreadTokens };
}

/**
 * Hồ sơ của một job: cờ `--codex-profile` thắng config, config thắng mặc định (gọn).
 * Giá trị lạ bị từ chối, không đoán: chạy hồ sơ khác cái dispatcher xin là im lặng sai.
 */
export function resolveLeanProfile({ flag, workspace }) {
  if (flag !== undefined && !CODEX_PROFILES.includes(flag)) {
    throw new GuardError(`unknown --codex-profile value "${flag}"`, `use one of: ${CODEX_PROFILES.join(", ")}`);
  }
  const lean = flag !== undefined ? flag === "lean" : codexContextConfig(workspace).codexLean;
  return { lean, args: lean ? LEAN_ARGS : [] };
}

/**
 * Khoá nào của hồ sơ gọn Codex báo bỏ qua, từ một dòng stream. Codex không từ chối
 * khoá lạ mà in một item lỗi:
 *   "Codex is ignoring 1 unrecognized configuration setting. ...\n  <nguồn>: `mcp` is ignored."
 * Dòng `mcp` của ~/.codex/config.toml có ở mọi job (320 lần trong log cũ) nên chỉ
 * khoá trùng hoặc là cha/con của một khoá trong LEAN_CONFIG mới được tính.
 */
export function collectIgnoredLeanKeys(line, into) {
  if (!line || !line.includes("unrecognized configuration")) return into;
  let d;
  try { d = JSON.parse(line); } catch { return into; }
  const message = d?.item?.message ?? d?.message;
  if (typeof message !== "string") return into;
  const names = LEAN_CONFIG.map((kv) => kv.split("=")[0]);
  for (const m of message.matchAll(/`([^`]+)` is ignored/g)) {
    const key = m[1].trim();
    if (names.some((n) => n === key || n.startsWith(`${key}.`) || key.startsWith(`${n}.`) || n.endsWith(`.${key}`))) into.add(key);
  }
  return into;
}

/** File rollout của một thread trong `$CODEX_HOME/sessions/YYYY/MM/DD/`, hoặc null. */
export function findRollout(threadId, codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  if (!threadId) return null;
  const root = join(codexHome, "sessions");
  if (!existsSync(root)) return null;
  const suffix = `-${threadId}.jsonl`;
  const list = (dir) => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };
  // Mới nhất trước: job vừa chạy gần như luôn nằm ở ngày hôm nay.
  for (const y of list(root)) {
    for (const mo of list(join(root, y))) {
      for (const d of list(join(root, y, mo))) {
        const hit = list(join(root, y, mo, d)).find((f) => f.startsWith("rollout-") && f.endsWith(suffix));
        if (hit) return join(root, y, mo, d, hit);
      }
    }
  }
  return null;
}

/**
 * Token đọc từ rollout của thread. Stream `--json` của `codex exec` không có sự kiện
 * `token_count` (chỉ `turn.completed`, mà số đó là tổng dồn của thread), nên số theo
 * từng lượt gọi chỉ có trong file rollout Codex ghi ở ~/.codex/sessions.
 *
 *   calls             số sự kiện token_count trong cả file
 *   firstCallTokens   input của lượt gọi đầu tiên SAU `skip` sự kiện (lượt đầu của job;
 *                     job resume bỏ qua các lượt của job trước trên cùng thread)
 *   peakContextTokens input lớn nhất của một lượt gọi trên cả thread: cỡ ngữ cảnh đỉnh
 *
 * Không đọc được thì null: đo đạc không bao giờ làm hỏng job.
 */
export function readRolloutTokens(threadId, { skip = 0, codexHome } = {}) {
  try {
    const file = findRollout(threadId, codexHome);
    if (!file) return null;
    let calls = 0;
    let firstCallTokens = null;
    let peakContextTokens = 0;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.includes("token_count")) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const n = e?.payload?.type === "token_count" ? e.payload.info?.last_token_usage?.input_tokens : undefined;
      if (typeof n !== "number") continue;
      calls += 1;
      if (calls > skip && firstCallTokens == null) firstCallTokens = n;
      peakContextTokens = Math.max(peakContextTokens, n);
    }
    return calls ? { calls, firstCallTokens, peakContextTokens } : null;
  } catch {
    return null;
  }
}

/**
 * Phần sổ của hồ sơ gọn khi job xong (mọi đường ra của codexRun đi qua đây): token
 * lượt đầu, ngữ cảnh đỉnh, khoá gọn bị Codex bỏ qua. Ghi thẳng vào sổ để job chết
 * giữa chừng vẫn có số; trả về để gắn vào kết quả.
 */
export function finishLeanRecord({ manifest, job, threadId, callsBefore = 0, ignored, updateJob, warn }) {
  const tokens = readRolloutTokens(threadId, { skip: callsBefore });
  const patch = {
    firstCallInputTokens: tokens?.firstCallTokens ?? null,
    contextPeakTokens: tokens?.peakContextTokens ?? null,
    ...(ignored?.size ? { leanIgnored: [...ignored] } : {}),
  };
  if (ignored?.size) {
    warn?.(`hồ sơ gọn: Codex báo bỏ qua ${[...ignored].join(", ")} — khoá đã đổi tên ở bản Codex này, sửa LEAN_CONFIG (scripts/lib/codex-lean-profile.mjs)`);
  }
  if (manifest && job) {
    try { updateJob(manifest, Number(job), patch); } catch { /* sổ chỉ là bookkeeping ở đây */ }
  }
  return patch;
}
