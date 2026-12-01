// ESPFlash 데스크톱(Electron) — 같은 웹 UI 를 내부 로컬 서버(server.js)로 띄워
// Web Serial(USB 업로드)과 /p4/* 프록시(WiFi 업로드)를 브라우저/Node 설치 없이 사용한다.
const { app, BrowserWindow, dialog, session, shell, Menu } = require("electron");
const path = require("path");
const { start } = require("./server.js");

const USB_NAMES = { "1a86": "WCH CH34x (P4 보드)", "303a": "Espressif 네이티브 USB (S3)", "10c4": "Silicon Labs CP210x", "0403": "FTDI" };
let win = null;

if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// Electron 은 Web Serial 포트 선택 창이 없다 → requestPort() 때 직접 목록을 보여 준다.
function setupSerial(ses) {
  ses.on("select-serial-port", async (event, ports, _wc, callback) => {
    event.preventDefault();
    if (!ports.length) {
      await dialog.showMessageBox(win, {
        type: "warning", title: "시리얼 포트", message: "연결된 시리얼 포트가 없습니다.",
        detail: "USB 케이블과 드라이버(CH343 등)를 확인한 뒤 다시 시도하세요.\nS3 네이티브 USB 는 리셋 직후 잠시 사라졌다가 다시 나타납니다.",
      });
      return callback("");
    }
    const label = (p) => {
      const vid = p.vendorId ? Number(p.vendorId).toString(16).padStart(4, "0") : "";
      const pid = p.productId ? Number(p.productId).toString(16).padStart(4, "0") : "";
      const kind = USB_NAMES[vid] || p.displayName || "";
      return `${p.portName}  —  ${kind}${vid ? `  (${vid}:${pid})` : ""}`;
    };
    const { response } = await dialog.showMessageBox(win, {
      type: "question", title: "시리얼 포트 선택", message: "연결할 포트를 선택하세요",
      buttons: [...ports.map(label), "취소"], cancelId: ports.length, noLink: true,
    });
    callback(response < ports.length ? ports[response].portId : "");
  });
  // 페이지(내부 localhost)에 serial 권한 허용
  ses.setPermissionCheckHandler((_wc, perm) => perm === "serial");
  ses.setDevicePermissionHandler((d) => d.deviceType === "serial");
}

async function createWindow() {
  const { port } = await start(0);   // 빈 포트 자동 할당 → 다른 ESPFlash/서버와 충돌 없음
  win = new BrowserWindow({
    width: 1600, height: 950, minWidth: 1000, minHeight: 640,
    title: "ESPFlash", backgroundColor: "#0f1216", autoHideMenuBar: true,
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  setupSerial(win.webContents.session);
  // 외부 링크는 기본 브라우저로
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
  console.log(`ESPFlash 내부 서버: http://127.0.0.1:${port}/`);
  win.loadURL(`http://127.0.0.1:${port}/`);
}

Menu.setApplicationMenu(Menu.buildFromTemplate([
  { label: "보기", submenu: [{ role: "reload", label: "새로고침" }, { role: "toggleDevTools", label: "개발자 도구" },
    { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
]));
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
