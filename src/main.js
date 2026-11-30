// FrameApp — free screen recorder & screenshot tool for Windows.
// Main process: windows, tray, hotkeys, the capture flow and video processing (ffmpeg).
'use strict';

const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, session, dialog, shell,
  clipboard, ClipboardItem, nativeImage, globalShortcut, Tray, Menu, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const APP_NAME = 'FrameApp';
const APP_ID = 'com.frameapp.app';

// Developer self-tests run in an isolated profile, so they never touch real settings.
const TEST_DIR = process.env.FRAMEAPP_SELFTEST || process.env.FRAMEAPP_UISHOTS || '';

app.setName(APP_NAME);
if (TEST_DIR) app.setPath('userData', path.join(TEST_DIR, 'profile'));
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
app.setAppUserModelId(APP_ID);

// ffmpeg ships with the app. When packaged it lives outside the asar archive.
let ffmpegPath = require('ffmpeg-static');
if (ffmpegPath) ffmpegPath = ffmpegPath.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

const ASSETS = path.join(__dirname, '..', 'assets');
const ICON = path.join(ASSETS, 'icon.png');
const PRELOAD = path.join(__dirname, 'preload.js');
const page = (name) => path.join(__dirname, 'renderer', name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const webPreferences = (extra = {}) => ({
  preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, ...extra,
});

// ------------------------------------------------------------------ settings
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const defaults = () => ({
  saveDir: path.join(app.getPath('videos'), APP_NAME),
  askLocation: false,
  lastAskDir: null,
  mode: 'full', //            full | region
  systemAudio: true,
  mic: false,
  micDeviceId: 'default',
  sysVolume: 1, //            0..2
  micVolume: 1, //            0..2
  fps: 30, //                 30 | 60
  quality: 'high', //         normal | high | max
  countdown: true,
  hideOnRecord: true,
  displayId: 'auto',
  controlsMode: 'mini', //    mini | hidden
  controlsPos: null,
  dockEnabled: true,
  dockPos: null,
  dockCollapsed: false,
});
let settings = null;

function sanitizeSettings(raw) {
  const d = defaults();
  const s = { ...d, ...(raw && typeof raw === 'object' ? raw : {}) };
  const oneOf = (key, allowed) => { if (!allowed.includes(s[key])) s[key] = d[key]; };
  oneOf('mode', ['full', 'region']);
  oneOf('fps', [30, 60]);
  oneOf('quality', ['normal', 'high', 'max']);
  oneOf('controlsMode', ['mini', 'hidden']);
  for (const key of ['sysVolume', 'micVolume']) {
    const v = Number(s[key]);
    s[key] = Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : 1;
  }
  for (const key of ['askLocation', 'systemAudio', 'mic', 'countdown', 'hideOnRecord', 'dockEnabled', 'dockCollapsed']) {
    s[key] = !!s[key];
  }
  if (typeof s.saveDir !== 'string' || !s.saveDir.trim()) s.saveDir = d.saveDir;
  return s;
}
function loadSettings() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')); } catch { /* first run */ }
  settings = sanitizeSettings(raw);
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(settings, null, 2));
  } catch (e) {
    console.error('[FrameApp] could not save settings:', e);
  }
}

// The Print Screen key is deliberately left to Windows.
const HOTKEYS = { record: 'CommandOrControl+Shift+F9', shot: 'CommandOrControl+Shift+F10' };
const hotkeyStatus = {};

// ------------------------------------------------------------------ helpers
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, -ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// Moves a file, also across drives. Retries briefly while Windows still holds the file open.
async function moveFile(src, dest) {
  if (samePath(src, dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      try {
        fs.renameSync(src, dest);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        fs.copyFileSync(src, dest);
        fs.unlinkSync(src);
      }
      return;
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code) || attempt >= 12) throw e;
      await sleep(150);
    }
  }
}

// Sends a file to the Recycle Bin (retrying while it is busy), deleting it as a last resort.
let trashImpl = (p) => shell.trashItem(p);
async function removeFile(p) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try { await trashImpl(p); return true; } catch { await sleep(150); }
  }
  try { fs.unlinkSync(p); return true; } catch { return !fs.existsSync(p); }
}

function fileInfo(p) {
  const st = fs.statSync(p);
  const ext = path.extname(p).toLowerCase();
  return {
    path: p,
    url: `${pathToFileURL(p).href}?v=${Math.round(st.mtimeMs)}`,
    name: path.basename(p),
    isVideo: ['.mp4', '.webm', '.mkv', '.mov'].includes(ext),
    size: st.size,
    mtime: st.mtimeMs,
  };
}
function notify(body) {
  try { new Notification({ title: APP_NAME, body, icon: ICON }).show(); } catch { /* notifications unavailable */ }
}
function matchSource(sources, display) {
  return sources.find((s) => s.display_id === String(display.id))
    || sources[screen.getAllDisplays().findIndex((d) => d.id === display.id)]
    || sources[0];
}
function cursorDisplay() { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); }
function targetDisplay() {
  if (settings.displayId !== 'auto') {
    const d = screen.getAllDisplays().find((x) => String(x.id) === String(settings.displayId));
    if (d) return d;
  }
  return cursorDisplay();
}
function isMainVisible() {
  return !!mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized();
}

// Makes sure the save folder exists. Falls back to the default folder if it is unavailable
// (for example an unplugged USB drive).
function ensureSaveDir() {
  try {
    fs.mkdirSync(settings.saveDir, { recursive: true });
  } catch (e) {
    const fallback = defaults().saveDir;
    if (samePath(settings.saveDir, fallback)) throw e;
    settings.saveDir = fallback;
    saveSettings();
    broadcastSettings();
    fs.mkdirSync(fallback, { recursive: true });
    notify(`The save folder was not available, so captures now go to ${fallback}`);
  }
}

// Removes leftovers of earlier sessions (e.g. after a crash) from the temp folder.
function cleanTemp() {
  try {
    const dir = os.tmpdir();
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!/^frameapp-(rec|shot)-\d+\.(bin|png)$/.test(name)) continue;
      const p = path.join(dir, name);
      try { if (now - fs.statSync(p).mtimeMs > 6 * 3600 * 1000) fs.unlinkSync(p); } catch { /* in use */ }
    }
  } catch { /* temp folder unreadable */ }
}

// Windows: a capture-protected window that is hidden and shown again turns into a BLACK box
// in screen captures. Re-applying the protection after every show fixes it.
function reprotect(w) {
  if (!w || w.isDestroyed()) return;
  w.setContentProtection(false);
  w.setContentProtection(true);
}

// ------------------------------------------------------------------ main window & tray
let mainWin = null;
let tray = null;
let trayHintShown = false;
let sessionEnding = false;

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 460, height: 720, minWidth: 420, minHeight: 600,
    frame: false, backgroundColor: '#0b0a12', show: false, icon: ICON, title: APP_NAME,
    webPreferences: webPreferences(),
  });
  mainWin.loadFile(page('main.html'));
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.on('query-session-end', () => { sessionEnding = true; app.isQuitting = true; });
  mainWin.on('closed', () => { mainWin = null; });
  mainWin.on('close', (e) => {
    if (app.isQuitting) return;
    e.preventDefault(); // keep running in the tray so the shortcuts keep working
    mainWin.hide();
    if (!trayHintShown && tray) {
      trayHintShown = true;
      tray.displayBalloon({
        iconType: 'info',
        title: `${APP_NAME} is still running`,
        content: 'It stays in the tray so your shortcuts keep working. Right-click the tray icon and choose Quit to exit.',
      });
    }
  });
}
function showMain() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}
function revealMain(inactive = false) {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (inactive) mainWin.showInactive(); else mainWin.show();
}
function hideMain() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.hide();
}

function trayImage(recording) {
  return nativeImage.createFromPath(path.join(ASSETS, recording ? 'tray-rec.png' : 'tray.png'));
}
function createTray() {
  tray = new Tray(trayImage(false));
  tray.__recording = false;
  // While recording, a click on the tray icon stops the recording.
  tray.on('click', () => (isRecording() ? stopRecording(false) : showMain()));
  updateTray();
}
function updateTray() {
  if (!tray) return;
  const recording = isRecording();
  const busy = state !== 'idle';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Show ${APP_NAME}`, click: showMain },
    { type: 'separator' },
    { label: recording ? 'Stop recording' : 'Start recording', enabled: recording || !busy, click: toggleRecording },
    { label: 'Take screenshot', enabled: !busy, click: takeScreenshot },
    { label: 'Open captures folder', click: openSaveDir },
    { label: 'Desktop toolbar', type: 'checkbox', checked: !!settings.dockEnabled, click: (item) => setDockEnabled(item.checked) },
    { type: 'separator' },
    { label: 'Quit', click: quitApp },
  ]));
  tray.setToolTip(recording ? `${APP_NAME} — recording (click to stop, or Ctrl+Shift+F9)` : APP_NAME);
  if (tray.__recording !== recording) {
    tray.__recording = recording;
    tray.setImage(trayImage(recording));
  }
}
function openSaveDir() {
  try { ensureSaveDir(); } catch { /* shown below */ }
  return shell.openPath(settings.saveDir);
}

// ------------------------------------------------------------------ recorder (hidden window)
let recorderWin = null;
async function ensureRecorder() {
  if (recorderWin && !recorderWin.isDestroyed()) return;
  recorderWin = new BrowserWindow({
    show: false, width: 200, height: 200, skipTaskbar: true,
    webPreferences: webPreferences({ backgroundThrottling: false }),
  });
  recorderWin.webContents.on('render-process-gone', () => {
    recorderWin = null;
    if (rec) discardRecording('The recorder stopped unexpectedly. Please try again.');
  });
  await recorderWin.loadFile(page('recorder.html'));
}
function recorderCall(code) {
  if (!recorderWin || recorderWin.isDestroyed()) return Promise.resolve(null);
  return recorderWin.webContents.executeJavaScript(code).catch(() => null);
}
const recorderStop = (discard) => recorderCall(`window.__frameappStop(${!!discard})`);

// ------------------------------------------------------------------ recording timer bar
// A small bar shown while recording. It is excluded from captures and never takes focus.
let controlsWin = null;
let lastCtl = null;
const CTL_W = 282;
const CTL_H = 44;

function controlsPosition(display) {
  const p = settings.controlsPos;
  const fits = p && screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    return p.x >= wa.x && p.y >= wa.y && p.x + CTL_W <= wa.x + wa.width && p.y + CTL_H <= wa.y + wa.height;
  });
  if (fits) return p;
  const wa = display.workArea; // default: bottom-right corner
  return { x: Math.round(wa.x + wa.width - CTL_W - 14), y: Math.round(wa.y + wa.height - CTL_H - 14) };
}
function showControls(display) {
  closeControls();
  lastCtl = null;
  if (settings.controlsMode === 'hidden') return;
  const pos = controlsPosition(display);
  controlsWin = new BrowserWindow({
    x: pos.x, y: pos.y, width: CTL_W, height: CTL_H,
    frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true,
    hasShadow: false, maximizable: false, minimizable: false, fullscreenable: false,
    focusable: false, title: `${APP_NAME} recording`,
    webPreferences: webPreferences(),
  });
  controlsWin.setAlwaysOnTop(true, 'screen-saver');
  controlsWin.setContentProtection(true);
  controlsWin.on('show', () => reprotect(controlsWin));
  controlsWin.loadFile(page('controls.html'));
  controlsWin.on('moved', () => {
    if (!controlsWin) return;
    const b = controlsWin.getBounds();
    settings.controlsPos = { x: b.x, y: b.y };
    saveSettings();
  });
  controlsWin.on('closed', () => { controlsWin = null; });
}
function closeControls() {
  if (controlsWin && !controlsWin.isDestroyed()) controlsWin.destroy();
  controlsWin = null;
}
function ctl(message) {
  lastCtl = { ...message, audio: rec ? rec.audio : null };
  if (controlsWin && !controlsWin.isDestroyed()) controlsWin.webContents.send('ctl:state', lastCtl);
}

// ------------------------------------------------------------------ region frame
// Dashed border around the recorded area. Click-through and excluded from captures.
let frameWin = null;
function showFrame(display, region) {
  hideFrame();
  const b = display.bounds;
  const pad = 4;
  frameWin = new BrowserWindow({
    x: Math.round(b.x + region.x - pad), y: Math.round(b.y + region.y - pad),
    width: Math.round(region.width + pad * 2), height: Math.round(region.height + pad * 2),
    frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true,
    hasShadow: false, focusable: false, enableLargerThanScreen: true,
    webPreferences: webPreferences(),
  });
  frameWin.setAlwaysOnTop(true, 'screen-saver');
  frameWin.setIgnoreMouseEvents(true);
  frameWin.setContentProtection(true);
  frameWin.loadFile(page('frame.html'));
  frameWin.on('closed', () => { frameWin = null; });
}
function hideFrame() {
  if (frameWin && !frameWin.isDestroyed()) frameWin.destroy();
  frameWin = null;
}

// ------------------------------------------------------------------ desktop toolbar (dock)
// Floats above other apps, never shows up in captures and never steals focus from games.
let dockWin = null;
let dockHiddenForSelection = false;
const DOCK_W = 28;
const DOCK_H = 176;
const DOCK_H_COLLAPSED = 50;
const dockHeight = () => (settings.dockCollapsed ? DOCK_H_COLLAPSED : DOCK_H);

function dockDefaultPos() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - DOCK_W - 6, y: Math.max(wa.y, wa.y + wa.height - DOCK_H - 110) };
}
function dockPosValid(p, h) {
  return !!p && screen.getAllDisplays().some((d) => {
    const b = d.bounds;
    return p.x >= b.x - 2 && p.y >= b.y - 2 && p.x + DOCK_W <= b.x + b.width + 2 && p.y + h <= b.y + b.height + 2;
  });
}
function createDock() {
  if (dockWin && !dockWin.isDestroyed()) return;
  const h = dockHeight();
  const pos = dockPosValid(settings.dockPos, h) ? settings.dockPos : dockDefaultPos();
  dockWin = new BrowserWindow({
    x: pos.x, y: pos.y, width: DOCK_W, height: h,
    frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true,
    hasShadow: false, maximizable: false, minimizable: false, fullscreenable: false,
    focusable: false, show: false, title: `${APP_NAME} toolbar`,
    webPreferences: webPreferences(),
  });
  dockWin.setAlwaysOnTop(true, 'pop-up-menu');
  dockWin.setContentProtection(true);
  dockWin.loadFile(page('dock.html'));
  dockWin.once('ready-to-show', () => {
    if (!dockWin) return;
    dockWin.showInactive();
    reprotect(dockWin);
  });
  dockWin.on('show', () => reprotect(dockWin));
  dockWin.on('moved', () => {
    if (!dockWin) return;
    const b = dockWin.getBounds();
    const wa = screen.getDisplayMatching(b).workArea;
    let { x, y } = b;
    if (x - wa.x < 36) x = wa.x + 4; // snap to the screen edges
    if (wa.x + wa.width - (x + b.width) < 36) x = wa.x + wa.width - b.width - 4;
    y = Math.min(Math.max(y, wa.y + 4), wa.y + wa.height - b.height - 4);
    if (x !== b.x || y !== b.y) dockWin.setBounds({ x, y, width: b.width, height: b.height });
    settings.dockPos = { x, y };
    saveSettings();
  });
  dockWin.on('closed', () => { dockWin = null; });
}
function destroyDock() {
  if (dockWin && !dockWin.isDestroyed()) dockWin.destroy();
  dockWin = null;
}
function setDockEnabled(on) {
  settings.dockEnabled = !!on;
  saveSettings();
  if (on) createDock(); else destroyDock();
  broadcastSettings();
  updateTray();
}
function setDockCollapsed(collapsed) {
  settings.dockCollapsed = !!collapsed;
  saveSettings();
  if (!dockWin) return;
  const b = dockWin.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const h = dockHeight();
  dockWin.setBounds({ x: b.x, y: Math.min(b.y, wa.y + wa.height - h - 4), width: DOCK_W, height: h });
}
function hideDockForSelection() {
  if (dockWin && dockWin.isVisible()) {
    dockWin.hide();
    dockHiddenForSelection = true;
  }
}
function restoreDock() {
  if (dockHiddenForSelection && dockWin && !dockWin.isDestroyed()) {
    dockWin.showInactive();
    reprotect(dockWin);
  }
  dockHiddenForSelection = false;
}
function sendDock(channel, ...args) {
  if (dockWin && !dockWin.isDestroyed()) dockWin.webContents.send(channel, ...args);
}
function broadcastSettings() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('settings:changed', settings);
  sendDock('settings:changed', settings);
}

// ------------------------------------------------------------------ app state
// idle | selecting | countdown | starting | recording | paused | stopping | processing
let state = 'idle';
const isRecording = () => state === 'recording' || state === 'paused';
function setState(next) {
  state = next;
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('app:state', next);
  sendDock('app:state', next);
  updateTray();
}
function notifyGallery() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('gallery:changed');
}

// ------------------------------------------------------------------ area selection
let overlayWin = null;
let overlayInit = null;
let overlayResolve = null;
let overlayShow = null;
let regionSelector = null; // replaced by the self-test

function selectRegion(display, init) {
  if (regionSelector) return regionSelector(display, init);
  return new Promise((resolve) => {
    const b = display.bounds;
    overlayInit = { ...init, width: b.width, height: b.height };
    hideDockForSelection();
    overlayResolve = (rect) => { restoreDock(); resolve(rect); };
    overlayWin = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      frame: false, transparent: true, resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false, fullscreenable: false, enableLargerThanScreen: true,
      title: `${APP_NAME} selection`,
      webPreferences: webPreferences(),
    });
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.setBounds(b);
    overlayWin.loadFile(page('overlay.html'));
    let shown = false;
    overlayShow = () => {
      if (shown || !overlayWin || overlayWin.isDestroyed()) return;
      shown = true;
      overlayWin.show();
      overlayWin.focus();
      overlayWin.moveTop();
    };
    setTimeout(() => overlayShow && overlayShow(), 2500); // safety net if the page is slow
    overlayWin.on('closed', () => {
      overlayWin = null;
      overlayShow = null;
      if (overlayResolve) { const done = overlayResolve; overlayResolve = null; done(null); }
    });
  });
}
ipcMain.handle('overlay:init', () => overlayInit);
ipcMain.on('overlay:ready', () => overlayShow && overlayShow());
ipcMain.on('overlay:result', (_e, rect) => {
  const done = overlayResolve;
  overlayResolve = null;
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy();
  if (done) done(rect);
});

// ------------------------------------------------------------------ screenshots
async function captureDisplay(display) {
  const sf = display.scaleFactor;
  const size = { width: Math.round(display.bounds.width * sf), height: Math.round(display.bounds.height * sf) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const src = matchSource(sources, display);
  if (!src || src.thumbnail.isEmpty()) throw new Error('The screen could not be captured.');
  return src.thumbnail;
}

async function takeScreenshot() {
  if (state !== 'idle') return;
  setState('selecting');
  const wasVisible = isMainVisible();
  const display = cursorDisplay();
  try {
    if (wasVisible) { hideMain(); await sleep(220); }
    const img = await captureDisplay(display);
    const tmp = path.join(os.tmpdir(), `frameapp-shot-${Date.now()}.png`);
    fs.writeFileSync(tmp, img.toPNG());
    let region;
    try { region = await selectRegion(display, { kind: 'shot', bg: pathToFileURL(tmp).href }); }
    finally { fs.unlink(tmp, () => {}); }
    if (!region) {
      setState('idle');
      if (wasVisible) revealMain();
      return;
    }
    const size = img.getSize();
    const sx = size.width / display.bounds.width;
    const sy = size.height / display.bounds.height;
    const crop = img.crop({
      x: Math.round(region.x * sx),
      y: Math.round(region.y * sy),
      width: Math.max(1, Math.round(region.width * sx)),
      height: Math.max(1, Math.round(region.height * sy)),
    });
    ensureSaveDir();
    let file = uniquePath(path.join(settings.saveDir, `${APP_NAME}_${stamp()}.png`));
    fs.writeFileSync(file, crop.toPNG());
    setState('idle');
    file = await maybeAskLocation(file);
    if (wasVisible) revealMain(true);
    openPreview(file);
    notifyGallery();
  } catch (e) {
    setState('idle');
    if (wasVisible) revealMain();
    dialog.showErrorBox(APP_NAME, `Couldn't take the screenshot:\n${e.message || e}`);
  }
}

async function maybeAskLocation(file) {
  if (!settings.askLocation) return file;
  const isPng = path.extname(file).toLowerCase() === '.png';
  const r = await dialog.showSaveDialog({
    title: 'Where do you want to save it?',
    defaultPath: path.join(settings.lastAskDir || settings.saveDir, path.basename(file)),
    filters: [isPng ? { name: 'PNG image', extensions: ['png'] } : { name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (r.canceled || !r.filePath) return file;
  try {
    await moveFile(file, r.filePath);
    settings.lastAskDir = path.dirname(r.filePath);
    saveSettings();
    return r.filePath;
  } catch (e) {
    dialog.showErrorBox(APP_NAME, `Couldn't move the file, so it stayed in the default folder:\n${e.message}`);
    return file;
  }
}

// ------------------------------------------------------------------ video recording
let pendingSource = null; // screen handed to getDisplayMedia
let rec = null; //           the current recording
let recCounter = 0;
let lastOutput = null;
let quitAfterSave = false;

function elapsedMs(r) {
  if (!r || !r.startedAt) return 0;
  return (r.pauseStart || Date.now()) - r.startedAt - r.pausedMs;
}
function toggleRecording() {
  if (state === 'idle') startRecording();
  else if (isRecording() || state === 'countdown' || state === 'starting') stopRecording(false);
}
function closeStream(r) {
  return new Promise((resolve) => {
    if (!r.stream || r.stream.closed || r.stream.destroyed) return resolve();
    r.stream.end(resolve);
  });
}

async function startRecording(forceRegion = false) {
  if (state !== 'idle') return;
  setState('selecting');
  const wasVisible = isMainVisible();
  let display = targetDisplay();
  let region = null;
  try {
    if (settings.mode === 'region' || forceRegion === true) {
      display = cursorDisplay();
      if (wasVisible) { hideMain(); await sleep(150); }
      region = await selectRegion(display, { kind: 'record' });
      if (!region) {
        setState('idle');
        if (wasVisible) revealMain();
        return;
      }
      const b = display.bounds;
      if (region.width * region.height >= b.width * b.height * 0.985) region = null; // whole screen
    } else if (wasVisible && settings.hideOnRecord) {
      hideMain();
    }

    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    pendingSource = matchSource(sources, display);
    if (!pendingSource) throw new Error('No screen to record was found.');
    ensureSaveDir();

    const sf = display.scaleFactor;
    const pixels = display.bounds.width * sf * display.bounds.height * sf;
    const bitsPerPixel = { normal: 0.07, high: 0.12, max: 0.2 }[settings.quality];
    const bitrate = Math.min(50e6, Math.max(3e6, Math.round(pixels * settings.fps * bitsPerPixel)));

    const r = {
      id: ++recCounter, display, region, wasVisible,
      tmpFile: path.join(os.tmpdir(), `frameapp-rec-${Date.now()}.bin`),
      startedAt: 0, pausedMs: 0, pauseStart: 0, aborted: false, discard: false, audio: null, info: null, timer: null,
    };
    r.stream = fs.createWriteStream(r.tmpFile);
    r.stream.on('error', (e) => console.error('[FrameApp] write error:', e));
    rec = r;

    await ensureRecorder();
    if (region) showFrame(display, region);
    showControls(display);

    if (settings.countdown) {
      setState('countdown');
      for (let n = 3; n >= 1; n--) {
        ctl({ state: 'countdown', n });
        await sleep(1000);
        if (rec !== r || r.aborted) { if (rec === r) await discardRecording(); return; }
      }
    }
    setState('starting');
    ctl({ state: 'starting' });
    r.timer = setTimeout(() => {
      if (rec === r && state === 'starting') discardRecording("The screen capture didn't start. Please try again.");
    }, 15000);
    const opts = {
      recId: r.id,
      sourceId: pendingSource.id,
      systemAudio: !!settings.systemAudio,
      mic: !!settings.mic,
      micDeviceId: settings.micDeviceId,
      sysVol: settings.sysVolume,
      micVol: settings.micVolume,
      fps: settings.fps,
      bitrate,
    };
    // userGesture = true: getDisplayMedia needs a user activation.
    recorderWin.webContents.executeJavaScript(`window.__frameappStart(${JSON.stringify(opts)})`, true).catch(() => {});
  } catch (e) {
    await discardRecording(`Couldn't start recording:\n${e.message || e}`);
  }
}

// Ends the current recording without saving it (cancel, errors and timeouts).
async function discardRecording(message) {
  const r = rec;
  rec = null;
  if (r) {
    clearTimeout(r.timer);
    recorderStop(true);
    await closeStream(r);
    fs.unlink(r.tmpFile, () => {});
  }
  hideFrame();
  closeControls();
  setState('idle');
  if ((r && r.wasVisible) || (!r && message)) revealMain();
  if (message) dialog.showErrorBox(APP_NAME, message);
  if (quitAfterSave) finishQuit();
}

function stopRecording(discard = false) {
  const r = rec;
  if (!r) return;
  if (state === 'countdown') { r.aborted = true; return; }
  if (!['recording', 'paused', 'starting'].includes(state)) return;
  r.discard = !!discard || state === 'starting'; // nothing was recorded yet while starting
  clearTimeout(r.timer);
  setState('stopping');
  ctl({ state: 'stopping' });
  recorderStop(r.discard);
  // Safety net: if the recorder never answers, still process what was written.
  r.timer = setTimeout(() => {
    if (rec !== r) return;
    onRecStopped({ recId: r.id, mime: r.info && r.info.mime, hasAudio: r.info && r.info.hasAudio, discarded: r.discard });
  }, 20000);
}
function pauseRecording() {
  if (state !== 'recording' || !rec) return;
  rec.pauseStart = Date.now();
  recorderCall('window.__frameappPause()');
  setState('paused');
  ctl({ state: 'paused', elapsed: elapsedMs(rec) });
}
function resumeRecording() {
  if (state !== 'paused' || !rec) return;
  rec.pausedMs += Date.now() - rec.pauseStart;
  rec.pauseStart = 0;
  recorderCall('window.__frameappResume()');
  setState('recording');
  ctl({ state: 'recording', elapsed: elapsedMs(rec) });
}
async function setRecordingAudio(patch) {
  const res = await recorderCall(`window.__frameappAudio(${JSON.stringify(patch)})`);
  if (!res || !rec) return null;
  rec.audio = res;
  Object.assign(settings, { systemAudio: res.sys, mic: res.mic, sysVolume: res.sysVol, micVolume: res.micVol });
  saveSettings();
  broadcastSettings();
  ctl({ state: state === 'paused' ? 'paused' : 'recording', elapsed: elapsedMs(rec) });
  return res;
}

const isCurrent = (msg) => !!rec && !!msg && msg.recId === rec.id;
ipcMain.handle('rec:chunk', (_e, recId, buf) => new Promise((resolve) => {
  if (!rec || recId !== rec.id || !rec.stream || rec.stream.destroyed) return resolve(false);
  rec.stream.write(Buffer.from(buf), () => resolve(true));
}));
ipcMain.on('rec:started', (_e, info) => {
  if (!isCurrent(info) || state !== 'starting') return;
  clearTimeout(rec.timer);
  rec.startedAt = Date.now();
  rec.info = info;
  rec.audio = info.audio;
  setState('recording');
  ctl({ state: 'recording', elapsed: 0 });
});
ipcMain.on('rec:levels', (_e, levels) => {
  if (!isCurrent(levels)) return;
  if (controlsWin && !controlsWin.isDestroyed()) controlsWin.webContents.send('ctl:levels', levels);
  sendDock('ctl:levels', levels);
});
ipcMain.on('rec:warn', (_e, msg) => { if (isCurrent(msg)) notify(msg.message); });
ipcMain.on('rec:error', (_e, msg) => {
  if (!isCurrent(msg)) return;
  // Before anything was recorded there is nothing to save. Later errors still save what we have.
  if (msg.fatal || state === 'starting') discardRecording(`Couldn't start recording:\n${msg.message}`);
  else notify(`Recording problem: ${msg.message}`);
});
ipcMain.on('rec:stopped', (_e, info) => { if (isCurrent(info)) onRecStopped(info); });

ipcMain.on('ctl:pause', pauseRecording);
ipcMain.on('ctl:resume', resumeRecording);
ipcMain.on('ctl:stop', () => stopRecording(false));
ipcMain.on('ctl:cancel', () => stopRecording(true));
ipcMain.handle('ctl:get', () => lastCtl);
ipcMain.handle('ctl:audio', (_e, patch) => (isRecording() ? setRecordingAudio(patch) : null));

function runFfmpeg(args, onTime) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      reject(new Error('The video converter (ffmpeg) is missing.'));
      return;
    }
    const proc = spawn(ffmpegPath, ['-hide_banner', '-y', ...args], { windowsHide: true });
    let log = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      log = (log + s).slice(-8000);
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
      if (m && onTime) onTime(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(log.slice(-1500)))));
  });
}

// Converts the raw MediaRecorder output into a clean MP4 (H.264 + AAC), cropping it for area recordings.
async function transcode(r, info, out, onTime) {
  const crf = { normal: '23', high: '20', max: '17' }[settings.quality];
  const encode = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf, '-pix_fmt', 'yuv420p'];
  const audio = info.hasAudio ? ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'] : ['-an'];
  const tail = ['-movflags', '+faststart', out];
  const input = ['-i', r.tmpFile];
  if (r.region) {
    const b = r.display.bounds;
    const g = r.region;
    const f = (n) => n.toFixed(6);
    const crop = `crop=w=round(iw*${f(g.width / b.width)}/2)*2:h=round(ih*${f(g.height / b.height)}/2)*2`
      + `:x=round(iw*${f(g.x / b.width)}):y=round(ih*${f(g.y / b.height)})`;
    return runFfmpeg([...input, '-vf', crop, ...encode, ...audio, ...tail], onTime);
  }
  const reencode = () => runFfmpeg([...input, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', ...encode, ...audio, ...tail], onTime);
  if (/avc1|h264/i.test(info.mime || '')) {
    try { return await runFfmpeg([...input, '-c:v', 'copy', ...audio, ...tail], onTime); } catch { /* fall back */ }
  }
  return reencode();
}

async function onRecStopped(info) {
  const r = rec;
  if (!r) return;
  if (r.discard || info.discarded || !r.startedAt) {
    await discardRecording();
    return;
  }
  rec = null;
  clearTimeout(r.timer);
  await closeStream(r);
  hideFrame();
  const duration = elapsedMs(r) / 1000;
  setState('processing');
  ctl({ state: 'processing', progress: 0 });
  let out = null;
  try {
    ensureSaveDir();
    out = uniquePath(path.join(settings.saveDir, `${APP_NAME}_${stamp(new Date(r.startedAt))}.mp4`));
    await transcode(r, info, out, (t) => ctl({ state: 'processing', progress: duration > 0 ? Math.min(99, (t / duration) * 100) : 0 }));
    fs.unlink(r.tmpFile, () => {});
    lastOutput = { out, info, duration };
    closeControls();
    setState('idle');
    if (quitAfterSave) {
      notify(`Recording saved to ${out}`);
      finishQuit();
      return;
    }
    out = await maybeAskLocation(out);
    if (r.wasVisible) revealMain(true);
    openPreview(out);
    notifyGallery();
  } catch (e) {
    if (out) fs.unlink(out, () => {});
    closeControls();
    setState('idle');
    if (r.wasVisible) revealMain();
    let raw = r.tmpFile;
    try {
      raw = uniquePath(path.join(settings.saveDir, `${APP_NAME}_${stamp()}_raw.${/mp4/.test(info.mime || '') ? 'mp4' : 'webm'}`));
      await moveFile(r.tmpFile, raw);
    } catch { raw = r.tmpFile; }
    dialog.showErrorBox(APP_NAME, `Couldn't convert the video to MP4. Your raw recording is safe here:\n${raw}\n\n${String(e.message || e).slice(-600)}`);
    notifyGallery();
    if (quitAfterSave) finishQuit();
  }
}

// ------------------------------------------------------------------ preview / editor windows
const previews = new Map(); // normalized path -> window
const keyOf = (p) => path.resolve(p).toLowerCase();

function openPreview(file) {
  const existing = previews.get(keyOf(file));
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }
  const w = new BrowserWindow({
    width: 1120, height: 780, minWidth: 680, minHeight: 480,
    frame: false, backgroundColor: '#0b0a12', show: false, icon: ICON, title: APP_NAME,
    webPreferences: webPreferences(),
  });
  w.__file = file;
  previews.set(keyOf(file), w);
  w.loadFile(page('preview.html'));
  w.once('ready-to-show', () => { w.show(); w.focus(); });
  w.on('query-session-end', () => { sessionEnding = true; app.isQuitting = true; });
  w.on('close', (e) => {
    if (w.__allowClose || sessionEnding) return;
    e.preventDefault(); // let the page save pending annotations first
    if (w.__closing) return;
    w.__closing = true;
    w.webContents.send('preview:flush');
    setTimeout(() => finishPreviewClose(w), 3000);
  });
  w.on('closed', () => {
    for (const [k, v] of previews) if (v === w) previews.delete(k);
  });
  return w;
}
function finishPreviewClose(w) {
  if (!w || w.isDestroyed() || w.__allowClose) return;
  w.__allowClose = true;
  w.close();
  if (app.isQuitting) app.quit(); // the quit was paused for this window
}
function setPreviewFile(w, file) {
  for (const [k, v] of previews) if (v === w) previews.delete(k);
  w.__file = file;
  previews.set(keyOf(file), w);
}
const winOf = (e) => BrowserWindow.fromWebContents(e.sender);
const previewFile = (e) => { const w = winOf(e); return w && w.__file; };
const dataUrlToBuffer = (dataUrl) => Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');

ipcMain.handle('preview:info', (e) => {
  try { return fileInfo(previewFile(e)); } catch { return null; }
});
ipcMain.handle('preview:write-image', (e, dataUrl) => {
  const file = previewFile(e);
  fs.writeFileSync(file, dataUrlToBuffer(dataUrl));
  notifyGallery();
  return fileInfo(file);
});
ipcMain.handle('preview:copy-image', async (_e, dataUrl) => {
  const png = dataUrlToBuffer(dataUrl);
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
  return true;
});
// Puts the file itself on the clipboard (paste it into Discord, a chat or a folder).
ipcMain.handle('preview:copy-file', (e) => new Promise((resolve) => {
  const file = String(previewFile(e) || '').replace(/'/g, "''");
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const proc = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', `Set-Clipboard -LiteralPath '${file}'`], { windowsHide: true });
  proc.on('close', (code) => resolve(code === 0));
  proc.on('error', () => resolve(false));
}));
ipcMain.handle('preview:save-as', async (e) => {
  const w = winOf(e);
  if (!w) return null;
  const src = w.__file;
  const ext = path.extname(src).slice(1).toLowerCase();
  const r = await dialog.showSaveDialog(w, {
    title: 'Save as',
    defaultPath: path.join(settings.lastAskDir || settings.saveDir, path.basename(src)),
    filters: [ext === 'png' ? { name: 'PNG image', extensions: ['png'] } : { name: 'Video', extensions: [ext] }],
  });
  if (r.canceled || !r.filePath) return null;
  await moveFile(src, r.filePath);
  setPreviewFile(w, r.filePath);
  settings.lastAskDir = path.dirname(r.filePath);
  saveSettings();
  notifyGallery();
  return fileInfo(r.filePath);
});
ipcMain.handle('preview:show', (e) => { shell.showItemInFolder(previewFile(e)); });
ipcMain.handle('preview:delete', async (e) => {
  const w = winOf(e);
  if (!w) return false;
  const ok = await removeFile(w.__file);
  if (ok) {
    notifyGallery();
    w.__allowClose = true;
    w.close();
  }
  return ok;
});
ipcMain.on('preview:close-now', (e) => finishPreviewClose(winOf(e)));

// ------------------------------------------------------------------ quitting
async function quitApp() {
  if (isRecording()) {
    const { response } = await dialog.showMessageBox({
      type: 'question', title: APP_NAME, noLink: true,
      message: 'A recording is in progress.',
      detail: 'Do you want to save it before quitting?',
      buttons: ['Save and quit', 'Quit without saving', 'Cancel'], defaultId: 0, cancelId: 2,
    });
    if (response === 2) return;
    quitAfterSave = true;
    stopRecording(response === 1);
    return;
  }
  if (['stopping', 'processing'].includes(state)) {
    quitAfterSave = true; // quits as soon as the video is ready
    notify(`Finishing your video — ${APP_NAME} will quit when it's saved.`);
    return;
  }
  finishQuit();
}
function finishQuit() {
  app.isQuitting = true;
  app.quit();
}

// ------------------------------------------------------------------ IPC for the windows
ipcMain.handle('app:info', () => ({ name: APP_NAME, version: app.getVersion() }));
ipcMain.handle('app:get-state', () => state);
ipcMain.on('app:quit', () => quitApp());
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (_e, patch) => {
  if (patch && 'dockEnabled' in patch) {
    setDockEnabled(patch.dockEnabled);
    return settings;
  }
  settings = sanitizeSettings({ ...settings, ...patch });
  saveSettings();
  sendDock('settings:changed', settings);
  return settings;
});
ipcMain.handle('dialog:choose-dir', async (e) => {
  const r = await dialog.showOpenDialog(winOf(e), {
    title: 'Choose the save folder', defaultPath: settings.saveDir, properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.saveDir = r.filePaths[0];
  saveSettings();
  notifyGallery();
  return settings.saveDir;
});
ipcMain.handle('shell:open-dir', () => openSaveDir());
ipcMain.handle('displays:list', () => screen.getAllDisplays().map((d, i) => ({
  id: String(d.id),
  label: `Screen ${i + 1} — ${Math.round(d.bounds.width * d.scaleFactor)}×${Math.round(d.bounds.height * d.scaleFactor)}`
    + (d.id === screen.getPrimaryDisplay().id ? ' (primary)' : ''),
})));
ipcMain.handle('hotkeys:get', () => ({ keys: HOTKEYS, ok: hotkeyStatus }));
ipcMain.on('action:record', () => startRecording());
ipcMain.on('action:shot', () => takeScreenshot());
ipcMain.handle('gallery:list', () => {
  try {
    ensureSaveDir();
    return fs.readdirSync(settings.saveDir)
      .filter((n) => /\.(png|jpe?g|mp4|webm|mkv|mov)$/i.test(n))
      .map((n) => { try { return fileInfo(path.join(settings.saveDir, n)); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 60);
  } catch {
    return [];
  }
});
ipcMain.handle('preview:open', (_e, p) => {
  if (typeof p !== 'string' || !fs.existsSync(p)) return false;
  openPreview(p);
  return true;
});
ipcMain.on('win:minimize', (e) => { const w = winOf(e); if (w) w.minimize(); });
ipcMain.on('win:maximize', (e) => { const w = winOf(e); if (w) (w.isMaximized() ? w.unmaximize() : w.maximize()); });
ipcMain.on('win:close', (e) => { const w = winOf(e); if (w) w.close(); });

// Toolbar
ipcMain.handle('dock:init', () => ({ settings, state, audio: rec ? rec.audio : null }));
ipcMain.on('dock:shot', () => takeScreenshot());
ipcMain.on('dock:record', () => {
  if (state === 'idle') startRecording(true);
  else if (isRecording() || state === 'countdown' || state === 'starting') stopRecording(false);
});
ipcMain.on('dock:open', (_e, tab) => {
  showMain();
  if (tab && mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('ui:tab', tab);
});
ipcMain.on('dock:collapse', (_e, collapsed) => setDockCollapsed(collapsed));
// Audio toggles: live while recording, otherwise they just change the settings.
ipcMain.handle('dock:audio', async (_e, patch) => {
  if (isRecording()) return setRecordingAudio(patch);
  if ('sys' in patch) settings.systemAudio = !!patch.sys;
  if ('mic' in patch) settings.mic = !!patch.mic;
  saveSettings();
  broadcastSettings();
  return { sys: settings.systemAudio, mic: settings.mic };
});

// ------------------------------------------------------------------ startup
// Only the app's own permissions are granted; everything else is denied.
const ALLOWED_PERMISSIONS = new Set(['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen']);

app.on('web-contents-created', (_e, contents) => {
  // The app only shows its own pages: no new windows, no navigation (e.g. a dropped file).
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
});
app.on('second-instance', () => showMain());
app.on('before-quit', () => { app.isQuitting = true; });
app.on('window-all-closed', () => { /* keep running in the tray */ });
app.on('will-quit', () => globalShortcut.unregisterAll());

app.whenReady().then(() => {
  Menu.setApplicationMenu(null); // no hidden reload / devtools shortcuts
  cleanTemp();
  loadSettings();

  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!pendingSource) { callback(null); return; }
    const streams = { video: pendingSource };
    if (request.audioRequested) streams.audio = 'loopback'; // system audio
    callback(streams);
  }, { useSystemPicker: false });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });

  createMainWindow();
  createTray();
  if (settings.dockEnabled) createDock();
  hotkeyStatus.record = globalShortcut.register(HOTKEYS.record, toggleRecording);
  hotkeyStatus.shot = globalShortcut.register(HOTKEYS.shot, takeScreenshot);
  ensureRecorder().catch((e) => console.error('[FrameApp] recorder failed to load:', e));
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    notify('The video converter (ffmpeg) is missing. Recordings will be kept in their raw format.');
  }

  if (TEST_DIR) require('./dev/selftest').run(devApi());
});

// Internals for the developer self-test (src/dev/selftest.js). Only used when TEST_DIR is set.
function devApi() {
  return {
    app, sleep, ffmpegPath, runFfmpeg, ASSETS,
    get state() { return state; },
    get rec() { return rec; },
    get settings() { return settings; },
    get lastOutput() { return lastOutput; },
    patchSettings: (patch) => Object.assign(settings, patch),
    windows: () => ({ mainWin, dockWin, controlsWin, recorderWin, frameWin, overlayWin, previews: [...previews.values()] }),
    tray: () => tray,
    setRegionSelector: (fn) => { regionSelector = fn; },
    setTrash: (fn) => { trashImpl = fn; },
    selectRegion, startRecording, stopRecording, pauseRecording, resumeRecording, setRecordingAudio,
    takeScreenshot, captureDisplay, cursorDisplay, hideDockForSelection, restoreDock, setDockCollapsed,
    openPreview, quitApp, recorderCall, ctl, elapsedMs,
  };
}
