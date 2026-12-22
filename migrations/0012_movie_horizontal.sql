-- 1 = phim ngang, 0 = phim dọc (mặc định cho mọi phim). Admin tự đánh dấu, script nhập phim không đụng tới.
ALTER TABLE movies ADD COLUMN is_horizontal INTEGER NOT NULL DEFAULT 0;
