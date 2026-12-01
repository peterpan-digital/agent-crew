/**
 * Model Codex mà tài khoản KHÔNG dùng được, ghi lại để `--tier` không chọn lại.
 *
 * Vì sao (đo 24/11 và 01/12/2026, Digital Project): `~/.codex/models_cache.json`
 * liệt kê `gpt-6.2-sol` như mọi model khác, nhưng tài khoản ChatGPT bị từ chối:
 * `400 model_not_in_accessible_catalog` sau 9 giây. `--tier code` chọn bản số cao
 * nhất nên chọn đúng model đó; dispatcher phải bắn lại tay với `--model`. Catalog
 * không có trường nào báo trước, nên crew học từ chính lần bị từ chối.
 *
 * Sổ nằm ở cấp người dùng (`~/.config/agent-crew/`), không theo repo: model dùng
 * được hay không là chuyện của tài khoản Codex. Mỗi dòng hết hạn sau
 * `UNAVAILABLE_TTL_MS`, vì tài khoản có thể được mở model sau đó.
 *
 * Không throw: sổ hỏng hay không ghi được thì coi như rỗng.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Lỗi Codex khi tài khoản không được dùng model đã chọn. */
export const MODEL_UNAVAILABLE = /model_not_in_accessible_catalog|model_not_found|model is not supported when using Codex/i;

export const UNAVAILABLE_TTL_MS = 14 * 24 * 3_600_000;

export function unavailablePath(home = homedir()) {
  return join(home, ".config", "agent-crew", "codex-unavailable-models.json");
}

function readEntries(home) {
  try {
    const raw = JSON.parse(readFileSync(unavailablePath(home), "utf8"));
    return Array.isArray(raw?.models) ? raw.models.filter((e) => typeof e?.slug === "string") : [];
  } catch {
    return [];
  }
}

/** Slug còn trong hạn cấm. */
export function unavailableModels({ home = homedir(), now = Date.now() } = {}) {
  return new Set(readEntries(home).filter((e) => now - (Date.parse(e.at) || 0) < UNAVAILABLE_TTL_MS).map((e) => e.slug));
}

/** Ghi một slug bị tài khoản từ chối (thay dòng cũ cùng slug). → true nếu ghi được. */
export function markUnavailable(slug, reason, { home = homedir(), now = Date.now() } = {}) {
  if (!slug) return false;
  try {
    const path = unavailablePath(home);
    const keep = readEntries(home).filter((e) => e.slug !== slug && now - (Date.parse(e.at) || 0) < UNAVAILABLE_TTL_MS);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ models: [...keep, { slug, at: new Date(now).toISOString(), reason: String(reason ?? "").slice(0, 300) }] }, null, 2)}\n`);
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}
