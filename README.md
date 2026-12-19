# Quiz Study Assistant (Chrome Extension - Manifest V3)

Tiện ích mở rộng Chrome giúp hỗ trợ học tập, tự động quét các câu hỏi trắc nghiệm trên trang web hiện tại và sử dụng **Gemini API** để gợi ý đáp án cùng lời giải thích ngắn gọn bằng tiếng Việt.

## Cấu trúc dự án

```text
.
├── manifest.json     # Cấu hình Chrome Extension (Manifest V3)
├── popup.html        # Giao diện popup chính
├── popup.css         # CSS cho popup
├── popup.js          # Xử lý UI popup, lưu API Key và điều phối Start/Stop
├── content.js        # Quét DOM, trích xuất và làm sạch câu hỏi trắc nghiệm
├── background.js     # Service Worker gọi Gemini API và trả kết quả về popup
├── test-quiz.html    # Trang HTML mẫu để test tiện ích
└── README.md         # Hướng dẫn cài đặt và sử dụng
```

## 1. Chuẩn bị Gemini API Key

1. Truy cập [Google AI Studio](https://aistudio.google.com/apikey).
2. Đăng nhập bằng tài khoản Google và nhấn **Create API key** để tạo khóa miễn phí.
3. Sao chép API Key này để nhập vào tiện ích.

## 2. Cách tải tiện ích ở chế độ Developer Mode trên Chrome

1. Mở trình duyệt Google Chrome và truy cập địa chỉ: `chrome://extensions/`
2. Ở góc trên bên phải, bật công tắc **Developer mode** (Chế độ dành cho nhà phát triển).
3. Nhấn nút **Load unpacked** (Tải tiện ích đã giải nén) ở góc trên bên trái.
4. Chọn thư mục chứa dự án này (`d:\ChongIU\CODE\Exten`).
5. Ghim (Pin) biểu tượng **Quiz Study Assistant** lên thanh công cụ Chrome để tiện mở.

## 3. Cách test thử trên trang HTML mẫu (`test-quiz.html`)

> **Lưu ý quan trọng khi mở file cục bộ (`file://`):**
> Để tiện ích có thể quét được file HTML mở trực tiếp từ máy tính, bạn cần cấp quyền đọc URL tệp:
> 1. Tại `chrome://extensions/`, nhấn **Details** (Chi tiết) ở thẻ **Quiz Study Assistant**.
> 2. Kéo xuống và bật mục **Allow access to file URLs** (Cho phép truy cập vào các URL tệp).

Các bước kiểm tra:
1. Mở file `test-quiz.html` bằng Google Chrome (kéo thả file vào cửa sổ Chrome hoặc chuột phải -> *Open with Chrome*).
2. Nhấn vào biểu tượng **Quiz Study Assistant** trên thanh công cụ.
3. Dán **Gemini API Key** vào ô nhập liệu và nhấn **Lưu**.
4. Nhấn nút **Bật chế độ quét trang (Start)**.
5. Chờ vài giây để tiện ích:
   - Quét và đánh dấu (viền nét đứt màu xanh) các câu hỏi tìm thấy trên trang.
   - Gửi câu hỏi sang Gemini API để phân tích.
   - Hiển thị danh sách câu hỏi, **Đáp án gợi ý** và **Giải thích** bằng tiếng Việt ngay trong popup.
6. Nhấn **Tắt chế độ quét trang (Stop)** để tắt chế độ quét và gỡ bỏ đánh dấu trên trang.

## Xử lý một số lỗi thường gặp

- **Thiếu API Key**: Nhập Gemini API Key vào ô tương ứng và nhấn **Lưu**.
- **Không thể kết nối tới trang web (`file://`)**: Kiểm tra lại bạn đã bật **Allow access to file URLs** trong phần *Details* của tiện ích hay chưa, sau đó tải lại tab `test-quiz.html`.
- **Không tìm thấy câu hỏi nào**: Trang hiện tại có thể không chứa cấu trúc trắc nghiệm (`input[type="radio"]`, `input[type="checkbox"]`, hoặc danh sách lựa chọn `A.`, `B.`, `C.`, `D.`) hoặc nội dung đang nằm trong `iframe` khác domain.
- **Lỗi kết nối mạng / HTTP 400-403 / 429**: Kiểm tra kết nối Internet, tính hợp lệ của Gemini API Key hoặc hạn mức gọi API trên Google AI Studio.
