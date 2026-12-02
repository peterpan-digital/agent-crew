/**
 * Phán quota của một worker đủ để bắn job hay không, và in nó ra cho người đọc.
 *
 * Luật (07/11):
 *   - Chỉ xét nhóm quota mà model của job tiêu. Anti tách nhóm Gemini và nhóm
 *     Claude/GPT: job `--tier light` không nên bị chặn vì nhóm Claude cạn.
 *   - Một cửa sổ (5h hoặc tuần) còn dưới EMPTY_FRACTION, hoặc CLI tự nói đã chạm
 *     trần → "cạn": job sẽ chết ngay lượt đầu, nên `crew run` từ chối.
 *   - Còn dưới LOW_FRACTION → "thấp": vẫn bắn, kèm cảnh báo.
 *   - Job lớn (chain/effort cao): dưới BIG_JOB_LOW_FRACTION thì cảnh báo, dưới
 *     BIG_JOB_REFUSE_FRACTION thì từ chối như cạn (01/12).
 *   - Cửa sổ đã qua giờ hồi thì coi như đầy, dù con số đọc được còn cũ.
 *   - Không đọc được quota, hoặc không biết model thuộc nhóm nào mà còn nhóm chưa
 *     cạn → không chặn. Chặn nhầm một job tốn hơn để nó fail như trước đây.
 *   - Codex có credits (hoặc gói không giới hạn) thì cạn hạn mức vẫn chạy được,
 *     tiêu credits: hạ xuống "thấp" và nói rõ.
 */
export const EMPTY_FRACTION = 0.01;
export const LOW_FRACTION = 0.1;
/**
 * Ngưỡng "thấp" cho job lớn (`--chain`, effort high/xhigh). Đo 11/11: lúc bắn
 * Codex còn trên 10% nên cổng im, rồi một job effort high (8,1 triệu token vào)
 * cộng job kế tiếp ăn hết cửa sổ 5h giữa chừng.
 */
export const BIG_JOB_LOW_FRACTION = 0.3;
/**
 * Dưới ngưỡng này job lớn bị TỪ CHỐI (exit 5), không chỉ cảnh báo, trừ khi tài khoản
 * có credits. Đo 23/11–01/12 ở Digital Project: ba job effort high bắn lúc cửa sổ 5h
 * còn 9%, 5% và 2% đều chết vì hết quota sau 48–150 giây, mất lượt mà không ra gì.
 * Muốn bắn vẫn được: `--quota-check off`.
 */
export const BIG_JOB_REFUSE_FRACTION = 0.15;
/** Exit của `crew run` khi từ chối vì quota cạn. Sổ không đổi, job vẫn `pending`. */
export const QUOTA_EXIT = 5;

const NAMES = { codex: "Codex", antigravity: "Anti" };

/** Giờ hồi theo giờ máy: "06:31" nếu trong ngày, không thì "14/11 01:31". */
export function formatReset(date, now = new Date()) {
  if (!date) return "không rõ giờ hồi";
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(date.getHours())}:${p(date.getMinutes())}`;
  return date.toDateString() === now.toDateString() ? hm : `${p(date.getDate())}/${p(date.getMonth() + 1)} ${hm}`;
}

/** Họ model của Anti: "gemini" | "claude-gpt" | null (không biết). Bậc app flash/pro là Gemini. */
export function antiFamily(model) {
  if (!model) return null;
  if (/^gemini/i.test(model) || /^(flash|flash_lite|pro)$/.test(model)) return "gemini";
  if (/^(claude|gpt)/i.test(model)) return "claude-gpt";
  return null;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Tên hiển thị trong nhóm quota agy có khớp ID model không. So theo slug:
 * "Gemini 4 Neon" ↔ gemini-4-neon-high, "Gemini 3.8 Flash" ↔ gemini-3.8-flash-low,
 * "Claude Opus 5.5" ↔ claude-opus-5-5-high (ID = tên + hậu tố effort), và
 * "Orchestrator (Neon)" ↔ gemini-pro-orchestrator-neon (ID kết thúc bằng tên).
 * Cần khớp đúng: so theo họ thì /gemini/ ăn cả nhóm "Gemini 4 Argon", nên nhóm
 * Argon cạn là chặn luôn job Hydrogen tiêu nhóm Gemini chung.
 */
export function labelMatchesModel(label, model) {
  const l = slug(label);
  const id = slug(model);
  return Boolean(l) && (id === l || id.startsWith(`${l}-`) || id.endsWith(`-${l}`));
}

/** Nhóm quota mà job sẽ tiêu, và job có biết chắc nhóm đó không. */
export function relevantGroups(quota, model) {
  if (quota.worker === "codex") {
    const own = quota.groups.filter((g) => model && g.models?.includes(model));
    if (own.length) return { groups: own, known: true };
    const dflt = quota.groups.filter((g) => g.isDefault);
    return dflt.length ? { groups: dflt, known: true } : { groups: quota.groups, known: false };
  }
  const exact = model ? quota.groups.filter((g) => g.labels?.some((l) => labelMatchesModel(l, model))) : [];
  if (exact.length) return { groups: exact, known: true };
  // Không khớp tên nào (bản TSV cũ, model chưa liệt kê): đoán theo họ model.
  const family = antiFamily(model);
  const match = { gemini: /gemini/i, "claude-gpt": /claude|gpt/i }[family];
  const own = match ? quota.groups.filter((g) => match.test(g.name)) : [];
  return own.length ? { groups: own, known: true } : { groups: quota.groups, known: false };
}

/** Phần còn lại hiệu lực của một cửa sổ: qua giờ hồi rồi thì đầy. */
const effective = (b, now) => (b.resetsAt && b.resetsAt <= now ? 1 : b.remaining);

/** Phần còn ít nhất trong các cửa sổ của một nhóm (1 khi nhóm không có cửa sổ nào). */
function groupMin(g, now) {
  const rem = g.buckets.map((b) => effective(b, now));
  return rem.length ? Math.min(...rem) : 1;
}

function groupState(g, now, low = LOW_FRACTION) {
  const min = groupMin(g, now);
  const empty = g.blocked || min < EMPTY_FRACTION;
  if (empty && g.overflow) return "overflow";
  if (empty) return "empty";
  return min < low ? "low" : "ok";
}

/** Một dòng cho một nhóm: "Gemini Models: tuần còn 49% (hồi 11:14) · 5h còn 99% (hồi 05:30)". */
export function describeGroup(g, now = new Date()) {
  const parts = g.buckets.map((b) => {
    const pct = Math.round(effective(b, now) * 100);
    const passed = b.resetsAt && b.resetsAt <= now;
    return `${b.window} còn ${pct}%${passed ? " (đã hồi)" : ` (hồi ${formatReset(b.resetsAt, now)})`}`;
  });
  const flags = [g.blocked ? "CLI báo đã chạm trần" : null, g.overflow ? "có credits" : null].filter(Boolean);
  return `${g.name}: ${parts.join(" · ") || "không có cửa sổ nào"}${flags.length ? ` [${flags.join(", ")}]` : ""}`;
}

/**
 * { level: "ok"|"low"|"empty"|"unknown", lines, message }.
 * `message` là câu cho stderr của `crew run` (null khi không có gì đáng nói).
 */
export function quotaVerdict(quota, { model, now = new Date(), bigJob = false } = {}) {
  const name = NAMES[quota.worker] ?? quota.worker;
  if (!quota.ok) {
    return { level: "unknown", lines: [], message: `crew run: không đọc được quota ${name} (${quota.error}) — vẫn bắn` };
  }
  const { groups, known } = relevantGroups(quota, model);
  const states = groups.map((g) => groupState(g, now, bigJob ? BIG_JOB_LOW_FRACTION : LOW_FRACTION));
  const lines = groups.map((g) => describeGroup(g, now));
  const scope = known ? "" : ` (không rõ model${model ? ` ${model}` : ""} tiêu nhóm nào — xét mọi nhóm)`;
  // Không biết nhóm thì chỉ chặn khi mọi nhóm đều cạn.
  const allEmpty = states.length > 0 && states.every((s) => s === "empty");
  if (allEmpty) {
    const credits = quota.resetCredits > 0
      ? `\n  Tài khoản còn ${quota.resetCredits} lượt reset miễn phí — muốn dùng thì bấm trong app/CLI Codex (crew không tự dùng).`
      : "";
    return {
      level: "empty",
      lines,
      message: `crew run: CHƯA BẮN — ${name} cạn quota${scope}:\n  ${lines.join("\n  ")}`
        + "\n  Sổ không đổi, job vẫn pending: bắn lại sau giờ hồi, đổi worker/bậc, hoặc thêm --quota-check off nếu chắc chắn."
        + credits,
    };
  }
  // Job lớn trên cửa sổ gần cạn: chặn như cạn. Nhóm có credits thì không chặn (job tiêu
  // credits). Không biết nhóm thì như trên: chỉ chặn khi mọi nhóm đều dưới ngưỡng.
  const nearlyEmpty = (g, i) => states[i] !== "overflow" && !g.overflow && groupMin(g, now) < BIG_JOB_REFUSE_FRACTION;
  const bigRefused = bigJob && groups.length > 0 && (known ? groups.some(nearlyEmpty) : groups.every(nearlyEmpty));
  if (bigRefused) {
    return {
      level: "empty",
      lines,
      message: `crew run: CHƯA BẮN — ${name} còn dưới ${Math.round(BIG_JOB_REFUSE_FRACTION * 100)}% mà job lớn (chain/effort cao)${scope}:\n  ${lines.join("\n  ")}`
        + "\n  Job lớn trên cửa sổ gần cạn thường chết vì hết quota sau vài phút. Sổ không đổi, job vẫn pending:"
        + " đợi giờ hồi, hạ effort, đổi worker, hoặc thêm --quota-check off nếu chắc chắn.",
    };
  }
  const warn = states.some((s) => s === "low" || s === "overflow" || s === "empty");
  if (!warn) return { level: "ok", lines, message: null };
  const overflow = states.includes("overflow") ? "\n  Hạn mức đã cạn nhưng tài khoản có credits: job sẽ tiêu credits." : "";
  const big = bigJob && states.includes("low")
    ? `\n  Job lớn (chain/effort cao) dễ ăn hết phần còn lại giữa chừng: cân nhắc chẻ nhỏ, hạ effort hoặc giao worker khác.`
    : "";
  return { level: "low", lines, message: `crew run: quota ${name} thấp${scope} — vẫn bắn:\n  ${lines.join("\n  ")}${overflow}${big}` };
}
