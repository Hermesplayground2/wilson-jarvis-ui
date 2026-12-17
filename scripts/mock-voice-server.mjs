/* Local stand-in for the home-PC voice server.
   GET /api/ping, POST /api/talk (JSON or audio), GET /api/audio?id&i
   CORS preflight matches the real server. The key is a test key only. */
import crypto from 'node:crypto';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const TEST_KEY = process.env.MOCK_JARVIS_KEY || 'test-key';

function makeOgg(freq) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-ogg-'));
  const out = join(dir, 'c.ogg');
  const run = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=1.2`,
    '-c:a', 'libvorbis', '-q:a', '3', out
  ], { stdio: 'inherit' });
  if (run.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('ffmpeg could not build an ogg chunk');
  }
  const buf = readFileSync(out);
  rmSync(dir, { recursive: true, force: true });
  return buf;
}

function corsHeaders(req) {
  const origin = req.headers.origin || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Jarvis-Key, Content-Type',
    'Access-Control-Expose-Headers': 'X-Drive-Bot, X-Drive-Lang',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
    'Cache-Control': 'no-store'
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function startMock() {
  const ogg = [makeOgg(523), makeOgg(659)];
  let bad = 0;
  let bot = 'vision';
  let lastRestart = 0;
  const clips = new Map();
  const stats = {
    talks: 0, audio404: 0, audio200: 0, pings: 0, options: 0, restarts: 0,
    lastContentType: '', lastHeard: '', lastMagic: '', lastText: '', lastRaw: '',
    health: 0, wsOpen: 0, wsText: '', wsBinary: 0, wsAudioEnd: 0, wsBarge: 0, wsTurns: 0
  };

  function interpret(kind, payload) {
    let heard = '';
    let reply = '';
    let lang = 'en';
    let bye = false;
    if (kind === 'text') {
      const text = String(payload || '').trim();
      stats.lastText = text;
      heard = text;
      const lower = text.toLowerCase();
      if (/jarvis/.test(lower) && /(switch|talk|wechsel)/.test(lower)) {
        bot = 'jarvis';
        reply = 'Switched to Jarvis.';
      } else if (/vision/.test(lower) && /(switch|talk|wechsel)/.test(lower)) {
        bot = 'vision';
        reply = 'Switched to Vision.';
      } else if (/^(bye|goodbye|tschüss|tschuess|tschuss)\b/i.test(text) || /\b(bye|tschüss)\b/i.test(text)) {
        bye = true;
        lang = /tsch/i.test(text) ? 'de' : 'en';
        reply = lang === 'de' ? 'Tschüss.' : 'Bye.';
      } else if (!text) {
        heard = '';
        reply = '';
      } else {
        reply = 'You said: ' + text;
      }
    } else {
      const body = payload;
      stats.lastMagic = body.subarray(0, Math.min(4, body.length)).toString('utf8');
      if (body.length < 400) {
        heard = '';
        reply = '';
      } else {
        heard = 'hello from the mic';
        reply = 'I heard you.';
        lang = 'en';
      }
    }
    stats.lastHeard = heard;
    return { heard, reply, lang, bye, bot };
  }

  function checkKey(req, res) {
    const key = req.headers['x-jarvis-key'];
    if (key === TEST_KEY) {
      bad = 0;
      return true;
    }
    bad += 1;
    const status = bad >= 5 ? 429 : 401;
    const headers = Object.assign({ 'Content-Type': 'application/json' }, corsHeaders(req));
    res.writeHead(status, headers);
    res.end(JSON.stringify({ error: status === 429 ? 'too many' : 'unauthorized' }));
    return false;
  }

  function sendJson(req, res, status, obj, extra) {
    const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(req), extra || {});
    res.writeHead(status, headers);
    res.end(JSON.stringify(obj));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      stats.options += 1;
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/test/stats') {
      sendJson(req, res, 200, stats);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/services') {
      if (!checkKey(req, res)) return;
      sendJson(req, res, 200, {
        ok: true,
        ts: new Date().toISOString(),
        services: {
          gateway: { name: 'Hermes Gateway', port: 8642, ok: true, ms: 12 },
          rotator: { name: 'Model Rotator', port: 8650, ok: true, ms: 8 },
          tts: { name: 'Voice Helper', port: 18765, ok: true, ms: 15 },
          voice: { name: 'Phone Voice', port: 18780, ok: true, ms: 1 },
          cloud: { name: 'Nextcloud', port: 8280, ok: true, ms: 4 }
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/gateway/restart') {
      if (!checkKey(req, res)) return;
      if (Date.now() - lastRestart < 1500) {
        // One-shot cooldown so a later restart in the same test process still works.
        lastRestart = 0;
        sendJson(req, res, 429, { ok: false, error: 'Gateway restart is cooling down. Try again in a moment.' });
        return;
      }
      lastRestart = Date.now();
      stats.restarts += 1;
      sendJson(req, res, 200, {
        ok: true,
        restarted: true,
        healthy: true,
        elapsed_s: 4.2,
        message: 'Hermes gateway restarted and healthy'
      });
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/health/')) {
      stats.health += 1;
      sendJson(req, res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/ping') {
      if (!checkKey(req, res)) return;
      stats.pings += 1;
      sendJson(req, res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/talk') {
      if (!checkKey(req, res)) return;
      const body = await readBody(req);
      const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      stats.lastContentType = ctype;
      stats.talks += 1;
      let heard = '';
      let reply = '';
      let lang = 'en';
      let bye = false;

      if (ctype === 'application/json') {
        let js;
        try { js = JSON.parse(body.toString('utf8') || '{}'); }
        catch (e) {
          sendJson(req, res, 400, { error: 'bad json' });
          return;
        }
        stats.lastRaw = body.toString('utf8');
        const turn = interpret('text', js.text || '');
        heard = turn.heard;
        reply = turn.reply;
        lang = turn.lang;
        bye = turn.bye;
      } else if (ctype.startsWith('audio/')) {
        const turn = interpret('audio', body);
        heard = turn.heard;
        reply = turn.reply;
        lang = turn.lang;
        bye = turn.bye;
      } else {
        sendJson(req, res, 415, { error: 'unsupported type' });
        return;
      }

      if (!heard) {
        sendJson(req, res, 200, { heard: '', reply: '', id: '', n: 0, lang, bot, t: { stt: 0.1, llm: 0.1 } }, {
          'X-Drive-Bot': bot,
          'X-Drive-Lang': lang
        });
        return;
      }

      const id = Math.random().toString(36).slice(2, 10);
      clips.set(id, { n: 2, ready: [0, Date.now() + 800] });
      sendJson(req, res, 200, {
        heard,
        reply,
        id,
        n: 2,
        lang,
        bot,
        t: { stt: 0.2, llm: 0.3 },
        bye: bye || undefined
      }, {
        'X-Drive-Bot': bot,
        'X-Drive-Lang': lang
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/audio') {
      if (!checkKey(req, res)) return;
      const id = url.searchParams.get('id') || '';
      const i = Number(url.searchParams.get('i'));
      const clip = clips.get(id);
      if (!clip || !Number.isInteger(i) || i < 0 || i >= clip.n) {
        res.writeHead(404, corsHeaders(req));
        res.end();
        stats.audio404 += 1;
        return;
      }
      if (Date.now() < clip.ready[i]) {
        res.writeHead(404, corsHeaders(req));
        res.end();
        stats.audio404 += 1;
        return;
      }
      stats.audio200 += 1;
      res.writeHead(200, Object.assign({
        'Content-Type': 'audio/ogg',
        'Content-Length': String(ogg[i].length)
      }, corsHeaders(req)));
      res.end(ogg[i]);
      return;
    }

    sendJson(req, res, 404, { error: 'not found' });
  });

  function wsFrame(opcode, data) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const fail = (status, reason) => {
      socket.write('HTTP/1.1 ' + status + ' ' + reason + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    };
    if (url.pathname !== '/api/voice/ws') { fail(404, 'Not Found'); return; }
    if (url.searchParams.get('key') !== TEST_KEY) { fail(401, 'Unauthorized'); return; }
    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) { fail(400, 'Bad Request'); return; }
    const accept = crypto.createHash('sha1').update(String(wsKey) + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    stats.wsOpen += 1;
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let frags = [];
    let fragOp = 0;
    let audio = [];
    let turnGen = 0;
    const sendJsonWs = (obj) => {
      if (socket.destroyed) return;
      socket.write(wsFrame(1, JSON.stringify(obj)));
    };
    const replyTurn = (turn) => {
      const mine = ++turnGen;
      stats.wsTurns += 1;
      sendJsonWs({
        type: 'transcript',
        heard: turn.heard,
        reply: turn.reply,
        bot: turn.bot,
        lang: turn.lang,
        bye: turn.bye || undefined
      });
      if (!turn.heard) {
        sendJsonWs({ type: 'audioEnd' });
        return;
      }
      sendJsonWs({ type: 'audioStart' });
      sendJsonWs({ type: 'audio', data: ogg[0].toString('base64') });
      setTimeout(() => {
        if (mine !== turnGen || socket.destroyed) return;
        sendJsonWs({ type: 'audio', data: ogg[1].toString('base64') });
        sendJsonWs({ type: 'audioEnd' });
      }, 800);
    };
    const onMessage = (opcode, payload) => {
      if (opcode === 8) { socket.end(); return; }
      if (opcode === 9) { if (!socket.destroyed) socket.write(wsFrame(10, payload)); return; }
      if (opcode === 1) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); }
        catch (e) { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ping') { sendJsonWs({ type: 'pong' }); return; }
        if (msg.type === 'config') {
          if (msg.bot === 'vision' || msg.bot === 'jarvis') bot = msg.bot;
          return;
        }
        if (msg.type === 'bargeIn') {
          stats.wsBarge += 1;
          turnGen += 1;
          return;
        }
        if (msg.type === 'audioEnd') {
          stats.wsAudioEnd += 1;
          const body = Buffer.concat(audio);
          audio = [];
          replyTurn(interpret('audio', body));
          return;
        }
        if (msg.type === 'text') {
          stats.wsText = String(msg.text || '');
          replyTurn(interpret('text', msg.text || ''));
        }
        return;
      }
      if (opcode === 2) {
        stats.wsBinary += 1;
        audio.push(payload);
      }
    };
    const takeFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const masked = (b1 & 0x80) !== 0;
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          const copy = Buffer.alloc(len);
          for (let i = 0; i < len; i++) copy[i] = payload[i] ^ mask[i & 3];
          payload = copy;
        } else {
          payload = Buffer.from(payload);
        }
        buf = buf.subarray(offset + maskLen + len);
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        if (opcode === 0) frags.push(payload);
        else { fragOp = opcode; frags = [payload]; }
        if (!fin) continue;
        const message = frags.length === 1 ? frags[0] : Buffer.concat(frags);
        frags = [];
        onMessage(fragOp, message);
      }
    };
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try { takeFrames(); } catch (e) { socket.destroy(); }
    });
    socket.on('error', () => {});
    sendJsonWs({ type: 'connected', bot });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: 'http://127.0.0.1:' + addr.port,
        stats
      });
    });
  });
}

const isMain = process.argv[1] && process.argv[1].endsWith('mock-voice-server.mjs');
if (isMain) {
  const mock = await startMock();
  console.log(mock.url);
}
