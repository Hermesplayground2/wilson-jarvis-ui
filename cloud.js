/* cloud.js — Nextcloud browser on the Wilson HUD.
   Uses the same server URL and X-Jarvis-Key as Voice (WilsonVoice.api).
   Downloads go through fetch + a Blob, because a plain link cannot send
   that header. There is no delete action: a phone tap must not remove files. */
(() => {
  const MAX_UPLOAD = 50 * 1024 * 1024;
  const TEXT_PREVIEW_MAX = 1024 * 1024;
  const MEDIA_PREVIEW_MAX = 20 * 1024 * 1024;

  const $ = (id) => document.getElementById(id);

  const ICONS = {
    folder: 'M3 7.5h6.2l1.8 2H21v9.2a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.7V7.5z',
    file: 'M7 3.5h7.2L19 8.2V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z M14 3.8V8.4h4.4',
    image: 'M4.5 5.5h15v13h-15v-13z M4.5 15.2l3.6-3.4 2.6 2.4 2.3-2.1 4.5 4.2 M9 9.2h.01',
    pdf: 'M7 3.5h7.2L19 8.2V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z M14 3.8V8.4h4.4 M8.2 16.6v-4.2h2.1a1.4 1.4 0 0 1 0 2.8H8.2',
    audio: 'M9 17.8a2.6 2.6 0 1 1-1.6-2.4V6.2L18 4.4v8.2 M18 15.2a2.6 2.6 0 1 1-1.6-2.4',
    text: 'M7 3.5h10v17H7v-17z M9 8h6 M9 12h6 M9 16h4'
  };

  let cwd = '/';
  let lastItems = [];
  let listGen = 0;
  let loadGen = 0;
  let browsing = false;
  let uploadChain = Promise.resolve();
  let activityToken = 0;
  let previewUrl = '';
  let previewBlob = null;
  let previewName = '';
  let confirming = null;
  let mkdirBusy = false;
  let jobs = [];
  let bound = false;
  let listing = false;

  function formatBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '—';
    if (v < 1024) return Math.round(v) + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let x = v;
    let i = -1;
    do {
      x /= 1024;
      i += 1;
    } while (x >= 1024 && i < units.length - 1);
    const digits = x >= 100 ? 0 : 1;
    let text = x.toFixed(digits);
    if (text.endsWith('.0')) text = text.slice(0, -2);
    return text + ' ' + units[i];
  }

  function normalize(path) {
    const parts = String(path == null ? '/' : path).split('/').filter((p) => p && p !== '.');
    const safe = [];
    parts.forEach((p) => {
      if (p === '..') safe.pop();
      else safe.push(p);
    });
    return '/' + safe.join('/');
  }

  function parentOf(path) {
    const n = normalize(path);
    if (n === '/') return '/';
    const i = n.lastIndexOf('/');
    return i <= 0 ? '/' : n.slice(0, i);
  }

  function joinPath(dir, name) {
    const base = normalize(dir);
    const clean = String(name || '').replace(/^\/+|\/+$/g, '');
    if (!clean) return base;
    return base === '/' ? '/' + clean : base + '/' + clean;
  }

  function formatWhen(value) {
    if (value == null || value === '') return '';
    let ms;
    if (typeof value === 'number') ms = value < 1e12 ? value * 1000 : value;
    else {
      const parsed = Date.parse(String(value));
      if (Number.isNaN(parsed)) return String(value);
      ms = parsed;
    }
    const diff = Date.now() - ms;
    const abs = Math.abs(diff);
    if (abs < 45000) return 'just now';
    if (abs < 3600000) return Math.round(abs / 60000) + 'm ago';
    if (abs < 86400000) return Math.round(abs / 3600000) + 'h ago';
    if (abs < 7 * 86400000) return Math.round(abs / 86400000) + 'd ago';
    try {
      return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (e) {
      return '';
    }
  }

  function fileKind(item) {
    if (item && item.is_dir) return 'folder';
    const type = String((item && item.content_type) || '').toLowerCase();
    const name = String((item && item.name) || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/.test(name)) return 'image';
    if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (type.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/.test(name)) return 'audio';
    if (type.startsWith('text/') || type.includes('json') || type.includes('xml') || /\.(txt|md|json|csv|log|xml|html|css|js|ts)$/.test(name)) return 'text';
    return 'file';
  }

  function canPreview(item) {
    const kind = fileKind(item);
    return kind === 'image' || kind === 'pdf' || kind === 'text';
  }

  function iconEl(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const d = ICONS[kind] || ICONS.file;
    d.split(' M').forEach((part, idx) => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', (idx === 0 ? part : 'M' + part).trim());
      svg.appendChild(path);
    });
    return svg;
  }

  function activity(text, kind, sticky) {
    const el = $('cloudActivity');
    if (!el) return;
    const token = ++activityToken;
    el.textContent = text || '';
    el.className = 'cloud-activity' + (kind ? ' ' + kind : '');
    if (!sticky && text) {
      setTimeout(() => {
        if (activityToken !== token) return;
        el.textContent = '';
        el.className = 'cloud-activity';
      }, 4200);
    }
  }

  function setBadge(kind, label) {
    const el = $('cloudBadge');
    if (!el) return;
    el.className = 'cloud-badge ' + (kind || 'wait');
    el.textContent = label || '';
  }

  function setRefreshing(on) {
    const btn = $('cloudRefresh');
    if (!btn) return;
    btn.classList.toggle('busy', !!on);
    btn.setAttribute('aria-busy', on ? 'true' : 'false');
    btn.textContent = on ? '…' : 'Refresh';
  }

  function setBar(pct) {
    const wrap = $('cloudBarWrap');
    const bar = $('cloudBar');
    if (!wrap || !bar) return;
    if (pct == null || !Number.isFinite(pct)) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const clamped = Math.max(0, Math.min(100, pct));
    bar.style.width = clamped + '%';
    bar.classList.toggle('hot', clamped >= 90);
  }

  function showGate(text, setup) {
    browsing = false;
    listGen += 1;
    const gate = $('cloudGate');
    const browser = $('cloudBrowser');
    const setupBtn = $('cloudSetup');
    if (gate) {
      gate.textContent = text || '';
      gate.classList.toggle('hidden', !text);
    }
    if (browser) browser.classList.add('hidden');
    if (setupBtn) setupBtn.classList.toggle('hidden', !setup);
  }

  function showBrowser() {
    browsing = true;
    const gate = $('cloudGate');
    const browser = $('cloudBrowser');
    const setupBtn = $('cloudSetup');
    if (gate) gate.classList.add('hidden');
    if (browser) browser.classList.remove('hidden');
    if (setupBtn) setupBtn.classList.add('hidden');
  }

  function paintStatus(st) {
    const title = $('cloudTitle');
    const meta = $('cloudMeta');
    const storage = $('cloudStorage');
    if (title) title.textContent = 'Nextcloud';
    const version = st && st.version ? 'v' + st.version : '';
    const user = st && st.user ? String(st.user) : '';
    if (meta) meta.textContent = [version, user].filter(Boolean).join(' · ');
    if (!st || st.ok === false) {
      if (storage) storage.textContent = '';
      setBar(null);
      return;
    }
    const used = formatBytes(st.used_bytes);
    let freeLabel;
    if (st.free_bytes == null && st.quota_unlimited) freeLabel = 'unlimited';
    else freeLabel = formatBytes(st.free_bytes) + ' free';
    if (storage) storage.textContent = used + ' used / ' + freeLabel;
    let pct = null;
    const usedN = Number(st.used_bytes);
    const totalN = Number(st.total_bytes);
    const freeN = Number(st.free_bytes);
    if (Number.isFinite(totalN) && totalN > 0 && Number.isFinite(usedN)) pct = (usedN / totalN) * 100;
    else if (!st.quota_unlimited && Number.isFinite(usedN) && Number.isFinite(freeN) && usedN + freeN > 0) {
      pct = (usedN / (usedN + freeN)) * 100;
    }
    setBar(pct);
  }

  function showUnconfigured(message) {
    setBadge('wait', 'Setup');
    setBar(null);
    const storage = $('cloudStorage');
    const meta = $('cloudMeta');
    if (storage) storage.textContent = '';
    if (meta) meta.textContent = '';
    const title = $('cloudTitle');
    if (title) title.textContent = 'Nextcloud';
    showGate(message || 'Add the phone key and server to open Nextcloud.', true);
  }

  function showOffline(message) {
    setBadge('bad', 'Offline');
    paintStatus(null);
    const title = $('cloudTitle');
    if (title) title.textContent = 'Nextcloud';
    showGate(message || 'Nextcloud is offline. Tap Refresh to try again.', false);
  }

  function paintCrumbs() {
    const host = $('cloudCrumbs');
    const up = $('cloudUp');
    if (up) up.disabled = cwd === '/';
    if (!host) return;
    host.replaceChildren();
    const path = normalize(cwd);
    const parts = path === '/' ? [] : path.split('/').filter(Boolean);
    const items = [{ label: 'Root', path: '/' }];
    let acc = '';
    parts.forEach((part) => {
      acc += '/' + part;
      items.push({ label: part, path: acc });
    });
    items.forEach((item, idx) => {
      if (idx) {
        const sep = document.createElement('span');
        sep.className = 'cloud-sep';
        sep.textContent = '/';
        host.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cloud-crumb' + (idx === items.length - 1 ? ' here' : '');
      btn.textContent = item.label;
      if (idx === items.length - 1) btn.setAttribute('aria-current', 'page');
      btn.addEventListener('click', () => openPath(item.path));
      host.appendChild(btn);
    });
    host.scrollLeft = host.scrollWidth;
  }

  function filteredItems() {
    const q = (($('cloudFilter') && $('cloudFilter').value) || '').trim().toLowerCase();
    const items = lastItems.filter((item) => !q || String(item.name || '').toLowerCase().includes(q));
    items.sort((a, b) => {
      const ad = a.is_dir ? 0 : 1;
      const bd = b.is_dir ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true });
    });
    return items;
  }

  function rowSub(item) {
    if (item.is_dir) return 'Folder';
    const bits = [];
    if (item.size != null) bits.push(formatBytes(item.size));
    const when = formatWhen(item.modified);
    if (when) bits.push(when);
    return bits.join(' · ');
  }

  function renderList() {
    const list = $('cloudList');
    if (!list || listing) return;
    const items = filteredItems();
    const q = (($('cloudFilter') && $('cloudFilter').value) || '').trim();
    list.setAttribute('aria-busy', 'false');
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = q ? 'Nothing in this folder matches.' : 'This folder is empty.';
      list.appendChild(empty);
      return;
    }
    items.forEach((item) => {
      const kind = fileKind(item);
      const row = document.createElement('div');
      row.className = 'cloud-row';
      row.dataset.path = item.path || '';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cloud-open';
      const ico = document.createElement('span');
      ico.className = 'cloud-ico ' + kind;
      ico.appendChild(iconEl(kind));
      const main = document.createElement('span');
      main.className = 'cloud-main';
      const name = document.createElement('span');
      name.className = 'cloud-name';
      name.textContent = item.name || '';
      const sub = document.createElement('span');
      sub.className = 'cloud-sub';
      sub.textContent = rowSub(item);
      main.appendChild(name);
      main.appendChild(sub);
      open.appendChild(ico);
      open.appendChild(main);
      if (item.is_dir) {
        open.setAttribute('aria-label', 'Open folder ' + (item.name || ''));
        open.addEventListener('click', () => openPath(item.path));
      } else {
        open.setAttribute('aria-label', 'Download ' + (item.name || 'file'));
        open.addEventListener('click', () => downloadItem(item));
      }
      row.appendChild(open);
      if (!item.is_dir) {
        const side = document.createElement('div');
        side.className = 'cloud-side';
        if (canPreview(item)) {
          const view = document.createElement('button');
          view.type = 'button';
          view.className = 'cloud-view';
          view.textContent = 'View';
          view.setAttribute('aria-label', 'View ' + (item.name || 'file'));
          view.addEventListener('click', () => previewItem(item));
          side.appendChild(view);
        }
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'cloud-dl';
        save.textContent = 'Download';
        save.setAttribute('aria-label', 'Download ' + (item.name || 'file'));
        save.addEventListener('click', () => downloadItem(item));
        side.appendChild(save);
        row.appendChild(side);
      }
      list.appendChild(row);
    });
  }

  function markRow(path, busy) {
    const list = $('cloudList');
    if (!list) return;
    list.querySelectorAll('.cloud-row').forEach((row) => {
      if (row.dataset.path !== path) return;
      row.classList.toggle('busy', !!busy);
      const sub = row.querySelector('.cloud-sub');
      if (!sub) return;
      if (busy) sub.textContent = 'Downloading…';
    });
  }

  function safeName(name) {
    const base = String(name || 'download').split(/[/\\]/).pop().replace(/[\u0000-\u001f"]/g, '').trim();
    return base || 'download';
  }

  function filenameFromDisposition(header, fallback) {
    const h = String(header || '');
    const star = /filename\*\s*=\s*([^']*)''([^;]+)/i.exec(h);
    if (star) {
      try {
        return safeName(decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')));
      } catch (e) {}
    }
    const quoted = /filename\s*=\s*"([^"]+)"/i.exec(h);
    if (quoted) return safeName(quoted[1]);
    const plain = /filename\s*=\s*([^;]+)/i.exec(h);
    if (plain) return safeName(plain[1]);
    return safeName(fallback);
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName(name);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }

  async function fetchFile(item) {
    const voice = window.WilsonVoice;
    if (!voice || !voice.ready()) {
      showUnconfigured();
      return null;
    }
    const path = item.path || joinPath(cwd, item.name);
    const r = await voice.api('/api/cloud/download?path=' + encodeURIComponent(path), { timeout: 120000 });
    if (r.status === 401) {
      showUnconfigured('Wrong key. Open setup and paste it again.');
      return null;
    }
    if (!r.ok) {
      let msg = 'Download failed (' + r.status + ').';
      try {
        const js = await r.json();
        if (js && js.error) msg = String(js.error);
      } catch (e) {}
      activity(msg, 'bad', true);
      return null;
    }
    let blob = await r.blob();
    const name = filenameFromDisposition(r.headers.get('Content-Disposition'), item.name);
    const type = (r.headers.get('Content-Type') || blob.type || item.content_type || '').split(';')[0].trim();
    if (type && type !== blob.type) blob = new Blob([blob], { type });
    return { blob, name, type };
  }

  async function downloadItem(item) {
    const path = item.path || '';
    markRow(path, true);
    activity('Downloading ' + (item.name || 'file') + '…', '', true);
    try {
      const got = await fetchFile(item);
      if (!got) return;
      saveBlob(got.blob, got.name);
      activity('Saved ' + got.name, 'ok', false);
    } catch (err) {
      if (err && err.code === 'timeout') activity('The download took too long.', 'bad', true);
      else activity('Could not reach Nextcloud.', 'bad', true);
    } finally {
      markRow(path, false);
      renderList();
    }
  }

  function closePreview() {
    const sheet = $('cloudPreview');
    if (sheet) {
      sheet.classList.remove('open');
      sheet.setAttribute('aria-hidden', 'true');
    }
    const body = $('cloudPreviewBody');
    if (body) body.replaceChildren();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    previewBlob = null;
    previewName = '';
  }

  function openPreviewShell(title) {
    const sheet = $('cloudPreview');
    const heading = $('cloudPreviewTitle');
    const body = $('cloudPreviewBody');
    if (heading) heading.textContent = title || 'File';
    if (body) {
      body.replaceChildren();
      const note = document.createElement('p');
      note.className = 'cloud-preview-note';
      note.textContent = 'Opening…';
      body.appendChild(note);
    }
    if (sheet) {
      sheet.classList.add('open');
      sheet.setAttribute('aria-hidden', 'false');
    }
  }

  async function previewItem(item) {
    const kind = fileKind(item);
    const size = Number(item.size);
    const cap = kind === 'text' ? TEXT_PREVIEW_MAX : MEDIA_PREVIEW_MAX;
    if (Number.isFinite(size) && size > cap) {
      activity('Too big to preview. Downloading instead…', '', true);
      downloadItem(item);
      return;
    }
    openPreviewShell(item.name || 'File');
    try {
      const got = await fetchFile(item);
      if (!got) {
        closePreview();
        return;
      }
      previewBlob = got.blob;
      previewName = got.name;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(got.blob);
      const body = $('cloudPreviewBody');
      if (!body) return;
      body.replaceChildren();
      const type = String(got.type || item.content_type || '').toLowerCase();
      if (kind === 'image' || type.startsWith('image/')) {
        const img = document.createElement('img');
        img.alt = got.name;
        img.src = previewUrl;
        body.appendChild(img);
      } else if (kind === 'pdf' || type.includes('pdf')) {
        const frame = document.createElement('iframe');
        frame.title = got.name;
        frame.src = previewUrl;
        body.appendChild(frame);
      } else {
        let text = '';
        try { text = await got.blob.text(); } catch (e) { text = ''; }
        const pre = document.createElement('pre');
        pre.textContent = text;
        body.appendChild(pre);
      }
    } catch (err) {
      closePreview();
      if (err && err.code === 'timeout') activity('The download took too long.', 'bad', true);
      else activity('Could not reach Nextcloud.', 'bad', true);
    }
  }

  function renderJobs() {
    const host = $('cloudJobs');
    if (!host) return;
    host.replaceChildren();
    jobs.forEach((job) => {
      const row = document.createElement('div');
      row.className = 'cloud-job';
      if (job.state === 'ok') row.classList.add('ok');
      if (job.state === 'bad') row.classList.add('bad');
      if (job.state === 'skip') row.classList.add('skip');
      const label = document.createElement('div');
      label.className = 'cloud-job-label';
      label.textContent = job.name || 'File';
      const detail = document.createElement('div');
      detail.className = 'cloud-job-detail';
      detail.textContent = job.detail || '';
      row.appendChild(label);
      row.appendChild(detail);
      if (job.state === 'queued' || job.state === 'uploading') {
        const bar = document.createElement('div');
        bar.className = 'bar cloud-job-bar';
        const fill = document.createElement('i');
        if (job.state === 'uploading') fill.className = 'indeterminate';
        else fill.style.width = '12%';
        bar.appendChild(fill);
        row.appendChild(bar);
      }
      host.appendChild(row);
    });
  }

  function askOverwrite(name) {
    const sheet = $('cloudConfirm');
    const body = $('cloudConfirmBody');
    if (body) body.textContent = '"' + name + '" is already in this folder. Replace it?';
    if (sheet) {
      sheet.classList.add('open');
      sheet.setAttribute('aria-hidden', 'false');
    }
    const keep = $('cloudConfirmNo');
    if (keep) keep.focus();
    return new Promise((resolve) => {
      confirming = (yes) => {
        confirming = null;
        if (sheet) {
          sheet.classList.remove('open');
          sheet.setAttribute('aria-hidden', 'true');
        }
        resolve(!!yes);
      };
    });
  }

  function formFor(file, dir, overwrite) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    fd.append('dir', dir || '/');
    if (overwrite) fd.append('overwrite', '1');
    return fd;
  }

  async function uploadOne(file, dir) {
    const voice = window.WilsonVoice;
    const job = { name: file.name || 'file', state: 'queued', detail: 'Waiting…' };
    jobs.push(job);
    renderJobs();
    if (file.size > MAX_UPLOAD) {
      job.state = 'bad';
      job.detail = 'Over 50 MB';
      renderJobs();
      return;
    }
    const send = async (overwrite) => {
      job.state = 'uploading';
      job.detail = overwrite ? 'Replacing…' : 'Uploading…';
      renderJobs();
      const q = overwrite ? '?overwrite=1' : '';
      return voice.api('/api/cloud/upload' + q, {
        method: 'POST',
        body: formFor(file, dir, overwrite),
        timeout: 180000
      });
    };
    try {
      let r = await send(false);
      if (r.status === 409) {
        try { await r.json(); } catch (e) {}
        job.state = 'queued';
        job.detail = 'Already exists';
        renderJobs();
        const yes = await askOverwrite(file.name || 'file');
        if (!yes) {
          job.state = 'skip';
          job.detail = 'Kept the existing file';
          renderJobs();
          return;
        }
        r = await send(true);
      }
      let js = {};
      try { js = await r.clone().json(); } catch (e) { js = {}; }
      if (r.status === 401) {
        job.state = 'bad';
        job.detail = 'Wrong key';
        renderJobs();
        showUnconfigured('Wrong key. Open setup and paste it again.');
        return false;
      }
      if (r.status === 413) {
        job.state = 'bad';
        job.detail = 'Over 50 MB';
        renderJobs();
        return;
      }
      if (!r.ok || js.ok === false) {
        job.state = 'bad';
        job.detail = (js && js.error) ? String(js.error) : ('Upload failed (' + r.status + ')');
        renderJobs();
        return;
      }
      job.state = 'ok';
      job.detail = 'Saved';
      renderJobs();
      return true;
    } catch (err) {
      job.state = 'bad';
      job.detail = (err && err.code === 'timeout') ? 'Timed out' : 'Could not reach Nextcloud';
      renderJobs();
      return true;
    }
  }

  function enqueueUploads(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return uploadChain;
    if (!browsing) return uploadChain;
    const dir = cwd || '/';
    uploadChain = uploadChain.then(async () => {
      jobs = [];
      renderJobs();
      for (let i = 0; i < files.length; i += 1) {
        const keepGoing = await uploadOne(files[i], dir);
        if (keepGoing === false) break;
      }
      if (browsing && normalize(cwd) === normalize(dir)) await loadList();
    }).catch(() => {});
    return uploadChain;
  }

  async function loadList() {
    const voice = window.WilsonVoice;
    if (!voice || !voice.ready()) {
      showUnconfigured();
      return;
    }
    const my = ++listGen;
    listing = true;
    const list = $('cloudList');
    paintCrumbs();
    if (list) {
      list.setAttribute('aria-busy', 'true');
      list.replaceChildren();
      const pending = document.createElement('div');
      pending.className = 'empty';
      pending.textContent = 'Opening folder…';
      list.appendChild(pending);
    }
    try {
      const r = await voice.api('/api/cloud/list?path=' + encodeURIComponent(cwd), { timeout: 20000 });
      if (my !== listGen) return;
      if (r.status === 401) {
        listing = false;
        showUnconfigured('Wrong key. Open setup and paste it again.');
        return;
      }
      let js = {};
      try { js = await r.json(); } catch (e) { js = {}; }
      if (my !== listGen) return;
      if (!r.ok || js.ok === false) {
        listing = false;
        lastItems = [];
        if (list) {
          list.setAttribute('aria-busy', 'false');
          list.replaceChildren();
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = (js && js.error) ? String(js.error) : 'Could not open that folder.';
          list.appendChild(empty);
        }
        return;
      }
      cwd = normalize(js.path || cwd);
      lastItems = Array.isArray(js.items) ? js.items.slice() : [];
      listing = false;
      paintCrumbs();
      renderList();
    } catch (err) {
      if (my !== listGen) return;
      listing = false;
      lastItems = [];
      if (list) {
        list.setAttribute('aria-busy', 'false');
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = (err && err.code === 'timeout') ? 'The folder list took too long.' : 'Could not reach Nextcloud.';
        list.appendChild(empty);
      }
    }
  }

  function closeMkdir() {
    const box = $('cloudMkdir');
    if (box) box.classList.add('hidden');
  }

  function openPath(path) {
    cwd = normalize(path);
    const filter = $('cloudFilter');
    if (filter) filter.value = '';
    closeMkdir();
    return loadList();
  }

  async function createFolder() {
    const voice = window.WilsonVoice;
    if (mkdirBusy) return;
    if (!voice || !voice.ready()) {
      showUnconfigured();
      return;
    }
    const input = $('cloudMkdirName');
    const name = input ? input.value.trim() : '';
    if (!name || name === '.' || name === '..' || /[\\/\u0000]/.test(name)) {
      activity('Use a folder name without slashes.', 'bad', true);
      return;
    }
    const path = joinPath(cwd, name);
    activity('Creating ' + name + '…', '', true);
    mkdirBusy = true;
    try {
      const r = await voice.api('/api/cloud/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
        timeout: 20000
      });
      let js = {};
      try { js = await r.json(); } catch (e) { js = {}; }
      if (r.status === 401) {
        showUnconfigured('Wrong key. Open setup and paste it again.');
        return;
      }
      if (r.status === 409) {
        activity('That folder already exists.', 'bad', true);
        return;
      }
      if (!r.ok || js.ok === false) {
        activity((js && js.error) ? String(js.error) : 'Could not create the folder.', 'bad', true);
        return;
      }
      if (input) input.value = '';
      const box = $('cloudMkdir');
      if (box) box.classList.add('hidden');
      activity('Created ' + name, 'ok', false);
      await loadList();
    } catch (err) {
      if (err && err.code === 'timeout') activity('Creating the folder took too long.', 'bad', true);
      else activity('Could not reach Nextcloud.', 'bad', true);
    } finally {
      mkdirBusy = false;
    }
  }

  async function readStatus() {
    const voice = window.WilsonVoice;
    if (!voice.url() && voice.topic()) {
      try { await voice.refreshUrl(); } catch (e) {}
    }
    const r = await voice.api('/api/cloud/status', { timeout: 12000 });
    let js = {};
    try { js = await r.json(); } catch (e) { js = {}; }
    return { status: r.status, body: js, okHttp: r.ok };
  }

  async function loadAll() {
    const voice = window.WilsonVoice;
    const my = ++loadGen;
    if (!voice || !voice.ready()) {
      showUnconfigured();
      return;
    }
    setRefreshing(true);
    setBadge('wait', 'Checking');
    try {
      const res = await readStatus();
      if (my !== loadGen) return;
      if (res.status === 401) {
        showUnconfigured('Wrong key. Open setup and paste it again.');
        return;
      }
      const st = res.body || {};
      if (!res.okHttp || st.ok === false) {
        showOffline((st && st.error) ? String(st.error) : 'Nextcloud is offline. Tap Refresh to try again.');
        return;
      }
      paintStatus(st);
      if (st.installed === false) {
        setBadge('bad', 'Offline');
        showGate('Nextcloud is not installed on this server.', false);
        return;
      }
      if (st.maintenance) setBadge('warn', 'Maintenance');
      else setBadge('ok', 'Online');
      showBrowser();
      await loadList();
    } catch (err) {
      if (my !== loadGen) return;
      if (err && err.code === 'no-url') showUnconfigured();
      else if (err && err.code === 'timeout') showOffline('The server did not answer.');
      else showOffline('Could not reach Nextcloud.');
    } finally {
      if (my === loadGen) setRefreshing(false);
    }
  }

  async function pollStatus() {
    const pane = $('pane-cloud');
    if (!pane || !pane.classList.contains('active')) return;
    const voice = window.WilsonVoice;
    if (!voice || !voice.ready()) return;
    try {
      const res = await readStatus();
      if (res.status === 401) return;
      const st = res.body || {};
      if (!res.okHttp || st.ok === false || st.installed === false) {
        if (browsing || st.installed === false) {
          if (st.installed === false && st.ok !== false) {
            setBadge('bad', 'Offline');
            showGate('Nextcloud is not installed on this server.', false);
          } else if (browsing) {
            showOffline((st && st.error) ? String(st.error) : 'Nextcloud is offline. Tap Refresh to try again.');
          }
        }
        return;
      }
      if (!browsing) {
        loadAll();
        return;
      }
      if (st.maintenance) setBadge('warn', 'Maintenance');
      else setBadge('ok', 'Online');
      paintStatus(st);
    } catch (e) {}
  }

  function openSetup() {
    const tab = document.querySelector('[data-pane="pane-call"]');
    if (tab) tab.click();
    if (window.WilsonVoice) WilsonVoice.openSetup('Add the phone key and server to open Nextcloud.');
  }

  function filesFromList(list) {
    return Array.from(list || []).filter((file) => file && file.name);
  }

  function filesFromTransfer(dt) {
    if (!dt) return [];
    const direct = filesFromList(dt.files);
    if (direct.length) return direct;
    const items = dt.items ? Array.from(dt.items) : [];
    const out = [];
    items.forEach((item) => {
      if (!item || item.kind !== 'file' || !item.getAsFile) return;
      const file = item.getAsFile();
      if (file) out.push(file);
    });
    return out;
  }

  function bind() {
    if (bound) return;
    bound = true;
    const refreshBtn = $('cloudRefresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => { loadAll(); });
    const setup = $('cloudSetup');
    if (setup) setup.addEventListener('click', openSetup);
    const up = $('cloudUp');
    if (up) up.addEventListener('click', () => { if (cwd !== '/') openPath(parentOf(cwd)); });
    const filter = $('cloudFilter');
    if (filter) filter.addEventListener('input', renderList);
    const uploadBtn = $('cloudUpload');
    const fileInput = $('cloudFile');
    if (uploadBtn && fileInput) {
      uploadBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', () => {
        const files = filesFromList(fileInput.files);
        fileInput.value = '';
        enqueueUploads(files);
      });
    }
    const mkdirBtn = $('cloudMkdirBtn');
    const mkdirBox = $('cloudMkdir');
    if (mkdirBtn && mkdirBox) {
      mkdirBtn.addEventListener('click', () => {
        mkdirBox.classList.remove('hidden');
        const input = $('cloudMkdirName');
        if (input) input.focus();
      });
    }
    const mkdirCancel = $('cloudMkdirCancel');
    if (mkdirCancel && mkdirBox) {
      mkdirCancel.addEventListener('click', () => {
        mkdirBox.classList.add('hidden');
        const input = $('cloudMkdirName');
        if (input) input.value = '';
      });
    }
    if (mkdirBox) {
      mkdirBox.addEventListener('submit', (e) => {
        e.preventDefault();
        createFolder();
      });
    }
    const pane = $('pane-cloud');
    if (pane) {
      let dragDepth = 0;
      const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') !== -1;
      pane.addEventListener('dragenter', (e) => {
        if (!browsing || !hasFiles(e)) return;
        e.preventDefault();
        dragDepth += 1;
        pane.classList.add('dragover');
      });
      pane.addEventListener('dragover', (e) => {
        if (!browsing || !hasFiles(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      });
      pane.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (!dragDepth) pane.classList.remove('dragover');
      });
      pane.addEventListener('drop', (e) => {
        dragDepth = 0;
        pane.classList.remove('dragover');
        if (!browsing) return;
        e.preventDefault();
        const files = filesFromTransfer(e.dataTransfer);
        enqueueUploads(files);
      });
    }
    const yes = $('cloudConfirmYes');
    const no = $('cloudConfirmNo');
    if (yes) yes.addEventListener('click', () => { if (confirming) confirming(true); });
    if (no) no.addEventListener('click', () => { if (confirming) confirming(false); });
    const confirmSheet = $('cloudConfirm');
    if (confirmSheet) {
      confirmSheet.addEventListener('click', (e) => {
        if (e.target === confirmSheet && confirming) confirming(false);
      });
    }
    const previewClose = $('cloudPreviewClose');
    if (previewClose) previewClose.addEventListener('click', closePreview);
    const previewSave = $('cloudPreviewSave');
    if (previewSave) {
      previewSave.addEventListener('click', () => {
        if (previewBlob) saveBlob(previewBlob, previewName);
      });
    }
    const previewSheet = $('cloudPreview');
    if (previewSheet) {
      previewSheet.addEventListener('click', (e) => {
        if (e.target === previewSheet) closePreview();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (confirming) confirming(false);
      else if ($('cloudPreview') && $('cloudPreview').classList.contains('open')) closePreview();
    });
    document.addEventListener('visibilitychange', () => {
      const el = $('pane-cloud');
      if (document.visibilityState === 'visible' && el && el.classList.contains('active')) loadAll();
    });
    setInterval(pollStatus, 20000);
  }

  window.WilsonCloud = {
    activate: loadAll,
    refresh: loadAll,
    formatBytes,
    normalizePath: normalize,
    enqueue: enqueueUploads
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
