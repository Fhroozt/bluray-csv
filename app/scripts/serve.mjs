// Local dev/test server: serves the built app (dist/) and mounts the
// published-host web-signature routes from api/ (Node request -> web
// Request adapter). The published host runs api/ functions itself; this
// server exists only so the database-backed app works on this machine.
// Local viewer identity is SIMULATED (cursor/identity.dev.js) — there is
// no real sign-in locally. Run `npm run build` first, then `npm run serve:db`.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const PORT = Number(process.env.PORT || 4318);
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

let stateRoute = null;
const authRoutes = new Map();
async function loadAuthRoute(name) {
  if (!authRoutes.has(name)) authRoutes.set(name, await import(`../api/auth/google/${name}.js`));
  return authRoutes.get(name);
}
async function toWebRequest(req) {
  const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  let body = undefined;
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks);
    if (body.length === 0) body = undefined;
  }
  return new Request(url, { method: req.method, headers, body });
}

async function sendWebResponse(res, webRes) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((v, k) => {
    if (k === "set-cookie") return; // forwarded separately below (array)
    res.setHeader(k, v);
  });
  const cookies = webRes.headers.getSetCookie?.() || [];
  if (cookies.length) res.setHeader("set-cookie", cookies);
  res.end(Buffer.from(await webRes.arrayBuffer()));
}

async function serveStatic(req, res) {
  const rawPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const rel = normalize(rawPath).replace(/^(\.\.[/\\])+/, "");
  let file = join(DIST, rel === "/" ? "index.html" : rel);
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error("not a file");
  } catch {
    file = join(DIST, "index.html"); // SPA fallback
  }
  const data = await readFile(file);
  res.statusCode = 200;
  res.setHeader("content-type", MIME[extname(file)] || "application/octet-stream");
  res.end(data);
}

createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://x").pathname;
    if (pathname === "/api/state") {
      stateRoute ??= await import("../api/state.js");
      const webReq = await toWebRequest(req);
      const webRes = req.method === "PUT" ? await stateRoute.PUT(webReq) : await stateRoute.GET(webReq);
      return await sendWebResponse(res, webRes);
    }
    const authMatch = pathname.match(/^\/api\/auth\/google\/(login|callback|logout)$/);
    if (authMatch) {
      const route = await loadAuthRoute(authMatch[1]);
      const handler = route[req.method];
      if (!handler) {
        res.statusCode = 405;
        return res.end("method not allowed");
      }
      const webReq = await toWebRequest(req);
      return await sendWebResponse(res, await handler(webReq));
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      return res.end("method not allowed");
    }
    return await serveStatic(req, res);
  } catch (e) {
    console.error("[serve] error:", e?.message || e);
    if (!res.headersSent) res.statusCode = 500;
    res.end("internal error");
  }
}).listen(PORT, HOST, () => {
  console.log(`[serve] http://${HOST}:${PORT}/ (dist + /api/state; local viewer simulated via cursor/identity.dev.js)`);
});
