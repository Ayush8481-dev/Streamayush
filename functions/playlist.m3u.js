// functions/playlist.m3u.js  ->  https://YOUR.pages.dev/playlist.m3u?ids=ID1,ID2
// One playlist entry per available quality of each Drive video.
// Optional: &name=My%20Movie (only used when a single id is given)

export async function onRequest({ request }) {
  const url = new URL(request.url);
  const ids = (url.searchParams.get("ids") || url.searchParams.get("id") || "")
    .split(",").map(s => s.trim()).filter(Boolean);
  if (!ids.length) return new Response("Use ?ids=ID1,ID2", { status: 400 });

  const customName = ids.length === 1 ? url.searchParams.get("name") : null;
  const clean = s => String(s).replace(/[\r\n",]/g, " ").trim();

  const infos = await Promise.all(ids.map(async id => {
    try {
      const r = await fetch(`${url.origin}/video?id=${encodeURIComponent(id)}&info=1`);
      return r.ok ? await r.json() : { id, error: await r.text() };
    } catch (e) { return { id, error: e.message }; }
  }));

  let out = "#EXTM3U\n";
  for (const info of infos) {
    if (info.error) { out += `# ${clean(info.id)}: ${clean(info.error)}\n`; continue; }
    const title = clean(customName || info.title || info.id);
    for (const q of info.qualities) {   // already sorted best -> lowest
      out += `#EXTINF:-1 tvg-id="${clean(info.id)}-${q.itag}" tvg-name="${title}" group-title="${title}",${title} [${q.label}]\n`;
      out += `${q.src}\n`;
    }
  }
  return new Response(out, {
    headers: {
      "Content-Type": "audio/x-mpegurl; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}
