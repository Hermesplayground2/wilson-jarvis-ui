/* End-to-end check for the voice pane against the local mock server.
   Run: NODE_PATH=/tmp/voice-deps/node_modules node scripts/test-voice.mjs
   The test key exists only in this file and the mock. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, TEST_KEY } from './mock-voice-server.mjs';

async function loadPuppeteer() {
  const candidates = [
    process.env.PUPPETEER_CORE,
    'puppeteer-core',
    '/tmp/voice-deps/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js'
  ].filter(Boolean);
  let last;
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      return mod.default || mod;
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = '/opt/cursor/artifacts';
const shots = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function startStatic(root) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(403); res.end(); return;
    }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end('missing'); return; }
      const ext = path.extname(file);
      res.writeHead(200, {
        'Content-Type': types[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, origin: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

async function apiTests(base) {
  const headers = { 'X-Jarvis-Key': TEST_KEY };
  const opt = await fetch(base + '/api/talk', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://hermesplayground2.github.io',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'x-jarvis-key, content-type'
    }
  });
  assert(opt.status === 204, 'preflight status ' + opt.status);
  assert(opt.headers.get('access-control-allow-origin') === 'https://hermesplayground2.github.io', 'ACAO');
  assert(/x-jarvis-key/i.test(opt.headers.get('access-control-allow-headers') || ''), 'allow key header');
  assert(/content-type/i.test(opt.headers.get('access-control-allow-headers') || ''), 'allow content-type');
  assert(/x-drive-bot/i.test(opt.headers.get('access-control-expose-headers') || ''), 'expose bot');
  assert(/x-drive-lang/i.test(opt.headers.get('access-control-expose-headers') || ''), 'expose lang');

  const ping = await fetch(base + '/api/ping', { headers });
  assert(ping.status === 200, 'ping ' + ping.status);
  assert((await ping.json()).ok === true, 'ping body');

  const denied = await fetch(base + '/api/ping', { headers: { 'X-Jarvis-Key': 'nope' } });
  assert(denied.status === 401, 'first bad key ' + denied.status);
  let last = 0;
  for (let i = 0; i < 4; i++) {
    const r = await fetch(base + '/api/ping', { headers: { 'X-Jarvis-Key': 'nope' } });
    last = r.status;
  }
  assert(last === 429, 'lockout ' + last);
  const reset = await fetch(base + '/api/ping', { headers });
  assert(reset.status === 200, 'good key clears lockout ' + reset.status);

  const switched = await fetch(base + '/api/talk', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify({ text: 'switch to Jarvis' })
  });
  const sw = await switched.json();
  assert(switched.status === 200, 'talk json');
  assert(sw.bot === 'jarvis' && sw.heard === 'switch to Jarvis', JSON.stringify(sw));
  assert(switched.headers.get('x-drive-bot') === 'jarvis', 'bot header');
  assert(sw.n === 2 && sw.id, 'chunks');

  const early = await fetch(base + '/api/audio?id=' + sw.id + '&i=1', { headers });
  assert(early.status === 404, 'chunk not ready ' + early.status);
  const now = await fetch(base + '/api/audio?id=' + sw.id + '&i=0', { headers });
  assert(now.status === 200, 'chunk 0');
  assert((now.headers.get('content-type') || '').startsWith('audio/ogg'), 'ogg type');
  const bytes = Buffer.from(await now.arrayBuffer());
  assert(bytes.subarray(0, 4).toString() === 'OggS', 'ogg magic');
  await new Promise((r) => setTimeout(r, 900));
  const later = await fetch(base + '/api/audio?id=' + sw.id + '&i=1', { headers });
  assert(later.status === 200, 'chunk 1 after wait ' + later.status);

  const wav = Buffer.alloc(800);
  wav.write('RIFF', 0);
  const audio = await fetch(base + '/api/talk', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/wav' }, headers),
    body: wav
  });
  const heard = await audio.json();
  assert(heard.heard === 'hello from the mic', JSON.stringify(heard));
  assert(heard.bot === 'jarvis', 'sticky bot');

  const tiny = await fetch(base + '/api/talk', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/wav' }, headers),
    body: Buffer.from('RIFF')
  });
  const empty = await tiny.json();
  assert(empty.heard === '', 'empty heard ' + JSON.stringify(empty));

  const bye = await fetch(base + '/api/talk', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify({ text: 'tschüss' })
  });
  const byeJs = await bye.json();
  assert(byeJs.bye === true && byeJs.lang === 'de', JSON.stringify(byeJs));
  assert(bye.headers.get('x-drive-lang') === 'de', 'lang header');

  const back = await fetch(base + '/api/talk', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify({ text: 'switch to Vision' })
  });
  const backJs = await back.json();
  assert(backJs.bot === 'vision', JSON.stringify(backJs));

  const services = await fetch(base + '/api/services', { headers });
  const svc = await services.json();
  assert(services.status === 200 && svc.ok === true, 'services ' + services.status);
  assert(svc.services.gateway.name === 'Hermes Gateway' && svc.services.gateway.ok === true, JSON.stringify(svc.services));
  assert(svc.services.rotator && svc.services.tts && svc.services.voice, 'missing service');
  const deniedSvc = await fetch(base + '/api/services', { headers: { 'X-Jarvis-Key': 'nope' } });
  assert(deniedSvc.status === 401, 'services auth ' + deniedSvc.status);
  const restarted = await fetch(base + '/api/gateway/restart', { method: 'POST', headers });
  const restartJs = await restarted.json();
  assert(restarted.status === 200 && restartJs.restarted === true && restartJs.healthy === true, JSON.stringify(restartJs));
  const cooling = await fetch(base + '/api/gateway/restart', { method: 'POST', headers });
  const coolJs = await cooling.json();
  assert(cooling.status === 429 && coolJs.ok === false, 'cooldown ' + cooling.status + ' ' + JSON.stringify(coolJs));
  // The good key clears the wrong-key counter. Cooldown stays on the restart route.
  const pingAgain = await fetch(base + '/api/ping', { headers });
  assert(pingAgain.status === 200, 'ping after services ' + pingAgain.status);
}

function scanSources() {
  const files = ['voice.js', 'voice-improved.js', 'cloud.js', 'index.html', 'sw.js', 'README.md', 'manifest.json'];
  for (const name of files) {
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    assert(!text.includes(TEST_KEY), name + ' contains the test key');
    assert(!/trycloudflare\.com\/[a-z0-9-]{8,}/i.test(text), name + ' contains a tunnel host');
  }
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert(sw.includes('wilson-jarvis-v14'), 'cache version');
  assert(sw.includes('./voice-improved.js'), 'voice-improved.js precached');
  assert(sw.includes('./cloud.js'), 'cloud.js precached');
  assert(sw.includes('ntfy.sh'), 'ntfy bypass');
  assert(sw.includes('/api/'), 'api bypass');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert(readme.includes('#pane-call&k='), 'readme setup link');
  assert(readme.includes('ntfy.sh'), 'readme ntfy');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert(manifest.shortcuts.some((s) => s.url.includes('#pane-call')), 'manifest shortcut');
  assert(manifest.display === 'standalone', 'manifest display');
}

async function shot(page, name) {
  const keep = name.startsWith('hud_');
  if (keep) await new Promise((r) => setTimeout(r, 450));
  const dir = keep ? ARTIFACTS : '/tmp/voice-shots';
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  await page.screenshot({ path: file });
  if (keep) shots.push(file);
}

async function browserTests(origin, mockUrl) {
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream'
    ]
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    page.on('pageerror', (err) => console.log('PAGEERROR', err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('CONSOLE', msg.text());
    });

    await page.evaluateOnNewDocument(() => {
      const AC = window.AudioContext || window.webkitAudioContext;
      const orig = AC.prototype.decodeAudioData;
      AC.prototype.decodeAudioData = function () {
        window.__decoded = (window.__decoded || 0) + 1;
        return orig.apply(this, arguments);
      };
      navigator.mediaDevices.getUserMedia = async function () {
        const actx = new AC();
        await actx.resume();
        const osc = actx.createOscillator();
        const gain = actx.createGain();
        const dest = actx.createMediaStreamDestination();
        osc.type = 'sine';
        osc.frequency.value = 440;
        gain.gain.value = 0;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        window.__micSet = (v) => { gain.gain.value = v; };
        window.__micReady = (window.__micReady || 0) + 1;
        return dest.stream;
      };
    });

    const ntfyBody = [
      JSON.stringify({ id: '1', event: 'message', message: 'the tunnel is down' }),
      JSON.stringify({ id: '2', event: 'message', message: 'https://stale.example' }),
      JSON.stringify({ id: '3', event: 'keepalive' }),
      JSON.stringify({ id: '4', event: 'message', message: 'http://evil.example' }),
      JSON.stringify({ id: '5', event: 'message', message: mockUrl })
    ].join('\n') + '\n';

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().startsWith('https://ntfy.sh/')) {
        req.respond({
          status: 200,
          contentType: 'application/x-ndjson',
          headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
          body: ntfyBody
        });
        return;
      }
      req.continue();
    });

    const leak = origin + '/index.html?k=from-query&u=http://127.0.0.1:9#pane-home';
    await page.goto(leak, { waitUntil: 'domcontentloaded' });
    const leaked = await page.evaluate(() => ({
      href: location.href,
      key: localStorage.getItem('jarvis.voice.key'),
      hash: location.hash
    }));
    assert(!leaked.href.includes('from-query'), 'query key still visible: ' + leaked.href);
    assert(!leaked.key, 'query key was saved');
    assert(leaked.hash === '#pane-home' || leaked.hash === '', 'query navigation hash ' + leaked.hash);

    const link = origin + '/index.html?setup=1#pane-call&k=' + encodeURIComponent(TEST_KEY)
      + '&u=' + encodeURIComponent(mockUrl)
      + '&t=' + encodeURIComponent('demo-topic');
    await page.goto(link, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => location.hash === '#pane-call', { timeout: 8000 });
    const stored = await page.evaluate(() => ({
      href: location.href,
      key: localStorage.getItem('jarvis.voice.key'),
      url: localStorage.getItem('jarvis.voice.url'),
      topic: localStorage.getItem('jarvis.voice.topic'),
      html: document.documentElement.innerHTML,
      active: document.getElementById('pane-call').classList.contains('active')
    }));
    assert(!stored.href.includes(TEST_KEY), 'key left in the address bar: ' + stored.href);
    assert(!stored.href.includes('k='), 'setup param left in the bar: ' + stored.href);
    assert(stored.href.endsWith('#pane-call'), stored.href);
    assert(stored.key === TEST_KEY, 'key not saved');
    assert(stored.url === mockUrl, 'url not saved ' + stored.url);
    assert(stored.topic === 'demo-topic', 'topic ' + stored.topic);
    assert(!stored.html.includes(TEST_KEY), 'key rendered into the page');
    assert(stored.active, 'call pane not open');

    const parsed = await page.evaluate(() => {
      const plain = WilsonVoice.parseSetupFragment('#pane-call&k=plain-key&u=http://127.0.0.1:9&t=raw_topic');
      const only = WilsonVoice.parseSetupFragment('#pane-call&t=only-topic');
      const doubled = WilsonVoice.normalizeServerUrl(WilsonVoice.safeDecode(encodeURIComponent(encodeURIComponent('http://127.0.0.1:9'))));
      const bad = WilsonVoice.safeDecode('100%zz');
      const picked = WilsonVoice.pickTunnelUrl([
        '{"event":"message","message":"hello"}',
        '{"event":"message","message":"https://old.example"}',
        '{"event":"keepalive"}',
        '{"event":"message","message":"http://evil.example"}',
        '{"event":"message","message":"https://new.example/voice"}'
      ].join('\n'));
      return { plain, only, doubled, bad, picked };
    });
    assert(parsed.plain.k === 'plain-key' && parsed.plain.u === 'http://127.0.0.1:9', JSON.stringify(parsed.plain));
    assert(parsed.only.hasSetup && parsed.only.t === 'only-topic' && !parsed.only.k, JSON.stringify(parsed.only));
    assert(parsed.doubled === 'http://127.0.0.1:9', parsed.doubled);
    assert(parsed.bad === '100%zz', parsed.bad);
    assert(parsed.picked === 'https://new.example/voice', parsed.picked);

    await page.waitForFunction(() => document.getElementById('memValue').textContent.includes('950'));
    await page.click('[data-pane="pane-home"]');
    await page.waitForFunction(() => document.getElementById('svcList').innerText.includes('Hermes Gateway'), { timeout: 8000 });
    await page.waitForFunction(() => document.getElementById('svcList').innerText.includes('Phone Voice'));
    const homeNav = await page.$eval('[data-pane="pane-home"]', (el) => el.classList.contains('active'));
    assert(homeNav, 'home tab not selected');
    await shot(page, 'hud_home_final.png');
    await page.click('#restartBtn');
    await page.waitForFunction(() => document.getElementById('restartBtn').textContent.includes('Tap again'));
    await page.click('#restartBtn');
    await page.waitForFunction(() => /restarted and healthy/i.test(document.getElementById('svcMsg').textContent), { timeout: 10000 });
    await shot(page, 'hud_restarted_final.png');
    await page.click('[data-pane="pane-memory"]');
    await page.waitForFunction(() => document.getElementById('memoryList').innerText.includes('Topics tracked'));
    await page.type('#memFilter', 'bible');
    await page.waitForFunction(() => {
      const text = document.getElementById('memoryList').innerText;
      return text.includes('bible') && !text.includes('adb quoting');
    });
    await page.evaluate(() => {
      const el = document.getElementById('memFilter');
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('memoryList').innerText.includes('Topics tracked'));
    await shot(page, 'hud_memory_final.png');
    await page.type('#cmdInput', 'status check');
    await page.click('#sendBtn');
    await page.waitForFunction(() =>
      document.getElementById('pane-command').classList.contains('active')
      && document.getElementById('chatFeed').innerText.includes('status check'));
    await page.type('#logFilter', 'watchdog');
    await page.waitForFunction(() => {
      const text = document.getElementById('chatFeed').innerText;
      return text.toLowerCase().includes('watchdog') && !text.includes('status check');
    });
    await page.evaluate(() => {
      const el = document.getElementById('logFilter');
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('chatFeed').innerText.includes('status check'));
    await shot(page, 'hud_log_final.png');
    await page.click('[data-pane="pane-call"]');
    await page.waitForFunction(() => document.getElementById('pane-call').classList.contains('active'));
    const voiceNav = await page.$eval('[data-pane="pane-call"]', (el) => el.classList.contains('active'));
    assert(voiceNav, 'voice tab not selected');
    await shot(page, 'voice_restyle_ready.png');

    const orb = await page.$eval('#callOrb', (el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert(orb.width >= 140 && orb.height >= 140, 'orb too small ' + orb.width);
    const setupBox = await page.$eval('#callSetupBtn', (el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert(setupBox.height >= 48, 'setup target ' + setupBox.height);

    await page.evaluate(() => {
      window.__states = [];
      const el = document.getElementById('callState');
      new MutationObserver(() => window.__states.push(el.textContent))
        .observe(el, { childList: true, subtree: true, characterData: true });
    });

    await page.click('#botJarvis');
    await page.waitForFunction(() => document.body.innerText.includes('Switched to Jarvis.'), { timeout: 8000 });
    await page.waitForFunction(() =>
      (window.__decoded || 0) >= 2
      && document.getElementById('callState').textContent === 'TAP TO START', { timeout: 10000 });
    const botName = await page.$eval('#callBot', (el) => el.textContent);
    assert(/jarvis/i.test(botName), botName);
    await shot(page, 'voice_restyle_transcript.png');

    const mid = await (await fetch(mockUrl + '/api/test/stats')).json();
    if (mid.wsText) {
      assert(mid.wsText === 'switch to Jarvis', 'ws text ' + mid.wsText);
      assert(mid.wsTurns >= 1, 'ws turns ' + mid.wsTurns);
    } else {
      assert(mid.lastRaw === '{"text":"switch to Jarvis"}', 'switch body ' + mid.lastRaw);
      assert(mid.audio404 >= 1, 'expected a not-ready chunk, 404s=' + mid.audio404);
      assert(mid.audio200 >= 2, 'played chunks ' + mid.audio200);
    }
    assert(mid.options >= 1, 'browser preflight missing');

    await page.click('#callSetupBtn');
    await page.waitForSelector('#callSheet.open');
    await page.click('#callKey', { clickCount: 3 });
    await page.type('#callKey', 'wrong-key');
    await page.click('#callPingBtn');
    await page.waitForFunction(() => document.getElementById('callSheetStatus').textContent.includes('Wrong key'));
    const banner = await page.$eval('#callBanner', (el) => el.textContent);
    assert(banner.includes('Wrong key'), banner);
    await page.click('#callKey', { clickCount: 3 });
    await page.type('#callKey', TEST_KEY);
    await page.click('#callPingBtn');
    await page.waitForFunction(() => document.getElementById('callSheetStatus').textContent === 'Connected.');
    const afterPing = await (await fetch(mockUrl + '/api/test/stats')).json();
    assert(afterPing.health >= 1, 'health was not probed ' + afterPing.health);
    await shot(page, 'voice_restyle_setup.png');

    await page.evaluate(() => { document.getElementById('callUrl').value = 'http://127.0.0.1:1'; });
    await page.click('#callPingBtn');
    await page.waitForFunction(() => document.getElementById('callSheetStatus').textContent === 'Connected.', { timeout: 8000 });
    const recovered = await page.$eval('#callUrl', (el) => el.value);
    assert(recovered === mockUrl, 'ntfy did not restore the url: ' + recovered);
    await page.click('#callSheetClose');

    await page.click('#callOrb');
    await page.waitForFunction(() =>
      window.__micReady && document.getElementById('callState').textContent === 'LISTENING', { timeout: 8000 });
    await shot(page, 'voice_restyle_listening.png');
    await page.evaluate(() => window.__micSet(0.28));
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'HEARING YOU', { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 450));
    await page.evaluate(() => window.__micSet(0));
    await page.waitForFunction(() => document.body.innerText.includes('hello from the mic'), { timeout: 8000 });
    const decodedBeforeReply = await page.evaluate(() => window.__decoded || 0);
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'SPEAKING', { timeout: 8000 });
    await page.evaluate(() => window.__micSet(0.4));
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'HEARING YOU', { timeout: 4000 });
    const decodedAtBarge = await page.evaluate(() => window.__decoded || 0);
    assert(decodedAtBarge - decodedBeforeReply <= 1, 'barge-in let the reply finish: ' + decodedBeforeReply + ' -> ' + decodedAtBarge);
    const session = await page.evaluate(() => navigator.mediaSession && navigator.mediaSession.playbackState);
    assert(session === 'playing', 'media session ' + session);
    await shot(page, 'voice_restyle_hearing.png');
    const endBox = await page.$eval('#endCallBtn', (el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert(endBox.height >= 56, 'end button ' + endBox.height);
    await new Promise((r) => setTimeout(r, 500));
    await page.evaluate(() => window.__micSet(0));
    await page.waitForFunction(() => (document.body.innerText.match(/hello from the mic/g) || []).length >= 2, { timeout: 8000 });
    const voiced = await (await fetch(mockUrl + '/api/test/stats')).json();
    if (voiced.wsOpen) {
      assert(voiced.wsBinary >= 1, 'binary audio frames ' + voiced.wsBinary);
      assert(voiced.wsAudioEnd >= 1, 'audioEnd ' + voiced.wsAudioEnd);
      assert(voiced.wsBarge >= 1, 'bargeIn ' + voiced.wsBarge);
    }

    await page.click('#endCallBtn');
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'TAP TO START');
    assert((await page.$eval('#callFeed', (el) => el.innerText)).includes('Call ended.'), 'missing end line');

    await page.click('#callOrb');
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'LISTENING');
    await page.evaluate(() => { if (window.__micSet) window.__micSet(0); });
    await page.evaluate(() => window.WilsonVoice.sendText('tschüss'));
    await page.waitForFunction(() => document.body.innerText.includes('Tschüss.'), { timeout: 8000 });
    await page.waitForFunction(() => document.getElementById('callState').textContent === 'TAP TO START', { timeout: 10000 });
    const header = await page.$eval('#callBot', (el) => el.textContent);
    assert(/DE/.test(header), 'lang not shown: ' + header);

    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.ready);
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cacheReport = await page.evaluate(async () => {
      const names = await caches.keys();
      const urls = [];
      for (const name of names) {
        const cache = await caches.open(name);
        const reqs = await cache.keys();
        for (const req of reqs) urls.push(name + ' ' + req.url);
      }
      return { names, urls };
    });
    assert(cacheReport.names.includes('wilson-jarvis-v14'), JSON.stringify(cacheReport.names));
    assert(!cacheReport.urls.some((u) => u.includes('ntfy.sh') || u.includes('/api/')), JSON.stringify(cacheReport.urls));
    assert(cacheReport.urls.some((u) => u.includes('voice-improved.js')), 'voice-improved.js not cached');
    assert(cacheReport.urls.some((u) => u.includes('cloud.js')), 'cloud.js not cached');

    const deniedCtx = await browser.createBrowserContext();
    const micDenied = await deniedCtx.newPage();
    await micDenied.setViewport({ width: 390, height: 844 });
    await micDenied.evaluateOnNewDocument(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException('denied', 'NotAllowedError');
      };
    });
    const deniedLink = origin + '/index.html#pane-call&k=' + encodeURIComponent(TEST_KEY) + '&u=' + encodeURIComponent(mockUrl);
    await micDenied.goto(deniedLink, { waitUntil: 'domcontentloaded' });
    await micDenied.click('#callOrb');
    await micDenied.waitForFunction(() => document.getElementById('callBanner').textContent.includes('Mic blocked'));
    await deniedCtx.close();
  } finally {
    await browser.close();
  }
}

const mock = await startMock();
const stat = await startStatic(ROOT);
try {
  scanSources();
  await apiTests(mock.url);
  await browserTests(stat.origin, mock.url);
  console.log('voice tests passed');
  console.log(shots.join('\n'));
} finally {
  await new Promise((resolve) => mock.server.close(resolve));
  await new Promise((resolve) => stat.server.close(resolve));
}
