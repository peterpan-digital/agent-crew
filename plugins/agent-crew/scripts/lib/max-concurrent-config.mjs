/**
 * Khoá `maxConcurrent` của `crew.config.json`: số job cùng lúc mỗi worker trên cả workspace.
 *
 * Tách khỏi `concurrent-jobs-gate.mjs` vì `crew-config.mjs` nằm trên đường chạy của hook mỗi lượt
 * (`hook.mjs`): import cổng đầy đủ kéo theo `crew-manifest.mjs` và làm hook chậm thêm vài chục ms
 * lúc máy tải cao. Module này không import gì.
 */

/** Codex 2, Antigravity 3: số đo và lý do ở report thiết kế cổng hạn mức. */
export const DEFAULT_MAX_CONCURRENT = Object.freeze({ codex: 2, antigravity: 3 });

/** Giá trị khoá `maxConcurrent` → `{ codex, antigravity }`; `fail(msg)` ném lỗi config. */
export function normalizeMaxConcurrent(value, fail) {
  if (value === undefined || value === null) return DEFAULT_MAX_CONCURRENT;
  if (typeof value !== "object" || Array.isArray(value)) fail("maxConcurrent phải là { codex, antigravity }");
  const extra = Object.keys(value).filter((k) => !(k in DEFAULT_MAX_CONCURRENT));
  if (extra.length) fail(`maxConcurrent: khoá lạ ${extra.join(", ")} (nhận: codex, antigravity)`);
  const out = { ...DEFAULT_MAX_CONCURRENT };
  for (const [k, v] of Object.entries(value)) {
    if (!Number.isInteger(v) || v < 0) fail(`maxConcurrent.${k} phải là số nguyên ≥ 0 (0 = không giới hạn), nhận ${JSON.stringify(v)}`);
    out[k] = v;
  }
  return Object.freeze(out);
}
