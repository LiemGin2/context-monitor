# Context Monitor — Antigravity Plugin

Plugin theo dõi **Context Window**, **MCP Connectors**, **Prompt Cache Hit Rate** và **Token Quota (5h / 7 ngày)** trực tiếp ngay trong bảng điều khiển bên phải của Google Antigravity, kèm hook cảnh báo ngưỡng context (`75%` / `90%`) không tốn token model.

## Tính năng chính

- **Bảng điều khiển tương tác (`open_context_monitor`)**: Hiển thị trực quan lượng token đã dùng, phần trăm context window, chi tiết các thành phần chiếm ngữ cảnh, bước tốn nhiều token, trạng thái MCP connectors, skills và file memory/rules đang nạp.
- **Snapshot & Audit (`get_context_snapshot`)**: Trích xuất số liệu `input_tokens`, `cache_read_tokens`, `output_tokens`, tỷ lệ cache hit và gợi ý tối ưu token.
- **Tạo Handoff Prompt (`build_handoff_prompt`)**: Tạo nhanh prompt chuyển phiên để sang hội thoại mới sạch 1% context mà không mất mạch công việc.
- **Hook cảnh báo tự động (`scripts/context-guard.mjs`)**: Chạy tại `PostInvocation`, tự động nhắc khi ngữ cảnh vượt ngưỡng cấu hình (`75%` / `90%`) mà không tiêu tốn token model.
- **Skill `context-optimizer`**: Hướng dẫn agent mở bảng theo dõi và kiểm toán ngữ cảnh đúng cách.

## Yêu cầu trên máy cài

- Đã cài **Google Antigravity** (Desktop App hoặc `agy` CLI).
- Đã cài **Git** và **Node.js** (khuyến nghị **Node.js 22+**) có sẵn lệnh `node` trong `PATH`.
- Repo đã kèm sẵn bản build `dist/server.mjs` và `dist/app.html`, **không cần** chạy `npm install` hay `npm run build` khi cài để sử dụng.

---

## Cài đặt nhanh cho Antigravity trên máy khác

### Cách 1: Cài toàn cục bằng `git clone` (1 lệnh — dùng cho mọi máy)

**Windows (PowerShell):**

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
git clone https://github.com/LiemGin2/context-monitor.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
```

**macOS / Linux:**

```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/LiemGin2/context-monitor.git ~/.gemini/config/plugins/context-monitor
```

> **Lưu ý cấu trúc thư mục:** Sau khi clone, các tệp `plugin.json`, `mcp_config.json`, `hooks.json` nằm trực tiếp bên trong `.../.gemini/config/plugins/context-monitor/`. Antigravity tự động nhận diện và bật plugin này ngay.

### Cách 2: Cài qua `agy` CLI từ bản clone cục bộ

Nếu muốn kiểm tra manifest và cài thông qua `agy` CLI:

```bash
git clone https://github.com/LiemGin2/context-monitor.git
agy plugin validate --strict ./context-monitor
agy plugin install ./context-monitor
```

### Cách 3: Chỉ cài riêng cho 1 dự án (Workspace-only)

```bash
mkdir -p .agents/plugins
git clone https://github.com/LiemGin2/context-monitor.git .agents/plugins/context-monitor
```

---

## Kích hoạt & Sử dụng

1. Mở lại **Antigravity** (hoặc bắt đầu một cuộc hội thoại mới).
2. Vào mục **Customizations -> Installed** để kiểm tra **Context Monitor** đã xuất hiện và đang bật (mặc định tự bật).
3. Thử gọi một trong các prompt gợi ý:
   - `Mở bảng theo dõi Context Monitor ở khung bên phải`
   - `Phân tích mức dùng context hiện tại và gợi ý cách tiết kiệm token`
   - `Kiểm tra hiệu suất cache và mức tiêu thụ token 5h / 7 ngày gần đây`

## Cập nhật lên phiên bản mới

Nếu cài theo Cách 1:

**Windows (PowerShell):**

```powershell
git -C "$env:USERPROFILE\.gemini\config\plugins\context-monitor" pull
```

**macOS / Linux:**

```bash
git -C ~/.gemini/config/plugins/context-monitor pull
```

## Phát triển & Build lại từ mã nguồn (tùy chọn)

Chỉ cần thực hiện khi bạn chỉnh sửa mã nguồn trong `src/`:

```bash
npm install
npm run build
```

Lệnh `npm run build` sẽ chạy `node build.mjs` để đóng gói lại `dist/server.mjs` và `dist/app.html`.
