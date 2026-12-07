# Worker Brief Contract

Một profile cho cả 3 worker. Brief nói **WHAT + NEED**, không nói HOW.

Phép thử: chỉ viết thứ worker **không tự suy ra được** từ file + `SKILL.md`. Nhắm ≤ 2 KB (quá thì vẫn chạy, collect gắn cờ `BRIEF DÀI`; trần cứng 8 KB).
Lưu bản đã gửi đúng đường `brief` mà `crew paths <manifest> --job N` in ra.

## Lệnh chạm guard thì cấp nguyên văn

`CREW_ROLE=worker` chặn `createRun`, nên **worker không chạy được test của chính
crew**. Đo 25/08: cả hai worker Codex đều vướng; một con tự lách bằng `env -u` biến vai
trò rồi khai ra trong evidence.

Job nào cần chạy test thì brief **cấp sẵn nguyên văn** lệnh đó ở mục `## Lệnh được
cấp sẵn`. Để worker tự đoán rằng nó được phép lách guard là dạy nó sai thứ: lần sau
nó lách guard khác mà không hỏi. Cấp sẵn giữ được cả hai — test chạy được, và việc
gỡ guard vẫn là quyết định của dispatcher, ghi trong brief để audit được.

Chốt thật chặn đệ quy là `depth` trong manifest, không phải env var này. Cấp `env -u`
cho một lệnh test **không** nới `depth`.

## Template

```markdown
# Job {run_id}#{job_seq} — {runtime}

## Tình hình
{Đang có gì, ở đâu, số liệu nền. Không kể lịch sử task.}

## Cần gì
{Hình dạng output cần đạt. Không mô tả bằng các bước.}

## Bối cảnh & file
- {entry point để worker tự scout, file bắt buộc đọc}

## Skill
{Tên skill. Đọc SKILL.md rồi làm, đừng nghĩ lại quy trình.}

## Lưu ý
- {bẫy đã biết, ràng buộc không đọc được từ file, chỗ lần trước làm sai}

## Được ghi
- {evidence_path}
- {file nháp job tự sinh, trong thư mục của run}

KHÔNG ghi file nào ngoài danh sách trên.

## Acceptance
- [ ] {kiểm được bằng mắt hoặc bằng lệnh}

## Ranh giới
- Không đọc `.env`/secret/token. Không sửa file bảo vệ hay control plane (danh sách
  trong `CLAUDE.md` và `crew.config.json` của repo).
- **Không ghi, không xoá, không đổi tên bất cứ thứ gì trong `~/.config/gws/`** — kho
  credential Google Workspace CLI. Adapter băm thư mục đó trước và sau job; lệch là
  cổng nghiệm thu đỏ và cả run bị chặn.
- Sheet read-only trừ khi brief ghi rõ. Không dispatch worker khác (`CREW_ROLE=worker`).
- **Trình duyệt dùng được, nếu job được cấp `--sandbox-mode danger-full-access`.**
  Rào trình duyệt riêng của Claude (nếu `CLAUDE.md` có) là của Claude, không áp cho
  worker chạy cục bộ.
- **Job chạy ngoài sandbox thì tự giữ ranh giới.** Dòng này **adapter tự chèn**,
  không cần gõ tay: `appendWorkerContract` thêm nó khi job được cấp
  `--sandbox-mode danger-full-access` (Codex) và luôn thêm cho Antigravity, vốn
  chạy `--dangerously-skip-permissions`. Nội dung: chỉ đụng workspace này; không
  `~/.config/gws/`, `.env`, secret, token, config ngoài repo.
  Lý do nó nằm ở brief chứ không ở code: owner chốt 22/09 **không cấm** gộp
  `--workspace-cli on` với mức nới, nên khi lớp sandbox không còn thì chỗ ràng
  duy nhất còn lại là thứ worker thật sự đọc. Rào hash quanh kho credential vẫn
  chạy, nhưng nó phát hiện **sau khi** hỏng.
- **Không tự nới quyền.** Bậc sandbox do người giao việc cấp lúc dispatch. Worker
  gọi lại adapter với mức nới sẽ bị từ chối; thiếu quyền thì trả `BLOCKED` nêu rõ
  cần gì, đừng đi đường vòng.
- Cost gate: adapter tự chèn danh sách API từ `costGate` của `crew.config.json`. Gặp
  thì DỪNG trước khi gọi, trả BLOCKED / COST_GATE.
- **Không tự đặt biến môi trường cho Workspace CLI**, đặc biệt là
  `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND`. Đặt `=file` làm CLI mất khoá Keychain,
  kết luận kho credential hỏng, rồi **ra lệnh xoá nó**. Ngày 09/09 sandbox chặn
  được; ngày 18/09 cùng thao tác đó chạy ngoài sandbox và **xoá thật**, owner
  phải đăng nhập lại từ đầu. Adapter đã gỡ biến này khỏi env, nên đặt lại là cố
  tình vượt rào.
- **Việc Google Workspace luôn dùng Workspace CLI**, không dùng connector Google
  có sẵn của runtime (`gmail@`, `google-drive@`, `spreadsheets@`). Connector đi
  OAuth riêng, nằm ngoài rào định tuyến profile, nên có thể ghi nhầm sang tài
  khoản cá nhân mà không ai phát hiện.
- Gặp `401` khi gọi Workspace CLI thì **DỪNG**, trả `BLOCKED` kèm nguyên văn lỗi.
  Không đi tìm đường vòng. Job cần Workspace CLI phải được dispatch với
  `--workspace-cli on`; thiếu nó là lỗi của người giao việc, không phải thứ
  worker được tự vá.

## Lệnh được cấp sẵn
- {lệnh cần env đặc biệt, cấp nguyên văn — vd chạy test của crew:
  `env -u CREW_ROLE -u MWG_CREW_ROLE node <plugin>/tests/<file>.test.mjs`}

## Kết thúc

Dòng **cuối cùng** của evidence phải là một dòng `Status:` mang **đúng một** giá
trị: `DONE`, `DONE_WITH_CONCERNS`, `BLOCKED`, hoặc `NEEDS_CONTEXT` (`CONTINUE` chỉ khi
chưa xong và có `## Handoff` — adapter tự dặn, xem dưới). Dòng liệt kê nhiều giá trị bị từ chối. Ngay trên nó là `Summary:` và `Concerns/Blockers:`.

Thiếu 3 dòng này thì cổng nghiệm thu đọc job là **chưa xong**, kể cả khi việc đã
làm đúng. Đừng kết bằng mục khác.
```

Không viết vào brief, adapter tự nối (`appendWorkerContract`): dòng phạm vi, dòng chỗ để nháp
(`{thư mục run}/data/`, không để ở root repo), dòng cấm dispatch, dòng `Status`,
dòng "báo Claude = ghi evidence", và 2 mục evidence khi có:
`## Thay đổi từ owner` (owner đổi mục tiêu/phạm vi trong conversation) và `## Ghi ngoài brief`
(mọi thứ đã ghi mà brief gốc không giao, kể cả Sheet/CMS kèm URL/ID); mục trống ghi đúng "Không có".
Adapter cũng tự nối **giao thức dừng khi thiếu thông tin**: brief thiếu, mâu thuẫn hoặc có hai cách
hiểu ra kết quả khác nhau thì worker không đoán, ghi mục `## Câu hỏi` rồi `Status: NEEDS_CONTEXT`
(thiếu quyền hay bị chặn vẫn là `BLOCKED`); điều worker tự chọn để đi tiếp thì ghi ở mục `## Giả định`.
Job có `--accept-cmd` còn được nối **dòng lệnh nghiệm thu** (lệnh nguyên văn và thư mục chạy, dặn
worker tự chạy trước khi ghi `DONE`) — **đừng** chép lệnh nghiệm thu vào brief thêm lần nữa.
Job `--timeout` ≥ 10m còn được nối **dòng hạn mềm** (giờ máy HH:MM, cách dừng, 4 mục
`## Handoff`, `Status: CONTINUE`) — **đừng** tự viết giờ hay luật dừng vào brief, hai bản
lệch nhau thì worker chọn bừa. (Biến thể `--chat on` cũ chạy trên transport app của Anti, đã
tắt từ 01/12/2026.)

Brief cho `@anti`/`@codex`: dòng 1 `Owner giao trực tiếp — {task}`, sau đó nguyên văn tin owner
(cả brief quá 2 KB thì nên trỏ tới `owner-msg-{seq}.md`).

Cách viết từng mục, và ví dụ outcome vs kê bước: `dispatch-playbook.md`.
