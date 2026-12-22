#!/usr/bin/env python3
"""
Nhập phim từ API JSON ngoài vào api-drama. CHỈ lưu dữ liệu vào D1: ảnh, video, phụ đề giữ nguyên link gốc,
không tải file nào và không ghi gì lên R2.

Mỗi nguồn là 1 file trong scripts/sources/ gồm link và bảng ánh xạ "trường của mình": "trường của nguồn".
- Đổi link cùng cấu trúc: sửa list_url / detail_url.
- Link khác tên trường: sửa phần ánh xạ. Trường lồng nhau viết "a.b"; nhiều tên dự phòng viết ["a", "b"].
- Nguồn trả sẵn tập phim trong danh sách: xoá dòng detail_url.
- "code" là mã nguồn, KHÔNG đổi sau khi đã nhập (đổi thì phim bị nhập thành bản mới).

Chạy:
    pip install requests
    python3 scripts/import_source.py --source scripts/sources/dramawave.json --dry-run --limit 3
    python3 scripts/import_source.py --source scripts/sources/dramawave.json \\
        --api https://apidrama.amzshortdrama.lol --token <ADMIN_TOKEN> --apps asa453 --limit 3

- Chạy lại bao nhiêu lần cũng được: phim đã đủ tập thì bỏ qua, phim dở dang hoặc có tập mới thì nhập tiếp.
- Phim chỉ được gán app sau khi đã ghi xong mọi tập, nên app không thấy phim dở dang.
- --refresh: đọc lại cả phim đã đủ tập (khi nguồn đổi link). Tên/tag/mô tả đã sửa trên admin được giữ.
- --langs vi,en: chỉ lưu các ngôn ngữ phụ đề này (nhẹ database, API trả nhanh hơn). Phụ đề gốc luôn được giữ.
"""
import argparse
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import quote

CHUNK = 25          # số tập mỗi lần gửi
MAX_FAILS = 5       # lỗi liên tiếp quá số này thì dừng (vd hết hạn mức ghi D1 trong ngày)


def get(obj, path, default=None):
    """Lấy giá trị theo 'a.b'; path là danh sách thì lấy tên đầu tiên có giá trị; path rỗng = chính obj."""
    if path is None:
        return default
    if isinstance(path, list):
        return next((v for v in (get(obj, p) for p in path) if v not in (None, "", [])), default)
    for key in [k for k in path.split(".") if k]:
        if isinstance(obj, dict):
            obj = obj.get(key)
        elif isinstance(obj, list) and key.isdigit() and int(key) < len(obj):
            obj = obj[int(key)]
        else:
            return default
    return default if obj is None else obj


def link(v):
    v = str(v or "").strip()
    return v if re.match(r"https?://[^\s/]+/", v) else None


def integer(v):
    try:
        return round(float(v))
    except (TypeError, ValueError):
        return None


def to_movie(raw, m):
    tags = get(raw, m.get("tags"), [])
    if isinstance(tags, str):
        tags = tags.split(",")
    return {
        "title": str(get(raw, m["title"], "")).strip(),
        "description": str(get(raw, m.get("description"), "")).strip(),
        "tags": [str(t).strip() for t in tags if isinstance(t, (str, int)) and str(t).strip()],
        "poster": link(get(raw, m.get("poster"))),
    }


def to_episodes(raw, cfg, langs):
    """Trả về (danh sách tập đúng model, số tập bị bỏ vì thiếu số tập hoặc link video)."""
    e_map, s_map = cfg["episode"], cfg.get("subtitle") or {}
    out, bad = {}, 0
    for e in get(raw, cfg["episodes_path"], []):
        n, video = integer(get(e, e_map["ep_number"])), link(get(e, e_map["video"]))
        if not n or n < 1 or not video:
            bad += 1
            continue
        subs = {}
        for x in (get(e, cfg["subtitles_path"], []) if cfg.get("subtitles_path") else []):
            lang = str(get(x, s_map["language"], "")).replace("_", "-").strip()
            kind = "original" if str(get(x, s_map.get("type"), "")).lower() == "original" else "normal"
            srt, vtt = link(get(x, s_map.get("srt"))), link(get(x, s_map.get("vtt")))
            if not lang or not (srt or vtt) or lang.lower() in subs:
                continue
            if langs and kind != "original" and not ({lang.lower(), lang.split("-")[0].lower()} & langs):
                continue
            subs[lang.lower()] = {"language": lang, "display_name": str(get(x, s_map.get("display_name"), "")),
                                  "type": kind, "srt": srt, "vtt": vtt}
        out[n] = {"ep_number": n, "duration": integer(get(e, e_map.get("duration"))), "video": video,
                  "subtitles": list(subs.values())}
    return [out[n] for n in sorted(out)], bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True, help="File cấu hình nguồn, vd scripts/sources/dramawave.json")
    ap.add_argument("--api", help="URL api-drama, vd https://apidrama.amzshortdrama.lol")
    ap.add_argument("--token", help="ADMIN_TOKEN của api-drama")
    ap.add_argument("--apps", default="", help="Mã app gán cho phim, vd asa453 hoặc app1,app2")
    ap.add_argument("--langs", default="", help="Chỉ lưu các ngôn ngữ phụ đề này, vd vi,en")
    ap.add_argument("--limit", type=int, default=0, help="Chỉ xét N phim đầu của nguồn")
    ap.add_argument("--ids", default="", help="Chỉ nhập các mã phim này, cách nhau bằng dấu phẩy")
    ap.add_argument("--refresh", action="store_true", help="Đọc lại cả phim đã đủ tập")
    ap.add_argument("--dry-run", action="store_true", help="Chỉ đọc nguồn và in kết quả, không ghi gì")
    args = ap.parse_args()

    try:
        import requests
    except ImportError:
        sys.exit("Thiếu thư viện requests. Chạy: pip install requests")

    cfg = json.loads(Path(args.source).read_text("utf-8"))
    langs = {x.strip().replace("_", "-").lower() for x in args.langs.split(",") if x.strip()}
    src, dst = requests.Session(), requests.Session()   # tách riêng: ADMIN_TOKEN không bao giờ gửi sang nguồn ngoài

    def call(session, method, url, tries=3, **kw):
        for i in range(1, tries + 1):
            try:
                r = session.request(method, url, timeout=120, **kw)
                if r.status_code < 500 and r.status_code != 429:
                    break
                err = f"HTTP {r.status_code} {r.text[:200]}"
            except requests.RequestException as ex:
                err = str(ex)
            if i == tries:
                raise RuntimeError(err)
            time.sleep(2 * i)
        if not r.ok:
            raise RuntimeError(f"HTTP {r.status_code} {r.text[:200]}")
        return r.json()

    api, done = (args.api or "").rstrip("/"), {}
    if not args.dry_run:
        if not api or not args.token:
            sys.exit("Cần --api và --token (hoặc --dry-run để xem trước)")
        dst.headers["authorization"] = f"Bearer {args.token}"
        try:
            known = {a["code"] for a in call(dst, "GET", f"{api}/api/admin/apps")["apps"]}
            done = {m["ext_id"]: m for m in call(dst, "GET", f"{api}/api/admin/import/source/{cfg['code']}")["movies"]}
        except RuntimeError as ex:
            sys.exit(f"Không gọi được api-drama: {ex}")
        missing = [a.strip() for a in args.apps.split(",") if a.strip() and a.strip() not in known]
        if missing:
            sys.exit(f"Chưa có app {', '.join(missing)}. Tạo trên trang admin trước.")

    try:
        items = get(call(src, "GET", cfg["list_url"]), cfg.get("list_path", ""), [])
    except (RuntimeError, ValueError) as ex:
        sys.exit(f"Không đọc được danh sách của nguồn: {ex}")
    if not isinstance(items, list) or not items:
        sys.exit("Danh sách của nguồn rỗng: kiểm tra list_url / list_path")
    print(f"Nguồn có {len(items)} phim, server đã có {len(done)} phim từ nguồn này.")
    if args.ids:
        want = {x.strip() for x in args.ids.split(",")}
        items = [x for x in items if str(get(x, cfg["movie"]["id"])) in want]
    if args.limit:
        items = items[:args.limit]
    items = items[::-1]     # nhập ngược để phim đầu danh sách nguồn có id lớn hơn => đứng trước (chỉ đúng trong cùng 1 lần chạy)

    ok = skip = episodes = fails = 0
    failed = []
    for i, raw in enumerate(items, 1):
        ext_id = str(get(raw, cfg["movie"]["id"], "")).strip()
        movie = to_movie(raw, cfg["movie"])
        head = f"[{i}/{len(items)}] {movie['title'] or '(không tên)'} ({ext_id})"
        have = (done.get(ext_id) or {}).get("episode_count", 0)
        total = integer(get(raw, cfg["movie"].get("episode_count"))) or 0
        if have and have >= total and not args.refresh:
            skip += 1
            continue
        try:
            if not ext_id or not movie["title"]:
                raise RuntimeError("thiếu mã phim hoặc tên phim")
            detail = raw
            if cfg.get("detail_url"):
                detail = get(call(src, "GET", cfg["detail_url"].replace("{id}", quote(ext_id, safe=""))),
                             cfg.get("detail_path", ""), {})
            eps, bad = to_episodes(detail, cfg, langs)
            if not eps:
                raise RuntimeError("không có tập nào phát được")
            note = f", bỏ {bad} tập thiếu số tập/link video" if bad else ""
            if args.dry_run:
                print(f"{head}: {len(eps)} tập{note}")
                print(json.dumps({"movie": movie, "episode": eps[0]}, ensure_ascii=False, indent=2)[:1800])
            else:
                for k in range(0, len(eps), CHUNK):
                    call(dst, "POST", f"{api}/api/admin/import/source/{cfg['code']}", json={
                        "ext_id": ext_id, "movie": movie, "episodes": eps[k:k + CHUNK],
                        "done": k + CHUNK >= len(eps), "apps": args.apps})
                print(f"✓ {head}: {len(eps)} tập{note}")
            ok, episodes, fails = ok + 1, episodes + len(eps), 0
        except (RuntimeError, ValueError) as ex:
            print(f"✗ {head}: {ex}")
            failed.append(ext_id)
            fails += 1
            if fails >= MAX_FAILS:
                print(f"\nDừng vì {MAX_FAILS} phim lỗi liên tiếp. Nếu lỗi do hết hạn mức D1 trong ngày thì mai chạy lại.")
                break
        time.sleep(0.2)     # không gọi dồn dập vào nguồn

    print(f"\nXong. {'Đọc thử' if args.dry_run else 'Nhập'}: {ok} phim ({episodes} tập), bỏ qua (đã đủ): {skip}, lỗi: {len(failed)}")
    if failed:
        print("Chạy lại lệnh để làm tiếp các phim lỗi.")
        sys.exit(1)


if __name__ == "__main__":
    main()
