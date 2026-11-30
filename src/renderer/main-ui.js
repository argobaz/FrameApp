// Main window: record / gallery / settings tabs.
let S = {}; //            settings (mirrored from the main process)
let appState = 'idle';

function setSetting(key, value) {
  S[key] = value;
  return api.invoke('settings:set', { [key]: value });
}

// ------------------------------------------------------------------ tabs
function moveInk() {
  const active = $('.tab.active');
  const ink = $('#ink');
  if (!active || !ink) return;
  const r = active.getBoundingClientRect();
  const pr = $('#tabs').getBoundingClientRect();
  ink.style.left = `${r.left - pr.left + 18}px`;
  ink.style.width = `${r.width - 36}px`;
}
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  moveInk();
  if (name === 'gallery') loadGallery();
}

// ------------------------------------------------------------------ microphone
let meterStream = null;
let meterCtx = null;
let meterRaf = 0;
let meterToken = 0;

function stopMeter() {
  meterToken++;
  cancelAnimationFrame(meterRaf);
  if (meterStream) meterStream.getTracks().forEach((t) => t.stop());
  meterStream = null;
  if (meterCtx) meterCtx.close().catch(() => {});
  meterCtx = null;
  $('#meterBar').style.width = '0';
}
async function startMeter() {
  stopMeter();
  if (!S.mic || document.hidden || appState !== 'idle') return;
  const token = meterToken;
  try {
    const deviceId = S.micDeviceId && S.micDeviceId !== 'default' ? { exact: S.micDeviceId } : undefined;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId } });
    if (token !== meterToken) { stream.getTracks().forEach((t) => t.stop()); return; }
    meterStream = stream;
    meterCtx = new AudioContext();
    const analyser = meterCtx.createAnalyser();
    analyser.fftSize = 1024;
    meterCtx.createMediaStreamSource(stream).connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    const bar = $('#meterBar');
    const loop = () => {
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      bar.style.width = `${(Math.min(1, Math.sqrt(sum / data.length) * 5) * 100).toFixed(0)}%`;
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
    await fillMics();
  } catch {
    if (token === meterToken) $('#micName').textContent = 'No microphone found';
  }
}
async function fillMics() {
  const devices = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  const sel = $('#micSelect');
  sel.innerHTML = '';
  devices.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    if (d.deviceId === 'default') {
      // Windows labels it "<Default> - <device>" in the system language; keep just the device.
      const label = d.label || 'microphone';
      const cut = label.indexOf(' - ');
      o.textContent = `Default · ${cut > 0 ? label.slice(cut + 3) : label}`;
    } else {
      o.textContent = d.label || `Microphone ${i + 1}`;
    }
    sel.appendChild(o);
  });
  if ([...sel.options].some((o) => o.value === S.micDeviceId)) sel.value = S.micDeviceId;
  updateMicLabel();
}
function updateMicLabel() {
  const selected = $('#micSelect').selectedOptions[0];
  $('#micName').textContent = S.mic ? (selected ? selected.textContent : 'On') : 'Off';
  $('#micExtra').classList.toggle('show', !!S.mic);
}
function paintVol(key, value, visible) {
  const input = $(`#${key}Vol`);
  input.value = Math.round(value * 100);
  input.style.setProperty('--p', `${value * 50}%`);
  $(`#${key}VolTxt`).textContent = `${Math.round(value * 100)}%`;
  $(`#${key}VolRow`).classList.toggle('show', visible);
}

// ------------------------------------------------------------------ gallery
// Video thumbnails are drawn into a canvas and the video is released right away,
// so Windows never keeps the file locked (moving or deleting it keeps working).
function videoThumb(container, url) {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  const release = () => { v.removeAttribute('src'); v.load(); };
  v.addEventListener('loadedmetadata', () => {
    v.currentTime = Math.min(0.5, (v.duration || 1) / 2);
  }, { once: true });
  v.addEventListener('seeked', () => {
    try {
      const c = document.createElement('canvas');
      c.width = 384;
      c.height = 240;
      const ctx = c.getContext('2d');
      const scale = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
      const w = v.videoWidth * scale;
      const h = v.videoHeight * scale;
      ctx.drawImage(v, (c.width - w) / 2, (c.height - h) / 2, w, h);
      container.prepend(c);
    } catch { /* keep the empty thumbnail */ }
    release();
  }, { once: true });
  v.addEventListener('error', release, { once: true });
  v.src = url.split('?')[0];
}

let galleryToken = 0;
async function loadGallery() {
  const token = ++galleryToken;
  const items = await api.invoke('gallery:list');
  if (token !== galleryToken) return;
  const grid = $('#grid');
  grid.innerHTML = '';
  $('#galEmpty').classList.toggle('show', items.length === 0);
  for (const item of items) {
    const card = document.createElement('button');
    card.className = 'item';
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (item.isVideo) {
      videoThumb(thumb, item.url);
    } else {
      const img = document.createElement('img');
      img.src = item.url;
      img.loading = 'lazy';
      img.alt = '';
      thumb.appendChild(img);
    }
    thumb.insertAdjacentHTML('beforeend', item.isVideo
      ? `<span class="badge vid">${icon('film')}Video</span>`
      : `<span class="badge img">${icon('image')}Image</span>`);
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = '<div class="n"></div><small></small>';
    meta.querySelector('.n').textContent = item.name;
    meta.querySelector('small').textContent = `${fmtDate(item.mtime)} · ${fmtSize(item.size)}`;
    card.append(thumb, meta);
    card.addEventListener('click', async () => {
      if (!(await api.invoke('preview:open', item.path))) { toast('That file no longer exists', false); loadGallery(); }
    });
    grid.appendChild(card);
  }
}

// ------------------------------------------------------------------ state
function applyState(next) {
  appState = next;
  const recording = next === 'recording' || next === 'paused';
  const busy = next !== 'idle';
  $('#recBtn').disabled = busy && !recording;
  $('#shotBtn').disabled = busy;
  $('#recBtn').classList.toggle('busy', busy);
  $('#recTxt').textContent = recording ? 'Stop Recording'
    : next === 'processing' ? 'Preparing video…'
      : busy ? 'Please wait…' : 'Start Recording';
  if (busy) stopMeter(); else startMeter();
}

const setters = {};
function applySettings() {
  $$('.mode').forEach((m) => m.classList.toggle('active', m.dataset.mode === S.mode));
  $('#sysAudio').checked = !!S.systemAudio;
  $('#micOn').checked = !!S.mic;
  $('#askLoc').checked = !!S.askLocation;
  $('#countdown').checked = !!S.countdown;
  $('#hideOnRecord').checked = !!S.hideOnRecord;
  $('#dockOn').checked = !!S.dockEnabled;
  paintVol('sys', S.sysVolume ?? 1, !!S.systemAudio);
  paintVol('mic', S.micVolume ?? 1, !!S.mic);
  $('#pathTxt').textContent = S.saveDir;
  $('#dirTxt').textContent = S.saveDir;
  if (setters.fps) setters.fps(S.fps);
  if (setters.quality) setters.quality(S.quality);
  if (setters.controls) setters.controls(S.controlsMode);
  updateCtlNote();
  updateMicLabel();
}
function updateCtlNote() {
  $('#ctlNote').innerHTML = S.controlsMode === 'hidden'
    ? 'Nothing is shown while recording. Stop with <b>Ctrl+Shift+F9</b>, the toolbar, or a click on the red tray icon.'
    : 'A small bar appears in the bottom-right corner. <b>Drag it</b> anywhere you never click — it remembers the spot.';
}

// ------------------------------------------------------------------ init
(async function init() {
  hydrateIcons();
  bindWindowButtons();
  S = await api.invoke('settings:get');
  setters.fps = segInit($('#fpsSeg'), S.fps, (v) => setSetting('fps', Number(v)));
  setters.quality = segInit($('#qSeg'), S.quality, (v) => setSetting('quality', v));
  setters.controls = segInit($('#ctlSeg'), S.controlsMode, (v) => { setSetting('controlsMode', v); updateCtlNote(); });
  applySettings();
  requestAnimationFrame(moveInk);
  window.addEventListener('resize', moveInk);

  $$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  $$('.mode').forEach((m) => m.addEventListener('click', () => {
    setSetting('mode', m.dataset.mode);
    $$('.mode').forEach((x) => x.classList.toggle('active', x === m));
  }));
  $('#sysAudio').addEventListener('change', (e) => {
    setSetting('systemAudio', e.target.checked);
    paintVol('sys', S.sysVolume ?? 1, e.target.checked);
  });
  $('#micOn').addEventListener('change', (e) => {
    setSetting('mic', e.target.checked);
    paintVol('mic', S.micVolume ?? 1, e.target.checked);
    updateMicLabel();
    startMeter();
  });
  $('#micSelect').addEventListener('change', (e) => {
    setSetting('micDeviceId', e.target.value);
    updateMicLabel();
    startMeter();
  });
  for (const key of ['sys', 'mic']) {
    $(`#${key}Vol`).addEventListener('input', (e) => {
      const v = Number(e.target.value) / 100;
      paintVol(key, v, true);
      setSetting(key === 'sys' ? 'sysVolume' : 'micVolume', v);
    });
  }
  $('#askLoc').addEventListener('change', (e) => setSetting('askLocation', e.target.checked));
  $('#countdown').addEventListener('change', (e) => setSetting('countdown', e.target.checked));
  $('#hideOnRecord').addEventListener('change', (e) => setSetting('hideOnRecord', e.target.checked));
  $('#dockOn').addEventListener('change', (e) => setSetting('dockEnabled', e.target.checked));

  $('#recBtn').addEventListener('click', () => {
    if (appState === 'recording' || appState === 'paused') api.send('ctl:stop');
    else api.send('action:record');
  });
  $('#shotBtn').addEventListener('click', () => api.send('action:shot'));
  $('#pathLink').addEventListener('click', () => api.invoke('shell:open-dir'));
  $('#galOpen').addEventListener('click', () => api.invoke('shell:open-dir'));
  $('#galRefresh').addEventListener('click', loadGallery);
  $('#dirBtn').addEventListener('click', async () => {
    const dir = await api.invoke('dialog:choose-dir');
    if (dir) { S.saveDir = dir; applySettings(); toast('Save folder changed'); }
  });
  $('#quitBtn').addEventListener('click', () => api.send('app:quit'));

  // screens
  const displays = await api.invoke('displays:list');
  const ds = $('#displaySel');
  ds.innerHTML = '<option value="auto">Automatic (mouse)</option>';
  for (const d of displays) {
    const o = document.createElement('option');
    o.value = d.id;
    o.textContent = d.label;
    ds.appendChild(o);
  }
  ds.value = [...ds.options].some((o) => o.value === String(S.displayId)) ? String(S.displayId) : 'auto';
  ds.addEventListener('change', () => setSetting('displayId', ds.value));

  // shortcuts
  const hk = await api.invoke('hotkeys:get');
  const keys = (accel) => accel.replace('CommandOrControl', 'Ctrl').split('+').map((k) => `<kbd>${k}</kbd>`).join('');
  const inUse = '<span class="fail">in use by another app</span>';
  $('#hkRec').innerHTML = keys(hk.keys.record) + (hk.ok.record ? '' : inUse);
  $('#hkShot').innerHTML = keys(hk.keys.shot) + (hk.ok.shot ? '' : inUse);

  const info = await api.invoke('app:info');
  $('#aboutTxt').textContent = `${info.name} ${info.version} · Unlimited · No account · No watermark`;

  api.on('app:state', applyState);
  api.on('ui:tab', (tab) => showTab(tab));
  api.on('gallery:changed', () => { if ($('#tab-gallery').classList.contains('active')) loadGallery(); });
  api.on('settings:changed', (next) => {
    const micWasOn = S.mic;
    S = next;
    applySettings();
    if (S.mic !== micWasOn) startMeter();
  });
  document.addEventListener('visibilitychange', () => (document.hidden ? stopMeter() : startMeter()));
  applyState(await api.invoke('app:get-state'));
  if (S.mic) fillMics().catch(() => {});
})();
