/* voice.js — hands-free call to the home-PC voice server (Vision / Jarvis).
   One tap starts a loop: listen (VAD) -> POST /api/talk -> play /api/audio
   chunks -> listen again. The phone key, server URL and ntfy topic live in
   localStorage only. A one-time fragment (#pane-call&k=&u=&t=) fills them
   and is then removed from the address bar. Nothing here is a secret. */
(() => {
  const LS_KEY = 'jarvis.voice.key';
  const LS_URL = 'jarvis.voice.url';
  const LS_TOPIC = 'jarvis.voice.topic';
  const LS_BOT = 'jarvis.voice.bot';

  const PRE_FRAMES = 6;
  const END_MS = 900;
  const MIN_MS = 350;
  const MAX_MS = 30000;
  const BARGE_FRAMES = 5;
  const BARGE_ARM_MS = 280;
  const BARGE_MIN_RMS = 0.055;

  const $ = (id) => document.getElementById(id);

  function safeDecode(v) {
    let cur = String(v ?? '');
    for (let i = 0; i < 2; i++) {
      if (!/%[0-9A-Fa-f]{2}/.test(cur)) break;
      try {
        const next = decodeURIComponent(cur);
        if (next === cur) break;
        cur = next;
      } catch (e) {
        break;
      }
    }
    return cur;
  }

  function normalizeKey(v) {
    const s = String(v || '').replace(/[\r\n]/g, '').trim();
    if (!s || s.length > 512) return '';
    return s;
  }

  function normalizeServerUrl(v) {
    let s = safeDecode(String(v || '').trim()).replace(/^['"]+|['"]+$/g, '').trim();
    if (!s || !/^https?:\/\//i.test(s)) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.username || u.password) return '';
      let path = u.pathname.replace(/\/+$/, '');
      if (path === '/') path = '';
      return u.origin + path + u.search;
    } catch (e) {
      return '';
    }
  }

  function normalizeTopic(v) {
    let s = safeDecode(String(v || '').trim());
    if (!s) return '';
    const link = s.match(/^https?:\/\/ntfy\.sh\/([^/?#]+)/i);
    if (link) s = safeDecode(link[1]);
    s = s.replace(/^\/+|\/+$/g, '');
    if (!s || /\s/.test(s) || s.includes('/') || s.length > 128) return '';
    return s;
  }

  function normalizeLang(v) {
    const s = String(v || '').trim();
    if (/^[A-Za-z]{2}(?:-[A-Za-z]{2})?$/.test(s)) return s.toUpperCase();
    return '';
  }

  function parseSetupFragment(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    const parsed = { pane: '', k: '', u: '', t: '', hasSetup: false };
    if (!raw) return parsed;
    const parts = raw.split('&');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq === -1) {
        if (i === 0) parsed.pane = part;
        continue;
      }
      const key = part.slice(0, eq);
      if (key !== 'k' && key !== 'u' && key !== 't') continue;
      parsed.hasSetup = true;
      parsed[key] = safeDecode(part.slice(eq + 1)).trim();
    }
    return parsed;
  }

  function stripSecretQuery(search) {
    if (!search || search === '?') return '';
    let q;
    try { q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search); }
    catch (e) { return search; }
    let touched = false;
    ['k', 'u', 't', 'key'].forEach((name) => {
      if (q.has(name)) { q.delete(name); touched = true; }
    });
    if (!touched) return search.startsWith('?') ? search : '?' + search;
    const s = q.toString();
    return s ? '?' + s : '';
  }

  function pickTunnelUrl(ndjson) {
    let found = '';
    const text = String(ndjson || '').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let message = '';
      try {
        const msg = JSON.parse(line);
        if (msg.event && msg.event !== 'message') continue;
        message = String(msg.message ?? msg.text ?? '').trim();
      } catch (e) {
        continue;
      }
      if (/^https:\/\/\S+$/i.test(message)) {
        const url = normalizeServerUrl(message);
        if (url) found = url;
        continue;
      }
      // Loopback http is accepted so a local mock (and a PC on the same
      // machine) can publish an address. Tunnel messages are https.
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(message)) {
        const url = normalizeServerUrl(message);
        if (url) found = url;
      }
    }
    return found;
  }

  function getKey() { return normalizeKey(localStorage.getItem(LS_KEY) || ''); }
  function getUrl() { return normalizeServerUrl(localStorage.getItem(LS_URL) || ''); }
  function getTopic() { return normalizeTopic(localStorage.getItem(LS_TOPIC) || ''); }

  function consumeSetup() {
    const parsed = parseSetupFragment(location.hash);
    if (parsed.k) {
      const key = normalizeKey(parsed.k);
      if (key) localStorage.setItem(LS_KEY, key);
    }
    if (parsed.u) {
      const url = normalizeServerUrl(parsed.u);
      if (url) localStorage.setItem(LS_URL, url);
    }
    if (parsed.t) {
      const topic = normalizeTopic(parsed.t);
      if (topic) localStorage.setItem(LS_TOPIC, topic);
    }
    const search = stripSecretQuery(location.search);
    if (parsed.hasSetup || search !== (location.search || '')) {
      const hash = parsed.hasSetup ? '#pane-call' : (location.hash || '');
      history.replaceState(null, '', location.pathname + search + hash);
    }
    return parsed;
  }

  let state = 'idle';
  let inCall = false;
  let starting = false;
  let epoch = 0;
  let currentBot = '';
  let ctx = null;
  let outCtx = null;
  let stream = null;
  let srcNode = null;
  let proc = null;
  let silentGain = null;
  let currentAbort = null;
  let wakeLock = null;
  let playToken = 0;
  let curSrc = null;
  let playbackAudible = false;
  let speakArmedAt = 0;
  let lastCueAt = 0;
  let ntfyFlight = null;
  let bound = false;

  let floor = 0.008;
  let speaking = false;
  let loudFrames = 0;
  let quietMs = 0;
  let pre = [];
  let rec = [];
  let recLen = 0;
  let bargeLoud = 0;

  function botPretty(bot) {
    if (bot === 'jarvis') return 'Jarvis';
    if (bot === 'vision') return 'Vision';
    return 'Voice';
  }

  function showBot(bot, lang) {
    if (bot === 'vision' || bot === 'jarvis') {
      currentBot = bot;
      try { localStorage.setItem(LS_BOT, bot); } catch (e) {}
    }
    const name = botPretty(currentBot);
    const el = $('callBot');
    if (el) el.textContent = lang ? name + ' · ' + lang : name;
    const vision = $('botVision');
    const jarvis = $('botJarvis');
    if (vision) {
      vision.classList.toggle('on', currentBot === 'vision');
      vision.setAttribute('aria-pressed', currentBot === 'vision' ? 'true' : 'false');
    }
    if (jarvis) {
      jarvis.classList.toggle('on', currentBot === 'jarvis');
      jarvis.setAttribute('aria-pressed', currentBot === 'jarvis' ? 'true' : 'false');
    }
    updateMediaSession();
  }

  function setState(next) {
    state = next;
    const labels = {
      idle: ['Start', 'TAP TO START'],
      listening: ['Listening', 'LISTENING'],
      hearing: ['Hearing', 'HEARING YOU'],
      thinking: ['Thinking', 'THINKING'],
      speaking: ['Speaking', 'SPEAKING'],
      reconnecting: ['Reconnecting', 'RECONNECTING']
    };
    const pair = labels[next] || [next, String(next).toUpperCase()];
    const orb = $('callOrb');
    const label = $('callState');
    if (orb) {
      orb.textContent = pair[0];
      orb.className = 'call-orb ' + next;
      orb.setAttribute('aria-label', next === 'idle' ? 'Start call' : pair[1]);
    }
    if (label) {
      label.textContent = pair[1];
      label.className = 'call-state ' + next;
    }
    const pane = $('pane-call');
    if (pane) pane.classList.toggle('live', inCall);
    updateMediaSession();
  }

  function showBanner(text) {
    const el = $('callBanner');
    if (el) el.textContent = text || '';
  }
  function hideBanner() { showBanner(''); }

  function openSetup(message) {
    const sheet = $('callSheet');
    if (!sheet) return;
    const url = $('callUrl');
    const topic = $('callTopic');
    const key = $('callKey');
    if (url) url.value = getUrl();
    if (topic) topic.value = getTopic();
    if (key) {
      key.value = '';
      key.placeholder = getKey() ? 'Saved — paste a new key' : 'Paste the phone key';
    }
    const st = $('callSheetStatus');
    if (st && message) st.textContent = message;
    sheet.classList.add('open');
    sheet.setAttribute('aria-hidden', 'false');
  }

  function closeSetup() {
    const sheet = $('callSheet');
    if (!sheet) return;
    sheet.classList.remove('open');
    sheet.setAttribute('aria-hidden', 'true');
  }

  function saveSettings() {
    const keyField = $('callKey');
    const urlField = $('callUrl');
    const topicField = $('callTopic');
    const keyRaw = keyField ? keyField.value : '';
    const urlRaw = urlField ? urlField.value.trim() : '';
    const topicRaw = topicField ? topicField.value.trim() : '';
    if (keyRaw.trim()) {
      const key = normalizeKey(keyRaw);
      if (!key) return 'That key looks empty.';
      localStorage.setItem(LS_KEY, key);
      keyField.value = '';
      keyField.placeholder = 'Saved — paste a new key';
    }
    if (urlRaw) {
      const url = normalizeServerUrl(urlRaw);
      if (!url) return 'Server URL should start with http:// or https://.';
      localStorage.setItem(LS_URL, url);
      if (urlField) urlField.value = url;
    } else {
      localStorage.removeItem(LS_URL);
    }
    if (topicRaw) {
      const topic = normalizeTopic(topicRaw);
      if (!topic) return 'Topic should be the ntfy name, not a sentence.';
      localStorage.setItem(LS_TOPIC, topic);
      if (topicField) topicField.value = topic;
    } else {
      localStorage.removeItem(LS_TOPIC);
    }
    return '';
  }

  function addLine(kind, text, who) {
    const feed = $('callFeed');
    if (!feed || !text) return;
    const line = document.createElement('div');
    line.className = 'call-line ' + (kind === 'you' ? 'you' : kind === 'bot' ? 'bot' : 'sys');
    if (kind !== 'sys') {
      const w = document.createElement('span');
      w.className = 'who';
      w.textContent = kind === 'you' ? 'You' : (who || 'Bot');
      line.appendChild(w);
    }
    const said = document.createElement('span');
    said.className = 'said';
    said.textContent = text;
    line.appendChild(said);
    feed.appendChild(line);
    feed.scrollTop = feed.scrollHeight;
  }

  function clearFeed() {
    const feed = $('callFeed');
    if (feed) feed.replaceChildren();
  }

  function ensureAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!outCtx || outCtx.state === 'closed') outCtx = new AC();
    outCtx.resume();
    return outCtx;
  }

  function cue(kind) {
    const audio = (ctx && ctx.state !== 'closed') ? ctx : ensureAudio();
    if (!audio) return;
    const patterns = {
      mic: [196, 140],
      key: [660, 660, 660],
      offline: [494, 370, 247],
      ok: [523, 784]
    };
    const freqs = patterns[kind] || [440];
    const now = audio.currentTime;
    freqs.forEach((freq, i) => {
      const o = audio.createOscillator();
      const g = audio.createGain();
      const t0 = now + i * 0.16;
      o.type = 'sine';
      o.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.2, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.13);
      o.connect(g);
      g.connect(audio.destination);
      o.start(t0);
      o.stop(t0 + 0.14);
    });
  }

  function showProblem(kind, text) {
    showBanner(text);
    const now = Date.now();
    if (now - lastCueAt > 1200) {
      lastCueAt = now;
      cue(kind === 'rate' ? 'key' : kind);
    }
    const st = $('callSheetStatus');
    if (st) st.textContent = text;
    if (kind === 'key' || kind === 'rate') openSetup(text);
  }

  function isNetworkError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'timeout') return false;
    return err instanceof TypeError || err.name === 'TypeError';
  }

  async function doRefreshUrl() {
    const topic = getTopic();
    if (!topic) return '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch('https://ntfy.sh/' + encodeURIComponent(topic) + '/json?poll=1&since=24h', {
        cache: 'no-store',
        signal: ctrl.signal
      });
      if (!r.ok) return '';
      const url = pickTunnelUrl(await r.text());
      if (url) localStorage.setItem(LS_URL, url);
      return url || '';
    } finally {
      clearTimeout(timer);
    }
  }

  function refreshUrlFromNtfy() {
    if (ntfyFlight) return ntfyFlight;
    ntfyFlight = doRefreshUrl().finally(() => { ntfyFlight = null; });
    return ntfyFlight;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const attempt = async () => {
      const base = getUrl();
      if (!base) {
        const err = new Error('no-url');
        err.code = 'no-url';
        throw err;
      }
      const headers = new Headers(opts.headers || {});
      if (!headers.has('X-Jarvis-Key')) headers.set('X-Jarvis-Key', getKey());
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeout || 30000);
      const parent = opts.signal;
      const onParent = () => ctrl.abort();
      if (parent) {
        if (parent.aborted) ctrl.abort();
        else parent.addEventListener('abort', onParent, { once: true });
      }
      try {
        return await fetch(base + path, {
          method: opts.method || 'GET',
          headers,
          body: opts.body,
          cache: 'no-store',
          signal: ctrl.signal
        });
      } catch (err) {
        if (parent && parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
        if (ctrl.signal.aborted) {
          const timeout = new Error('timeout');
          timeout.code = 'timeout';
          timeout.name = 'TimeoutError';
          throw timeout;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        if (parent) parent.removeEventListener('abort', onParent);
      }
    };

    try {
      return await attempt();
    } catch (err) {
      if (opts._retried || !isNetworkError(err) || !getTopic()) throw err;
      if (!opts.quiet && inCall) setState('reconnecting');
      try { await refreshUrlFromNtfy(); } catch (e) {}
      if (!getUrl()) throw err;
      const next = Object.assign({}, opts, { _retried: true });
      return apiFetch(path, next);
    }
  }

  function resetRec() {
    speaking = false;
    loudFrames = 0;
    quietMs = 0;
    rec = [];
    recLen = 0;
    bargeLoud = 0;
  }

  function listen() {
    if (!inCall) return;
    resetRec();
    pre = [];
    setState('listening');
  }

  function stopPlayback() {
    playToken++;
    playbackAudible = false;
    const src = curSrc;
    curSrc = null;
    try { if (src) src.stop(); } catch (e) {}
  }

  function teardownAudio() {
    try { if (proc) proc.disconnect(); } catch (e) {}
    try { if (srcNode) srcNode.disconnect(); } catch (e) {}
    try { if (silentGain) silentGain.disconnect(); } catch (e) {}
    proc = null;
    srcNode = null;
    silentGain = null;
    if (stream) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
      stream = null;
    }
    if (ctx) {
      const closing = ctx;
      ctx = null;
      if (outCtx === closing) outCtx = null;
      closing.close().catch(() => {});
    }
  }

  async function acquireWake() {
    if (!navigator.wakeLock || !navigator.wakeLock.request) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) {}
  }

  function releaseWake() {
    const w = wakeLock;
    wakeLock = null;
    if (w) w.release().catch(() => {});
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      const label = botPretty(currentBot);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: inCall ? label + ' call' : 'Voice call',
        artist: 'Wilson'
      });
      navigator.mediaSession.playbackState = inCall ? 'playing' : 'paused';
    } catch (e) {}
  }

  function installMediaSession() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setActionHandler) return;
    const set = (name, fn) => {
      try { navigator.mediaSession.setActionHandler(name, fn); } catch (e) {}
    };
    const callOpen = () => {
      const pane = $('pane-call');
      return !!(pane && pane.classList.contains('active'));
    };
    set('play', () => { if (!inCall && callOpen()) startCall(); });
    set('pause', () => { if (inCall) endCall(); });
    set('stop', () => { if (inCall) endCall(); });
    updateMediaSession();
  }

  function endCall() {
    const wasLive = inCall;
    epoch++;
    inCall = false;
    stopPlayback();
    if (currentAbort) currentAbort.abort();
    teardownAudio();
    releaseWake();
    setState('idle');
    if (wasLive) addLine('sys', 'Call ended.');
  }

  function toWav(frames, rate) {
    const target = 16000;
    let total = 0;
    for (let i = 0; i < frames.length; i++) total += frames[i].length;
    const all = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < frames.length; i++) {
      all.set(frames[i], offset);
      offset += frames[i].length;
    }
    const ratio = (rate || target) / target;
    const n = Math.max(0, Math.floor(total / ratio));
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio);
      const b = Math.min(total, Math.floor((i + 1) * ratio));
      let s = 0;
      for (let j = a; j < b; j++) s += all[j];
      s /= Math.max(1, b - a);
      const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
      pcm[i] = clamped < 0 ? clamped * 32768 : clamped * 32767;
    }
    const buf = new ArrayBuffer(44 + n * 2);
    const view = new DataView(buf);
    const write = (p, str) => { for (let i = 0; i < str.length; i++) view.setUint8(p + i, str.charCodeAt(i)); };
    write(0, 'RIFF');
    view.setUint32(4, 36 + n * 2, true);
    write(8, 'WAVE');
    write(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, target, true);
    view.setUint32(28, target * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, 'data');
    view.setUint32(40, n * 2, true);
    new Int16Array(buf, 44).set(pcm);
    return new Blob([buf], { type: 'audio/wav' });
  }

  function afterTurn(my) {
    if (my !== epoch) return;
    if (state === 'hearing') return;
    if (inCall) listen();
    else setState('idle');
  }

  async function fetchChunk(id, index, token) {
    const waits = [0, 220, 380, 600, 900, 1200];
    const q = '/api/audio?id=' + encodeURIComponent(id) + '&i=' + index;
    for (let a = 0; a < waits.length; a++) {
      if (token !== playToken) return null;
      if (waits[a]) await sleep(waits[a]);
      if (token !== playToken) return null;
      let r;
      try {
        r = await apiFetch(q, { method: 'GET', timeout: 8000, quiet: true });
      } catch (err) {
        if (err && err.name === 'AbortError') return null;
        continue;
      }
      if (!r) continue;
      if (r.ok) return r.arrayBuffer();
      if (r.status === 401) { showProblem('key', 'Wrong key. Paste the phone key again.'); return null; }
      if (r.status === 429) { showProblem('rate', 'Too many wrong keys. Wait, then check the key.'); return null; }
      if (r.status === 404 || r.status === 204 || r.status === 409 || r.status === 425 || r.status === 503) continue;
      return null;
    }
    return null;
  }

  function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  async function playChunks(id, n, my) {
    const token = playToken;
    let next = fetchChunk(id, 0, token);
    const play = (ctx && ctx.state !== 'closed') ? ctx : ensureAudio();
    if (!play) return;
    for (let i = 0; i < n; i++) {
      const ab = await next;
      if (my !== epoch || token !== playToken) return;
      if (i + 1 < n) next = fetchChunk(id, i + 1, token);
      if (!ab) continue;
      try { await play.resume(); } catch (e) {}
      let buf;
      try { buf = await play.decodeAudioData(ab.slice(0)); }
      catch (e) { continue; }
      if (my !== epoch || token !== playToken) return;
      await new Promise((resolve) => {
        if (my !== epoch || token !== playToken) { resolve(); return; }
        const src = play.createBufferSource();
        src.buffer = buf;
        src.connect(play.destination);
        src.onended = resolve;
        curSrc = src;
        playbackAudible = true;
        speakArmedAt = performance.now();
        try { src.start(); }
        catch (e) { resolve(); }
      });
      if (curSrc) curSrc = null;
      if (my !== epoch || token !== playToken) return;
    }
    playbackAudible = false;
  }

  async function talk(body, contentType) {
    const my = ++epoch;
    stopPlayback();
    const abort = new AbortController();
    if (currentAbort) currentAbort.abort();
    currentAbort = abort;
    setState('thinking');
    let r;
    try {
      r = await apiFetch('/api/talk', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body,
        signal: abort.signal,
        timeout: 45000
      });
    } catch (err) {
      if (my !== epoch || (err && err.name === 'AbortError')) return;
      if (err && err.code === 'timeout') showProblem('offline', 'The server took too long. Still here — talk again.');
      else if (err && err.code === 'no-url') showProblem('offline', 'No server address yet. Add it in Setup.');
      else showProblem('offline', 'Still offline. Check the PC and the tunnel.');
      afterTurn(my);
      return;
    }
    if (my !== epoch) return;
    if (r.status === 401) {
      showProblem('key', 'Wrong key. Paste the phone key again.');
      afterTurn(my);
      return;
    }
    if (r.status === 429) {
      showProblem('rate', 'Too many wrong keys. Wait, then check the key.');
      afterTurn(my);
      return;
    }
    let js = {};
    try { js = await r.json(); } catch (e) { js = {}; }
    if (my !== epoch) return;
    if (!r.ok) {
      showProblem('offline', 'The voice server returned an error. Try again.');
      afterTurn(my);
      return;
    }
    hideBanner();
    const bot = String((js && js.bot) || r.headers.get('X-Drive-Bot') || '').toLowerCase();
    const lang = normalizeLang((js && js.lang) || r.headers.get('X-Drive-Lang') || '');
    if (bot === 'vision' || bot === 'jarvis') showBot(bot, lang);
    else if (lang) showBot(currentBot, lang);
    if (!js.heard) {
      afterTurn(my);
      return;
    }
    addLine('you', String(js.heard));
    if (js.reply) addLine('bot', String(js.reply), botPretty(bot === 'jarvis' || bot === 'vision' ? bot : currentBot));
    if (js.n && js.id) {
      setState('speaking');
      playbackAudible = false;
      try { await playChunks(String(js.id), js.n | 0, my); }
      catch (e) {}
    }
    if (my !== epoch) return;
    if (state === 'hearing') return;
    if (js.bye) {
      if (inCall) endCall();
      else setState('idle');
      return;
    }
    afterTurn(my);
  }

  function sendAudio(frames, rate) {
    talk(toWav(frames, rate), 'audio/wav');
  }

  function sendText(text) {
    const phrase = String(text || '').trim();
    if (!phrase) return;
    ensureAudio();
    talk(JSON.stringify({ text: phrase }), 'application/json');
  }

  function onAudio(e) {
    if (!ctx || ctx.state === 'closed') return;
    const input = e.inputBuffer.getChannelData(0);
    const frame = new Float32Array(input);
    const ms = frame.length / ctx.sampleRate * 1000;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / Math.max(1, frame.length)) || 0;
    const orb = $('callOrb');
    if (orb) orb.style.setProperty('--level', Math.min(1, rms * 8).toFixed(3));
    if (state === 'speaking') {
      watchBarge(frame, rms, ms);
      return;
    }
    if (state !== 'listening' && state !== 'hearing') {
      pre = [];
      return;
    }
    watchListen(frame, rms, ms);
  }

  function watchBarge(frame, rms) {
    pre.push(frame);
    if (pre.length > PRE_FRAMES) pre.shift();
    if (!playbackAudible || performance.now() - speakArmedAt < BARGE_ARM_MS) {
      bargeLoud = 0;
      return;
    }
    const thr = Math.max(BARGE_MIN_RMS, floor * 7);
    if (rms > thr) {
      bargeLoud++;
      if (bargeLoud >= BARGE_FRAMES) {
        const frames = pre.slice();
        const ms = frames.length ? (frames[0].length / ctx.sampleRate * 1000) : 0;
        pre = [];
        bargeLoud = 0;
        epoch++;
        stopPlayback();
        speaking = true;
        rec = frames;
        recLen = frames.length * ms;
        quietMs = 0;
        loudFrames = BARGE_FRAMES;
        setState('hearing');
      }
    } else {
      bargeLoud = 0;
    }
  }

  function watchListen(frame, rms, ms) {
    const thr = Math.max(0.012, floor * 3);
    if (!speaking) {
      floor = 0.97 * floor + 0.03 * Math.min(rms, 0.05);
      pre.push(frame);
      if (pre.length > PRE_FRAMES) pre.shift();
      if (rms > thr) {
        loudFrames++;
        if (loudFrames >= 2) {
          speaking = true;
          rec = pre.slice();
          recLen = rec.length * ms;
          pre = [];
          quietMs = 0;
          setState('hearing');
        }
      } else {
        loudFrames = 0;
      }
      return;
    }
    rec.push(frame);
    recLen += ms;
    if (rms < thr * 0.8) quietMs += ms;
    else quietMs = 0;
    if (quietMs >= END_MS || recLen >= MAX_MS) {
      const speechMs = recLen - quietMs;
      const frames = rec.slice();
      const rate = ctx.sampleRate;
      if (speechMs < MIN_MS) {
        listen();
        return;
      }
      resetRec();
      pre = [];
      setState('thinking');
      sendAudio(frames, rate);
    }
  }

  function wireGraph() {
    srcNode = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(2048, 1, 1);
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    proc.onaudioprocess = onAudio;
    srcNode.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(ctx.destination);
  }

  async function startCall() {
    if (inCall || starting) return;
    starting = true;
    hideBanner();
    // The mic request has to start inside this tap. Any await before
    // getUserMedia drops the user gesture and Chrome will not ask.
    let micPromise = null;
    try {
      const audio = ensureAudio();
      if (!audio) {
        showBanner('This phone cannot play voice replies. Update Chrome.');
        return;
      }
      if (!getKey()) {
        showProblem('key', 'Add the phone key. It stays on this phone only.');
        return;
      }
      if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showProblem('mic', 'The microphone needs a secure https page.');
        return;
      }
      micPromise = navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
      if (!getUrl() && getTopic()) {
        try { await refreshUrlFromNtfy(); } catch (e) {}
      }
      if (!getUrl()) {
        showProblem('offline', 'Add the server URL, or an ntfy topic that publishes it.');
        openSetup();
        return;
      }
      try {
        stream = await micPromise;
      } catch (e) {
        micPromise = null;
        showProblem('mic', 'Mic blocked. In Chrome tap the lock icon, then Permissions, then allow Microphone.');
        return;
      }
      micPromise = null;
      ctx = audio;
      if (!ctx.createScriptProcessor) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
        showProblem('mic', 'This Chrome cannot listen hands-free. Update Chrome and try again.');
        return;
      }
      floor = 0.008;
      wireGraph();
      inCall = true;
      acquireWake();
      clearFeed();
      listen();
    } finally {
      starting = false;
      if (!inCall && stream) {
        stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
        stream = null;
      }
      if (micPromise) micPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
    }
  }

  async function testConnection() {
    ensureAudio();
    const err = saveSettings();
    const st = $('callSheetStatus');
    const btn = $('callPingBtn');
    if (err) { if (st) st.textContent = err; return; }
    if (!getKey()) { showProblem('key', 'Add the phone key first.'); return; }
    if (btn) btn.disabled = true;
    if (st) st.textContent = 'Testing…';
    try {
      if (!getUrl() && getTopic()) {
        if (st) st.textContent = 'Looking up the server…';
        try { await refreshUrlFromNtfy(); } catch (e) {}
      }
      if (!getUrl()) {
        showProblem('offline', 'No server address yet. Paste the tunnel URL or check the ntfy topic.');
        return;
      }
      const r = await apiFetch('/api/ping', { timeout: 10000, quiet: true });
      if (r.status === 401) { showProblem('key', 'Wrong key. Paste the phone key again.'); return; }
      if (r.status === 429) { showProblem('rate', 'Too many wrong keys. Wait, then check the key.'); return; }
      if (!r.ok) { showProblem('offline', 'Server returned an error (' + r.status + ').'); return; }
      hideBanner();
      const url = getUrl();
      const urlField = $('callUrl');
      if (urlField) urlField.value = url;
      if (st) st.textContent = 'Connected.';
      cue('ok');
    } catch (e) {
      if (e && e.code === 'timeout') showProblem('offline', 'The server did not answer. Check the PC.');
      else showProblem('offline', 'Still offline. Check the PC and the tunnel.');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function chooseBot(which) {
    ensureAudio();
    sendText(which === 'jarvis' ? 'switch to Jarvis' : 'switch to Vision');
  }

  function bind() {
    if (bound) return;
    bound = true;
    const orb = $('callOrb');
    if (orb) orb.addEventListener('click', () => {
      if (!inCall) startCall();
      else if (state === 'speaking') {
        epoch++;
        stopPlayback();
        listen();
      }
    });
    const end = $('endCallBtn');
    if (end) end.addEventListener('click', () => { if (inCall) endCall(); });
    const setup = $('callSetupBtn');
    if (setup) setup.addEventListener('click', () => openSetup());
    const close = $('callSheetClose');
    if (close) close.addEventListener('click', () => closeSetup());
    const sheet = $('callSheet');
    if (sheet) sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSetup(); });
    const form = $('callSetupForm');
    if (form) form.addEventListener('submit', (e) => {
      e.preventDefault();
      const err = saveSettings();
      const st = $('callSheetStatus');
      if (st) st.textContent = err || 'Saved on this phone.';
      if (!err) hideBanner();
    });
    const ping = $('callPingBtn');
    if (ping) ping.addEventListener('click', () => { testConnection(); });
    const vision = $('botVision');
    const jarvis = $('botJarvis');
    if (vision) vision.addEventListener('click', () => chooseBot('vision'));
    if (jarvis) jarvis.addEventListener('click', () => chooseBot('jarvis'));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSetup(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && inCall) {
        acquireWake();
        if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      }
    });
    // A setup link opened while the app is already running only changes the
    // fragment. Read it, store it, and show the call pane.
    window.addEventListener('hashchange', () => {
      let parsed;
      try { parsed = consumeSetup(); } catch (e) { return; }
      if (!parsed || !parsed.hasSetup) return;
      const pane = $('pane-call');
      if (pane && pane.classList.contains('active')) return;
      const btn = document.querySelector('[data-pane="pane-call"]');
      if (btn) btn.click();
    });
    installMediaSession();
  }

  function boot() {
    bind();
    const saved = localStorage.getItem(LS_BOT);
    if (saved === 'vision' || saved === 'jarvis') showBot(saved, '');
    if (getTopic()) refreshUrlFromNtfy().catch(() => {});
  }

  try { consumeSetup(); } catch (e) { console.error('voice setup', e); }

  window.WilsonVoice = {
    consumeSetup,
    parseSetupFragment,
    pickTunnelUrl,
    normalizeServerUrl,
    normalizeTopic,
    normalizeKey,
    safeDecode,
    sendText,
    startCall,
    endCall,
    openSetup,
    ready() { return !!(getKey() && (getUrl() || getTopic())); },
    url: getUrl,
    topic: getTopic,
    refreshUrl: refreshUrlFromNtfy,
    api(path, opts) { return apiFetch(path, Object.assign({ quiet: true }, opts || {})); }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
