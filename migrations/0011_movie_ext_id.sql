-- Phim nhập từ nguồn JSON ngoài: source = mã nguồn (vd 'dramawave'), ext_id = mã phim bên nguồn (chuỗi).
-- Ảnh, video, phụ đề của các phim này lưu nguyên link https://, không có file trên R2.
ALTER TABLE movies ADD COLUMN ext_id TEXT;
CREATE UNIQUE INDEX idx_movies_ext ON movies (source, ext_id);
