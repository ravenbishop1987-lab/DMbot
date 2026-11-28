// Comment-to-DM bot with a dashboard. No dependencies. Node 18+.
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
try { fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n').forEach(l => {
  const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }); } catch (e) {}
const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
const CFG_FILE = path.join(DATA, 'config.json'), LOG_FILE = path.join(DATA, 'log.jsonl');

// ---------- config ----------
const sampleRules = [{ id: 'r1', name: 'Free guide', enabled: true, platforms: ['instagram', 'facebook'], keywords: ['guide'], match: 'word', mediaIds: [],
  dm: 'Hey {{username}}! 👋 Thanks for commenting. Here’s your free guide: https://example.com/guide',
  publicReply: ['Sent! Check your DMs 📩', 'Just DM’d you! 🙌'] }];
let cfg = { settings: { appSecret: '', verifyToken: crypto.randomBytes(12).toString('hex'), accessToken: '', igUserId: '', fbPageId: '', fbPageToken: '', apiVersion: 'v27.0' },
  rules: sampleRules, admin: null, webhookVerifiedAt: null, lastWebhookAt: null };
try { const s = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); cfg = { ...cfg, ...s, settings: { ...cfg.settings, ...s.settings } }; } catch (e) {}

// ---------- storage: local files + optional Supabase bucket ----------
const SB = { url: (process.env.SUPABASE_URL || '').replace(/\/+$/, ''), key: process.env.SUPABASE_SERVICE_KEY || '', bucket: process.env.SUPABASE_BUCKET || 'dmbot' };
const sbOn = !!(SB.url && SB.key);
const storageStatus = { mode: sbOn ? 'supabase' : 'local', bucket: SB.bucket, lastSavedAt: null, lastError: null };
const sbHeaders = () => ({ Authorization: 'Bearer ' + SB.key, apikey: SB.key });
async function sbGet(name) {
  for (const base of ['object/authenticated', 'object']) {
    const r = await fetch(`${SB.url}/storage/v1/${base}/${SB.bucket}/${name}`, { headers: sbHeaders() });
    if (r.ok) return r.text();
  }
  return null; // not found yet
}
async function sbPut(name, text) {
  const r = await fetch(`${SB.url}/storage/v1/object/${SB.bucket}/${name}`, { method: 'POST',
    headers: { ...sbHeaders(), 'Content-Type': 'application/json', 'x-upsert': 'true' }, body: text });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
async function sbEnsureBucket() {
  const r = await fetch(`${SB.url}/storage/v1/bucket`, { method: 'POST', headers: { ...sbHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: SB.bucket, name: SB.bucket, public: false }) });
  if (!r.ok && r.status !== 409 && !/exist/i.test(await r.text())) throw new Error('Could not create bucket (' + r.status + ')');
}
const dirty = new Set(); let flushTimer = null;
const logBuf = []; // newest last
const filesToSave = () => ({ 'config.json': JSON.stringify(cfg, null, 2), 'log.json': JSON.stringify(logBuf.slice(-1000)),
  'state.json': JSON.stringify({ sentTo: [...sentTo.entries()].filter(([, t]) => Date.now() - t < 864e5) }) });
async function flush() {
  flushTimer = null; if (!sbOn || !dirty.size) return;
  const names = [...dirty]; dirty.clear(); const files = filesToSave();
  try { for (const n of names) await sbPut(n, files[n]); storageStatus.lastSavedAt = new Date().toISOString(); storageStatus.lastError = null; }
  catch (e) { names.forEach(n => dirty.add(n)); storageStatus.lastError = e.message; console.error('Supabase save failed:', e.message); }
}
const markDirty = name => { if (!sbOn) return; dirty.add(name); if (!flushTimer) flushTimer = setTimeout(flush, 2000); };
const saveCfg = () => { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2)); markDirty('config.json'); };
const sentTo = new Map(); // "platform:rule:user" -> timestamp (one DM per person per rule per 24h)
try { fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-1000).forEach(l => logBuf.push(JSON.parse(l))); } catch (e) {}
const log = (type, o = {}) => { const e = { t: new Date().toISOString(), type, ...o }; logBuf.push(e); if (logBuf.length > 1500) logBuf.splice(0, 500);
  try { fs.appendFileSync(LOG_FILE, JSON.stringify(e) + '\n'); } catch (_) {} markDirty('log.json'); };
const readLog = n => logBuf.slice(-n).reverse();
async function loadFromSupabase() {
  await sbEnsureBucket();
  const c = await sbGet('config.json');
  if (c) { const sv = JSON.parse(c); cfg = { ...cfg, ...sv, settings: { ...cfg.settings, ...sv.settings } }; console.log('Loaded config from Supabase'); }
  else { await sbPut('config.json', filesToSave()['config.json']); console.log('Created config.json in Supabase bucket'); }
  const l = await sbGet('log.json'); if (l) { logBuf.length = 0; JSON.parse(l).forEach(x => logBuf.push(x)); }
  const st = await sbGet('state.json'); if (st) JSON.parse(st).sentTo.forEach(([k, t]) => sentTo.set(k, t));
  storageStatus.lastSavedAt = new Date().toISOString();
}
const shutdown = async () => { if (flushTimer) clearTimeout(flushTimer); ['config.json', 'log.json', 'state.json'].forEach(n => dirty.add(n)); await flush(); process.exit(0); };
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
setInterval(() => { if (sbOn) { markDirty('state.json'); } }, 60000);

// ---------- auth ----------
const sessions = new Map();
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const cookieSid = req => (/(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie || '') || [])[1];
const loggedIn = req => { const s = sessions.get(cookieSid(req)); return !!s && s > Date.now(); };
function startSession(res) { const id = crypto.randomBytes(24).toString('hex'); sessions.set(id, Date.now() + 7 * 864e5);
  res.setHeader('Set-Cookie', `sid=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${7 * 86400}`); }

// ---------- matching ----------
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function matches(rule, text) {
  const t = text.toLowerCase();
  return rule.keywords.some(k => { k = k.trim().toLowerCase(); if (!k) return false;
    if (rule.match === 'exact') return t.trim() === k;
    if (rule.match === 'contains') return t.includes(k);
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(k)}([^\\p{L}\\p{N}]|$)`, 'u').test(t); });
}
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => v[k] ?? '');
const seen = new Set();
function decide(c, dry, platform = 'instagram') {
  const mediaId = c.media && c.media.id, username = (c.from && c.from.username) || 'there';
  for (const rule of cfg.rules) {
    if (!rule.enabled) continue;
    if (rule.platforms && rule.platforms.length && !rule.platforms.includes(platform)) continue;
    if (rule.mediaIds && rule.mediaIds.length && !rule.mediaIds.includes(mediaId)) continue;
    if (!matches(rule, c.text)) continue;
    const key = platform + ':' + rule.id + ':' + (c.from && c.from.id || username);
    if (!dry && sentTo.has(key) && Date.now() - sentTo.get(key) < 864e5) return { skip: `Already sent “${rule.name}” to ${username} in the last 24h` };
    if (!dry) sentTo.set(key, Date.now());
    const pr = rule.publicReply || [];
    return { rule, key, dm: fill(rule.dm, { username, comment: c.text }), reply: pr.length ? pr[Math.floor(Math.random() * pr.length)] : null };
  }
  return { skip: 'No rule matched this comment' };
}

// ---------- Instagram API ----------
async function graph(p, body, method = 'POST', fb = false) {
  const s = cfg.settings;
  const res = await fetch(`https://${fb ? 'graph.facebook.com' : 'graph.instagram.com'}/${s.apiVersion}/${p}`, { method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fb ? s.fbPageToken : s.accessToken}` }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
  return data;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function handleComment(entryId, c, platform = 'instagram') {
  if (!c || !c.id || !c.text || seen.has(c.id)) return;
  if (c.from && c.from.id === entryId) return; // ignore our own comments
  seen.add(c.id); if (seen.size > 5000) seen.delete(seen.values().next().value);
  const fb = platform === 'facebook', username = (c.from && c.from.username) || 'unknown';
  const d = decide(c, false, platform);
  if (d.skip) return log('skipped', { platform, user: username, comment: c.text, note: d.skip });
  try {
    await sleep(1000 + Math.random() * 2000);
    const sender = fb ? (cfg.settings.fbPageId || entryId) : cfg.settings.igUserId;
    await graph(`${sender}/messages`, { recipient: { comment_id: c.id }, message: { text: d.dm } }, 'POST', fb);
    log('dm_sent', { platform, user: username, comment: c.text, rule: d.rule.name, dm: d.dm });
  } catch (e) { sentTo.delete(d.key); return log('dm_failed', { platform, user: username, comment: c.text, rule: d.rule.name, note: e.message }); }
  if (d.reply) try { await graph(fb ? `${c.id}/comments` : `${c.id}/replies`, { message: d.reply }, 'POST', fb); }
  catch (e) { log('reply_failed', { platform, user: username, note: e.message }); }
}
function verifySig(raw, header) {
  if (!cfg.settings.appSecret || !header) return false;
  const exp = Buffer.from('sha256=' + crypto.createHmac('sha256', cfg.settings.appSecret).update(raw).digest('hex')), got = Buffer.from(header);
  return exp.length === got.length && crypto.timingSafeEqual(exp, got);
}

// ---------- http ----------
const body = req => new Promise((ok, no) => { const ch = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > 1e6) { req.destroy(); no(new Error('too big')); } ch.push(d); }); req.on('end', () => ok(Buffer.concat(ch))); });
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const baseUrl = req => `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  try {
    // --- webhook (called by Meta) ---
    if (p === '/webhook' && req.method === 'GET') {
      if (url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === cfg.settings.verifyToken) {
        cfg.webhookVerifiedAt = new Date().toISOString(); saveCfg(); res.writeHead(200); return res.end(url.searchParams.get('hub.challenge')); }
      res.writeHead(403); return res.end();
    }
    if (p === '/webhook' && req.method === 'POST') {
      const raw = await body(req);
      if (!verifySig(raw, req.headers['x-hub-signature-256'])) { res.writeHead(401); return res.end(); }
      res.writeHead(200); res.end('ok'); cfg.lastWebhookAt = new Date().toISOString(); saveCfg();
      const b = JSON.parse(raw.toString());
      for (const e of b.entry || []) for (const ch of e.changes || []) {
        if (b.object === 'instagram' && ch.field === 'comments') handleComment(e.id, ch.value, 'instagram').catch(console.error);
        if (b.object === 'page' && ch.field === 'feed' && ch.value && ch.value.item === 'comment' && ch.value.verb === 'add')
          handleComment(e.id, { id: ch.value.comment_id, text: ch.value.message, from: { id: ch.value.from && ch.value.from.id, username: ch.value.from && ch.value.from.name }, media: { id: ch.value.post_id } }, 'facebook').catch(console.error);
      }
      return;
    }
    // --- dashboard ---
    if (p === '/' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html'))); }
    if (p === '/api/session') return send(res, 200, { hasPassword: !!cfg.admin, loggedIn: loggedIn(req) });
    if (p === '/api/login' && req.method === 'POST') {
      const { password } = JSON.parse((await body(req)).toString() || '{}');
      if (!password || password.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
      if (!cfg.admin) { const salt = crypto.randomBytes(16).toString('hex'); cfg.admin = { salt, hash: hash(password, salt) }; saveCfg(); }
      else if (hash(password, cfg.admin.salt) !== cfg.admin.hash) { await sleep(800); return send(res, 401, { error: 'Wrong password' }); }
      startSession(res); return send(res, 200, { ok: true });
    }
    if (p === '/api/logout') { sessions.delete(cookieSid(req)); res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/'); return send(res, 200, { ok: true }); }
    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!loggedIn(req)) return send(res, 401, { error: 'Not logged in' });

    const s = cfg.settings;
    if (p === '/api/config') return send(res, 200, { settings: { verifyToken: s.verifyToken, igUserId: s.igUserId, fbPageId: s.fbPageId, apiVersion: s.apiVersion,
      appSecretSet: !!s.appSecret, accessTokenSet: !!s.accessToken, fbPageTokenSet: !!s.fbPageToken }, rules: cfg.rules, webhookUrl: baseUrl(req) + '/webhook',
      webhookVerifiedAt: cfg.webhookVerifiedAt, lastWebhookAt: cfg.lastWebhookAt, storage: storageStatus });
    if (p === '/api/settings' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString());
      for (const k of ['appSecret', 'accessToken', 'fbPageToken']) if (b[k]) s[k] = b[k].trim();
      for (const k of ['igUserId', 'fbPageId', 'apiVersion', 'verifyToken']) if (typeof b[k] === 'string' && b[k].trim()) s[k] = b[k].trim();
      saveCfg(); return send(res, 200, { ok: true });
    }
    if (p === '/api/rules' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString());
      cfg.rules = (b.rules || []).map((r, i) => ({ id: r.id || 'r' + Date.now() + i, name: String(r.name || 'Rule').slice(0, 80), enabled: r.enabled !== false, platforms: (r.platforms || ['instagram', 'facebook']).filter(x => ['instagram', 'facebook'].includes(x)),
        keywords: (r.keywords || []).map(x => String(x).trim()).filter(Boolean), match: ['word', 'contains', 'exact'].includes(r.match) ? r.match : 'word',
        mediaIds: (r.mediaIds || []).map(x => String(x).trim()).filter(Boolean), dm: String(r.dm || '').slice(0, 1000),
        publicReply: (r.publicReply || []).map(x => String(x).trim()).filter(Boolean) }));
      saveCfg(); return send(res, 200, { ok: true });
    }
    if (p === '/api/check' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString() || '{}');
      if (b.platform === 'facebook') {
        if (!s.fbPageToken || !s.fbPageId) return send(res, 400, { error: 'Save your Page ID and Page access token first' });
        try { const pg = await graph(`${s.fbPageId}?fields=name`, null, 'GET', true); return send(res, 200, { ok: true, username: pg.name }); }
        catch (e) { return send(res, 200, { ok: false, error: e.message }); }
      }
      if (!s.accessToken) return send(res, 400, { error: 'Save your access token first' });
      try { const me = await graph('me?fields=user_id,username', null, 'GET'); return send(res, 200, { ok: true, username: me.username, userId: me.user_id || me.id }); }
      catch (e) { return send(res, 200, { ok: false, error: e.message }); }
    }
    if (p === '/api/test' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString());
      const d = decide({ text: String(b.text || ''), from: { id: 'test', username: b.username || 'test_user' }, media: { id: b.mediaId || '' } }, true, b.platform === 'facebook' ? 'facebook' : 'instagram');
      return send(res, 200, d.skip ? { matched: false, note: d.skip } : { matched: true, rule: d.rule.name, dm: d.dm, reply: d.reply });
    }
    if (p === '/api/log') {
      const items = readLog(300), day = Date.now() - 864e5, recent = items.filter(i => new Date(i.t) > day);
      return send(res, 200, { items: items.slice(0, 100), stats: { sent: recent.filter(i => i.type === 'dm_sent').length, failed: recent.filter(i => i.type === 'dm_failed').length,
        skipped: recent.filter(i => i.type === 'skipped').length } });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) { console.error(e); try { send(res, 500, { error: e.message }); } catch (_) {} }
});
(async () => {
  if (sbOn) { try { await loadFromSupabase(); } catch (e) { storageStatus.lastError = e.message; console.error('Supabase unavailable, using local files:', e.message); } }
  else console.log('SUPABASE_URL / SUPABASE_SERVICE_KEY not set: saving to local files only');
  try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2)); } catch (e) {}
  server.listen(PORT, () => console.log(`Dashboard: http://localhost:${PORT}`));
})();
