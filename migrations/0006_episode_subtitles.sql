-- Phụ đề cho từng tập: lưu JSON trong cột của bảng episodes (không thêm bảng)
-- => mở phim vẫn chỉ đọc số dòng D1 như cũ.
-- Dạng: [{"lang":"vi-VN","name":"Tiếng Việt","type":"normal","srt":"<key R2>","vtt":"<key R2>"}]
-- Các tập đang có nhận '[]' (chưa có phụ đề). Không đổi dữ liệu nào khác.
ALTER TABLE episodes ADD COLUMN subtitles TEXT NOT NULL DEFAULT '[]';
