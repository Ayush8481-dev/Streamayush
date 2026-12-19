// functions/video.js  ->  https://YOUR-SITE.pages.dev/video
//
//   /video?id=FILE_ID&info=1            -> JSON list of every available quality
//   /video?id=FILE_ID&itag=22           -> streams that exact quality (Range supported)
//   /video?id=FILE_ID                   -> streams the best available quality

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const CACHE_TTL = 10800; // 3 hours
const ITAG_HEIGHT = { 18: 360, 59: 480, 78: 480, 22: 720, 37: 1080, 43: 360, 44: 480, 45: 720, 46: 1080 };

export async function onRequest({ request, waitUntil }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id || !/^[\w-]{10,}$/.test(id)) return text("Missing or invalid 'id' parameter", 400);

  const cache = caches.default;
  const cacheKey = new Request(`https://internal-cache.local/drive-stream/v2/${id}`);

  const load = async (fresh) => {
    if (!fresh) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit.json();
    }
    const data = await fetchDriveInfo(id);
    waitUntil(cache.put(cacheKey, new Response(JSON.stringify(data), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_TTL}` },
    })));
    return data;
  };

  let data;
  try { data = await load(false); }
  catch (e) { return text(e.message, e.status || 500); }

  // ---------- INFO MODE: list all qualities (Google URLs are never exposed) ----------
  if (url.searchParams.has("info")) {
    const base = `${url.origin}${url.pathname}`;
    return new Response(JSON.stringify({
      id,
      title: data.title,
      duration: data.duration,
      adaptiveCount: data.adaptiveCount,
      qualities: data.formats.map(f => ({
        itag: f.itag, height: f.height, label: f.label, mime: f.mime,
        src: `${base}?id=${id}&itag=${f.itag}`,
      })),
    }), { headers: { ...cors(), "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }

  // ---------- STREAM MODE ----------
  const itag = url.searchParams.get("itag");
  const pick = (d) => d.formats.find(f => String(f.itag) === itag) || d.formats[0]; // formats are sorted best-first
  const range = request.headers.get("Range");

  let res = await openUpstream(pick(data), data.cookies, range);

  if (!res.ok) {
    // Stream URL expired -> clear cache, get a fresh one and retry once
    waitUntil(cache.delete(cacheKey));
    try {
      data = await load(true);
      res = await openUpstream(pick(data), data.cookies, range);
    } catch (e) { return text(e.message, e.status || 500); }
    if (!res.ok) return text(`Stream Error: ${res.status}`, 502);
  }

  const h = new Headers(res.headers);
  h.delete("set-cookie");
  h.delete("content-disposition");
  if (!h.get("content-type")) h.set("Content-Type", "video/mp4");
  for (const [k, v] of Object.entries(cors())) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

function openUpstream(format, cookies, range) {
  const headers = new Headers({
    "User-Agent": UA,
    "Referer": "https://drive.google.com/",
    "Origin": "https://drive.google.com",
  });
  if (range) headers.set("Range", range);
  if (cookies) headers.set("Cookie", cookies);
  return fetch(format.url, { method: "GET", headers, redirect: "follow" });
}

async function fetchDriveInfo(id) {
  const infoUrl = `https://drive.google.com/get_video_info?docid=${id}&drive_originator_app=303&auditContext=forDisplay`;
  const r = await fetch(infoUrl, { headers: { "User-Agent": UA, "Referer": "https://drive.google.com/" } });

  let cookies = "";
  if (r.headers.getSetCookie) cookies = r.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  else { const raw = r.headers.get("set-cookie"); if (raw) cookies = raw.split(";")[0]; }

  const params = new URLSearchParams(await r.text());
  if (params.get("status") !== "ok") throw httpErr(`Drive API Error: ${params.get("reason") || "unknown"}`, 400);

  const pr = params.get("player_response");
  if (!pr) throw httpErr("Failed to extract player_response", 500);
  const player = JSON.parse(pr);
  const sd = player.streamingData || {};

  let raw = sd.formats || [];                      // progressive: video+audio in ONE file
  if (!raw.length && params.get("fmt_stream_map")) { // legacy fallback: "itag|url,itag|url"
    raw = params.get("fmt_stream_map").split(",").map(s => {
      const i = s.indexOf("|");
      return { itag: Number(s.slice(0, i)), url: s.slice(i + 1) };
    });
  }

  const formats = raw.filter(f => f.url).map(f => {
    const itag = Number(f.itag);
    const height = f.height || ITAG_HEIGHT[itag] || 0;
    return {
      itag, height,
      label: height ? `${height}p` : `itag ${itag}`,
      mime: (f.mimeType || "video/mp4").split(";")[0],
      url: f.url,
    };
  }).sort((a, b) => b.height - a.height);

  if (!formats.length) throw httpErr("No playable video formats found (still processing, or file not shared as 'Anyone with the link').", 404);

  return {
    title: player.videoDetails?.title || "",
    duration: Number(player.videoDetails?.lengthSeconds) || 0,
    adaptiveCount: (sd.adaptiveFormats || []).length,
    formats, cookies,
  };
}

const cors = () => ({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Encoding, Content-Length, Content-Range",
});
const text = (msg, status) => new Response(msg, { status, headers: cors() });
const httpErr = (m, status) => Object.assign(new Error(m), { status });
