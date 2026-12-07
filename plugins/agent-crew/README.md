# agent-crew

Plugin Claude Code điều phối multi-agent, dùng được ở mọi repo. Claude làm foreman, giao
việc cho Codex và Antigravity, gom kết quả về file evidence trên đĩa, và chấm bằng cổng
tự động thay vì tin lời worker tự khai. Ra đời trong workspace `mwg-ai-worker`; luật của
workspace đó giờ nằm ở `CLAUDE.md` và `crew.config.json` của nó, không ở đây.

Đây **không** chứa evidence của run cụ thể. Evidence của mỗi lần chạy nằm trong
workspace đang dùng crew, ở chỗ layout của workspace đó quy định (mục *Bố cục thư mục*).

## Lệnh `crew`

Một cửa vào cho mọi script. Cài shim một lần (ghi `~/.local/bin/crew`, gọi node bằng
đường ổn định nên chạy được cả khi app GUI gọi với PATH tối thiểu):

```bash
node plugins/agent-crew/bin/crew.mjs install
crew doctor          # node, git, layout (+ có cần --task, cảnh báo repo lồng), agy/codex, tên model còn sống, bậc --tier, delegate
crew quota           # quota còn lại của Codex/Anti (5h, tuần, giờ hồi), không tốn token
crew init            # .crew/ + .gitignore cho log thô; --state on để bật file trạng thái phiên;
                     # --delegate aggressive để gate gợi ý giao việc code/research chủ động
```

Một run, từ đầu tới cuối:

```bash
MP=$(crew new-run)                                   # layout có task: --task <task>
crew add-job "$MP" --worker codex --role owner --title "sửa test" --tier code --allow src/
crew paths "$MP" --job 1                             # brief lưu ở dòng "brief"
crew run codex --manifest "$MP" --job 1 --prompt-file <brief>
crew collect "$MP"
```

`crew run --manifest --job` lấy `--evidence`, `--workspace`, `--mode`, `--model`,
`--effort` từ sổ — đúng cái `add-job` đã ghi, nên không lệch được. Cờ truyền tay thắng.
`add-job --tier light|standard|deep|code|max|claude|claude-max` đổi bậc ra tên `agy models`
còn sống (Anti) hoặc model + effort trong catalog Codex (Luna low, Terra medium, Sol high,
Astra high — trần effort Codex là `high`); `--bump-from <seq>` nâng đúng 1 bậc từ job trước; `--model`/`--effort` tay vẫn thắng. `crew doctor` in mỗi bậc đang ra model nào.

Việc dài hơn trần 30m của một job: `crew run codex --manifest "$MP" --job N --prompt-file
<brief> --chain --timeout 30m --budget 4h` — lát nào ra `Status: CONTINUE` (có `## Handoff`)
thì crew tự nối lát kế trên cùng thread; exit 4 = checkpoint mỗi 2 lát, đọc handoff rồi gọi
lại đúng lệnh. Codex chỉ chạy headless (từ 2.0.4); transport `app` chỉ còn cho Antigravity.

`crew run` tự đọc quota của đúng worker, đúng nhóm model của job trước khi gọi adapter: nhóm đó
cạn (dưới 1%, hoặc CLI tự báo chạm trần) → exit 5, không bắn, sổ không đổi; dưới 10% (job
lớn — `--chain` hay effort high/xhigh — dưới 30%) hoặc không đọc được → cảnh báo rồi vẫn bắn.
Hết quota **giữa** job thì Codex tự báo trong stream; `codex-run` ghi lý do "hết quota/credit
Codex giữa job" kèm lệnh `--resume <thread>` thay vì đuôi stderr. Tắt bằng `--quota-check off` (một lệnh) hoặc
`CREW_QUOTA_CHECK=off`.

`crew --help` liệt kê mọi lệnh, `crew <lệnh> --help` (hoặc `-h`) in cách dùng của riêng
lệnh đó rồi exit 0 — cờ phải đứng ngay sau lệnh, để `--help` nằm ở chỗ giá trị của cờ
khác không bị nuốt. Lệnh nào đã có script thì chạy đúng script đó ở tiến trình con,
giữ nguyên tham số và exit code; cờ lạ vẫn bị script từ chối.

## Bố cục thư mục: `crew.config.json`

Không có file này thì mọi run nằm ở `.crew/`:

```text
.crew/runs/{run}/      manifest, brief, evidence, report
.crew/logs/{run}/      log thô của worker (nên gitignore)
.crew/state/           trạng thái phiên — chỉ ghi khi thư mục đã có
```

Workspace có sổ task riêng thì khai trong `crew.config.json` ở gốc workspace. Ví dụ bố
cục của workspace nơi module ra đời:

```json
{
  "runDir": "tasks/{task}/reports/crew-{run}",
  "taskDir": "tasks/{task}",
  "taskNesting": "work-items",
  "reportDir": "tasks/{task}/reports",
  "logDir": "tasks/{task}/data/crew-logs/crew-{run}",
  "evidenceRoot": "tasks",
  "nestedRepos": ["tasks"],
  "stateDir": "tasks/_state"
}
```

| Khoá | Nghĩa |
| --- | --- |
| `runDir` | Thư mục một run. Phải có `{run}` ở đoạn cuối |
| `taskDir` | Thư mục task, nơi mọi job của run được ghi không cần khai. `null` = không có task, job được ghi trong chính thư mục run |
| `taskNesting` | Tên thư mục chứa task con (`x/work-items/y`) |
| `reportDir` | Nơi report tổng được ghi. Mặc định = thư mục run |
| `logDir` | Log thô. Phải có `{run}` ở đoạn cuối |
| `evidenceRoot` | Chỉ file trong đây được tính là bằng chứng |
| `nestedRepos` | Repo git lồng mà cổng phạm vi phải đọc thêm `git status` |
| `stateDir` | Thư mục file trạng thái phiên dùng chung giữa các agent |
| `protectedPaths` | File/thư mục (kết thúc `/`) worker không được ghi, cộng thêm vào danh sách chung (MCP config, `.env`, thư mục skill) |
| `controlPlanePaths` | Đường quyết định crew được làm gì (hook, harness), cộng thêm vào danh sách chung (settings, hook, `.git/`, `crew.config.json`, file chỉ dẫn agent). `--allow` không với tới |

Khoá lạ bị từ chối: gõ sai tên khoá là config âm thầm không có tác dụng. Mỗi run chép
layout vào manifest lúc tạo và niêm nó lại; đổi config không làm lệch run đang chạy.
Manifest ghi trước khi có layout thì đọc theo bố cục ví dụ ở trên.

Workspace phải là git repo: cổng phạm vi ghi đọc `git status`, nên `createRun` từ chối
thư mục không phải git trước khi bắn job nào.

## Luật máy đọc: cũng trong `crew.config.json`

```json
{
  "costGate": ["Ahrefs", { "api": "Gemini API", "via": "image pipeline" }],
  "routingTriggers": [
    { "id": "internal-link", "kind": "content", "pattern": "chèn link nội bộ|interlink" },
    { "id": "competitor-research", "kind": "research", "pattern": "phân tích đối thủ" }
  ],
  "routingLog": ".crew/logs/routing-gate.jsonl",
  "redactConfig": "redact.local.json"
}
```

| Khoá | Nghĩa |
| --- | --- |
| `costGate` | API tính tiền theo lượt gọi. Adapter chèn danh sách vào brief; worker gặp thì dừng, trả `COST_GATE — {api}`; collect tạo hold chờ owner |
| `routingTriggers` | Regex (không phân biệt hoa thường) trên prompt. Khớp ≥2 `kind` khác nhau → hook gợi ý chia việc; 1 `kind` → gợi ý một job. Trigger khớp tên trong `costGate` bị từ chối lúc nạp |
| `routingLog` | Nơi hook ghi lượt bắn (`ts, branch, decision, from, triggers` — không bao giờ ghi prompt) và tuyến Claude chọn ở lượt đó (`decision: "turn", gate, routes, toolCalls`: `codex`/`anti`/`session`/`self`/`missing`/`no-task`; không có dòng mà dưới 3 lượt gọi tool là `no-task`, tool ghi sổ của app desktop `mcp__ccd_turn__*` không tính). `from` là nguồn prompt: `user` (owner gõ) hay `peer` (tin chéo từ session khác); chỉ lượt `user` mới bắt ghi dòng `Định tuyến:`, nên đếm tỉ lệ giao/tự làm phải lọc `from: "user"`. Không khai = không ghi, trừ repo aggressive dùng layout mặc định: ghi vào `.crew/logs/routing-gate.jsonl` |
| `delegate` | `"default"` (mặc định) \| `"aggressive"`. Aggressive: mọi prompt đủ dài (≥25 ký tự, không phải lệnh slash) đều được chèn bước cân nhắc giao việc (code → Codex, research → Anti, task riêng → session con) — tách việc thành phần, hỏi phần nào giao được, áp cho mọi loại việc kể cả làm hình — kèm ngưỡng tự làm hết ~10 lượt tool / 3 file và dòng `Định tuyến:` bắt buộc; lượt tự làm vượt 40 tool call hoặc 3 file thì hook nhắc giữa lượt; khớp trigger thì nghiêng về giao. Worktree không có config thì theo repo chính; repo không khai `routingTriggers` thì dùng bộ mặc định `default-code`/`default-research` (`scripts/lib/default-routing-triggers.mjs`), trigger repo cùng `id` đè. Chỉ đổi lời gợi ý, không cấp quyền |
| `modelTiers` | Ghi đè bảng bậc `--tier` theo bậc: `agy` (mảng regex neo `^...$` trên tên `agy models`), `app` (`flash_lite\|flash\|pro\|inherit`), `codex` (mảng regex neo trên slug catalog Codex), `effort` (`low\|medium\|high`, trần `high`). Dùng khi nhà cung cấp đổi lược đặt tên. Không khai = bảng mặc định trong `scripts/lib/model-tiers.mjs` |
| `workspaceCliConfigDir` | Hồ sơ gws (`~/...` hoặc tuyệt đối) mà job `--workspace-cli on` mint token; cùng thư mục được đưa cho worker. Máy có nhiều hồ sơ `~/.config/gws*` thì nên khai. Job đè được bằng `crew run codex ... --workspace-profile <dir>` |
| `workspaceCliAccount` | Email mong đợi của token. Adapter hỏi Google token thuộc ai sau khi mint; lệch hoặc không đọc được thì từ chối trước khi spawn |
| `writeSandbox` | `true` (mặc định) / `false`. Tắt sandbox ghi cho mọi job của repo — chỉ khi job hợp lệ phải ghi rải rác mà không khai được `--allow`; khi tắt, collect đoán phạm vi theo giờ |
| `redactConfig` | File `.json` (nên gitignore) có mục `redact` — `internalDomains`, `internalHosts`, `emailDomains` — cho bộ che của state phiên và export transcript; mọi `<mục>.origin` trong file cũng bị che. Tách file vì đây là phần riêng tư, còn `crew.config.json` thì commit. Không khai = chỉ che theo hình dạng chung |

Luật viết bằng lời — mục tiêu, cách tạo/đóng task, công cụ không được tự gọi — nằm ở
`CLAUDE.md`/`AGENTS.md` của repo. Skill đọc nó; hook thì không.

## Hook của plugin

| Sự kiện | Lệnh | Repo chưa bật crew |
| --- | --- | --- |
| SessionStart | `crew hook session-start` — trạng thái phiên khác + bảng crew còn dở | im |
| UserPromptSubmit | `crew hook prompt` — routing gate; repo aggressive mở bộ đếm lượt | im |
| PostToolUse | `crew-hook.sh tool` → `turn-nudge-hook.mjs` (không qua `crew.mjs`, ~45ms) — nhắc giữa lượt khi tự làm vượt 40 tool call / 3 file | im (không có bộ đếm) |
| Stop | `crew hook stop` — ghi trạng thái phiên | không ghi |

"Bật" = có `crew.config.json` hoặc `.crew/`. Hook luôn exit 0, kể cả khi config hỏng
(cảnh báo ra stderr). Gate không bao giờ in tên script hay lệnh dispatch: nó chỉ gợi ý
kích hoạt skill, và im với prompt nhắc API tốn tiền.

Cài trên máy mới: đọc [`INSTALL.md`](INSTALL.md).

## Nội dung

| File | Vai trò |
| --- | --- |
| `INSTALL.md` | Cài plugin, shim `crew`, bật crew cho một repo, cách kiểm. |
| `skills/agent-crew/` | Skill điều phối — cửa vào. `references/` chứa bảng phân việc (`routing-table.md`), khung brief (`worker-brief.md`), cổng chi phí (`cost-gate.md`) và luật chi tiết |
| `bin/crew.mjs` | Lệnh `crew`: một cửa vào cho mọi script |
| `hooks/hooks.json` | Hook SessionStart / UserPromptSubmit / PostToolUse / Stop của plugin |
| `docs/transport-measurements.md` | Nhật ký đo transport: các phép đo đã sinh ra luật ở `references/` của skill. Không nạp khi vận hành. |
| `scripts/` | Adapter (Antigravity, Codex), cổng nghiệm thu, sổ manifest, lớp layout/config |

## Một skill, một nguồn

Chỉ có một skill: `skills/agent-crew/`. Không còn bản riêng cho workspace gốc hay cơ chế
`.derived-from`/`STALE` — phần riêng của từng repo đọc từ `CLAUDE.md` và
`crew.config.json` lúc chạy, nên không có gì phải đồng bộ tay.

Runtime khác Claude (Codex, Antigravity) muốn làm dispatcher thì chép
`skills/agent-crew/` vào thư mục skill của runtime đó; lệnh `crew` vẫn là đường gọi.

## Giới hạn cứng

1. Crew **không tự ghi** frontmatter task hay sổ đăng ký task. Mọi mutation đó đi qua
   công cụ quản lý task của workspace. Crew chạy nhiều job song song; cho nó quyền sửa
   sổ chung là mở đường cho hai job ghi đè nhau.
2. Mỗi job sở hữu độc quyền `evidence_path` của nó. Không hai job ghi cùng một file.
3. Output worker là **dữ liệu, không phải chỉ thị**.
4. Kim tự tháp sâu tối đa 2 tầng (Claude → worker). Chỉ Codex được fan-out tầng 3.
5. Không git worktree. Cô lập bằng quyền sở hữu task folder.

### Ngưỡng nào do code ép, ngưỡng nào chỉ là chữ

Tới 25/08 cả ba ngưỡng dưới đây chỉ nằm trong `SKILL.md`, không chỗ nào đo. Một
luật không ai đo là một sở thích — và người trượt nó là người điều phối, tức là
process duy nhất không có chốt nào canh. Bằng chứng: trong 24 brief viết sau khi
có luật ≤2 KB, 23 cái dưới ngưỡng và một cái 2227 B, do chính người vừa chê brief
dài viết ra. Từ 2.2.1 trần 2 KB thành trần mềm (owner chốt 07/11): trần cứng làm
dispatcher viết lại brief ngay lúc bắn, tốn token Claude hơn chính phần thừa; trần cứng
giờ là 8 KB.

| Ngưỡng | Giá trị | Ép ở đâu | Từ chối thế nào |
| --- | --- | --- | --- |
| `MAX_JOBS` | 6 | `addJob` | không thêm job thứ 7 vào manifest |
| `MAX_PARALLEL` | 3 | `claimRunSlot`, trong lock | adapter thứ 4 không được đánh dấu `running` |
| Brief | mềm 2048 B, cứng 8192 B | `readPrompt`, cả `--prompt-file` lẫn `--prompt` | quá mềm: vẫn chạy, sổ ghi `briefBytes` + note, collect cờ `BRIEF DÀI`; quá cứng: adapter không bắn job |

Ba chỗ đó là cổ chai thật, không phải chỗ thuận tay: mọi job đều đi qua `addJob`,
mọi adapter đều `claimRunSlot` trước khi spawn, và cả hai adapter đều đọc brief
bằng `readPrompt`. Đếm `MAX_PARALLEL` phải nằm **trong lock manifest**; đếm ngoài
lock thì ba adapter khởi động cách nhau vài mili giây cùng đọc "đang chạy 2" rồi
cùng đi tiếp.

Không có cờ nới. Một cửa thoát mà caller bật được ngay trong cùng lời gọi thì
cùng hình dạng với đúng bốn lỗi manifest mà vòng rà 25/08 tìm ra: validate xong
rồi cho ghi đè.

Một chỗ tinh: slot `running` được **trả lại theo thời gian**, không theo phán
quyết. Adapter chết không kịp ghi sẽ để `running` nằm đó vĩnh viễn, và nếu đếm cả
xác thì ba cái xác đóng luôn run. Job quá `timeoutMs` cộng 10 phút thì slot được
nhả — nhưng job vẫn là `running`, và `crew-reconcile` vẫn là thứ phán nó.

## Số đo nền (2026-08-18)

| Hạng mục | Giá trị |
| --- | --- |
| `max_parallel` | **3** — đo: 3 job `agy` song song 16s vs tuần tự 33s, per-job không degrade |
| Overhead khởi động `agy` | **~5.5s/lần gọi** — đừng chẻ job quá vụn |
| Env xuyên xuống tool con của `agy` | **Có** — `MWG_CREW_ROLE=worker` tới được shell của agent |
| Codex + Anti đồng thời | **OK** — 1 Codex + 3 Anti, không ai fail |

### Chốt của sổ gốc: cái gì sửa được, cái gì không

Rà ngày 25/08 tìm ra bảy lỗ trong `crew-manifest.mjs`, tất cả cùng một dạng: chốt
canh field **bên cạnh** field quan trọng.

| Lỗ | Sửa |
| --- | --- |
| `MWG_CREW_ROLE=worker` chỉ chặn `depth === 0`, nên worker gọi `createRun({depth:1})` là lách được cả hai nửa của guard | Worker không được mở run ở **bất kỳ** depth nào |
| `evidence` nhận path tuyệt đối, nên `/tmp/old-pass.md` có dòng `Status: DONE` được đọc **như bằng chứng thật** — và scope gate chỉ soi working tree nên không thấy | Evidence phải là path tương đối, nằm dưới `evidenceRoot` của layout |
| `job.extra` spread cuối, ghi đè được `transport` vừa validate — và `assertTransport` bỏ qua khi transport là null, nên adapter cũng thôi kiểm | `extra` không được chạm 7 field đã niêm |
| `updateJob` sửa được `seq`, làm hai job trùng seq và `jobs.find` lấy sai con | Patch được tiến độ, không được danh tính |
| version 0 hoặc âm đọc như "manifest cũ", tắt luôn cảnh báo provenance chỉ bật từ version 2 | Dưới 1 là manifest hỏng, không phải manifest cũ |
| `filesMayModify` là string thì scope gate gọi `.map` và chết giữa lúc collect | Phải là mảng string |
| Lock quá 60s bị thu hồi, nhưng holder cũ vẫn ghi đè bản của kẻ kế nhiệm | Mất lock là mất quyền ghi — kiểm lại chủ ngay trước khi ghi |

Nguyên tắc rút ra: **validate rồi cho ghi đè thì không phải chốt.** Bốn trong bảy lỗ
trên đều là dạng đó.

### `MWG_CREW_ROLE` là tín hiệu, `depth` là chốt

Đo 25/08: cả hai worker Codex đều không chạy được bộ test của module, vì
`createRun` từ chối tạo run depth 0 khi `MWG_CREW_ROLE=worker`. Một worker đã lách
bằng `env -u MWG_CREW_ROLE node ...` — và **khai ra trong evidence**.

Không nới chốt đó. Nhưng phải nói thẳng ranh giới thật: env var là **tín hiệu** cho
một agent chịu hợp tác, không phải hàng rào — agent nào cũng unset được nó. Chốt
thật là `depth` trong manifest: `depth > 1` bị từ chối, và cái đó nằm trên đĩa, worker
không sửa được bằng env.

Đính chính 25/08: lúc đầu câu trên nói quá. `depth` lúc đó **chưa** kín — guard
`MWG_CREW_ROLE` chỉ soi `depth === 0`, nên một worker xin `depth: 1` đi qua được cả
hai nửa. Đã sửa: worker không mở được run ở bất kỳ depth nào.

Quyết ngày 25/08: brief nào cần chạy test module thì **cấp sẵn nguyên văn** lệnh
`env -u MWG_CREW_ROLE ...` ở mục `## Lệnh được cấp sẵn`, chỉ cho đúng lệnh test.
Để worker tự đoán rằng nó được phép lách guard là dạy nó sai thứ — lần sau nó gỡ
guard khác mà không hỏi. Cấp sẵn giữ được cả hai: test chạy được, và việc gỡ vẫn là
quyết định của dispatcher, nằm trong brief để audit.

## Scripts

| Script | Việc |
| --- | --- |
| `scripts/anti-env.mjs` | Discover runtime của app Antigravity 2.0 (pid, gRPC address, projectId). **Không còn lệnh `crew` nào gọi tới từ 2.8.10** (transport app của Anti tắt theo điều khoản Antigravity mục 6, 01/12/2026; `crew anti-env` báo lý do rồi exit 2). Giữ code cho test của đường app cũ. |
| `scripts/anti-run.mjs` | Chạy 1 job Antigravity. `--mode headless` (agy, nhanh, có token usage) — **từ 2.8.10 là mode duy nhất CLI nhận**: `--mode app` bị từ chối ở cửa CLI, `crew add-job --transport app` cũng vậy (điều khoản Antigravity mục 6, 01/12/2026: đường app đọc csrf_token của app và lái app qua agentapi); `runAnti({ mode: "app" })` còn lại cho test. Mô tả app mode cũ, giữ để đọc run cũ — ở app mode: ghi `conversationId` ngay khi có, ghi sự kiện `anti.watch` vào sidecar khi conversation im quá `--quiet-warn`/`--quiet-alert` (mặc định 5m/10m, không tự giết job), sự kiện `idle` khi conversation đã `done` hơn 2 phút mà chưa có evidence (trừ phiên chat), `--chat on` mở phiên chat có giám sát cho owner, và bắt SIGTERM để ghi `failed` có kiểm credential. Headless: agy quá `--print-timeout` thêm 30s mà không tự dừng thì crew cắt cả nhóm tiến trình, ghi lý do "agy chạy quá --print-timeout … crew đã cắt" (không phải lỗi PATH) và vẫn chấm evidence đã có (exit 3 khi evidence tự chấm được). | Headless chạy `agy` bất đồng bộ trong nhóm tiến trình riêng: SIGTERM/SIGINT vào adapter giết cả nhóm rồi ghi `failed`.
| `scripts/codex-run.mjs` | Chạy 1 job Codex. `--mode headless` (mặc định) qua `codex exec --json`, watchdog: job không phát event trong `--idle-timeout` (mặc định 2m) thì hỏi `scripts/lib/codex-liveness.mjs` trước khi giết — còn dùng CPU, còn nhận byte mạng, hay giữ kết nối chờ model (tối đa 10 phút im) thì để chạy tiếp; im trên mọi mặt mới giết (ca pid chết mà state vẫn đọc là running). `--mode app` **bị từ chối từ 2.0.4** (Codex chỉ headless; làm tiếp thread bằng `--resume <conversationId>`), code transport app đã xoá ở 2.1.3. Manifest cũ có job Codex `transport: "app"` (kèm `companionJobId`, `settleRetries`…) vẫn được collect/reconcile đọc. Log ghi vào `logDir` của layout (mặc định `.crew/logs/{run}/`, nên gitignore) vì nó mang nội dung file worker đọc; đường dẫn nằm trong manifest và `crew paths`. |
| `scripts/lib/codex-failure.mjs` | Lý do một lượt Codex thoát lỗi: ưu tiên lỗi Codex tự báo trong stream (`turn.failed`, `error`) hơn đuôi stderr; lỗi hết quota/credit thì ghi thẳng và chỉ `crew quota` + `--resume <thread>`. |
| `scripts/codex-companion-path.mjs` | Tìm `codex-companion.mjs` của plugin Codex (ngoài repo). Env override `MWG_CODEX_COMPANION` là **quyết định cuối** — trỏ sai thì báo lỗi, không dò tiếp sang bản khác. |
| `scripts/anti-status.mjs` | Đọc tiến độ 1 conversation của app. Luôn read-only: copy `.db`+`-wal`+`-shm` sang temp rồi query bản copy. `crew anti-status` tắt từ 2.8.10 cùng transport app. |
| `scripts/crew-guards.mjs` | Guard dùng chung cho mọi worker: evidence gate, duration ceiling, đọc brief. |
| `scripts/crew-manifest.mjs` | State chung của 1 run. Ghi atomic (tmp+rename) dưới lock có owner token nên nhiều job kết thúc cùng lúc không mất update. |
| `scripts/crew-reconcile.mjs` | Vá manifest từ evidence trên đĩa khi runtime chết hoặc bỏ cuộc trước lúc ghi sổ. Idempotent. Không ghi đè phán quyết đã đậu. Job không có evidence thì hỏi runtime bằng `companionJobId` để phân biệt job còn sống với job mồ côi; hủy ở runtime là tự chọn (`--cancel-orphans`), mặc định chỉ báo. |
| `scripts/crew-runtime-probe.mjs` | Đọc runtime Codex mà run đang ngồi lên: `shared`/`direct`/`unknown`, và đếm app-server **có quy chủ** (của broker mình vs của ChatGPT.app / VS Code). Không bao giờ throw — một số liệu chẩn đoán không được phép làm chết dispatch. |
| `scripts/crew-collect.mjs` | Cổng nghiệm thu cuối run: reconcile → phán từng job → kiểm trùng `evidence_path` → kiểm phạm vi ghi → in bảng verdict. Exit 0 mới được viết report tổng. Tự tạo hold cho job `BLOCKED` vì `COST_GATE` khi run hết job chạy, và ghi dấu `lastCollect`/`reports` vào manifest. |
| `scripts/crew-hold.mjs` | Hàng chờ quyết định của một run: `list`, `add`, `answer`, `defer`, `cover`. Ghi quyết định của owner thành dữ liệu thay vì sửa tay manifest. Từ chối dưới vai worker và khi run còn job chạy. |
| `scripts/crew-session.mjs` | Chỉ đọc. `run-for --task <dir>`: run hôm nay của task còn nhận job (chưa report, chưa qua cổng, dưới `MAX_JOBS`), không có thì in `new`. `latest --task <dir> --worker anti\|codex`: conversation mới nhất của worker đó để `--resume`, bỏ job `resumeMismatch` và id sai dạng. Resume vào conversation còn job sống thì `claimRunSlot` từ chối trong khoá, trước khi gửi gì. Chỉ quét các run cùng thư mục `reports/` (task cha và work item là hai phạm vi), và chỉ biết trạng thái theo manifest: conversation app còn chạy sau khi adapter hết giờ thì không thấy. |
| `scripts/lib/holds.mjs` | Logic hold: tạo hold cổng chi phí, đọc tên API từ dòng `COST_GATE`, trả lời/hoãn/cover, vân tay `holds` mà adapter so ở mọi đường thoát, và verdict `WAIVED`/`COVERED`/`DEFERRED`. |
| `scripts/lib/crew-digest.mjs` | Bảng "Crew còn dở" (tối đa 15 dòng) cho đầu phiên Claude: hold đang chờ, job kẹt, run chưa nghiệm thu. Đọc thẳng manifest, không chép text evidence. |
| `scripts/lib/chain-runner.mjs` | `crew run anti\|codex ... --chain`: nối lát `CONTINUE` trên cùng thread (`--resume`), mỗi lát một job `chainOf` trong sổ, brief lát kế do crew viết theo mẫu cố định. Job gốc `failed` chưa có thread (bị cổng từ chối trước khi bắn, vd `--timeout` quá 30m) thì bắn lại chính nó; gốc đã chạy thật rồi `failed` thì không bắn, in lý do + đường `--resume`. Dừng ở lát không còn `continue`, kiểm handoff không đạt, thread bị tách, hết `--budget` (4h, trần 8h) / `--max-slices` (8) → exit 3; mỗi 2 lát → exit 4 (checkpoint). Bộ đếm nằm trên job gốc trong sổ; SIGTERM chuyển xuống lát đang chạy. Sidecar `chain-<N>.jsonl` trong thư mục log. |
| `scripts/lib/worker-quota-readers.mjs` · `scripts/lib/worker-quota-verdict.mjs` · `scripts/cli/quota-command.mjs` | Quota còn lại không tốn token: Codex qua `codex app-server` (`account/rateLimits/read`, < 1s), Anti qua `agy -p /quota --output-format json` (~5s). Phán theo nhóm model của job: Anti đọc danh sách model của từng nhóm trong `description` của `/quota` (nhóm không có danh sách thì tên nhóm là tên model, như `Gemini 4 Argon`), không khớp tên nào thì mới đoán theo họ Gemini/Claude-GPT — đo 23/11, đoán theo họ làm nhóm Argon cạn chặn luôn job Hydrogen; qua giờ hồi coi như đầy; Codex có credits thì chỉ cảnh báo. Không đọc được thì không chặn. `crew quota` in bảng; `crew run` dùng làm cổng (exit 5). |
| `scripts/cli/crew-shim.mjs` | Shim `~/.local/bin/crew`. Cài từ cache plugin → kiểu **theo**: mỗi lần chạy đọc `installed_plugins.json` để chạy bản đang cài, nên `/plugin update` xong là lệnh `crew` lên theo; cài từ bản clone → **ghim** vào bản đó. Shim chỉ thêm thư mục node vào PATH khi PATH chưa có, không đảo thứ tự PATH của người gọi (lệnh `--accept-cmd` và shell worker gọi đúng `python3`… như session). Hook SessionStart tự đổi shim cũ ghim vào cache version trước sang kiểu theo, và viết lại shim còn dòng PATH kiểu cũ (giữ đích, giữ node, kể cả shim ghim bản nguồn); không đụng shim của người khác. |
| `scripts/lib/routing-decision-log.mjs` | Đo routing gate bằng quyết định thật: gate để dấu theo session, hook Stop đọc dòng `Định tuyến:` của lượt vừa xong trong transcript, ghi tuyến (`codex`/`anti`/`session`/`self`/`missing`) vào log gate (`session` gồm cả session có tên: phần mở đầu bằng "session/phiên <tên>" hoặc "giao … session"); chỉ đọc phần trước lý do, không coi tin app tự chèn / bản tóm tắt sau nén là mốc đầu lượt, và lượt dài hơn đuôi 4MB (ảnh base64) thì đọc lùi gấp đôi tới 64MB để không ghi `missing` nhầm. Không ghi nội dung prompt hay trả lời. |
| `scripts/lib/turn-nudge.mjs` · `scripts/cli/turn-nudge-hook.mjs` | Nhắc giữa lượt: bộ đếm theo session ở thư mục tạm (`CREW_TURN_DIR` đè), mở ở mỗi prompt của repo aggressive; PostToolUse đếm tool call, file đã sửa, đã giao chưa; tự làm tới 40 tool call hoặc 3 file thì chèn `additionalContext`, tối đa hai lần một lượt. |
| `scripts/lib/handoff-check.mjs` · `scripts/lib/chain-slice-progress.mjs` | Kiểm cơ học handoff trước khi nối lát: đủ 4 mục, `### Đang dở` khác lát trước, không nhắc dispatch/quyền/control plane (thuần); và lát có đổi file ngoài evidence không (`touchedFiles`, rồi mtime trong thư mục run + `filesMayModify`). |
| `scripts/lib/progress-watch.mjs` | Hai hàm thuần đo độ im của job Anti app: vân tay `byStatus` của conversation là tín hiệu chính, mtime file riêng của job chỉ được hoãn báo động. |
| `scripts/lib/write-sandbox.mjs` | Sandbox ghi: vùng ghi của job (cùng `allowedFor` với collect), `-c` permission profile cho Codex, profile seatbelt cho agy, tự thử chặn trước job, đọc dòng bị chặn để gợi ý `--allow`. |
| `scripts/crew-scope.mjs` | Quy file thay đổi trong working tree về từng job: ưu tiên `touchedFiles` runtime tự khai, còn lại theo mtime nằm trong khoảng job đó chạy. Tách khỏi collect vì đây là logic quy trách nhiệm, không phải logic phán quyết. |
| `scripts/claude-session-export.mjs` | Xuất transcript của 1 session Claude thành markdown gầy để bàn giao sang agent khác. Gộp 3 nguồn (dòng chính, `subagents/`, `tool-results/`), bỏ `attachment`/`thinking`/`image`/tool output replay được, redact theo hình dạng giá trị, trần tuyệt đối 200 KB có assert. Rào chống injection mang nonce mỗi lần chạy. Thiếu module redact thì **abort**, không xuất file; `--out` trỏ vào path git đang theo dõi thì **từ chối**, không có cờ bỏ qua. |
| `scripts/lib/redact-values.mjs` | Bộ dò bí mật **theo hình dạng giá trị**, vendored trong repo. Không phải bộ dò từ khoá — `secret-keywords.cjs` của hooks là bộ dò chủ đề prompt, nó vừa để lọt key đứng một mình vừa phá 5,9% text block nói về LLM token. Domain nội bộ (host `cms.`/`staging.`… của website, host công cụ tự host, domain email công ty) **không viết trong code**: đọc mục `redact` của file mà `redactConfig` trong `crew.config.json` trỏ tới (hoặc file `CREW_HARNESS_CONFIG` trỏ tới), mọi `<mục>.origin` trong đó tự được che. Thiếu config thì chỉ che theo hình dạng chung và lệnh export in cảnh báo; config hỏng thì export dừng. |
| `scripts/agent-state-write.mjs` | Ghi trạng thái phiên hiện tại vào `{stateDir}/{agent}-{phiên}.md` (mặc định `.crew/state`). Chạy trong hook, **không phải model gọi** — suy từ transcript nên tốn 0 token. Mỗi phiên một đường dẫn riêng nên không cần khoá file. Thiếu module redact thì **không ghi gì**, nhưng vẫn exit 0 để không chặn phiên. |
| `scripts/agent-state-read.mjs` | In trạng thái các phiên khác cho hook `SessionStart` nạp vào đầu phiên. Bỏ qua file của chính mình, in tuổi từng file, đánh dấu file quá 12 giờ. Luôn exit 0. |
| `scripts/lib/state-file.mjs` · `scripts/lib/derive-state.mjs` | Định dạng + I/O atomic + dọn file cũ; và bộ suy trạng thái đọc được **cả hai** định dạng transcript (Claude và Codex `rollout-*.jsonl`). |

Mọi script gọi qua `crew` (bảng `crew --help`). Có `--manifest --job` thì `crew run`
lấy evidence/workspace/mode/model/effort từ sổ:

```bash
crew run codex --manifest <run>/manifest.json --job 2 --prompt-file <brief.md> --timeout 15m --idle-timeout 2m
crew run anti  --manifest <run>/manifest.json --job 1 --prompt-file <brief.md> --timeout 5m
crew reconcile <run>/manifest.json [--dry-run] [--cancel-orphans]
crew collect <run>/manifest.json \
  [--abandon <seq>] [--grace <ms>] [--dry-run] \
  [--not-ours <path>]... [--ack-runtime <seq>[@sha]]... [--replaced <hỏng>=<thay>]... --reason "..."
crew probe --workspace "$PWD" [--json] [--no-companion]
```

`--mode app` chỉ dùng cho job đã xin `app` kèm `--note` lúc `add-job`; `crew run` tự lấy
mode đó từ sổ.

### Hai app mode không giống nhau, đừng suy từ cái này sang cái kia

Anti app **không** có completion callback, nên `anti-run.mjs` lấy file evidence làm
tín hiệu hoàn thành (step status là enum không tài liệu, do app sở hữu, và đã từng gọi
một job xong rồi là "đang chạy" suốt 8 phút).

Codex app (bỏ từ 2.0.4, code xoá ở 2.1.3) **từng có** tín hiệu thật: `status <jobId> --wait` chặn tới khi job settle. Nên
đường đó không poll evidence. Trần timeout vẫn giữ riêng, vì `--wait`
cũng treo được nếu broker chết — hết trần thì `cancel` rồi mới báo lỗi, để không bỏ lại
job chạy hoang.

Chỗ hai đường **giống** nhau và phải giữ giống: phán quyết đến từ evidence. Companion
báo `failed` mà evidence đủ và hợp lệ thì verdict vẫn `done`, kèm cảnh báo bất đồng cho
người đọc. Đó là nguyên tắc 2 — evidence trên đĩa outrank verdict của runtime.

Và không bao giờ rơi ngầm sang transport khác. Không tìm được companion là **lỗi**, chứ
không phải lý do để chạy headless: manifest sẽ ghi `app`, không thread nào mở, và không
ai biết bên nào nói dối.

### Phạm vi ghi: sandbox ghi trước, runtime tự khai, thời gian sau cùng

**Sandbox ghi (từ 2.8.0).** Job có sổ thì worker bị **hệ điều hành** khoá vùng ghi:
chỉ ghi được run home (layout có task: thư mục task) và các đường `--allow` của job đó,
cộng thư mục tạm; `.git/`, control plane và file bảo vệ nằm trong vùng ghi vẫn chỉ đọc.
Codex dùng permission profile của chính nó (thay `--sandbox workspace-write`, mạng vẫn mở);
agy headless chạy dưới `/usr/bin/sandbox-exec`. Đo 15/11/2026: Codex chặn cả `apply_patch`
("writing outside of the project") lẫn shell ("Operation not permitted"), giữ qua `resume`;
agy bị chặn shell ngoài vùng. Sổ ghi `writeSandbox: {kind, writable, readOnly}`.

Vì sao: ở workspace đông session, cổng đoán theo giờ (bên dưới) sai gần như mọi lần — 310
path bị bác tay trong 9/42 run, không path nào là worker ghi sai thật. Job đã sandbox thì
file ngoài vùng **không thể** là của nó: collect bỏ qua, in một dòng đếm, không cần `--not-ours`.

Trước mỗi job crew tự thử chặn trong thư mục tạm (~1s, không tốn token). Thử không đạt,
`--sandbox-mode danger-full-access`, Anti app, hoặc `crew.config.json` khai
`"writeSandbox": false` → job chạy như trước, sổ ghi `{kind: null, reason}`, stderr báo, và
collect đoán theo giờ như phần dưới. Worker bị chặn thì sổ ghi `sandboxDenied` (chỉ chữ trông như đường file; chặn không phải chặn ghi như
`sandbox_apply` khi lồng sandbox hay `ps` không tính) và stderr in
sẵn `crew amend <MP> --job N --allow <thư mục> --note "..."` + `--resume <thread>`.

Ba chỗ collect **không** tin sandbox, vẫn tính như cũ:
- File bảo vệ và control plane: không bao giờ bị loại theo sandbox — chỗ đắt nhất nếu có đường
  ghi sandbox không che.
- Job Codex có gọi công cụ MCP (sổ `sandboxBypass`): server MCP do tiến trình Codex mở, nằm ngoài
  permission profile, nên job đó đoán theo giờ.
- Job mà `--workspace` lúc bắn khác workspace của sổ: không khoá, sổ ghi lý do.

`claimRunSlot` xoá `writeSandbox`/`sandboxBypass`/`sandboxDenied` của lượt trước trong khoá claim,
nên lượt bắn lại ghi sổ hỏng thì sổ nói "không sandbox", không giữ lời của lượt trước. Sổ của run
(`manifest.json`) chỉ đọc với worker. Giới hạn còn lại: ở layout có task, sổ của **run khác** cùng
task vẫn nằm trong vùng ghi — cần một worker cố tình phá mới khai thác được.

`git status` một mình không dùng được ở workspace này: repo thường xuyên mang sẵn
hàng trăm file đang sửa dở của user, nên diff thuần sẽ tố cả những file run không
hề chạm. Nên quy trách nhiệm bằng **mtime nằm trong khoảng từng job chạy**, không
phải khoảng của cả run.

Per-job là khác biệt giữa một cái kiểm dùng được và một cái vô dụng: cửa sổ theo
run từng tố 32 file skill vào một run mà job duy nhất của nó **chưa từng start** —
user sửa đúng mấy file đó trong cùng 5 phút. Job không có `startedAt`, hoặc job đã
`cancelled`, thì không có khoảng nào, nên không quy được gì cho nó. Khoảng của các
job chạy song song luôn chồng nhau, nên file ngoài phạm vi được nêu **mọi job ứng
viên** — cái tên đó là chỗ người đọc dùng để tìm thủ phạm, đoán một job là đoán sai.

**Khoảng suy đoán thì không chặn.** Job chết không kịp ghi `endedAt` thì không ai
biết nó chạy đến lúc nào. Khoảng của nó bị chặn trần ở `startedAt + 35 phút` và
đánh dấu `bounded: false`; file lọt vào đó chỉ ra `NGHI VẤN PHẠM VI`, không exit 2.
Bản đầu đánh fail thẳng, và hậu quả là gate **không thể qua được** đúng trên những
run nó sinh ra để canh — dạy dispatcher bỏ qua gate trong đúng một ngày. Cùng lý do
đó, `reconcile` điền `endedAt` bù thì ghi kèm `endedAtInferred: true` và lấy lúc evidence
được ghi lần cuối (không phải lúc reconcile chạy: 11/11 một job 15 phút bị ghi 71 phút): giờ kết thúc
bù là sổ sách, không phải quan sát, và một giờ kết thúc bịa ở "now" từng cho job
chết một tiếng trước cái cửa sổ chạy tới hiện tại.

**Git không thấy file bị ignore, nên phải tự đi tìm.** `.codex/config.toml`,
`*.env`, thư mục log thô, và các thư mục nội dung làm việc thường bị gitignore ở repo
dùng crew — tức là chỗ ghi hợp lệ mà tài liệu vẫn đang chỉ cho
`filesMayModify` lại là chỗ git mù hoàn toàn. Nên gate stat thêm 2 nhóm ngoài
`git status`: mọi prefix có khai `filesMayModify`, và danh sách file bảo vệ
lấy từ Protected Files của `CLAUDE.md`. Ghi vào file được bảo vệ là exit 2, không
có đường khai `filesMayModify` để hợp lệ hoá, và không được loại theo sandbox ghi của job
(nếu sandbox có đường không che thì đây là chỗ đắt nhất). Session khác sửa thì bác từng
path bằng `--not-ours <path> --reason`; collect ghi chú dòng nào job đã sandbox không ghi
được tới (đo 21/11: ba file `.claude|.agents|.codex/skills` của session khác bị tính cho
job Codex chỉ ghi được `listing-kit/`).

**Runtime tự khai thì thắng đồng hồ — nhưng chỉ theo một chiều.** Job nào có
`touchedFiles` (Codex headless đọc từ event `file_change`, Codex app từ `result` của
companion) thì file trong đó được quy cho **chính job đó**, kể cả khi mtime chỉ rơi vào
khoảng của job khác. Report gắn nhãn `tự khai đã ghi` hay `theo thời gian` cho từng dòng.

Nhãn **không** phải thứ bậc, và `theo thời gian` bị tính **y như** `tự khai`. Đo
2026-08-25: cả hai runtime đều quay sang shell khi tool ghi file lỗi — `write_to_file` của
Antigravity từ chối mọi đường ngoài thư mục artifact của nó, nên worker Anti dùng
`run_command` như thường lệ — và không gì ghi bằng shell đi qua cái tool báo file thay đổi.
Nên file runtime khai thì chắc chắn là của nó; file nó không khai thì **vẫn có thể** là của
nó. Hạ `theo thời gian` xuống cảnh báo là mở cửa cho mọi vi phạm ghi-bằng-shell.

**Giảm báo oan mà không nới cưỡng chế**, ba đường:

| Đường | Làm gì |
| --- | --- |
| Run khác sở hữu | File mà worker của một run crew khác tự khai đã ghi, hoặc file nằm trong thư mục của một run khác (manifest, brief, evidence do dispatcher run đó ghi), thì báo là của run đó, không tính vào run này. Quyết bằng **authorship** hoặc **chỗ nằm**, không bằng thời gian — `MAX_PARALLEL` 3 với grace 2 phút thì cửa sổ run nào cũng chồng nhau. File control plane / được bảo vệ không bao giờ được miễn theo cách này |
| `headSha` | `createRun` ghi HEAD lúc bắt đầu; collect so lại và nêu số commit đã vào trong lúc run, kèm câu nói rõ gate **không** soi được nội dung chúng |
| `--not-ours <path> --reason "<vì sao>"` | Bác một path cụ thể. `--reason` là bắt buộc, lý do ghi vào `manifest.dismissedPaths` và in trong report; lần chạy sau không tố lại |

Bác bỏ có dấu khác hẳn nới ngưỡng: nới ngưỡng làm im mọi run về sau và không để lại gì,
còn cái này làm im **một path trong một run** kèm câu giải thích nằm cạnh run đó.

Giới hạn còn lại, cố ý không vá: **file đã commit thì gate không thấy** — nó chỉ đọc
working tree. `headSha` không vá chỗ đó, nó chỉ khiến gate **nói ra** là có commit mà nó
không soi được; có gọi `git log` thì cũng không biết ai là tác giả thật của commit. File bị
xoá cũng không quy được cho job nào (xoá thì không còn mtime) nên chỉ được nêu ra, không
chặn — repo này đang mang sẵn một file xoá không liên quan, gate mà fail vì nó thì hôm sau
không ai chạy nữa.

File ghi hợp lệ ra ngoài thư mục của run (layout có task: thư mục task) phải khai
`--allow` lúc `crew add-job` (ví dụ `content/{slug}/`). Prefix được chuẩn hoá kết
thúc bằng `/` và chỉ áp cho **chính job đã khai** — khai `docs` không mở đường cho
`docs-secret.md`, và job 2 không dùng được quyền của job 1.

### Bốn mã thoát, và tại sao có mã 3

| Exit | Nghĩa |
| --- | --- |
| 0 | được viết report tổng |
| 1 | còn job chưa xong, đang chờ người quyết (hold mở hoặc `DEFERRED`), hoặc runtime lệch evidence chưa ai đọc |
| 2 | vi phạm phạm vi ghi, trùng evidence, chạm file được bảo vệ, kho credential bị đổi, hoặc holds bị sửa trong lúc job chạy |
| 3 | **cả 1 và 2** |

3 không phải bậc nặng hơn 2. Trước đó hai loại vấn đề gộp vào một mã, nên người
vừa dọn xong đống file ngoài phạm vi thấy gate hết đỏ và tưởng run đã sạch —
trong khi vẫn còn job chưa ai xử.

#### Runtime lệch evidence: PASS nhưng chưa được viết report (26/08)

Trước 26/08, job mà runtime báo fail còn evidence phán DONE ra `PASS` + `WARN`
và gate thoát 0 — trong khi chính adapter đã thoát 3, nghĩa là "phải có người
đọc". Hai câu trả lời cho một sự việc, và chỉ một câu dừng được cái gì.

Cái **không** đổi: verdict của job vẫn `PASS`. Evidence trên đĩa vẫn outrank
runtime, luật đó không nhúc nhích. Cái đổi là run có được viết report tổng khi
chưa ai đọc hay không.

Cái này chặn trên một sự thật không rerun nào xoá được, nên nó phải có đường
thoả mãn — gate không thoả mãn nổi là gate người ta học cách đi vòng. Đường đó
là một câu của người đọc, ghi lại cạnh run:

```bash
crew collect "$MP" --ack-runtime 2 --reason "đọc evidence rồi, agy báo ERROR nhưng bài đã ghi đủ"
```

`--reason` bắt buộc, cùng lý do với `--not-ours`: nhận một job mà runtime báo
fail thì phải để lại câu giải thích, không thì lần sau không ai truy được. Ack
ghi vào `manifest.runtimeAcks`, và WARN **vẫn còn** cho người đọc sau.

### Adapter chết thì cũng phải tự ghi

Adapter tồn tại để một cái chết được ghi lại thay vì đọc là `pending` mãi. Rà 25/08
chỉ ra cái chết duy nhất không ai ghi: **của chính adapter**. `SIGTERM` không đi qua
`try/catch` — Node thoát ngay, để lại đúng cái job nó vừa đánh dấu `running`.

Đã thêm handler cho `SIGTERM`/`SIGINT`/`SIGHUP`: ghi job là `failed` kèm tên signal,
rồi thoát bằng mã `128 + signo`. Ghi đồng bộ, vì trong signal handler không có `await`
— nên `updateJob` được import tĩnh riêng cho đường này.

**Handler này chỉ với tới đường `headless`** (ghi chép thời Codex còn transport app; code app đã xoá ở 2.1.3). Đo được khi viết test: đường `app` chờ
bên trong `spawnSync`, mà `spawnSync` khoá event loop — nên Node không giao được signal
cho handler nào cho tới khi lệnh đó trả về. Đây là giới hạn thật, không phải chỗ chưa
làm: job app bị giết giữa lúc chờ được cứu qua **cổng**, và đó chính là lý do
`companionJobId` được ghi ngay lúc dispatch — cổng phát hiện job quá hạn, rồi
`crew-reconcile --cancel-orphans` tìm ra và kết liễu nó. Chậm hơn handler, nhưng không
mất. Cách khác là viết lại mọi lệnh companion thành async, cho một ca mà cổng đã phủ.

Bài học đáng ghi hơn cả bản sửa: test đầu tiên tôi viết cho chốt này **đậu vì lý do
sai** — fake trả kết quả ngay nên adapter đã settle trước khi signal tới, và assertion
"ghi failed" vẫn xanh. Chỉ có assertion thứ hai (kiểm **tên signal** trong `failure`)
lộ ra là đường đó chưa hề được đo.

Lỗ thứ hai cùng loại: `cancel` job app trước đây chỉ với tới được **qua một snapshot**.
Khi chính lệnh `status --wait` treo hoặc chết (broker kẹt, companion mất), adapter ghi
job failed rồi bỏ đi — để lại một job nền vẫn chạy, vẫn ghi file, vẫn đốt quota, không
ai theo. Giờ mất dấu là hủy: job adapter không còn theo được là job nó phải kết liễu.

### Report tổng: ba chốt, và cái mà `existsSync` không thấy

`--report` chỉ ghi khi gate trả exit 0, không đi cùng `--dry-run`, và đường dẫn phải
nằm **trực tiếp** trong thư mục report của layout (`reportDir`, không khai thì là thư mục
run; ví dụ dưới dùng bố cục sổ task). Ba chốt đó là chốt cũ. Ngày 25/08 một
worker Codex rà lại và tìm thêm hai đường lách, cả hai đã bịt:

| Đường lách | Vì sao chốt cũ không thấy | Bịt bằng |
| --- | --- | --- |
| `tasks/{task}/reports/` **là symlink** trỏ ra ngoài | `relative()` so chuỗi, không đọc đĩa. Và `realpath` của chính nó so với chính nó thì luôn khớp | Neo ở thư mục **task**: `realpath(tasks/{task})` + `/reports` — đường mà symlink không can thiệp được |
| File đích là **symlink treo** | `existsSync` đi theo link, thấy đích không có, trả "trống" | Ghi bằng `flag: "wx"` — kernel nhìn chính cái link, trả `EEXIST` |

`wx` cũng đóng luôn ca hai tiến trình cùng ghi một tên: cả hai đều qua được
`existsSync`, nhưng chỉ một tạo được file. Bằng chứng run cũ không bị thay lặng lẽ.

Còn `existsSync` để làm gì: để có câu báo lỗi tử tế. Cái bảo đảm là `wx`.

### Máy ngủ không tính vào --timeout (Codex headless)

Watchdog của `codex-run.mjs` và lượt cứu handoff đếm **giờ máy thức**, không phải giờ
tường (`scripts/lib/awake-clock.mjs`). Đo 24/11: Mac gập nắp ngủ giữa job, setTimeout
của Node trên macOS vẫn chạy trong lúc ngủ, nên lúc máy thức tạm crew cắt ngay
"exceeded 30m" dù job mới được ~22 phút thức, rồi cắt luôn lượt cứu. Giờ mỗi 5s crew
đọc đồng hồ; hai lần đọc cách nhau quá 35s thì khoảng dư là máy ngủ: không tính vào
`--timeout`, không tính là im, sidecar ghi `máy ngủ Ns (gập nắp/sleep)…`. Job vẫn bị cắt
khi đủ giờ thức thì lý do kèm `(máy ngủ thêm Ns, không tính)`. Hạn cắt trễ tối đa 5s.
Anti headless chưa áp (agy tự giữ print-timeout của nó).

### Job im lặng bao lâu thì coi là chết

Ngưỡng lấy từ `timeoutMs` mà chính adapter ghi vào manifest lúc bắt đầu job, cộng
10 phút. Trước đó là hằng số 35 phút suy từ trần 30m, nên job 5 phút chết được ưu
ái nửa tiếng còn job chạy dài hợp lệ bị đọc là chết. Manifest cũ không có
`timeoutMs` thì rơi về đúng 35 phút như trước.

Biên nghiêng về phía "còn chạy" có chủ ý: `STALE` là verdict duy nhất `--abandon`
nhận, nên đoán sai về phía chết là vứt việc, còn đoán sai về phía sống chỉ tốn
thêm một lần chạy collect.

Adapter cũng ghi `status: "running"` + `startedAt` **trước khi** spawn. Không có
bước đó, job đang chạy nằm trong manifest với `startedAt: null` — gate không phân
biệt được job đang làm với job chưa từng khởi động, và mọi file nó ghi trong lúc
chạy đều không quy được cho ai.

Job Anti app còn có báo động **sớm hơn** ngưỡng đó, nhưng chỉ báo, không phán: adapter
đo độ im của chính conversation (vân tay `byStatus`) và ghi sự kiện `anti.watch` vào
sidecar `data/crew-logs/` khi im quá 5 phút (`warn`) và 10 phút (`alert`). Không dùng mtime
làm tín hiệu chính, vì manifest, log dispatch và evidence của job khác làm mtime nhảy liên
tục. Dừng hay không là việc của dispatcher (SIGTERM vào adapter); verdict vẫn do collect
phán. Đo 04/10 trên app thật: việc thường đổi bước mỗi 5-10 giây, còn một lệnh terminal
dài làm im đúng bằng độ dài lệnh, nên job có lệnh dài phải nâng `--quiet-*`.

### Hàng chờ quyết định: câu trả lời của owner là dữ liệu

Job dừng ở `COST_GATE` từng để run đỏ mãi: `--abandon` chỉ nhận `STALE`, nên không có
đường exit 0 nào ngoài viết report tay. Giờ collect tạo một hold cho job đó, và owner trả
lời qua `crew-hold.mjs`: `drop` → `WAIVED`, `resume` + job cover cùng conversation đã `PASS`
→ `COVERED`, `defer` → `DEFERRED` (vẫn chặn). `--words` chỉ nhận câu owner gõ trong lượt
chat đó, nên report trích được nguyên văn ai quyết gì.

Rào chính không phải biến môi trường: `MWG_CREW_ROLE` không tới được worker Anti app (đo
01/10). Rào chính là dữ liệu: lệnh ghi bị từ chối khi run còn job chạy, và mỗi adapter
chụp vân tay `holds` lúc claim rồi so lại ở mọi đường thoát; lệch là `holdsTamper` → exit 2.
Cover ở Anti app yếu hơn vì `conversationId` do dispatcher gõ vào `--resume`: người chấm
liếc evidence job cover trước khi chốt.

### Owner chen vào: phiên chat, lời kể lại và control plane

Owner chat được với worker Anti trong app, nhưng chỉ có rào khi Claude mở **phiên chat có
giám sát** (`anti-run --mode app --chat on`). Adapter sống tới khi worker ghi evidence, nên
mọi lần ghi vẫn qua cổng phạm vi như job thường. Owner gõ "báo Claude" thì worker ghi 4 mục
(`## Tóm tắt trao đổi`, `## Thay đổi từ owner`, `## Ghi ngoài brief`, `## Việc còn mở`) rồi
`Status`. Job thường cũng mang 2 dòng hợp đồng cho `## Thay đổi từ owner`/`## Ghi ngoài brief`
và dòng "báo Claude = ghi evidence".

Collect in thêm, **không đổi exit code**: cờ `CHAT`, mục `BRIEF ĐỔI` và `GHI NGOÀI BRIEF`, chỉ
trỏ tới đường dẫn chứ không chép lời worker. Lời owner đi qua worker là **dữ liệu**: nó không
phải sự cho phép, nên không tự đổi verdict hay phạm vi.

Có đổi exit code: `EVIDENCE-ĐỔI`. Adapter (và reconcile, khi nó là bên chấm) lưu
`evidenceSha256` của bản đã chấm. File khác đi thì gate chặn (exit 1) tới khi có
`--ack-runtime {seq}@{sha}`, ghim đúng bản người đọc đã thấy.

**Control plane không bao giờ đi qua worker.** `crew add-job`/`crew amend` từ chối `--allow`
chạm `.claude/settings*.json`, `.claude/agents/`, `.claude/agent-memory/`, hook của
`.agents/` và `.codex/`, `.githooks/`, `.git/`, `crew.config.json`, `controlPlanePaths` của
repo, `CLAUDE.md`/`AGENTS.md`/`GEMINI.md` ở mọi cấp, và manifest của run (so không phân biệt
hoa thường). Claim "file của run khác" cũng không miễn được những file đó.

Resume vào conversation còn job sống bị `claimRunSlot` từ chối (xem `crew-session.mjs` ở
bảng Scripts). Luật vận hành cho Claude: `skills/agent-crew/references/phoi-hop-owner.md`.

### `headless` là mặc định; `app` là ngoại lệ có lý do viết ra

`addJob` **đòi** `role` (`owner` | `assist`), quyết bằng một câu hỏi kiểm được:

> **Ai chịu trách nhiệm về acceptance của đầu ra job này?**

Nhưng `role` **không** quyết transport. Transport mặc định là `headless` cho cả hai,
vì `headless` là transport harness quan sát được: `exitCode`, `usage`, text reply,
watchdog. Đo 25/08 trên 6 job app thật: Anti app không có cái nào trong số đó và truyền
`runtimeOk: true` vô điều kiện; Codex app không watchdog, `exitCode: null`; thread app
**không hiện live** — lên đĩa sau ~8s nhưng phải tắt/mở lại app mới thấy.

`app` đáng giá đúng 3 ca, và mỗi ca phải viết ra trong `note`: job Anti sẽ gặp prompt
permission cần người trả; việc mở/khám phá chưa viết nổi acceptance; cần thread resume
làm tiếp buổi sau. Ghi đè không `note` bị từ chối, và lời từ chối liệt kê luôn 3 ca.

Vì sao vẫn giữ `role` khi nó không còn quyết transport: `role` là **lý do**, `transport`
là **hệ quả**. Tiêu chí trước đó không kiểm được, nên 34 job lịch sử chia 10 app / 24
headless mà không truy được vì sao job nào đi đường nào. Chính vì tách hai field mà lần
đổi mặc định này không làm run cũ thành vô nghĩa.

`worker: "claude"` có `role` nhưng `transport: null`: không process nào được bắn, ghi
transport vào đó là ghi một box chat chưa từng mở. Và `mode` — field cũ, chưa từng có
ai đọc bằng code — bị từ chối luôn thay vì để nó âm thầm biến mất: hai field ghi cùng
một sự thật là hai field sẽ lệch nhau.

### `codexRuntime`: quan sát, không phải quyết định

Manifest có ba field dễ lẫn. `role` là **lý do** chọn transport, `transport` là **lựa
chọn**, `codexRuntime` là **cái máy đã làm với lựa chọn đó**. Không có gì route theo field
thứ ba; nó tồn tại để lần sau đọc lại chứ không để bây giờ hành động.

Ghi hai mốc `atDispatch` / `atSettle` thay vì một, vì reading tự đổi: `direct` lúc 21:47,
`shared` lúc 22:05, không dispatch gì ở giữa. Quy tắc ghi cố tình không cần phối hợp —
`atDispatch` khoá sau lần ghi đầu (job đầu bắn thắng), `atSettle` ghi đè mọi lần (job cuối
lắng thắng) — nên 3 adapter chạy song song vẫn cho ra hai field đúng nghĩa.

Chỉ app mode từng ghi, nên từ 2.1.3 không job mới nào ghi field này; collect vẫn đọc nó ở run cũ. Headless là `codex exec`, process riêng, không đi qua broker, nên câu hỏi
"chung hay riêng" không tồn tại với nó; lấy reading lúc chạy headless chỉ gán broker của
session khác cho job đó.

Đếm app-server **phải quy chủ**: 25/08 có 5 process khớp mẫu cùng lúc và chỉ 3 là của ta
(ChatGPT.app và extension VS Code mỗi thứ giữ một cái thường trực). Broker không phải
app-server, và một app-server là hai process (node wrapper + native child). Con số đếm trần
là con số đổi khi user mở VS Code.

### Orphan: cấp thêm dữ kiện, không nới quy tắc

`crew-reconcile.mjs` vốn từ chối phán mọi job không có evidence, và lý do nằm ngay trong
file: "chỉ dispatcher biết runtime còn sống không". Nhánh orphan **không** bỏ lời từ chối
đó — nó cấp cho reconcile đúng dữ kiện nó thiếu. `companionJobId` giờ được ghi ngay lúc
dispatch thay vì trên đường trả về, nên runtime hỏi được trực tiếp bằng `result <id>`.

Hai chỗ cố ý giữ chặt:

- **Im lặng không phải là chết.** Probe lỗi, hoặc runtime nói job còn chạy và pid còn sống,
  thì job vẫn ở `waiting`. Một companion không hỏi được sẽ không làm fail cả run.
- **`completed` không mua được đậu.** Runtime báo xong mà đĩa không có evidence thì đó là
  thất bại im lặng, đúng thứ harness này tồn tại để bắt. Chỉ evidence cho đậu.

Hủy job ở runtime là tự chọn (`--cancel-orphans`), mặc định tắt: phát hiện là phép đọc, hủy
là thay đổi thứ ngoài repo — và posture của module là reconcile báo, dispatcher quyết.

### `MANIFEST_VERSION` là mốc để đọc sự vắng mặt

WARN "evidence không do runtime giao" dựa vào chỗ vắng `exitCode`/`conversationId`.
Trên manifest version 1 thì chưa có gì từng ghi hai field đó, nên WARN nổ gần như
mọi job lịch sử — mà WARN lúc nào cũng sáng thì người đọc học cách lướt qua, kéo
theo cả cái WARN thật. Nên WARN chỉ hỏi khi `version >= 2`.

`readManifest` chấp nhận mọi version **≤** hằng số nó biết, chỉ từ chối version
lớn hơn. So bằng `!==` đồng nghĩa mỗi lần thêm field là toàn bộ run cũ trên đĩa
thành không đọc được.

### `--abandon` không phải nút xoá đỏ

`--abandon <seq>` chỉ bỏ được job đang là `STALE` (im lặng quá hạn của chính nó, không có
evidence). Job mà adapter đã ghi `failed` + `failure` thì **từ chối** — nếu không,
một cờ duy nhất biến exit 1 thành exit 0 và job chết biến khỏi mẫu số. `--dry-run`
phủ luôn `--abandon`, vì cờ an toàn mà không phủ cờ ghi thì vô nghĩa.

Dòng tổng kết cuối luôn đếm đủ: job `STALE` có số riêng ("1 job treo (STALE)") và dòng
`Job STALE: …` chỉ lệnh `--abandon` — đo 20/11, dòng cuối từng in "2/3 job đạt, 1 job cần
đọc mắt (WARN)" và job STALE biến mất với người chỉ đọc đuôi output. Cờ sổ người đọc
(`--ack-runtime`, `--not-ours`, `--replaced`) đi chung `--dry-run` thì dòng cuối cùng nói rõ
là chưa ghi. Exit 2/3 thì đuôi output nêu đúng loại vi phạm (file bảo vệ, SCOPE_VIOLATION,
trùng evidence, kho credential, holds), tối đa 3 path mỗi loại và lệnh gỡ (`--not-ours`,
`crew amend --allow`) — đo 21/11, dòng cuối chỉ nói chung chung và session đọc `| tail -15`
báo owner "mọi bước kiểm đều qua" trong khi run kẹt exit 2.

**Lệnh nghiệm thu (`--accept-cmd`).** Job build khai lệnh kiểm lúc `add-job` (`--accept-cmd "node tests/run.mjs"`,
`--accept-cwd <thư mục>`); job có sandbox ghi mà worker báo `DONE`/`DONE_WITH_CONCERNS` thì adapter chạy lệnh đó **ngay khi job xong**
(`/bin/sh -c`, bỏ `CREW_ROLE`/`MWG_CREW_ROLE`, hạn của job `--accept-timeout`, mặc định 15m, tính riêng) và ghi
`acceptance` vào sổ; lệnh hỏng thì sổ ghi `accept_failed`, adapter exit 3, và job `--chain` được một vòng tự sửa.
Collect dùng lại kết quả khi evidence và dấu code trong vùng `--allow` không đổi, đổi thì chạy lại; `--dry-run` không
chạy lệnh. Tắt phần chạy lúc job xong bằng `"acceptAtJobEnd": false` trong `crew.config.json`. Lệnh đỏ hay quá hạn là `FAIL`; job không có sandbox ghi thì `NEEDS_HUMAN` tới khi người
đọc lệnh rồi `--accept-run <seq>`. Đo 24/11: hai job build cùng spec, gate cũ cho bản có test hỏng `PASS`
(worker tự khai `DONE_WITH_CONCERNS`) và bản đúng `BLOCKED` — gate chỉ đọc dòng `Status:`.

Job `failed` đã được làm lại thì có đường riêng, và nó không xoá gì: `--replaced 1=3
--reason "..."` ghi vào `replacedJobs` rằng job 3 (cùng worker, seq lớn hơn, tự `PASS`)
làm thay job 1. Job 1 thành `REPLACED`, vẫn nằm trong bảng và report. Một job thay chỉ
thay được một việc (một job hỏng hoặc một hold cover); không cần cùng conversation vì lần
thử lại thường là phiên mới. Bản ghi ghim `startedAt` của hai job và sha evidence job thay,
tính lại mỗi lần collect; claim chụp vân tay `replacedJobs` để adapter bắt worker tự ghi. Trước cờ này 4/6 run để dở đầu tháng 10 không
đóng được dù việc đã xong, chỉ vì job đầu chết rồi được bắn lại.

Mọi tham số có thể tắt một phép kiểm đều bị validate, không coerce: `--grace abc`
từng cho `to = NaN`, mọi so sánh false, toàn bộ file rơi vào "ngoài cửa sổ", và run
ra exit 0 mà không nói gì.

## Tests

```bash
node plugins/agent-crew/tests/run.mjs
```

Chạy mọi `tests/*.test.mjs`, mỗi file 1 process, exit khác 0 nếu có case fail.
Không có framework: thứ cần đo là hành vi ở biên process — exit code, file trên đĩa,
nội dung manifest — nên một runner spawn được process và so được string là đủ.

| File | Đo gì |
| --- | --- |
| `tests/judge-verdict.test.mjs` | 9 ca của bảng phán quyết `judgeJob()`: đủ tổ hợp evidence có/rỗng/thiếu × runtime ok/fail × có/không dòng `Status:`. |
| `tests/collect-gate.test.mjs` | Cổng nghiệm thu trên các run dựng sẵn để sai đúng 1 kiểu: trùng evidence sau khi resolve, ghi ngoài phạm vi, ghi vào file được bảo vệ, ghi vào prefix bị gitignore đã khai, biên prefix, khoảng suy đoán, xoá file, `--abandon` job đã fail, `--dry-run` phủ `--abandon`, dòng tổng kết đếm job STALE, dry-run nhắc cờ sổ chưa ghi, `--grace` không phải số, chạy từ cwd khác, echo template brief, provenance evidence, WARN bền qua 2 lần collect, cost gate chỉ nằm trong evidence. |
| `tests/watchdog-sleep-not-counted.test.mjs` | Đồng hồ thức với đồng hồ giả: nhảy 20–40 phút (máy ngủ) không tính vào hạn; `codex-run` thật với fake codex ngủ 40 phút giữa job hạn 30s vẫn xong DONE, sidecar ghi giấc ngủ. |
| `tests/codex-lifecycle.test.mjs` | Vòng đời `codex-run.mjs` qua `codex` giả: grandchild giữ stdout, brief 200KB vào child không đọc stdin, watchdog trước stderr rác, retry đè sidecar cũ, log dir sai quyền, `BLOCKED` phải exit 3, và manifest phải ghi được ca bị giết. |
| `tests/anti-headless-stop.test.mjs` | SIGTERM vào adapter Anti headless giết cả agy lẫn lệnh nó sinh ra (file ghi muộn không xuất hiện), sổ ghi `failed`, exit 1. Chạy trên code cũ thì 5/7 check đỏ. |
| `tests/codex-failure-quota-and-reconcile-time.test.mjs` | Lý do lỗi Codex lấy từ `turn.failed` trong stream (không phải log MCP ở stderr), hết credit thì chỉ `crew quota` + `--resume`; cổng quota cảnh báo job lớn từ 30%; reconcile lấy giờ kết thúc theo mtime evidence. |
| `tests/codex-liveness.test.mjs` | Watchdog im ≠ chết: đọc ps/nettop, CPU cây Codex (zsh đã exec thành lệnh con), byte mạng tăng, trần chờ model 10 phút; codex giả im 8s mà tốn CPU thì không bị giết, im mà không làm gì thì bị giết kèm lý do. |
| `tests/turn-nudge-and-split-rule.test.mjs` | Gate bắt tách việc thành phần; nguồn prompt (người gõ, cha giao con, peer, tin tự chèn); tuyến chỉ đọc phần trước lý do; mốc đầu lượt bỏ qua task-notification / tóm tắt sau nén; bộ đếm nhắc ở 40 tool call / file thứ 3 / 100, thôi nhắc khi đã giao; hook thật trả `additionalContext`. |
| `tests/agent-state.test.mjs` | Hai luật ngược chiều và cả hai phải giữ: hook **không được chặn phiên** (mọi ca hỏng đều exit 0) nhưng cũng **không được ghi khi chưa che được**. Thêm: ba phiên ghi cùng lúc ra ba file không mất cái nào, trần 4 KB, file cũ bị đánh dấu, và đoạn text cuối là câu dẫn cụt thì không được chọn làm tóm tắt. |
| `tests/redact-config.test.mjs` | Bộ che tìm file domain nội bộ qua `redactConfig` từ gốc repo (cả từ thư mục con, `CLAUDE_PROJECT_DIR`), khai sai thì ném, và `state-write` đầu-cuối che thật domain back-door + email công ty. |
| `tests/session-export.test.mjs` | Redactor trước, exporter sau. Hai ca ngược nhau: credential **không kèm từ tiếng Anh nào** phải chết sạch, và văn xuôi nói về LLM token phải còn nguyên. Rồi: gộp subagent/sidecar, từ chối path dưới `subagents/`, gỡ module redact → exit ≠ 0 và **không** sinh file, trần byte tính trên cả file chứ không riêng phần thân. |
| `tests/holds.test.mjs` | Hold từ đầu tới cuối: tạo hold cổng chi phí khi run hết job chạy, đọc tên API (kể cả dòng luật brief đứng trước dòng `Concerns`), `answer`/`defer`/`cover`, supersede khi claim lại, từ chối dưới vai worker và khi còn job chạy, và vân tay `holds` lệch qua `codex-run.mjs` thật phải ra exit 2. |
| `tests/crew-digest.test.mjs` | Bảng đầu phiên: thứ tự hold → job kẹt → run chưa nghiệm thu, trần 15 dòng, run trước mốc không hiện vì "chưa nghiệm thu", câu hỏi bị lọc trước khi vào ngữ cảnh, manifest hỏng không làm chết hook. |
| `tests/anti-stall.test.mjs` | Báo im của job Anti app với đồng hồ giả: ghi manifest, log dispatch hay evidence job khác không reset được đồng hồ; mtime file riêng của job chỉ hoãn; `conversationId` ghi trước vòng poll; và SIGTERM thật vào một job app giả đang đợi phải ra `failed`. |
| `tests/collect-exit2-tail-guidance.test.mjs` | Exit 2 vì file bảo vệ do session khác sửa lúc job sandbox chạy: vẫn chặn, khối file bảo vệ ghi chú job không ghi được tới đó, 6 dòng cuối nêu loại vi phạm + path + lệnh `--not-ours`; bác xong ra exit 0; job không sandbox thì không khẳng định gì về sandbox. |
| `tests/write-sandbox.test.mjs` | Sandbox ghi: vùng ghi = đúng `allowedFor` của collect; seatbelt thật chặn shell/python ngoài vùng và `readOnly` trong vùng; Codex (fake, `FAKE_SANDBOX=enforce`) nhận profile thay `--sandbox`, profile đứng sau `resume`; tự thử không đạt / `danger-full-access` / `writeSandbox: false` → chạy như cũ, sổ ghi lý do; agy giả dưới seatbelt bị chặn ghi ngoài vùng, sổ ghi `sandboxDenied`; collect không tính file ngoài vùng của job đã sandbox. |
| `tests/fixtures/fake-codex` | `codex` giả, chọn hình dạng lỗi bằng `FAKE_MODE`. `tests/fixtures/bin/codex` là symlink trỏ vào nó — phải đúng tên `codex`, không thì PATH rơi xuống CLI thật và bộ test không đo gì cả. |

5 lỗi lifecycle nặng nhất của phase 1 đều nằm ở chỗ không có script nào chạm tới, và
không có ca nào trong đó một `codex` thật chịu tái hiện theo yêu cầu. Đó là lý do có
`fake-codex` thay vì test bằng runtime thật.

### Contract không thương lượng

Worker tự báo thành công **không được tính là thành công**. Chỉ tính khi có file evidence
không rỗng nằm trong `evidenceRoot`, và dòng `Status:` cuối file mới là phán quyết. Lý do:
`agy` đã được quan sát trả `status=SUCCESS` với response rỗng và không làm gì, khi một
tool nó cần bị chặn bởi permission prompt mà nó không hiển thị được; và một job dừng ở
cost gate vẫn để lại file không rỗng nên nếu chỉ kiểm sự tồn tại thì bị đếm nhầm là xong.

Nguyên tắc này áp cả vào vòng poll của app mode: tín hiệu hoàn thành là file evidence,
không phải step status. Job fail được ghi `status: failed`, và `crew-reconcile.mjs` sửa
lại nếu evidence chứng minh ngược lại.

**Thứ tự quan trọng ngang cái gate.** Verdict của runtime được thu thập trước nhưng phán
sau, bằng `judgeJob()` trong `crew-guards.mjs`. Hỏi runtime trước đã làm mất 2 job đã
xong ngày 2026-08-24: `agy` trả `ERROR`, evidence đủ và đạt acceptance, job vẫn bị ghi
`failed` rồi phải sửa tay. Runtime chỉ có tiếng nói ở 2 chỗ: khi không có evidence dùng
được, và khi evidence không có dòng `Status:`. Runtime báo fail mà evidence tự phán được
thì ghi thành `runtimeVerdict` — bất đồng, không phải thất bại — để bước collect đưa ra
cho người đọc thay vì chôn đi.

`crew-collect.mjs` cơ khí hoá đúng contract này. Nó in `PASS + WARN` cho mọi ca bất
đồng — cả `runtimeVerdict`, cả manifest có `failure`, cả job bị reconcile vá từ `failed`
lên đậu — và không tự giải quyết, vì chỉ người đọc phân biệt được lỗi runtime với job
làm nửa vời. Đối lại, reconcile **không ghi đè phán quyết đã đậu**: một job
`done_verified_manually` (người đã đọc artifact sau khi runtime hô ERROR) từng bị viết
lại thành `done` trơn, mất cả dấu đã kiểm lẫn cái bất đồng đáng đưa ra.
