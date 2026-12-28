'use strict';
/**
 * EcclesiaGest — processo principal do programa desktop (Electron).
 *
 * Segurança (ver SECURITY.md):
 *  - a interface roda isolada: contextIsolation + sandbox, sem Node no renderer;
 *  - os arquivos são servidos pelo protocolo próprio app://ecclesiagest
 *    (nada de file://), só de dentro da pasta dist e com CSP estrita;
 *  - navegação, janelas novas, webview e permissões (câmera, microfone etc.)
 *    são bloqueadas; links externos só abrem no navegador se forem https
 *    de domínios conhecidos;
 *  - comprovantes (data:) são abertos no visualizador padrão do Windows
 *    a partir de um arquivo temporário, nunca dentro do app.
 */
const { app, BrowserWindow, protocol, session, shell, ipcMain, Menu, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const SCHEME = 'app';
const HOST = 'ecclesiagest';
const APP_ORIGIN = `${SCHEME}://${HOST}`;
const DIST_DIR = path.join(__dirname, '..', 'dist');
const DEV_URL = !app.isPackaged ? process.env.ECCLESIAGEST_DEV_URL : undefined;

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firebaseinstallations.googleapis.com https://firebase.googleapis.com",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Domínios que podem ser abertos no navegador do sistema.
const EXTERNAL_ALLOWED_HOSTS = new Set(['support.google.com', 'firebase.google.com']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

// No programa instalado, recusa abrir com chaves de depuração/injeção
// (ex.: --remote-debugging-port), que permitiriam a outro programa
// ler a tela e a sessão do usuário.
const FORBIDDEN_SWITCHES = [
  /^--remote-debugging-(port|pipe|address)/i,
  /^--inspect/i,
  /^--js-flags/i,
  /^--load-extension/i,
  /^--disable-web-security/i,
  /^--proxy-server/i,
  /^--host-rules/i,
  /^--host-resolver-rules/i,
  /^--ignore-certificate-errors/i,
];
if (app.isPackaged && process.argv.slice(1).some((a) => FORBIDDEN_SWITCHES.some((re) => re.test(a)))) {
  app.exit(1);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

// Uma janela só: abrir de novo traz a existente para a frente.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=()',
  };
}

/** Serve app://ecclesiagest/* a partir de dist/, sem permitir sair da pasta. */
function registerAppProtocol() {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== HOST) return new Response('Not found', { status: 404 });

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.normalize(path.join(DIST_DIR, rel));
    const inside = filePath === DIST_DIR || filePath.startsWith(DIST_DIR + path.sep);
    if (!inside) return new Response('Forbidden', { status: 403 });

    let target = filePath;
    try {
      const st = await fs.promises.stat(target);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      // Rotas internas do app (SPA) caem no index.html.
      if (path.extname(rel)) return new Response('Not found', { status: 404 });
      target = path.join(DIST_DIR, 'index.html');
    }

    const body = await fs.promises.readFile(target);
    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    return new Response(body, { status: 200, headers: securityHeaders(type) });
  });
}

const DATA_URL_RE = /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
const EXT_BY_TYPE = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'application/pdf': '.pdf' };

/** Abre comprovante/foto (data URL) no visualizador padrão do Windows. */
async function openDataUrlExternally(dataUrl) {
  const m = DATA_URL_RE.exec(dataUrl);
  if (!m) return false;
  const dir = path.join(os.tmpdir(), 'EcclesiaGest-comprovantes');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, `comprovante-${crypto.randomUUID()}${EXT_BY_TYPE[m[1]]}`);
  await fs.promises.writeFile(file, Buffer.from(m[3], 'base64'));
  const err = await shell.openPath(file);
  return !err;
}

function openExternalSafely(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:' && EXTERNAL_ALLOWED_HOSTS.has(u.hostname)) {
      shell.openExternal(u.toString());
      return true;
    }
  } catch {
    // URL inválida: ignora
  }
  return false;
}

function isAppUrl(rawUrl) {
  if (DEV_URL) return rawUrl.startsWith(DEV_URL);
  return rawUrl.startsWith(APP_ORIGIN + '/');
}

function hardenSession(ses) {
  // Nenhuma permissão de hardware/notificação é concedida.
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  // Downloads só pelos fluxos do próprio app (exportar Excel/PDF): pergunta onde salvar.
  ses.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: 'Salvar arquivo' });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#F5F8FC',
    title: 'EcclesiaGest',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
      devTools: !app.isPackaged,
    },
  });

  const wc = mainWindow.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('data:')) {
      openDataUrlExternally(url).catch(() => {});
    } else {
      openExternalSafely(url);
    }
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      if (url.startsWith('data:')) openDataUrlExternally(url).catch(() => {});
      else openExternalSafely(url);
    }
  });
  wc.on('will-redirect', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(DEV_URL || `${APP_ORIGIN}/index.html`);
}

// Bloqueio global: nenhuma webview/janela extra em qualquer webContents.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// --- IPC: só o mínimo, validando a origem de quem chama ---
function fromApp(event) {
  const frameUrl = event.senderFrame && event.senderFrame.url;
  return typeof frameUrl === 'string' && isAppUrl(frameUrl);
}

ipcMain.handle('session:clear', async (event) => {
  if (!fromApp(event)) return false;
  await session.defaultSession.clearStorageData({
    storages: ['cookies', 'indexdb', 'localstorage', 'cachestorage', 'serviceworkers'],
  });
  await session.defaultSession.clearCache();
  return true;
});

ipcMain.handle('app:info', (event) => {
  if (!fromApp(event)) return null;
  return { version: app.getVersion(), platform: process.platform };
});

ipcMain.handle('file:open-data-url', async (event, dataUrl) => {
  if (!fromApp(event) || typeof dataUrl !== 'string') return false;
  return openDataUrlExternally(dataUrl);
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  hardenSession(session.defaultSession);
  if (!DEV_URL) registerAppProtocol();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

process.on('uncaughtException', (err) => {
  console.error(err);
  dialog.showErrorBox('EcclesiaGest', 'Ocorreu um erro inesperado. Feche e abra o programa novamente.');
});
