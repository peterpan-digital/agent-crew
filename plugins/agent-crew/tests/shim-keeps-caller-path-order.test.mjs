#!/usr/bin/env node
/**
 * Shim `crew` không được đảo thứ tự PATH của người gọi.
 *
 * Đo 27/11/2026: shim cũ luôn chèn thư mục node (`/opt/homebrew/bin`) lên đầu
 * PATH, dù PATH của session đã có sẵn thư mục đó ở sau `/usr/bin`. Mọi tiến
 * trình con của crew (lệnh nghiệm thu `--accept-cmd`, shell của worker) vì thế
 * gọi `python3` của Homebrew thay vì `/usr/bin/python3` mà session dùng → cổng
 * báo FAIL "No module named 'PIL'" cho job thật ra đạt; session chạy lại đúng
 * lệnh đó trong shell của mình thì exit 0.
 *
 * Kiểm: (1) PATH đã có thư mục node → shim giữ nguyên PATH; (2) PATH thiếu →
 * shim vẫn thêm để tìm được node; (3) shim kiểu cũ ghim bản nguồn được hook
 * SessionStart viết lại sang dòng PATH mới, giữ đích và node cũ.
 *
 * Run: node plugins/agent-crew/tests/shim-keeps-caller-path-order.test.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readShim, shimScript } from "../scripts/cli/crew-shim.mjs";
import { MODULE_ROOT, makeChecker } from "./helpers.mjs";

const t = makeChecker("shim-keeps-caller-path-order");
const nodeDir = dirname(process.execPath);
const home = mkdtempSync(join(tmpdir(), "shimpath-"));
const shim = join(home, ".local", "bin", "crew");
mkdirSync(dirname(shim), { recursive: true });

// "crew.mjs" giả: in PATH mà nó nhận được.
const printer = join(home, "print-path.mjs");
writeFileSync(printer, "process.stdout.write(process.env.PATH);\n");
writeFileSync(shim, shimScript(process.execPath, printer), { mode: 0o755 });
const pathSeen = (PATH) => spawnSync(shim, [], { env: { HOME: home, PATH }, encoding: "utf8" }).stdout;

const callerHasNode = `/usr/bin:/bin:${nodeDir}`;
t.check("PATH đã có thư mục node → giữ nguyên thứ tự của người gọi", pathSeen(callerHasNode), callerHasNode);
const callerNoNode = "/usr/bin:/bin";
t.check("PATH thiếu thư mục node → thêm vào để tìm được node", pathSeen(callerNoNode).split(":").includes(nodeDir), true);
t.check("...vẫn giữ các thư mục của người gọi", pathSeen(callerNoNode).endsWith(callerNoNode), true);

// Shim kiểu cũ (dòng PATH luôn chèn đầu) ghim vào bản nguồn → hook viết lại.
const source = join(MODULE_ROOT, "bin", "crew.mjs");
const oldLine = 'PATH="$(dirname "$NODE"):$PATH"; export PATH';
const oldStyle = shimScript(process.execPath, source).replace(/^PATH=.*$|^case .*esac$/m, oldLine);
writeFileSync(shim, oldStyle, { mode: 0o755 });
t.check("dựng được shim kiểu cũ", readFileSync(shim, "utf8").split("\n").includes(oldLine), true);
const hook = spawnSync(process.execPath, [source, "hook", "session-start"], {
  input: "{}", env: { HOME: home, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: home }, encoding: "utf8",
});
t.check("hook session-start exit 0", hook.status, 0);
const after = readFileSync(shim, "utf8").split("\n");
// So theo dòng: dòng mới chứa dòng cũ như chuỗi con (nhánh thêm khi thiếu).
t.check("hook bỏ dòng PATH chèn đầu vô điều kiện", after.includes(oldLine), false);
t.check("...shim vẫn ghim đúng bản nguồn", readShim(shim).target, source);
t.check("...giữ đường node cũ", readShim(shim).node, process.execPath);
t.check("...và vẫn chạy được", spawnSync(shim, ["--help"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).status, 0);

process.exit(t.finish() ? 0 : 1);
