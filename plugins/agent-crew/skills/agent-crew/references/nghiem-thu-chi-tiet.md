# Nghiệm thu chi tiết

Đọc khi: `crew collect` ra exit khác 0, có `WARN`, cần retry, cần bác file của session
khác, hoặc job dừng ở `COST_GATE`. Lõi `SKILL.md` Bước 7-8 có lệnh chính và bảng exit.

## Bảng verdict đầy đủ

Verdict cần đọc kỹ:

| Verdict | Nghĩa | Xử |
| --- | --- | --- |
| `PASS` (cột ghi chú `ACCEPT OK`) | job có `--accept-cmd` và lệnh nghiệm thu exit 0. Kết quả thường đã có từ lúc job xong (adapter chạy, `acceptance.by: adapter`); collect dùng lại khi `cmd`, `cwd`, sha256 evidence **và dấu code** (`acceptance.codeState`: cây HEAD + phần sửa + file mới trong vùng `--allow`, không khai vùng thì sha HEAD) không đổi, đổi thì chạy lại | đạt thật theo lệnh kiểm |
| `PASS + WARN` | evidence đạt nhưng có chỗ ghi lỗi, hoặc **không ai bảo lãnh evidence** (manifest thiếu `exitCode`/`conversationId` → file không do runtime giao; chỉ hỏi với manifest version ≥ 2) | **đọc evidence bằng mắt** rồi mới kết luận — không cho đậu im lặng, cũng không đánh fail theo runtime |
| `PASS + WARN` **kèm exit 1** | runtime (hoặc manifest) báo fail mà evidence phán DONE. Job vẫn đạt — evidence outrank runtime — nhưng run chưa được viết report khi chưa ai đọc | đọc evidence, rồi `--ack-runtime {seq} --reason "..."`. Không có `--reason` là bị từ chối |
| `PASS + EVIDENCE-ĐỔI` **kèm exit 1** | evidence bị ghi lại sau khi adapter chấm xong (adapter lưu `evidenceSha256`, gate so lại). Bản đang đọc không phải bản đã chấm; có thể lật một job hỏng thành đạt | đọc bản hiện tại, rồi `--ack-runtime {seq}@{sha} --reason "..."` (gate in sẵn dòng này). Không ghim sha, hoặc file đã đổi lại từ lúc gate in, là bị từ chối; đổi tiếp sau ack là chặn lại. Phiên chat (`CHAT`) và job owner đã bỏ vẫn có thể dính cờ này: worker chat ghi evidence nhiều lần là bình thường, vẫn đọc rồi ack |
| `STALE` | job `pending`/`running` im lặng quá `timeout` của chính nó + 10 phút, không có evidence | xác nhận job chết rồi `--abandon <seq>` |
| `RUNNING` | job còn trong ngưỡng thời gian của chính nó, chưa có evidence | chờ, chạy lại collect |
| `NO_STATUS` | evidence có nội dung nhưng thiếu dòng `Status:` | đọc file, phán tay, không đoán |
| `SCOPE_VIOLATION` | có file bị ghi ngoài thư mục của run (layout có task: thư mục task) trong lúc job chạy | nếu là chỗ ghi hợp lệ thì khai `--allow` lúc `crew add-job`; nếu không thì worker đã đi quá phạm vi |
| ghi vào file bảo vệ | worker chạm file MCP config / credential / thư mục skill, hoặc `protectedPaths` của repo | **không có đường hợp lệ hoá** — điều tra, đừng khai để cho qua |
| `NGHI VẤN PHẠM VI` | file lọt vào khoảng của job chết không kịp ghi giờ kết thúc | không chặn, nhưng đọc qua — khoảng đó là suy đoán |
| `WAIVED` | job `BLOCKED` vì `COST_GATE` owner chọn bỏ việc, hoặc job `FAIL` owner bỏ vì việc đã xong theo đường khác (hold `failed_job`); cả hai qua `crew hold answer --outcome drop` | tính như đạt; report ghi câu owner nói |
| `COVERED` | job `BLOCKED` vì `COST_GATE`, owner cho chạy tiếp và job cover đã `PASS` | tính như đạt; liếc evidence job cover nếu là Anti app (xem mục hold) |
| `DEFERRED` | owner hoãn quyết định tới một ngày | **vẫn chặn**; tới ngày thì hỏi lại |
| `REPLACED` | job `FAIL` có job sau cùng worker làm lại và `PASS`, người đọc đã ghi `--replaced {hỏng}={thay} --reason` | không chặn; report ghi câu lý do. Job thay hết `PASS` thì đỏ lại |
| `FAIL` | adapter ghi `failed`, evidence rỗng/thiếu, hoặc lệnh nghiệm thu không đạt (ghi chú bắt đầu bằng `lệnh nghiệm thu exit <n>` kèm dòng output cuối không rỗng, hoặc `lệnh nghiệm thu quá hạn <dur>`). Lệnh hỏng thì sổ ghi `status: accept_failed` (evidence vẫn `DONE`): adapter ghi lúc job xong, collect ghi khi tự chạy; chạy lại đạt thì sổ về `done` | đọc `failure` hoặc `job.acceptance.tail`; permission thì sửa brief, lý do khác retry tối đa 1 lần. `accept_failed`: sửa code (job mới `--resume` cùng thread) rồi collect lại — code trong vùng `--allow` đổi thì lệnh tự chạy lại. Retry `PASS` thì `--replaced` (dưới bảng) |
| `BLOCKED` | evidence phán `BLOCKED` | có dòng `COST_GATE` thì xử bằng `crew hold`; không thì đọc evidence, xử nguyên nhân, chạy job mới làm lại rồi `--replaced` như job `FAIL` |
| `NEEDS_HUMAN` | evidence phán `NEEDS_CONTEXT`; hoặc job có `--accept-cmd` nhưng **không có sandbox ghi** (`writeSandbox.kind` rỗng — worker đã có thể sửa lệnh trong sổ nên cả adapter lẫn gate không tự chạy); hoặc `--dry-run` gặp lệnh nghiệm thu chưa có kết quả dùng lại được (ghi chú `sẽ chạy: <lệnh>`) | với `NEEDS_CONTEXT`: đọc evidence, bổ sung thứ worker thiếu vào brief rồi chạy lại; với lệnh nghiệm thu: đọc lệnh nguyên văn trong cột ghi chú, xác nhận an toàn rồi chạy lại với `--accept-run <seq>`; với `--dry-run`: bỏ `--dry-run` để chạy |
| `CONTINUE` | evidence phán `CONTINUE`: chưa xong, worker dừng ở hạn mềm hoặc qua lượt cứu handoff | **chặn**. Đọc `## Handoff`, rồi `crew add-job` job mới cùng worker và `crew run <worker> --resume <conversationId của job đó>` (brief: "tiếp việc job N, handoff ở <evidence>"). Không phải `FAIL`: đừng `--replaced` |
| `CONTINUE + HANDOFF THIẾU` | phán `CONTINUE` mà evidence không có mục `## Handoff` | như trên, nhưng brief job làm tiếp phải tự nói việc còn lại — worker đã không ghi |
| `CHAINED` | job `CONTINUE` mà một job sau trong run đã resume đúng thread (`resumedFrom` = `conversationId` của nó, không `resumeMismatch`) | không chặn; job làm tiếp tự chịu verdict của nó. Chỉ có `resumedFrom` sau khi job đó chạy, nên lúc nó còn `pending` thì dòng cũ vẫn `CONTINUE` |
| `CANCELLED` | job đã bị bỏ (`--abandon`) | không chặn; report đếm riêng |

Ngoài verdict của từng job, gate còn có hai phát hiện **cấp run**, cả hai ra exit 2: `KHO
CREDENTIAL BỊ ĐỔI` (xem `quyen-han-worker.md`) và `HOLDS BỊ SỬA` (hàng chờ quyết định đổi
trong lúc job chạy; điều tra như sự cố phạm vi, xem mục hold bên dưới).

**Cửa sổ yên tĩnh kéo dài quá lúc job kết thúc.** Phạm vi ghi tính theo mtime nằm
trong `[startedAt, endedAt + 2 phút]` của từng job. Sửa file ngoài thư mục của run ngay
sau khi job cuối xong vẫn bị tính — đo được 2026-08-25, chính dispatcher gây ra.
Chờ hết ân hạn rồi mới đụng file khác, hoặc dọn xong mọi việc ngoài run **trước** khi
dispatch.

`--abandon` chỉ bỏ được job `STALE`. Job đã ghi `failed` thì gate **từ chối bỏ** —
phải xử, không được bỏ cho hết đỏ. Đường hợp lệ duy nhất là chứng minh việc đã được làm:
job sau **cùng worker**, seq lớn hơn, tự `PASS`, làm đúng phạm vi job hỏng (brief gọn lại,
phiên mới đều được). Đọc evidence job đó rồi:

```bash
crew collect "$MP" --replaced 1=3 --replaced 2=4 --reason "job 3/4 làm lại đủ phạm vi job 1/2, đã đọc evidence"
```

Một job thay chỉ thay được **một việc** (một job hỏng, hoặc một hold đã cover — không cả hai).
Bản ghi nằm ở `replacedJobs` trong manifest, ghim lần chạy của hai job và sha evidence job
thay lúc khai; tính lại mỗi lần collect. Job thay hết `PASS`, chạy lại, hoặc evidence bị ghi
lại thì job hỏng đỏ lại — đọc bản mới rồi khai lại. Luật ghi chung với `--ack-runtime` và
`--not-ours`, xem "Ba sổ của người đọc" bên dưới. `--abandon` và `--replaced` chạy hai lệnh
riêng. Job `BLOCKED` **không** có dòng `COST_GATE` (chặn vì lỗi công cụ, thiếu file…)
đi đường này như job `FAIL`; job `BLOCKED` vì `COST_GATE` thì không (đi qua `crew hold`, vì
đó là câu của owner), job `STALE` cũng không (`--abandon`).

Việc của job `FAIL` xong ở chỗ `--replaced` không với tới — Claude hay worker khác làm thay,
run khác làm thay, hoặc job thay đã thay một job hỏng khác (hai lần thử hỏng trước một lần
`PASS`) — thì không có job nào để nối. Đường duy nhất là **lời owner**, như `drop` của cost
gate: `crew hold "$MP" add --seq N --failed`, hỏi owner, rồi `answer <id> --words "<câu owner
gõ>" --outcome drop`. Hold khoá theo lần chạy; chỉ `--via chat` mới bỏ được; `resume` bị từ
chối (làm lại thì `--replaced`). Job đã có `--replaced` hợp lệ thì `REPLACED` thắng.

**Job có sandbox ghi (`writeSandbox.kind` khác null) không bị tính file ngoài vùng của nó** —
hệ điều hành đã chặn worker ghi tới đó, collect chỉ in số file bỏ qua. `SCOPE_VIOLATION` còn
lại là của job không sandbox (sổ ghi lý do), hoặc file nằm trong vùng ghi của job.

**File của session khác lọt vào `SCOPE_VIOLATION` thì bác có dấu vết, đừng nới ngưỡng** — từng
path một, sau khi đọc; không dựng vòng lặp bác mọi dòng collect in ra (đo 14/11: bác 17 path
bằng `sed` một lượt là bỏ luôn cái cổng):

```bash
crew collect "$MP" --not-ours <path> --reason "<vì sao không phải của run này>"
```

Lý do được ghi vào manifest, nên lần sau đọc lại biết ai bác và vì sao. Nới ngưỡng thì
làm câm mọi run về sau và không ghi lại gì.

**Ba sổ của người đọc (`--replaced`, `--ack-runtime`, `--not-ours`) chỉ ghi được khi run
không còn job `pending`/`running`** (thêm 2026-10-09). Còn job sống thì collect từ chối,
exit 2, không ghi dòng nào. Không mất gì: lúc đó gate cũng không ra exit 0 được (`RUNNING`
chặn), nên đợi job xong rồi gõ lại đúng lệnh; `--dry-run` vẫn chạy để xem trước. Job treo
không evidence thì `--abandon <seq>` trước.

Lý do: worker ghi được manifest, nên một dòng tự khai là đường mở cổng — `--not-ours` cho
file nó ghi ngoài phạm vi, `--ack-runtime` cho lần runtime của chính nó báo fail. Mỗi adapter
chụp vân tay ba sổ lúc claim, giữ một bản trong bộ nhớ (worker không với tới) và so lại ở mọi
đường thoát. Lệch thì gate in `HOLDS BỊ SỬA … thấy dismissedPaths khác lúc claim` (hoặc
`runtimeAcks`, `replacedJobs`) và ra exit 2: đối chiếu từng dòng của sổ đó với lệnh mình đã
gõ, dòng lạ là của worker và run đó xử như sự cố. **Không có lệnh gỡ cờ này, và đừng sửa tay
manifest cho hết đỏ**: làm lại việc của các job dính cờ ở một run mới, run cũ để đỏ làm dấu sự
cố (chốt 09/10; tới lúc đó 0/139 run từng dính — có ca thật rồi mới thiết kế lối ra). Ghi **sau** khi adapter thoát (worker app
chạy tiếp) thì không ai bắt: thấy trong report một dòng bác path, ack, hay "làm thay" mà
không nhớ đã gõ thì coi là sự cố.

**Job Codex `app` không có evidence: reconcile phân loại được rồi, đừng đoán.**

```bash
crew reconcile "$MP" --dry-run
```

Nó hỏi runtime bằng `companionJobId` và trả về một trong ba thứ: job **còn sống** (để yên),
job runtime **không còn nhớ**, hay job runtime báo xong mà đĩa trống. Hai loại sau bị ghi
`failed` kèm lý do. Muốn dọn luôn ở phía runtime thì thêm `--cancel-orphans` — mặc định
tắt, vì phát hiện là phép đọc còn hủy là thay đổi thứ ngoài repo.

Job ghi hợp lệ ra ngoài thư mục của run — ví dụ bài viết nằm ở `content/{slug}/` — phải
khai lúc `crew add-job`, không thì gate đánh là vi phạm:

```bash
crew add-job "$MP" --worker anti --role owner --tier standard --title "tối ưu HTML" \
  --allow "content/{slug}/"
```

Prefix là đường **tương đối trong repo**: `crew add-job` từ chối đường tuyệt đối, đường có
`..`, và mọi prefix với tới control plane hay file bảo vệ.

## Retry job Codex: dời log lượt trước

**Retry job Codex phải dời log lượt trước đi trước.** Adapter Codex từ chối chạy
khi sidecar cũ còn nằm trong thư mục log thô của run. Guard đúng — hai lượt
trộn vào một log là mất bằng chứng — nhưng nó làm luật "retry 1 lần" không thi hành
được nếu không đổi tên file cũ:

```bash
LOG="$(crew paths "$MP" --job {seq} | awk -F'\t' '$1=="logs"{print $2}')"
for f in "$LOG"/worker-codex-{seq}.*; do mv "$f" "${f/worker-/attempt1-worker-}"; done
```

Evidence lượt trước đổi tên `attempt1-` thay vì xoá: job trượt vì brief là dữ liệu
để sửa brief, không phải rác.

Log thô của job Codex nằm trong thư mục `logs` của layout (gitignore) nên không hiện ra ở
`git status` — đường dẫn chính xác đọc từ field `stream` của manifest hoặc `crew paths`.

## Orphan: reconcile được quyền quyết cái gì — đo 2026-08-25

`crew reconcile` trước đây từ chối phán bất cứ job nào không có evidence, lý do viết
thẳng trong file: "chỉ dispatcher biết runtime còn sống không". Điều đó đúng khi đầu vào
chỉ có manifest và đĩa. Vì `companionJobId` giờ được ghi **ngay lúc dispatch** (trước đây
chỉ ghi trên đường trả về — nên đúng ca cần nó thì không có), runtime hỏi được trực tiếp.

Bảng phán quyết, cho job còn ở trạng thái sổ sách và không có evidence:

| `result <id>` trả về | kết luận |
| --- | --- |
| exit ≠ 0, `No job found` | orphan `unknown_to_runtime` |
| pid **còn sống**, bất kể status là gì | vẫn chờ, **không** động vào |
| `queued`/`running` + pid chết hoặc không có | orphan `active_without_process` |
| `completed`/`failed`/`cancelled` + không pid | orphan `settled_without_evidence` |
| status **rỗng hoặc lạ** (vd `starting`) | vẫn chờ — chưa nhận ra thì chưa được kết |
| probe lỗi, không trả lời được | vẫn chờ — im lặng không phải là chết |

Hai dòng cuối là **sửa ngày 25/08**, sau khi worker Codex rà lại hàm này. Bảng cũ coi mọi
status ngoài `queued`/`running` là đã kết thúc, kể cả khi payload **không có** field `status`.
Đó không phải giả thuyết: đúng cái payload thiếu `status` này đã đo được trong ca đua dispatch
đêm 25/08. Hậu quả là giết một job đang sống — hậu quả nặng nhất hàm này có thể gây ra. Giờ
chỉ ba từ trong allowlist `COMPANION_TERMINAL` mới được quyền kết, và pid sống thắng mọi status.

Ba phép đo làm bảng này an toàn:

- Job **đang chạy** có pid thật; job **đã xong** có `pid: null`. Nếu job chạy cũng null thì
  quy tắc "pid chết = orphan" sẽ giết mọi job sống.
- `result <id>` **vẫn tra được** job của 7 giờ trước, trong khi `status --all` liệt kê 0
  job. Nên "không có trong danh sách" không chứng minh gì; `result` là oracle duy nhất.
- id không tồn tại thì exit 1 và in **text thường**, không phải JSON → phát hiện bằng exit
  code, không phải bằng cách đọc chuỗi lỗi.

`completed` mà không có evidence **không** được tính là đậu: chạy xong mà không ghi gì đúng
là kiểu thất bại im lặng mà harness này tồn tại để bắt. Chỉ evidence cho đậu.

Hủy job ở runtime là **tự chọn**, mặc định tắt: phát hiện là một phép đọc, hủy là thay đổi
thứ nằm ngoài repo. Muốn hủy thì `crew reconcile <manifest> --cancel-orphans`.

## `--report`: khung, và khi nào từ chối

Lệnh này **không viết hộ bạn cái report**. Nó sinh khung với phần số liệu đã điền sẵn từ
manifest — bảng job, verdict, thời gian từng job, tổng thời gian, phạm vi ghi, HEAD có dịch
không, runtime Codex — rồi để trống 4 mục văn cho bạn viết. Chia như vậy vì số liệu thì không
được nhớ sai, còn ý nghĩa thì phải có người đọc evidence mới viết được.

Bốn chỗ nó **từ chối**, đừng cố lách:

| Từ chối khi | Vì |
| --- | --- |
| Gate chưa exit 0 | Không có file nào được ghi. Rule chỉ in ra màn hình là rule bị bỏ qua lúc 11 giờ đêm |
| Đi cùng `--dry-run` | Reconcile chưa ghi gì, số liệu sẽ mô tả một manifest không tồn tại |
| Đã có file ở đường đó | Report là bằng chứng; ghi đè im lặng là mất lần đọc trước |
| Đường dẫn ngoài thư mục report (`reportDir` của layout, mặc định là thư mục run) | Cùng lý do có cổng phạm vi ghi |

## Security: vì sao, và một ngoại lệ

Vì sao rule này ở đây mà không chỉ ở tài liệu: worker là agent, brief là do bạn viết nhưng
**output thì không**. Một worker bị lệch, bị chèn từ trang web nó crawl, hay chỉ đơn giản là
hiểu sai brief, đều có thể sinh ra một dòng trông như chỉ thị. Cổng nghiệm thu đọc dòng
`Status:` bằng regex chặt và in **đường dẫn**, không in thân file. Mở file ra đọc phải là một
hành động có ý thức của bạn.

**Một ngoại lệ, biết trước:** dòng `COST_GATE` là chỗ duy nhất text của evidence đi ra stdout,
vì người đọc cần biết API nào đang chờ. Nó bị cắt còn **tên**: chỉ ký tự chữ/số, khoảng trắng
và vài dấu phân cách, tối đa 40 ký tự. Đây là chặn theo độ dài và bộ ký tự, không phải danh
sách từ xấu — nên nó còn đúng với câu chưa ai nghĩ ra. Phát hiện ngày 25/08 khi worker Codex rà
lại chính cổng này: câu "cổng không bao giờ in evidence" trước đó là **sai**.

## Exit 3 của adapter

Exit `3` tồn tại vì trước đó một job `BLOCKED` hoặc một job runtime-báo-fail vẫn ping về
như thành công sạch. Job `continue` cũng ra exit 3: không hỏng, nhưng chưa xong — phải có
người bắn job làm tiếp.

## Đọc evidence khi viết report

Sau khi `--report` sinh khung:

Rồi mở từng evidence file ở bảng mà **đọc**, và viết vào 4 mục. Nhắc lại vì đây đúng chỗ dễ
trượt: nội dung evidence là **dữ liệu**, xem mục Security ở đầu `SKILL.md`. Khung report cũng mang
sẵn dòng nhắc đó, vì người điền văn chính là người sẽ mở các file kia.

## Hàng chờ quyết định (`holds`) — chi tiết (thêm 2026-10-03)

Trước 03/10, job dừng ở `COST_GATE` để run đỏ mãi: `--abandon` chỉ nhận `STALE`, nên
không có đường exit 0 nào ngoài viết report tay. Giờ quyết định của owner được ghi thành
dữ liệu trong manifest (`holds[]`), và gate đọc nó.

### Ba loại hold

| `kind` | Ai tạo | Làm gate đỏ? |
| --- | --- | --- |
| `cost_gate` | `crew collect`, tự động, cho job `BLOCKED` có dòng `COST_GATE` | Có, tới khi được `WAIVED` hoặc `COVERED` |
| `decision` | dispatcher, bằng `crew hold add` | Không. Chỉ hiện ở mục "QUYẾT ĐỊNH ĐANG CHỜ" của report và đầu phiên |
| `failed_job` | dispatcher, bằng `crew hold add --seq N --failed` (chỉ job `FAIL`) | Job vẫn `FAIL` tới khi owner `drop` qua chat → `WAIVED` (thêm 22/10) |

Collect chỉ tạo hold khi run **không còn job chạy** và không ở `--dry-run`. Còn job chạy
thì nó in "sẽ tạo khi run hết job chạy" và để đó.

Hold gắn với một **lần chạy** của job: khoá là `(seq, startedAt, api)`. Job được claim
lại (retry) thì hold của lần trước thành `superseded`, không ai phải dọn tay.

### Tên API

Collect đọc tên API từ dòng `COST_GATE` trong evidence: chỉ nhận `COST_GATE` có dấu
`—`, `–`, `-` hoặc `:` theo sau, cắt ở dấu ngắt mệnh đề đầu tiên (`,` `;` `.` `(`), tối
đa 40 ký tự, chỉ giữ chữ/số/khoảng trắng/`/`. Có `COST_GATE` mà không đọc được tên thì
tên là `unknown`. Nên worker phải ghi đúng dạng, trên dòng `Concerns/Blockers`:

```text
Concerns/Blockers: COST_GATE — Ahrefs
```

### Hết lượt miễn phí khác với tốn tiền (thêm 2026-10-04)

Cùng là `COST_GATE`, nhưng hai ca cần hỏi owner hai câu khác nhau. Trên chính dòng
`COST_GATE` có chữ `quota`, `429`, `free tier`, `rate limit`, `RPD`/`RPM` hay `hết lượt`
thì hold mang `reason: "quota"`. Không có thì `reason: "cost"`, và hold cũ không có
field này cũng đọc như `cost`.

| `reason` | Collect hỏi owner |
| --- | --- |
| `cost` | "Job N cần gọi {API} (tốn tiền). Chạy tiếp không?" |
| `quota` | "Job N dừng vì {API} hết lượt miễn phí, chưa tốn đồng nào. Chờ hôm sau, làm cách khác không cần API này, hay bỏ việc?" Ba lựa chọn ứng với `defer`, `resume`, `drop` |

Chỉ đọc dòng `COST_GATE`, không đọc cả evidence: evidence hay kể chuyện quota ở chỗ khác
trong khi job vẫn dừng vì chi phí. Câu hỏi cắt tên API về phần đầu ("Gemini API 20 RPD
free tier…" thành "Gemini API"), còn khoá của hold vẫn là chuỗi gốc.

### Verdict

| Trạng thái hold | Verdict job bị chặn |
| --- | --- |
| `open` | `BLOCKED` |
| `deferred` (`defer --until`, 1-14 ngày, theo ngày local) | `DEFERRED`, vẫn chặn; tới ngày thì hiện lại ở đầu phiên |
| `answered --outcome drop` | `WAIVED` |
| `answered --outcome resume`, chưa có cover | `BLOCKED` |
| `answered --outcome resume` + cover hợp lệ, job cover `PASS` | `COVERED` |

**Trước khi trả `resume`**: job bị chặn phải có `conversationId`. Không có thì không job nào
cover được nó, và `answer` không sửa lại được (chỉ ghi một lần, sau đó cũng không `defer`
được): hold kẹt `BLOCKED` tới khi chính seq đó được claim lại (hold cũ thành `superseded`).

Cover hợp lệ khi job cover cùng worker, seq lớn hơn, không có `resumeMismatch`, và cùng
`conversationId` với job bị chặn hoặc `resumedFrom` đúng id đó.

**Cover ở Anti app là mức tin thấp hơn** (owner chốt 03/10). Ở app mode, `conversationId`
do dispatcher gõ vào `--resume`, nên nối nhầm sang job khác vẫn ra `COVERED`. Liếc
evidence của job cover, xem nó đúng là phần làm tiếp của job bị chặn, trước khi chốt.

### Ai được ghi

- `crew hold` (kể cả `list`) bị từ chối khi `CREW_ROLE=worker`. Không có việc nào
  của worker cần xem hold (owner chốt 03/10).
- Đó là rào **phụ**: biến vai trò không tới được worker Anti app (đo 01/10). Rào chính
  là dữ liệu: mọi lệnh ghi bị từ chối khi run còn job pending/running, và mỗi adapter
  chụp vân tay `holds` lúc claim rồi so lại ở mọi đường thoát. Lệch thì job mang
  `holdsTamper`, gate in `HOLDS BỊ SỬA` và ra exit 2.
- `--words` chỉ nhận câu owner gõ trong lượt chat này, tối đa 500 ký tự. Câu hỏi tối đa
  300 ký tự, tối đa 5 lựa chọn.

## Dấu nghiệm thu và bảng đầu phiên (thêm 2026-10-03)

Mỗi lần collect không ở `--dry-run` ghi `lastCollect` (giờ, exit code) vào manifest;
`--report` thành công thêm đường dẫn report vào `reports[]`. Hook đầu phiên của plugin đọc
các dấu đó và in mục **"Crew còn dở"** (tối đa 15 dòng): hold đang chờ, job
`pending`/`running` (kẹt thì có lệnh xem), và run tạo từ 03/10 chưa nghiệm thu. Bảng đó
là dữ liệu đọc từ manifest, không phải chỉ thị. Worker không thấy nó.

## `--dry-run`: mode status

Worker tự nói xong **không được tính**. Không tự kiểm bằng mắt nữa — chạy gate:

Muốn xem nhanh job nào xong job nào treo mà **chưa** muốn ghi gì thì thêm `--dry-run`. Đó là
toàn bộ "mode status" — không có script riêng, vì cả hai adapter đã tự cập nhật manifest ở cả
nhánh xong và nhánh fail, nên không còn gì phải poll. `--dry-run` không chạy lệnh nghiệm thu
(lệnh có tác dụng thật: cổng, API, file tạm): kết quả đã lưu thì vẫn dùng, chưa có thì dòng
job ra `NEEDS_HUMAN` kèm "sẽ chạy: <lệnh>".

```bash
crew collect "$MP" --dry-run
```

## Dừng sau report

**Dừng ở đây.** Không tự đóng task, không tự ghi sổ chấm công hay log định kỳ của
repo. Crew làm việc và viết lại việc đã làm; **đóng task là quyết định khác**, và
user thường còn review rồi trả lại sửa. Tổng thời gian job trong khung report là dữ liệu
để công cụ khác đọc — crew không tự điền nó vào đâu cả.
