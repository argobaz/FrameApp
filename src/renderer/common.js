// Shared helpers for the app's windows.
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function bindWindowButtons() {
  const minBtn = $('#minBtn');
  const maxBtn = $('#maxBtn');
  const closeBtn = $('#closeBtn');
  if (minBtn) minBtn.addEventListener('click', () => api.send('win:minimize'));
  if (maxBtn) maxBtn.addEventListener('click', () => api.send('win:maximize'));
  if (closeBtn) closeBtn.addEventListener('click', () => api.send('win:close'));
}

let toastTimer = 0;
function toast(message, ok = true) {
  const t = $('#toast');
  if (!t) return;
  t.innerHTML = `${ok ? icon('check') : ''}<span></span>`;
  t.querySelector('span').textContent = message;
  t.classList.toggle('error', !ok);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

// e.g. "30 Nov 2026, 07:51" (English month names, matching the rest of the app).
const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
function fmtDate(ms) { return dateFormat.format(new Date(ms)); }

function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

// Segmented control: <div class="seg"><button data-v="...">…</button>…</div>
function segInit(el, value, onChange) {
  const buttons = $$('button', el);
  const setActive = (v) => buttons.forEach((b) => b.classList.toggle('active', b.dataset.v === String(v)));
  setActive(value);
  buttons.forEach((b) => b.addEventListener('click', () => { setActive(b.dataset.v); onChange(b.dataset.v); }));
  return setActive;
}
