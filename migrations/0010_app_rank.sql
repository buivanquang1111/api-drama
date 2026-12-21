-- Thứ hạng trending của phim theo từng app. Số nhỏ đứng trước (1 = top 1).
-- Phim không có dòng ở đây = chưa xếp hạng, nằm sau các phim đã xếp, theo id giảm dần.
CREATE TABLE app_rank (
  app      TEXT    NOT NULL REFERENCES apps(code)  ON DELETE CASCADE,
  movie_id INTEGER NOT NULL REFERENCES movies(id)  ON DELETE CASCADE,
  rank     INTEGER NOT NULL CHECK (rank >= 1),
  PRIMARY KEY (app, movie_id)
);
