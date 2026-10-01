// ESPFlash — KOREM 커피머신 P4/S3 웹 플래셔
// Web Serial + esptool-js(0.7.0, vendor/) 로 컴파일러 없이 .bin 업로드·메모리 덤프.
import { ESPLoader, Transport } from "./vendor/esptool-js-0.7.0.js";
import { md5hex } from "./md5.js";

// ── 대상 보드 프리셋 (D:\ESP\*\build\flash_args 기준) ──────────────────────
const TARGETS = {
  p4: {
    label: "P4 메인 제어기",
    chipName: "ESP32-P4",
    idfTarget: "esp32p4",
    imageChipId: 18,
    flashSize: 32 << 20,
    // 파일명 → 주소 추정 (flash_args 가 없을 때)
    layout: { bootloader: 0x2000, partition: 0x8000, otadata: 0x10000, app: 0x60000 },
  },
  s3: {
    label: "S3 그룹 위성 HMI",
    chipName: "ESP32-S3",
    idfTarget: "esp32s3",
    imageChipId: 9,
    flashSize: 16 << 20,
    layout: { bootloader: 0x0, partition: 0x8000, otadata: 0xd000, app: 0x10000 },
  },
};
const IMAGE_CHIP_NAMES = { 0: "esp32", 2: "esp32s2", 5: "esp32c3", 9: "esp32s3", 12: "esp32c2", 13: "esp32c6", 16: "esp32h2", 18: "esp32p4", 23: "esp32c5" };
const USB_NAMES = { "1a86": "WCH (CH34x)", "303a": "Espressif USB", "10c4": "Silicon Labs CP210x", "0403": "FTDI" };

// ── 상태 ─────────────────────────────────────────────────────────────────
const S = {
  port: null, transport: null, loader: null,
  chip: "", flashBytes: 0,
  busy: false,
  files: [],                // {id, name, path, data, addr, enabled, info}
  dump: null,               // {data, base, ref, title}
  hexPage: 0,
  partitions: [],
};
let fileSeq = 0;

const $ = (id) => document.getElementById(id);
const hex = (n, w = 0) => "0x" + (n >>> 0).toString(16).toUpperCase().padStart(w, "0");
const fmtSize = (n) => n >= 1 << 20 ? (n / 1048576).toFixed(2) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B";
const target = () => TARGETS[document.querySelector("input[name=target]:checked").value];
const targetKey = () => document.querySelector("input[name=target]:checked").value;

// ── 로그 ─────────────────────────────────────────────────────────────────
function log(msg, cls = "") {
  const el = $("log");
  const line = document.createElement("span");
  if (cls) line.className = cls;
  const t = new Date().toTimeString().slice(0, 8);
  line.textContent = `[${t}] ${msg}\n`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}
let termBuf = "";
const terminal = {
  clean() {},
  writeLine(d) { log(termBuf + d); termBuf = ""; },
  write(d) {
    termBuf += d;
    const i = termBuf.lastIndexOf("\n");
    if (i >= 0) { termBuf.slice(0, i).split("\n").forEach((l) => l && log(l)); termBuf = termBuf.slice(i + 1); }
  },
};

// ── 진행 표시 ────────────────────────────────────────────────────────────
const P = {
  steps: [],
  t0: 0,
  setSteps(names) {
    this.steps = names;
    $("p-steps").innerHTML = names.map((n, i) => `<li id="ps-${i}">${n}</li>`).join("");
    this.bar(0); this.total(0);
    $("p-file").className = "fill"; $("p-total").className = "fill alt";
  },
  step(i, state) { const li = $("ps-" + i); if (li) li.className = state; },
  stage(text, stat = "") { $("p-stage").textContent = text; $("p-stat").textContent = stat; },
  bar(frac) { $("p-file").style.width = (Math.min(1, frac) * 100).toFixed(1) + "%"; },
  total(frac) {
    $("p-total").style.width = (Math.min(1, frac) * 100).toFixed(1) + "%";
    $("p-total-txt").textContent = (Math.min(1, frac) * 100).toFixed(0) + "%";
  },
  finish(ok) {
    $("p-file").className = "fill " + (ok ? "done" : "fail");
    $("p-total").className = "fill alt " + (ok ? "done" : "fail");
    if (ok) { this.bar(1); this.total(1); }
  },
};
function rateText(bytes, t0, total) {
  const sec = (performance.now() - t0) / 1000;
  if (sec <= 0.05 || bytes <= 0) return "";
  const bps = bytes / sec;
  const eta = total > bytes ? (total - bytes) / bps : 0;
  return `${fmtSize(bytes)} / ${fmtSize(total)} · ${(bps / 1024).toFixed(1)} KB/s · 남은 ${eta.toFixed(0)}s`;
}

// ── UI 상태 ──────────────────────────────────────────────────────────────
function setBusy(b) {
  S.busy = b;
  refreshButtons();
  const badge = $("conn-badge");
  if (b) { badge.className = "badge busy"; badge.textContent = "작업 중…"; }
  else if (S.loader) { badge.className = "badge on"; badge.textContent = `연결됨 · ${S.chip}`; }
  else { badge.className = "badge off"; badge.textContent = "연결 안 됨"; }
}
function refreshButtons() {
  const c = !!S.loader, b = S.busy;
  $("btn-port").disabled = b || c;
  $("btn-disconnect").disabled = b || !("serial" in navigator);
  $("btn-flash").disabled = b || !S.files.some((f) => f.enabled);
  $("btn-erase").disabled = b || !c;
  $("btn-dump").disabled = b || !c;
  $("btn-ptable").disabled = b || !c;
  $("btn-dump-save").disabled = b || !S.dump;
  $("btn-folder").disabled = $("btn-files").disabled = $("btn-clear").disabled = b;
  document.querySelectorAll("input[name=target]").forEach((r) => (r.disabled = b));
}

// ── 시리얼 연결 ──────────────────────────────────────────────────────────
async function connect() {
  if (S.loader) return true;
  if (!S.port) {
    try { S.port = await navigator.serial.requestPort(); }
    catch { log("포트 선택 취소", "w"); return false; }
  }
  const info = S.port.getInfo();
  const vid = info.usbVendorId?.toString(16).padStart(4, "0");
  const pid = info.usbProductId?.toString(16).padStart(4, "0");
  $("ci-port").textContent = vid ? `${vid}:${pid} ${USB_NAMES[vid] || ""}` : "(USB 정보 없음)";

  const baud = parseInt($("baud").value, 10);
  S.transport = new Transport(S.port, false);
  S.loader = new ESPLoader({ transport: S.transport, baudrate: baud, romBaudrate: 115200, terminal, debugLogging: false });
  setBusy(true);
  P.stage("연결 중…", "부트로더 진입 · 스텁 업로드");
  try {
    log(`연결 시도 (${baud} bps)…`, "i");
    const desc = await S.loader.main("default_reset");
    S.chip = S.loader.chip.CHIP_NAME;
    const feat = await S.loader.chip.getChipFeatures(S.loader).catch(() => []);
    const mac = await S.loader.chip.readMac(S.loader).catch(() => "?");
    const fsz = await S.loader.detectFlashSize().catch(() => undefined);
    S.flashBytes = fsz ? S.loader.flashSizeBytes(fsz) : 0;
    $("ci-chip").textContent = desc;
    $("ci-feat").textContent = feat.join(", ") || "—";
    $("ci-mac").textContent = mac;
    $("ci-flash").textContent = fsz || "감지 실패";
    checkChipMatch();
    log(`연결됨: ${desc} · 플래시 ${fsz || "?"}`, "o");
    P.stage("연결됨", desc);
    return true;
  } catch (e) {
    log("연결 실패: " + (e?.message || e), "e");
    log("※ 보드가 부트 모드 진입에 실패하면 BOOT 버튼을 누른 채 RESET 후 다시 시도하세요.", "w");
    await dropConnection();
    P.stage("연결 실패");
    return false;
  } finally {
    setBusy(false);
  }
}
function checkChipMatch() {
  const dd = $("ci-chip");
  if (!S.chip) { dd.className = ""; return true; }
  const ok = S.chip === target().chipName;
  dd.className = ok ? "good" : "bad";
  if (!ok) log(`⚠ 선택한 대상(${target().chipName})과 연결된 칩(${S.chip})이 다릅니다.`, "w");
  return ok;
}
async function dropConnection() {
  try { await S.transport?.disconnect(); } catch {}
  S.transport = null; S.loader = null; S.chip = ""; S.flashBytes = 0;
  $("ci-chip").className = "";
}
// ── 하드 리셋 (EN/RST 핀) ────────────────────────────────────────────────
// esptool-js 0.7.0 의 HardReset 은 RTS 를 내리기만 하고 올리지 않아(라이브러리 버그) EN 이 LOW 로
// 떨어지지 않는다 → 리셋이 안 됨. Python esptool 과 같은 순서로 직접 펄스를 만든다.
//   DTR=0(IO0 HIGH = 정상 부팅) 유지한 채 RTS=1 → EN LOW → 대기 → RTS=0 → EN HIGH → 부팅
// CH343 보드는 자동 리셋 회로(DTR/RTS→IO0/EN), S3 네이티브 USB(USB-Serial-JTAG)는 칩 내부에서
// 같은 DTR/RTS 신호를 리셋으로 해석한다.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isEspUsb = (port) => port?.getInfo().usbVendorId === 0x303a;
async function pulseReset(port) {
  const sig = (o) => port.setSignals(o);
  await sig({ dataTerminalReady: false, requestToSend: false });
  await sleep(20);
  await sig({ dataTerminalReady: false, requestToSend: true });   // EN → LOW
  await sleep(isEspUsb(port) ? 200 : 120);
  await sig({ dataTerminalReady: false, requestToSend: false });  // EN → HIGH, IO0 HIGH → 앱 부팅
  await sleep(50);
}
function clearChipInfo() {
  ["ci-chip", "ci-feat", "ci-mac", "ci-flash"].forEach((id) => ($(id).textContent = "—"));
}
// 연결 중이면 스텁 세션을 끝내고 리셋, 아니면 포트를 잠깐 열어 리셋만 한다.
async function resetBoard() {
  if (S.busy) return;
  setBusy(true);
  try {
    if (S.loader) {
      await pulseReset(S.port);
      await dropConnection();
    } else {
      if (!S.port) S.port = await navigator.serial.requestPort();
      await S.port.open({ baudRate: 115200 });
      try { await pulseReset(S.port); } finally { await S.port.close().catch(() => {}); }
    }
    log("RST: 하드 리셋 — 펌웨어로 부팅합니다.", "o");
    P.stage("리셋 완료", "EN(RST) 핀 펄스");
  } catch (e) {
    if (e?.name === "NotFoundError") log("포트 선택 취소", "w");
    else log("리셋 실패: " + (e?.message || e) + " — 보드의 RESET 버튼을 눌러 주세요.", "e");
  } finally {
    // S3 네이티브 USB 는 리셋하면 USB 가 재열거되어 포트 객체가 무효가 된다 → 다음엔 다시 선택.
    // CH343(P4) 는 USB-UART 칩이 그대로라 같은 포트를 계속 쓴다.
    if (isEspUsb(S.port)) S.port = null;
    clearChipInfo();
    setBusy(false);
  }
}

// ── 펌웨어 이미지 분석 ───────────────────────────────────────────────────
const cstr = (d, off, len) => {
  let s = "";
  for (let i = 0; i < len && d[off + i]; i++) s += String.fromCharCode(d[off + i]);
  return s;
};
function analyze(data, name) {
  const lower = name.toLowerCase();
  if (data.length >= 2 && data[0] === 0xaa && data[1] === 0x50) {
    const parts = parsePartitions(data);
    return { kind: "partition", text: `파티션 테이블 (${parts.length})`, cls: "ok" };
  }
  if (data.length >= 24 && data[0] === 0xe9) {
    const chipId = data[12] | (data[13] << 8);
    const chip = IMAGE_CHIP_NAMES[chipId] ?? `id ${chipId}`;
    const r = { kind: "image", chipId, chip, cls: chipId === target().imageChipId ? "ok" : "err" };
    const descOff = 32;
    const isApp = data.length > descOff + 256 &&
      (data[descOff] | (data[descOff + 1] << 8) | (data[descOff + 2] << 16) | (data[descOff + 3] << 24)) >>> 0 === 0xabcd5432;
    if (isApp) {
      r.kind = "app";
      r.version = cstr(data, descOff + 16, 32);
      r.project = cstr(data, descOff + 48, 32);
      r.date = cstr(data, descOff + 96, 16) + " " + cstr(data, descOff + 80, 16);
      r.idf = cstr(data, descOff + 112, 32);
    } else if (lower.includes("merged") || lower.includes("factory")) {
      r.kind = "merged";
    } else {
      r.kind = "bootloader";
    }
    r.text = (r.kind === "app" ? "앱" : r.kind === "merged" ? "병합 이미지" : "부트로더") + " · " + chip;
    if (r.cls === "err") r.text += " ✕";
    return r;
  }
  if (data.every((b) => b === 0xff)) return { kind: "otadata", text: "OTA data (초기)", cls: "ok" };
  return { kind: "raw", text: "알 수 없는 형식", cls: "warn" };
}
function guessAddr(name, info) {
  const L = target().layout, n = name.toLowerCase();
  if (info.kind === "merged" || n.includes("merged")) return 0x0;
  if (info.kind === "partition" || n.includes("partition")) return L.partition;
  if (n.includes("ota_data") || info.kind === "otadata") return L.otadata;
  if (info.kind === "bootloader" || n.includes("bootloader")) return L.bootloader;
  return L.app;
}

// ── 파일 목록 ────────────────────────────────────────────────────────────
async function addFile(file, addr, path) {
  const data = new Uint8Array(await file.arrayBuffer());
  const info = analyze(data, file.name);
  const f = { id: ++fileSeq, name: file.name, path: path || file.name, data, info, enabled: true };
  f.addr = addr ?? guessAddr(file.name, info);
  // 같은 주소 파일은 교체
  S.files = S.files.filter((o) => o.addr !== f.addr);
  S.files.push(f);
  log(`읽음: ${f.path} (${fmtSize(data.length)}) → ${hex(f.addr)} · ${info.text}`);
  return f;
}
function renderFiles() {
  const tb = $("file-rows");
  S.files.sort((a, b) => a.addr - b.addr);
  if (!S.files.length) {
    tb.innerHTML = `<tr class="empty"><td colspan="6">펌웨어가 없습니다</td></tr>`;
    refreshButtons();
    return;
  }
  const problems = validateLayout();
  tb.innerHTML = "";
  for (const f of S.files) {
    // 대상이 바뀌면 칩 검사 다시
    f.info = analyze(f.data, f.name);
    const tr = document.createElement("tr");
    if (!f.enabled) tr.className = "off";
    const meta = f.info.kind === "app"
      ? `<small>${esc(f.info.project)} ${esc(f.info.version)} · ${esc(f.info.date)} · IDF ${esc(f.info.idf)}</small>` : "";
    const prob = problems.get(f.id);
    tr.innerHTML = `
      <td><input type="checkbox" ${f.enabled ? "checked" : ""} data-k="en"></td>
      <td class="name" title="${esc(f.path)}">${esc(f.name)}${meta}</td>
      <td><input class="addr mono" value="${hex(f.addr)}" data-k="addr" spellcheck="false"></td>
      <td class="mono">${fmtSize(f.data.length)}</td>
      <td><span class="tag ${prob ? "err" : f.info.cls}" title="${esc(prob || "")}">${esc(prob || f.info.text)}</span></td>
      <td style="white-space:nowrap">
        <button class="icon-btn" data-k="view" title="파일 내용 hex 보기">👁</button>
        <button class="icon-btn" data-k="cmp" title="장치의 같은 영역을 읽어 파일과 비교 (메모리 덤프)">⇄</button>
        <button class="icon-btn" data-k="del" title="제거">✕</button>
      </td>`;
    tr.querySelector("[data-k=en]").onchange = (e) => { f.enabled = e.target.checked; renderFiles(); };
    tr.querySelector("[data-k=addr]").onchange = (e) => {
      const v = parseNum(e.target.value);
      if (v == null) { e.target.value = hex(f.addr); return; }
      f.addr = v; renderFiles();
    };
    tr.querySelector("[data-k=view]").onclick = () => showDump(f.data, f.addr, null, `파일 ${f.name}`);
    tr.querySelector("[data-k=cmp]").onclick = () => compareWithDevice(f);
    tr.querySelector("[data-k=del]").onclick = () => { S.files = S.files.filter((o) => o !== f); renderFiles(); };
    tb.appendChild(tr);
  }
  refreshButtons();
}
function validateLayout() {
  const probs = new Map();
  const on = S.files.filter((f) => f.enabled);
  const limit = S.flashBytes || target().flashSize;
  for (const f of on) {
    if (f.addr % 0x1000) probs.set(f.id, "4KB 정렬 아님");
    else if (f.addr + f.data.length > limit) probs.set(f.id, `플래시 용량(${fmtSize(limit)}) 초과`);
    else if (f.info.chipId != null && f.info.chipId !== target().imageChipId)
      probs.set(f.id, `칩 불일치: ${f.info.chip} ≠ ${target().idfTarget}`);
    else if (f.info.kind === "bootloader" && f.addr !== target().layout.bootloader)
      probs.set(f.id, `부트로더 주소는 ${hex(target().layout.bootloader)}`);
  }
  for (let i = 0; i < on.length; i++)
    for (let j = i + 1; j < on.length; j++) {
      const a = on[i], b = on[j];
      if (a.addr < b.addr + b.data.length && b.addr < a.addr + a.data.length) {
        probs.set(a.id, `영역 겹침: ${b.name}`);
        probs.set(b.id, `영역 겹침: ${a.name}`);
      }
    }
  return probs;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function parseNum(s) {
  s = String(s).trim().toLowerCase().replace(/_/g, "");
  let m = s.match(/^(0x[0-9a-f]+|\d+)\s*(k|kb|m|mb)?$/);
  if (!m) return null;
  let v = m[1].startsWith("0x") ? parseInt(m[1], 16) : parseInt(m[1], 10);
  if (m[2]?.startsWith("k")) v *= 1024;
  if (m[2]?.startsWith("m")) v *= 1048576;
  return Number.isFinite(v) ? v : null;
}

// ── build 폴더 (flash_args) ──────────────────────────────────────────────
// entries: Map<상대경로(소문자, '/' 구분, 루트폴더 제외), File | () => Promise<File>>
async function loadBuildFolder(getFile, rootLabel) {
  const fa = await getFile("flash_args");
  if (!fa) {
    log(`${rootLabel}: flash_args 가 없습니다 — idf.py build 결과 build/ 폴더를 선택하세요.`, "e");
    return;
  }
  // flasher_args.json 의 chip 으로 대상 자동 선택
  const fj = await getFile("flasher_args.json");
  if (fj) {
    try {
      const j = JSON.parse(await fj.text());
      const chip = j.extra_esptool_args?.chip;
      const key = Object.keys(TARGETS).find((k) => TARGETS[k].idfTarget === chip);
      if (key && key !== targetKey()) {
        document.querySelector(`input[name=target][value=${key}]`).checked = true;
        log(`build 대상이 ${chip} 이므로 대상 보드를 ${TARGETS[key].label} 로 바꿨습니다.`, "w");
        checkChipMatch();
      }
      if (j.app?.file) $("fw-hint").textContent = `build: ${j.app.file} (${chip})`;
    } catch {}
  }
  const lines = (await fa.text()).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  S.files = [];
  for (const line of lines) {
    if (line.startsWith("--")) { log(`flash_args: ${line}`); continue; }
    const m = line.match(/^(0x[0-9a-fA-F]+)\s+(.+)$/);
    if (!m) continue;
    const addr = parseInt(m[1], 16), rel = m[2].replace(/\\/g, "/");
    const f = await getFile(rel);
    if (!f) { log(`없음: ${rel}`, "e"); continue; }
    await addFile(f, addr, rel);
  }
  renderFiles();
}
function filesFromInput(list) {
  const files = [...list];
  if (!files.length) return;
  const root = files[0].webkitRelativePath.split("/")[0];
  const map = new Map();
  for (const f of files) map.set(f.webkitRelativePath.split("/").slice(1).join("/").toLowerCase(), f);
  // build 폴더의 상위(프로젝트 폴더)를 골랐으면 build/ 아래를 본다
  let prefix = "";
  if (!map.has("flash_args")) {
    const hit = [...map.keys()].find((k) => /^[^/]+\/flash_args$/.test(k));
    if (hit) prefix = hit.slice(0, -"flash_args".length);
  }
  return { get: async (p) => map.get((prefix + p).toLowerCase()) || null, root };
}
// 드래그앤드롭 폴더: FileSystemDirectoryEntry
function entryGetter(dirEntry) {
  const getFile = (dir, path) => new Promise((res) => dir.getFile(path, {}, (fe) => fe.file(res, () => res(null)), () => res(null)));
  const getDir = (dir, path) => new Promise((res) => dir.getDirectory(path, {}, res, () => res(null)));
  return async (p) => {
    let f = await getFile(dirEntry, p);
    if (!f && (p === "flash_args" || p === "flasher_args.json")) {
      const b = await getDir(dirEntry, "build");
      if (b) { dirEntry = b; f = await getFile(b, p); }
    }
    return f;
  };
}

// ── 업로드 ───────────────────────────────────────────────────────────────
async function flash() {
  const list = S.files.filter((f) => f.enabled).sort((a, b) => a.addr - b.addr);
  if (!list.length) return;
  const probs = validateLayout();
  if (probs.size) {
    const msg = [...probs.entries()].map(([id, p]) => `${S.files.find((f) => f.id === id).name}: ${p}`).join("\n");
    if (!confirm(`펌웨어 목록에 문제가 있습니다:\n\n${msg}\n\n그래도 업로드할까요?`)) return;
  }
  const opt = {
    erase: $("opt-erase").checked, compress: $("opt-compress").checked, verify: $("opt-verify").checked,
    readback: $("opt-readback").checked, reset: $("opt-reset").checked,
  };
  const steps = ["연결 · 스텁", ...(opt.erase ? ["플래시 전체 지우기"] : []),
    ...list.map((f) => `쓰기 ${hex(f.addr, 5)} ${f.name}`),
    ...(opt.readback ? ["메모리 덤프 · 리드백 비교"] : []), ...(opt.reset ? ["리셋"] : [])];
  P.setSteps(steps);
  let si = 0;
  P.step(si, "run");
  if (!(await connect())) { P.step(si, "fail"); P.finish(false); return; }
  if (!checkChipMatch() && $("strict-chip").checked) {
    P.step(si, "fail"); P.finish(false);
    P.stage("중단", `칩 불일치: ${S.chip} ≠ ${target().chipName}`);
    alert(`연결된 칩(${S.chip})이 선택한 대상(${target().chipName})과 다릅니다.\n대상을 바꾸거나 '칩 불일치 시 차단'을 해제하세요.`);
    return;
  }
  P.step(si++, "ok");

  setBusy(true);
  const totalBytes = list.reduce((s, f) => s + f.data.length, 0);
  const t0 = performance.now();
  try {
    if (opt.erase) {
      P.step(si, "run"); P.stage("플래시 전체 지우기…", "수십 초 걸릴 수 있습니다");
      await S.loader.eraseFlash();
      P.step(si++, "ok");
    }
    const fileStep = si;
    let doneBytes = 0, curFile = -1, fileT0 = 0;
    P.step(fileStep, "run");
    await S.loader.writeFlash({
      fileArray: list.map((f) => ({ data: f.data, address: f.addr })),
      flashMode: $("opt-mode").value, flashFreq: $("opt-freq").value, flashSize: $("opt-size").value,
      eraseAll: false, compress: opt.compress,
      calculateMD5Hash: opt.verify ? md5hex : undefined,
      reportProgress(fi, written, total) {
        if (fi !== curFile) {
          if (curFile >= 0) { P.step(fileStep + curFile, "ok"); doneBytes += list[curFile].data.length; }
          curFile = fi; fileT0 = performance.now();
          P.step(fileStep + fi, "run");
        }
        const frac = total ? written / total : 0;
        const f = list[fi];
        P.bar(frac);
        P.total((doneBytes + frac * f.data.length) / totalBytes);
        P.stage(`쓰는 중 ${fi + 1}/${list.length} · ${f.name} @ ${hex(f.addr)}`,
          rateText(frac * f.data.length, fileT0, f.data.length));
      },
    });
    P.step(fileStep + list.length - 1, "ok");
    si = fileStep + list.length;
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    log(`업로드 완료: ${list.length}개 · ${fmtSize(totalBytes)} · ${sec}s${opt.verify ? " · MD5 검증 통과" : ""}`, "o");

    if (opt.readback) {
      P.step(si, "run");
      // 각 파일 영역을 장치에서 다시 읽어 비교. 뷰어에는 첫 불일치 파일(없으면 앱)을 띄운다.
      let bad = 0, shown = null;
      for (const f of list) {
        const got = await readRegion(f.addr, f.data.length, `리드백 ${f.name}`);
        const diff = countDiff(f.data, got);
        log(`리드백 ${f.name} @ ${hex(f.addr)}: ${diff ? `불일치 ${diff} 바이트` : "일치"}`, diff ? "e" : "o");
        if (diff) bad++;
        if (!shown || (!shown.diff && (diff || f.info.kind === "app"))) shown = { f, got, diff };
      }
      showDump(shown.got, shown.f.addr, shown.f.data, `리드백 ${shown.f.name}${shown.diff ? ` — 불일치 ${shown.diff}B` : " — 파일과 일치"}`);
      P.step(si++, bad ? "fail" : "ok");
      if (bad) throw new Error(`리드백 불일치 ${bad}개 파일`);
    }
    if (opt.reset) {
      P.step(si, "run");
      await pulseReset(S.port);
      await dropConnection();
      if (isEspUsb(S.port)) S.port = null;
      clearChipInfo();
      log("RST: 하드 리셋 — 새 펌웨어로 부팅합니다.", "o");
      P.step(si++, "ok");
    }
    P.finish(true);
    P.stage("완료 ✔", `${fmtSize(totalBytes)} · ${sec}s`);
  } catch (e) {
    P.finish(false);
    P.stage("실패 ✕", e?.message || String(e));
    document.querySelectorAll(".steps li.run").forEach((li) => (li.className = "fail"));
    log("업로드 실패: " + (e?.message || e), "e");
  } finally {
    setBusy(false);
  }
}
async function eraseAll() {
  if (!S.loader) return;
  if (!confirm(`${S.chip} 의 플래시 전체를 지웁니다. (NVS 설정 포함 모두 삭제)\n계속할까요?`)) return;
  setBusy(true);
  P.setSteps(["플래시 전체 지우기"]); P.step(0, "run");
  P.stage("플래시 전체 지우기…", "수십 초 걸릴 수 있습니다");
  try {
    await S.loader.eraseFlash();
    P.step(0, "ok"); P.finish(true); P.stage("지우기 완료");
    log("플래시 전체 지우기 완료", "o");
  } catch (e) {
    P.step(0, "fail"); P.finish(false); P.stage("지우기 실패", e?.message);
    log("지우기 실패: " + (e?.message || e), "e");
  } finally { setBusy(false); }
}

// ── 메모리 덤프 ──────────────────────────────────────────────────────────
// esptool-js readFlash 는 한 번에 받는 버퍼를 계속 이어붙이므로(O(n²)) 256KB 단위로 나눠 읽는다.
async function readRegion(addr, size, label) {
  const out = new Uint8Array(size);
  const CH = 256 * 1024;
  const t0 = performance.now();
  for (let off = 0; off < size; off += CH) {
    const n = Math.min(CH, size - off);
    const part = await S.loader.readFlash(addr + off, n, (_p, got) => {
      const done = off + got;
      P.bar(done / size);
      P.stage(`${label} @ ${hex(addr)}`, rateText(done, t0, size));
    });
    out.set(part.subarray(0, n), off);
  }
  P.bar(1);
  return out;
}
const countDiff = (a, b) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };

async function dumpFromDevice() {
  const addr = parseNum($("dump-addr").value), size = parseNum($("dump-size").value);
  if (addr == null || !size) { alert("시작 주소/크기를 확인하세요 (예: 0x8000, 0xC00, 64K, 1M)"); return; }
  const limit = S.flashBytes || target().flashSize;
  if (addr + size > limit) { alert(`플래시 범위(${fmtSize(limit)})를 벗어납니다.`); return; }
  setBusy(true);
  P.setSteps([`덤프 ${hex(addr)} +${fmtSize(size)}`]); P.step(0, "run");
  try {
    const d = await readRegion(addr, size, "덤프");
    P.step(0, "ok"); P.finish(true); P.stage("덤프 완료", fmtSize(size));
    log(`덤프 ${hex(addr)} ~ ${hex(addr + size)} (${fmtSize(size)})`, "o");
    showDump(d, addr, null, `장치 ${S.chip} ${hex(addr)}`);
  } catch (e) {
    P.step(0, "fail"); P.finish(false); P.stage("덤프 실패", e?.message);
    log("덤프 실패: " + (e?.message || e), "e");
  } finally { setBusy(false); }
}
async function compareWithDevice(f) {
  if (!(await connect())) return;
  setBusy(true);
  P.setSteps([`덤프·비교 ${hex(f.addr)} ${f.name}`]); P.step(0, "run");
  try {
    const got = await readRegion(f.addr, f.data.length, `비교 ${f.name}`);
    const diff = countDiff(f.data, got);
    P.step(0, diff ? "fail" : "ok"); P.finish(!diff);
    P.stage(diff ? `불일치 ${diff} 바이트` : "파일과 장치 내용 일치 ✔");
    log(`비교 ${f.name} @ ${hex(f.addr)}: ${diff ? `불일치 ${diff} 바이트` : "일치"}`, diff ? "w" : "o");
    showDump(got, f.addr, f.data, `장치 vs ${f.name}${diff ? ` — 불일치 ${diff}B` : " — 일치"}`);
  } catch (e) {
    P.step(0, "fail"); P.finish(false); log("비교 실패: " + (e?.message || e), "e");
  } finally { setBusy(false); }
}

// 파티션 테이블
const PT_TYPES = { 0: "app", 1: "data" };
const PT_SUB = {
  app: { 0x00: "factory", 0x20: "test", ...Object.fromEntries([...Array(16)].map((_, i) => [0x10 + i, "ota_" + i])) },
  data: { 0x00: "ota", 0x01: "phy", 0x02: "nvs", 0x03: "coredump", 0x04: "nvs_keys", 0x05: "efuse", 0x06: "undefined", 0x80: "esphttpd", 0x81: "fat", 0x82: "spiffs", 0x83: "littlefs" },
};
function parsePartitions(d) {
  const out = [];
  for (let o = 0; o + 32 <= d.length; o += 32) {
    if (d[o] !== 0xaa || d[o + 1] !== 0x50) break;
    const dv = new DataView(d.buffer, d.byteOffset + o, 32);
    const type = d[o + 2], sub = d[o + 3];
    const tname = PT_TYPES[type] ?? hex(type, 2);
    out.push({
      type: tname, subtype: PT_SUB[tname]?.[sub] ?? hex(sub, 2),
      offset: dv.getUint32(4, true), size: dv.getUint32(8, true),
      label: cstr(d, o + 12, 16), encrypted: !!(dv.getUint32(28, true) & 1),
    });
  }
  return out;
}
async function readPartitionTable() {
  setBusy(true);
  P.setSteps(["파티션 테이블 읽기 0x8000"]); P.step(0, "run");
  try {
    const d = await readRegion(0x8000, 0xc00, "파티션 테이블");
    const parts = parsePartitions(d);
    P.step(0, parts.length ? "ok" : "fail"); P.finish(!!parts.length);
    if (!parts.length) { log("0x8000 에 파티션 테이블이 없습니다.", "w"); return; }
    S.partitions = parts;
    renderPartitions();
    showDump(d, 0x8000, null, `장치 ${S.chip} 파티션 테이블`);
    log(`파티션 ${parts.length}개 읽음`, "o");
  } catch (e) {
    P.step(0, "fail"); P.finish(false); log("파티션 테이블 읽기 실패: " + (e?.message || e), "e");
  } finally { setBusy(false); }
}
function renderPartitions() {
  const box = $("ptable"), sel = $("dump-preset");
  const fixed = [
    { label: "bootloader", offset: target().layout.bootloader, size: 0x8000 - target().layout.bootloader, type: "", subtype: "" },
    { label: "partition-table", offset: 0x8000, size: 0xc00, type: "", subtype: "" },
  ];
  const all = [...fixed, ...S.partitions];
  sel.innerHTML = `<option value="">직접 입력</option>` + all.map((p, i) =>
    `<option value="${i}">${esc(p.label)} — ${hex(p.offset)} +${fmtSize(p.size)}</option>`).join("");
  sel.onchange = () => {
    const p = all[sel.value]; if (!p) return;
    $("dump-addr").value = hex(p.offset); $("dump-size").value = hex(p.size);
  };
  if (!S.partitions.length) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `<table><tr><th>이름</th><th>종류</th><th>서브</th><th>시작</th><th>크기</th><th></th></tr>` +
    S.partitions.map((p, i) => `<tr class="click" data-i="${i}"><td>${esc(p.label)}</td><td>${p.type}</td><td>${p.subtype}</td>
      <td>${hex(p.offset)}</td><td>${hex(p.size)} (${fmtSize(p.size)})</td><td>${p.encrypted ? "암호화" : ""}</td></tr>`).join("") + `</table>`;
  box.querySelectorAll("tr.click").forEach((tr) => (tr.onclick = () => {
    const p = S.partitions[tr.dataset.i];
    $("dump-addr").value = hex(p.offset); $("dump-size").value = hex(p.size);
    sel.value = String(fixed.length + +tr.dataset.i);
  }));
}

// hex 뷰어 (페이지 단위 4KB)
const PAGE = 4096;
function showDump(data, base, ref, title) {
  S.dump = { data, base, ref, title };
  S.hexPage = 0;
  // 불일치가 있으면 첫 불일치 페이지로
  if (ref) { const i = data.findIndex((b, k) => b !== ref[k]); if (i > 0) S.hexPage = Math.floor(i / PAGE); }
  renderHex();
  refreshButtons();
  $("sec-dump").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function renderHex() {
  const d = S.dump;
  if (!d) return;
  const pages = Math.max(1, Math.ceil(d.data.length / PAGE));
  S.hexPage = Math.max(0, Math.min(pages - 1, S.hexPage));
  $("hex-page").textContent = `${S.hexPage + 1}/${pages}`;
  $("dump-info").textContent = `${d.title} · ${hex(d.base)} ~ ${hex(d.base + d.data.length)} · ${fmtSize(d.data.length)}`;
  const start = S.hexPage * PAGE, end = Math.min(d.data.length, start + PAGE);
  const rows = [];
  for (let o = start; o < end; o += 16) {
    let h = "", a = "";
    for (let k = 0; k < 16; k++) {
      const i = o + k;
      if (i >= end) { h += "   "; continue; }
      const b = d.data[i];
      const diff = d.ref && d.ref[i] !== b;
      const cls = diff ? "diff" : b === 0 ? "z" : b === 0xff ? "ff" : "";
      const hx = b.toString(16).padStart(2, "0");
      h += (cls ? `<span class="${cls}">${hx}</span>` : hx) + (k === 7 ? "  " : " ");
      const ch = b >= 0x20 && b < 0x7f ? esc(String.fromCharCode(b)) : ".";
      a += diff ? `<span class="diff">${ch}</span>` : ch;
    }
    rows.push(`<span class="off">${(d.base + o).toString(16).toUpperCase().padStart(8, "0")}</span>  ${h} <span class="asc">${a}</span>`);
  }
  $("hex").innerHTML = rows.join("\n");
  $("hex").scrollTop = 0;
}
function saveDump() {
  const d = S.dump; if (!d) return;
  const chip = (S.chip || target().idfTarget).toLowerCase().replace(/[^a-z0-9]/g, "");
  const name = `dump_${chip}_${hex(d.base)}_${hex(d.data.length)}.bin`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([d.data], { type: "application/octet-stream" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  log(`저장: ${name}`, "o");
}

// ── 이벤트 연결 ──────────────────────────────────────────────────────────
function init() {
  if (!("serial" in navigator)) {
    $("no-serial").classList.remove("hidden");
    $("btn-port").disabled = true;
  }
  $("btn-port").onclick = connect;
  $("btn-disconnect").onclick = resetBoard;
  $("btn-flash").onclick = flash;
  $("btn-erase").onclick = eraseAll;
  $("btn-dump").onclick = dumpFromDevice;
  $("btn-ptable").onclick = readPartitionTable;
  $("btn-dump-save").onclick = saveDump;
  $("btn-log-clear").onclick = () => ($("log").textContent = "");
  $("hex-prev").onclick = () => { S.hexPage--; renderHex(); };
  $("hex-next").onclick = () => { S.hexPage++; renderHex(); };
  $("hex-goto").onchange = (e) => {
    const v = parseNum(e.target.value); if (v == null || !S.dump) return;
    const rel = v >= S.dump.base ? v - S.dump.base : v;
    S.hexPage = Math.floor(rel / PAGE); renderHex();
  };
  document.querySelectorAll("input[name=target]").forEach((r) => (r.onchange = () => {
    checkChipMatch(); renderFiles(); renderPartitions();
    log(`대상: ${target().label} (${target().chipName})`);
  }));

  $("btn-folder").onclick = () => $("in-folder").click();
  $("btn-files").onclick = () => $("in-files").click();
  $("btn-clear").onclick = () => { S.files = []; renderFiles(); };
  $("in-folder").onchange = async (e) => {
    const g = filesFromInput(e.target.files);
    if (g) await loadBuildFolder(g.get, g.root);
    e.target.value = "";
  };
  $("in-files").onchange = async (e) => {
    for (const f of e.target.files) await addFile(f);
    renderFiles();
    e.target.value = "";
  };

  const drop = $("sec-fw");
  ["dragenter", "dragover"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if (ev === "drop" || !e.relatedTarget) drop.classList.remove("over"); }));
  document.addEventListener("drop", async (e) => {
    if (S.busy) return;
    const items = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    const dir = items.find((i) => i.isDirectory);
    if (dir) { await loadBuildFolder(entryGetter(dir), dir.name); return; }
    for (const f of e.dataTransfer.files) if (/\.bin$/i.test(f.name)) await addFile(f);
    renderFiles();
  });

  renderPartitions();
  refreshButtons();
  log("ESPFlash 준비됨 — 대상 보드 선택 → 펌웨어 읽기 → 업로드", "i");
}
init();
