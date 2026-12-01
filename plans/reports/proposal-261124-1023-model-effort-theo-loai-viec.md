# Đề xuất: model và effort theo loại việc cho Anti và Codex

Ngày 2026-11-24. Mục tiêu: chọn đúng worker, và không đốt token vì đặt model hay effort cao hơn mức việc cần.

## Kết luận trước

1. **Orchestrator không tiết kiệm token trong job crew.** Cùng một bài build, Orchestrator-Neon tốn khoảng 569k token, gấp 3,5–4 lần Neon medium (141k) hay Hydrogen high (166k), và không nhanh hơn. Kết quả thì ngang nhau. Không đưa Orchestrator vào bảng bậc.
2. **Cả ba hãng khuyên cùng một điều:** mặc định là medium hoặc high; `xhigh`/`max` chỉ dùng khi đo thấy lợi. Bảng bậc hiện tại của Anti khớp khuyến nghị đó. **Bảng Codex đang cao hơn khuyến nghị một nấc** ở `code`, `deep` và `max`.
3. **Với việc build có spec và lệnh kiểm, mức thấp hơn vẫn đủ.** Neon medium làm đúng như Neon high, mà tốn chỉ khoảng một nửa output và thinking token.
4. **Sổ của Codex đã ghi token** từ 06/11 (`usage` lấy từ sự kiện `turn.completed`; 41/41 job Codex xong sau ngày đó đều có). Bản nháp đầu nói thiếu là sai: script đào sổ chỉ đọc tên trường của Anti (`total_tokens`, `thinking_tokens`), còn Codex dùng `output_tokens`, `reasoning_output_tokens`.

## Căn cứ 1: khuyến nghị chính thức (run `261124-1015`, mỗi ý có URL và câu trích trong evidence)

| Hãng | Mặc định | Khi nào dùng mức cao nhất |
| --- | --- | --- |
| Google, Gemini 4 | Neon/Hydrogen: `high`, khuyến nghị cho "complex coding, agentic execution, tool calling". Carbon/Flash 3.8: `medium` (mức cao nhất của hai model này là `high`) | `xhigh` chỉ "for hard, multi-step coding and agentic problems where high falls short" |
| OpenAI, Codex | `medium` cho "most workloads" (cả Codex CLI lẫn Sol/Luna). `high` cho "hard reasoning, complex debugging" | `xhigh`: "Only use when your evals show a clear benefit". `max`: đánh giá lại so với `xhigh` |
| Anthropic, Claude 5.5 | Opus: `medium`. Sonnet: `high` trên API, `medium` trong Claude Code; "Start with high unless your workload is agentic" | `xhigh`/`max` "only where your evals show a quality gain" |

Hydrogen: Google công bố nhanh hơn Flash 3.8 từ 2 tới 2,8 lần, và tốn ít token hơn 12–23%.

## Căn cứ 2: đo trên cùng một bài build (6 file của chính crew, 28 ca test ẩn, n=1 mỗi model)

| Model | Test ẩn | Thời gian agent | Output | Thinking | Tổng (input + output) |
| --- | --- | --- | --- | --- | --- |
| Neon high (23/11, brief cũ không chạy được toàn bộ test) | 28/28 | 499s | 38.4k | 22.1k | 211k |
| Argon high (23/11) | 28/28, một test tự viết sai | 565s | 34.3k | 16.3k | 163k |
| **Orchestrator-Neon** (24/11) | 28/28 | 656s | 38.4k | 19.3k | **569k** |
| **Neon medium** (24/11) | 28/28 | 736s | **22.4k** | **10.0k** | **141k** |
| **Hydrogen high** (24/11) | 28/28 | 657s | 28.3k | 16.1k | 166k |

Lưu ý khi đọc bảng:
- Ba job ngày 24/11 chạy song song, và được cấp lệnh chạy toàn bộ test (mỗi lần 2–3 phút). Vì vậy thời gian của chúng không so thẳng được với job Neon high ngày 23/11.
- So sánh công bằng là **giữa ba job ngày 24/11** với nhau.
- Hai job Codex (Sol high, Terra medium) chưa bắn được, vì Codex hết hạn mức 5 giờ giữa chừng (hồi lúc 13:11).
- Gate `crew collect` có `--accept-cmd` (chạy toàn bộ test của bản sao): cả ba job ngày 24/11 đều `PASS` kèm `ACCEPT OK`, 40/40 file test qua, lệnh kiểm chạy 165–308s. Nghĩa là gate tự xác nhận được kết quả, không phải tin dòng `Status:` worker tự ghi.

## Căn cứ 3: 233 job cũ trên máy (106 sổ, 05/09 → 24/11)

- Anti `standard` (Flash 3.8 medium) chạy nhiều nhất: 47 job, xong 91%.
- Codex `code` (Sol high) có 47 job. Phần lớn thất bại đến từ hạ tầng (bị SIGTERM, hết quota, quá trần 30 phút, brief quá dài), không phải từ model.
- Token Codex (trung vị trên các job đã xong):

| Bậc | Model / effort | Trung vị reasoning token | Thời gian |
| --- | --- | --- | --- |
| `code` | Sol high (20 job) | 8.5k | 837s |
| `deep` | Sol xhigh (2 job) | 18.7k | 1117s |
| `standard` | Terra medium (4 job) | 2.8k | 425s |

  `xhigh` tốn gấp đôi reasoning so với `high`. Mẫu `deep` chỉ có 2 job, nên chưa kết luận được về chất lượng.
- Chưa có job nào dùng `--bump-from`. Nghĩa là bậc khởi đầu chưa từng bị kiểm theo hướng "hạ xuống có còn đạt không".

## Đề xuất thay đổi

### Anti (nhỏ)

| Bậc | Hiện tại | Đề xuất | Lý do |
| --- | --- | --- | --- |
| light | hydrogen-low | giữ | |
| standard | hydrogen-medium | giữ | |
| code | neon-high | **neon-medium** | Job build của Anti luôn có spec và `--accept-cmd`, nên làm sai thì gate bắt được và nâng bậc. Bài đo: đúng như high, tốn khoảng một nửa token |
| deep | neon-high | giữ | Mặc định Google khuyến nghị cho coding phức tạp |
| max | carbon-high → argon-high → neon-xhigh | giữ | `xhigh` chỉ còn ở bậc `max`, và chỉ khi máy không có Carbon lẫn Argon |
| claude | sonnet-high | **sonnet-medium** | Job crew là việc agentic; Anthropic khuyên medium cho loại việc này |
| claude-max | opus-high | giữ | Bậc cho việc khó nhất |

### Codex (hạ một nấc, theo khuyến nghị của OpenAI)

| Bậc | Hiện tại | Đề xuất |
| --- | --- | --- |
| light | Luna low | giữ |
| standard | Terra medium | giữ |
| code | Sol **high** | Sol **medium** (mặc định OpenAI cho "most workloads") |
| deep | Sol **xhigh** | Sol **high** ("hard reasoning, complex debugging") |
| max | Astra **max** | Astra **xhigh** (OpenAI: `max` chỉ khi đo thấy hơn `xhigh`) |

Phần Codex **chưa có số đo cùng bài**. Nên đo lại bài build này trên Sol medium và Sol high khi Codex hồi quota, rồi mới đổi.

### Chuỗi nâng bậc

Đổi `code → max` thành `code → deep → max`. Lý do: hạ `code` xuống `medium` mà làm hỏng thì nên lên một nấc (`deep`: Neon high, Sol high), chưa cần nhảy thẳng lên Carbon/Astra.

### Ghi token cho Codex

Không cần sửa: `codex-run.mjs` đã ghi `usage` vào sổ từ 06/11 (xem kết luận 4).

## Câu hỏi còn treo

- Có đổi bảng Codex ngay không, hay đợi đo cùng bài (sau 13:11)?
- Bậc `claude-max` nên giữ `opus-high` hay hạ xuống `opus-medium` (mặc định của Anthropic)?
- Hạn mức 5 giờ của Codex tụt từ 98% xuống 0% trong khoảng 12 phút sáng nay, trong khi run này chưa bắn job Codex nào. Có thể có phiên khác trên máy đang dùng Codex.

## Đã áp dụng (24/11, agent-crew 2.8.9)

- Anti `code` → `neon-medium`; `claude` → `sonnet-medium`.
- Chuỗi nâng bậc `code → deep → max` (cả Anti headless lẫn Codex).
- Bảng Codex **giữ nguyên**, đợi đo cùng bài trên Sol medium / Sol high khi Codex hồi quota.
