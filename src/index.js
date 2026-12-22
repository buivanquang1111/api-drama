/**
 * api-drama — Cloudflare Worker
 *
 * Phim liên kết từ Server Drama Boy Love: D1 ở đây chỉ lưu key có tiền tố "bl:", file vẫn nằm trong
 * bucket của Boy Love (không copy). Server này không xoá/ghi đè được các file đó.
 * Public (app gọi):
 *   GET  /api/movies?page=1&limit=20     danh sách phim (kèm số tập); thêm &tag=Ngôn%20tình để lọc theo tag
 *   GET  /api/movies/index               toàn bộ phim, chỉ trường gọn + tập đầu tiên (để app tải 1 lần rồi search trên máy), cache 5 phút
 *   GET  /api/search?q=ten+phim          tìm phim theo tên / tag (không phân biệt dấu, hoa thường), cache 60 giây
 *   GET  /api/movies/:id                 chi tiết phim + danh sách tập (mỗi tập có subtitles), cache 60 giây
 *   GET  /api/episodes/:id               chi tiết 1 tập (có subtitles), cache 60 giây
 *
 * Mọi API public bắt buộc có ?app=<mã app> (nằm trong đường dẫn đã mã hoá), chỉ trả phim được gán cho app đó.
 * Request có ADMIN_TOKEN mà không gửi app thì xem được tất cả.
 *
 * Admin (header Authorization: Bearer <ADMIN_TOKEN>):
 *   GET    /api/admin/apps                         danh sách app + số phim
 *   POST   /api/admin/apps                         thêm app (multipart: code, name)
 *   DELETE /api/admin/apps/:code                   xoá app (gỡ mã app khỏi mọi phim)
 *   POST   /api/admin/movies/apps                  gán/gỡ hàng loạt (multipart: movie_ids, add | remove)
 *   POST   /api/admin/movies/horizontal            đánh dấu phim ngang/dọc hàng loạt (multipart: movie_ids, is_horizontal = 1 | 0)
 *   POST   /api/admin/apps/:code/rank              thứ hạng trending của 1 phim trong app (multipart: movie_id, rank; rank trống = bỏ xếp)
 *
 * Danh sách phim (index, list) trả theo thứ hạng trending của app (số nhỏ trước, JSON có index_sort),
 * phim chưa xếp hạng nằm sau, theo id giảm dần. /api/search vẫn theo độ khớp, đồng hạng thì theo thứ hạng.
 *   GET    /api/admin/ping                         kiểm tra token
 *   POST   /api/admin/movies                       tạo phim (multipart: title, tags, description, poster)
 *                                                   tags: "Ngôn tình, Tổng tài" hoặc JSON ["Ngôn tình","Tổng tài"]
 *   PATCH  /api/admin/movies/:id                   sửa phim (multipart, field nào gửi thì sửa field đó)
 *   DELETE /api/admin/movies/:id                   xoá phim + toàn bộ tập + file trên R2
 *   POST   /api/admin/movies/:id/episodes          thêm tập (multipart: ep_number, duration, video)
 *   PUT    /api/admin/movies/:id/episodes/:ep      tạo hoặc cập nhật tập số :ep (dùng khi upload theo thư mục)
 *   PATCH  /api/admin/episodes/:id                 sửa tập
 *   DELETE /api/admin/episodes/:id                 xoá tập + file trên R2
 *   PUT    /api/admin/episodes/:id/subtitles/:lang thêm/thay phụ đề 1 ngôn ngữ (multipart: srt, vtt, display_name, type)
 *                                                   lang dạng vi-VN, en-US, th-TH... ; gửi srt và/hoặc vtt
 *   DELETE /api/admin/episodes/:id/subtitles/:lang xoá phụ đề 1 ngôn ngữ (+ file trên R2)
 *   POST   /api/admin/import/boylove/:id           nhập (hoặc đồng bộ lại) phim id bên Boy Love, không copy file
 *   GET    /api/admin/import/source/:code          phim đã nhập từ nguồn JSON ngoài (ext_id, số tập)
 *   POST   /api/admin/import/source/:code          ghi 1 phần phim từ nguồn ngoài (JSON, xem saveFromSource), dùng bởi scripts/import_source.py
 *
 * Bảo mật app (giống livescore) — app gửi qua Dio interceptor:
 *   GET /x/<token>                                  token = AES-GCM("<path thật>?<query>|<timestamp>"), base64url
 *   header X-Auth                                   AES-GCM("<timestamp>|<HMAC-SHA256(timestamp)>"), base64
 *   Secret: APP_ENC_KEY (hex), APP_HMAC_SECRET.  Biến REQUIRE_APP_AUTH = "true" => chặn gọi thẳng /api/... (trừ admin có ADMIN_TOKEN)
 *   Sau khi giải mã, request chạy như gọi thẳng đường dẫn thật => dùng chung cache với đường dẫn thật.
 *
 * Media (dùng khi chưa gắn custom domain cho R2):
 *   GET/HEAD /media/<key>                          phát file từ R2, hỗ trợ Range (tua video)
 */

// Key bắt đầu bằng "bl:" = file thuộc bucket của Boy Love; key là link https:// = file của nguồn JSON ngoài.
// Cả hai đều không nằm trên R2 của server này.
const EXT_PREFIX = "bl:";
const isLink = (key) => /^https?:\/\//i.test(String(key || ""));
const isExternal = (key) => String(key || "").startsWith(EXT_PREFIX) || isLink(key);
const isOwn = (key) => !!key && !isExternal(key);

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,range,x-auth",
  "access-control-expose-headers": "content-length,content-range,accept-ranges,etag",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    try {
      const res = await route(request, env, ctx);
      return withCors(res);
    } catch (err) {
      if (err instanceof HttpError) {
        return withCors(json({ error: err.message }, err.status));
      }
      console.error(err);
      return withCors(json({ error: "Internal error" }, 500));
    }
  },
};

// ---------------------------------------------------------------- router

async function route(request, env, ctx) {
  let url = new URL(request.url);
  let path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  let m;

  // App gọi qua /x/<token>: giải mã ra đường dẫn thật + kiểm tra X-Auth, rồi xử lý như gọi thẳng.
  // url được thay bằng URL thật => cached() dùng URL thật làm khoá => mọi token dùng chung 1 bản cache.
  let appAuthed = false;
  if (path.startsWith("/x/")) {
    if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
    url = await decodeAppRequest(request, env, url, path.slice(3));
    path = url.pathname.replace(/\/+$/, "") || "/";
    appAuthed = true;
  }

  // Media
  if (path.startsWith("/media/") && (method === "GET" || method === "HEAD")) {
    return serveMedia(request, env, decodeURIComponent(path.slice("/media/".length)));
  }

  // Admin (có ADMIN_TOKEN) luôn đọc dữ liệu mới, không qua cache — tránh tạo trùng phim khi upload
  const fresh = await hasAdminToken(request, env);

  // Bật REQUIRE_APP_AUTH = "true": API public chỉ nhận request đã qua /x/ + X-Auth (hoặc admin có token)
  if (path.startsWith("/api/") && !path.startsWith("/api/admin/") && !appAuthed && !fresh &&
      String(env.REQUIRE_APP_AUTH || "").toLowerCase() === "true") {
    throw new HttpError(403, "Forbidden");
  }

  // Public API (khoá cache là URL thật, gồm cả ?app= => mỗi app cache riêng)
  if (method === "GET" && path === "/api/movies") return listMovies(url, env, fresh);
  if (method === "GET" && path === "/api/movies/index") return fresh ? movieIndex(url, env, true) : cached(url, ctx, 300, () => movieIndex(url, env));
  if (method === "GET" && path === "/api/search") return fresh ? searchMovies(url, env, true) : cached(url, ctx, 60, () => searchMovies(url, env));
  if (method === "GET" && (m = path.match(/^\/api\/movies\/(\d+)$/))) {
    const id = Number(m[1]);
    return fresh ? getMovie(id, url, env, true) : cached(url, ctx, 60, () => getMovie(id, url, env));
  }
  if (method === "GET" && (m = path.match(/^\/api\/episodes\/(\d+)$/))) {
    const id = Number(m[1]);
    return fresh ? getEpisode(id, url, env, true) : cached(url, ctx, 60, () => getEpisode(id, url, env));
  }

  // Admin API
  if (path.startsWith("/api/admin/")) {
    await requireAdmin(request, env);
    if (method === "GET" && path === "/api/admin/ping") return json({ ok: true });
    if (method === "POST" && path === "/api/admin/movies") return createMovie(request, url, env);
    if (path === "/api/admin/apps") {
      if (method === "GET") return listApps(env);
      if (method === "POST") return createApp(request, env);
    }
    if (method === "DELETE" && (m = path.match(/^\/api\/admin\/apps\/([a-z0-9_-]+)$/))) return deleteApp(m[1], env);
    if (method === "POST" && path === "/api/admin/movies/apps") return assignApps(request, env);
    if (method === "POST" && path === "/api/admin/movies/horizontal") return setHorizontal(request, env);
    if (method === "POST" && (m = path.match(/^\/api\/admin\/apps\/([a-z0-9_-]+)\/rank$/))) return setRank(m[1], request, env);
    if (method === "POST" && (m = path.match(/^\/api\/admin\/import\/boylove\/(\d+)$/))) {
      return importFromBoyLove(Number(m[1]), request, env);
    }
    if ((m = path.match(/^\/api\/admin\/import\/source\/([a-z0-9_-]+)$/))) {
      if (method === "GET") return listFromSource(m[1], env);
      if (method === "POST") return saveFromSource(m[1], request, env);
    }
    if ((m = path.match(/^\/api\/admin\/movies\/(\d+)$/))) {
      if (method === "PATCH") return updateMovie(Number(m[1]), request, url, env);
      if (method === "DELETE") return deleteMovie(Number(m[1]), env);
    }
    if (method === "POST" && (m = path.match(/^\/api\/admin\/movies\/(\d+)\/episodes$/))) {
      return createEpisode(Number(m[1]), request, url, env);
    }
    if (method === "PUT" && (m = path.match(/^\/api\/admin\/movies\/(\d+)\/episodes\/(\d+)$/))) {
      return upsertEpisode(Number(m[1]), Number(m[2]), request, url, env);
    }
    if ((m = path.match(/^\/api\/admin\/episodes\/(\d+)$/))) {
      if (method === "PATCH") return updateEpisode(Number(m[1]), request, url, env);
      if (method === "DELETE") return deleteEpisode(Number(m[1]), env);
    }
    if ((m = path.match(/^\/api\/admin\/episodes\/(\d+)\/subtitles\/([A-Za-z0-9-]+)$/))) {
      if (method === "PUT") return putSubtitle(Number(m[1]), m[2], request, url, env);
      if (method === "DELETE") return deleteSubtitle(Number(m[1]), m[2], url, env);
    }
  }

  if (path === "/" ) return json({ name: "api-drama", admin: "/admin/" });
  throw new HttpError(404, "Not found");
}

// ---------------------------------------------------------------- public

async function listMovies(url, env, admin = false) {
  const limit = clampInt(url.searchParams.get("limit"), 1, 100, 20);
  const page = clampInt(url.searchParams.get("page"), 1, 100000, 1);
  const offset = (page - 1) * limit;

  const tag = str(url.searchParams.get("tag"));
  const app = await requestApp(url, env, admin);
  // lọc theo app và tag: so khớp đúng 1 phần tử trong mảng JSON
  const conds = [], params = [];
  for (const [column, value] of [["apps", app], ["tags", tag]]) {
    if (!value) continue;
    params.push(value);
    conds.push(`EXISTS (SELECT 1 FROM json_each(movies.${column}) WHERE value = ?${params.length})`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const n = params.length;
  // có app: xếp theo thứ hạng trending của app đó (?1 luôn là app), chưa xếp hạng thì sau, rồi id giảm dần
  const list = env.DB.prepare(
    `SELECT movies.*${app ? ", r.rank AS index_sort" : ""} FROM movies
       ${app ? "LEFT JOIN app_rank r ON r.movie_id = movies.id AND r.app = ?1" : ""}
       ${where}
      ORDER BY ${app ? "r.rank IS NULL, r.rank ASC, " : ""}movies.id DESC LIMIT ?${n + 1} OFFSET ?${n + 2}`
  ).bind(...params, limit, offset);
  const count = env.DB.prepare(`SELECT COUNT(*) AS total FROM movies ${where}`);
  const [{ results }, totalRow] = await Promise.all([list.all(), (n ? count.bind(...params) : count).first()]);

  const base = mediaBase(url, env);
  return json({
    page,
    limit,
    tag: tag || undefined,
    total: totalRow.total,
    movies: results.map((r) => movieDto(r, base, admin)),
  });
}

async function getMovie(id, url, env, admin = false) {
  const app = await requestApp(url, env, admin);
  const movie = await env.DB.prepare("SELECT * FROM movies WHERE id = ?1").bind(id).first();
  if (!movie || !inApp(movie, app)) throw new HttpError(404, "Movie not found");
  const { results } = await env.DB.prepare(
    "SELECT * FROM episodes WHERE movie_id = ?1 ORDER BY ep_number ASC"
  ).bind(id).all();

  const rank = app
    ? await env.DB.prepare("SELECT rank FROM app_rank WHERE app = ?1 AND movie_id = ?2").bind(app, id).first()
    : null;
  const base = mediaBase(url, env);
  return json({
    movie: { ...movieDto(movie, base, admin), episode_count: results.length, ...(app ? { index_sort: rank?.rank ?? null } : {}) },
    episodes: results.map((e) => episodeDto(e, base)),
  });
}

/**
 * Toàn bộ phim, chỉ trường cần cho danh sách + search trên máy.
 * Kèm first_episode = tập có số nhỏ nhất đã có video (null nếu phim chưa có tập nào có video).
 */
async function movieIndex(url, env, admin = false) {
  const app = await requestApp(url, env, admin);
  const query = env.DB.prepare(
    `SELECT m.id, m.title, m.tags, m.description, m.poster_key, m.episode_count, m.is_horizontal,
            e.id AS ep_id, e.ep_number, e.video_key, e.duration${app ? ", rk.rank AS index_sort" : ""}
       FROM movies m
       ${app ? "LEFT JOIN app_rank rk ON rk.movie_id = m.id AND rk.app = ?1" : ""}
       LEFT JOIN episodes e ON e.id = (
         SELECT id FROM episodes
          WHERE movie_id = m.id AND video_key IS NOT NULL
          ORDER BY ep_number ASC LIMIT 1)
      ${app ? "WHERE EXISTS (SELECT 1 FROM json_each(m.apps) WHERE value = ?1)" : ""}
      ORDER BY ${app ? "rk.rank IS NULL, rk.rank ASC, " : ""}m.id DESC`
  );
  const { results } = await (app ? query.bind(app) : query).all();
  const base = mediaBase(url, env);
  return json({
    total: results.length,
    movies: results.map((r) => ({
      id: r.id,
      title: r.title,
      tags: parseTags(r.tags),
      description: r.description,
      poster: keyToUrl(r.poster_key, base),
      episode_count: r.episode_count,
      is_horizontal: !!r.is_horizontal,
      ...(app ? { index_sort: r.index_sort ?? null } : {}),
      first_episode: r.ep_id
        ? {
            id: r.ep_id,
            ep_number: r.ep_number,
            video_url: keyToUrl(r.video_key, base),
            duration: r.duration,
          }
        : null,
    })),
  });
}

/**
 * Tìm phim theo tên/tag. Không phân biệt dấu và hoa thường:
 * "tinh yeu" khớp "Tình Yêu". Mọi từ trong q đều phải xuất hiện.
 * Số phim nhỏ (vài trăm) nên lọc trong Worker; D1 chỉ đọc 1 dòng / phim.
 */
async function searchMovies(url, env, admin = false) {
  const app = await requestApp(url, env, admin);
  const q = normalizeText(url.searchParams.get("q"));
  const limit = clampInt(url.searchParams.get("limit"), 1, 50, 20);
  if (q.length < 1) return json({ q: "", total: 0, movies: [] });
  const words = q.split(" ");

  const { results } = await env.DB.prepare(
    "SELECT id, title, tags, description, poster_key, episode_count, is_horizontal, created_at, apps FROM movies"
  ).all();

  const scored = [];
  for (const r of results) {
    if (!inApp(r, app)) continue;
    const t = normalizeText(r.title);
    const hay = `${t} ${normalizeText(parseTags(r.tags).join(" "))}`;
    if (!words.every((w) => hay.includes(w))) continue;
    const score = t === q ? 0 : t.startsWith(q) ? 1 : t.includes(q) ? 2 : 3;
    scored.push({ r, score });
  }
  // đồng độ khớp thì theo thứ hạng trending của app (chưa xếp hạng sau), rồi id giảm dần
  const ranks = new Map();
  if (app) {
    const rows = await env.DB.prepare("SELECT movie_id, rank FROM app_rank WHERE app = ?1").bind(app).all();
    for (const x of rows.results) ranks.set(x.movie_id, x.rank);
  }
  const rk = (r) => ranks.get(r.id) ?? 1e9;
  scored.sort((a, b) => a.score - b.score || rk(a.r) - rk(b.r) || b.r.id - a.r.id);

  const base = mediaBase(url, env);
  return json({
    q: url.searchParams.get("q"),
    total: scored.length,
    movies: scored.slice(0, limit).map(({ r }) =>
      movieDto(app ? { ...r, index_sort: ranks.get(r.id) ?? null } : r, base)),
  });
}

/** Bỏ dấu tiếng Việt, về chữ thường, gộp khoảng trắng. */
function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Cache response ở edge (Cache API). Chỉ có tác dụng khi Worker chạy trên custom domain
 * (vd api.tenmien.com); trên *.workers.dev cache bị bỏ qua nhưng API vẫn chạy bình thường.
 * Header cache-control giúp HTTP client của app (OkHttp, Dio...) cũng cache được.
 */
async function cached(url, ctx, ttl, build) {
  const key = new Request(url.toString(), { method: "GET" });
  let cache = null;
  try { cache = caches.default; } catch {}
  if (cache) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) return hit;
  }
  const res = await build();
  res.headers.set("cache-control", `public, max-age=${ttl}`);
  if (cache && res.status === 200) ctx.waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return res;
}

/** Cập nhật lại số tập của phim sau khi thêm/xoá tập. */
async function refreshEpisodeCount(env, movieId) {
  await env.DB.prepare(
    "UPDATE movies SET episode_count = (SELECT COUNT(*) FROM episodes WHERE movie_id = ?1) WHERE id = ?1"
  ).bind(movieId).run();
}

async function getEpisode(id, url, env, admin = false) {
  const app = await requestApp(url, env, admin);
  const ep = await env.DB.prepare(
    "SELECT e.*, m.apps FROM episodes e JOIN movies m ON m.id = e.movie_id WHERE e.id = ?1"
  ).bind(id).first();
  if (!ep || !inApp(ep, app)) throw new HttpError(404, "Episode not found");
  return json({ episode: episodeDto(ep, mediaBase(url, env)) });
}

// ---------------------------------------------------------------- admin: movies

async function createMovie(request, url, env) {
  const form = await request.formData();
  const title = str(form.get("title"));
  if (!title) throw new HttpError(400, "title is required");

  const row = await env.DB.prepare(
    "INSERT INTO movies (title, tags, description, apps) VALUES (?1, ?2, ?3, ?4) RETURNING *"
  ).bind(title, JSON.stringify(readTags(form.get("tags"))), str(form.get("description")),
    JSON.stringify(await readApps(env, form.get("apps")))).first();

  const poster = fileOrNull(form.get("poster"));
  if (poster) {
    const key = await putFile(env, `movies/${row.id}/poster`, poster);
    await env.DB.prepare("UPDATE movies SET poster_key = ?1 WHERE id = ?2").bind(key, row.id).run();
    row.poster_key = key;
  }
  return json({ movie: movieDto(row, mediaBase(url, env)) }, 201);
}

async function updateMovie(id, request, url, env) {
  const movie = await env.DB.prepare("SELECT * FROM movies WHERE id = ?1").bind(id).first();
  if (!movie) throw new HttpError(404, "Movie not found");
  const form = await request.formData();

  const next = {
    title: form.has("title") ? str(form.get("title")) : movie.title,
    tags: form.has("tags") ? JSON.stringify(readTags(form.get("tags"))) : movie.tags,
    description: form.has("description") ? str(form.get("description")) : movie.description,
    poster_key: movie.poster_key,
    apps: form.has("apps") ? JSON.stringify(await readApps(env, form.get("apps"))) : movie.apps,
  };
  if (!next.title) throw new HttpError(400, "title cannot be empty");

  const poster = fileOrNull(form.get("poster"));
  if (poster) next.poster_key = await putFile(env, `movies/${id}/poster`, poster);

  const row = await env.DB.prepare(
    "UPDATE movies SET title=?1, tags=?2, description=?3, poster_key=?4, apps=?5 WHERE id=?6 RETURNING *"
  ).bind(next.title, next.tags, next.description, next.poster_key, next.apps, id).first();

  if (form.has("apps")) {   // gỡ app khỏi phim => bỏ luôn thứ hạng ở app đó
    await env.DB.prepare(
      "DELETE FROM app_rank WHERE movie_id = ?1 AND app NOT IN (SELECT value FROM json_each(?2))"
    ).bind(id, next.apps).run();
  }
  if (poster) await deleteKeys(env, [movie.poster_key]);
  return json({ movie: movieDto(row, mediaBase(url, env)) });
}

async function deleteMovie(id, env) {
  const movie = await env.DB.prepare("SELECT * FROM movies WHERE id = ?1").bind(id).first();
  if (!movie) throw new HttpError(404, "Movie not found");
  const { results } = await env.DB.prepare(
    "SELECT video_key, subtitles FROM episodes WHERE movie_id = ?1"
  ).bind(id).all();

  const keys = [movie.poster_key];
  for (const e of results) keys.push(e.video_key, ...subtitleKeys(e.subtitles));

  await env.DB.batch([
    env.DB.prepare("DELETE FROM app_rank WHERE movie_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM episodes WHERE movie_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM movies WHERE id = ?1").bind(id),
  ]);
  await deleteKeys(env, keys);
  return json({ deleted: true, episodes_deleted: results.length });
}

// ---------------------------------------------------------------- admin: episodes

async function createEpisode(movieId, request, url, env) {
  const movie = await env.DB.prepare("SELECT id FROM movies WHERE id = ?1").bind(movieId).first();
  if (!movie) throw new HttpError(404, "Movie not found");

  const form = await request.formData();
  const epNumber = intOrNull(form.get("ep_number"));
  if (!epNumber || epNumber < 1) throw new HttpError(400, "ep_number is required (>= 1)");
  const video = fileOrNull(form.get("video"));
  if (!video) throw new HttpError(400, "video file is required");

  const exists = await env.DB.prepare(
    "SELECT id, video_key FROM episodes WHERE movie_id = ?1 AND ep_number = ?2"
  ).bind(movieId, epNumber).first();
  if (exists && exists.video_key) throw new HttpError(409, `Episode ${epNumber} already exists (id ${exists.id}), use PATCH to replace`);
  if (exists) return saveEpisode(movieId, epNumber, form, url, env);   // tập đã có nhưng chưa có video => điền video

  const ep2 = String(epNumber).padStart(2, "0");
  const videoKey = await putFile(env, `movies/${movieId}/ep_${ep2}`, video);

  try {
    const row = await env.DB.prepare(
      `INSERT INTO episodes (movie_id, ep_number, video_key, duration)
       VALUES (?1, ?2, ?3, ?4) RETURNING *`
    ).bind(movieId, epNumber, videoKey, intOrNull(form.get("duration"))).first();
    await refreshEpisodeCount(env, movieId);
    return json({ episode: episodeDto(row, mediaBase(url, env)) }, 201);
  } catch (err) {
    // Ghi DB lỗi thì dọn file vừa upload để không rác R2
    await deleteKeys(env, [videoKey]);
    throw err;
  }
}

/** PUT: tạo hoặc cập nhật tập theo (phim, số tập). Field nào gửi lên thì cập nhật field đó. */
async function upsertEpisode(movieId, epNumber, request, url, env) {
  if (epNumber < 1) throw new HttpError(400, "ep_number must be >= 1");
  const movie = await env.DB.prepare("SELECT id FROM movies WHERE id = ?1").bind(movieId).first();
  if (!movie) throw new HttpError(404, "Movie not found");
  return saveEpisode(movieId, epNumber, await request.formData(), url, env);
}

async function saveEpisode(movieId, epNumber, form, url, env) {
  const old = await env.DB.prepare(
    "SELECT * FROM episodes WHERE movie_id = ?1 AND ep_number = ?2"
  ).bind(movieId, epNumber).first();

  const ep2 = String(epNumber).padStart(2, "0");
  const video = fileOrNull(form.get("video"));
  const newVideoKey = video ? await putFile(env, `movies/${movieId}/ep_${ep2}`, video) : null;

  const pick = (field, parse, fallback) => (form.has(field) ? parse(form.get(field)) : fallback);
  const duration = pick("duration", intOrNull, old?.duration ?? null);
  const videoKey = newVideoKey || old?.video_key || null;

  let row;
  try {
    if (old) {
      row = await env.DB.prepare(
        "UPDATE episodes SET duration=?1, video_key=?2 WHERE id=?3 RETURNING *"
      ).bind(duration, videoKey, old.id).first();
    } else {
      row = await env.DB.prepare(
        `INSERT INTO episodes (movie_id, ep_number, video_key, duration)
         VALUES (?1, ?2, ?3, ?4) RETURNING *`
      ).bind(movieId, epNumber, videoKey, duration).first();
      await refreshEpisodeCount(env, movieId);
    }
  } catch (err) {
    await deleteKeys(env, [newVideoKey]);
    throw err;
  }
  // xoá file cũ đã bị thay
  await deleteKeys(env, [newVideoKey && old?.video_key]);
  return json({ episode: episodeDto(row, mediaBase(url, env)), created: !old }, old ? 200 : 201);
}

async function updateEpisode(id, request, url, env) {
  const ep = await env.DB.prepare("SELECT * FROM episodes WHERE id = ?1").bind(id).first();
  if (!ep) throw new HttpError(404, "Episode not found");
  const form = await request.formData();
  const ep2 = String(ep.ep_number).padStart(2, "0");

  const next = {
    ep_number: ep.ep_number,
    duration: form.has("duration") ? intOrNull(form.get("duration")) : ep.duration,
    video_key: ep.video_key,
  };

  // Đổi số tập (nếu gửi lên)
  if (form.has("ep_number")) {
    const n = intOrNull(form.get("ep_number"));
    if (!n || n < 1) throw new HttpError(400, "ep_number must be >= 1");
    if (n !== ep.ep_number) {
      const clash = await env.DB.prepare(
        "SELECT id FROM episodes WHERE movie_id = ?1 AND ep_number = ?2"
      ).bind(ep.movie_id, n).first();
      if (clash) throw new HttpError(409, `Episode ${n} already exists (id ${clash.id})`);
      next.ep_number = n;
    }
  }

  const oldKeys = [];
  const video = fileOrNull(form.get("video"));
  if (video) {
    next.video_key = await putFile(env, `movies/${ep.movie_id}/ep_${ep2}`, video);
    oldKeys.push(ep.video_key);
  }

  const row = await env.DB.prepare(
    "UPDATE episodes SET ep_number=?1, duration=?2, video_key=?3 WHERE id=?4 RETURNING *"
  ).bind(next.ep_number, next.duration, next.video_key, id).first();

  await deleteKeys(env, oldKeys);
  return json({ episode: episodeDto(row, mediaBase(url, env)) });
}

async function deleteEpisode(id, env) {
  const ep = await env.DB.prepare("SELECT * FROM episodes WHERE id = ?1").bind(id).first();
  if (!ep) throw new HttpError(404, "Episode not found");
  await env.DB.prepare("DELETE FROM episodes WHERE id = ?1").bind(id).run();
  await refreshEpisodeCount(env, ep.movie_id);
  await deleteKeys(env, [ep.video_key, ...subtitleKeys(ep.subtitles)]);
  return json({ deleted: true });
}

// ---------------------------------------------------------------- app: chọn phim hiển thị

const APP_CODE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Mã app của request. Thiếu hoặc không tồn tại => 400. Admin không gửi app => null (xem tất cả). */
async function requestApp(url, env, admin) {
  const code = str(url.searchParams.get("app"));
  if (!code) {
    if (admin) return null;
    throw new HttpError(400, "app is required");
  }
  const found = APP_CODE.test(code) && await env.DB.prepare("SELECT code FROM apps WHERE code = ?1").bind(code).first();
  if (!found) throw new HttpError(400, "Unknown app");
  return code;
}

/** app = null (admin) => luôn đúng. */
const inApp = (row, app) => !app || parseTags(row.apps).includes(app);

/** "app1, app2" hoặc JSON ["app1","app2"] => mảng mã app đã tồn tại. Có mã lạ => 400. */
async function readApps(env, v) {
  const list = readTags(v);
  if (!list.length) return [];
  const { results } = await env.DB.prepare("SELECT code FROM apps").all();
  const known = new Set(results.map((r) => r.code));
  const unknown = list.filter((c) => !known.has(c));
  if (unknown.length) throw new HttpError(400, `Chưa có app: ${unknown.join(", ")}`);
  return list;
}

/** Thêm / gỡ mã app cho nhiều phim, 1 câu lệnh cho mỗi mã. */
async function changeApps(env, movieIds, add, remove) {
  const ids = JSON.stringify(movieIds);
  const statements = [
    ...add.map((code) => env.DB.prepare(
      `UPDATE movies SET apps = (SELECT json_group_array(value) FROM
         (SELECT value FROM json_each(movies.apps) UNION SELECT ?1 ORDER BY value))
        WHERE id IN (SELECT value FROM json_each(?2))`).bind(code, ids)),
    ...remove.flatMap((code) => [
      env.DB.prepare(
        `UPDATE movies SET apps = (SELECT json_group_array(value) FROM json_each(movies.apps) WHERE value <> ?1)
          WHERE id IN (SELECT value FROM json_each(?2))`).bind(code, ids),
      env.DB.prepare(
        "DELETE FROM app_rank WHERE app = ?1 AND movie_id IN (SELECT value FROM json_each(?2))").bind(code, ids),
    ]),
  ];
  if (statements.length) await env.DB.batch(statements);
}

async function listApps(env) {
  const { results } = await env.DB.prepare(
    `SELECT a.code, a.name,
            (SELECT COUNT(*) FROM movies m WHERE EXISTS (SELECT 1 FROM json_each(m.apps) WHERE value = a.code)) AS movie_count
       FROM apps a ORDER BY a.code`
  ).all();
  return json({ apps: results });
}

async function createApp(request, env) {
  const form = await request.formData();
  const code = (str(form.get("code")) || "").toLowerCase();
  if (!APP_CODE.test(code)) throw new HttpError(400, "Mã app chỉ gồm a-z, 0-9, _ và -, tối đa 32 ký tự");
  const row = await env.DB.prepare(
    "INSERT INTO apps (code, name) VALUES (?1, ?2) ON CONFLICT (code) DO NOTHING RETURNING code, name"
  ).bind(code, str(form.get("name")) || code).first();
  if (!row) throw new HttpError(409, `App "${code}" đã có`);
  return json({ app: row }, 201);
}

async function deleteApp(code, env) {
  const found = await env.DB.prepare("SELECT code FROM apps WHERE code = ?1").bind(code).first();
  if (!found) throw new HttpError(404, "App not found");
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE movies SET apps = (SELECT json_group_array(value) FROM json_each(movies.apps) WHERE value <> ?1)
        WHERE EXISTS (SELECT 1 FROM json_each(movies.apps) WHERE value = ?1)`).bind(code),
    env.DB.prepare("DELETE FROM app_rank WHERE app = ?1").bind(code),
    env.DB.prepare("DELETE FROM apps WHERE code = ?1").bind(code),
  ]);
  return json({ deleted: true });
}

/** Đặt thứ hạng trending của 1 phim trong 1 app. rank trống = bỏ xếp hạng. Phim phải đã gán cho app. */
async function setRank(code, request, env) {
  const form = await request.formData();
  const id = Number(form.get("movie_id"));
  const raw = str(form.get("rank"));
  const app = await env.DB.prepare("SELECT code FROM apps WHERE code = ?1").bind(code).first();
  if (!app) throw new HttpError(404, "App not found");
  const movie = Number.isInteger(id) && id > 0
    ? await env.DB.prepare("SELECT id, apps FROM movies WHERE id = ?1").bind(id).first() : null;
  if (!movie) throw new HttpError(404, "Movie not found");
  if (!parseTags(movie.apps).includes(code)) throw new HttpError(400, `Phim chưa được gán cho app "${code}"`);

  if (raw === null) {
    await env.DB.prepare("DELETE FROM app_rank WHERE app = ?1 AND movie_id = ?2").bind(code, id).run();
    return json({ movie_id: id, app: code, index_sort: null });
  }
  const rank = Number(raw);
  if (!Number.isInteger(rank) || rank < 1 || rank > 100000) throw new HttpError(400, "Thứ hạng phải là số nguyên từ 1 trở lên");
  await env.DB.prepare(
    "INSERT INTO app_rank (app, movie_id, rank) VALUES (?1, ?2, ?3) ON CONFLICT (app, movie_id) DO UPDATE SET rank = excluded.rank"
  ).bind(code, id, rank).run();
  return json({ movie_id: id, app: code, index_sort: rank });
}

const readIds = (v) => String(v || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);

async function setHorizontal(request, env) {
  const form = await request.formData();
  const ids = readIds(form.get("movie_ids")), value = str(form.get("is_horizontal"));
  if (!ids.length || !["0", "1"].includes(value)) throw new HttpError(400, "Cần movie_ids và is_horizontal = 1 hoặc 0");
  await env.DB.prepare("UPDATE movies SET is_horizontal = ?1 WHERE id IN (SELECT value FROM json_each(?2))")
    .bind(Number(value), JSON.stringify(ids)).run();
  return json({ updated: ids.length });
}

async function assignApps(request, env) {
  const form = await request.formData();
  const ids = readIds(form.get("movie_ids"));
  const add = await readApps(env, form.get("add"));
  const remove = await readApps(env, form.get("remove"));
  if (!ids.length || (!add.length && !remove.length)) throw new HttpError(400, "Cần movie_ids và add hoặc remove");
  await changeApps(env, ids, add, remove);
  return json({ updated: ids.length });
}

// ---------------------------------------------------------------- admin: nhập phim từ Boy Love

/** Gọi API Boy Love lấy phim + tập (kèm token admin của Boy Love: vượt REQUIRE_APP_AUTH, không qua cache). */
async function fetchBoyLoveMovie(id, env) {
  const api = String(env.BOYLOVE_API || "").trim().replace(/\/+$/, "");
  if (!api || !env.BOYLOVE_ADMIN_TOKEN || !env.MEDIA_BASE_URL_BOYLOVE) {
    throw new HttpError(500, "Thiếu BOYLOVE_API / MEDIA_BASE_URL_BOYLOVE / BOYLOVE_ADMIN_TOKEN");
  }
  const res = await fetch(`${api}/api/movies/${id}`, {
    headers: { authorization: `Bearer ${env.BOYLOVE_ADMIN_TOKEN}` },
  });
  if (res.status === 404) throw new HttpError(404, `Boy Love không có phim id ${id}`);
  if (res.status === 403) throw new HttpError(502, "Boy Love từ chối (403): kiểm tra secret BOYLOVE_ADMIN_TOKEN");
  if (!res.ok) throw new HttpError(502, `Boy Love trả lỗi HTTP ${res.status}`);
  return res.json();
}

/** Link media của Boy Love => key "bl:movies/54/ep_01_xxx.mp4". */
function toExternalKey(link, root) {
  if (!link) return null;
  if (!link.startsWith(root)) {
    throw new HttpError(502, `Link "${link}" không bắt đầu bằng MEDIA_BASE_URL_BOYLOVE (${root})`);
  }
  return EXT_PREFIX + link.slice(root.length).split("/").map(decodeURIComponent).join("/");
}

/** Gộp phụ đề khi đồng bộ: file upload ở server này được giữ, phần liên kết lấy theo Boy Love. */
function mergeSubs(oldList, linked) {
  const byLang = new Map(linked.map((x) => [x.lang, x]));
  for (const o of oldList) {
    if (!isOwn(o.srt) && !isOwn(o.vtt)) continue;
    const l = byLang.get(o.lang);
    byLang.set(o.lang, {
      ...o,
      srt: isOwn(o.srt) ? o.srt : l?.srt || null,
      vtt: isOwn(o.vtt) ? o.vtt : l?.vtt || null,
    });
  }
  return sortSubs([...byLang.values()]);
}

/**
 * Nhập phim mới hoặc đồng bộ lại phim đã nhập. Chỉ ghi D1, không đụng R2.
 * Đồng bộ: giữ tên/tag/mô tả đã sửa ở đây và mọi file upload riêng ở đây.
 * Số câu lệnh D1 cố định (dùng json_each), phim nhiều tập không vượt giới hạn.
 */
async function importFromBoyLove(sourceId, request, env) {
  // apps (tuỳ chọn): gán khi nhập; đồng bộ lại thì cộng thêm, không gỡ app đã gán
  const hasForm = (request.headers.get("content-type") || "").includes("form");
  const apps = hasForm ? await readApps(env, (await request.formData()).get("apps")) : [];
  const data = await fetchBoyLoveMovie(sourceId, env);
  const root = normalizeBase(env.MEDIA_BASE_URL_BOYLOVE);
  const src = data.movie;

  // đổi hết link thành key trước khi ghi DB: sai cấu hình thì dừng, không để phim dở dang
  const poster = toExternalKey(src.poster, root);
  const incoming = data.episodes.map((e) => ({
    ep_number: e.ep_number,
    duration: e.duration,
    video_key: toExternalKey(e.video_url, root),
    subtitles: (e.subtitles || []).map((x) => ({
      lang: x.language,
      name: x.display_name,
      type: x.type,
      srt: toExternalKey(x.srt, root),
      vtt: toExternalKey(x.vtt, root),
    })),
  }));

  let movie = await env.DB.prepare("SELECT * FROM movies WHERE source = 'boylove' AND source_id = ?1")
    .bind(sourceId).first();
  const created = !movie;
  if (created) {
    movie = await env.DB.prepare(
      `INSERT INTO movies (title, tags, description, poster_key, source, source_id)
       VALUES (?1, ?2, ?3, ?4, 'boylove', ?5) RETURNING *`
    ).bind(src.title, JSON.stringify(src.tags || []), src.description ?? null, poster, sourceId).first();
  } else if (!isOwn(movie.poster_key)) {
    await env.DB.prepare("UPDATE movies SET poster_key = ?1 WHERE id = ?2").bind(poster, movie.id).run();
  }

  const { results: current } = await env.DB.prepare("SELECT * FROM episodes WHERE movie_id = ?1")
    .bind(movie.id).all();
  const byNumber = new Map(current.map((e) => [e.ep_number, e]));

  const rows = incoming.map((e) => {
    const old = byNumber.get(e.ep_number);
    const ownVideo = isOwn(old?.video_key);
    return {
      ep_number: e.ep_number,
      duration: ownVideo ? old.duration : e.duration,
      video_key: ownVideo ? old.video_key : e.video_key,
      subtitles: JSON.stringify(mergeSubs(parseSubs(old?.subtitles), e.subtitles)),
    };
  });

  // tập đã liên kết nhưng Boy Love không còn: xoá; nếu có file riêng ở đây thì giữ tập, chỉ bỏ phần liên kết
  const numbers = new Set(incoming.map((e) => e.ep_number));
  const removeIds = [];
  for (const old of current) {
    if (numbers.has(old.ep_number)) continue;
    const subs = parseSubs(old.subtitles);
    const keys = [old.video_key, ...subtitleKeys(old.subtitles)];
    if (!keys.some(isExternal)) continue;              // tập tự tạo ở server này
    if (!keys.some(isOwn)) { removeIds.push(old.id); continue; }
    rows.push({
      ep_number: old.ep_number,
      duration: old.duration,
      video_key: isOwn(old.video_key) ? old.video_key : null,
      subtitles: JSON.stringify(mergeSubs(subs, [])),
    });
  }

  if (apps.length) await changeApps(env, [movie.id], apps, []);

  await env.DB.batch([
    upsertEpisodes(env, movie.id, rows),
    env.DB.prepare("DELETE FROM episodes WHERE id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(removeIds)),
  ]);
  await refreshEpisodeCount(env, movie.id);

  return json({
    movie_id: movie.id,
    title: movie.title,
    created,
    episodes: incoming.length,
    added: incoming.filter((e) => !byNumber.has(e.ep_number)).length,
    removed: removeIds.length,
  }, created ? 201 : 200);
}

// ---------------------------------------------------------------- admin: nhập phim từ nguồn JSON ngoài

const SOURCE_CODE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function checkSource(code) {
  if (!SOURCE_CODE.test(code) || code === "boylove") throw new HttpError(400, "Mã nguồn không hợp lệ");
}

/** episode_count chỉ được cập nhật khi ghi xong mọi tập => 0 nghĩa là phim đang nhập dở. */
async function listFromSource(code, env) {
  checkSource(code);
  const { results } = await env.DB.prepare(
    "SELECT id, ext_id, episode_count FROM movies WHERE source = ?1"
  ).bind(code).all();
  return json({ movies: results });
}

/** Link https hợp lệ, hoặc null nếu trống. Sai dạng => 400. */
function readLink(v, field) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !isLink(v) || !URL.canParse(v) || v.length > 2000) {
    throw new HttpError(400, `${field} phải là link http(s)`);
  }
  return v;
}

/**
 * Ghi phim + 1 nhóm tập. Chỉ ghi D1, lưu nguyên link, không đụng R2.
 * Body: { ext_id, movie: {title, description, tags[], poster}, done, apps,
 *         episodes: [{ ep_number, duration, video, subtitles: [{language, display_name, type, srt, vtt}] }] }
 * Phim nhiều tập gửi làm nhiều lần; lần cuối done = true thì mới cập nhật số tập và gán app.
 * Nhập lại: giữ tên/tag/mô tả đã sửa ở đây và mọi file upload riêng ở đây. Tập nguồn không còn thì giữ nguyên, không xoá.
 */
async function saveFromSource(code, request, env) {
  checkSource(code);
  const body = await request.json().catch(() => null);
  const extId = str(body?.ext_id), title = str(body?.movie?.title);
  if (!extId || extId.length > 200 || !title || !Array.isArray(body.episodes)) {
    throw new HttpError(400, "Cần ext_id, movie.title và episodes");
  }

  // kiểm tra hết trước khi ghi: sai thì dừng, không để dữ liệu dở dang
  const apps = body.done ? await readApps(env, body.apps) : [];
  const poster = readLink(body.movie.poster, "poster");
  const tags = JSON.stringify(readTags(JSON.stringify(Array.isArray(body.movie.tags) ? body.movie.tags : [])));
  const incoming = body.episodes.map((e) => {
    if (!Number.isInteger(e?.ep_number) || e.ep_number < 1) throw new HttpError(400, "ep_number phải là số nguyên từ 1");
    const subs = new Map();
    for (const x of Array.isArray(e.subtitles) ? e.subtitles : []) {
      const lang = normalizeLang(x?.language);
      if (!lang || subs.has(lang)) continue;
      const srt = readLink(x.srt, "srt"), vtt = readLink(x.vtt, "vtt");
      if (srt || vtt) subs.set(lang, { lang, name: str(x.display_name) || langDisplayName(lang), type: normalizeSubType(x.type), srt, vtt });
    }
    const video = readLink(e.video, "video");
    if (!video) throw new HttpError(400, `Tập ${e.ep_number} thiếu video`);
    return { ep_number: e.ep_number, duration: Number.isInteger(e.duration) ? e.duration : null, video_key: video, subtitles: [...subs.values()] };
  });

  let movie = await env.DB.prepare("SELECT * FROM movies WHERE source = ?1 AND ext_id = ?2").bind(code, extId).first();
  const created = !movie;
  if (created) {
    movie = await env.DB.prepare(
      `INSERT INTO movies (title, tags, description, poster_key, source, ext_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING *`
    ).bind(title, tags, str(body.movie.description), poster, code, extId).first();
  } else if (poster && !isOwn(movie.poster_key) && movie.poster_key !== poster) {
    await env.DB.prepare("UPDATE movies SET poster_key = ?1 WHERE id = ?2").bind(poster, movie.id).run();
  }

  const { results: current } = await env.DB.prepare(
    `SELECT * FROM episodes WHERE movie_id = ?1 AND ep_number IN (SELECT value FROM json_each(?2))`
  ).bind(movie.id, JSON.stringify(incoming.map((e) => e.ep_number))).all();
  const byNumber = new Map(current.map((e) => [e.ep_number, e]));

  const rows = [];
  for (const e of incoming) {
    const old = byNumber.get(e.ep_number);
    const ownVideo = isOwn(old?.video_key);
    const row = {
      ep_number: e.ep_number,
      duration: ownVideo ? old.duration : e.duration,
      video_key: ownVideo ? old.video_key : e.video_key,
      subtitles: JSON.stringify(mergeSubs(parseSubs(old?.subtitles), e.subtitles)),
    };
    // không đổi gì thì không ghi, đỡ tốn hạn mức ghi D1
    if (old && old.duration === row.duration && old.video_key === row.video_key && old.subtitles === row.subtitles) continue;
    rows.push(row);
  }
  if (rows.length) await upsertEpisodes(env, movie.id, rows).run();

  if (body.done) {
    await refreshEpisodeCount(env, movie.id);
    if (apps.length) await changeApps(env, [movie.id], apps, []);
  }
  return json({ movie_id: movie.id, created, written: rows.length }, created ? 201 : 200);
}

/** Câu lệnh ghi nhiều tập 1 lần (json_each) => số câu lệnh D1 không phụ thuộc số tập. */
function upsertEpisodes(env, movieId, rows) {
  return env.DB.prepare(
    `INSERT INTO episodes (movie_id, ep_number, duration, video_key, subtitles)
     SELECT ?1, json_extract(value,'$.ep_number'), json_extract(value,'$.duration'),
            json_extract(value,'$.video_key'), json_extract(value,'$.subtitles')
       FROM json_each(?2) WHERE true
     ON CONFLICT (movie_id, ep_number) DO UPDATE SET
       duration = excluded.duration, video_key = excluded.video_key,
       subtitles = excluded.subtitles`
  ).bind(movieId, JSON.stringify(rows));
}

// ---------------------------------------------------------------- admin: phụ đề

const SUB_MAX_BYTES = 2 * 1024 * 1024;   // 1 file phụ đề tối đa 2 MB

/** PUT: thêm hoặc thay phụ đề 1 ngôn ngữ của 1 tập. Gửi srt và/hoặc vtt; file nào không gửi thì giữ file cũ. */
async function putSubtitle(episodeId, langRaw, request, url, env) {
  const lang = normalizeLang(langRaw);
  if (!lang) throw new HttpError(400, "lang không hợp lệ (vd vi-VN, en-US, th)");
  const ep = await env.DB.prepare("SELECT * FROM episodes WHERE id = ?1").bind(episodeId).first();
  if (!ep) throw new HttpError(404, "Episode not found");

  const form = await request.formData();
  const srt = fileOrNull(form.get("srt"));
  const vtt = fileOrNull(form.get("vtt"));
  const list = parseSubs(ep.subtitles);
  const old = list.find((x) => x.lang === lang) || null;
  if (!srt && !vtt && !old) throw new HttpError(400, "Cần gửi file srt hoặc vtt");

  // kiểm tra trước khi upload: đúng định dạng + UTF-8
  if (srt) await checkSubtitleFile(srt, "srt");
  if (vtt) await checkSubtitleFile(vtt, "vtt");

  const ep2 = String(ep.ep_number).padStart(2, "0");
  const prefix = `movies/${ep.movie_id}/ep_${ep2}_sub_${lang}`;
  const newSrt = srt ? await putSubFile(env, prefix, srt, ".srt") : null;
  const newVtt = vtt ? await putSubFile(env, prefix, vtt, ".vtt") : null;

  const item = {
    lang,
    name: str(form.get("display_name")) || old?.name || langDisplayName(lang),
    type: normalizeSubType(form.has("type") ? form.get("type") : old?.type),
    srt: newSrt || old?.srt || null,
    vtt: newVtt || old?.vtt || null,
  };
  const next = sortSubs([...list.filter((x) => x.lang !== lang), item]);

  try {
    const row = await env.DB.prepare("UPDATE episodes SET subtitles = ?1 WHERE id = ?2 RETURNING *")
      .bind(JSON.stringify(next), episodeId).first();
    await deleteKeys(env, [newSrt && old?.srt, newVtt && old?.vtt]);   // xoá file cũ đã bị thay
    return json({ episode: episodeDto(row, mediaBase(url, env)), created: !old }, old ? 200 : 201);
  } catch (err) {
    await deleteKeys(env, [newSrt, newVtt]);
    throw err;
  }
}

async function deleteSubtitle(episodeId, langRaw, url, env) {
  const lang = normalizeLang(langRaw);
  const ep = await env.DB.prepare("SELECT * FROM episodes WHERE id = ?1").bind(episodeId).first();
  if (!ep) throw new HttpError(404, "Episode not found");
  const list = parseSubs(ep.subtitles);
  const old = list.find((x) => x.lang === lang);
  if (!old) throw new HttpError(404, "Subtitle not found");
  const row = await env.DB.prepare("UPDATE episodes SET subtitles = ?1 WHERE id = ?2 RETURNING *")
    .bind(JSON.stringify(list.filter((x) => x.lang !== lang)), episodeId).first();
  await deleteKeys(env, [old.srt, old.vtt]);
  return json({ episode: episodeDto(row, mediaBase(url, env)), deleted: true });
}

/** File phụ đề phải là UTF-8 (nếu không app hiện lỗi font), .vtt phải bắt đầu bằng WEBVTT. */
async function checkSubtitleFile(file, kind) {
  if (file.size > SUB_MAX_BYTES) throw new HttpError(400, `File ${kind} quá lớn (tối đa 2 MB)`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new HttpError(400, `File ${file.name || kind} không phải UTF-8. Lưu lại bằng mã hoá UTF-8 rồi upload lại`);
  }
  text = text.replace(/^\uFEFF/, "").trimStart();
  if (kind === "vtt" && !text.startsWith("WEBVTT")) throw new HttpError(400, `File ${file.name || "vtt"} không đúng định dạng WebVTT (thiếu dòng WEBVTT ở đầu)`);
  if (kind === "srt" && !/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(text)) throw new HttpError(400, `File ${file.name || "srt"} không đúng định dạng SRT`);
}

async function putSubFile(env, keyPrefix, file, ext) {
  const key = `${keyPrefix}_${Date.now().toString(36)}${ext}`;
  await env.BUCKET.put(key, file.stream(), {
    httpMetadata: { contentType: guessType(ext), cacheControl: "public, max-age=31536000, immutable" },
  });
  return key;
}

/** "vi-vn" => "vi-VN", "zh-hans" => "zh-Hans", "EN" => "en". Sai dạng => null. */
function normalizeLang(v) {
  const s = String(v ?? "").trim().replace(/_/g, "-");
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(s)) return null;
  return s.split("-").map((p, i) =>
    i === 0 ? p.toLowerCase() : p.length === 4 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p.length <= 3 ? p.toUpperCase() : p
  ).join("-");
}

/** Tên ngôn ngữ (tiếng Anh) theo mã, vd "vi-VN" => "Vietnamese". */
function langDisplayName(lang) {
  const base = lang.split("-")[0];
  try {
    const n = new Intl.DisplayNames(["en"], { type: "language" }).of(base);
    if (n && n.toLowerCase() !== base) return n;
  } catch {}
  return lang;
}

function normalizeSubType(v) {
  return String(v ?? "").trim().toLowerCase() === "original" ? "original" : "normal";
}

/** Phụ đề gốc (original) lên đầu, còn lại theo mã ngôn ngữ. */
function sortSubs(list) {
  return list.sort((a, b) => (a.type === "original" ? 0 : 1) - (b.type === "original" ? 0 : 1) || a.lang.localeCompare(b.lang));
}

function parseSubs(v) {
  try {
    const a = JSON.parse(v || "[]");
    return Array.isArray(a) ? a.filter((x) => x && x.lang) : [];
  } catch {
    return [];
  }
}

function subtitleKeys(v) {
  return parseSubs(v).flatMap((x) => [x.srt, x.vtt]);
}

// ---------------------------------------------------------------- media (Range support)

async function serveMedia(request, env, key) {
  if (!key || key.includes("..")) throw new HttpError(400, "Bad key");

  const obj = await env.BUCKET.get(key, {
    range: request.headers,
    onlyIf: request.headers,
  });
  if (obj === null) throw new HttpError(404, "File not found");

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  if (!headers.has("cache-control")) headers.set("cache-control", "public, max-age=31536000, immutable");

  // onlyIf không thoả (vd If-None-Match khớp) => object không có body
  if (!("body" in obj)) return new Response(null, { status: 304, headers });

  const isHead = request.method === "HEAD";
  const range = obj.range;
  if (range && request.headers.has("range")) {
    let start, end;
    if (typeof range.suffix === "number") {
      start = Math.max(obj.size - range.suffix, 0);
      end = obj.size - 1;
    } else {
      start = range.offset ?? 0;
      end = range.length !== undefined ? start + range.length - 1 : obj.size - 1;
    }
    headers.set("content-range", `bytes ${start}-${end}/${obj.size}`);
    headers.set("content-length", String(end - start + 1));
    return new Response(isHead ? null : obj.body, { status: 206, headers });
  }

  headers.set("content-length", String(obj.size));
  return new Response(isHead ? null : obj.body, { status: 200, headers });
}

// ---------------------------------------------------------------- bảo mật app (/x/ + X-Auth)

const AUTH_MAX_SKEW_MS = 5 * 60 * 1000;   // token chỉ dùng được trong ±5 phút

/** Giải mã /x/<token> + kiểm tra X-Auth. Trả về URL thật (cùng origin). Sai => 401. */
async function decodeAppRequest(request, env, url, token) {
  if (!env.APP_ENC_KEY || !env.APP_HMAC_SECRET) throw new HttpError(500, "APP_ENC_KEY / APP_HMAC_SECRET is not configured");

  // 1) X-Auth = AES-GCM("<ts>|<hmac hex>")
  const authPlain = await aesGcmDecrypt(env.APP_ENC_KEY, request.headers.get("x-auth"));
  const sep = authPlain ? authPlain.indexOf("|") : -1;
  if (sep < 1) throw new HttpError(401, "Unauthorized");
  const authTs = authPlain.slice(0, sep);
  const expected = await hmacSha256Hex(env.APP_HMAC_SECRET, authTs);
  if (!checkTimestamp(authTs) || !safeEqual(authPlain.slice(sep + 1), expected)) throw new HttpError(401, "Unauthorized");

  // 2) /x/<token> = AES-GCM("<path>?<query>|<ts>")
  const plain = await aesGcmDecrypt(env.APP_ENC_KEY, decodeURIComponent(token));
  const cut = plain ? plain.lastIndexOf("|") : -1;
  if (cut < 1 || !checkTimestamp(plain.slice(cut + 1))) throw new HttpError(401, "Unauthorized");
  const real = plain.slice(0, cut);
  // chỉ cho phép API public, không cho lồng /x/ hay gọi admin qua đường này
  if (!real.startsWith("/api/") || real.startsWith("/api/admin/")) throw new HttpError(403, "Forbidden");
  return new URL(real, url.origin);
}

function checkTimestamp(ts) {
  if (!/^\d{10,16}$/.test(ts)) return false;
  return Math.abs(Date.now() - Number(ts)) <= AUTH_MAX_SKEW_MS;
}

let _aesKeyCache = null;   // { hex, key } — import khoá 1 lần cho mỗi isolate
async function aesGcmDecrypt(keyHex, b64) {
  if (!b64) return null;
  try {
    const hex = String(keyHex).trim();
    if (!_aesKeyCache || _aesKeyCache.hex !== hex) {
      const raw = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      _aesKeyCache = { hex, key };
    }
    const bytes = base64ToBytes(b64);
    if (bytes.length < 12 + 16) return null;
    const out = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), tagLength: 128 },
      _aesKeyCache.key,
      bytes.slice(12)               // cipherText + tag 16 byte (đúng format Dart/Kotlin)
    );
    return new TextDecoder().decode(out);
  } catch {
    return null;
  }
}

/** Nhận cả base64 thường (X-Auth) và base64url không padding (/x/). */
function base64ToBytes(s) {
  let b = String(s).trim().replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  const bin = atob(b);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a).toLowerCase()), y = enc.encode(String(b));
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- helpers

/** admin = true: kèm apps / source / source_id cho trang admin. API app không có các trường này. */
function movieDto(r, base, admin = false) {
  return {
    ...(admin ? { apps: parseTags(r.apps) } : {}),
    ...(admin && r.source ? { source: r.source, source_id: r.source_id ?? r.ext_id } : {}),
    id: r.id,
    title: r.title,
    tags: parseTags(r.tags),
    description: r.description,
    poster: keyToUrl(r.poster_key, base),
    episode_count: r.episode_count ?? undefined,
    is_horizontal: !!r.is_horizontal,   // true = phim ngang, false = phim dọc
    created_at: r.created_at,
    ...(r.index_sort !== undefined ? { index_sort: r.index_sort } : {}),   // thứ hạng trending trong app đang gọi
  };
}

/** Đọc cột tags (JSON) từ DB => mảng chuỗi. */
function parseTags(v) {
  try {
    const a = JSON.parse(v || "[]");
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

/** Đọc tags từ form: JSON mảng hoặc chuỗi cách nhau bằng dấu phẩy. Bỏ trống, bỏ trùng (không phân biệt dấu/hoa thường). */
function readTags(v) {
  if (v == null || typeof v !== "string") return [];
  let list;
  const t = v.trim();
  if (t.startsWith("[")) {
    try { list = JSON.parse(t); } catch { throw new HttpError(400, "tags JSON không hợp lệ"); }
    if (!Array.isArray(list)) throw new HttpError(400, "tags phải là mảng");
  } else {
    list = t.split(/[,;\n]/);
  }
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const tag = String(x ?? "").replace(/\s+/g, " ").trim().slice(0, 50);
    const k = normalizeText(tag);
    if (!tag || seen.has(k)) continue;
    seen.add(k);
    out.push(tag);
  }
  return out.slice(0, 30);
}

function episodeDto(e, base) {
  return {
    id: e.id,
    movie_id: e.movie_id,
    ep_number: e.ep_number,
    video_url: keyToUrl(e.video_key, base),
    duration: e.duration,
    created_at: e.created_at,
    // phụ đề: [{ language, display_name, type, srt, vtt }] — srt/vtt là link, null nếu không có file đó
    subtitles: parseSubs(e.subtitles).map((x) => ({
      language: x.lang,
      display_name: x.name || x.lang,
      type: x.type || "normal",
      srt: keyToUrl(x.srt, base),
      vtt: keyToUrl(x.vtt, base),
    })),
  };
}

/** "cdn.tenmien.com" (thiếu scheme) => "https://cdn.tenmien.com/". Trống => "". */
function normalizeBase(v) {
  let s = String(v || "").trim().replace(/\/+$/, "");
  if (s && !/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  return s ? `${s}/` : "";
}

/** own = media của server này; bl = media của Boy Love (phim liên kết). */
function mediaBase(url, env) {
  return {
    own: normalizeBase(env.MEDIA_BASE_URL) || `${url.origin}/media/`,
    bl: normalizeBase(env.MEDIA_BASE_URL_BOYLOVE),
  };
}

function keyToUrl(key, base) {
  if (!key) return null;
  if (isLink(key)) return key;
  const root = isExternal(key) ? base.bl : base.own;
  if (!root) return null;
  const path = isExternal(key) ? key.slice(EXT_PREFIX.length) : key;
  return root + path.split("/").map(encodeURIComponent).join("/");
}

/** Upload file lên R2 với key có hậu tố thời gian (để CDN không trả bản cũ khi thay file). */
async function putFile(env, keyPrefix, file) {
  const ext = extOf(file.name, file.type);
  const key = `${keyPrefix}_${Date.now().toString(36)}${ext}`;
  await env.BUCKET.put(key, file.stream(), {
    httpMetadata: {
      // Trình duyệt/curl đôi khi gửi application/octet-stream => đoán theo đuôi file
      // để player nhận đúng video/mp4
      contentType:
        file.type && file.type !== "application/octet-stream" ? file.type : guessType(ext),
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return key;
}

/** Chỉ xoá file của server này, bỏ qua file liên kết ("bl:" và link https://). */
async function deleteKeys(env, keys) {
  const list = keys.filter(isOwn);
  if (list.length) await env.BUCKET.delete(list);
}

function extOf(name, type) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || "");
  if (m) return "." + m[1].toLowerCase();
  const map = { "video/mp4": ".mp4", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
  return map[type] || "";
}

function guessType(ext) {
  return (
    { ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
      ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
      ".srt": "application/x-subrip; charset=utf-8", ".vtt": "text/vtt; charset=utf-8" }[ext] ||
    "application/octet-stream"
  );
}

async function hasAdminToken(request, env) {
  const auth = request.headers.get("authorization") || "";
  if (!env.ADMIN_TOKEN || !auth.startsWith("Bearer ")) return false;
  const enc = new TextEncoder();
  const a = enc.encode(auth.slice(7)), b = enc.encode(env.ADMIN_TOKEN);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

async function requireAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) throw new HttpError(500, "ADMIN_TOKEN is not configured");
  const auth = request.headers.get("authorization") || "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const enc = new TextEncoder();
  const a = enc.encode(given);
  const b = enc.encode(expected);
  const ok = a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
  if (!ok) throw new HttpError(401, "Unauthorized");
}

function fileOrNull(v) {
  return v && typeof v === "object" && typeof v.stream === "function" && v.size > 0 ? v : null;
}

function str(v) {
  if (v === null || v === undefined || typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s;
}

function intOrNull(v) {
  const s = str(v);
  if (s === null) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v ?? "", 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function withCors(res) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) r.headers.set(k, v);
  return r;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}