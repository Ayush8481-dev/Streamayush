// functions/dash/[[path]].js   (the only backend file)
//   /dash/ID.mpd      DASH manifest: all qualities, separate audio, automatic switching
//   /dash/ID.json     what Drive returned (use this to check) + progressive MP4 fallbacks
//   /dash/ID/ITAG     Range-enabled proxy of one stream

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const TTL = 10800; // 3h, same as the stream-link lifetime you were already using
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
};
const ITAG_H = { 18: 360, 59: 480, 22: 720, 37: 1080 };
const err = (m, status) => Object.assign(new Error(m), { status });
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));
const codecsOf = (m) => ((/codecs="([^"]+)"/.exec(m || "") || [])[1] || "").replace(/\s+/g, "");
const rng = (r) => (r && r.start !== undefined ? { start: +r.start, end: +r.end } : null);

export async function onRequest({ request, params, waitUntil }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const parts = [].concat(params.path || []).map(decodeURIComponent);
  const origin = new URL(request.url).origin;
  const ctx = { waitUntil };
  try {
    const a = parts[0] || "";
    if (parts.length === 1 && a.endsWith(".mpd")) return await mpd(origin, a.slice(0, -4), ctx);
    if (parts.length === 1 && a.endsWith(".json")) return await info(origin, a.slice(0, -5), ctx);
    if (parts.length === 2 && /^\d+$/.test(parts[1])) return await proxy(a, parts[1], request, ctx);
    return new Response("Not found", { status: 404, headers: CORS });
  } catch (e) {
    return new Response(e.message || "error", { status: e.status || 500, headers: CORS });
  }
}

// ---------- Drive discovery (cached) ----------
async function getInfo(id, ctx, fresh = false) {
  if (!/^[\w-]{10,}$/.test(id)) throw err("Invalid file id", 400);
  const cache = caches.default;
  const key = new Request(`https://internal-cache.local/drive/v1/${id}`);
  if (!fresh) { const hit = await cache.match(key); if (hit) return hit.json(); }

  const r = await fetch(`https://drive.google.com/get_video_info?docid=${id}&drive_originator_app=303&auditContext=forDisplay`,
    { headers: { "User-Agent": UA, Referer: "https://drive.google.com/" } });
  let cookies = "";
  if (r.headers.getSetCookie) cookies = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  else { const raw = r.headers.get("set-cookie"); if (raw) cookies = raw.split(";")[0]; }
  const p = new URLSearchParams(await r.text());
  if (p.get("status") !== "ok") throw err(`Drive API Error: ${p.get("reason") || "unknown"}`, 400);
  const player = JSON.parse(p.get("player_response") || "{}");
  const sd = player.streamingData || {};

  let prog = sd.formats || [];
  if (!prog.length && p.get("fmt_stream_map")) {
    prog = p.get("fmt_stream_map").split(",").map((s) => { const i = s.indexOf("|"); return { itag: +s.slice(0, i), url: s.slice(i + 1) }; });
  }
  const norm = (f, kind) => {
    const mime = (f.mimeType || (kind === "audio" ? "audio/mp4" : "video/mp4")).split(";")[0];
    return {
      itag: +f.itag, kind, mime, codecs: codecsOf(f.mimeType),
      height: f.height || ITAG_H[f.itag] || 0, width: f.width || 0, fps: f.fps || 0,
      bitrate: f.bitrate || f.averageBitrate || 0,
      sampleRate: +f.audioSampleRate || 0, channels: f.audioChannels || 2,
      initRange: rng(f.initRange), indexRange: rng(f.indexRange), url: f.url,
    };
  };
  const data = {
    title: player.videoDetails?.title || "",
    duration: +player.videoDetails?.lengthSeconds || (+sd.adaptiveFormats?.[0]?.approxDurationMs || 0) / 1000,
    muxed: prog.filter((f) => f.url).map((f) => norm(f, "muxed")).sort((x, y) => y.height - x.height),
    adaptive: (sd.adaptiveFormats || []).filter((f) => f.url)
      .map((f) => norm(f, (f.mimeType || "").startsWith("audio") ? "audio" : "video")),
    cookies,
  };
  if (!data.muxed.length && !data.adaptive.length) throw err("No playable streams (file must be shared as 'Anyone with the link').", 404);
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(data), { headers: { "Cache-Control": `max-age=${TTL}` } })));
  return data;
}
const find = (d, itag) => [...d.muxed, ...d.adaptive].find((f) => String(f.itag) === String(itag));

function upstream(f, cookies, range) {
  const h = new Headers({ "User-Agent": UA, Referer: "https://drive.google.com/", Origin: "https://drive.google.com" });
  if (range) h.set("Range", range);
  if (cookies) h.set("Cookie", cookies);
  return fetch(f.url, { headers: h, redirect: "follow" });
}

// ---------- byte proxy ----------
async function proxy(id, itag, request, ctx) {
  let d = await getInfo(id, ctx), f = find(d, itag);
  if (!f) throw err("itag not available", 404);
  const range = request.headers.get("Range");
  let res = await upstream(f, d.cookies, range);
  if (!res.ok) {                                  // stream link expired -> refresh once
    d = await getInfo(id, ctx, true); f = find(d, itag);
    if (!f) throw err("itag not available", 404);
    res = await upstream(f, d.cookies, range);
    if (!res.ok) throw err(`Stream Error: ${res.status}`, 502);
  }
  const h = new Headers(res.headers);
  h.delete("set-cookie"); h.delete("content-disposition");
  if (!h.get("content-type")) h.set("Content-Type", f.mime);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

async function readRange(id, itag, start, end, ctx) {
  const d = await getInfo(id, ctx), f = find(d, itag);
  const r = await upstream(f, d.cookies, `bytes=${start}-${end - 1}`);
  if (r.status !== 206 && r.status !== 200) throw err(`range read failed (${r.status})`, 502);
  return new Uint8Array(await r.arrayBuffer());
}

// init (ftyp+moov) and sidx byte ranges: Drive's own values if given, else read the file head (cached)
async function ranges(id, f, ctx) {
  if (f.initRange && f.indexRange) return { init: f.initRange, index: f.indexRange };
  const cache = caches.default, key = new Request(`https://internal-cache.local/ranges/v1/${id}/${f.itag}`);
  const hit = await cache.match(key);
  if (hit) return hit.json();
  for (const size of [16384, 262144]) {
    const b = await readRange(id, f.itag, 0, size, ctx);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 0, init = null, index = null;
    while (o + 8 <= b.length) {
      let sz = dv.getUint32(o), hdr = 8;
      const t = String.fromCharCode(...b.subarray(o + 4, o + 8));
      if (sz === 1) { sz = Number(dv.getBigUint64(o + 8)); hdr = 16; }
      if (sz < hdr) break;
      if (t === "moov") init = { start: 0, end: o + sz - 1 };
      if (t === "sidx") { index = { start: o, end: o + sz - 1 }; break; }
      if (t === "moof" || t === "mdat") break;
      o += sz;
    }
    if (init && index && index.end < b.length) {
      const r = { init, index };
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(r), { headers: { "Cache-Control": `max-age=${TTL}` } })));
      return r;
    }
  }
  throw err(`itag ${f.itag}: no sidx index (not a DASH-style MP4)`, 404);
}

// ---------- manifest ----------
async function mpd(origin, id, ctx) {
  const d = await getInfo(id, ctx);
  const vids = d.adaptive.filter((f) => f.kind === "video" && /mp4/.test(f.mime)).sort((a, b) => b.height - a.height);
  const auds = d.adaptive.filter((f) => f.kind === "audio" && /mp4/.test(f.mime)).sort((a, b) => b.bitrate - a.bitrate);
  if (!vids.length || !auds.length) {
    throw err(`Drive gave no separate audio/video streams for this file (adaptive=${d.adaptive.length}). Open /dash/${id}.json to see what it offers.`, 404);
  }
  if (!d.duration) throw err("Unknown duration", 500);

  const all = await Promise.all([...vids, ...auds].map(async (f) => ({ f, r: await ranges(id, f, ctx) })));
  const rep = ({ f, r }) => {
    const v = f.kind === "video";
    return `      <Representation id="${f.itag}" codecs="${esc(f.codecs)}" bandwidth="${f.bitrate || (v ? 1500000 : 128000)}"` +
      (v ? ` width="${f.width}" height="${f.height}"${f.fps ? ` frameRate="${f.fps}"` : ""}` : (f.sampleRate ? ` audioSamplingRate="${f.sampleRate}"` : "")) + `>\n` +
      (v ? "" : `        <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${f.channels}"/>\n`) +
      `        <BaseURL>${esc(`${origin}/dash/${id}/${f.itag}`)}</BaseURL>\n` +
      `        <SegmentBase indexRange="${r.index.start}-${r.index.end}"><Initialization range="${r.init.start}-${r.init.end}"/></SegmentBase>\n` +
      `      </Representation>`;
  };
  const set = (n, type, mime, kind) =>
    `    <AdaptationSet id="${n}" contentType="${type}" mimeType="${mime}"${type === "audio" ? ' lang="und"' : ""} segmentAlignment="true" subsegmentAlignment="true" startWithSAP="1" subsegmentStartsWithSAP="1">\n` +
    all.filter((x) => x.f.kind === kind).map(rep).join("\n") + `\n    </AdaptationSet>`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${d.duration.toFixed(3)}S" minBufferTime="PT2S">
  <Period id="0" start="PT0S">
${set(0, "video", "video/mp4", "video")}
${set(1, "audio", "audio/mp4", "audio")}
  </Period>
</MPD>
`;
  return new Response(xml, { headers: { ...CORS, "Content-Type": "application/dash+xml", "Cache-Control": "no-store" } });
}

// ---------- info (also the fallback list of muxed MP4 qualities) ----------
async function info(origin, id, ctx) {
  const d = await getInfo(id, ctx);
  const ok = d.adaptive.some((f) => f.kind === "video" && /mp4/.test(f.mime)) && d.adaptive.some((f) => f.kind === "audio" && /mp4/.test(f.mime));
  return new Response(JSON.stringify({
    title: d.title, duration: d.duration,
    dash: ok ? `${origin}/dash/${id}.mpd` : null,
    adaptive: d.adaptive.map((f) => ({ itag: f.itag, kind: f.kind, mime: f.mime, codecs: f.codecs, height: f.height, bitrate: f.bitrate })),
    mp4: d.muxed.map((f) => ({ itag: f.itag, label: `${f.height}p`, mime: f.mime, src: `${origin}/dash/${id}/${f.itag}` })),
  }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
