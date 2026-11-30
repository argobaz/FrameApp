// Preview window: image editor (pen, rectangle, arrow, text, blur) or video player,
// with Copy / Save As / Show in Folder / Delete.
let info = null;
let isImage = false;
const cv = $('#cv');
const ctx = cv.getContext('2d');
const vid = $('#vid');
const img = new Image();
const tmp = document.createElement('canvas');
const tctx = tmp.getContext('2d');

let tool = null;
let color = '#ef4444';
let sizeIdx = 1;
let shapes = [];
let redoStack = [];
let current = null;
let dirty = false;
let K = 1; // scales strokes and text with the image size
let busy = false;

// ------------------------------------------------------------------ drawing
const lineW = () => [3, 6, 10][sizeIdx] * K;
const fontPx = () => [22, 34, 52][sizeIdx] * K;

function drawShape(s, live) {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.w;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (s.type === 'pen') {
    ctx.beginPath();
    s.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    if (s.pts.length === 1) ctx.lineTo(s.pts[0][0] + 0.1, s.pts[0][1]);
    ctx.stroke();
  } else if (s.type === 'rect') {
    ctx.strokeRect(Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1));
  } else if (s.type === 'arrow') {
    const ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    const head = Math.min(len * 0.6, s.w * 3.2 + 12);
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.lineTo(s.x2 - Math.cos(ang) * head * 0.7, s.y2 - Math.sin(ang) * head * 0.7);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(s.x2, s.y2);
    ctx.lineTo(s.x2 - head * Math.cos(ang - 0.45), s.y2 - head * Math.sin(ang - 0.45));
    ctx.lineTo(s.x2 - head * Math.cos(ang + 0.45), s.y2 - head * Math.sin(ang + 0.45));
    ctx.closePath();
    ctx.fill();
  } else if (s.type === 'text') {
    ctx.font = `700 ${s.size}px "Segoe UI", sans-serif`;
    ctx.textBaseline = 'top';
    ctx.lineWidth = Math.max(2, s.size / 7);
    ctx.strokeStyle = s.color === '#000000' ? 'rgba(255,255,255,.85)' : 'rgba(0,0,0,.8)';
    ctx.strokeText(s.text, s.x, s.y);
    ctx.fillText(s.text, s.x, s.y);
  } else if (s.type === 'blur') {
    const x = Math.round(Math.min(s.x1, s.x2));
    const y = Math.round(Math.min(s.y1, s.y2));
    const w = Math.round(Math.abs(s.x2 - s.x1));
    const h = Math.round(Math.abs(s.y2 - s.y1));
    if (w > 2 && h > 2) {
      const block = Math.max(8, Math.round(Math.max(img.width, img.height) / 90));
      const sw = Math.max(1, Math.ceil(w / block));
      const sh = Math.max(1, Math.ceil(h / block));
      tmp.width = sw;
      tmp.height = sh;
      tctx.imageSmoothingEnabled = true;
      tctx.drawImage(img, x, y, w, h, 0, 0, sw, sh);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, sw, sh, x, y, w, h);
      ctx.imageSmoothingEnabled = true;
    }
    if (live) {
      ctx.setLineDash([6 * K, 4 * K]);
      ctx.lineWidth = 1.5 * K;
      ctx.strokeStyle = '#a78bfa';
      ctx.strokeRect(x, y, w, h);
    }
  }
  ctx.restore();
}
function render() {
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(img, 0, 0);
  // Blur first (it pixelates the original picture), then everything else on top.
  const all = current ? [...shapes, current] : shapes;
  all.filter((s) => s.type === 'blur').forEach((s) => drawShape(s, s === current));
  all.filter((s) => s.type !== 'blur').forEach((s) => drawShape(s, s === current));
  $('#undoBtn').disabled = !shapes.length;
  $('#redoBtn').disabled = !redoStack.length;
}
function fit() {
  if (!isImage || !img.width) return;
  const stage = $('#stage');
  const cs = getComputedStyle(stage);
  const aw = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ah = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const scale = Math.min(1 / (devicePixelRatio || 1), aw / img.width, ah / img.height);
  cv.style.width = `${Math.round(img.width * scale)}px`;
  cv.style.height = `${Math.round(img.height * scale)}px`;
}
function toCanvas(e) {
  const r = cv.getBoundingClientRect();
  return { x: (e.clientX - r.left) * cv.width / r.width, y: (e.clientY - r.top) * cv.height / r.height };
}
function commit(shape) {
  shapes.push(shape);
  redoStack = [];
  dirty = true;
  render();
}
function setTool(next) {
  tool = tool === next ? null : next;
  $$('.tool[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  cv.classList.toggle('draw', !!tool && tool !== 'text');
  cv.classList.toggle('textc', tool === 'text');
}

cv.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !tool) return;
  const p = toCanvas(e);
  if (tool === 'text') { e.preventDefault(); openText(e, p); return; }
  current = tool === 'pen'
    ? { type: 'pen', color, w: lineW(), pts: [[p.x, p.y]] }
    : { type: tool, color, w: lineW(), x1: p.x, y1: p.y, x2: p.x, y2: p.y };
  render();
});
window.addEventListener('mousemove', (e) => {
  if (!current) return;
  const p = toCanvas(e);
  if (current.type === 'pen') {
    current.pts.push([p.x, p.y]);
  } else {
    current.x2 = p.x;
    current.y2 = p.y;
    if (e.shiftKey && current.type === 'rect') { // Shift: square
      const d = Math.max(Math.abs(p.x - current.x1), Math.abs(p.y - current.y1));
      current.x2 = current.x1 + Math.sign(p.x - current.x1) * d;
      current.y2 = current.y1 + Math.sign(p.y - current.y1) * d;
    }
  }
  render();
});
window.addEventListener('mouseup', () => {
  if (!current) return;
  const s = current;
  current = null;
  const tiny = s.type !== 'pen' && Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 3;
  if (tiny) render(); else commit(s);
});

// text
let textPos = null;
const textIn = $('#textIn');
function openText(e, p) {
  if (textIn.style.display === 'block') commitText();
  textPos = p;
  const r = cv.getBoundingClientRect();
  textIn.style.display = 'block';
  textIn.style.left = `${e.clientX}px`;
  textIn.style.top = `${e.clientY - 4}px`;
  textIn.style.fontSize = `${Math.max(12, fontPx() * r.width / cv.width)}px`;
  textIn.style.color = color;
  textIn.value = '';
  setTimeout(() => textIn.focus(), 0);
}
function commitText() {
  const value = textIn.value.trim();
  textIn.style.display = 'none';
  if (value && textPos) commit({ type: 'text', color, size: fontPx(), x: textPos.x, y: textPos.y, text: value });
  textPos = null;
}
textIn.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') commitText();
  if (e.key === 'Escape') { textIn.value = ''; commitText(); }
});
textIn.addEventListener('blur', commitText);

function undo() { if (shapes.length) { redoStack.push(shapes.pop()); dirty = true; render(); } }
function redo() { if (redoStack.length) { shapes.push(redoStack.pop()); dirty = true; render(); } }

// ------------------------------------------------------------------ file actions
// Windows keeps a playing video file open; let go of it before moving or deleting it.
function releaseVideo() {
  if (isImage) return;
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
}
function loadVideo() {
  if (!isImage && info) vid.src = info.url.split('?')[0];
}
async function flush() {
  if (isImage && dirty) {
    info = await api.invoke('preview:write-image', cv.toDataURL('image/png'));
    dirty = false;
    showInfo();
  }
}
async function guarded(action) {
  if (busy) return;
  busy = true;
  try { await action(); } catch (e) { toast(`Something went wrong: ${e.message || e}`, false); } finally { busy = false; }
}
const copy = () => guarded(async () => {
  if (isImage) {
    await api.invoke('preview:copy-image', cv.toDataURL('image/png'));
    await flush();
    toast('Image copied to the clipboard');
  } else {
    const ok = await api.invoke('preview:copy-file');
    toast(ok ? 'Video copied — paste it into Discord, a chat or a folder' : "Couldn't copy the video", ok);
  }
});
const saveAs = () => guarded(async () => {
  await flush();
  const time = isImage ? 0 : vid.currentTime;
  releaseVideo();
  try {
    const next = await api.invoke('preview:save-as');
    if (next) { info = next; showInfo(); toast(`Saved: ${next.name}`); }
  } finally {
    loadVideo();
    if (!isImage && time) vid.currentTime = time;
  }
});
let deleteArmed = false;
let deleteTimer = 0;
const del = () => guarded(async () => {
  const btn = $('#delBtn');
  const label = btn.querySelector('span');
  if (!deleteArmed) { // first click arms, second click deletes
    deleteArmed = true;
    btn.classList.add('armed');
    label.textContent = 'Sure?';
    clearTimeout(deleteTimer);
    deleteTimer = setTimeout(() => { deleteArmed = false; btn.classList.remove('armed'); label.textContent = 'Delete'; }, 2500);
    return;
  }
  dirty = false;
  releaseVideo();
  const ok = await api.invoke('preview:delete');
  if (!ok) { loadVideo(); toast("Couldn't delete the file", false); }
});
function showInfo() {
  if (!info) return;
  $('#fname').textContent = info.name;
  let dims = '';
  if (isImage && img.width) dims = `${img.width}×${img.height} · `;
  if (!isImage && vid.videoWidth) dims = `${vid.videoWidth}×${vid.videoHeight} · ${fmtTime(vid.duration)} · `;
  $('#fmeta').textContent = `${dims}${fmtSize(info.size)} · ${fmtDate(info.mtime)}`;
  document.title = `${info.name} — FrameApp`;
}

// ------------------------------------------------------------------ init
(async function init() {
  hydrateIcons();
  bindWindowButtons();
  info = await api.invoke('preview:info');
  if (!info) {
    $('#loading').classList.add('hide');
    toast('File not found', false);
    return;
  }
  isImage = !info.isVideo;
  document.body.classList.add(isImage ? 'image' : 'video');
  $('#title').textContent = isImage ? 'Image Editor' : 'Video Preview';

  if (isImage) {
    img.onload = () => {
      cv.width = img.width;
      cv.height = img.height;
      K = Math.max(1, Math.max(img.width, img.height) / 1400);
      render();
      fit();
      showInfo();
      $('#loading').classList.add('hide');
    };
    img.onerror = () => { $('#loading').classList.add('hide'); toast("Couldn't open the image", false); };
    img.src = info.url;
  } else {
    vid.addEventListener('loadedmetadata', () => { $('#loading').classList.add('hide'); showInfo(); });
    vid.addEventListener('error', () => {
      if (!vid.getAttribute('src')) return; // released on purpose
      $('#loading').classList.add('hide');
      toast("Couldn't open the video", false);
    });
    loadVideo();
  }
  showInfo();

  $$('.tool[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  $$('.sw').forEach((b) => b.addEventListener('click', () => {
    color = b.dataset.c;
    $$('.sw').forEach((x) => x.classList.toggle('active', x === b));
    if (!tool) setTool('pen');
  }));
  $$('.sz').forEach((b) => b.addEventListener('click', () => {
    sizeIdx = Number(b.dataset.s);
    $$('.sz').forEach((x) => x.classList.toggle('active', x === b));
  }));
  $('#undoBtn').addEventListener('click', undo);
  $('#redoBtn').addEventListener('click', redo);
  $('#copyBtn').addEventListener('click', copy);
  $('#saveBtn').addEventListener('click', saveAs);
  $('#folderBtn').addEventListener('click', () => guarded(async () => { await flush(); await api.invoke('preview:show'); }));
  $('#delBtn').addEventListener('click', del);
  window.addEventListener('resize', fit);

  window.addEventListener('keydown', (e) => {
    if (document.activeElement === textIn) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === 'z') { e.preventDefault(); undo(); }
    else if (e.ctrlKey && (k === 'y' || (e.shiftKey && k === 'z'))) { e.preventDefault(); redo(); }
    else if (e.ctrlKey && k === 'c') { e.preventDefault(); copy(); }
    else if (e.ctrlKey && k === 's') { e.preventDefault(); saveAs(); }
    else if (k === 'delete') del();
    else if (k === 'escape') { if (tool) setTool(tool); else api.send('win:close'); }
    else if (isImage && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const map = { p: 'pen', r: 'rect', a: 'arrow', t: 'text', b: 'blur' };
      if (map[k]) setTool(map[k]);
    }
  });

  // The window is closing: save pending annotations first.
  api.on('preview:flush', async () => {
    try { await flush(); } catch { /* close anyway */ }
    api.send('preview:close-now');
  });
})();
