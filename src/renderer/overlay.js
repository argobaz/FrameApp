// Full-screen overlay for picking an area (video or screenshot).
const byId = (id) => document.getElementById(id);
let start = null;
let sent = false;
let forVideo = true;

function finish(rect) {
  if (sent) return;
  sent = true;
  api.send('overlay:result', rect);
}
function rectFrom(a, b) {
  const x = Math.max(0, Math.min(a.x, b.x));
  const y = Math.max(0, Math.min(a.y, b.y));
  const x2 = Math.min(innerWidth, Math.max(a.x, b.x));
  const y2 = Math.min(innerHeight, Math.max(a.y, b.y));
  return { x, y, width: x2 - x, height: y2 - y };
}
function drawSelection(r) {
  const sel = byId('sel');
  sel.style.display = 'block';
  sel.style.left = `${r.x}px`;
  sel.style.top = `${r.y}px`;
  sel.style.width = `${r.width}px`;
  sel.style.height = `${r.height}px`;
  const dpr = devicePixelRatio || 1;
  const dims = byId('dims');
  dims.textContent = `${Math.round(r.width * dpr)} × ${Math.round(r.height * dpr)}`;
  dims.style.top = r.y < 34 ? '6px' : '-30px';
  dims.style.left = r.y < 34 ? '6px' : '0';
}

addEventListener('mousemove', (e) => {
  byId('chx').style.top = `${e.clientY}px`;
  byId('chy').style.left = `${e.clientX}px`;
  if (start) drawSelection(rectFrom(start, { x: e.clientX, y: e.clientY }));
});
addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  start = { x: e.clientX, y: e.clientY };
  document.body.classList.add('dragging');
  byId('shade').style.display = 'none';
  drawSelection(rectFrom(start, start));
});
addEventListener('mouseup', (e) => {
  if (e.button !== 0 || !start) return;
  let r = rectFrom(start, { x: e.clientX, y: e.clientY });
  start = null;
  if (r.width < 8 || r.height < 8) r = { x: 0, y: 0, width: innerWidth, height: innerHeight }; // a click = full screen
  if (forVideo) { // video sizes must be even numbers
    r.width = Math.max(16, Math.round(r.width / 2) * 2);
    r.height = Math.max(16, Math.round(r.height / 2) * 2);
  }
  finish(r);
});
addEventListener('keydown', (e) => { if (e.key === 'Escape') finish(null); });
addEventListener('contextmenu', (e) => { e.preventDefault(); finish(null); });

(async () => {
  const init = await api.invoke('overlay:init');
  forVideo = init.kind === 'record';
  document.body.classList.add(`kind-${init.kind}`);
  byId('hintT').innerHTML = forVideo
    ? `${icon('scan')}Select the area to record`
    : `${icon('camera')}Select an area for the screenshot`;
  if (init.bg) {
    const bg = byId('bg');
    bg.src = init.bg;
    try { await bg.decode(); } catch { /* show anyway */ }
  }
  requestAnimationFrame(() => api.send('overlay:ready'));
})();
