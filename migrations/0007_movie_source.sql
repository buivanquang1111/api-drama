-- Phim liên kết từ server khác (không copy file). source NULL = phim của server này,
-- 'boylove' = phim nhập từ Server Drama Boy Love, source_id = id phim bên đó.
ALTER TABLE movies ADD COLUMN source TEXT;
ALTER TABLE movies ADD COLUMN source_id INTEGER;
-- mỗi phim nguồn chỉ nhập 1 lần (NULL không bị ràng buộc)
CREATE UNIQUE INDEX idx_movies_source ON movies (source, source_id);
