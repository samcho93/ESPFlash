// ESPFlash 로컬 서버 — Web Serial 은 보안 컨텍스트(https 또는 localhost)에서만 동작한다.
// 사용: node server.js [--port 7400] [--open]
const http = require("http");
const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const port = +(args[args.indexOf("--port") + 1] || 0) || 7400;
const root = __dirname;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8" };

http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.normalize(path.join(root, p));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
}).listen(port, "127.0.0.1", () => {
  const url = `http://localhost:${port}/`;
  console.log(`ESPFlash: ${url}  (Chrome/Edge 에서 여세요)`);
  if (args.includes("--open")) require("child_process").exec(`start "" "${url}"`);
});
