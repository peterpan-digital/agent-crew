/**
 * Dấu trạng thái code mà một kết quả nghiệm thu đã chấm, để `crew collect` biết khi
 * nào được dùng lại kết quả cũ. Trước đây khoá cache chỉ là sha của file evidence:
 * worker (hay người) sửa code mà không đụng evidence thì collect vẫn dùng lại một
 * kết quả FAIL/OK của bản code cũ.
 *
 * Job khai vùng ghi (`filesMayModify`): dấu gồm, cho từng repo chứa các đường đó
 * (kể cả repo lồng), cây của các đường ở HEAD (`ls-tree`), phần đã stage, phần chưa
 * stage (`diff --binary`) và nội dung file chưa track không bị ignore. Đủ để bắt cả
 * file mới tạo — `git status --porcelain` chỉ cho tên, sửa nội dung file mới thì tên
 * không đổi. Job không khai vùng ghi: chỉ sha HEAD của workspace.
 *
 * Git dùng `GIT_OPTIONAL_LOCKS=0` để không ghi lại index khi đọc (không tranh khoá
 * với session đang commit). Lỗi git, hay workspace không phải repo, trả `null`:
 * khi đó cache rơi về luật cũ (chỉ so evidence), không làm hỏng collect.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, posix, relative, resolve, sep } from "node:path";

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const MAX_BUFFER = 256 * 1024 * 1024;

function git(cwd, args) {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd, env: GIT_ENV, maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Thư mục có thật gần nhất (chính nó hoặc tổ tiên): đường khai ghi có thể chưa được tạo. */
function existingDir(abs) {
  let cur = abs;
  for (;;) {
    try {
      if (statSync(cur).isDirectory()) return cur;
    } catch { /* chưa có: lên một bậc */ }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function repoRootOf(abs) {
  const dir = existingDir(abs);
  if (!dir) return null;
  return git(dir, ["rev-parse", "--show-toplevel"]).toString("utf8").trim() || null;
}

/**
 * Repo chứa `abs` và đường của nó tính từ gốc repo. Lấy tiền tố từ chính git
 * (`--show-prefix`) thay vì `relative(gốc, abs)`: git trả gốc đã giải symlink
 * (`/private/var/...` trên macOS) còn `abs` thì chưa, so hai cái ra `../..`.
 */
function locate(abs) {
  const dir = existingDir(abs);
  if (!dir) return null;
  const root = git(dir, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
  const prefix = git(dir, ["rev-parse", "--show-prefix"]).toString("utf8").trim();
  const rest = relative(dir, abs).split(sep).join("/");
  return root ? { root, rel: posix.join(prefix || ".", rest || ".") } : null;
}

function headOf(root) {
  try { return git(root, ["rev-parse", "--verify", "-q", "HEAD"]).toString("utf8").trim(); } catch { return null; }
}

/** Phần dấu của một repo cho các đường `rels` (tương đối gốc repo). */
function repoPart(hash, root, rels) {
  const head = headOf(root);
  // Repo chưa có commit nào: không có cây HEAD để so, phần stage + worktree vẫn đủ.
  hash.update(`head\0${head ?? "-"}\0`);
  if (head) hash.update(git(root, ["ls-tree", "-r", "--full-tree", "HEAD", "--", ...rels]));
  hash.update("\0staged\0");
  hash.update(git(root, ["diff", "--cached", "--binary", "--no-ext-diff", "--", ...rels]));
  hash.update("\0worktree\0");
  hash.update(git(root, ["diff", "--binary", "--no-ext-diff", "--", ...rels]));
  hash.update("\0untracked\0");
  const untracked = git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...rels])
    .toString("utf8").split("\0").filter(Boolean).sort();
  for (const rel of untracked) {
    const abs = resolve(root, rel);
    hash.update(`${rel}\0`);
    try { hash.update(createHash("sha256").update(readFileSync(abs)).digest()); } catch { hash.update("unreadable"); }
    hash.update("\0");
  }
}

/**
 * sha256 hex của trạng thái code trong vùng ghi của job, hoặc `null` khi không đo được.
 * @param {string} workspace
 * @param {string[]} [filesMayModify] đường tương đối workspace (thư mục hoặc file)
 */
export function codeStateDigest(workspace, filesMayModify = []) {
  try {
    const ws = resolve(workspace);
    const hash = createHash("sha256");
    const paths = [...new Set((filesMayModify ?? []).filter((p) => typeof p === "string" && p.trim()))].sort();
    if (!paths.length) {
      const head = existsSync(ws) ? headOf(repoRootOf(ws)) : null;
      if (!head) return null;
      return hash.update(`head-only\0${head}`).digest("hex");
    }
    const byRepo = new Map();
    for (const p of paths) {
      const found = locate(resolve(ws, p));
      if (!found) return null;
      byRepo.set(found.root, [...(byRepo.get(found.root) ?? []), found.rel]);
    }
    const realWs = realpathSync(ws);
    for (const root of [...byRepo.keys()].sort()) {
      hash.update(`repo\0${relative(realWs, root).split(sep).join("/")}\0`);
      repoPart(hash, root, byRepo.get(root));
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}
