// ESPFlash 로컬 서버 — Web Serial 은 보안 컨텍스트(https 또는 localhost)에서만 동작한다.
// 사용: node server.js [--port 7400] [--open]
//
// /p4/* : P4 WiFi 업로드 프록시. 브라우저는 P4(http://<IP>)에 직접 붙을 수 없다
//   (P4 OTA 라우트에 CORS 헤더 없음, https 페이지에선 http 사설 IP 가 mixed-content 차단).
//   이 서버가 같은 네트워크의 P4 로 대신 요청한다 — 펌웨어 수정 불필요.
//   GET  /p4/ping              서버·로컬 네트워크 정보
//   GET  /p4/info?ip=          P4 /api/fw_info
//   GET  /p4/scan              로컬 /24 대역에서 P4 검색
//   POST /p4/ota?ip=           body=.bin → 작업 id. P4 /api/fw_ota 로 전송
//   GET  /p4/job?id=           전송 진행률/결과
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const args = process.argv.slice(2);
const port = +(args[args.indexOf("--port") + 1] || 0) || 7400;
const root = __dirname;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8" };

// ── P4 WiFi 프록시 ──────────────────────────────────────────────────────
// 사설 IPv4(+선택 포트)만 허용 — 이 서버가 임의 호스트 프록시가 되지 않도록.
function parseTarget(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/.exec(String(s || "").trim());
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  if (o.some((x) => x > 255)) return null;
  const priv = o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
  if (!priv) return null;
  return { host: o.join("."), port: m[5] ? +m[5] : 80 };
}
function localNets() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    for (const a of list || [])
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.") && parseTarget(a.address))
        out.push({ name, address: a.address, prefix: a.address.replace(/\.\d+$/, "") });
  return out;
}
function p4Get(t, p, timeout = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: t.host, port: t.port, path: p, timeout }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, err: e.message }));
  });
}
async function fwInfo(t, timeout) {
  const r = await p4Get(t, "/api/fw_info", timeout);
  if (r.status !== 200) return { ok: false, err: r.err || `HTTP ${r.status}` };
  try {
    const j = JSON.parse(r.body);
    if (!j.version) throw 0;
    return { ok: true, ip: t.host + (t.port !== 80 ? ":" + t.port : ""), ...j };
  } catch { return { ok: false, err: "P4 응답 아님" }; }
}
async function scan() {
  const nets = localNets();
  const prefixes = [...new Set(nets.map((n) => n.prefix))];
  const hosts = prefixes.flatMap((p) => Array.from({ length: 254 }, (_, i) => `${p}.${i + 1}`));
  const found = [];
  let idx = 0;
  const worker = async () => {
    while (idx < hosts.length) {
      const h = hosts[idx++];
      const r = await fwInfo({ host: h, port: 80 }, 1500);
      if (r.ok) found.push(r);
    }
  };
  await Promise.all(Array.from({ length: 64 }, worker));
  return { prefixes, found };
}

const jobs = new Map();
let jobSeq = 0;
function startOta(t, data) {
  const id = String(++jobSeq);
  const job = { state: "sending", sent: 0, total: data.length, t0: Date.now() };
  jobs.set(id, job);
  const req = http.request({
    host: t.host, port: t.port, path: "/api/fw_ota", method: "POST", timeout: 180000,
    headers: { "Content-Type": "application/octet-stream", "Content-Length": data.length },
  }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      let j = null;
      try { j = JSON.parse(body); } catch {}
      job.status = res.statusCode;
      job.result = j || body;
      job.state = res.statusCode === 200 && j?.ok ? "done" : "fail";
      if (job.state === "fail") job.err = j?.err || `HTTP ${res.statusCode}`;
      job.t1 = Date.now();
    });
  });
  req.on("timeout", () => req.destroy(new Error("P4 응답 시간 초과")));
  req.on("error", (e) => { if (job.state === "sending" || job.state === "waiting") { job.state = "fail"; job.err = e.message; } });
  // 16KB 씩 쓰면서 drain 을 기다려 실제 전송량을 추적
  const CH = 16384;
  let off = 0;
  const pump = () => {
    while (off < data.length) {
      const chunk = data.subarray(off, off + CH);
      off += chunk.length;
      const ok = req.write(chunk, () => { job.sent += chunk.length; });
      if (!ok) { req.once("drain", pump); return; }
    }
    req.end(() => { if (job.state === "sending") job.state = "waiting"; });
  };
  pump();
  // 오래된 작업 정리
  for (const [k, j] of jobs) if (Date.now() - j.t0 > 30 * 60000) jobs.delete(k);
  return id;
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
async function api(req, res, url) {
  const q = url.searchParams;
  const p = url.pathname;
  if (p === "/p4/ping") return json(res, 200, { ok: true, nets: localNets() });
  if (p === "/p4/scan") return json(res, 200, { ok: true, ...(await scan()) });
  if (p === "/p4/job") {
    const j = jobs.get(q.get("id"));
    return j ? json(res, 200, { ok: true, ...j }) : json(res, 404, { ok: false, err: "작업 없음" });
  }
  const t = parseTarget(q.get("ip"));
  if (!t) return json(res, 400, { ok: false, err: "사설 IPv4 주소가 아닙니다 (예: 192.168.0.23)" });
  if (p === "/p4/info") return json(res, 200, await fwInfo(t, 3000));
  if (p === "/p4/ota" && req.method === "POST") {
    const parts = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 32 << 20) return json(res, 413, { ok: false, err: "too large" }); parts.push(c); }
    const data = Buffer.concat(parts);
    if (data.length < 0x8000 || data[0] !== 0xe9) return json(res, 400, { ok: false, err: "ESP 앱 이미지(.bin)가 아닙니다" });
    return json(res, 200, { ok: true, job: startOta(t, data) });
  }
  json(res, 404, { ok: false, err: "unknown api" });
}

function handler(req, res) {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/p4/")) {
    api(req, res, url).catch((e) => json(res, 500, { ok: false, err: String(e?.message || e) }));
    return;
  }
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.normalize(path.join(root, p));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
}

// Electron(main.js)에서도 같은 서버를 내부로 띄운다 — port 0 이면 빈 포트 자동 할당.
function start(listenPort = port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once("error", reject);
    srv.listen(listenPort, "127.0.0.1", () => resolve({ server: srv, port: srv.address().port }));
  });
}
module.exports = { start };

if (require.main === module) {
  start().then(({ port: p }) => {
    const url = `http://localhost:${p}/`;
    console.log(`ESPFlash: ${url}  (Chrome/Edge 에서 여세요)`);
    if (args.includes("--open")) require("child_process").exec(`start "" "${url}"`);
  });
}
