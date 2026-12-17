-- Chọn phim hiển thị theo từng app. Phim chưa gán app nào ('[]') thì ẩn ở mọi app.
CREATE TABLE apps (
  code       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE movies ADD COLUMN apps TEXT NOT NULL DEFAULT '[]';
