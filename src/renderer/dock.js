// Desktop toolbar: screenshot, record/stop, audio toggles, gallery, settings.
const byId = (id) => document.getElementById(id);
hydrateIcons();

let S = {};
let state = 'idle';
let audio = null; // live audio state while recording
let collapsed = false;
const recording = () => state === 'recording' || state === 'paused';
const active = () => recording() || state === 'countdown' || state === 'starting';

// Tooltips are real windows that would show up in recordings, so they are removed while recording.
const titles = new Map();
function setTitle(el, text) {
  if (active()) {
    titles.set(el, text);
    el.removeAttribute('title');
  } else {
    titles.delete(el);
    el.title = text;
  }
}
function syncTitles() {
  document.querySelectorAll('[title]').forEach((el) => {
    if (active()) { titles.set(el, el.title); el.removeAttribute('title'); }
  });
  if (!active()) {
    titles.forEach((text, el) => { el.title = text; });
    titles.clear();
  }
}

function paint() {
  const busy = state !== 'idle';
  const live = active();
  for (const id of ['recBtn', 'miniRec']) {
    const b = byId(id);
    b.classList.toggle('rec', live);
    b.innerHTML = icon(live ? 'stop' : 'film');
    b.disabled = busy && !live;
    setTitle(b, live ? 'Stop recording' : 'Record video — select an area (click for full screen)');
  }
  byId('shotBtn').disabled = busy;
  const sys = audio ? audio.sys : !!S.systemAudio;
  const mic = audio ? audio.mic : !!S.mic;
  const paintAudio = (b, on, onIcon, offIcon, name) => {
    b.classList.toggle('on', on);
    b.classList.toggle('off', !on);
    b.innerHTML = icon(on ? onIcon : offIcon);
    setTitle(b, `${name}: ${on ? 'on' : 'off'} (click to switch)`);
    if (!on) b.style.setProperty('--lv', '0px');
  };
  paintAudio(byId('sysBtn'), sys, 'volume', 'volumeX', 'System audio');
  paintAudio(byId('micBtn'), mic, 'mic', 'micOff', 'Microphone');
  syncTitles();
}
function setCollapsed(value) {
  collapsed = value;
  byId('dock').classList.toggle('collapsed', value);
  byId('colBtn').innerHTML = icon(value ? 'chevDown' : 'chevUp');
  setTitle(byId('colBtn'), value ? 'Expand' : 'Collapse');
}
async function toggleAudio(key) {
  const current = audio ? audio[key] : !!(key === 'sys' ? S.systemAudio : S.mic);
  const result = await api.invoke('dock:audio', { [key]: !current });
  if (!result) return;
  if (recording()) audio = result;
  else if (key === 'sys') S.systemAudio = result.sys;
  else S.mic = result.mic;
  paint();
}

byId('shotBtn').onclick = () => api.send('dock:shot');
byId('recBtn').onclick = () => api.send('dock:record');
byId('miniRec').onclick = () => api.send('dock:record');
byId('galBtn').onclick = () => api.send('dock:open', 'gallery');
byId('setBtn').onclick = () => api.send('dock:open', 'settings');
byId('colBtn').onclick = () => { setCollapsed(!collapsed); api.send('dock:collapse', collapsed); };
byId('sysBtn').onclick = () => toggleAudio('sys');
byId('micBtn').onclick = () => toggleAudio('mic');

api.on('app:state', (next) => {
  state = next;
  if (!recording()) audio = null;
  paint();
});
api.on('settings:changed', (next) => {
  S = next;
  if (audio) { audio.sys = next.systemAudio; audio.mic = next.mic; }
  paint();
});
api.on('ctl:levels', (levels) => {
  const sys = audio ? audio.sys : S.systemAudio;
  const mic = audio ? audio.mic : S.mic;
  byId('sysBtn').style.setProperty('--lv', `${sys ? Math.round(levels.sys * 11) : 0}px`);
  byId('micBtn').style.setProperty('--lv', `${mic ? Math.round(levels.mic * 11) : 0}px`);
});

api.invoke('dock:init').then((d) => {
  S = d.settings;
  state = d.state;
  audio = d.audio;
  setCollapsed(!!S.dockCollapsed);
  paint();
});
