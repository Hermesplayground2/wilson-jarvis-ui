/* voice-improved.js — hands-free call to the home-PC voice server.
   VAD segments speech, then the phone streams it over
   ws(s)://<server>/api/voice/ws?key=… when that socket is up:
     client -> binary audio (16 kHz mono WAV), {"type":"audioEnd"},
               {"type":"text","text":"…"}, {"type":"config"}, {"type":"ping"},
               {"type":"bargeIn"}
     server -> connected, transcript (heard, reply, bot, lang, bye),
               audioStart, audio (base64 ogg), audioEnd, error
   If the socket never opens, the same turn falls back to POST /api/talk
   and GET /api/audio so an older server still answers.
   The phone key, server URL and ntfy topic live in localStorage only.
   A one-time fragment (#pane-call&k=&u=&t=) fills them and is then removed
   from the address bar. Nothing here is a secret. */
(() => {
  'use strict';

  const LS_KEY = 'jarvis.voice.key';
  const LS_URL = 'jarvis.voice.url';
  const LS_TOPIC = 'jarvis.voice.topic';
  const LS_BOT = 'jarvis.voice.bot';

  const PRE_FRAMES = 6;
  const END_MS = 800;
  const MIN_MS = 300;
  const MAX_MS = 25000;
  const BARGE_FRAMES = 4;
  const BARGE_ARM_MS = 200;
  const BARGE_MIN_RMS = 0.045;
  const TARGET_RATE = 16000;

  const $ = (id) => document.getElementById(id);
  const log = (level, ...args) => {
    const fn = level === 'error' ? 'warn' : level;
    const ts = new Date().toISOString().slice(11, 23);
    (console[fn] || console.log).call(console, '[Voice ' + ts + ']', ...args);
  };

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
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(message)) {
        const url = normalizeServerUrl(message);
        if (url) found = url;
      }
    }
    return found;
  }

  function buildWsUrl(httpUrl, key) {
    const u = new URL(httpUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = u.pathname.replace(/\/+$/, '');
    u.pathname = (base && base !== '/' ? base : '') + '/api/voice/ws';
    u.searchParams.set('key', key);
    u.hash = '';
    return u.href;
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

  function isNetworkError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'timeout') return false;
    return err instanceof TypeError || err.name === 'TypeError';
  }

  let ntfyFlight = null;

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

  let controller = null;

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
      if (!opts.quiet && controller && controller.inCall) controller._setState('reconnecting');
      try { await refreshUrlFromNtfy(); } catch (e) {}
      if (!getUrl()) throw err;
      paintServerFields(true);
      return apiFetch(path, Object.assign({}, opts, { _retried: true }));
    }
  }

  function paintServerFields(force) {
    const url = getUrl();
    const inline = $('callUrlInline');
    const sheet = $('callUrl');
    if (inline && (force || document.activeElement !== inline)) inline.value = url;
    if (sheet && (force || document.activeElement !== sheet)) sheet.value = url;
    const topic = $('callTopic');
    if (topic && (force || document.activeElement !== topic)) topic.value = getTopic();
    const hint = $('callKeyHint');
    if (hint) {
      hint.textContent = getKey()
        ? 'Phone key saved on this phone.'
        : 'No phone key yet. Open Setup to add it.';
    }
  }

  class VadEngine {
    constructor(sampleRate) {
      this.sampleRate = sampleRate || TARGET_RATE;
      this.floor = 0.008;
      this.speaking = false;
      this.loudFrames = 0;
      this.quietMs = 0;
      this.pre = [];
      this.rec = [];
      this.recLen = 0;
      this.bargeLoud = 0;
    }

    _frameMs(frame) {
      return frame.length / this.sampleRate * 1000;
    }

    processFrame(frame, state, playbackAudible, speakArmedAt) {
      const frameMs = this._frameMs(frame);
      const rms = this._rms(frame);

      if (state === 'speaking' && playbackAudible && performance.now() - speakArmedAt > BARGE_ARM_MS) {
        const thr = Math.max(BARGE_MIN_RMS, this.floor * 7);
        if (rms > thr) {
          this.bargeLoud++;
          if (this.bargeLoud >= BARGE_FRAMES) {
            this.bargeLoud = 0;
            this.speaking = true;
            this.rec = this.pre.slice();
            this.rec.push(frame);
            this.recLen = 0;
            for (let i = 0; i < this.rec.length; i++) this.recLen += this._frameMs(this.rec[i]);
            this.pre = [];
            this.quietMs = 0;
            this.loudFrames = BARGE_FRAMES;
            return { bargeIn: true, rms };
          }
        } else {
          this.bargeLoud = 0;
        }
        return { rms };
      }

      if (state === 'listening' || state === 'hearing') {
        const thr = Math.max(0.01, this.floor * 3);
        if (!this.speaking) {
          if (rms < 0.05) this.floor = 0.97 * this.floor + 0.03 * Math.min(rms, 0.05);
          this.pre.push(frame);
          if (this.pre.length > PRE_FRAMES) this.pre.shift();
          if (rms > thr) {
            this.loudFrames++;
            if (this.loudFrames >= 2) {
              this.speaking = true;
              this.rec = this.pre.slice();
              this.recLen = 0;
              for (let i = 0; i < this.rec.length; i++) this.recLen += this._frameMs(this.rec[i]);
              this.pre = [];
              this.quietMs = 0;
              return { speechStart: true, rms };
            }
          } else {
            this.loudFrames = 0;
          }
          return { rms };
        }

        this.rec.push(frame);
        this.recLen += frameMs;
        if (rms < thr * 0.75) this.quietMs += frameMs;
        else this.quietMs = 0;

        if (this.quietMs >= END_MS || this.recLen >= MAX_MS) {
          const speechMs = this.recLen - this.quietMs;
          const frames = this.rec.slice();
          const rate = this.sampleRate;
          const duration = this.recLen;
          this._resetRec();
          this.pre = [];
          if (speechMs < MIN_MS) return { tooShort: true, rms };
          return { speechEnd: true, frames, rate, rms, duration };
        }
        return { rms };
      }

      return { rms };
    }

    _rms(frame) {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      return Math.sqrt(sum / Math.max(1, frame.length)) || 0;
    }

    _resetRec() {
      this.speaking = false;
      this.loudFrames = 0;
      this.quietMs = 0;
      this.rec = [];
      this.recLen = 0;
      this.bargeLoud = 0;
    }
  }

  class AudioEncoder {
    constructor() {
      this.useOpus = false;
      try {
        this.useOpus = !!(window.MediaRecorder && MediaRecorder.isTypeSupported('audio/webm;codecs=opus'));
      } catch (e) {
        this.useOpus = false;
      }
    }

    /* Script-processor frames are not a MediaStream, so they cannot be muxed
       into a real Opus WebM here. The bytes on the wire are 16 kHz WAV, which
       both the socket server and POST /api/talk already accept. */
    async encode(frames, sampleRate) {
      return this._encodeWav(frames, sampleRate);
    }

    _encodeWav(frames, sampleRate) {
      let total = 0;
      for (let i = 0; i < frames.length; i++) total += frames[i].length;
      const all = new Float32Array(total);
      let offset = 0;
      for (let i = 0; i < frames.length; i++) {
        all.set(frames[i], offset);
        offset += frames[i].length;
      }
      const ratio = (sampleRate || TARGET_RATE) / TARGET_RATE;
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
      view.setUint32(24, TARGET_RATE, true);
      view.setUint32(28, TARGET_RATE * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      write(36, 'data');
      view.setUint32(40, n * 2, true);
      new Int16Array(buf, 44).set(pcm);
      return new Blob([buf], { type: 'audio/wav' });
    }

    getMimeType() { return 'audio/wav'; }
  }

  class ConnectionManager {
    constructor() {
      this.ws = null;
      this.reconnectTimer = null;
      this.reconnectAttempts = 0;
      this.maxReconnectAttempts = 5;
      this.baseReconnectDelay = 1000;
      this.listeners = new Map();
      this.connected = false;
      this.quality = { rtt: 0, packetLoss: 0, lastPing: 0 };
      this._manualClose = false;
      this._hadOpen = false;
      this._pingInterval = null;
      this._gen = 0;
      this._url = '';
      this._key = '';
      this._activeUrl = '';
      this._activeKey = '';
    }

    connect(url, key) {
      this._url = url;
      this._key = key;
      this._manualClose = false;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this._activeUrl === url && this._activeKey === key) {
        return Promise.resolve();
      }
      this._retire();
      const gen = this._gen;
      let opened = false;
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(buildWsUrl(url, key));
      } catch (err) {
        return Promise.reject(err);
      }
      this.ws = ws;
      return new Promise((resolve, reject) => {
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(val);
        };
        const timer = setTimeout(() => {
          try { ws.close(); } catch (e) {}
          const err = new Error('timeout');
          err.code = 'timeout';
          finish(reject, err);
        }, 4000);

        ws.onopen = () => {
          if (gen !== this._gen || this.ws !== ws) {
            try { ws.close(); } catch (e) {}
            return;
          }
          opened = true;
          this.connected = true;
          this._hadOpen = true;
          this._activeUrl = url;
          this._activeKey = key;
          this.reconnectAttempts = 0;
          this._startPing();
          this._emit('open');
          finish(resolve);
        };

        ws.onmessage = (e) => {
          if (gen !== this._gen) return;
          if (typeof e.data !== 'string') return;
          try { this._handleMessage(JSON.parse(e.data)); }
          catch (err) { log('warn', 'bad ws message'); }
        };

        ws.onerror = () => {};

        ws.onclose = (e) => {
          if (this.ws === ws) {
            this.ws = null;
            this.connected = false;
            this._stopPing();
          }
          if (!opened) {
            const err = new Error('closed');
            err.code = 'closed';
            finish(reject, err);
          }
          if (gen !== this._gen || this._manualClose || !opened) return;
          this._emit('close', e || {});
          this._scheduleReconnect();
        };
      });
    }

    _retire() {
      this._gen++;
      const ws = this.ws;
      this.ws = null;
      this.connected = false;
      this._stopPing();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try { ws.close(); } catch (e) {}
      }
    }

    _handleMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'pong':
        case 'ping':
          if (this.quality.lastPing) this.quality.rtt = performance.now() - this.quality.lastPing;
          break;
        case 'connected':
          this._emit('connected', msg);
          break;
        case 'transcript':
          this._emit('transcript', msg);
          break;
        case 'audioStart':
          this._emit('audioStart', msg);
          break;
        case 'audio':
          this._emit('audio', msg);
          break;
        case 'audioEnd':
          this._emit('audioEnd', msg);
          break;
        case 'error':
          this._emit('serverError', msg);
          break;
        case 'bye':
          this._emit('bye', msg);
          break;
        default:
          this._emit('message', msg);
      }
    }

    sendAudio(blob) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(blob);
    }

    sendText(text) {
      this.sendCommand('text', { text });
    }

    sendCommand(cmd, data) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(Object.assign({ type: cmd }, data || {})));
      }
    }

    close() {
      this._manualClose = true;
      this._hadOpen = false;
      this.reconnectAttempts = 0;
      this._activeUrl = '';
      this._activeKey = '';
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this._retire();
    }

    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }

    _emit(event, data) {
      const arr = this.listeners.get(event);
      if (arr) arr.forEach((fn) => {
        try { fn(data); } catch (err) { log('warn', event, err && err.message); }
      });
    }

    _startPing() {
      this._stopPing();
      this._pingInterval = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.quality.lastPing = performance.now();
          this.sendCommand('ping');
        }
      }, 5000);
    }

    _stopPing() {
      if (this._pingInterval) {
        clearInterval(this._pingInterval);
        this._pingInterval = null;
      }
    }

    _scheduleReconnect() {
      if (this._manualClose || !this._hadOpen || this.reconnectTimer) return;
      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this._emit('reconnectFailed');
        return;
      }
      const delay = this.baseReconnectDelay * Math.pow(2, this.reconnectAttempts);
      this.reconnectAttempts++;
      log('info', 'Reconnecting in ' + delay + 'ms (attempt ' + this.reconnectAttempts + ')');
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect(this._url, this._key).catch(() => {});
      }, delay);
    }
  }

  class VoiceController {
    constructor() {
      this.state = 'idle';
      this.inCall = false;
      this.starting = false;
      this.epoch = 0;
      this._life = 0;
      this.currentBot = '';
      this.ctx = null;
      this.outCtx = null;
      this.stream = null;
      this.srcNode = null;
      this.proc = null;
      this.silentGain = null;
      this.currentAbort = null;
      this.wakeLock = null;
      this.playToken = 0;
      this.curSrc = null;
      this.playbackAudible = false;
      this.speakArmedAt = 0;
      this.lastCueAt = 0;
      this.bound = false;
      this.lastRms = 0;
      this._pending = new Float32Array(0);
      this._queue = [];
      this._pumping = false;
      this._token = 0;
      this._turnEpoch = 0;
      this._turnOpen = false;
      this._audioOpen = false;
      this._audioDone = false;
      this._pendingBye = false;
      this._oneShot = false;
      this._socketTry = null;
      this._wsDown = false;
      this._wsDownUrl = '';
      this._turnTimer = null;
      this._savingUrl = false;
      this.vad = null;
      this.encoder = new AudioEncoder();
      this.conn = new ConnectionManager();
      this._setupConnHandlers();
    }

    _setupConnHandlers() {
      this.conn.on('open', () => this._onConnOpen());
      this.conn.on('close', () => this._onConnClose());
      this.conn.on('connected', (msg) => this._onConnected(msg));
      this.conn.on('transcript', (msg) => this._onTranscript(msg));
      this.conn.on('audioStart', () => this._onAudioStart());
      this.conn.on('audio', (msg) => this._onAudioChunk(msg));
      this.conn.on('audioEnd', () => this._onAudioEndMsg());
      this.conn.on('serverError', (msg) => this._onServerError(msg));
      this.conn.on('bye', () => this._onBye());
      this.conn.on('reconnectFailed', () => this._onReconnectFailed());
    }

    _onConnOpen() {
      const bot = this.currentBot === 'jarvis' || this.currentBot === 'vision' ? this.currentBot : 'vision';
      this.conn.sendCommand('config', { bot });
      if (this.inCall && (this.state === 'reconnecting' || this.state === 'idle')) this._setState('listening');
    }

    _onConnClose() {
      if (!this.inCall) return;
      if (this.state === 'idle') return;
      this._setState('reconnecting');
    }

    _onConnected(msg) {
      this._hideBanner();
      const bot = msg && String(msg.bot || '').toLowerCase();
      if (bot === 'vision' || bot === 'jarvis') this._showBot(bot, normalizeLang(msg.lang || ''));
      if (this.inCall && (this.state === 'reconnecting' || this.state === 'idle')) this._setState('listening');
    }

    _onReconnectFailed() {
      this._socketTry = null;
      this._showProblem('offline', 'Could not reconnect. Check the PC and the tunnel.');
      if (this.inCall) this.endCall();
    }

    async startCall() {
      if (this.inCall || this.starting) return;
      this.starting = true;
      this._hideBanner();
      let micPromise = null;
      try {
        const audio = this._ensureAudio();
        if (!audio) {
          this._showBanner('This phone cannot play voice replies. Update Chrome.');
          return;
        }
        if (!getKey()) {
          this._showProblem('key', 'Add the phone key. It stays on this phone only.');
          return;
        }
        if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          this._showProblem('mic', 'The microphone needs a secure https page.');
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
          paintServerFields(true);
        }
        if (!getUrl()) {
          this._showProblem('offline', 'Add the server URL, or an ntfy topic that publishes it.');
          this.openSetup();
          return;
        }
        try {
          this.stream = await micPromise;
        } catch (e) {
          micPromise = null;
          this._showProblem('mic', 'Mic blocked. In Chrome tap the lock icon, then Permissions, then allow Microphone.');
          return;
        }
        micPromise = null;
        this.ctx = audio;
        if (!this.ctx.createScriptProcessor) {
          this.stream.getTracks().forEach((t) => t.stop());
          this.stream = null;
          this._showProblem('mic', 'This Chrome cannot listen hands-free. Update Chrome and try again.');
          return;
        }
        this.vad = new VadEngine(this.ctx.sampleRate);
        this._pending = new Float32Array(0);
        this._wireGraph();
        this.inCall = true;
        this._oneShot = false;
        this._acquireWake();
        this._clearFeed();
        this._listen();
        this._wsDown = false;
        this._socketTry = null;
        this._ensureSocket();
      } finally {
        this.starting = false;
        if (!this.inCall && this.stream) {
          this.stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
          this.stream = null;
        }
        if (micPromise) micPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
      }
    }

    endCall() {
      const wasLive = this.inCall;
      this._life++;
      this.epoch++;
      this.inCall = false;
      this._oneShot = false;
      this._socketTry = null;
      this._pendingBye = false;
      this._turnOpen = false;
      this._audioOpen = false;
      clearTimeout(this._turnTimer);
      this._stopPlayback();
      if (this.currentAbort) this.currentAbort.abort();
      this._teardownAudio();
      this._releaseWake();
      this.conn.close();
      this._setState('idle');
      if (wasLive) this._addLine('sys', 'Call ended.');
    }

    async sendText(text) {
      const phrase = String(text || '').trim();
      if (!phrase) return;
      this._ensureAudio();
      if (!getKey()) {
        this._showProblem('key', 'Add the phone key. It stays on this phone only.');
        return;
      }
      if (!getUrl() && getTopic()) {
        try { await refreshUrlFromNtfy(); } catch (e) {}
        paintServerFields(true);
      }
      if (!getUrl()) {
        this._showProblem('offline', 'Add the server URL, or an ntfy topic that publishes it.');
        this.openSetup();
        return;
      }
      if (!this.inCall) this._wsDown = false;
      if (await this._ensureSocket()) {
        if (!this.inCall) this._oneShot = true;
        this._beginTurn();
        this.conn.sendText(phrase);
        return;
      }
      this._talkHttp(JSON.stringify({ text: phrase }), 'application/json');
    }

    switchBot(which) {
      this.sendText(which === 'jarvis' ? 'switch to Jarvis' : 'switch to Vision');
    }

    _ensureSocket() {
      const url = getUrl();
      const key = getKey();
      if (!url || !key) return Promise.resolve(false);
      if (this._wsDown && this._wsDownUrl === url) return Promise.resolve(false);
      if (this.conn.connected && this.conn._activeUrl === url && this.conn._activeKey === key) {
        return Promise.resolve(true);
      }
      if (this._socketTry) return this._socketTry;
      const life = this._life;
      const attempt = this.conn.connect(url, key).then(() => {
        const up = life === this._life && this.conn.connected;
        if (life === this._life) {
          this._wsDown = !up;
          this._wsDownUrl = url;
        }
        return up;
      }).catch(() => {
        if (life === this._life) {
          this._wsDown = true;
          this._wsDownUrl = url;
        }
        return false;
      });
      this._socketTry = attempt;
      attempt.finally(() => {
        if (this._socketTry === attempt) this._socketTry = null;
      });
      return attempt;
    }

    _beginTurn() {
      this.epoch++;
      const my = this.epoch;
      this._stopPlayback();
      this._pendingBye = false;
      this._turnEpoch = my;
      this._turnOpen = true;
      this._audioOpen = false;
      this._audioDone = false;
      this._queue = [];
      this._setState('thinking');
      clearTimeout(this._turnTimer);
      this._turnTimer = setTimeout(() => {
        if (my !== this.epoch) return;
        if (this.state !== 'thinking' && this.state !== 'speaking') return;
        this._showProblem('offline', 'The server took too long. Still here — talk again.');
        this._pendingBye = false;
        this._audioOpen = false;
        if (this.inCall) this._setState('listening');
        else {
          this._setState('idle');
          this._closeOneShot();
        }
      }, 45000);
      return my;
    }

    _wireGraph() {
      this.srcNode = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(2048, 1, 1);
      this.silentGain = this.ctx.createGain();
      this.silentGain.gain.value = 0;
      this.proc.onaudioprocess = (e) => this._onAudio(e);
      this.srcNode.connect(this.proc);
      this.proc.connect(this.silentGain);
      this.silentGain.connect(this.ctx.destination);
    }

    _teardownAudio() {
      try { if (this.proc) this.proc.disconnect(); } catch (e) {}
      try { if (this.srcNode) this.srcNode.disconnect(); } catch (e) {}
      try { if (this.silentGain) this.silentGain.disconnect(); } catch (e) {}
      this.proc = this.srcNode = this.silentGain = null;
      this._pending = new Float32Array(0);
      if (this.stream) {
        this.stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
        this.stream = null;
      }
      if (this.ctx) {
        const c = this.ctx;
        this.ctx = null;
        if (this.outCtx === c) this.outCtx = null;
        c.close().catch(() => {});
      }
      this.vad = null;
    }

    _onAudio(e) {
      if (!this.ctx || this.ctx.state === 'closed' || !this.vad) return;
      const input = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / Math.max(1, input.length)) || 0;
      this.lastRms = rms;
      const orb = $('callOrb');
      if (orb) orb.style.setProperty('--level', Math.min(1, rms * 8).toFixed(3));

      const frameSamples = Math.max(1, Math.round(this.ctx.sampleRate * 0.02));
      const merged = new Float32Array(this._pending.length + input.length);
      merged.set(this._pending, 0);
      merged.set(input, this._pending.length);
      let offset = 0;
      while (offset + frameSamples <= merged.length) {
        this._onFrame(new Float32Array(merged.subarray(offset, offset + frameSamples)));
        offset += frameSamples;
      }
      this._pending = merged.slice(offset);
    }

    _onFrame(frame) {
      if (!this.vad) return;
      if (this.state === 'speaking') {
        const vadResult = this.vad.processFrame(frame, this.state, this.playbackAudible, this.speakArmedAt);
        if (vadResult.bargeIn) this._barge();
        return;
      }
      if (this.state !== 'listening' && this.state !== 'hearing') {
        this.vad.pre = [];
        return;
      }
      const vadResult = this.vad.processFrame(frame, this.state, this.playbackAudible, this.speakArmedAt);
      if (vadResult.speechStart) {
        log('info', 'Speech start');
        this._setState('hearing');
      } else if (vadResult.speechEnd) {
        log('info', 'Speech end', vadResult.duration);
        this._setState('thinking');
        this._dispatchAudio(vadResult.frames, vadResult.rate).catch((err) => {
          log('warn', 'send', err && err.message);
        });
      } else if (vadResult.tooShort) {
        this._listen();
      }
    }

    _barge() {
      log('info', 'Barge-in');
      this.epoch++;
      this._pendingBye = false;
      this._audioOpen = false;
      this._audioDone = false;
      this._stopPlayback();
      if (this.currentAbort) this.currentAbort.abort();
      if (this.conn.connected) this.conn.sendCommand('bargeIn');
      this._setState('hearing');
    }

    async _dispatchAudio(frames, rate) {
      let blob;
      try {
        blob = await this.encoder.encode(frames, rate);
      } catch (err) {
        this._showProblem('offline', 'Could not prepare that audio. Try again.');
        this._listen();
        return;
      }
      if (!this.inCall) return;
      if (await this._ensureSocket()) {
        if (!this.inCall) return;
        this._beginTurn();
        this.conn.sendAudio(blob);
        this.conn.sendCommand('audioEnd');
        log('info', 'Sent ' + blob.size + ' bytes as audio/wav');
        return;
      }
      this._talkHttp(blob, 'audio/wav');
    }

    _onTranscript(msg) {
      if (!msg || this._turnEpoch !== this.epoch) return;
      this._hideBanner();
      const bot = String(msg.bot || '').toLowerCase();
      const lang = normalizeLang(msg.lang || '');
      if (bot === 'vision' || bot === 'jarvis') this._showBot(bot, lang);
      else if (lang) this._showBot(this.currentBot, lang);
      if (msg.heard) this._addLine('you', String(msg.heard));
      if (msg.reply) {
        const who = bot === 'jarvis' || bot === 'vision' ? bot : this.currentBot;
        this._addLine('bot', String(msg.reply), this._botPretty(who));
      }
      if (msg.bye) this._pendingBye = true;
      if (!msg.heard && !msg.reply && !this._audioOpen) this._finishTurn();
    }

    _onAudioStart() {
      if (this._turnEpoch !== this.epoch) return;
      this._stopPlayback();
      this._token = this.playToken;
      this._queue = [];
      this._audioOpen = true;
      this._audioDone = false;
      this._setState('speaking');
    }

    _onAudioChunk(msg) {
      if (!msg || this._turnEpoch !== this.epoch || !this._audioOpen) return;
      if (this.playToken !== this._token) return;
      const b64 = typeof msg.data === 'string' ? msg.data : (typeof msg.audio === 'string' ? msg.audio : '');
      if (!b64) return;
      this._queue.push(b64);
      this._pump();
    }

    _onAudioEndMsg() {
      if (this._turnEpoch !== this.epoch) return;
      this._audioDone = true;
      if (!this._audioOpen) {
        this._finishTurn();
        return;
      }
      this._pump();
    }

    _onBye() {
      if (this._turnEpoch !== this.epoch) return;
      this._pendingBye = true;
      if (!this._audioOpen || this._audioDone) this._finishTurn();
    }

    _onServerError(msg) {
      const text = String((msg && (msg.message || msg.error)) || 'The voice server returned an error.');
      if (/unauthor|wrong key|invalid key|401/i.test(text)) {
        this._showProblem('key', 'Wrong key. Paste the phone key again.');
      } else if (/429|too many/i.test(text)) {
        this._showProblem('rate', 'Too many wrong keys. Wait, then check the key.');
      } else {
        this._showProblem('offline', text);
      }
      this._pendingBye = false;
      this._audioOpen = false;
      if (this.inCall && this.state !== 'hearing') this._setState('listening');
      else if (!this.inCall) {
        this._setState('idle');
        this._closeOneShot();
      }
    }

    async _pump() {
      if (this._pumping) return;
      this._pumping = true;
      const token = this._token;
      try {
        while (this.playToken === token && this._queue.length) {
          const b64 = this._queue.shift();
          await this._playOne(b64, token);
        }
      } catch (err) {
        log('warn', 'playback', err && err.message);
      } finally {
        this._pumping = false;
      }
      // A newer reply can start while this buffer is still playing. Its chunks
      // arrived during this pump, so start that playback now that the flag is clear.
      if (this.playToken !== token) {
        if (this.playToken === this._token && (this._queue.length || this._audioDone)) this._pump();
        return;
      }
      if (this._queue.length) {
        this._pump();
        return;
      }
      if (this._audioDone) this._finishTurn();
    }

    async _playOne(b64, token) {
      const play = (this.ctx && this.ctx.state !== 'closed') ? this.ctx : this._ensureAudio();
      if (!play || token !== this.playToken) return;
      try { await play.resume(); } catch (e) {}
      if (token !== this.playToken || play.state === 'closed') return;
      let bytes;
      try {
        const binary = atob(b64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      } catch (e) {
        return;
      }
      const copy = bytes.buffer.slice(0);
      let buf;
      try {
        buf = await Promise.race([
          play.decodeAudioData(copy),
          new Promise((_, reject) => setTimeout(() => reject(new Error('decode-timeout')), 4000))
        ]);
      } catch (e) {
        return;
      }
      if (!buf || token !== this.playToken || play.state === 'closed') return;
      await new Promise((resolve) => {
        if (token !== this.playToken) { resolve(); return; }
        const src = play.createBufferSource();
        src.buffer = buf;
        src.connect(play.destination);
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          if (this.curSrc === src) this.curSrc = null;
          resolve();
        };
        const timer = setTimeout(finish, Math.max(300, (buf.duration || 1) * 1000 + 300));
        src.onended = () => { clearTimeout(timer); finish(); };
        this.curSrc = src;
        this.playbackAudible = true;
        this.speakArmedAt = performance.now();
        try { src.start(); }
        catch (e) { clearTimeout(timer); finish(); }
      });
    }

    _finishTurn() {
      if (this._pumping || (this._queue && this._queue.length && this._audioOpen && !this._audioDone)) return;
      if (this._queue && this._queue.length && this.playToken === this._token && this._audioOpen) return;
      if (this.state === 'hearing') return;
      clearTimeout(this._turnTimer);
      const bye = this._pendingBye;
      this._pendingBye = false;
      this._turnOpen = false;
      this._audioOpen = false;
      this.playbackAudible = false;
      if (bye) {
        if (this.inCall) this.endCall();
        else {
          this._setState('idle');
          this._closeOneShot();
        }
        return;
      }
      if (this.inCall) this._setState('listening');
      else this._setState('idle');
      this._closeOneShot();
    }

    _closeOneShot() {
      if (this.inCall || !this._oneShot) return;
      this._oneShot = false;
      this._socketTry = null;
      this.conn.close();
    }

    _listen() {
      if (!this.inCall) return;
      if (this.vad) {
        this.vad._resetRec();
        this.vad.pre = [];
      }
      this._setState('listening');
    }

    _stopPlayback() {
      this.playToken++;
      this.playbackAudible = false;
      this._queue = [];
      const src = this.curSrc;
      this.curSrc = null;
      try { if (src) src.stop(); } catch (e) {}
    }

    async _talkHttp(body, contentType) {
      const my = ++this.epoch;
      this._stopPlayback();
      const abort = new AbortController();
      if (this.currentAbort) this.currentAbort.abort();
      this.currentAbort = abort;
      this._setState('thinking');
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
        if (my !== this.epoch || (err && err.name === 'AbortError')) return;
        if (err && err.code === 'timeout') this._showProblem('offline', 'The server took too long. Still here — talk again.');
        else if (err && err.code === 'no-url') this._showProblem('offline', 'No server address yet. Add it in Setup.');
        else this._showProblem('offline', 'Still offline. Check the PC and the tunnel.');
        this._afterHttp(my);
        return;
      }
      if (my !== this.epoch) return;
      if (r.status === 401) {
        this._showProblem('key', 'Wrong key. Paste the phone key again.');
        this._afterHttp(my);
        return;
      }
      if (r.status === 429) {
        this._showProblem('rate', 'Too many wrong keys. Wait, then check the key.');
        this._afterHttp(my);
        return;
      }
      let js = {};
      try { js = await r.json(); } catch (e) { js = {}; }
      if (my !== this.epoch) return;
      if (!r.ok) {
        this._showProblem('offline', 'The voice server returned an error. Try again.');
        this._afterHttp(my);
        return;
      }
      this._hideBanner();
      const bot = String((js && js.bot) || r.headers.get('X-Drive-Bot') || '').toLowerCase();
      const lang = normalizeLang((js && js.lang) || r.headers.get('X-Drive-Lang') || '');
      if (bot === 'vision' || bot === 'jarvis') this._showBot(bot, lang);
      else if (lang) this._showBot(this.currentBot, lang);
      if (!js.heard) {
        this._afterHttp(my);
        return;
      }
      this._addLine('you', String(js.heard));
      if (js.reply) {
        const who = bot === 'jarvis' || bot === 'vision' ? bot : this.currentBot;
        this._addLine('bot', String(js.reply), this._botPretty(who));
      }
      if (js.n && js.id) {
        this._setState('speaking');
        this.playbackAudible = false;
        try { await this._playChunks(String(js.id), js.n | 0, my); }
        catch (e) {}
      }
      if (my !== this.epoch) return;
      if (this.state === 'hearing') return;
      if (js.bye) {
        if (this.inCall) this.endCall();
        else this._setState('idle');
        return;
      }
      this._afterHttp(my);
    }

    _afterHttp(my) {
      if (my !== this.epoch) return;
      if (this.state === 'hearing') return;
      if (this.inCall) this._listen();
      else this._setState('idle');
    }

    async _fetchChunk(id, index, token) {
      const waits = [0, 220, 380, 600, 900, 1200];
      const q = '/api/audio?id=' + encodeURIComponent(id) + '&i=' + index;
      for (let a = 0; a < waits.length; a++) {
        if (token !== this.playToken) return null;
        if (waits[a]) await new Promise((resolve) => setTimeout(resolve, waits[a]));
        if (token !== this.playToken) return null;
        let r;
        try {
          r = await apiFetch(q, { method: 'GET', timeout: 8000, quiet: true });
        } catch (err) {
          if (err && err.name === 'AbortError') return null;
          continue;
        }
        if (!r) continue;
        if (r.ok) return r.arrayBuffer();
        if (r.status === 401) { this._showProblem('key', 'Wrong key. Paste the phone key again.'); return null; }
        if (r.status === 429) { this._showProblem('rate', 'Too many wrong keys. Wait, then check the key.'); return null; }
        if (r.status === 404 || r.status === 204 || r.status === 409 || r.status === 425 || r.status === 503) continue;
        return null;
      }
      return null;
    }

    async _playChunks(id, n, my) {
      const token = this.playToken;
      let next = this._fetchChunk(id, 0, token);
      const play = (this.ctx && this.ctx.state !== 'closed') ? this.ctx : this._ensureAudio();
      if (!play) return;
      for (let i = 0; i < n; i++) {
        const ab = await next;
        if (my !== this.epoch || token !== this.playToken) return;
        if (i + 1 < n) next = this._fetchChunk(id, i + 1, token);
        if (!ab) continue;
        try { await play.resume(); } catch (e) {}
        let buf;
        try { buf = await play.decodeAudioData(ab.slice(0)); }
        catch (e) { continue; }
        if (my !== this.epoch || token !== this.playToken) return;
        await new Promise((resolve) => {
          if (my !== this.epoch || token !== this.playToken) { resolve(); return; }
          const src = play.createBufferSource();
          src.buffer = buf;
          src.connect(play.destination);
          src.onended = resolve;
          this.curSrc = src;
          this.playbackAudible = true;
          this.speakArmedAt = performance.now();
          try { src.start(); }
          catch (e) { resolve(); }
        });
        if (this.curSrc) this.curSrc = null;
        if (my !== this.epoch || token !== this.playToken) return;
      }
      this.playbackAudible = false;
    }

    _setState(next) {
      this.state = next;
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
      if (pane) pane.classList.toggle('live', this.inCall);
      this._updateMediaSession();
    }

    _showBanner(text) {
      const el = $('callBanner');
      if (el) el.textContent = text || '';
    }
    _hideBanner() { this._showBanner(''); }

    _showProblem(kind, text) {
      this._showBanner(text);
      const now = Date.now();
      if (now - this.lastCueAt > 1200) {
        this.lastCueAt = now;
        this._cue(kind === 'rate' ? 'key' : kind);
      }
      const st = $('callSheetStatus');
      if (st) st.textContent = text;
      const urlMsg = $('callUrlMsg');
      if (urlMsg && (kind === 'offline' || kind === 'key')) {
        urlMsg.textContent = text;
        urlMsg.className = 'call-url-msg';
      }
      if (kind === 'key' || kind === 'rate') this.openSetup(text);
    }

    _cue(kind) {
      const audio = (this.ctx && this.ctx.state !== 'closed') ? this.ctx : this._ensureAudio();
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

    openSetup(message) {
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
      const focus = !getKey() && key ? key : url;
      if (focus && focus.focus) {
        try { focus.focus(); } catch (e) {}
      }
    }

    closeSetup() {
      const sheet = $('callSheet');
      if (!sheet) return;
      sheet.classList.remove('open');
      sheet.setAttribute('aria-hidden', 'true');
    }

    _rememberEndpoint(prevUrl, prevKey) {
      if (getUrl() === prevUrl && getKey() === prevKey) return;
      this._life++;
      this._wsDown = false;
      this._socketTry = null;
      this.conn.close();
    }

    saveSettings() {
      const prevUrl = getUrl();
      const prevKey = getKey();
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
      this._rememberEndpoint(prevUrl, prevKey);
      paintServerFields(true);
      return '';
    }

    saveInlineUrl() {
      if (this._savingUrl) return;
      this._savingUrl = true;
      try { this._saveInlineUrl(); }
      finally { this._savingUrl = false; }
    }

    _saveInlineUrl() {
      const field = $('callUrlInline');
      const msg = $('callUrlMsg');
      if (!field) return;
      const prevUrl = getUrl();
      const raw = field.value.trim();
      if (!raw) {
        localStorage.removeItem(LS_URL);
        this._rememberEndpoint(prevUrl, getKey());
        paintServerFields(true);
        if (msg) {
          msg.textContent = 'Server URL cleared.';
          msg.className = 'call-url-msg';
        }
        return;
      }
      const url = normalizeServerUrl(raw);
      if (!url) {
        if (msg) {
          msg.textContent = 'Server URL should start with http:// or https://.';
          msg.className = 'call-url-msg';
        }
        return;
      }
      localStorage.setItem(LS_URL, url);
      this._rememberEndpoint(prevUrl, getKey());
      paintServerFields(true);
      if (msg) {
        msg.textContent = 'Server URL saved on this phone.';
        msg.className = 'call-url-msg ok';
      }
      this._hideBanner();
    }

    _addLine(kind, text, who) {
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

    _clearFeed() {
      const feed = $('callFeed');
      if (feed) feed.replaceChildren();
    }

    _botPretty(bot) {
      if (bot === 'jarvis') return 'Jarvis';
      if (bot === 'vision') return 'Vision';
      return 'Voice';
    }

    _showBot(bot, lang) {
      if (bot === 'vision' || bot === 'jarvis') {
        this.currentBot = bot;
        try { localStorage.setItem(LS_BOT, bot); } catch (e) {}
      }
      const name = this._botPretty(this.currentBot);
      const el = $('callBot');
      if (el) el.textContent = lang ? name + ' · ' + lang : name;
      const vision = $('botVision');
      const jarvis = $('botJarvis');
      if (vision) {
        vision.classList.toggle('on', this.currentBot === 'vision');
        vision.setAttribute('aria-pressed', this.currentBot === 'vision' ? 'true' : 'false');
      }
      if (jarvis) {
        jarvis.classList.toggle('on', this.currentBot === 'jarvis');
        jarvis.setAttribute('aria-pressed', this.currentBot === 'jarvis' ? 'true' : 'false');
      }
      this._updateMediaSession();
    }

    _ensureAudio() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!this.outCtx || this.outCtx.state === 'closed') this.outCtx = new AC();
      this.outCtx.resume();
      return this.outCtx;
    }

    _acquireWake() {
      if (!navigator.wakeLock || !navigator.wakeLock.request) return;
      navigator.wakeLock.request('screen').then((w) => { this.wakeLock = w; }).catch(() => {});
    }

    _releaseWake() {
      const w = this.wakeLock;
      this.wakeLock = null;
      if (w) w.release().catch(() => {});
    }

    _updateMediaSession() {
      if (!('mediaSession' in navigator)) return;
      try {
        const label = this._botPretty(this.currentBot);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: this.inCall ? label + ' call' : 'Voice call',
          artist: 'Wilson'
        });
        navigator.mediaSession.playbackState = this.inCall ? 'playing' : 'paused';
      } catch (e) {}
    }

    _installMediaSession() {
      if (!('mediaSession' in navigator) || !navigator.mediaSession.setActionHandler) return;
      const set = (name, fn) => {
        try { navigator.mediaSession.setActionHandler(name, fn); } catch (e) {}
      };
      set('play', () => {
        const pane = $('pane-call');
        if (!this.inCall && pane && pane.classList.contains('active')) this.startCall();
      });
      set('pause', () => { if (this.inCall) this.endCall(); });
      set('stop', () => { if (this.inCall) this.endCall(); });
      this._updateMediaSession();
    }

    async testConnection() {
      this._ensureAudio();
      const err = this.saveSettings();
      const st = $('callSheetStatus');
      const btn = $('callPingBtn');
      if (err) { if (st) st.textContent = err; return; }
      if (!getKey()) { this._showProblem('key', 'Add the phone key first.'); return; }
      if (btn) btn.disabled = true;
      if (st) st.textContent = 'Testing…';
      try {
        if (!getUrl() && getTopic()) {
          if (st) st.textContent = 'Looking up the server…';
          try { await refreshUrlFromNtfy(); } catch (e) {}
          paintServerFields(true);
        }
        if (!getUrl()) {
          this._showProblem('offline', 'No server address yet. Paste the tunnel URL or check the ntfy topic.');
          return;
        }
        const healthCtrl = new AbortController();
        const healthTimer = setTimeout(() => healthCtrl.abort(), 4000);
        try {
          await fetch(getUrl() + '/health', { method: 'GET', cache: 'no-store', signal: healthCtrl.signal });
        } catch (e) {}
        finally { clearTimeout(healthTimer); }
        const r = await apiFetch('/api/ping', { timeout: 10000, quiet: true });
        if (r.status === 401) { this._showProblem('key', 'Wrong key. Paste the phone key again.'); return; }
        if (r.status === 429) { this._showProblem('rate', 'Too many wrong keys. Wait, then check the key.'); return; }
        if (!r.ok) { this._showProblem('offline', 'Server returned an error (' + r.status + ').'); return; }
        this._hideBanner();
        paintServerFields(true);
        const urlMsg = $('callUrlMsg');
        if (urlMsg) {
          urlMsg.textContent = 'Connected.';
          urlMsg.className = 'call-url-msg ok';
        }
        if (st) st.textContent = 'Connected.';
        this._cue('ok');
      } catch (e) {
        if (e && e.code === 'timeout') this._showProblem('offline', 'The server did not answer. Check the PC.');
        else this._showProblem('offline', 'Still offline. Check the PC and the tunnel.');
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    bind() {
      if (this.bound) return;
      this.bound = true;
      const orb = $('callOrb');
      if (orb) orb.addEventListener('click', () => {
        if (!this.inCall) this.startCall();
        else if (this.state === 'speaking') {
          this.epoch++;
          this._pendingBye = false;
          this._audioOpen = false;
          this._stopPlayback();
          if (this.currentAbort) this.currentAbort.abort();
          if (this.conn.connected) this.conn.sendCommand('bargeIn');
          this._listen();
        }
      });
      const end = $('endCallBtn');
      if (end) end.addEventListener('click', () => { if (this.inCall) this.endCall(); });
      const setup = $('callSetupBtn');
      if (setup) setup.addEventListener('click', () => this.openSetup());
      const close = $('callSheetClose');
      if (close) close.addEventListener('click', () => this.closeSetup());
      const sheet = $('callSheet');
      if (sheet) sheet.addEventListener('click', (e) => { if (e.target === sheet) this.closeSetup(); });
      const form = $('callSetupForm');
      if (form) form.addEventListener('submit', (e) => {
        e.preventDefault();
        const err = this.saveSettings();
        const st = $('callSheetStatus');
        if (st) st.textContent = err || 'Saved on this phone.';
        if (!err) this._hideBanner();
      });
      const ping = $('callPingBtn');
      if (ping) ping.addEventListener('click', () => { this.testConnection(); });
      const vision = $('botVision');
      const jarvis = $('botJarvis');
      if (vision) vision.addEventListener('click', () => this.switchBot('vision'));
      if (jarvis) jarvis.addEventListener('click', () => this.switchBot('jarvis'));
      const urlSave = $('callUrlSave');
      if (urlSave) urlSave.addEventListener('click', () => this.saveInlineUrl());
      const urlInline = $('callUrlInline');
      if (urlInline) {
        urlInline.addEventListener('change', () => this.saveInlineUrl());
        urlInline.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            this.saveInlineUrl();
          }
        });
      }
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') this.closeSetup();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.inCall) {
          this._acquireWake();
          if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        }
      });
      window.addEventListener('hashchange', () => {
        let parsed;
        try { parsed = consumeSetup(); } catch (e) { return; }
        paintServerFields(true);
        if (!parsed || !parsed.hasSetup) return;
        const pane = $('pane-call');
        if (pane && pane.classList.contains('active')) return;
        const btn = document.querySelector('[data-pane="pane-call"]');
        if (btn) btn.click();
      });
      this._installMediaSession();
    }
  }

  controller = new VoiceController();
  window.voiceController = controller;

  function boot() {
    controller.bind();
    const saved = localStorage.getItem(LS_BOT);
    if (saved === 'vision' || saved === 'jarvis') controller._showBot(saved, '');
    paintServerFields(true);
    if (getTopic()) {
      refreshUrlFromNtfy().then(() => paintServerFields(true)).catch(() => {});
    }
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
    sendText: (t) => controller.sendText(t),
    startCall: () => controller.startCall(),
    endCall: () => controller.endCall(),
    switchBot: (b) => controller.switchBot(b),
    openSetup: (message) => controller.openSetup(message),
    ready() { return !!(getKey() && (getUrl() || getTopic())); },
    url: getUrl,
    topic: getTopic,
    refreshUrl: refreshUrlFromNtfy,
    api(path, opts) { return apiFetch(path, Object.assign({ quiet: true }, opts || {})); }
  };

  paintServerFields(true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
