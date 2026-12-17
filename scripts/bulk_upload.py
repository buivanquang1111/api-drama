#!/usr/bin/env python3
"""
Upload hàng loạt phim lên api-drama từ dòng lệnh (cùng quy tắc với trang admin).

Cấu trúc thư mục:

    phim/
      Ten Phim A/          ← tên thư mục = tên phim
        poster.jpg         (tuỳ chọn) poster.jpg / poster.png / poster.webp
        movie.json         (tuỳ chọn) {"description": "...", "tags": ["Ngôn tình"], "apps": ["app1"]} cho phim mới
        Tap 01.mp4         ← số tập = số cuối cùng trong tên file (ep_01.mp4, 01.mp4, tap1.mp4...)
        Tap 01.vi-VN.srt   (tuỳ chọn) phụ đề: mã ngôn ngữ trước đuôi file (.srt và/hoặc .vtt)
        en-US/Tap 01.srt   (tuỳ chọn) hoặc để trong thư mục con mang tên mã ngôn ngữ
        ...
      Ten Phim B/
        ...

- File video không có số trong tên: bỏ qua.
- 2 file cùng số tập: giữ file tên ngắn hơn.
- Phim đã có trên server (trùng tên): chỉ upload tập còn thiếu video và phụ đề còn thiếu.
- Phụ đề của tập chưa có trên server mà thư mục không có video: bỏ qua.

Chạy:
    pip install requests
    python scripts/bulk_upload.py --api https://apidrama.amzshortdrama.lol --token <ADMIN_TOKEN> --root ./phim

Thêm --apps app1,app2 để gán app cho phim mới (movie.json có "apps" thì dùng của movie.json).
Phim chưa gán app nào sẽ ẩn ở mọi app. Mã app phải được tạo trước trên trang admin.

Thêm --dry-run để chỉ xem danh sách sẽ upload, không gửi gì lên server.
Chạy lại bao nhiêu lần cũng được.
"""
import argparse
import json
import mimetypes
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from pathlib import Path

VIDEO_EXT = {".mp4", ".m4v", ".webm", ".mov"}
IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp"}
POSTER_NAMES = ("poster", "cover", "bia")
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
SUB_EXT = {".srt", ".vtt"}
# mã ISO 639-1: dùng để nhận mã ngôn ngữ khi tên file ngăn bằng "_", "-" hoặc khoảng trắng (vd "ep_01_en.srt")
ISO639_1 = set("""aa ab af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz
ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv
ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn
no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg
th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu fil""".split())
LANG_RE = r"[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}"


def last_number(name: str):
    m = re.findall(r"\d+", Path(name).stem)
    return int(m[-1]) if m else None


def natural_key(name: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", name)]


def plain(s) -> str:
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return s.replace("đ", "d").replace("Đ", "d").lower().strip()


def norm_lang(v):
    """'vi-vn' -> 'vi-VN', 'zh_hans' -> 'zh-Hans'. Sai dạng -> None (giống server)."""
    s = str(v or "").strip().replace("_", "-")
    if not re.fullmatch(r"[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}", s):
        return None
    out = []
    for i, p in enumerate(s.split("-")):
        out.append(p.lower() if i == 0 else p[0].upper() + p[1:].lower() if len(p) == 4 else p.upper() if len(p) <= 3 else p)
    return "-".join(out)


def split_lang(stem: str):
    """'Tap 01.vi-VN' -> ('vi-VN', 'Tap 01'); 'ep_01_en' -> ('en', 'ep_01'). Không có -> None."""
    m = re.fullmatch(rf"(.*\d.*)\.({LANG_RE})", stem)
    if m and norm_lang(m.group(2)):
        return norm_lang(m.group(2)), m.group(1)
    m = re.fullmatch(rf"(.*\d.*?)[\s._-]+({LANG_RE})", stem)
    if m and norm_lang(m.group(2)) and norm_lang(m.group(2)).split("-")[0] in ISO639_1:
        return norm_lang(m.group(2)), m.group(1)
    return None


def scan_subtitles(mdir: Path):
    """Trả về ({số tập: {lang: {'srt': Path, 'vtt': Path}}}, [file không nhận ra])."""
    found, unmatched = {}, []
    cands = [(p, None) for p in mdir.iterdir() if p.is_file() and p.suffix.lower() in SUB_EXT]
    for d in mdir.iterdir():
        if d.is_dir() and not d.name.startswith(".") and norm_lang(d.name):
            cands += [(p, norm_lang(d.name)) for p in d.iterdir() if p.is_file() and p.suffix.lower() in SUB_EXT]
    for p, folder_lang in cands:
        if p.name.startswith("."):
            continue
        lang, base = folder_lang, p.stem
        sl = split_lang(p.stem)
        if folder_lang is None and sl:
            lang, base = sl
        elif folder_lang and sl and sl[0] == folder_lang:
            base = sl[1]
        ep = last_number(base + ".x") if lang else None
        if not lang or ep is None or ep < 1:
            unmatched.append(p)
            continue
        slot = found.setdefault(ep, {}).setdefault(lang, {"srt": None, "vtt": None})
        ext = p.suffix.lower()[1:]
        if slot[ext] is None or len(p.name) < len(slot[ext].name):
            slot[ext] = p
    return found, unmatched


def file_tuple(path: Path):
    mime = {".srt": "application/x-subrip", ".vtt": "text/vtt"}.get(path.suffix.lower()) \
        or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return (path.name, open(path, "rb"), mime)


def probe_duration(path: Path):
    if not HAS_FFMPEG:
        return None
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=60,
        ).stdout.strip()
        return round(float(out)) if out else None
    except Exception:  # noqa: BLE001
        return None


def sub_text(m):
    return ", ".join(f"{k} {'+'.join(x for x in ('srt', 'vtt') if v[x])}" for k, v in sorted((m or {}).items())) or "-"


def scan_folder(mdir: Path):
    """Trả về (danh sách tập, file không có số, file trùng số, poster)."""
    files = [p for p in mdir.iterdir() if p.is_file() and not p.name.startswith(".")]
    videos = [p for p in files if p.suffix.lower() in VIDEO_EXT]
    eps, no_number, dups = {}, [], []
    # trùng số tập: giữ file tên ngắn nhất (thường là bản gốc, không phải "... (copy)")
    for v in sorted(videos, key=lambda p: (len(p.name), natural_key(p.name))):
        n = last_number(v.name)
        if n is None or n < 1:
            no_number.append(v)
        elif n in eps:
            dups.append(v)
        else:
            eps[n] = {"ep": n, "video": v}
    poster = next((mdir / f"{n}{e}" for n in POSTER_NAMES for e in IMAGE_EXT if (mdir / f"{n}{e}").exists()), None)
    return [eps[k] for k in sorted(eps)], no_number, dups, poster


def request_with_retry(session, method, url, retries=3, files_factory=None, **kwargs):
    """Gửi request, tự thử lại khi lỗi mạng hoặc HTTP 5xx.
    files_factory: hàm trả về dict files (mở lại file ở mỗi lần thử)."""
    for attempt in range(1, retries + 1):
        files = files_factory() if files_factory else None
        try:
            r = session.request(method, url, timeout=600, files=files, **kwargs)
            if r.status_code >= 500 and attempt < retries:
                raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
            return r
        except Exception as e:  # noqa: BLE001
            if attempt == retries:
                raise
            print(f"    lỗi ({e}), thử lại {attempt}/{retries - 1} ...")
            time.sleep(2 * attempt)
        finally:
            for f in (files or {}).values():
                f[1].close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", help="URL API, vd https://apidrama.amzshortdrama.lol")
    ap.add_argument("--token", help="ADMIN_TOKEN")
    ap.add_argument("--root", required=True, help="Thư mục chứa các thư mục phim")
    ap.add_argument("--apps", default="", help="Mã app gán cho phim mới, vd app1,app2")
    ap.add_argument("--dry-run", action="store_true", help="Chỉ in danh sách sẽ upload, không gửi lên server")
    args = ap.parse_args()

    root = Path(args.root).expanduser().resolve()
    if not root.is_dir():
        sys.exit(f"Không tìm thấy thư mục {root}")
    movie_dirs = sorted((p for p in root.iterdir() if p.is_dir() and not p.name.startswith(".")),
                        key=lambda p: natural_key(p.name))
    if not HAS_FFMPEG:
        print("(Không thấy ffmpeg: sẽ không tự lấy thời lượng. Cài: brew install ffmpeg)")

    def print_notes(no_number, dups, sub_bad=()):
        if sub_bad:
            print(f"  ! Bỏ qua phụ đề (không nhận ra số tập/mã ngôn ngữ, đặt tên kiểu Tap 01.vi-VN.srt): {', '.join(p.name for p in sub_bad)}")
        if no_number:
            print(f"  ! Bỏ qua (không có số tập trong tên): {', '.join(p.name for p in no_number)}")
        if dups:
            print(f"  ! Bỏ qua (trùng số tập với file khác): {', '.join(p.name for p in dups)}")

    # ---- dry run: chỉ xem kế hoạch
    if args.dry_run:
        for mdir in movie_dirs:
            eps, no_number, dups, poster = scan_folder(mdir)
            subs, sub_bad = scan_subtitles(mdir)
            print(f"\n== {mdir.name}  ({len(eps)} tập)" + (f"  poster: {poster.name}" if poster else ""))
            for e in eps:
                print(f"  Tập {e['ep']:>3}  {e['video'].name:<30} | phụ đề: {sub_text(subs.get(e['ep']))}")
            for n in sorted(set(subs) - {e["ep"] for e in eps}):
                print(f"  Tập {n:>3}  {'(chỉ có phụ đề)':<30} | phụ đề: {sub_text(subs[n])}")
            print_notes(no_number, dups, sub_bad)
        return

    if not args.api or not args.token:
        sys.exit("Cần --api và --token (hoặc dùng --dry-run để xem trước)")
    try:
        import requests
    except ImportError:
        sys.exit("Thiếu thư viện requests. Chạy: pip install requests")

    api = args.api.rstrip("/")
    s = requests.Session()
    s.headers["authorization"] = f"Bearer {args.token}"
    r = s.get(f"{api}/api/admin/ping", timeout=30)
    if r.status_code != 200:
        sys.exit(f"Token không hợp lệ hoặc API sai: HTTP {r.status_code} {r.text[:200]}")

    # danh sách phim trên server (đọc mới, không qua cache vì có token admin)
    server_movies = s.get(f"{api}/api/movies/index", timeout=30).json().get("movies", [])
    by_title = {plain(m["title"]): m["id"] for m in server_movies}

    total_ok = total_skip = total_fail = total_subs = 0

    for mdir in movie_dirs:
        title = mdir.name
        print(f"\n== {title}")
        eps, no_number, dups, poster = scan_folder(mdir)
        subs, sub_bad = scan_subtitles(mdir)
        print_notes(no_number, dups, sub_bad)

        # 1) phim: tìm theo tên thư mục, chưa có thì tạo
        movie_id = by_title.get(plain(title))
        if movie_id:
            detail = s.get(f"{api}/api/movies/{movie_id}", timeout=30).json()
            server_eps = {e["ep_number"]: e for e in detail["episodes"]}
            has_video = {n for n, e in server_eps.items() if e.get("video_url")}
            print(f"  = Phim đã có id={movie_id}, {len(has_video)} tập có video trên server")
        else:
            info = json.loads((mdir / "movie.json").read_text("utf-8")) if (mdir / "movie.json").exists() else {}
            tags = info.get("tags") or []
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",")]
            data = {"title": title, "description": info.get("description") or "",
                    "tags": json.dumps([t for t in tags if t], ensure_ascii=False)}
            apps = info.get("apps") or args.apps
            data["apps"] = ",".join(apps) if isinstance(apps, list) else apps
            r = request_with_retry(
                s, "POST", f"{api}/api/admin/movies", data=data,
                files_factory=(lambda p=poster: {"poster": file_tuple(p)} if p else None),
            )
            if r.status_code != 201:
                print(f"  ✗ Không tạo được phim: {r.status_code} {r.text[:200]}")
                total_fail += 1
                continue
            movie_id = r.json()["movie"]["id"]
            by_title[plain(title)] = movie_id
            has_video, server_eps = set(), {}
            print(f"  + Tạo phim id={movie_id}")

        # 2) upload tập còn thiếu video
        for e in eps:
            n, v = e["ep"], e["video"]
            if n in has_video:
                total_skip += 1
                continue
            duration = probe_duration(v)
            data = {"duration": str(duration)} if duration is not None else {}

            def factory(v=v):
                return {"video": file_tuple(v)}

            size_mb = v.stat().st_size / 1024 / 1024
            t0 = time.time()
            try:
                r = request_with_retry(
                    s, "PUT", f"{api}/api/admin/movies/{movie_id}/episodes/{n}",
                    data=data, files_factory=factory,
                )
            except Exception as ex:  # noqa: BLE001
                print(f"  ✗ Tập {n}: {ex}")
                total_fail += 1
                continue
            if r.status_code in (200, 201):
                total_ok += 1
                server_eps[n] = r.json()["episode"]
                print(f"  ✓ Tập {n:>3}  {size_mb:6.1f} MB  {time.time() - t0:5.1f}s  {v.name}")
            else:
                total_fail += 1
                print(f"  ✗ Tập {n}: HTTP {r.status_code} {r.text[:200]}")

        # 3) phụ đề còn thiếu (ngôn ngữ chưa có, hoặc thiếu srt/vtt)
        for n in sorted(subs):
            ep = server_eps.get(n)
            if not ep:
                print(f"  ! Tập {n}: chưa có trên server và không có video, bỏ qua phụ đề")
                continue
            on_server = {x["language"]: x for x in ep.get("subtitles") or []}
            for lang, f in sorted(subs[n].items()):
                ss = on_server.get(lang) or {}
                up = {k: f[k] for k in ("srt", "vtt") if f[k] and not ss.get(k)}
                if not up:
                    continue

                def sub_factory(up=up):
                    return {k: file_tuple(path) for k, path in up.items()}

                try:
                    r = request_with_retry(s, "PUT", f"{api}/api/admin/episodes/{ep['id']}/subtitles/{lang}",
                                           files_factory=sub_factory)
                except Exception as ex:  # noqa: BLE001
                    print(f"  ✗ Tập {n} phụ đề {lang}: {ex}")
                    total_fail += 1
                    continue
                if r.status_code in (200, 201):
                    total_subs += 1
                    print(f"  ✓ Tập {n:>3}  phụ đề {lang} ({'+'.join(up)})")
                else:
                    total_fail += 1
                    print(f"  ✗ Tập {n} phụ đề {lang}: HTTP {r.status_code} {r.text[:200]}")

    print(f"\nXong. Tập upload: {total_ok}, phụ đề upload: {total_subs}, bỏ qua (đã có): {total_skip}, lỗi: {total_fail}")
    if total_fail:
        print("Chạy lại lệnh để upload tiếp các tập lỗi.")


if __name__ == "__main__":
    main()
