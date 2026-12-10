/* Cloud pane against a local Nextcloud stand-in.
   Run: node scripts/test-cloud.mjs
   The key below is a test key only. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = '/opt/cursor/artifacts';
const TEST_KEY = 'test-key';
const USED = Math.round(12.4 * 1024 ** 3);
const FREE = 40 * 1024 ** 3;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function checkSyntax() {
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'cloud.js')], { stdio: 'inherit' });
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert(blocks.length >= 1, 'inline script missing');
  blocks.forEach((block, i) => {
    const file = path.join('/tmp', 'wilson-inline-' + i + '.js');
    fs.writeFileSync(file, block[1]);
    execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  });
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert(sw.includes('wilson-jarvis-v7'), 'cache not bumped');
  assert(sw.includes('./cloud.js'), 'cloud.js not precached');
}

function normalize(pathStr) {
  const parts = String(pathStr || '/').split('/').filter((p) => p && p !== '.' && p !== '..');
  return '/' + parts.join('/');
}

function joinPath(dir, name) {
  const base = normalize(dir);
  const clean = String(name || '').split(/[/\\]/).pop();
  if (!clean) return base;
  return base === '/' ? '/' + clean : base + '/' + clean;
}

function parseMultipart(buf, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  const fields = {};
  const files = [];
  if (!match) return { fields, files };
  const sep = Buffer.from('--' + (match[1] || match[2]));
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    const next = buf.indexOf(sep, pos + sep.length);
    if (next < 0) break;
    let part = buf.subarray(pos + sep.length, next);
    if (part[0] === 13 && part[1] === 10) part = part.subarray(2);
    else if (part[0] === 10) part = part.subarray(1);
    if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) part = part.subarray(0, part.length - 2);
    else if (part.length && part[part.length - 1] === 10) part = part.subarray(0, part.length - 1);
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    const splitAt = headerEnd >= 0 ? headerEnd : part.indexOf(Buffer.from('\n\n'));
    if (splitAt >= 0) {
      const rawHeader = part.subarray(0, splitAt).toString('utf8');
      const body = part.subarray(splitAt + (headerEnd >= 0 ? 4 : 2));
      const nameMatch = /name="([^"]+)"/.exec(rawHeader);
      const fileMatch = /filename="([^"]*)"/.exec(rawHeader);
      const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(rawHeader);
      const name = nameMatch ? nameMatch[1] : '';
      if (fileMatch) {
        files.push({
          field: name,
          filename: fileMatch[1],
          type: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
          data: Buffer.from(body)
        });
      } else if (name) {
        fields[name] = body.toString('utf8').replace(/\r?\n$/, '');
      }
    }
    pos = next;
  }
  return { fields, files };
}

function startCloudMock() {
  const now = Date.now();
  function dir(mtime) { return { kind: 'dir', mtime, children: Object.create(null) }; }
  function file(data, type, mtime) { return { kind: 'file', data, type, mtime }; }
  const root = dir(now);
  root.children.Documents = dir(now - 3 * 86400000);
  root.children.Documents.children['notes.txt'] = file(Buffer.from('folder note'), 'text/plain', now - 3 * 86400000);
  root.children.Photos = dir(now - 2 * 3600000);
  root.children.Photos.children['shot.png'] = file(PNG, 'image/png', now - 2 * 3600000);
  root.children['clip.wav'] = file(Buffer.from('RIFF....WAVE'), 'audio/wav', now - 86400000);
  root.children['my notes.txt'] = file(Buffer.from('spaced name'), 'text/plain', now - 5 * 60000);
  root.children['notes.pdf'] = file(Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<>\n%%EOF\n'), 'application/pdf', now - 8 * 86400000);
  root.children['readme.txt'] = file(Buffer.from('root readme line'), 'text/plain', now - 5 * 60000);

  const stats = { mode: 'ok', downloads: [], uploads: [], mkdirs: [], lists: [], authed: 0 };

  function cors(req) {
    return {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'X-Jarvis-Key, Content-Type',
      'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
      'Access-Control-Allow-Private-Network': 'true',
      'Vary': 'Origin',
      'Cache-Control': 'no-store'
    };
  }

  function sendJson(req, res, status, obj) {
    const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors(req));
    res.writeHead(status, headers);
    res.end(JSON.stringify(obj));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 55 * 1024 * 1024) {
          reject(Object.assign(new Error('too big'), { code: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function lookup(pathStr) {
    const parts = normalize(pathStr).split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length; i += 1) {
      if (!cur || cur.kind !== 'dir' || !cur.children[parts[i]]) return null;
      cur = cur.children[parts[i]];
    }
    return cur;
  }

  function parentNode(pathStr) {
    const norm = normalize(pathStr);
    if (norm === '/') return { node: root, name: '' };
    const parent = norm.slice(0, norm.lastIndexOf('/')) || '/';
    const name = norm.slice(norm.lastIndexOf('/') + 1);
    return { node: lookup(parent), name, parent };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors(req));
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/test/mode') {
      stats.mode = url.searchParams.get('mode') || 'ok';
      sendJson(req, res, 200, { mode: stats.mode });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/test/stats') {
      sendJson(req, res, 200, stats);
      return;
    }
    if (req.headers['x-jarvis-key'] !== TEST_KEY) {
      sendJson(req, res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    stats.authed += 1;

    if (req.method === 'GET' && url.pathname === '/api/services') {
      const online = stats.mode !== 'offline';
      sendJson(req, res, 200, {
        ok: true,
        services: {
          gateway: { name: 'Hermes Gateway', port: 8642, ok: true, ms: 12 },
          rotator: { name: 'Model Rotator', port: 8650, ok: true, ms: 8 },
          tts: { name: 'Voice Helper', port: 18765, ok: true, ms: 15 },
          voice: { name: 'Phone Voice', port: 18780, ok: true, ms: 1 },
          cloud: { name: 'Nextcloud', port: 8280, ok: online, ms: online ? 4 : 0 }
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/cloud/status') {
      if (stats.mode === 'offline') {
        sendJson(req, res, 200, { ok: false, error: 'Nextcloud is not responding' });
        return;
      }
      if (stats.mode === 'missing') {
        sendJson(req, res, 200, {
          ok: true, installed: false, version: '', user: '',
          free_bytes: 0, used_bytes: 0, total_bytes: 0,
          quota_unlimited: false, maintenance: false
        });
        return;
      }
      sendJson(req, res, 200, {
        ok: true,
        installed: true,
        version: '31.0.2',
        user: 'viktor',
        free_bytes: FREE,
        used_bytes: USED,
        total_bytes: USED + FREE,
        quota_unlimited: false,
        maintenance: false
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/cloud/list') {
      const pathStr = normalize(url.searchParams.get('path') || '/');
      stats.lists.push(pathStr);
      const node = lookup(pathStr);
      if (!node || node.kind !== 'dir') {
        sendJson(req, res, 404, { ok: false, error: 'Folder not found' });
        return;
      }
      const items = Object.keys(node.children).map((name) => {
        const child = node.children[name];
        return {
          name,
          path: joinPath(pathStr, name),
          is_dir: child.kind === 'dir',
          size: child.kind === 'file' ? child.data.length : 0,
          modified: new Date(child.mtime).toISOString(),
          content_type: child.kind === 'dir' ? 'inode/directory' : child.type
        };
      });
      items.sort((a, b) => {
        if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      });
      sendJson(req, res, 200, { ok: true, path: pathStr, items });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/cloud/download') {
      const pathStr = normalize(url.searchParams.get('path') || '');
      const node = lookup(pathStr);
      if (!node || node.kind !== 'file') {
        sendJson(req, res, 404, { ok: false, error: 'File not found' });
        return;
      }
      const name = pathStr.split('/').pop();
      stats.downloads.push(pathStr);
      const headers = Object.assign({
        'Content-Type': node.type,
        'Content-Length': String(node.data.length),
        'Content-Disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"; filename*=UTF-8\'\'' + encodeURIComponent(name)
      }, cors(req));
      res.writeHead(200, headers);
      res.end(node.data);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/cloud/upload') {
      let body;
      try { body = await readBody(req); }
      catch (err) {
        if (err && err.code === 413) {
          sendJson(req, res, 413, { ok: false, error: 'file too large' });
          return;
        }
        throw err;
      }
      if (stats.mode === '413' || body.length > 50 * 1024 * 1024) {
        sendJson(req, res, 413, { ok: false, error: 'file too large' });
        return;
      }
      const form = parseMultipart(body, req.headers['content-type']);
      const upload = form.files.find((f) => f.field === 'file') || form.files[0];
      if (!upload || !upload.filename) {
        sendJson(req, res, 400, { ok: false, error: 'missing file' });
        return;
      }
      const dest = joinPath(form.fields.dir || '/', upload.filename);
      const overwrite = url.searchParams.get('overwrite') === '1' || form.fields.overwrite === '1';
      const parent = parentNode(dest);
      if (!parent.node || parent.node.kind !== 'dir') {
        sendJson(req, res, 404, { ok: false, error: 'Folder not found' });
        return;
      }
      if (parent.node.children[parent.name] && !overwrite) {
        sendJson(req, res, 409, { ok: false, error: 'exists' });
        return;
      }
      parent.node.children[parent.name] = file(upload.data, upload.type || 'application/octet-stream', Date.now());
      stats.uploads.push({ path: dest, overwrite, size: upload.data.length });
      sendJson(req, res, 200, { ok: true, path: dest, size: upload.data.length });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/cloud/mkdir') {
      let body;
      try { body = await readBody(req); }
      catch (err) {
        sendJson(req, res, 400, { ok: false, error: 'bad body' });
        return;
      }
      let js;
      try { js = JSON.parse(body.toString('utf8') || '{}'); }
      catch (err) {
        sendJson(req, res, 400, { ok: false, error: 'bad json' });
        return;
      }
      const dest = normalize(js.path || '');
      if (dest === '/') {
        sendJson(req, res, 400, { ok: false, error: 'bad path' });
        return;
      }
      const parent = parentNode(dest);
      if (!parent.node || parent.node.kind !== 'dir') {
        sendJson(req, res, 404, { ok: false, error: 'Folder not found' });
        return;
      }
      if (parent.node.children[parent.name]) {
        sendJson(req, res, 409, { ok: false, error: 'exists' });
        return;
      }
      parent.node.children[parent.name] = dir(Date.now());
      stats.mkdirs.push(dest);
      sendJson(req, res, 200, { ok: true, path: dest });
      return;
    }

    sendJson(req, res, 404, { ok: false, error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: 'http://127.0.0.1:' + server.address().port, stats });
    });
  });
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
      res.writeHead(200, {
        'Content-Type': types[path.extname(file)] || 'application/octet-stream',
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
    } catch (err) { last = err; }
  }
  throw last;
}

async function shot(page, name) {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const file = path.join(ARTIFACTS, name);
  await page.screenshot({ path: file });
  return file;
}

async function openRow(page, name, selector) {
  const clicked = await page.evaluate((rowName, sel) => {
    const row = [...document.querySelectorAll('.cloud-row')].find((el) => {
      const label = el.querySelector('.cloud-name');
      return label && label.textContent === rowName;
    });
    if (!row) return false;
    const target = sel ? row.querySelector(sel) : row.querySelector('.cloud-open');
    if (!target) return false;
    target.click();
    return true;
  }, name, selector || '');
  assert(clicked, 'no row ' + name + ' ' + (selector || 'open'));
}

async function layout(page) {
  return page.evaluate(() => {
    const pane = document.getElementById('pane-cloud');
    const nav = document.querySelector('.nav');
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, text: (el.textContent || '').trim() };
    };
    return {
      doc: document.documentElement.scrollWidth,
      inner: window.innerWidth,
      paneScroll: pane.scrollWidth,
      paneClient: pane.clientWidth,
      navScroll: nav.scrollWidth,
      navClient: nav.clientWidth,
      nav: [...document.querySelectorAll('.nav-btn')].map(box),
      upload: box(document.getElementById('cloudUpload')),
      mkdir: box(document.getElementById('cloudMkdirBtn')),
      up: box(document.getElementById('cloudUp')),
      download: box(document.querySelector('.cloud-dl'))
    };
  });
}

function assertLayout(info, where) {
  assert(info.doc <= info.inner + 1, where + ' page overflow ' + JSON.stringify(info));
  assert(info.paneScroll <= info.paneClient + 1, where + ' pane overflow ' + info.paneScroll + '/' + info.paneClient);
  assert(info.navScroll <= info.navClient + 1, where + ' nav overflow');
  assert(info.nav.length === 5, where + ' nav count ' + info.nav.length);
  info.nav.forEach((btn) => {
    assert(btn.h >= 44 && btn.w >= 44, where + ' nav target ' + JSON.stringify(btn));
  });
  ['upload', 'mkdir', 'up'].forEach((key) => {
    assert(info[key] && info[key].h >= 48, where + ' ' + key + ' ' + JSON.stringify(info[key]));
  });
  if (info.download) assert(info.download.h >= 44, where + ' download ' + JSON.stringify(info.download));
}

async function setMode(page, mockUrl, mode) {
  const ok = await page.evaluate(async (base, next) => {
    const r = await fetch(base + '/api/test/mode?mode=' + encodeURIComponent(next));
    return r.ok;
  }, mockUrl, mode);
  assert(ok, 'mode ' + mode);
}

async function browserTests(origin, mockUrl) {
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const shots = [];
  const errors = [];
  try {
    const bare = await browser.newPage();
    await bare.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    bare.on('pageerror', (err) => errors.push('bare: ' + err.message));
    await bare.goto(origin + '/index.html#pane-cloud', { waitUntil: 'domcontentloaded' });
    await bare.waitForFunction(() => {
      const gate = document.getElementById('cloudGate');
      return gate && !gate.classList.contains('hidden') && /phone key/i.test(gate.textContent);
    });
    await bare.click('#cloudSetup');
    await bare.waitForSelector('#callSheet.open');
    const setupText = await bare.$eval('#callSheetStatus', (el) => el.textContent);
    assert(/nextcloud/i.test(setupText), setupText);
    shots.push(await shot(bare, 'cloud_mobile_setup.png'));
    await bare.close();

    const page = await browser.newPage();
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (/favicon|Failed to load resource/i.test(text)) return;
      errors.push('console: ' + text);
    });
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await page.evaluateOnNewDocument((key, url) => {
      localStorage.setItem('jarvis.voice.key', key);
      localStorage.setItem('jarvis.voice.url', url);
    }, TEST_KEY, mockUrl);
    await page.goto(origin + '/index.html#pane-cloud', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('cloudBadge').textContent.includes('Online'), { timeout: 8000 });
    const header = await page.evaluate((used, free) => ({
      meta: document.getElementById('cloudMeta').textContent,
      storage: document.getElementById('cloudStorage').textContent,
      expected: WilsonCloud.formatBytes(used) + ' used / ' + WilsonCloud.formatBytes(free) + ' free',
      bytes: WilsonCloud.formatBytes(12.4 * 1024 ** 3)
    }), USED, FREE);
    assert(header.meta.includes('v31.0.2') && header.meta.includes('viktor'), header.meta);
    assert(header.storage === header.expected, header.storage + ' != ' + header.expected);
    assert(header.bytes === '12.4 GB', header.bytes);
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('readme.txt'));
    const names = await page.$$eval('.cloud-name', (els) => els.map((el) => el.textContent));
    assert(names[0] === 'Documents' && names[1] === 'Photos', names.join(','));
    assert(names.indexOf('clip.wav') > 1 && names.indexOf('clip.wav') < names.indexOf('readme.txt'), names.join(','));
    const kinds = await page.evaluate(() => {
      const map = {};
      document.querySelectorAll('.cloud-row').forEach((row) => {
        map[row.querySelector('.cloud-name').textContent] = row.querySelector('.cloud-ico').className;
      });
      return map;
    });
    assert(kinds.Documents.includes('folder'), kinds.Documents);
    assert(kinds.Photos.includes('folder'), kinds.Photos);
    assert(kinds['clip.wav'].includes('audio'), kinds['clip.wav']);
    assert(kinds['notes.pdf'].includes('pdf'), kinds['notes.pdf']);
    assert(kinds['readme.txt'].includes('text'), kinds['readme.txt']);
    const layers = await page.evaluate(() => [...document.querySelectorAll('.pane')].map((p) => ({
      id: p.id,
      on: p.classList.contains('active'),
      opacity: getComputedStyle(p).opacity,
      visibility: getComputedStyle(p).visibility
    })));
    assert(layers.filter((p) => p.on).map((p) => p.id).join() === 'pane-cloud', JSON.stringify(layers));
    assert(layers.filter((p) => !p.on).every((p) => p.visibility === 'hidden'), JSON.stringify(layers));
    const upDisabled = await page.$eval('#cloudUp', (el) => el.disabled);
    assert(upDisabled, 'up should be disabled at root');
    const crumbs = await page.$eval('#cloudCrumbs', (el) => el.innerText);
    assert(crumbs.includes('Root'), crumbs);
    shots.push(await shot(page, 'cloud_mobile_files.png'));
    assertLayout(await layout(page), 'mobile');

    await page.type('#cloudFilter', 'pdf');
    await page.waitForFunction(() => {
      const text = document.getElementById('cloudList').innerText;
      return text.includes('notes.pdf') && !text.includes('readme.txt') && !text.includes('Documents');
    });
    await page.evaluate(() => {
      const el = document.getElementById('cloudFilter');
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('Documents'));

    await openRow(page, 'Documents');
    await page.waitForFunction(() => {
      const text = document.getElementById('cloudList').innerText;
      return text.includes('notes.txt') && text.includes('3d ago') && !text.includes('readme.txt');
    });
    const deepCrumbs = await page.$eval('#cloudCrumbs', (el) => el.innerText.replace(/\s+/g, ' '));
    assert(deepCrumbs.includes('Root') && deepCrumbs.includes('Documents'), deepCrumbs);
    const upOn = await page.$eval('#cloudUp', (el) => !el.disabled);
    assert(upOn, 'up disabled inside a folder');
    await page.click('#cloudUp');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('readme.txt'));
    await openRow(page, 'Documents');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('notes.txt'));
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.cloud-crumb')].find((el) => el.textContent === 'Root');
      btn.click();
    });
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('Photos'));

    await page.click('#cloudMkdirBtn');
    await page.waitForSelector('#cloudMkdir:not(.hidden)');
    await page.type('#cloudMkdirName', 'Taxes');
    await page.click('#cloudMkdirSave');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('Taxes'));
    await openRow(page, 'Taxes');
    await page.waitForFunction(() => /empty/i.test(document.getElementById('cloudList').innerText));
    await page.click('#cloudUp');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('Taxes'));
    await page.click('#cloudMkdirBtn');
    await page.click('#cloudMkdirName', { clickCount: 3 });
    await page.type('#cloudMkdirName', 'Taxes');
    await page.click('#cloudMkdirSave');
    await page.waitForFunction(() => /already exists/i.test(document.getElementById('cloudActivity').textContent));

    await page.evaluate(() => {
      window.__saves = [];
      window.__blobs = [];
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        window.__blobs.push({ size: blob.size, type: blob.type });
        return origCreate.apply(this, arguments);
      };
      const origEl = document.createElement.bind(document);
      document.createElement = function (tag) {
        const el = origEl(tag);
        if (String(tag).toLowerCase() === 'a') {
          const origClick = el.click.bind(el);
          el.click = function () {
            if (el.download) window.__saves.push({ name: el.download, href: el.href });
            return origClick();
          };
        }
        return el;
      };
    });
    await openRow(page, 'readme.txt');
    await page.waitForFunction(() => window.__saves.some((s) => s.name === 'readme.txt' && s.href.startsWith('blob:')));
    const readmeBlob = await page.evaluate(() => window.__blobs[0]);
    assert(readmeBlob && readmeBlob.size === 'root readme line'.length, JSON.stringify(readmeBlob));
    assert(readmeBlob.type.startsWith('text/plain'), readmeBlob.type);
    await openRow(page, 'my notes.txt', '.cloud-dl');
    await page.waitForFunction(() => window.__saves.some((s) => s.name === 'my notes.txt'));
    const savedActivity = await page.$eval('#cloudActivity', (el) => el.textContent);
    assert(/Saved/.test(savedActivity), savedActivity);

    await openRow(page, 'Photos');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('shot.png'));
    await openRow(page, 'shot.png', '.cloud-view');
    await page.waitForSelector('#cloudPreview.open img');
    await page.waitForFunction(() => {
      const img = document.querySelector('#cloudPreview img');
      return img && img.naturalWidth >= 1;
    });
    shots.push(await shot(page, 'cloud_mobile_preview.png'));
    await page.click('#cloudPreviewClose');
    await page.waitForFunction(() => !document.getElementById('cloudPreview').classList.contains('open'));
    await page.click('#cloudUp');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('notes.pdf'));
    await openRow(page, 'readme.txt', '.cloud-view');
    await page.waitForFunction(() => {
      const pre = document.querySelector('#cloudPreview pre');
      return pre && pre.textContent.includes('root readme line');
    });
    await page.click('#cloudPreviewSave');
    await page.waitForFunction(() => window.__saves.filter((s) => s.name === 'readme.txt').length >= 2);
    await page.click('#cloudPreviewClose');

    fs.mkdirSync('/tmp/wilson-cloud', { recursive: true });
    const uploadPath = '/tmp/wilson-cloud/fresh.txt';
    fs.writeFileSync(uploadPath, 'fresh body');
    const input = await page.$('#cloudFile');
    await input.uploadFile(uploadPath);
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('fresh.txt'), { timeout: 8000 });
    await page.waitForFunction(() => /Saved/.test(document.getElementById('cloudJobs').innerText));

    fs.writeFileSync(uploadPath, 'fresh body kept');
    await input.uploadFile(uploadPath);
    await page.waitForSelector('#cloudConfirm.open', { timeout: 8000 });
    const ask = await page.$eval('#cloudConfirmBody', (el) => el.textContent);
    assert(ask.includes('fresh.txt') && /replace/i.test(ask), ask);
    shots.push(await shot(page, 'cloud_overwrite.png'));
    await page.click('#cloudConfirmNo');
    await page.waitForFunction(() => /Kept the existing file/i.test(document.getElementById('cloudJobs').innerText));
    let stats = await (await fetch(mockUrl + '/api/test/stats')).json();
    const kept = stats.uploads.filter((u) => u.path === '/fresh.txt');
    assert(kept.length === 1 && kept[0].overwrite === false && kept[0].size === 'fresh body'.length, JSON.stringify(kept));

    fs.writeFileSync(uploadPath, 'fresh body replaced');
    await input.uploadFile(uploadPath);
    await page.waitForSelector('#cloudConfirm.open');
    await page.click('#cloudConfirmYes');
    await page.waitForFunction(() => {
      const jobs = document.getElementById('cloudJobs').innerText;
      return /Saved/.test(jobs) && !/Kept the existing/.test(jobs);
    }, { timeout: 8000 });
    stats = await (await fetch(mockUrl + '/api/test/stats')).json();
    const replaced = stats.uploads.filter((u) => u.path === '/fresh.txt');
    assert(replaced.length === 2 && replaced[1].overwrite === true, JSON.stringify(replaced));
    assert(replaced[1].size === 'fresh body replaced'.length, JSON.stringify(replaced[1]));
    assert(stats.downloads.includes('/readme.txt') && stats.downloads.includes('/my notes.txt'), JSON.stringify(stats.downloads));

    const dropped = await page.evaluate(() => {
      const pane = document.getElementById('pane-cloud');
      const enter = new DataTransfer();
      enter.items.add(new File(['x'], 'x.txt', { type: 'text/plain' }));
      pane.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: enter }));
      const over = pane.classList.contains('dragover');
      const hover = new DataTransfer();
      hover.items.add(new File(['x'], 'hover.txt', { type: 'text/plain' }));
      pane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: hover }));
      const dropDt = new DataTransfer();
      dropDt.items.add(new File(['hello from drop'], 'dropped.txt', { type: 'text/plain' }));
      pane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropDt }));
      return { over, files: dropDt.files.length };
    });
    assert(dropped.over, 'drag highlight missing');
    assert(dropped.files === 1, 'synthetic drop had no file');
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('dropped.txt'), { timeout: 8000 });
    const dragOff = await page.$eval('#pane-cloud', (el) => el.classList.contains('dragover'));
    assert(!dragOff, 'drop highlight stuck');

    const beforeHuge = (await (await fetch(mockUrl + '/api/test/stats')).json()).uploads.length;
    await page.evaluate(() => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], 'huge.bin', { type: 'application/octet-stream' });
      Object.defineProperty(file, 'size', { value: 51 * 1024 * 1024 });
      return WilsonCloud.enqueue([file]);
    });
    await page.waitForFunction(() => /Over 50 MB/.test(document.getElementById('cloudJobs').innerText));
    const afterHuge = (await (await fetch(mockUrl + '/api/test/stats')).json()).uploads.length;
    assert(afterHuge === beforeHuge, 'oversize file was uploaded');

    await setMode(page, mockUrl, '413');
    const widePath = '/tmp/wilson-cloud/wide.txt';
    fs.writeFileSync(widePath, 'tiny but rejected');
    await (await page.$('#cloudFile')).uploadFile(widePath);
    await page.waitForFunction(() => {
      const text = document.getElementById('cloudJobs').innerText;
      return text.includes('wide.txt') && /Over 50 MB/.test(text);
    }, { timeout: 8000 });
    await setMode(page, mockUrl, 'ok');

    await page.setViewport({ width: 1280, height: 800 });
    await page.waitForFunction(() => document.getElementById('cloudList').innerText.includes('dropped.txt'));
    shots.push(await shot(page, 'cloud_desktop_files.png'));
    assertLayout(await layout(page), 'desktop');
    const hint = await page.$eval('.cloud-drop-hint', (el) => getComputedStyle(el).display);
    assert(hint !== 'none', 'desktop drop hint hidden');

    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await setMode(page, mockUrl, 'offline');
    await page.click('#cloudRefresh');
    await page.waitForFunction(() => {
      const badge = document.getElementById('cloudBadge').textContent;
      const gate = document.getElementById('cloudGate');
      const browser = document.getElementById('cloudBrowser');
      return badge.includes('Offline')
        && gate.textContent.includes('not responding')
        && browser.classList.contains('hidden');
    });
    shots.push(await shot(page, 'cloud_mobile_offline.png'));
    await setMode(page, mockUrl, 'missing');
    await page.click('#cloudRefresh');
    await page.waitForFunction(() => /not installed/i.test(document.getElementById('cloudGate').textContent));
    await setMode(page, mockUrl, 'ok');
    await page.click('#cloudRefresh');
    await page.waitForFunction(() => {
      return document.getElementById('cloudBadge').textContent.includes('Online')
        && document.getElementById('cloudList').innerText.includes('readme.txt');
    }, { timeout: 8000 });

    await page.click('[data-pane="pane-home"]');
    await page.waitForFunction(() => {
      const home = document.getElementById('pane-home');
      const cloud = document.getElementById('pane-cloud');
      const tab = document.querySelector('[data-pane="pane-home"]');
      return home.classList.contains('active') && tab.classList.contains('active') && !cloud.classList.contains('active')
        && document.getElementById('svcList').innerText.includes('Nextcloud')
        && getComputedStyle(cloud).visibility === 'hidden';
    });
    const cloudRow = await page.$eval('[data-service="cloud"]', (el) => ({
      tag: el.tagName,
      text: el.innerText,
      label: el.getAttribute('aria-label')
    }));
    assert(cloudRow.tag === 'BUTTON', cloudRow.tag);
    assert(cloudRow.text.includes('Nextcloud') && cloudRow.text.includes(':8280') && cloudRow.text.includes('Open'), cloudRow.text);
    assert(/Nextcloud/i.test(cloudRow.label), cloudRow.label);
    shots.push(await shot(page, 'cloud_home_service.png'));
    await page.click('[data-service="cloud"]');
    await page.waitForFunction(() => location.hash === '#pane-cloud' && document.getElementById('pane-cloud').classList.contains('active'));

    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.ready);
    const cachesNames = await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      return caches.keys();
    });
    assert(cachesNames.includes('wilson-jarvis-v7'), JSON.stringify(cachesNames));
    assert(!errors.length, errors.join('\n'));
  } finally {
    await browser.close();
  }
  return shots;
}

checkSyntax();
const mock = await startCloudMock();
const stat = await startStatic(ROOT);
if (process.argv.includes('--demo')) {
  console.log(JSON.stringify({ origin: stat.origin, mock: mock.url, key: TEST_KEY }));
} else {
  try {
    const shots = await browserTests(stat.origin, mock.url);
    console.log('cloud tests passed');
    console.log(shots.join('\n'));
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
    await new Promise((resolve) => stat.server.close(resolve));
  }
}
