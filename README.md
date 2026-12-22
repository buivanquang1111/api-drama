# api-drama

Server short drama thứ 2, tách riêng khỏi Server Drama Boy Love (Worker, D1, R2, admin, khoá riêng).
Cùng định dạng API, chỉ khác: **tập phim không có ảnh thumb** (không có trường `thumb`). Domain: `https://apidrama.amzshortdrama.lol` (API, `/admin/` và media).

## Chạy local
```bash
npm install
cp .dev.vars.example .dev.vars     # sửa các giá trị
npm run db:migrate:local
npm run dev                        # http://localhost:8787/admin/
```

## Deploy lần đầu
1. `npm install && npx wrangler login`
2. `npx wrangler d1 create api-drama-db` → dán `database_id` vào `wrangler.toml`
3. `npx wrangler r2 bucket create api-drama-files`
4. Dashboard → R2 → `api-drama-files` → Settings → Custom Domains → thêm `apidrama.amzshortdrama.lol`
   (bước này tạo DNS record mà route của Worker cần).
5. `npm run db:migrate:remote`
6. Secret (ADMIN_TOKEN, APP_ENC_KEY, APP_HMAC_SECRET phải là chuỗi MỚI):
```bash
openssl rand -hex 32   # chạy 3 lần, mỗi secret một chuỗi
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put APP_ENC_KEY
npx wrangler secret put APP_HMAC_SECRET
npx wrangler secret put BOYLOVE_ADMIN_TOKEN   # ADMIN_TOKEN hiện tại của Boy Love
```
7. `npm run deploy`, mở `https://apidrama.amzshortdrama.lol/admin/`

## Phim liên kết từ Boy Love
Trang admin → "Nhập phim từ Boy Love" → nhập id (vd `54`). Chỉ ghi D1, không copy file.
Boy Love thêm/sửa tập hoặc phụ đề → bấm "Đồng bộ từ Boy Love".

- Đồng bộ giữ: tên/tag/mô tả đã sửa ở đây, video/phụ đề upload riêng ở đây.
- Đồng bộ theo số tập của Boy Love: tập bên đó bị xoá thì ở đây cũng xoá.
- Xoá hoặc ghi đè ở api-drama không đụng file của Boy Love.
- **Lưu ý:** Boy Love xoá hoặc thay file (kể cả xoá phim) thì link cũ ở đây hỏng cho tới khi đồng bộ lại.
  Xoá hẳn phim bên đó thì không đồng bộ lại được.

## Nhập phim từ API JSON ngoài
Chỉ lưu dữ liệu vào D1. Ảnh, video, phụ đề giữ nguyên link của nguồn, không có file nào lên R2.
```bash
python3 scripts/import_source.py --source scripts/sources/dramawave.json --dry-run --limit 3
python3 scripts/import_source.py --source scripts/sources/dramawave.json \
  --api https://apidrama.amzshortdrama.lol --token <ADMIN_TOKEN> --apps asa453 --langs vi,en
```
- Đổi link hoặc thêm nguồn khác: sửa/copy file trong `scripts/sources/`. Cách viết ánh xạ ghi ở đầu `import_source.py`.
- Chạy lại thì chỉ làm phim còn thiếu hoặc có tập mới. `--refresh` để cập nhật link của cả phim đã đủ tập.
- Nguồn đổi hoặc chặn link thì ảnh/video/phụ đề của phim đó hỏng cho tới khi chạy lại với `--refresh`.
- Video của nguồn có thể là HLS (`.m3u8`), app cần `media3-exoplayer-hls`.

## Chọn phim theo app
- Trang admin → "Danh sách app": tạo mã app (vd `app1`), rồi tick app cho từng phim hoặc chọn nhiều phim để gán.
- Mọi API public bắt buộc có `?app=<mã>` nằm trong phần mã hoá, vd `/api/movies/index?app=app1`.
  Thiếu hoặc sai mã: 400. Mở phim/tập không thuộc app: 404.
- Phim chưa gán app nào thì ẩn ở mọi app. Thay đổi có hiệu lực sau tối đa 5 phút (cache).
- Các app dùng chung `APP_ENC_KEY` và `APP_HMAC_SECRET`.

## Thứ hạng trending theo app
- Trang admin: lọc theo 1 app, nhập số thứ hạng (1 = đầu tiên) vào ô "Top" của từng phim. Để trống = chưa xếp.
- `/api/movies/index` và `/api/movies` trả phim theo thứ hạng của app đang gọi, phim chưa xếp hạng nằm sau (id giảm dần).
  Mỗi phim có `index_sort` (số hoặc `null`). `/api/search` vẫn theo độ khớp, đồng hạng thì theo thứ hạng.
- Gỡ phim khỏi app hoặc xoá app thì thứ hạng cũng bị xoá. Đồng bộ phim từ Boy Love không đụng tới thứ hạng.

## Phim ngang / phim dọc
- Mỗi phim có `is_horizontal` (`true` = ngang, `false` = dọc) trong mọi API trả phim. Mặc định mọi phim là dọc, dùng chung cho mọi app.
- Trang admin: mở phim, tick "Phim ngang" (lưu ngay). Nhiều phim: tick trong danh sách rồi bấm "Đặt ngang" / "Đặt dọc".
- Chạy lại script nhập phim hoặc đồng bộ Boy Love không làm đổi lựa chọn này.

## API cho app
Giống Boy Love: `/api/movies`, `/api/movies/index`, `/api/search`, `/api/movies/:id`, `/api/episodes/:id`,
gọi qua `/x/<token>` + header `X-Auth` (gọi thẳng `/api/...` bị 403).

## Upload phim riêng
Trang admin (upload theo thư mục) hoặc:
```bash
python scripts/bulk_upload.py --api https://apidrama.amzshortdrama.lol --token <ADMIN_TOKEN> --root ./phim
```
