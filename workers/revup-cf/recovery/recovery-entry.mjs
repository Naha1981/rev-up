import index from "../src/worker";
import assets from "./assets.mjs";
export default { ...index, async fetch(req, env, ctx) {
  const p = new URL(req.url).pathname;
  if (req.method === "GET" && assets[p]) return new Response(Uint8Array.from(atob(assets[p]), (c) => c.charCodeAt(0)), { headers: { "Content-Type": "image/png", "Cache-Control": "public,max-age=3600" } });
  return index.fetch(req, env, ctx);
} };
