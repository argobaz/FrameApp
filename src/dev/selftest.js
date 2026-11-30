// FrameApp developer self-test. It only runs when one of these environment variables is set:
//   FRAMEAPP_SELFTEST=<folder>  end-to-end test of the whole capture flow (silent, no test tones)
//   FRAMEAPP_UISHOTS=<folder>   screenshots of every window (used for the README)
// Both use an isolated profile inside <folder>, so the user's real settings are never touched.
'use strict';

const { BrowserWindow, clipboard, nativeImage, dialog, Menu, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const results = [];
const log = (...args) => console.log('[selftest]', ...args);
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
function summary() {
  const failed = results.filter((r) => !r.ok);
  log(`DONE ${results.length - failed.length}/${results.length} passed${failed.length ? ` — failed: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  return failed.length;
}

exports.run = (api) => {
  const ui = !!process.env.FRAMEAPP_UISHOTS;
  const out = process.env.FRAMEAPP_UISHOTS || process.env.FRAMEAPP_SELFTEST;
  const watchdog = setTimeout(() => { log('FAIL  watchdog: the test took too long'); summary(); api.app.exit(4); }, 300000);
  (async () => {
    try {
      if (ui) await uiShots(api, out);
      else await selfTest(api, out);
    } catch (e) {
      check('unexpected error', false, e.stack || String(e));
    }
    if (ui || !api.__quitTestStarted) {
      clearTimeout(watchdog);
      const failed = summary();
      api.app.isQuitting = true;
      api.app.exit(failed ? 1 : 0);
    }
  })();
};

// ------------------------------------------------------------------ helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout, label) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}
const waitState = (api, s, timeout = 20000) => waitFor(() => api.state === s, timeout, `state "${s}" (now "${api.state}")`);
const exec = (win, code) => win.webContents.executeJavaScript(code);
const previewOf = (api, file) => api.windows().previews.find((w) => !w.isDestroyed() && w.__file && path.resolve(w.__file) === path.resolve(file));
const anyPreview = (api, ext) => api.windows().previews.find((w) => !w.isDestroyed() && w.__file && w.__file.toLowerCase().endsWith(ext));
const listFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.(png|mp4|webm)$/i.test(n)) : []);

// Reads duration, codecs, size and audio channels with ffmpeg.
function probe(ffmpegPath, file) {
  return new Promise((resolve) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-i', file], { windowsHide: true });
    let s = '';
    p.stderr.on('data', (d) => { s += d; });
    p.on('close', () => {
      const dur = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(s);
      const video = /Video: (\w+).*?(\d{2,5})x(\d{2,5})/.exec(s);
      const aud = /Audio: (\w+).*?(mono|stereo)/.exec(s);
      resolve({
        duration: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
        vcodec: video && video[1], width: video ? Number(video[2]) : 0, height: video ? Number(video[3]) : 0,
        acodec: aud && aud[1], channels: aud ? aud[2] : null,
      });
    });
  });
}
async function clipboardImageSize() {
  const items = await clipboard.read();
  const item = items.find((i) => i.types.includes('image/png'));
  if (!item) return null;
  const blob = await item.getType('image/png');
  return nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())).getSize();
}
function stubSaveDialog(target) {
  const original = dialog.showSaveDialog;
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  return () => { dialog.showSaveDialog = original; };
}

// ------------------------------------------------------------------ end-to-end test
async function selfTest(api, out) {
  const captures = path.join(out, 'captures');
  const moved = path.join(out, 'moved');
  fs.mkdirSync(captures, { recursive: true });
  fs.mkdirSync(moved, { recursive: true });
  api.patchSettings({
    saveDir: captures, askLocation: false, countdown: false, mode: 'full',
    systemAudio: true, mic: false, sysVolume: 1, micVolume: 1, controlsMode: 'mini', dockEnabled: true,
  });
  api.setTrash(async (p) => fs.unlinkSync(p)); // keep the Recycle Bin clean
  await sleep(2500);
  const display = screen.getPrimaryDisplay();
  const sf = display.scaleFactor;
  const w0 = api.windows();

  // --- basics
  log(`packaged=${api.app.isPackaged} ffmpeg=${api.ffmpegPath}`);
  check('ffmpeg is bundled', api.ffmpegPath && fs.existsSync(api.ffmpegPath));
  check('isolated test profile', api.app.getPath('userData').startsWith(out));
  check('no default app menu (no hidden reload/devtools keys)', Menu.getApplicationMenu() === null);
  const trayImg = nativeImage.createFromPath(path.join(api.ASSETS, 'tray.png'));
  check('tray icon loads with a 2x version', !trayImg.isEmpty() && trayImg.getScaleFactors().includes(2));
  check('main, toolbar and recorder windows exist', w0.mainWin && w0.dockWin && w0.recorderWin);
  check('main window scripts run (CSP ok)', await exec(w0.mainWin, "typeof showTab === 'function' && document.querySelector('.tab.active').textContent.trim() === 'Record'"));
  check('toolbar scripts run (CSP ok)', await exec(w0.dockWin, "!!document.querySelector('#recBtn svg')"));

  // --- 1. the toolbar is hidden from captures, not a black box (also after hide/show)
  {
    const b = w0.dockWin.getBounds();
    const white = new BrowserWindow({
      x: b.x - 20, y: b.y - 20, width: b.width + 40, height: b.height + 40,
      frame: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, backgroundColor: '#ffffff', show: false,
    });
    white.setAlwaysOnTop(true, 'floating');
    await white.loadURL('data:text/html,<body style="margin:0;background:%23fff"></body>');
    white.showInactive();
    w0.dockWin.moveTop();
    api.hideDockForSelection();
    await sleep(300);
    api.restoreDock();
    await sleep(700);
    const shot = await api.captureDisplay(display);
    const bmp = shot.toBitmap();
    const W = shot.getSize().width;
    let whiteCount = 0;
    let blackCount = 0;
    let total = 0;
    for (let y = b.y + 4; y < b.y + b.height - 4; y += 3) {
      for (let x = b.x + 3; x < b.x + b.width - 3; x += 3) {
        const k = (Math.round(y * sf) * W + Math.round(x * sf)) * 4;
        const [bl, g, r] = [bmp[k], bmp[k + 1], bmp[k + 2]];
        total++;
        if (r > 235 && g > 235 && bl > 235) whiteCount++;
        if (r < 20 && g < 20 && bl < 20) blackCount++;
      }
    }
    white.destroy();
    check('toolbar is invisible in captures after hide/show (no black box)', whiteCount / total > 0.95, `white ${whiteCount}/${total}, black ${blackCount}`);
  }

  // --- 2. full-screen recording with pause/resume and live audio changes
  let fullOut = null;
  {
    api.startRecording();
    await waitState(api, 'recording', 20000);
    await sleep(1500);
    api.pauseRecording();
    check('pause', api.state === 'paused');
    await sleep(1500);
    api.resumeRecording();
    check('resume', api.state === 'recording');
    await sleep(600);
    const sysOff = await api.setRecordingAudio({ sys: false });
    check('system audio can be switched off while recording', sysOff && sysOff.sys === false);
    const micOn = await api.setRecordingAudio({ mic: true, micVol: 1.5 });
    if (micOn && micOn.micOk) check('microphone can be switched on while recording', micOn.mic === true && micOn.micVol === 1.5);
    else log('SKIP  no microphone available on this PC');
    await sleep(800);
    const cw = api.windows().controlsWin;
    check('timer bar is shown', !!cw);
    if (cw) fs.writeFileSync(path.join(out, 'controls.png'), (await cw.webContents.capturePage()).toPNG());
    api.stopRecording(false);
    await waitState(api, 'idle', 90000);
    fullOut = api.lastOutput && api.lastOutput.out;
    check('full-screen recording saved', fullOut && fs.existsSync(fullOut));
    if (fullOut) {
      const p = await probe(api.ffmpegPath, fullOut);
      const expW = Math.round((display.bounds.width * sf) / 2) * 2;
      const expH = Math.round((display.bounds.height * sf) / 2) * 2;
      check('video is H.264 at screen size', p.vcodec === 'h264' && Math.abs(p.width - expW) <= 2 && Math.abs(p.height - expH) <= 2, `${p.vcodec} ${p.width}x${p.height}`);
      check('audio is AAC stereo', p.acodec === 'aac' && p.channels === 'stereo', `${p.acodec} ${p.channels}`);
      const active = api.lastOutput.duration;
      check('paused time is left out of the video', Math.abs(p.duration - active) < 1.0, `video ${p.duration.toFixed(2)}s, active ${active.toFixed(2)}s`);
      await waitFor(() => previewOf(api, fullOut), 8000, 'video preview window');
      check('video preview opens after recording', !!previewOf(api, fullOut));
    }
  }

  // --- 3. area recording (640x360 at 100,80)
  {
    api.setRegionSelector(async () => ({ x: 100, y: 80, width: 640, height: 360 }));
    api.startRecording(true);
    await waitState(api, 'recording', 20000);
    check('frame around the recorded area', !!api.windows().frameWin);
    await sleep(2500);
    api.stopRecording(false);
    await waitState(api, 'idle', 90000);
    api.setRegionSelector(null);
    const areaOut = api.lastOutput && api.lastOutput.out;
    check('area recording saved', areaOut && areaOut !== fullOut && fs.existsSync(areaOut));
    if (areaOut) {
      const p = await probe(api.ffmpegPath, areaOut);
      const expW = Math.round((640 * sf) / 2) * 2;
      const expH = Math.round((360 * sf) / 2) * 2;
      check('area video has the selected size', Math.abs(p.width - expW) <= 2 && Math.abs(p.height - expH) <= 2, `${p.width}x${p.height}, expected ${expW}x${expH}`);
      const pw = await waitFor(() => previewOf(api, areaOut), 8000, 'area preview');
      pw.__allowClose = true;
      pw.close();
    }
  }

  // --- 4. cancel = nothing saved, temp file removed
  {
    const before = listFiles(captures).length;
    api.startRecording();
    await waitState(api, 'recording', 20000);
    const tmp = api.rec.tmpFile;
    await sleep(1200);
    api.stopRecording(true);
    await waitState(api, 'idle', 20000);
    await sleep(600);
    check('cancel saves nothing', listFiles(captures).length === before);
    check('cancel removes the temp file', !fs.existsSync(tmp));
  }

  // --- 5. stop while the capture is still starting: nothing keeps recording in the background
  {
    const before = listFiles(captures).length;
    api.startRecording();
    let caught = false;
    const t = Date.now();
    while (Date.now() - t < 10000) {
      if (api.state === 'starting') { api.stopRecording(false); caught = true; break; }
      if (api.state === 'recording') break;
      await new Promise((r) => setImmediate(r));
    }
    if (!caught && api.state === 'recording') api.stopRecording(true);
    await waitState(api, 'idle', 20000);
    await sleep(1500);
    const status = await api.recorderCall('window.__frameappStatus()');
    if (caught) check('stop while starting leaves no hidden capture', status && status.recorder === 'none' && status.liveTracks === 0, JSON.stringify(status));
    else log('SKIP  the capture started too fast to test stop-while-starting');
    check('stop while starting saves nothing', listFiles(captures).length === before);
  }

  // --- 6. cancel during the countdown
  {
    const before = listFiles(captures).length;
    api.patchSettings({ countdown: true });
    api.startRecording();
    await waitState(api, 'countdown', 10000);
    api.stopRecording(false);
    await waitState(api, 'idle', 10000);
    api.patchSettings({ countdown: false });
    const status = await api.recorderCall('window.__frameappStatus()');
    check('cancel during countdown', listFiles(captures).length === before && status.liveTracks === 0);
  }

  // --- 7. screenshot + editor: annotate, copy, save as, delete
  {
    api.setRegionSelector(async () => ({ x: 50, y: 60, width: 300, height: 200 }));
    api.takeScreenshot();
    const pw = await waitFor(() => anyPreview(api, '.png'), 10000, 'screenshot preview');
    api.setRegionSelector(null);
    const file = pw.__file;
    const size = nativeImage.createFromPath(file).getSize();
    check('screenshot saved with the selected size', Math.abs(size.width - Math.round(300 * sf)) <= 1 && Math.abs(size.height - Math.round(200 * sf)) <= 1, `${size.width}x${size.height}`);
    await waitFor(() => exec(pw, 'img.complete && img.width > 0'), 8000, 'image loaded');
    const bytesBefore = fs.statSync(file).size;
    await exec(pw, "shapes.push({type:'rect',color:'#ef4444',w:6,x1:10,y1:10,x2:120,y2:80}); dirty = true; render(); true");
    await exec(pw, 'copy()');
    const clip = await clipboardImageSize();
    check('Copy puts the edited image on the clipboard', clip && clip.width === size.width && clip.height === size.height, JSON.stringify(clip));
    const edited = nativeImage.createFromPath(file);
    const bmp = edited.toBitmap();
    const k = (40 * edited.getSize().width + 10) * 4; // left edge of the red rectangle
    check('annotations are saved into the file', fs.statSync(file).size !== bytesBefore && bmp[k + 2] > 180 && bmp[k + 1] < 90, `rgb ${bmp[k + 2]},${bmp[k + 1]},${bmp[k]}`);
    const target = path.join(moved, 'screenshot-moved.png');
    const restore = stubSaveDialog(target);
    await exec(pw, 'saveAs()');
    restore();
    check('Save As moves the image', fs.existsSync(target) && !fs.existsSync(file) && path.resolve(pw.__file) === path.resolve(target));
    await exec(pw, 'del()'); // arms
    exec(pw, 'del()').catch(() => {}); // confirms; the window closes
    await waitFor(() => pw.isDestroyed(), 5000, 'image preview to close');
    check('Delete removes the image and closes the editor', !fs.existsSync(target));
  }

  // --- 8. video preview while the gallery shows its thumbnail: Save As, Copy (file), Delete
  if (fullOut) {
    const main = api.windows().mainWin;
    main.show();
    await exec(main, "showTab('gallery'); true");
    await sleep(3000);
    const thumbs = await exec(main, "document.querySelectorAll('#grid .item').length");
    check('gallery lists the captures', thumbs >= 1, `${thumbs} items`);
    const pv = previewOf(api, fullOut);
    await waitFor(() => exec(pv, 'vid.readyState >= 1'), 8000, 'video loaded');
    const target = path.join(moved, 'video-moved.mp4');
    const restore = stubSaveDialog(target);
    await exec(pv, 'saveAs()');
    restore();
    check('Save As moves a video that is playing and shown in the gallery', fs.existsSync(target) && !fs.existsSync(fullOut));
    await exec(pv, 'copy()');
    log(`CLIPBOARD_FILE ${target}`);
    await exec(pv, 'del()');
    exec(pv, 'del()').catch(() => {});
    await waitFor(() => pv.isDestroyed(), 6000, 'video preview to close');
    check('Delete removes the video', !fs.existsSync(target));
  }

  // --- 9. real UI wiring: buttons, mouse selection on the overlay, timer-bar buttons, settings file
  {
    const main = api.windows().mainWin;
    const dock = api.windows().dockWin;
    const profileSettings = () => JSON.parse(fs.readFileSync(path.join(api.app.getPath('userData'), 'settings.json'), 'utf8'));
    await exec(main, "setSetting('fps', 60)");
    check('settings are saved to disk', profileSettings().fps === 60);
    await exec(main, "setSetting('fps', 30)");
    const hk = await exec(main, "api.invoke('hotkeys:get')");
    check('hotkeys are registered', hk.ok.record && hk.ok.shot, JSON.stringify(hk.ok));

    const overlay = () => waitFor(() => { const w = api.windows().overlayWin; return w && w.isVisible() && w; }, 8000, 'overlay');
    const mouse = (w, type, x, y) => w.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });

    // Take Screenshot button + dragging a 400x300 area with the mouse
    await exec(main, "document.getElementById('shotBtn').click(); true");
    let ov = await overlay();
    await sleep(300);
    mouse(ov, 'mouseDown', 200, 150);
    for (let i = 1; i <= 5; i++) mouse(ov, 'mouseMove', 200 + i * 80, 150 + i * 60);
    mouse(ov, 'mouseUp', 600, 450);
    const pw = await waitFor(() => anyPreview(api, '.png'), 10000, 'preview after mouse selection');
    const s = nativeImage.createFromPath(pw.__file).getSize();
    check('mouse selection on the overlay captures that area', Math.abs(s.width - Math.round(400 * sf)) <= 1 && Math.abs(s.height - Math.round(300 * sf)) <= 1, `${s.width}x${s.height}`);
    pw.__allowClose = true;
    pw.close();

    // Toolbar record button + Esc cancels the selection
    await exec(dock, "document.getElementById('recBtn').click(); true");
    ov = await overlay();
    await sleep(300);
    ov.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    await waitState(api, 'idle', 5000);
    check('Esc cancels the area selection', !api.rec && !api.windows().overlayWin);

    // Toolbar record button + a single click = full screen; then the timer-bar buttons
    const before = api.lastOutput && api.lastOutput.out;
    await exec(dock, "document.getElementById('recBtn').click(); true");
    ov = await overlay();
    await sleep(300);
    mouse(ov, 'mouseDown', 500, 400);
    mouse(ov, 'mouseUp', 500, 400);
    await waitState(api, 'recording', 20000);
    check('a single click on the overlay records the full screen', api.rec && api.rec.region === null);
    const cw = await waitFor(() => api.windows().controlsWin, 5000, 'timer bar');
    await waitFor(() => exec(cw, "document.getElementById('vRec').classList.contains('show')"), 5000, 'timer bar ready');
    await sleep(800);
    await exec(cw, "document.getElementById('pauseBtn').click(); true");
    await waitState(api, 'paused', 3000);
    await exec(cw, "document.getElementById('pauseBtn').click(); true");
    await waitState(api, 'recording', 3000);
    check('timer bar Pause / Resume buttons', api.state === 'recording');
    await exec(cw, "document.getElementById('sysBtn').click(); true");
    await waitFor(() => api.rec && api.rec.audio && api.rec.audio.sys === false, 3000, 'system audio off');
    check('timer bar system-audio button', api.rec.audio.sys === false && api.settings.systemAudio === false);
    await exec(cw, "document.getElementById('sysBtn').click(); true");
    await sleep(1200);
    await exec(cw, "document.getElementById('stopBtn').click(); true");
    await waitState(api, 'idle', 90000);
    const clickOut = api.lastOutput && api.lastOutput.out;
    check('timer bar Stop button saves the video', clickOut && clickOut !== before && fs.existsSync(clickOut));
    const vp = await waitFor(() => previewOf(api, clickOut), 8000, 'preview');
    vp.__allowClose = true;
    vp.close();
  }

  // --- optional long recording (FRAMEAPP_SELFTEST_LONG=<seconds>), 60 FPS, best quality
  const longSeconds = Number(process.env.FRAMEAPP_SELFTEST_LONG || 0);
  if (longSeconds > 0) {
    api.patchSettings({ fps: 60, quality: 'max', systemAudio: true, mic: false });
    api.startRecording();
    await waitState(api, 'recording', 20000);
    await sleep(longSeconds * 1000);
    const stopAt = Date.now();
    api.stopRecording(false);
    await waitState(api, 'idle', 300000);
    const longOut = api.lastOutput && api.lastOutput.out;
    if (longOut) {
      const p = await probe(api.ffmpegPath, longOut);
      const mb = fs.statSync(longOut).size / 1024 / 1024;
      check(`${longSeconds}s recording at 60 FPS`, Math.abs(p.duration - longSeconds) < 1.5, `${p.duration.toFixed(1)}s, ${mb.toFixed(1)} MB, ready ${((Date.now() - stopAt) / 1000).toFixed(1)}s after stop`);
      const lp = previewOf(api, longOut);
      if (lp) { lp.__allowClose = true; lp.close(); }
    } else check(`${longSeconds}s recording at 60 FPS`, false, 'no output');
    api.patchSettings({ fps: 30, quality: 'high' });
  }

  // --- 10. quitting with an open editor that has unsaved annotations: saves them, then quits
  {
    const file = path.join(captures, 'quit-test.png');
    const buf = Buffer.alloc(200 * 100 * 4, 0x80);
    fs.writeFileSync(file, nativeImage.createFromBitmap(buf, { width: 200, height: 100 }).toPNG());
    const pw = api.openPreview(file);
    await waitFor(() => exec(pw, 'img.complete && img.width > 0').catch(() => false), 8000, 'quit-test editor');
    await exec(pw, "shapes.push({type:'rect',color:'#22c55e',w:6,x1:20,y1:20,x2:150,y2:70}); dirty = true; render(); true");
    const before = fs.statSync(file).size;
    api.__quitTestStarted = true;
    api.app.on('will-quit', () => {
      check('Quit saves open annotations first', fs.statSync(file).size !== before);
      const failed = summary();
      api.app.exit(failed ? 1 : 0);
    });
    setTimeout(() => { check('Quit finishes with an editor open', false); summary(); api.app.exit(3); }, 10000);
    log('quitting via the tray Quit action…');
    api.quitApp();
  }
}

// ------------------------------------------------------------------ README screenshots
async function uiShots(api, out) {
  const captures = path.join(out, 'captures');
  fs.mkdirSync(captures, { recursive: true });
  api.patchSettings({ saveDir: captures, countdown: false, mode: 'full', controlsMode: 'mini', dockCollapsed: false, systemAudio: true, mic: false });

  // A sample "screenshot" for the gallery and the editor.
  const sampleHtml = `<body style="margin:0;width:1280px;height:720px;overflow:hidden;font-family:Segoe UI,sans-serif;
    background:linear-gradient(180deg,#1e1b4b 0%,#7c3aed 45%,#f472b6 70%,#fb923c 100%)">
    <div style="position:absolute;left:0;right:0;bottom:0;height:300px;background:#0f0a1e;clip-path:polygon(0 60%,12% 30%,24% 55%,38% 18%,52% 50%,66% 25%,80% 52%,92% 32%,100% 45%,100% 100%,0 100%)"></div>
    <div style="position:absolute;left:0;right:0;bottom:0;height:170px;background:#1a1033;clip-path:polygon(0 50%,18% 25%,33% 60%,50% 30%,70% 65%,86% 35%,100% 55%,100% 100%,0 100%)"></div>
    <div style="position:absolute;left:880px;top:90px;width:150px;height:150px;border-radius:50%;background:#fde68a;box-shadow:0 0 80px #fde68a"></div>
    <div style="position:absolute;left:70px;top:70px;color:#fff;font-size:54px;font-weight:800;text-shadow:0 4px 24px rgba(0,0,0,.4)">Sample capture</div>
    <div style="position:absolute;left:74px;top:144px;color:#ede9fe;font-size:24px">Made with FrameApp</div></body>`;
  const painter = new BrowserWindow({ width: 1280, height: 720, show: false, frame: false, useContentSize: true });
  await painter.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(sampleHtml)}`);
  await sleep(500);
  const sample = await painter.webContents.capturePage();
  painter.destroy();
  const sampleFile = path.join(captures, 'FrameApp_sample.png');
  fs.writeFileSync(sampleFile, sample.toPNG());
  for (let i = 1; i <= 3; i++) fs.copyFileSync(sampleFile, path.join(captures, `FrameApp_sample_${i}.png`));

  await sleep(2000);
  const { mainWin, dockWin } = api.windows();
  // Keep the window in front and painting, otherwise capturePage may return a stale frame.
  mainWin.setAlwaysOnTop(true);
  mainWin.setPosition(16, 16); // away from the mouse, so no button shows a hover state
  mainWin.show();
  mainWin.webContents.setBackgroundThrottling(false);
  // Show the default save folder instead of the temporary test folder.
  const shownDir = JSON.stringify(path.join(api.app.getPath('videos'), 'FrameApp'));
  await exec(mainWin, `document.getElementById('pathTxt').textContent = ${shownDir}; document.getElementById('dirTxt').textContent = ${shownDir}; true`);
  for (const tab of ['record', 'gallery', 'settings']) {
    await exec(mainWin, `showTab('${tab}'); true`);
    await sleep(1200);
    mainWin.webContents.invalidate();
    await sleep(300);
    fs.writeFileSync(path.join(out, `ui_${tab}.png`), (await mainWin.webContents.capturePage()).toPNG());
  }
  mainWin.setAlwaysOnTop(false);
  if (dockWin) fs.writeFileSync(path.join(out, 'ui_toolbar.png'), (await dockWin.webContents.capturePage()).toPNG());

  // Editor with a few annotations.
  const pw = api.openPreview(sampleFile);
  await waitFor(() => exec(pw, 'img.complete && img.width > 0').catch(() => false), 8000, 'editor');
  await exec(pw, `setTool('rect');
    shapes.push({type:'rect',color:'#facc15',w:6,x1:60,y1:55,x2:640,y2:190},
      {type:'arrow',color:'#ef4444',w:7,x1:820,y1:420,x2:660,y2:200},
      {type:'blur',x1:880,y1:470,x2:1180,y2:640},
      {type:'text',color:'#ffffff',size:40,x:700,y:430,text:'Annotate anything'});
    render(); true`);
  await sleep(600);
  fs.writeFileSync(path.join(out, 'ui_editor.png'), (await pw.webContents.capturePage()).toPNG());
  pw.__allowClose = true;
  pw.close();

  // Area selection overlay.
  const sel = api.selectRegion(screen.getPrimaryDisplay(), { kind: 'record' });
  const ov = await waitFor(() => { const w = api.windows().overlayWin; return w && w.isVisible() && w; }, 8000, 'overlay');
  await sleep(500);
  fs.writeFileSync(path.join(out, 'ui_overlay.png'), (await ov.webContents.capturePage()).toPNG());
  await exec(ov, 'finish(null); true').catch(() => {});
  await sel;

  // Timer bar during a (discarded) recording.
  api.startRecording();
  await waitState(api, 'recording', 20000);
  await sleep(1500);
  const cw = api.windows().controlsWin;
  if (cw) fs.writeFileSync(path.join(out, 'ui_timerbar.png'), (await cw.webContents.capturePage()).toPNG());
  api.stopRecording(true);
  await waitState(api, 'idle', 20000);
  check('UI screenshots written', fs.existsSync(path.join(out, 'ui_editor.png')));
}
