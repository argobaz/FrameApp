// Timer bar shown while recording: time, audio toggles, pause, stop, cancel.
// Hovering a button shows what it does in place of the timer (native tooltips would be recorded).
const byId = (id) => document.getElementById(id);
hydrateIcons();

let base = 0;
let t0 = 0;
let running = false;
let timer = 0;
let cancelArmed = false;
let audio = null;
let labelText = '';
let flashTimer = 0;
const pad = (n) => String(n).padStart(2, '0');

function show(id) { ['vCd', 'vRec', 'vProc'].forEach((v) => byId(v).classList.toggle('show', v === id)); }
function tick() {
  const el = byId('time');
  if (labelText) {
    el.textContent = labelText;
    el.classList.add('label');
    return;
  }
  el.classList.remove('label');
  const s = Math.floor((base + (running ? performance.now() - t0 : 0)) / 1000);
  const h = Math.floor(s / 3600);
  el.textContent = `${h ? `${h}:` : ''}${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
function setLabel(text) { labelText = text; tick(); }
function flash(text) {
  clearTimeout(flashTimer);
  setLabel(text);
  flashTimer = setTimeout(() => setLabel(''), 1100);
}

// hover labels
const hoverLabels = {
  pauseBtn: () => (running ? 'Pause' : 'Resume'),
  stopBtn: () => 'Stop & save',
  cancelBtn: () => (cancelArmed ? 'Click to delete' : 'Cancel'),
  sysBtn: () => (audio ? `System ${audio.sys ? Math.round(audio.sysVol * 100) + '%' : 'off'}` : 'System audio'),
  micBtn: () => (audio ? `Mic ${audio.mic ? Math.round(audio.micVol * 100) + '%' : 'off'}` : 'Microphone'),
};
for (const [id, text] of Object.entries(hoverLabels)) {
  byId(id).addEventListener('mouseenter', () => { clearTimeout(flashTimer); setLabel(text()); });
  byId(id).addEventListener('mouseleave', () => setLabel(''));
}

// audio buttons
function paintAudio() {
  if (!audio) return;
  const paint = (btn, on, onIcon, offIcon) => {
    btn.classList.toggle('on', on);
    btn.classList.toggle('off', !on);
    btn.innerHTML = icon(on ? onIcon : offIcon);
    if (!on) btn.style.setProperty('--lv', '0px');
  };
  paint(byId('sysBtn'), audio.sys, 'volume', 'volumeX');
  paint(byId('micBtn'), audio.mic, 'mic', 'micOff');
}
async function setAudio(patch) {
  const result = await api.invoke('ctl:audio', patch);
  if (result) { audio = result; paintAudio(); }
  return result;
}
byId('sysBtn').onclick = async () => {
  if (!audio) return;
  await setAudio({ sys: !audio.sys });
  flash(hoverLabels.sysBtn());
};
byId('micBtn').onclick = async () => {
  if (!audio) return;
  const want = !audio.mic;
  const result = await setAudio({ mic: want });
  flash(want && result && !result.mic ? 'No mic found' : hoverLabels.micBtn());
};
const onWheel = (key, volKey, name) => (e) => {
  e.preventDefault();
  if (!audio) return;
  const v = Math.max(0, Math.min(2, Math.round(((audio[volKey] ?? 1) + (e.deltaY < 0 ? 0.1 : -0.1)) * 10) / 10));
  audio[volKey] = v;
  flash(`${name} ${Math.round(v * 100)}%`);
  setAudio({ [volKey]: v, [key]: v > 0 ? true : audio[key] });
};
byId('sysBtn').addEventListener('wheel', onWheel('sys', 'sysVol', 'System'), { passive: false });
byId('micBtn').addEventListener('wheel', onWheel('mic', 'micVol', 'Mic'), { passive: false });
api.on('ctl:levels', (levels) => {
  if (!audio) return;
  byId('sysBtn').style.setProperty('--lv', `${audio.sys ? Math.round(levels.sys * 5) : 0}px`);
  byId('micBtn').style.setProperty('--lv', `${audio.mic ? Math.round(levels.mic * 5) : 0}px`);
});

function apply(m) {
  if (!m) return;
  if (m.audio) { audio = m.audio; paintAudio(); }
  if (m.state === 'countdown') {
    show('vCd');
    byId('cdTxt').textContent = 'Starting in';
    byId('cdN').textContent = m.n;
    byId('cdSpin').style.display = 'none';
  } else if (m.state === 'starting') {
    show('vCd');
    byId('cdTxt').textContent = 'Starting…';
    byId('cdN').textContent = '';
    byId('cdSpin').style.display = 'block';
  } else if (m.state === 'recording' || m.state === 'paused') {
    show('vRec');
    base = m.elapsed || 0;
    t0 = performance.now();
    running = m.state === 'recording';
    byId('pill').classList.toggle('paused', !running);
    byId('pauseBtn').innerHTML = icon(running ? 'pause' : 'play');
    clearInterval(timer);
    timer = setInterval(tick, 250);
    tick();
  } else if (m.state === 'stopping') {
    running = false;
    clearInterval(timer);
    show('vProc');
    byId('procTxt').textContent = 'Finishing…';
  } else if (m.state === 'processing') {
    show('vProc');
    byId('procTxt').textContent = `Preparing video… ${Math.round(m.progress || 0)}%`;
    byId('procBar').style.width = `${m.progress || 0}%`;
  }
}

byId('pauseBtn').onclick = () => api.send(running ? 'ctl:pause' : 'ctl:resume');
byId('stopBtn').onclick = () => api.send('ctl:stop');
byId('cdCancel').onclick = () => api.send('ctl:stop');
byId('cancelBtn').onclick = () => {
  if (!cancelArmed) { // first click arms, second click deletes the recording
    cancelArmed = true;
    byId('cancelBtn').classList.add('armed');
    setLabel('Click to delete');
    setTimeout(() => {
      cancelArmed = false;
      byId('cancelBtn').classList.remove('armed');
      if (labelText === 'Click to delete') setLabel('');
    }, 2500);
    return;
  }
  api.send('ctl:cancel');
};

api.on('ctl:state', apply);
api.invoke('ctl:get').then(apply);
