// Cashmint API — runs inside the Cloudflare Worker (see worker.js) with a D1 database.
// Bindings and variables (set in wrangler.toml; the Google secret in Cloudflare → Settings → Variables and Secrets):
//   DB            D1 database binding (required)
//   ADMIN_EMAILS  comma-separated emails that get the admin panel (required for admin)
//   GOOGLE_CLIENT_ID      Google sign-in client ID (optional, enables "Continue with Google")
//   GOOGLE_CLIENT_SECRET  Google sign-in client secret (add as an encrypted Secret, never in the repo)
//   TURNSTILE_SITE_KEY    Cloudflare Turnstile site key (optional, adds bot protection to sign-up and log-in)
//   TURNSTILE_SECRET      Cloudflare Turnstile secret key (add as an encrypted Secret)
// Money is stored as whole cents (integers) everywhere.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS invite_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'requested', code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS flips(id INTEGER PRIMARY KEY AUTOINCREMENT, creator_id INTEGER NOT NULL, opponent_id INTEGER, bot INTEGER NOT NULL DEFAULT 0, amount INTEGER NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL, seed TEXT NOT NULL, seed_hash TEXT NOT NULL, result TEXT, winner_id INTEGER, fee INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, done_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, note TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pass TEXT NOT NULL, salt TEXT NOT NULL, ref_code TEXT UNIQUE NOT NULL, referred_by INTEGER, balance INTEGER NOT NULL DEFAULT 0, lifetime INTEGER NOT NULL DEFAULT 0, ref_earned INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, signup_ip TEXT, last_ip TEXT, country TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, ext_id TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL, release_at INTEGER NOT NULL DEFAULT 0, UNIQUE(source, ext_id))`,
  `CREATE INDEX IF NOT EXISTS tx_user ON tx(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS tx_recent ON tx(created_at)`,
  `CREATE TABLE IF NOT EXISTS cashouts(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, method TEXT NOT NULL, dest TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS walls(id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'offers', url TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#3d5cff', usd_per_unit REAL NOT NULL DEFAULT 0.01, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS postbacks(id INTEGER PRIMARY KEY AUTOINCREMENT, wall TEXT, ip TEXT, query TEXT, result TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS daily(user_id INTEGER NOT NULL, day TEXT NOT NULL, PRIMARY KEY(user_id, day))`,
  `CREATE TABLE IF NOT EXISTS logins(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ip TEXT, device TEXT, country TEXT, ua TEXT, kind TEXT, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS logins_user ON logins(user_id)`,
  `CREATE INDEX IF NOT EXISTS logins_ip ON logins(ip)`,
  `CREATE INDEX IF NOT EXISTS logins_device ON logins(device)`,
  `CREATE INDEX IF NOT EXISTS cashouts_dest ON cashouts(dest)`,
  `CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS chat_user ON chat(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS support(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, from_admin INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS support_user ON support(user_id, id)`,
  `CREATE TABLE IF NOT EXISTS support_threads(user_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open', updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS release_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, tx_id INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, admin_note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS release_user ON release_requests(user_id, id)`,
  `CREATE TABLE IF NOT EXISTS release_images(id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS release_images_req ON release_images(request_id)`,
  `CREATE TABLE IF NOT EXISTS feed_cache(wall_id INTEGER PRIMARY KEY, body TEXT NOT NULL, fetched_at INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS clicks(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, wall TEXT NOT NULL, offer_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS clicks_offer ON clicks(wall, offer_id)`,
  `CREATE INDEX IF NOT EXISTS clicks_user ON clicks(user_id, wall, created_at)`,
  `CREATE TABLE IF NOT EXISTS risk(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS risk_user ON risk(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS devices(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, fp TEXT NOT NULL, device TEXT NOT NULL DEFAULT '', info TEXT NOT NULL DEFAULT '{}', ip TEXT, country TEXT, ua TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, UNIQUE(user_id, fp, device))`,
  `CREATE INDEX IF NOT EXISTS devices_fp ON devices(fp)`,
  `CREATE TABLE IF NOT EXISTS boosts(id INTEGER PRIMARY KEY AUTOINCREMENT, wall TEXT NOT NULL DEFAULT '', pct INTEGER NOT NULL, ends_at INTEGER NOT NULL, budget INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ip_risk(ip TEXT PRIMARY KEY, vpn INTEGER NOT NULL, why TEXT NOT NULL DEFAULT '', checked_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tx_id INTEGER, read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS notes_user ON notes(user_id, id)`,
  `CREATE TABLE IF NOT EXISTS wall_logos(wall_id INTEGER PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ref_aliases(code TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS avatars(user_id INTEGER PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
];

const DEFAULTS = { min_cashout: 100, ref_pct: 10, daily_bonus: 0, signup_bonus: 0, ref_signup_bonus: 0, hold_hours: 0, max_signups_per_ip: 3, min_account_hours: 24, max_cashouts_day: 2, block_shared_payout: 1, block_disposable: 1, methods: 'paypal,btc,ltc,eth,usdt,amazon', discord_url: '', lb_prize_1: 0, lb_prize_2: 0, lb_prize_3: 0, ann_on: 0, ann_title: '', ann_text: '', ann_link: '', ann_label: '', ann_style: 'mint', ann_public: 0, ann_v: 0, block_vpn: 1, lock_country: 1, one_per_device: 1, auto_freeze: 1, fast_earn_cents: 5000, auto_detect: 1, detect_tol_pct: 10, payout_from_eth: '', payout_from_sol: '', sol_rpc_url: '', net_signups: 1, net_window_days: 30, block_alts: 1, release_budget_cents: 20000, release_on: 1, ref_pct1: 5, ref_at2: 50000, ref_pct2: 7, ref_at3: 100000, ref_pct3: 10, discord_reward_cents: 50, discord_guild_id: '', discord_client_id: '', discord_client_secret: '', payout_webhook: '', offers_webhook: '', offers_min_cents: 0, invite_only: 1, member_invites: 3, flip_on: 1, flip_bot: 1, flip_min: 10, flip_max: 500, flip_fee_pct: 0, flip_bot_cap: 5000, flip_fake_pct: 60 };
// Throwaway inbox services. Sign-ups from these are refused when block_disposable is on.
const DISPOSABLE = new Set('10minutemail.com 10minutemail.net 20minutemail.com 33mail.com anonaddy.me burnermail.io byom.de cock.li deadaddress.com discard.email dispostable.com dropmail.me email-fake.com emailondeck.com emailtemp.org fakeinbox.com fakemail.net getairmail.com getnada.com grr.la guerrillamail.biz guerrillamail.com guerrillamail.de guerrillamail.info guerrillamail.net guerrillamail.org guerrillamailblock.com harakirimail.com inboxbear.com incognitomail.org jetable.org mail.tm mail-temp.com mailcatch.com maildrop.cc mailinator.com mailinator.net mailnesia.com mailpoof.com mintemail.com moakt.com mohmal.com mvrht.com mytemp.email nada.email nowmymail.com sharklasers.com spam4.me spambox.us spamgourmet.com temp-mail.io temp-mail.org tempail.com tempinbox.com tempmail.com tempmail.dev tempmail.net tempmailo.com tempr.email throwawaymail.com trashmail.com trashmail.de trashmail.net tmail.ws tmpmail.net tmpmail.org yopmail.com yopmail.fr yopmail.net emailnax.com minuteinbox.com fexbox.org linshiyouxiang.net'.split(' '));
const disposable = (email) => { const d = email.split('@')[1] || ''; return DISPOSABLE.has(d) || [...DISPOSABLE].some((x) => d.endsWith('.' + x)); };
const METHODS = {
  paypal: { n: 'PayPal', v: 'email' }, visa: { n: 'Prepaid Visa', v: 'email' }, amazon: { n: 'Amazon gift card', v: 'email' },
  btc: { n: 'Bitcoin', v: /^(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/ },
  ltc: { n: 'Litecoin', v: /^(ltc1[a-z0-9]{25,62}|[LM3][a-km-zA-HJ-NP-Z1-9]{26,33})$/ },
  eth: { n: 'Ethereum', v: /^0x[a-fA-F0-9]{40}$/ },
  usdt: { n: 'Tether USDT (ERC-20)', v: /^0x[a-fA-F0-9]{40}$/ },
  sol: { n: 'Solana', v: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ },
};
const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const REVERSE = new Set(['reversed', 'reverse', 'chargeback', 'rejected', 'cancelled', 'canceled', 'refund', '2', '-1']);
const DAY = 864e5;

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  for (const col of ['cashouts ADD COLUMN offer_tx INTEGER', 'invites ADD COLUMN owner_id INTEGER', 'users ADD COLUMN release_access INTEGER NOT NULL DEFAULT 0', 'walls ADD COLUMN locked INTEGER NOT NULL DEFAULT 0', 'walls ADD COLUMN is_new INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN via_invite TEXT', 'cashouts ADD COLUMN feed_pending INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN is_mod INTEGER NOT NULL DEFAULT 0', 'cashouts ADD COLUMN approved_by INTEGER', 'users ADD COLUMN discord_id TEXT', 'users ADD COLUMN google_sub TEXT', 'cashouts ADD COLUMN ip TEXT', 'cashouts ADD COLUMN tx_hash TEXT', 'logins ADD COLUMN fp TEXT', 'boosts ADD COLUMN label_only INTEGER NOT NULL DEFAULT 0', 'boosts ADD COLUMN hide_src INTEGER NOT NULL DEFAULT 0', "users ADD COLUMN last_page TEXT NOT NULL DEFAULT ''", 'users ADD COLUMN linked_to INTEGER', 'users ADD COLUMN link_ok INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN signup_net TEXT', 'cashouts ADD COLUMN auto_paid INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN username TEXT', "users ADD COLUMN bio TEXT NOT NULL DEFAULT ''", 'users ADD COLUMN private INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN avatar_v INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0', "users ADD COLUMN frozen_note TEXT NOT NULL DEFAULT ''", "tx ADD COLUMN offer_ref TEXT NOT NULL DEFAULT ''", 'walls ADD COLUMN logo_v INTEGER NOT NULL DEFAULT 0', 'cashouts ADD COLUMN country TEXT', "walls ADD COLUMN ips TEXT NOT NULL DEFAULT ''", "walls ADD COLUMN sign_secret TEXT NOT NULL DEFAULT ''", "walls ADD COLUMN feed_url TEXT NOT NULL DEFAULT ''", "walls ADD COLUMN feed_hidden TEXT NOT NULL DEFAULT '[]'", "walls ADD COLUMN feed_hidden_cats TEXT NOT NULL DEFAULT '[]'"]) {
    try { await db.prepare('ALTER TABLE ' + col).run(); } catch (e) {} // already added
  }
  // One-time settings change (Dec 2026 fix list): $1 minimum cash out, coin flip closed. Runs once; the owner can change both in Admin after.
  try {
    if (!(await db.prepare("SELECT 1 FROM settings WHERE k = 'fix_dec26'").first())) {
      const up = 'INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v';
      await db.batch([db.prepare(up).bind('min_cashout', '100'), db.prepare(up).bind('flip_on', '0'), db.prepare(up).bind('fix_dec26', '1')]);
    }
    // Coin flip reopened at the owner's request (Dec 10, 2026). Runs once.
    if (!(await db.prepare("SELECT 1 FROM settings WHERE k = 'fix_dec26b'").first())) {
      const up = 'INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v';
      await db.batch([db.prepare(up).bind('flip_on', '1'), db.prepare(up).bind('fix_dec26b', '1')]);
    }
  } catch (e) {}
  try { await db.prepare('CREATE INDEX IF NOT EXISTS logins_fp ON logins(fp)').run(); } catch (e) {}
  try { await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_discord ON users(discord_id)').run(); } catch (e) {}
  await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub)').run();
  await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(username COLLATE NOCASE)').run();
  schemaReady = true;
}

/* ---------- helpers ---------- */
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const now = () => Date.now();
const today = () => new Date().toISOString().slice(0, 10);
const shortName = (n) => { const p = String(n || '').trim().split(/\s+/); return p[0] + (p[1] ? ' ' + p[1][0] + '.' : ''); };
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const pubName = (u) => (u.username ? u.username : shortName(u.name));
const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
const REFCODE = /^[A-Z0-9_]{3,16}$/;
// Finds the member behind a referral code, including codes they used before changing it.
async function referrerByCode(db, code) {
  code = String(code || '').toUpperCase();
  if (!code) return null;
  return (await db.prepare('SELECT id FROM users WHERE ref_code = ?').bind(code).first()) || (await db.prepare('SELECT user_id AS id FROM ref_aliases WHERE code = ?').bind(code).first());
}
const RESERVED = new Set(['admin', 'administrator', 'support', 'cashmint', 'cashmintteam', 'moderator', 'mod', 'staff', 'team', 'official', 'system']);
function decodeImage(dataUrl, maxBytes = 90000) {
  const m = /^data:image\/(jpeg|webp|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(dataUrl || ''));
  if (!m || m[2].length > Math.ceil(maxBytes * 4 / 3) + 8) return null;
  let bytes; try { bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)); } catch (e) { return null; }
  const b = (i) => bytes[i], txt = (i, n) => String.fromCharCode(...bytes.slice(i, i + n));
  let mime = '';
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) mime = 'image/jpeg';
  else if (b(0) === 0x89 && txt(1, 3) === 'PNG') mime = 'image/png';
  else if (txt(0, 4) === 'RIFF' && txt(8, 4) === 'WEBP') mime = 'image/webp';
  if (!mime || bytes.length > maxBytes) return null;
  return { mime, b64: m[2] };
}

async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}
function safeEq(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
function cookies(req) { const o = {}; (req.headers.get('cookie') || '').split(';').forEach((c) => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
const sessCookie = (t, maxAge) => `cm_s=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function settings(db) {
  const rows = (await db.prepare('SELECT k, v FROM settings').all()).results || [];
  const s = { ...DEFAULTS };
  for (const r of rows) s[r.k] = typeof DEFAULTS[r.k] === 'number' ? Number(r.v) : r.v;
  return s;
}
const methodList = (s) => String(s.methods).split(',').map((x) => x.trim()).filter((x) => METHODS[x]);
const isMod = (env, u) => !!u && !!u.is_mod && !isAdmin(env, u);
const isAdmin = (env, u) => !!u && String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean).includes(u.email);

async function currentUser(db, req) {
  const t = cookies(req).cm_s;
  if (!t || !/^[a-f0-9]{64}$/.test(t)) return null;
  const u = await db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?').bind(t, now()).first();
  return u || null;
}
async function newSession(db, userId) {
  const t = rand(32);
  await db.prepare('INSERT INTO sessions(token, user_id, expires_at) VALUES(?, ?, ?)').bind(t, userId, now() + 30 * DAY).run();
  return t;
}

const deviceOf = (req) => { const d = cookies(req).cm_d || ''; return /^[a-f0-9]{32}$/.test(d) ? d : ''; };
const fpOf = (req) => { const d = cookies(req).cm_f || ''; return /^[a-f0-9]{32}$/.test(d) ? d : ''; };
// A home network: the IPv4 address, or the first 64 bits of an IPv6 address (one household/phone gets a whole /64).
const netOf = (ip) => { ip = String(ip || '').trim(); if (!ip.includes(':')) return ip; const parts = ip.split('::'); const head = parts[0].split(':').filter(Boolean); const tail = parts.length > 1 ? parts[1].split(':').filter(Boolean) : []; const full = parts.length > 1 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head; return full.slice(0, 4).map((x) => parseInt(x || '0', 16).toString(16)).join(':') + '::/64'; };
async function recordLogin(db, req, userId, ip, country, kind) {
  await db.prepare('INSERT INTO logins(user_id, ip, device, country, ua, kind, created_at, fp) VALUES(?,?,?,?,?,?,?,?)').bind(userId, ip, deviceOf(req), country, clip(req.headers.get('user-agent'), 200), kind, now(), fpOf(req)).run();
}
// Same browser, same payout address, or the same device fingerprint seen on a shared network.
const strongLink = (x) => x.why.includes('device') || x.why.includes('payout') || (x.why.includes('fingerprint') && x.why.includes('network'));
// Marks a newer account that shares a device, device fingerprint or payout address with an older account.
async function linkCheck(env, db, userId) {
  const u = await db.prepare('SELECT id, email, created_at, linked_to, link_ok FROM users WHERE id = ?').bind(userId).first();
  if (!u || u.linked_to || u.link_ok || isAdmin(env, u)) return u && u.linked_to;
  const strong = (await linkedAccounts(db, userId)).filter(strongLink);
  let older = null;
  for (const x of strong) { const o = await db.prepare('SELECT id, created_at FROM users WHERE id = ?').bind(x.id).first(); if (o && (o.created_at < u.created_at || (o.created_at === u.created_at && o.id < u.id)) && (!older || o.created_at < older.created_at)) older = { ...o, why: x.why }; }
  if (!older) return null;
  await db.prepare('UPDATE users SET linked_to = ? WHERE id = ?').bind(older.id, userId).run();
  await riskEvent(db, userId, 'linked', 'Alt account: shares a ' + older.why.filter((w) => w !== 'network').join(' and ') + ' with older account #' + older.id);
  return older.id;
}
const ALT_MSG = 'This account is linked to another Cashmint account. Only one account per person is allowed, so offers and cash outs are turned off. Contact support if this is a mistake.';
// Other accounts that share a network, a browser/device, or a payout address with this one.
async function linkedAccounts(db, userId) {
  const rows = (await db.prepare(`
    SELECT DISTINCT l2.user_id AS id, 'network' AS why FROM logins l1 JOIN logins l2 ON l2.ip = l1.ip AND l2.user_id != l1.user_id WHERE l1.user_id = ?1 AND l1.ip != ''
    UNION SELECT DISTINCT u2.id, 'network' FROM users u1 JOIN users u2 ON u2.signup_ip = u1.signup_ip AND u2.id != u1.id WHERE u1.id = ?1 AND u1.signup_ip != ''
    UNION SELECT DISTINCT l2.user_id, 'device' FROM logins l1 JOIN logins l2 ON l2.device = l1.device AND l2.user_id != l1.user_id WHERE l1.user_id = ?1 AND l1.device != ''
    UNION SELECT DISTINCT l2.user_id, 'fingerprint' FROM logins l1 JOIN logins l2 ON l2.fp = l1.fp AND l2.user_id != l1.user_id WHERE l1.user_id = ?1 AND l1.fp != ''
    UNION SELECT DISTINCT c2.user_id, 'payout' FROM cashouts c1 JOIN cashouts c2 ON lower(c2.dest) = lower(c1.dest) AND c2.user_id != c1.user_id WHERE c1.user_id = ?1 AND c1.status != 'cancelled' AND c2.status != 'cancelled'`).bind(userId).all()).results || [];
  const by = {};
  for (const r of rows) (by[r.id] = by[r.id] || new Set()).add(r.why);
  const ids = Object.keys(by).map(Number).slice(0, 25);
  const out = [];
  for (const id of ids) {
    const u = await db.prepare('SELECT id, email, name, banned, lifetime FROM users WHERE id = ?').bind(id).first();
    if (u) out.push({ ...u, why: [...by[id]] });
  }
  return out;
}
async function turnstileOk(env, token, ip) {
  if (!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET)) return true;
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(token).slice(0, 2048), remoteip: ip || '' }) });
    const j = await r.json();
    return !!j.success;
  } catch (e) { return false; }
}
const ipMatch = (ip, list) => String(list || '').split(/[\s,]+/).filter(Boolean).some((x) => (x.endsWith('*') || x.endsWith('.') ? ip.startsWith(x.replace(/\*$/, '')) : ip === x));

const LINK = /(https?:\/\/|www\.|discord\.gg|t\.me\/|\b[a-z0-9-]+\.(com|net|org|io|gg|xyz|me|ly|co|app|site|link|info|biz|ru|tk)\b)/i;
const ONLINE_MS = 3 * 6e4;
async function touch(db, u, page) { page = /^[a-z0-9-]{1,30}$/.test(page || '') ? page : ''; if (now() - (u.last_seen || 0) > 6e4 || (page && page !== u.last_page)) await db.prepare('UPDATE users SET last_seen = ?, last_page = CASE WHEN ? = \'\' THEN last_page ELSE ? END WHERE id = ?').bind(now(), page, page, u.id).run(); }
const onlineCount = async (db) => Math.max(1, (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_seen > ? AND banned = 0').bind(now() - ONLINE_MS).first()).n);

async function sigOk(secret, message, header) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  const hexSig = [...mac].map((b) => b.toString(16).padStart(2, '0')).join(''), b64 = btoa(String.fromCharCode(...mac));
  return String(header).split(/[,\s]+/).map((x) => x.replace(/^(sha256=|v1=)/, '')).some((x) => safeEq(x.toLowerCase(), hexSig) || safeEq(x, b64));
}

/* ---------- API offers (offer feeds) ---------- */
const FEED_TTL = 10 * 6e4;
const jparse = (t, d) => { try { return JSON.parse(t); } catch (e) { return d; } };
const deviceFromUA = (ua) => (/android/i.test(ua) ? 'android' : /iphone|ipad|ipod/i.test(ua) ? 'ios' : 'web');
async function feedFor(db, w, force) {
  const c = await db.prepare('SELECT body, fetched_at, error FROM feed_cache WHERE wall_id = ?').bind(w.id).first();
  if (c && !force && now() - c.fetched_at < FEED_TTL) return { offers: jparse(c.body, []), fetched_at: c.fetched_at, error: c.error };
  try {
    const r = await fetch(w.feed_url, { headers: { accept: 'application/json', 'user-agent': 'Cashmint offer sync' }, cf: { cacheTtl: 0 } });
    if (!r.ok) throw new Error('The feed answered HTTP ' + r.status);
    const j = await r.json();
    const list = Array.isArray(j) ? j : Array.isArray(j.offers) ? j.offers : Array.isArray(j.data) ? j.data : [];
    const offers = list.map((o) => normOffer(o)).filter(Boolean);
    await db.prepare('INSERT INTO feed_cache(wall_id, body, fetched_at, error) VALUES(?,?,?,?) ON CONFLICT(wall_id) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at, error = excluded.error').bind(w.id, JSON.stringify(offers), now(), '').run();
    return { offers, fetched_at: now(), error: '' };
  } catch (e) {
    const msg = clip(e.message || 'Could not reach the feed', 200);
    if (c) { await db.prepare('UPDATE feed_cache SET error = ? WHERE wall_id = ?').bind(msg, w.id).run(); return { offers: jparse(c.body, []), fetched_at: c.fetched_at, error: msg }; }
    return { offers: [], fetched_at: 0, error: msg };
  }
}
function normOffer(o) {
  if (!o || !o.id || !o.title) return null;
  const tpl = String(o.tracking_url_template || o.tracking_url || o.click_url || o.url || '');
  if (!/^https:\/\//.test(tpl)) return null;
  const rw = o.reward || {};
  const min = Math.max(0, Math.round(Number(rw.minimum_cents ?? o.reward_cents ?? o.payout_cents ?? 0))), max = Math.max(min, Math.round(Number(rw.maximum_cents ?? min)));
  const steps = (Array.isArray(o.steps) ? o.steps : []).map((st) => ({ t: clip(st.title, 120), paid: !!st.paid && st.type !== 'tracking', min: Math.round(Number(st.reward_minimum_cents || 0)), max: Math.round(Number(st.reward_maximum_cents || st.reward_minimum_cents || 0)) })).slice(0, 12);
  const img = String(o.image_url || o.image || o.icon || '');
  return {
    id: clip(o.id, 80), t: clip(o.title, 100), d: clip(o.description, 1200), cat: clip(o.category, 40) || 'Other', ev: clip(o.event, 400),
    devices: (Array.isArray(o.devices) ? o.devices : ['web', 'android', 'ios']).map((x) => String(x).toLowerCase()),
    cc: Array.isArray(o.country_codes) ? o.country_codes.map((x) => String(x).toUpperCase()) : String(o.countries || '').split(/[\s,]+/).filter(Boolean).map((x) => x.toUpperCase()),
    blocked: (Array.isArray(o.blocked_regions) ? o.blocked_regions : []).map((x) => String(x).toUpperCase()),
    min, max, steps, img: /^https:\/\//.test(img) ? img : '', tpl,
  };
}
const scaleCents = (c, w) => Math.round(c * w.usd_per_unit * 100);

/* ---------- notifications ---------- */
const usd = (c) => '$' + (Math.abs(c) / 100).toFixed(2);
const offerName = (label) => { const p = String(label || '').split(': '); return clip(p.length > 1 ? p.slice(1).join(': ') : p[0], 90) || 'Your offer'; };
const fmtDate = (ts) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
async function notify(db, userId, kind, title, body, txId) {
  await db.prepare('INSERT INTO notes(user_id, kind, title, body, tx_id, created_at) VALUES(?,?,?,?,?,?)').bind(userId, kind, clip(title, 140), clip(body, 300), txId || null, now()).run();
}
async function notifyCredit(db, t) {
  if (t.kind === 'offer') {
    if (t.status === 'pending') {
      const days = Math.max(1, Math.round((t.release_at - now()) / DAY));
      await notify(db, t.user_id, 'held', '"' + offerName(t.label) + '" tracked', 'Worth ' + usd(t.amount) + '. It\'s on hold for ' + days + (days === 1 ? ' day' : ' days') + ', until ' + fmtDate(t.release_at) + '. Tap to request an early release.', t.id);
    } else await notify(db, t.user_id, 'credited', '+' + usd(t.amount) + ' from "' + offerName(t.label) + '"', 'Added to your balance and ready to cash out.', t.id);
  } else if (t.kind === 'referral') await notify(db, t.user_id, 'referral', '+' + usd(t.amount) + ' referral bonus', String(t.label || '').replace(/^Referral: /, '') + ' completed an offer.', t.id);
  else if (t.kind === 'adjust') await notify(db, t.user_id, 'adjust', (t.amount > 0 ? '+' : '−') + usd(t.amount) + ' balance adjustment', clip(t.label, 200), t.id);
}

/* ---------- money ---------- */
// Adds a ledger row once (source + ext_id is unique). Approved rows move the balance.
async function credit(db, s, { userId, kind, amount, source, extId, label, hold = 0, offerRef = '' }) {
  if (!Number.isInteger(amount) || amount === 0) return { dup: false, id: null, skipped: true };
  const status = hold > 0 ? 'pending' : 'approved';
  const row = await db.prepare('INSERT INTO tx(user_id, kind, amount, status, source, ext_id, label, created_at, release_at, offer_ref) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source, ext_id) DO NOTHING RETURNING id')
    .bind(userId, kind, amount, status, source, extId, clip(label, 140), now(), hold > 0 ? now() + hold : 0, clip(offerRef, 80)).first();
  if (!row) return { dup: true };
  if (status === 'approved') await applyApproved(db, s, { id: row.id, user_id: userId, kind, amount });
  await notifyCredit(db, { id: row.id, user_id: userId, kind, amount, status, label, release_at: hold > 0 ? now() + hold : 0 });
  return { dup: false, id: row.id, status };
}
// Referral tiers: the share grows with how much the member's referrals have earned from offers in total.
function refTiers(s) {
  const t = [{ at: 0, pct: +s.ref_pct1 || 0 }];
  if (+s.ref_at2 > 0) t.push({ at: +s.ref_at2, pct: +s.ref_pct2 || 0 });
  if (+s.ref_at3 > 0) t.push({ at: +s.ref_at3, pct: +s.ref_pct3 || 0 });
  return t.sort((a, b) => a.at - b.at);
}
function refPctFor(s, volume) { let p = 0; for (const t of refTiers(s)) if (volume >= t.at) p = t.pct; return p; }
async function refVolume(db, referrerId) {
  const r = await db.prepare("SELECT COALESCE(SUM(o.amount),0) AS v FROM tx o JOIN users f ON f.id = o.user_id WHERE f.referred_by = ? AND o.kind = 'offer' AND o.status = 'approved' AND o.amount > 0").bind(referrerId).first();
  return (r && r.v) || 0;
}
async function applyApproved(db, s, t) {
  await db.prepare('UPDATE users SET balance = balance + ?, lifetime = lifetime + ? WHERE id = ?').bind(t.amount, t.amount > 0 && t.kind !== 'adjust' ? t.amount : 0, t.user_id).run();
  if (t.kind === 'offer' && t.amount > 0) {
    const u = await db.prepare('SELECT name, referred_by FROM users WHERE id = ?').bind(t.user_id).first();
    if (u && u.referred_by) {
      const vol = Math.max(0, (await refVolume(db, u.referred_by)) - t.amount);
      const c = Math.floor((t.amount * refPctFor(s, vol)) / 100);
      if (c > 0) {
        const r = await credit(db, s, { userId: u.referred_by, kind: 'referral', amount: c, source: 'ref', extId: 'tx:' + t.id, label: 'Referral: ' + shortName(u.name) });
        if (r.id) await db.prepare('UPDATE users SET ref_earned = ref_earned + ? WHERE id = ?').bind(c, u.referred_by).run();
      }
    }
  }
}
async function releasePending(db, s, userId) {
  const due = (await db.prepare("SELECT * FROM tx WHERE user_id = ? AND status = 'pending' AND release_at > 0 AND release_at <= ? AND kind != 'cashout'").bind(userId, now()).all()).results || [];
  for (const t of due) {
    const r = await db.prepare("UPDATE tx SET status = 'approved' WHERE id = ? AND status = 'pending'").bind(t.id).run();
    if (r.meta && r.meta.changes) { await applyApproved(db, s, t); await notify(db, t.user_id, 'released', usd(t.amount) + ' is now available', '"' + offerName(t.label) + '" finished its hold and was added to your balance.', t.id); }
  }
}
async function reverse(db, source, extId) {
  const t = await db.prepare('SELECT * FROM tx WHERE source = ? AND ext_id = ?').bind(source, extId).first();
  if (!t || t.status === 'reversed') return false;
  await db.prepare("UPDATE tx SET status = 'reversed' WHERE id = ?").bind(t.id).run();
  if (t.kind === 'offer' || t.kind === 'referral') await notify(db, t.user_id, 'reversed', (t.kind === 'referral' ? 'Referral bonus' : '"' + offerName(t.label) + '"') + ' was reversed', usd(t.amount) + ' was removed because the partner rejected the completion.', t.id);
  if (t.status === 'approved') {
    await db.prepare('UPDATE users SET balance = balance - ?, lifetime = lifetime - ? WHERE id = ?').bind(t.amount, t.amount > 0 ? t.amount : 0, t.user_id).run();
    const ref = await db.prepare("SELECT * FROM tx WHERE source = 'ref' AND ext_id = ?").bind('tx:' + t.id).first();
    if (ref && ref.status !== 'reversed') {
      await reverse(db, 'ref', 'tx:' + t.id);
      await db.prepare('UPDATE users SET ref_earned = ref_earned - ? WHERE id = ?').bind(ref.amount, ref.user_id).run();
    }
  }
  return true;
}

const publicUser = (env, u) => ({ id: u.id, mod: isMod(env, u), discord_done: !!u.discord_id, name: u.name, username: u.username || '', bio: u.bio || '', private: !!u.private, avatar: u.avatar_v || 0, pub: pubName(u), email: u.email, has_password: !!u.pass, google: !!u.google_sub, ref_code: u.ref_code, balance: u.balance, lifetime: u.lifetime, ref_earned: u.ref_earned, created_at: u.created_at, frozen: !!u.frozen, linked: !!(u.linked_to && !u.link_ok && !u.trusted && !isAdmin(env, u)), admin: isAdmin(env, u) });

async function signupLimited(db, s, ip) {
  if (!ip || !(s.net_signups > 0)) return false;
  const net = netOf(ip);
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE (signup_net = ? OR (signup_net IS NULL AND signup_ip = ?)) AND created_at > ?').bind(net, ip, now() - Math.max(1, s.net_window_days) * DAY).first()).n;
  return n >= s.net_signups;
}
/* ---------- security: VPN / data-center detection, risk log, auto-freeze ---------- */
// Networks that belong to hosting companies, clouds, VPNs and relays rather than home or mobile internet.
const NET_WORDS = /\b(hosting|hosted|host|vps|vpn|proxy|proxies|datacenter|data[ -]?center|colocation|colo|dedicated|server|servers|cloud|cloudflare|amazon|aws|google cloud|microsoft|azure|digitalocean|linode|akamai|fastly|ovh|hetzner|contabo|vultr|choopa|leaseweb|m247|datacamp|cdn77|equinix|oracle|alibaba|tencent|scaleway|ionos|hostinger|psychz|quadranet|zenlayer|g-core|gcore|hostwinds|interserver|rackspace|selectel|timeweb|aeza|frantech|buyvm|ponynet|nordvpn|expressvpn|surfshark|proton|mullvad|windscribe|cyberghost|ipvanish|tunnelbear|torguard|privado|private internet access|packethub|tzulo|clouvider|hivelocity|cogent|tor)\b/i;
const NET_ASNS = new Set([13335, 209242, 16509, 14618, 8987, 15169, 396982, 19527, 8075, 8068, 14061, 63949, 20940, 16625, 36183, 54113, 16276, 24940, 51167, 20473, 9009, 60068, 212238, 136787, 147049, 174, 62240, 46562, 53667, 35916, 32097, 8100, 29802, 30633, 25369, 40021, 201814, 397423, 39351, 207137, 31898, 45102, 132203, 37963, 12876, 63023, 212512, 210644, 141039]);
async function netCheck(env, db, request, ip) {
  const cf = request.cf || {};
  if (cf.country === 'T1') return { vpn: true, why: 'Tor network' };
  const org = String(cf.asOrganization || ''), asn = Number(cf.asn || 0);
  if (NET_ASNS.has(asn) || (org && NET_WORDS.test(org))) return { vpn: true, why: (org || 'AS' + asn) + ' (hosting/VPN network)' };
  if (env.PROXYCHECK_KEY && ip) {
    const c = await db.prepare('SELECT vpn, why FROM ip_risk WHERE ip = ? AND checked_at > ?').bind(ip, now() - DAY).first();
    if (c) return { vpn: !!c.vpn, why: c.why };
    try {
      const r = await fetch('https://proxycheck.io/v2/' + encodeURIComponent(ip) + '?vpn=1&asn=1&key=' + encodeURIComponent(env.PROXYCHECK_KEY), { cf: { cacheTtl: 0 } });
      const j = await r.json(), x = j && j[ip];
      if (x && x.proxy) {
        const vpn = x.proxy === 'yes', why = vpn ? (x.type || 'Proxy') + ' · ' + (x.provider || x.organisation || 'unknown provider') : '';
        await db.prepare('INSERT INTO ip_risk(ip, vpn, why, checked_at) VALUES(?,?,?,?) ON CONFLICT(ip) DO UPDATE SET vpn = excluded.vpn, why = excluded.why, checked_at = excluded.checked_at').bind(ip, vpn ? 1 : 0, why, now()).run();
        return { vpn, why };
      }
    } catch (e) {}
  }
  return { vpn: false, why: '' };
}
async function riskEvent(db, userId, kind, detail) {
  await db.prepare('INSERT INTO risk(user_id, kind, detail, created_at) VALUES(?,?,?,?)').bind(userId, kind, clip(detail, 200), now()).run();
}
const riskCount = async (db, userId, kind, since) => (await db.prepare('SELECT COUNT(*) AS n FROM risk WHERE user_id = ? AND kind = ? AND created_at > ?').bind(userId, kind, now() - since).first()).n;
async function autoFreeze(db, s, userId, reason) {
  if (!s.auto_freeze) return false;
  const u = await db.prepare('SELECT trusted, frozen, banned, email FROM users WHERE id = ?').bind(userId).first();
  if (!u || u.trusted || u.frozen || u.banned || (ADMIN_LIST && ADMIN_LIST.includes(String(u.email).toLowerCase()))) return false;
  await db.prepare('UPDATE users SET frozen = 1, frozen_note = ? WHERE id = ?').bind(clip('Auto: ' + reason, 200), userId).run();
  await riskEvent(db, userId, 'auto_freeze', reason);
  await notify(db, userId, 'frozen', 'Your withdrawals are frozen', "We're doing a quick security check. Contact support and we'll get you sorted.");
  return true;
}
const VPN_MSG = (what) => 'Turn off your VPN, proxy or iCloud Private Relay to ' + what + '. Our partners don\'t accept activity from these connections.';
// Checks before opening an offer, an offer wall or cashing out. Returns an error message, or '' when it's fine.
async function guard(env, db, s, request, u, ip, country, what) {
  const label = what === 'cashout' ? 'cash out' : 'open offers';
  if (s.block_alts && !isAdmin(env, u) && !u.trusted && !u.link_ok && (u.linked_to || (await linkCheck(env, db, u.id)))) return ALT_MSG;
  if (s.block_vpn) {
    const n = await netCheck(env, db, request, ip);
    if (n.vpn) {
      await riskEvent(db, u.id, 'vpn', what + ' · ' + n.why + ' · ' + ip);
      if ((await riskCount(db, u.id, 'vpn', 7 * DAY)) >= 3) await autoFreeze(db, s, u.id, 'Repeated VPN or proxy use (' + n.why + ')');
      return VPN_MSG(label);
    }
  }
  const cc = String(country || '').toUpperCase();
  if (cc && cc !== 'XX' && !u.country) await db.prepare('UPDATE users SET country = ? WHERE id = ?').bind(cc, u.id).run();
  else if (s.lock_country && !u.trusted && cc && cc !== 'XX' && u.country && cc !== String(u.country).toUpperCase()) {
    await riskEvent(db, u.id, 'country', what + ' from ' + cc + ' (signed up in ' + u.country + ') · ' + ip);
    if ((await riskCount(db, u.id, 'country', 30 * DAY)) >= 3) await autoFreeze(db, s, u.id, 'Used the site from several countries (' + cc + ', signed up in ' + u.country + ')');
    return 'You can only ' + label + ' from the country you signed up in (' + u.country + '). Contact support if you moved.';
  }
  return '';
}
async function deviceTaken(env, db, device) {
  if (!device) return false;
  const rows = (await db.prepare('SELECT DISTINCT u.id, u.email FROM logins l JOIN users u ON u.id = l.user_id WHERE l.device = ? LIMIT 20').bind(device).all()).results || [];
  return rows.length > 0;
}
const DEVICE_MSG = 'It looks like you already have a Cashmint account on this device. Log in to that account instead. Only one account per person is allowed.';
// Strong fraud signs checked after a reward lands or before a cash out.
async function reviewUser(env, db, s, userId, when) {
  const u = await db.prepare('SELECT id, email, created_at, trusted, frozen FROM users WHERE id = ?').bind(userId).first();
  if (!u || u.trusted || u.frozen || isAdmin(env, u)) return;
  if (s.fast_earn_cents > 0 && now() - u.created_at < DAY) {
    const e = (await db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE user_id = ? AND kind = 'offer' AND status IN ('approved','pending')").bind(userId).first()).n;
    if (e >= s.fast_earn_cents) { await riskEvent(db, userId, 'fast', usd(e) + ' earned in the first day'); return autoFreeze(db, s, userId, usd(e) + ' earned within 24 hours of signing up'); }
  }
  const rev = (await db.prepare("SELECT COUNT(*) AS n FROM tx WHERE user_id = ? AND kind = 'offer' AND status = 'reversed' AND created_at > ?").bind(userId, now() - 30 * DAY).first()).n;
  if (rev >= 2) { await riskEvent(db, userId, 'reversals', rev + ' rewards reversed by partners in 30 days'); return autoFreeze(db, s, userId, rev + ' rewards reversed by partners in 30 days'); }
  if (when === 'cashout') {
    const linked = (await linkedAccounts(db, userId)).filter(strongLink);
    if (linked.length) { const l = linked[0], what = l.why.includes('device') ? 'device' : l.why.includes('fingerprint') ? 'device fingerprint' : 'payout address'; await riskEvent(db, userId, 'linked', 'Shares a ' + what + ' with #' + l.id); return autoFreeze(db, s, userId, 'Shares a ' + what + ' with account #' + l.id + ' (' + l.name + ')'); }
  }
}

// Invite-only sign-up: an invite code you created in Admin, or a member's referral code while they have invites left.
async function inviteFor(env, db, s, code, email) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 20);
  if (!s.invite_only || isAdmin(env, { email })) {
    if (!code) return { ok: true };
    const r = await referrerByCode(db, code);
    if (r) return { ok: true, referrerId: r.id };
    if (s.invite_only) return { ok: true };
    return { ok: false, error: 'That referral code does not exist.' };
  }
  if (!code) return { ok: false, error: 'Cashmint is invite-only right now. Ask a member for their invite link or code.' };
  const inv = await db.prepare('SELECT * FROM invites WHERE code = ?').bind(code).first();
  if (inv) {
    if (!inv.active) return { ok: false, error: 'That invite code is no longer active.' };
    if (inv.uses >= inv.max_uses) return { ok: false, error: 'That invite code has been used up.' };
    return { ok: true, invite: code, referrerId: inv.owner_id || null };
  }
  const r = await referrerByCode(db, code);
  if (!r) return { ok: false, error: 'That invite code does not exist.' };
  const m = await db.prepare('SELECT email, banned, is_mod FROM users WHERE id = ?').bind(r.id).first();
  if (!m || m.banned) return { ok: false, error: 'That invite code is no longer active.' };
  // Members can't let people in with their referral link; they request an invite code that the owner approves.
  if (!isAdmin(env, m)) return { ok: false, error: 'Referral links don\'t work while Cashmint is invite-only. Ask your friend to request an invite code for you.' };
  return { ok: true, referrerId: r.id, member: true };
}
async function useInvite(db, userId, inv) {
  if (inv.invite) { await db.prepare('UPDATE invites SET uses = uses + 1 WHERE code = ?').bind(inv.invite).run(); await db.prepare('UPDATE users SET via_invite = ? WHERE id = ?').bind('code:' + inv.invite, userId).run(); }
  else if (inv.member) await db.prepare("UPDATE users SET via_invite = 'member' WHERE id = ?").bind(userId).run();
}
async function createUser(db, s, { name, email, pass, salt, referrerId, ip, country, googleSub }) {
  let code = '';
  for (let i = 0; i < 6; i++) { code = (name.replace(/[^a-z]/gi, '').slice(0, 4).toUpperCase() || 'MINT') + Math.floor(100 + Math.random() * 900); if (!(await referrerByCode(db, code))) break; code = ''; }
  if (!code) code = rand(4).toUpperCase();
  const u = await db.prepare('INSERT INTO users(email, name, pass, salt, ref_code, referred_by, signup_ip, last_ip, country, created_at, google_sub, signup_net) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id').bind(email, name, pass, salt, code, referrerId || null, ip, ip, country, now(), googleSub || null, netOf(ip)).first();
  if (s.signup_bonus > 0) await credit(db, s, { userId: u.id, kind: 'bonus', amount: s.signup_bonus, source: 'signup', extId: 'u:' + u.id, label: 'Welcome bonus' });
  if (referrerId && s.ref_signup_bonus > 0) await credit(db, s, { userId: u.id, kind: 'bonus', amount: s.ref_signup_bonus, source: 'refsignup', extId: 'u:' + u.id, label: 'Referral sign-up bonus' });
  return u.id;
}

/* ---------- Google sign-in (OAuth 2.0 / OpenID Connect) ---------- */
// Discord task: the member connects Discord, we check they are in the server, and pay once per Discord account.
// Discord app keys: Cloudflare Secrets win if set, otherwise the ones saved in Admin -> Settings.
const dcCreds = (env, s) => ({ id: env.DISCORD_CLIENT_ID || s.discord_client_id || '', secret: env.DISCORD_CLIENT_SECRET || s.discord_client_secret || '' });
const discordOn = (env, s) => { const c = dcCreds(env, s); return !!(c.id && c.secret && s.discord_guild_id && s.discord_reward_cents > 0); };
const dcCookie = (v, maxAge) => `cm_dc=${v}; Path=/api/discord; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
async function discordStart(env, db, req) {
  const url = new URL(req.url), u = await currentUser(db, req), s = await settings(db);
  if (!u) return redirectTo('/#login');
  if (!discordOn(env, s)) return redirectTo('/#dc-off');
  const state = rand(16);
  const q = new URLSearchParams({ client_id: dcCreds(env, s).id, redirect_uri: url.origin + '/api/discord/callback', response_type: 'code', scope: 'identify guilds', state, prompt: 'none' });
  return redirectTo('https://discord.com/oauth2/authorize?' + q, [dcCookie(state + '.' + u.id, 600)]);
}
async function discordCallback(env, db, req, ip, country) {
  const url = new URL(req.url), clear = dcCookie('', 0), back = (c) => redirectTo('/#dc-' + c, [clear]);
  const u = await currentUser(db, req), s = await settings(db);
  if (!u) return redirectTo('/#login', [clear]);
  if (!discordOn(env, s)) return back('off');
  if (url.searchParams.get('error')) return back('cancel');
  const [state, uid] = String(cookies(req).cm_dc || '').split('.');
  if (!state || String(u.id) !== uid || !safeEq(state, url.searchParams.get('state') || '')) return back('expired');
  if (await db.prepare("SELECT 1 FROM tx WHERE source = 'discord' AND user_id = ?").bind(u.id).first()) return back('done');
  const r = await fetch('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: dcCreds(env, s).id, client_secret: dcCreds(env, s).secret, redirect_uri: url.origin + '/api/discord/callback', grant_type: 'authorization_code' }) });
  const tok = await r.json().catch(() => ({}));
  if (!r.ok || !tok.access_token) return back('error');
  const h = { authorization: 'Bearer ' + tok.access_token };
  const me = await (await fetch('https://discord.com/api/users/@me', { headers: h })).json().catch(() => ({}));
  const gs = await (await fetch('https://discord.com/api/users/@me/guilds', { headers: h })).json().catch(() => []);
  if (!me || !/^\d{5,25}$/.test(String(me.id || ''))) return back('error');
  if (!Array.isArray(gs) || !gs.some((g) => String(g.id) === String(s.discord_guild_id))) return back('notin');
  const other = await db.prepare('SELECT id FROM users WHERE discord_id = ? AND id != ?').bind(String(me.id), u.id).first();
  if (other) { await riskEvent(db, u.id, 'discord', 'Discord account already used by #' + other.id); return back('used'); }
  const g = await guard(env, db, s, req, u, ip, country, 'discord');
  if (g) return back('blocked');
  try { await db.prepare('UPDATE users SET discord_id = ? WHERE id = ?').bind(String(me.id), u.id).run(); } catch (e) { return back('used'); }
  const c = await credit(db, s, { userId: u.id, kind: 'bonus', amount: s.discord_reward_cents, source: 'discord', extId: 'd:' + me.id, label: 'Joined the Cashmint Discord' });
  return back(c.dup ? 'used' : 'ok');
}
const googleOn = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const redirectTo = (loc, cookies = []) => { const h = new Headers({ location: loc, 'cache-control': 'no-store' }); cookies.forEach((c) => h.append('set-cookie', c)); return new Response(null, { status: 302, headers: h }); };
const oauthCookie = (v, maxAge) => `cm_o=${v}; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
function b64urlJSON(part) { const b = part.replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0)))); }
async function googleStart(env, req) {
  const url = new URL(req.url);
  if (!googleOn(env)) return redirectTo('/?auth_error=' + encodeURIComponent('Google sign-in is not set up yet.') + '#login');
  const state = rand(16), ref = clip(url.searchParams.get('ref'), 20).toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: url.origin + '/api/auth/google/callback', response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
  return redirectTo('https://accounts.google.com/o/oauth2/v2/auth?' + q, [oauthCookie(state + '.' + ref, 600)]);
}
async function googleCallback(env, db, req, ip, country) {
  const url = new URL(req.url), clear = oauthCookie('', 0);
  const bad = (m) => redirectTo('/?auth_error=' + encodeURIComponent(m) + '#login', [clear]);
  if (!googleOn(env)) return bad('Google sign-in is not set up yet.');
  if (url.searchParams.get('error')) return bad('Google sign-in was cancelled.');
  const [state, ref = ''] = String(cookies(req).cm_o || '').split('.');
  if (!state || !safeEq(state, url.searchParams.get('state') || '')) return bad('That sign-in link expired. Please try again.');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: url.origin + '/api/auth/google/callback', grant_type: 'authorization_code' }) });
  const tok = await r.json().catch(() => ({}));
  if (!r.ok || !tok.id_token) return bad('Google sign-in failed. Please try again.');
  // The token came straight from Google over TLS in exchange for our secret, so its claims can be read directly.
  let c; try { c = b64urlJSON(tok.id_token.split('.')[1]); } catch (e) { return bad('Google sign-in failed. Please try again.'); }
  if (c.aud !== env.GOOGLE_CLIENT_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(c.iss) || c.exp * 1000 < now() || !c.sub) return bad('Google sign-in failed. Please try again.');
  if (!c.email || !(c.email_verified === true || c.email_verified === 'true')) return bad('Your Google account needs a verified email address.');
  const s = await settings(db), email = String(c.email).toLowerCase(), sub = String(c.sub);
  const existing = await db.prepare('SELECT 1 FROM users WHERE google_sub = ? OR email = ?').bind(sub, email).first();
  if (!existing && s.block_disposable && disposable(email)) return bad('Please use a permanent email address.');
  let u = await db.prepare('SELECT * FROM users WHERE google_sub = ?').bind(sub).first();
  if (!u) {
    u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    if (u) await db.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(sub, u.id).run();
  }
  if (!u) {
    if (!isAdmin(env, { email }) && (await signupLimited(db, s, ip))) return bad('An account was already created from this network recently. Only one account per person is allowed. If someone in your home already uses Cashmint, contact support.');
    if (s.one_per_device && !isAdmin(env, { email }) && (await deviceTaken(env, db, deviceOf(req)))) return bad(DEVICE_MSG);
    const inv = await inviteFor(env, db, s, ref, email);
    if (!inv.ok) return bad(inv.error);
    const referrer = inv.referrerId ? { id: inv.referrerId } : null;
    const name = clip(c.name || c.given_name || email.split('@')[0], 60);
    const id = await createUser(db, s, { name: name.length >= 2 ? name : 'Member', email, pass: '', salt: rand(16), referrerId: referrer && referrer.id, ip, country, googleSub: sub });
    await useInvite(db, id, inv);
    u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  }
  if (u.banned) return bad('This account has been suspended. Contact support.');
  await db.prepare('UPDATE users SET last_ip = ? WHERE id = ?').bind(ip, u.id).run();
  await recordLogin(db, req, u.id, ip, country, 'google');
  await linkCheck(env, db, u.id);
  const t = await newSession(db, u.id);
  return redirectTo('/#earn', [clear, sessCookie(t, 30 * 86400)]);
}

/* ---------- postbacks from offer walls ---------- */
async function postback(env, db, req, slug, ip) {
  const url = new URL(req.url);
  const p = Object.fromEntries(url.searchParams);
  let bodyText = '';
  if (req.method === 'POST') {
    const ct = req.headers.get('content-type') || '';
    try {
      bodyText = await req.text();
      if (ct.includes('json') || /^\s*\{/.test(bodyText)) {
        const j = JSON.parse(bodyText);
        // Accept flat fields, or fields nested one level down (e.g. {"data": {...}} or {"conversion": {...}}).
        for (const [k, v] of Object.entries(j)) { if (v && typeof v === 'object' && !Array.isArray(v)) { for (const [k2, v2] of Object.entries(v)) if (typeof v2 !== 'object' && k2 !== 'secret' && !(k2 in j)) p[k2] = v2; } else if (k !== 'secret') p[k] = v; } // the message body wins over the URL
      } else if (ct.includes('form') || bodyText.includes('=')) { for (const [k, v] of new URLSearchParams(bodyText)) if (k !== 'secret') p[k] = v; }
    } catch (e) {}
  }
  // Skip unfilled placeholders like {USER_ID} or [REWARD] left in the postback URL.
  const pick = (...k) => { for (const x of k) { const v = p[x]; if (v !== undefined && v !== null && v !== '' && !/^[{\[%].*[}\]%]$/.test(String(v).trim())) return String(v); } return ''; };
  const log = async (result) => { await db.prepare('INSERT INTO postbacks(wall, ip, query, result, created_at) VALUES(?,?,?,?,?)').bind(slug, ip, clip(req.method + ' ' + url.search.replace(/secret=[^&]*/, 'secret=***') + (bodyText ? ' | body: ' + bodyText.replace(/("?(secret|signature|sig|hash|key|token)"?\s*[:=]\s*"?)[^",&]*/gi, '$1***') : ''), 1500), result, now()).run(); };
  const wall = await db.prepare('SELECT * FROM walls WHERE slug = ?').bind(slug).first();
  if (!wall) { await log('unknown wall'); return new Response('unknown wall', { status: 404 }); }
  if (!safeEq(pick('secret', 'key', 'token'), wall.secret)) { await log('bad secret'); return new Response('forbidden', { status: 403 }); }
  if (wall.ips && !ipMatch(ip, wall.ips)) { await log('blocked: ip ' + ip + ' not on the allowed list'); return new Response('forbidden', { status: 403 }); }
  if (wall.sign_secret) {
    let sigH = '', tsH = '';
    req.headers.forEach((v, k) => { if (/-signature$/i.test(k) || k === 'signature') sigH = v; if (/-timestamp$/i.test(k)) tsH = v; });
    if (!sigH || !(await sigOk(wall.sign_secret, tsH ? tsH + '.' + bodyText : bodyText, sigH))) { await log('bad signature'); return new Response('bad signature', { status: 401 }); }
  }
  const uid = parseInt(pick('uid', 'user_id', 'userId', 'userid', 'user', 'subid', 'sub_id', 'sub1', 's1', 'external_user_id', 'externalUserId', 'player_id', 'member_id'), 10);
  let txid = pick('tx', 'transaction_id', 'transactionId', 'trans_id', 'txid', 'tid', 'oid');
  if (!txid) {
    // One conversion can pay out in several steps, so the step is part of the reward's identity.
    const base = pick('completion_id', 'conversion_id', 'conversionId'), step = pick('step_id', 'stepId', 'goal_id');
    txid = base ? base + (step ? ':' + step : '') : pick('event_id', 'id', 'click_id');
  }
  const amt = parseFloat(pick('amount', 'reward', 'reward_amount', 'rewardAmount', 'user_reward', 'payout_cents', 'completion_payout_cents', 'payout', 'points', 'currency_amount', 'value', 'coins'));
  const status = pick('status', 'state', 'event', 'type').toLowerCase();
  const stepTitle = pick('step_title');
  const offer = clip((pick('offer', 'offer_name', 'offerName', 'offer_title', 'campaign_name', 'name', 'campaign', 'title') || wall.name) + (stepTitle ? ' · ' + stepTitle : ''), 100);
  if (!uid || !txid || !Number.isFinite(amt)) { await log('missing uid, tx or amount'); return new Response('missing fields', { status: 400 }); }
  const user = await db.prepare('SELECT id, banned FROM users WHERE id = ?').bind(uid).first();
  if (!user) { await log('unknown user ' + uid); return new Response('unknown user', { status: 404 }); }
  const s = await settings(db);
  if (/^(pending|created|started|click|clicked|hold|on_hold)$/.test(status) || /\.(pending|created|clicked)$/.test(status)) { await log('ignored: status ' + status); return new Response('1'); }
  if (REVERSE.has(status) || /reject|revers|chargeback|cancel|refund|declin/.test(status) || amt < 0) {
    const ok = await reverse(db, 'wall:' + slug, txid);
    await log(ok ? 'reversed' : 'reverse: nothing to reverse');
    await reverseBoost(db, slug, txid);
    if (ok) await reviewUser(env, db, await settings(db), uid, 'reverse');
    return new Response('1');
  }
  const cents = Math.round(amt * wall.usd_per_unit * 100);
  if (cents <= 0) { await log('zero amount'); return new Response('1'); }
  const r = await credit(db, s, { userId: uid, kind: 'offer', amount: cents, source: 'wall:' + slug, extId: txid, label: wall.name + ': ' + offer, hold: s.hold_hours * 36e5, offerRef: pick('offer_id', 'offerId', 'campaign_id', 'campaignId') });
  await log(r.dup ? 'duplicate' : 'credited ' + cents + 'c' + (r.status === 'pending' ? ' (pending)' : ''));
  if (!r.dup && !r.skipped) await payBoost(db, s, { userId: uid, slug, txid, cents, label: wall.name + ': ' + offer, hold: s.hold_hours * 36e5 });
  if (!r.dup && !r.skipped && cents > 0) await postOffer(db, uid, cents, wall.name, offer);
  if (!r.dup) {
    const clicked = await db.prepare('SELECT 1 FROM clicks WHERE user_id = ? AND wall = ? AND created_at > ? LIMIT 1').bind(uid, slug, now() - 30 * DAY).first();
    if (!clicked) await riskEvent(db, uid, 'no_click', 'Reward from ' + wall.name + ' without opening it on Cashmint in the last 30 days (' + usd(cents) + ')');
    await reviewUser(env, db, s, uid, 'credit');
  }
  return new Response('1');
}

/* ---------- monthly early release budget per member ---------- */
const monthStartUTC = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const monthEndUTC = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
// Early release access: 1 = always allowed (even when turned off for everyone), -1 = never, 0 = follows the site setting.
async function releaseAllowed(db, s, userId) {
  const r = await db.prepare('SELECT release_access FROM users WHERE id = ?').bind(userId).first();
  const a = (r && r.release_access) || 0;
  return a === 1 || (a === 0 && !!s.release_on);
}
async function releaseUsage(db, s, userId) {
  const used = (await db.prepare("SELECT COALESCE(SUM(t.amount),0) AS n FROM release_requests r JOIN tx t ON t.id = r.tx_id WHERE r.user_id = ? AND r.status = 'approved' AND r.updated_at >= ?").bind(userId, monthStartUTC()).first()).n;
  const pending = (await db.prepare("SELECT COALESCE(SUM(t.amount),0) AS n FROM release_requests r JOIN tx t ON t.id = r.tx_id WHERE r.user_id = ? AND r.status = 'requested'").bind(userId).first()).n;
  const budget = s.release_budget_cents;
  return { on: await releaseAllowed(db, s, userId), budget, used, pending, left: budget > 0 ? Math.max(0, budget - used - pending) : null, resets_at: monthEndUTC() };
}
const resetDay = () => new Date(monthEndUTC()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/* ---------- rate boosts (real extra rewards, paid from the site's share, with an optional budget cap) ---------- */
const activeBoosts = async (db) => (await db.prepare('SELECT id, wall, pct, ends_at, budget, spent, label_only, hide_src FROM boosts WHERE stopped = 0 AND ends_at > ? AND (label_only = 1 OR budget = 0 OR spent < budget) ORDER BY label_only, pct DESC').bind(now()).all()).results || [];
const realBoosts = (list) => list.filter((b) => !b.label_only);
const boostFor = (list, slug) => list.find((b) => b.wall === slug || b.wall === '') || null; // list is sorted by pct, so this is the biggest boost that applies
async function payBoost(db, s, { userId, slug, txid, cents, label, hold }) {
  const b = boostFor(realBoosts(await activeBoosts(db)), slug);
  if (!b) return 0;
  let extra = Math.round(cents * b.pct / 100);
  if (b.budget > 0) extra = Math.min(extra, b.budget - b.spent);
  if (extra <= 0) return 0;
  const r = await credit(db, s, { userId, kind: 'bonus', amount: extra, source: 'boost', extId: slug + ':' + txid, label: 'Boost +' + b.pct + '%: ' + label, hold, offerRef: 'boost:' + b.id });
  if (r.dup || r.skipped) return 0;
  await db.prepare('UPDATE boosts SET spent = spent + ? WHERE id = ?').bind(extra, b.id).run();
  return extra;
}
async function reverseBoost(db, slug, txid) {
  const t = await db.prepare("SELECT amount, status, offer_ref FROM tx WHERE source = 'boost' AND ext_id = ?").bind(slug + ':' + txid).first();
  if (!t || t.status === 'reversed') return;
  if (await reverse(db, 'boost', slug + ':' + txid)) { const id = +String(t.offer_ref || '').split(':')[1]; if (id) await db.prepare('UPDATE boosts SET spent = MAX(0, spent - ?) WHERE id = ?').bind(t.amount, id).run(); }
}

/* ---------- automatic crypto payment detection ---------- */
// Watches the blockchain for payments you send to members' crypto addresses and marks matching cash outs as paid.
const CRYPTO = ['btc', 'ltc', 'eth', 'usdt', 'sol'];
const TX_LINK = { btc: 'https://mempool.space/tx/', ltc: 'https://litecoinspace.org/tx/', eth: 'https://etherscan.io/tx/', usdt: 'https://etherscan.io/tx/', sol: 'https://solscan.io/tx/' };
const USDT_ERC20 = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
async function getJSON(url, opt = {}) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
  try { const r = await fetch(url, { ...opt, signal: ctl.signal, headers: { accept: 'application/json', 'user-agent': 'Cashmint payout watcher', ...(opt.headers || {}) } }); if (!r.ok) throw new Error(new URL(url).host + ' HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
function chainHosts(env) {
  const b = env.CHAIN_API_BASE; // only used by tests
  return b ? { btc: b + '/btc', ltc: b + '/ltc', blockscout: b + '/eth', sol: b + '/sol', price: b + '/price' }
    : { btc: 'https://mempool.space', ltc: 'https://litecoinspace.org', blockscout: 'https://eth.blockscout.com', sol: 'https://api.mainnet-beta.solana.com', price: 'https://api.coingecko.com' };
}
// Incoming payments to an address: [{ hash, from: [addresses], amount (coin units), time (ms) }]
async function incoming(env, method, addr, solRpc) {
  const H = chainHosts(env);
  if (method === 'btc' || method === 'ltc') {
    const txs = await getJSON(H[method] + '/api/address/' + addr + '/txs');
    return txs.map((t) => ({ hash: t.txid, from: (t.vin || []).map((v) => v.prevout && v.prevout.scriptpubkey_address).filter(Boolean), amount: (t.vout || []).filter((o) => o.scriptpubkey_address === addr).reduce((x, o) => x + o.value, 0) / 1e8, time: t.status && t.status.block_time ? t.status.block_time * 1000 : now() })).filter((x) => x.amount > 0);
  }
  if (method === 'eth') {
    const j = await getJSON(H.blockscout + '/api/v2/addresses/' + addr + '/transactions?filter=to');
    return (j.items || []).filter((t) => t.to && String(t.to.hash).toLowerCase() === addr.toLowerCase() && t.status !== 'error' && t.result !== 'error').map((t) => ({ hash: t.hash, from: [String(t.from && t.from.hash || '').toLowerCase()], amount: Number(t.value) / 1e18, time: Date.parse(t.timestamp) || now() }));
  }
  if (method === 'usdt') {
    const j = await getJSON(H.blockscout + '/api/v2/addresses/' + addr + '/token-transfers?type=ERC-20&filter=to&token=' + USDT_ERC20);
    return (j.items || []).filter((t) => t.to && String(t.to.hash).toLowerCase() === addr.toLowerCase()).map((t) => ({ hash: t.transaction_hash || t.tx_hash, from: [String(t.from && t.from.hash || '').toLowerCase()], amount: Number(t.total && t.total.value || 0) / 10 ** Number(t.total && t.total.decimals || 6), time: Date.parse(t.timestamp) || now() }));
  }
  if (method === 'sol') {
    // Public Solana RPCs often refuse or rate-limit cloud servers, so try several (your own RPC from Admin first).
    const hosts = env.CHAIN_API_BASE ? [H.sol] : [...new Set([solRpc, 'https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com', 'https://solana.drpc.org'].filter(Boolean))];
    let good = null;
    const rpc = async (m, params) => {
      const order = good ? [good, ...hosts.filter((x) => x !== good)] : hosts;
      let last = null;
      for (const h of order) {
        try {
          const j = await getJSON(h, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params }) });
          if (j && j.error) throw new Error(new URL(h).host + ': ' + String(j.error.message || 'RPC error').slice(0, 80));
          good = h; return j;
        } catch (e) { last = e; }
      }
      throw last || new Error('Solana RPC unreachable');
    };
    const sigs = ((await rpc('getSignaturesForAddress', [addr, { limit: 5 }])).result || []).filter((x) => !x.err);
    const out = [];
    for (const sg of sigs) {
      const t = (await rpc('getTransaction', [sg.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }])).result;
      if (!t || !t.meta || t.meta.err) continue;
      const keys = t.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
      const i = keys.indexOf(addr);
      if (i < 0) continue;
      const amt = (t.meta.postBalances[i] - t.meta.preBalances[i]) / 1e9;
      if (amt > 0) out.push({ hash: sg.signature, from: [keys[0]], amount: amt, time: (t.blockTime || sg.blockTime || 0) * 1000 || now() });
    }
    return out;
  }
  return [];
}
async function cryptoPrices(env) {
  const out = { usdt: 1 }, errs = [];
  try {
    const j = await getJSON(chainHosts(env).price + '/api/v3/simple/price?ids=bitcoin,litecoin,ethereum,solana&vs_currencies=usd');
    Object.assign(out, { btc: j.bitcoin && j.bitcoin.usd, ltc: j.litecoin && j.litecoin.usd, eth: j.ethereum && j.ethereum.usd, sol: j.solana && j.solana.usd });
  } catch (e) { errs.push(e.message); }
  if (env.CHAIN_API_BASE) { if (!out.sol && errs.length) throw new Error(errs[0]); return out; }
  // Backups when CoinGecko refuses the request.
  if (!out.btc || !out.ltc || !out.eth || !out.sol) {
    try {
      const j = await getJSON('https://min-api.cryptocompare.com/data/pricemulti?fsyms=BTC,LTC,ETH,SOL&tsyms=USD');
      for (const [k, sym] of [['btc', 'BTC'], ['ltc', 'LTC'], ['eth', 'ETH'], ['sol', 'SOL']]) if (!out[k] && j[sym] && j[sym].USD) out[k] = j[sym].USD;
    } catch (e) { errs.push(e.message); }
  }
  for (const [k, sym] of [['btc', 'BTC'], ['ltc', 'LTC'], ['eth', 'ETH'], ['sol', 'SOL']]) {
    if (out[k]) continue;
    try { const j = await getJSON('https://api.coinbase.com/v2/prices/' + sym + '-USD/spot'); const v = Number(j && j.data && j.data.amount); if (v > 0) out[k] = v; } catch (e) { errs.push(e.message); }
  }
  if (!out.btc && !out.eth && !out.sol) throw new Error('prices unavailable: ' + errs.slice(0, 2).join('; '));
  return out;
}
// Posts each paid cash out to a Discord channel (Admin -> Settings -> Payout feed webhook).
const WEBHOOK_RE = /^https:\/\/((ptb|canary)\.)?(discord\.com|discordapp\.com)\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,120}$/;
const mdSafe = (t) => String(t || '').replace(/[\\*_`~|>\[\]()#@<]/g, (m) => '\\' + m).replace(/\s+/g, ' ').trim();
async function hookWho(db, userId) {
  const u = await db.prepare('SELECT name, username, country FROM users WHERE id = ?').bind(userId).first();
  const base = String(u ? (u.username || String(u.name || '').split(/\s+/)[0]) : 'member').replace(/[^\p{L}\p{N}]/gu, '') || 'member';
  const masked = base.length < 2 ? base + '\\*'.repeat(10) : base[0] + '\\*'.repeat(10) + base[base.length - 1];
  const cc = String((u && u.country) || '').toUpperCase();
  const flag = /^[A-Z]{2}$/.test(cc) && cc !== 'XX' && cc !== 'T1' ? String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65)) : '🌍';
  return flag + ' ' + masked;
}
async function sendHook(url, content) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'CashMint', avatar_url: 'https://cashmint.me/discord-avatar.png', content: content.slice(0, 1900), allowed_mentions: { parse: [] } }), signal: ctl.signal });
    return r.ok ? { ok: true } : { ok: false, error: 'Discord said HTTP ' + r.status };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 100) }; } finally { clearTimeout(t); }
}
// Posts each paid cash out to a Discord channel: "💵 Cashmint paid 🇺🇸 r**********0 $35.20 via Solana (SOL)."
// Releases a held offer reward now (credits the balance like a normal approval).
async function releaseTx(db, s, t, note) {
  const up = await db.prepare("UPDATE tx SET status = 'approved' WHERE id = ? AND status = 'pending'").bind(t.id).run();
  if (!(up.meta && up.meta.changes)) return false;
  await applyApproved(db, s, t);
  await db.prepare("UPDATE release_requests SET status = 'approved', admin_note = ?, updated_at = ? WHERE tx_id = ? AND status = 'requested'").bind(note, now(), t.id).run();
  return true;
}
// Records money the owner sent a member outside Cashmint as a paid cash out: takes it off their balance,
// shows in their history and the admin Paid list, counts in the paid totals, and posts to the payout feed.
async function manualPayout(env, db, s, userId, amount, method, dest, note, offerTx) {
  if (!METHODS[method]) return 'Pick how you sent it.';
  if (!Number.isInteger(amount) || amount <= 0) return 'Enter the amount you sent.';
  const r = await db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').bind(amount, userId, amount).run();
  if (!r.meta || !r.meta.changes) return 'Their balance is lower than that amount.';
  const crypto = CRYPTO.includes(method);
  if (!dest && crypto) dest = ((await db.prepare("SELECT dest FROM cashouts WHERE user_id = ? AND method = ? AND dest != '' ORDER BY id DESC LIMIT 1").bind(userId, method).first()) || {}).dest || '';
  const hash = crypto ? (note.match(/\b(0x[a-fA-F0-9]{64}|[a-fA-F0-9]{64}|[1-9A-HJ-NP-Za-km-z]{80,90})\b/) || [])[0] || null : null;
  // Without a wallet address there is nothing to look up on the blockchain, so skip the automatic search.
  const look = crypto && !hash && dest && s.auto_detect;
  const c = await db.prepare("INSERT INTO cashouts(user_id, method, dest, amount, status, note, tx_hash, feed_pending, approved_by, created_at, updated_at, ip, country, offer_tx) VALUES(?,?,?,?,'paid',?,?,?,?,?,?,'','',?) RETURNING *").bind(userId, method, dest || 'Sent manually', amount, note || 'Sent manually', hash || (look ? null : ''), look ? 1 : 0, 0, now(), now(), offerTx || null).first();
  const mn = METHODS[method].n;
  await db.prepare("INSERT INTO tx(user_id, kind, amount, status, source, ext_id, label, created_at) VALUES(?, 'cashout', ?, 'approved', 'cashout', ?, ?, ?)").bind(userId, -amount, 'c:' + c.id, 'Cash out · ' + mn + ' (sent manually)', now()).run();
  await notify(db, userId, 'cashout_paid', 'Cash out sent: ' + usd(amount), 'We sent you ' + usd(amount) + ' by ' + mn + '.' + (hash ? ' Tap to see the transaction.' : ''));
  if (!look) await postPayout(db, c, hash);
  return null;
}
async function postPayout(db, c, txHash, test) {
  try {
    const s = await settings(db);
    if (!WEBHOOK_RE.test(s.payout_webhook || '')) return { ok: false, error: 'No webhook saved' };
    const MN = { btc: 'Bitcoin (BTC)', ltc: 'Litecoin (LTC)', eth: 'Ethereum (ETH)', usdt: 'Tether (USDT) on Ethereum', sol: 'Solana (SOL)' };
    const mn = MN[c.method] || (METHODS[c.method] ? METHODS[c.method].n : c.method);
    const link = txHash && TX_LINK[c.method] ? TX_LINK[c.method] + encodeURIComponent(txHash) : '';
    return await sendHook(s.payout_webhook, (test ? '(test) ' : '') + '💵 Cashmint paid ' + (await hookWho(db, c.user_id)) + ' ' + usd(c.amount) + ' via ' + (link ? '[' + mn + '](<' + link + '>)' : mn) + '.');
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 100) }; }
}
// Posts each tracked offer to a Discord channel: "🎯 🇺🇸 r**********0 earned $5.20 from Monopoly Go on Torox."
async function postOffer(db, userId, cents, wallName, offer, test) {
  try {
    const s = await settings(db);
    if (!WEBHOOK_RE.test(s.offers_webhook || '')) return { ok: false, error: 'No webhook saved' };
    if (!test && cents < (s.offers_min_cents || 0)) return { ok: true, skipped: true };
    const off = mdSafe(offer).slice(0, 80), wn = mdSafe(wallName).slice(0, 40);
    return await sendHook(s.offers_webhook, (test ? '(test) ' : '') + '🎯 ' + (await hookWho(db, userId)) + ' earned ' + usd(cents) + (off && off !== wn ? ' from **' + off + '**' : '') + ' on ' + wn + '.');
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 100) }; }
}
async function markPaid(db, c, note, txHash, auto) {
  await db.batch([db.prepare("UPDATE cashouts SET status = 'paid', note = ?, tx_hash = ?, auto_paid = ?, updated_at = ? WHERE id = ? AND status IN ('requested','approved')").bind(note, txHash || null, auto ? 1 : 0, now(), c.id), db.prepare("UPDATE tx SET status = 'approved' WHERE source = 'cashout' AND ext_id = ?").bind('c:' + c.id)]);
  const mn = METHODS[c.method] ? METHODS[c.method].n : c.method;
  await notify(db, c.user_id, 'cashout_paid', 'Cash out sent: ' + usd(c.amount), 'Your ' + mn + ' cash out was paid.' + (txHash ? ' Tap to see the transaction.' : note ? ' Reference: ' + note : ''));
  await postPayout(db, c, txHash);
}
// Finds the blockchain payment for a cash out. manual = the owner already marked it paid (no sending-address filter).
async function findPayment(env, db, s, c, price, manual) {
  const list = await incoming(env, c.method, c.dest, s.sol_rpc_url);
  const tol = Math.max(1, Math.min(50, s.detect_tol_pct)) / 100;
  const want = c.amount / 100, sender = manual ? '' : c.method === 'sol' ? s.payout_from_sol : (c.method === 'eth' || c.method === 'usdt') ? String(s.payout_from_eth || '').toLowerCase() : '';
  let why = list.length ? '' : 'no incoming payment found yet';
  for (const t of list.sort((a, b) => a.time - b.time)) {
    if (!t.hash || t.time < c.created_at - 5 * 60e3) { why = why || 'only payments from before the request'; continue; }
    if (sender && !t.from.includes(sender)) { why = 'a payment came from a different address than your sending address in Settings'; continue; }
    const got = t.amount * price;
    if (Math.abs(got - want) / want > tol) { why = 'a payment of about $' + got.toFixed(2) + ' did not match $' + want.toFixed(2) + ' (allowed difference ' + Math.round(tol * 100) + '%)'; continue; }
    if (await db.prepare('SELECT 1 FROM cashouts WHERE tx_hash = ? AND id != ?').bind(t.hash, c.id).first()) { why = 'that payment was already used for another cash out'; continue; }
    return { hash: t.hash };
  }
  return { why };
}
// Cash outs the owner marked paid by hand without a transaction ID: look the payment up, then post to the Discord feed.
async function fillManualHashes(env, db, s, prices, res) {
  const rows = (await db.prepare("SELECT * FROM cashouts WHERE status = 'paid' AND tx_hash IS NULL AND method IN ('btc','ltc','eth','usdt','sol') AND auto_paid = 0 AND updated_at > ? ORDER BY updated_at DESC LIMIT 10").bind(now() - DAY).all()).results || [];
  for (const c of rows) {
    const price = prices && prices[c.method];
    let hash = null;
    if (price) { try { hash = (await findPayment(env, db, s, c, price, true)).hash || null; } catch (e) { res.errors.push(c.method + ' #' + c.id + ': ' + e.message); } }
    if (hash) {
      await db.prepare('UPDATE cashouts SET tx_hash = ? WHERE id = ? AND tx_hash IS NULL').bind(hash, c.id).run();
      res.linked = (res.linked || 0) + 1;
    }
    if (c.feed_pending && (hash || now() - c.updated_at > 30 * 60e3)) {
      await db.prepare('UPDATE cashouts SET feed_pending = 0 WHERE id = ?').bind(c.id).run();
      await postPayout(db, c, hash);
    }
  }
}
export async function checkPayouts(env, db) {
  const s = await settings(db), res = { checked: 0, paid: 0, errors: [], notes: [] };
  if (!s.auto_detect) return res;
  const rows = (await db.prepare("SELECT * FROM cashouts WHERE status IN ('requested','approved') AND method IN ('btc','ltc','eth','usdt','sol') AND created_at > ? ORDER BY updated_at, id LIMIT 15").bind(now() - 21 * DAY).all()).results || [];
  const manual = await db.prepare("SELECT 1 FROM cashouts WHERE status = 'paid' AND tx_hash IS NULL AND method IN ('btc','ltc','eth','usdt','sol') AND auto_paid = 0 AND updated_at > ? LIMIT 1").bind(now() - DAY).first();
  let prices = null;
  if (rows.length || manual) { try { prices = await cryptoPrices(env); } catch (e) { res.errors.push('prices: ' + e.message); } }
  for (const c of rows) {
    res.checked++;
    const price = prices && prices[c.method];
    if (!price) { res.errors.push('no ' + c.method.toUpperCase() + ' price'); continue; }
    await db.prepare('UPDATE cashouts SET updated_at = ? WHERE id = ?').bind(now(), c.id).run(); // rotate so every request gets checked
    let f;
    try { f = await findPayment(env, db, s, c, price, false); } catch (e) { res.errors.push(c.method + ' #' + c.id + ': ' + e.message); continue; }
    if (f.hash) { await markPaid(db, c, 'Blockchain tx ' + f.hash, f.hash, true); res.paid++; }
    else if (f.why) res.notes.push('#' + c.id + ': ' + f.why);
  }
  if (manual) await fillManualHashes(env, db, s, prices, res);
  await db.prepare("INSERT INTO settings(k, v) VALUES('pd_last', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ at: now(), ...res, errors: res.errors.slice(0, 5), notes: res.notes.slice(0, 5) })).run();
  return res;
}
export async function scheduled(env) {
  if (!env.DB) return;
  await ensureSchema(env.DB);
  await checkPayouts(env, env.DB);
}

/* ---------- coin flip ---------- */
// Provably fair: the seed's SHA-256 is shown when the flip is created; result = first byte of SHA-256(seed:id), even = red.
const sha256hex = async (t) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))));
async function flipResult(seed, id) { const h = await sha256hex(seed + ':' + id); return parseInt(h.slice(0, 2), 16) % 2 === 0 ? 'red' : 'green'; }
async function flipMove(db, userId, amount, flipId, label, ext) {
  // Coin flip money moves in and out of the balance without counting toward lifetime earnings.
  await db.prepare("INSERT INTO tx(user_id, kind, amount, status, source, ext_id, label, created_at) VALUES(?, 'flip', ?, 'approved', 'flip', ?, ?, ?)").bind(userId, amount, ext + ':' + flipId + ':' + userId, label, now()).run();
}
async function flipDebit(db, userId, amount, flipId, label, ext) {
  const r = await db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').bind(amount, userId, amount).run();
  if (!r.meta || !r.meta.changes) return false;
  await flipMove(db, userId, -amount, flipId, label, ext);
  return true;
}
async function flipPay(db, userId, amount, flipId, label) {
  await db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').bind(amount, userId).run();
  await flipMove(db, userId, amount, flipId, label, 'win');
}
// Net amount a member has won from the bot in the last 24 hours (losses count against it).
async function botNet(db, userId) {
  const r = await db.prepare("SELECT COALESCE(SUM(CASE WHEN winner_id = creator_id THEN amount ELSE -amount END), 0) AS n FROM flips WHERE creator_id = ? AND bot = 1 AND status = 'done' AND done_at > ?").bind(userId, now() - DAY).first();
  return (r && r.n) || 0;
}
async function flipView(db, f, meId) {
  const who = async (id) => { if (!id) return null; const u = await db.prepare('SELECT id, name, username, avatar_v FROM users WHERE id = ?').bind(id).first(); return u ? { uid: u.id, n: pubName(u), av: u.avatar_v } : null; };
  return { id: f.id, amount: f.amount, side: f.side, status: f.status, bot: !!f.bot, result: f.result, seed_hash: f.seed_hash, seed: f.status === 'done' ? f.seed : undefined, created_at: f.created_at, done_at: f.done_at,
    creator: await who(f.creator_id), opponent: f.bot ? { bot: true, n: 'Mint Bot' } : await who(f.opponent_id), winner: f.winner_id === 0 ? 'bot' : f.winner_id || null, mine: f.creator_id === meId || f.opponent_id === meId, won: f.status === 'done' ? f.winner_id === meId : undefined };
}

/* ---------- router ---------- */
let ADMIN_LIST = null;
export async function onRequest({ request, env, params }) {
  const db = env.DB;
  ADMIN_LIST = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (!db) return fail('The database is not connected yet. In Cloudflare, add a D1 binding named DB to this Pages project, then redeploy.', 503);
  try {
    await ensureSchema(db);
    const path = '/' + [].concat(params.path || []).join('/');
    const M = request.method;
    const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || '';
    const country = (request.cf && request.cf.country) || '';

    if (path.startsWith('/postback/')) return await postback(env, db, request, path.split('/')[2] || '', ip);
    if (path === '/auth/google' && M === 'GET') return await googleStart(env, request);
    if (path === '/auth/google/callback' && M === 'GET') return await googleCallback(env, db, request, ip, country);
    if (path === '/discord/start' && M === 'GET') return await discordStart(env, db, request);
    if (path === '/discord/callback' && M === 'GET') return await discordCallback(env, db, request, ip, country);

    // Mutating calls must be JSON: blocks cross-site form posts.
    let body = {};
    if (M !== 'GET' && M !== 'HEAD') {
      if (!(request.headers.get('content-type') || '').includes('application/json')) return fail('Expected JSON', 415);
      try { body = await request.json(); } catch (e) { return fail('Invalid JSON'); }
    }
    const s = await settings(db);

    /* public */
    if (path === '/config' && M === 'GET') {
      const walls = (await db.prepare('SELECT id, slug, name, kind, color, logo_v, is_new, locked FROM walls WHERE enabled = 1 ORDER BY locked, sort, id').all()).results || [];
      return json({ hold_hours: s.hold_hours, google: googleOn(env), turnstile: env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? env.TURNSTILE_SITE_KEY : '', min_cashout: s.min_cashout, ref_pct: +s.ref_pct1 || 0, ref_tiers: refTiers(s), daily_bonus: s.daily_bonus, signup_bonus: s.signup_bonus, ref_signup_bonus: s.ref_signup_bonus, methods: methodList(s), invite_only: !!s.invite_only, member_invites: s.member_invites, flip_on: !!s.flip_on, discord: s.discord_url || '', discord_task: discordOn(env, s) ? s.discord_reward_cents : 0, boosts: (await activeBoosts(db)).map((b) => ({ wall: b.wall, pct: b.pct, ends_at: b.ends_at, partner: !!b.label_only && !b.hide_src })), ann: s.ann_on && (s.ann_title || s.ann_text) ? { title: s.ann_title, text: s.ann_text, link: s.ann_link, label: s.ann_label, style: s.ann_style, pub: !!s.ann_public, v: s.ann_v } : null, walls });
    }
    if (/^\/avatar\/\d+$/.test(path) && M === 'GET') {
      const a = await db.prepare('SELECT a.mime, a.data FROM avatars a JOIN users u ON u.id = a.user_id WHERE a.user_id = ? AND u.banned = 0').bind(+path.split('/')[2]).first();
      if (!a) return new Response('not found', { status: 404 });
      return new Response(Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)), { headers: { 'content-type': a.mime, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
    }
    if (/^\/wall-logo\/\d+$/.test(path) && M === 'GET') {
      const l = await db.prepare('SELECT mime, data FROM wall_logos WHERE wall_id = ?').bind(+path.split('/')[2]).first();
      if (!l) return new Response('not found', { status: 404 });
      return new Response(Uint8Array.from(atob(l.data), (c) => c.charCodeAt(0)), { headers: { 'content-type': l.mime, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
    }
    if (path === '/stats' && M === 'GET') {
      const r = await db.prepare("SELECT COALESCE(SUM(amount),0) AS t, COUNT(*) AS n FROM cashouts WHERE status = 'paid'").first();
      // Everything members have ever earned: offers, referral commissions and bonuses, confirmed or still pending.
      const e = await db.prepare("SELECT COALESCE(SUM(t.amount),0) AS t, COALESCE(SUM(CASE WHEN t.status = 'pending' THEN t.amount ELSE 0 END),0) AS p FROM tx t JOIN users u ON u.id = t.user_id WHERE t.kind IN ('offer','referral','bonus') AND t.status IN ('approved','pending') AND t.amount > 0 AND u.banned = 0").first();
      return new Response(JSON.stringify({ paid_total: r.t || 0, paid_n: r.n || 0, earned_month: e.t || 0, earned_month_pending: e.p || 0 }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (path === '/live' && M === 'GET') {
      const rows = (await db.prepare("SELECT t.amount, t.kind, t.label, t.status, t.created_at, t.source, t.offer_ref, u.id AS uid, u.name, u.username, u.avatar_v FROM tx t JOIN users u ON u.id = t.user_id WHERE t.status IN ('approved','pending') AND t.kind IN ('offer','referral') AND u.banned = 0 ORDER BY t.id DESC LIMIT 20").all()).results || [];
      const paid = (await db.prepare("SELECT c.amount, c.method, c.updated_at AS created_at, u.id AS uid, u.name, u.username, u.avatar_v FROM cashouts c JOIN users u ON u.id = c.user_id WHERE c.status = 'paid' AND u.banned = 0 ORDER BY c.updated_at DESC LIMIT 6").all()).results || [];
      // Offer pictures: match the reward to the wall's offer feed by offer ID, or by title for older rewards.
      const wallRows = (await db.prepare('SELECT w.id, w.slug, w.name, w.color, w.logo_v, c.body FROM walls w LEFT JOIN feed_cache c ON c.wall_id = w.id').all()).results || [];
      const wallBy = {};
      for (const w of wallRows) {
        const byId = {}, byTitle = {};
        for (const o of jparse(w.body || '[]', [])) if (o.img) { byId[o.id] = o.img; byTitle[String(o.t).toLowerCase()] = o.img; }
        wallBy[w.slug] = { name: w.name, color: w.color, logo: w.logo_v ? '/api/wall-logo/' + w.id + '?v=' + w.logo_v : '', byId, byTitle };
      }
      const pic = (r) => {
        const w = r.source && r.source.startsWith('wall:') ? wallBy[r.source.slice(5)] : null;
        if (!w) return {};
        const title = offerName(r.label).split(' · ')[0].toLowerCase();
        return { img: w.byId[r.offer_ref] || w.byTitle[title] || w.logo, wall: w.name, wc: w.color };
      };
      const feed = rows.map((r) => ({ uid: r.uid, av: r.avatar_v, n: pubName(r), amount: r.amount, label: r.kind === 'referral' ? 'referral bonus' : offerName(r.label).split(' · ')[0], at: r.created_at, pending: r.status === 'pending' ? 1 : 0, ...(r.kind === 'offer' ? pic(r) : {}) }))
        .concat(paid.map((r) => ({ uid: r.uid, av: r.avatar_v, n: pubName(r), amount: r.amount, label: 'cashed out · ' + (METHODS[r.method]?.n || r.method), at: r.created_at, out: 1 })))
        .sort((a, b) => b.at - a.at).slice(0, 20);
      return json({ feed });
    }

    /* auth */
    if (path === '/signup' && M === 'POST') {
      const name = clip(body.name, 60), email = clip(body.email, 120).toLowerCase(), pw = String(body.password || ''), ref = clip(body.ref, 20).toUpperCase();
      if (name.length < 2) return fail('Enter your name.');
      if (!EMAIL.test(email)) return fail('Enter a valid email address.');
      if (pw.length < 8 || !/\d/.test(pw) || pw.length > 200) return fail('Use at least 8 characters, including a number.');
      if (!body.terms) return fail('Please confirm you are 18+ and agree to the terms.');
      if (s.block_disposable && disposable(email)) return fail('Please use a permanent email address, not a temporary inbox.');
      if (!(await turnstileOk(env, body.turnstile, ip))) return fail('Please complete the security check and try again.');
      if (await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()) return fail('An account with this email already exists. Log in instead.');
      if (!isAdmin(env, { email }) && (await signupLimited(db, s, ip))) return fail('An account was already created from this network recently. Only one account per person is allowed. If someone in your home already uses Cashmint, contact support.', 429);
      if (s.one_per_device && !isAdmin(env, { email }) && (await deviceTaken(env, db, deviceOf(request)))) return fail(DEVICE_MSG, 409);
      const inv = await inviteFor(env, db, s, ref, email);
      if (!inv.ok) return fail(inv.error, s.invite_only ? 403 : 400);
      const salt = rand(16), pass = await hashPw(pw, salt);
      const u = { id: await createUser(db, s, { name, email, pass, salt, referrerId: inv.referrerId || null, ip, country }) };
      await useInvite(db, u.id, inv);
      await recordLogin(db, request, u.id, ip, country, 'signup');
      await linkCheck(env, db, u.id);
      const t = await newSession(db, u.id);
      const me = await db.prepare('SELECT * FROM users WHERE id = ?').bind(u.id).first();
      return json({ user: publicUser(env, me) }, 200, { 'set-cookie': sessCookie(t, 30 * 86400) });
    }
    if (path === '/login' && M === 'POST') {
      const email = clip(body.email, 120).toLowerCase(), pw = String(body.password || '');
      if (!(await turnstileOk(env, body.turnstile, ip))) return fail('Please complete the security check and try again.');
      const u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
      if (u && u.locked_until > now()) return fail('Too many attempts. Try again in a few minutes.', 429);
      // Google sign-ups have no password until they set one in Settings.
      if (u && !u.pass && u.google_sub && !u.banned) return fail('This account was made with Google, so it has no password yet. Tap "Continue with Google" to log in, then set a password in Settings to use email next time.', 401);
      if (!u || !u.pass || !safeEq(await hashPw(pw, u.salt), u.pass)) {
        if (u) { const f = u.fails + 1; await db.prepare('UPDATE users SET fails = ?, locked_until = ? WHERE id = ?').bind(f >= 5 ? 0 : f, f >= 5 ? now() + 15 * 6e4 : 0, u.id).run(); }
        return fail('That email and password do not match.', 401);
      }
      if (u.banned) return fail('This account has been suspended. Contact support.', 403);
      await db.prepare('UPDATE users SET fails = 0, locked_until = 0, last_ip = ? WHERE id = ?').bind(ip, u.id).run();
      await recordLogin(db, request, u.id, ip, country, 'login');
      await linkCheck(env, db, u.id);
      const t = await newSession(db, u.id);
      return json({ user: publicUser(env, u) }, 200, { 'set-cookie': sessCookie(t, 30 * 86400) });
    }
    if (path === '/logout' && M === 'POST') {
      const t = cookies(request).cm_s;
      if (t) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
      return json({ ok: true }, 200, { 'set-cookie': sessCookie('', 0) });
    }

    /* signed in */
    let u = await currentUser(db, request);
    if (!u) return fail('Please log in.', 401);
    if (u.banned) return fail('This account has been suspended. Contact support.', 403);

    if (path === '/device' && M === 'POST') {
      const f = fpOf(request), dv = deviceOf(request);
      if (!f) return json({ ok: true });
      const raw = body.info && typeof body.info === 'object' ? body.info : {}, info = {};
      for (const k of ['type', 'os', 'model', 'browser', 'screen', 'gpu', 'tz', 'lang']) if (raw[k] != null) info[k] = clip(String(raw[k]), 80);
      for (const k of ['cores', 'memory', 'touch', 'fonts']) if (Number.isFinite(+raw[k])) info[k] = Math.max(0, Math.min(9999, Math.round(+raw[k] * 10) / 10));
      await db.prepare('INSERT INTO devices(user_id, fp, device, info, ip, country, ua, first_seen, last_seen) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id, fp, device) DO UPDATE SET info = excluded.info, ip = excluded.ip, country = excluded.country, ua = excluded.ua, last_seen = excluded.last_seen')
        .bind(u.id, f, dv, JSON.stringify(info), ip, country, clip(request.headers.get('user-agent'), 200), now(), now()).run();
      return json({ ok: true });
    }
    if (path === '/me' && M === 'GET') {
      await touch(db, u, new URL(request.url).searchParams.get('p'));
      { const dv = deviceOf(request), f = fpOf(request);
        if ((dv || f) && !(await db.prepare('SELECT 1 FROM logins WHERE user_id = ? AND COALESCE(device,\'\') = ? AND COALESCE(fp,\'\') = ? LIMIT 1').bind(u.id, dv, f).first())) { await recordLogin(db, request, u.id, ip, country, 'seen'); await linkCheck(env, db, u.id); } }
      await releasePending(db, s, u.id);
      u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(u.id).first();
      const pend = (await db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE user_id = ? AND status = 'pending' AND kind != 'cashout'").bind(u.id).first()).n;
      const claimed = !!(await db.prepare('SELECT 1 FROM daily WHERE user_id = ? AND day = ?').bind(u.id, today()).first());
      const days = ((await db.prepare('SELECT day FROM daily WHERE user_id = ? ORDER BY day DESC LIMIT 60').bind(u.id).all()).results || []).map((r) => r.day);
      let streak = 0; { const d = new Date(); if (!claimed) d.setUTCDate(d.getUTCDate() - 1); while (days.includes(d.toISOString().slice(0, 10))) { streak++; d.setUTCDate(d.getUTCDate() - 1); } }
      const unread = (await db.prepare('SELECT COUNT(*) AS n FROM notes WHERE user_id = ? AND read = 0').bind(u.id).first()).n;
      const latest = await db.prepare('SELECT id, title FROM notes WHERE user_id = ? ORDER BY id DESC LIMIT 1').bind(u.id).first();
      return json({ user: { ...publicUser(env, u), pending: pend, unread, latest_note: latest ? latest.id : 0, latest_title: latest ? latest.title : '', release: await releaseUsage(db, s, u.id) }, daily: { claimed, streak } });
    }
    if (path === '/chat' && M === 'GET') {
      await touch(db, u);
      const after = Math.max(0, parseInt(new URL(request.url).searchParams.get('after') || '0', 10) || 0);
      const rows = after
        ? (await db.prepare('SELECT c.id, c.user_id, c.name AS cname, c.body, c.created_at, u.name, u.username, u.avatar_v, u.email, u.is_mod FROM chat c JOIN users u ON u.id = c.user_id WHERE c.id > ? AND c.deleted = 0 ORDER BY c.id LIMIT 100').bind(after).all()).results || []
        : ((await db.prepare('SELECT c.id, c.user_id, c.name AS cname, c.body, c.created_at, u.name, u.username, u.avatar_v, u.email, u.is_mod FROM chat c JOIN users u ON u.id = c.user_id WHERE c.deleted = 0 ORDER BY c.id DESC LIMIT 60').all()).results || []).reverse();
      const removed = ((await db.prepare('SELECT id FROM chat WHERE deleted = 1 AND created_at > ?').bind(now() - 6 * 36e5).all()).results || []).map((r) => r.id);
      const sup = (await db.prepare('SELECT COUNT(*) AS n FROM support WHERE user_id = ? AND from_admin = 1 AND seen = 0').bind(u.id).first()).n;
      return json({ me: u.id, admin: isAdmin(env, u), online: await onlineCount(db), messages: rows.map((r) => ({ id: r.id, uid: r.user_id, n: pubName(r), av: r.avatar_v, owner: isAdmin(env, r), mod: isMod(env, r), t: r.body, at: r.created_at })), removed, support_unread: sup });
    }
    if (path === '/chat' && M === 'POST') {
      const t = clip(String(body.body || '').replace(/\s+/g, ' '), 300);
      if (!t) return fail('Write a message first.');
      if (LINK.test(t) && !isAdmin(env, u)) return fail('Links aren\'t allowed in chat.');
      const last = await db.prepare('SELECT created_at FROM chat WHERE user_id = ? ORDER BY id DESC LIMIT 1').bind(u.id).first();
      if (last && now() - last.created_at < 4000) return fail('You\'re sending messages too fast. Wait a few seconds.', 429);
      const recent = (await db.prepare('SELECT COUNT(*) AS n FROM chat WHERE user_id = ? AND created_at > ?').bind(u.id, now() - 10 * 6e4).first()).n;
      if (recent >= 20 && !isAdmin(env, u)) return fail('You\'ve sent a lot of messages. Take a short break.', 429);
      const r = await db.prepare('INSERT INTO chat(user_id, name, body, created_at) VALUES(?,?,?,?) RETURNING id').bind(u.id, shortName(u.name), t, now()).first();
      return json({ ok: true, id: r.id });
    }
    if (/^\/chat\/\d+\/delete$/.test(path) && M === 'POST') {
      if (!isAdmin(env, u)) return fail('Admins only.', 403);
      await db.prepare('UPDATE chat SET deleted = 1 WHERE id = ?').bind(+path.split('/')[2]).run();
      return json({ ok: true });
    }
    if (path === '/support' && M === 'GET') {
      const rows = ((await db.prepare('SELECT id, from_admin, body, created_at FROM support WHERE user_id = ? ORDER BY id DESC LIMIT 100').bind(u.id).all()).results || []).reverse();
      await db.prepare('UPDATE support SET seen = 1 WHERE user_id = ? AND from_admin = 1 AND seen = 0').bind(u.id).run();
      const th = await db.prepare('SELECT status, updated_at FROM support_threads WHERE user_id = ?').bind(u.id).first();
      return json({ status: th ? th.status : 'open', closed_at: th && th.status === 'closed' ? th.updated_at : 0, messages: rows.map((r) => ({ id: r.id, admin: !!r.from_admin, t: r.body, at: r.created_at })) });
    }
    if (path === '/support' && M === 'POST') {
      const t = clip(body.body, 1000);
      if (!t) return fail('Write a message first.');
      const last = await db.prepare('SELECT created_at FROM support WHERE user_id = ? AND from_admin = 0 ORDER BY id DESC LIMIT 1').bind(u.id).first();
      if (last && now() - last.created_at < 2000) return fail('Wait a moment before sending again.', 429);
      const day = (await db.prepare('SELECT COUNT(*) AS n FROM support WHERE user_id = ? AND from_admin = 0 AND created_at > ?').bind(u.id, now() - DAY).first()).n;
      if (day >= 60) return fail('You\'ve sent a lot of messages today. We\'ll reply soon.', 429);
      await db.batch([
        db.prepare('INSERT INTO support(user_id, from_admin, body, created_at) VALUES(?, 0, ?, ?)').bind(u.id, t, now()),
        db.prepare("INSERT INTO support_threads(user_id, status, updated_at) VALUES(?, 'open', ?) ON CONFLICT(user_id) DO UPDATE SET status = 'open', updated_at = excluded.updated_at WHERE support_threads.status != 'open'").bind(u.id, now()),
      ]);
      return json({ ok: true });
    }
    if (path === '/offers' && M === 'GET') {
      const BOOSTS = await activeBoosts(db);
      const walls = (await db.prepare("SELECT * FROM walls WHERE enabled = 1 AND locked = 0 AND feed_url != '' ORDER BY sort, id").all()).results || [];
      const cc = String(country || '').toUpperCase(), region = request.cf && request.cf.regionCode ? cc + '-' + String(request.cf.regionCode).toUpperCase() : '';
      const dev = deviceFromUA(request.headers.get('user-agent') || ''), out = [];
      for (const w of walls) {
        const f = await feedFor(db, w), hid = new Set(jparse(w.feed_hidden, [])), hidCat = new Set(jparse(w.feed_hidden_cats, []));
        for (const o of f.offers) {
          if (hid.has(o.id) || hidCat.has(o.cat)) continue;
          if (cc && o.cc.length && !o.cc.includes(cc)) continue;
          if (region && o.blocked.includes(region)) continue;
          if (!o.devices.includes(dev)) continue;
          const bst = boostFor(realBoosts(BOOSTS), w.slug) || boostFor(BOOSTS, w.slug), bm = (c) => (bst && !bst.label_only ? Math.round(c * (100 + bst.pct) / 100) : c), bb = (c) => (bst && bst.label_only ? Math.round(c * 100 / (100 + bst.pct)) : c);
          out.push({ k: w.slug + ':' + o.id, wall: w.name, slug: w.slug, color: w.color, id: o.id, t: o.t, d: o.d, cat: o.cat, ev: o.ev, devices: o.devices, img: o.img, boost: bst ? bst.pct : 0, boost_ends: bst ? bst.ends_at : 0, boost_partner: !!(bst && bst.label_only && !bst.hide_src), boost_plain: !!(bst && bst.label_only && bst.hide_src), base_min: bb(scaleCents(o.min, w)), base_max: bb(scaleCents(o.max, w)), min: bm(scaleCents(o.min, w)), max: bm(scaleCents(o.max, w)), steps: o.steps.map((st) => ({ t: st.t, paid: st.paid, min: bm(scaleCents(st.min, w)), max: bm(scaleCents(st.max, w)) })) });
        }
      }
      out.sort((a, b) => b.max - a.max);
      return json({ offers: out, device: dev, country: cc });
    }
    if (/^\/go\/[a-z0-9-]+\/[A-Za-z0-9_.-]{1,80}$/.test(path) && M === 'GET') {
      const [, , slug, id] = path.split('/');
      const w = await db.prepare("SELECT * FROM walls WHERE slug = ? AND enabled = 1 AND locked = 0 AND feed_url != ''").bind(slug).first();
      if (!w) return fail('This offer is no longer available.', 404);
      const o = (await feedFor(db, w)).offers.find((x) => x.id === id);
      if (!o || jparse(w.feed_hidden, []).includes(id) || jparse(w.feed_hidden_cats, []).includes(o.cat)) return redirectTo('/#offers');
      { const g = await guard(env, db, s, request, u, ip, country, 'offer'); if (g) return redirectTo('/?blocked=' + encodeURIComponent(g) + '#offers'); }
      await db.prepare('INSERT INTO clicks(user_id, wall, offer_id, created_at) VALUES(?,?,?,?)').bind(u.id, slug, id, now()).run();
      const sub = encodeURIComponent(String(u.id));
      let link = o.tpl.replace(/\{(user_id|uid|sub|sub_id|subid)\}|\[(USER_ID|SUB_ID|UID)\]/gi, sub);
      if (link === o.tpl) link += (link.includes('?') ? '&' : '?') + 'sub=' + sub;
      return redirectTo(link);
    }
    if (/^\/profile\/\d+$/.test(path) && M === 'GET') {
      const id = +path.split('/')[2];
      const p = await db.prepare('SELECT id, name, username, bio, private, avatar_v, created_at, banned FROM users WHERE id = ?').bind(id).first();
      if (!p || (p.banned && !isAdmin(env, u))) return fail('This member could not be found.', 404);
      const out = { id: p.id, name: pubName(p), username: p.username || '', bio: p.bio || '', av: p.avatar_v, joined: p.created_at, private: !!p.private, me: p.id === u.id };
      if (!p.private || p.id === u.id || isAdmin(env, u)) {
        const st = await db.prepare("SELECT COALESCE(SUM(CASE WHEN kind IN ('offer','referral','bonus') THEN amount ELSE 0 END),0) AS earned, COALESCE(SUM(CASE WHEN kind = 'offer' THEN 1 ELSE 0 END),0) AS offers FROM tx WHERE user_id = ? AND status IN ('approved','pending')").bind(id).first();
        const refs = (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?').bind(id).first()).n;
        const month = (await db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE user_id = ? AND kind = 'offer' AND status IN ('approved','pending') AND created_at > ?").bind(id, now() - 30 * DAY).first()).n;
        const rank = month > 0 ? 1 + (await db.prepare("SELECT COUNT(*) AS n FROM (SELECT t.user_id, SUM(t.amount) AS e FROM tx t JOIN users x ON x.id = t.user_id WHERE t.kind = 'offer' AND t.status IN ('approved','pending') AND t.created_at > ? AND x.banned = 0 GROUP BY t.user_id HAVING e > ?)").bind(now() - 30 * DAY, month).first()).n : 0;
        const recent = ((await db.prepare("SELECT kind, amount, label, status, created_at FROM tx WHERE user_id = ? AND status IN ('approved','pending') AND kind IN ('offer','referral') ORDER BY id DESC LIMIT 12").bind(id).all()).results || [])
          .map((r) => ({ label: r.kind === 'referral' ? 'Referral bonus' : String(r.label || ''), amount: r.amount, at: r.created_at, pending: r.status === 'pending' }));
        const paid = (await db.prepare("SELECT COUNT(*) AS n FROM cashouts WHERE user_id = ? AND status = 'paid'").bind(id).first()).n;
        Object.assign(out, { stats: { earned: st.earned, offers: st.offers, referrals: refs, month, rank, paid }, recent });
      }
      return json(out);
    }
    if (path === '/profile' && M === 'POST') {
      const username = clip(body.username, 20), bio = clip(String(body.bio || '').replace(/\s+/g, ' '), 160);
      if (username) {
        if (!USERNAME.test(username)) return fail('Usernames are 3 to 20 letters, numbers or underscores.');
        if (RESERVED.has(username.toLowerCase()) && !isAdmin(env, u)) return fail('That username is reserved. Pick another.');
        if (await db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE AND id != ?').bind(username, u.id).first()) return fail('That username is taken.');
      }
      if (LINK.test(bio) && !isAdmin(env, u)) return fail('Links aren\'t allowed in your bio.');
      await db.prepare('UPDATE users SET username = ?, bio = ?, private = ? WHERE id = ?').bind(username || null, bio, body.private ? 1 : 0, u.id).run();
      return json({ ok: true });
    }
    if (path === '/release' && M === 'POST') {
      if (!(await releaseAllowed(db, s, u.id))) return fail('Early release requests are paused right now. Your reward will be added when its hold ends.');
      const txId = Math.round(Number(body.tx_id)), note = clip(String(body.note || '').replace(/\s+/g, ' '), 500);
      const imgs = [].concat(body.images || []).slice(0, 4);
      const t = await db.prepare("SELECT * FROM tx WHERE id = ? AND user_id = ? AND status = 'pending' AND kind != 'cashout'").bind(txId, u.id).first();
      if (!t) return fail('Only pending rewards can be released early.');
      if (note.length < 5) return fail('Tell us briefly why this reward should be released early.');
      if (imgs.length > 3) return fail('Attach up to 3 screenshots.');
      const decoded = imgs.map((x) => decodeImage(x, 600000));
      if (decoded.some((x) => !x)) return fail('One of the screenshots could not be used. Try JPG, PNG or WebP.');
      if (await db.prepare("SELECT 1 FROM release_requests WHERE tx_id = ? AND status = 'requested'").bind(txId).first()) return fail('You already asked for this reward. We\'ll review it soon.');
      const open = (await db.prepare("SELECT COUNT(*) AS n FROM release_requests WHERE user_id = ? AND status = 'requested'").bind(u.id).first()).n;
      if (open >= 5) return fail('You have 5 requests waiting. Wait for those to be reviewed first.');
      const day = (await db.prepare('SELECT COUNT(*) AS n FROM release_requests WHERE user_id = ? AND created_at > ?').bind(u.id, now() - DAY).first()).n;
      if (day >= 10) return fail('You\'ve sent a lot of requests today. Try again tomorrow.');
      if (s.release_budget_cents > 0) { const ru = await releaseUsage(db, s, u.id); if (t.amount > ru.left) return fail('This would go over your ' + usd(ru.budget) + ' monthly early release limit. You have ' + usd(ru.left) + ' left this month' + (ru.pending ? ' (' + usd(ru.pending) + ' is waiting for review)' : '') + '. It resets on ' + resetDay() + '.'); }
      const r = await db.prepare("INSERT INTO release_requests(user_id, tx_id, note, status, created_at, updated_at) VALUES(?,?,?,'requested',?,?) RETURNING id").bind(u.id, txId, note, now(), now()).first();
      if (decoded.length) await db.batch(decoded.map((d) => db.prepare('INSERT INTO release_images(request_id, mime, data) VALUES(?,?,?)').bind(r.id, d.mime, d.b64)));
      return json({ ok: true, id: r.id });
    }
    if (/^\/release\/image\/\d+$/.test(path) && M === 'GET') {
      const img = await db.prepare('SELECT i.mime, i.data, r.user_id FROM release_images i JOIN release_requests r ON r.id = i.request_id WHERE i.id = ?').bind(+path.split('/')[3]).first();
      if (!img || (img.user_id !== u.id && !isAdmin(env, u) && !isMod(env, u))) return new Response('not found', { status: 404 });
      return new Response(Uint8Array.from(atob(img.data), (c) => c.charCodeAt(0)), { headers: { 'content-type': img.mime, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
    }
    if (path === '/refcode' && M === 'POST') {
      const code = clip(body.code, 16).toUpperCase();
      if (!REFCODE.test(code)) return fail('Codes are 3 to 16 letters, numbers or underscores.');
      if (code === u.ref_code) return json({ ok: true, code });
      if (RESERVED.has(code.toLowerCase()) && !isAdmin(env, u)) return fail('That code is reserved. Pick another.');
      const owner = await referrerByCode(db, code);
      if ((owner && owner.id !== u.id) || (await db.prepare('SELECT 1 FROM invites WHERE code = ?').bind(code).first())) return fail('That code is taken. Try another.');
      const changes = (await db.prepare('SELECT COUNT(*) AS n FROM ref_aliases WHERE user_id = ? AND created_at > ?').bind(u.id, now() - 30 * DAY).first()).n;
      if (changes >= 3 && !isAdmin(env, u)) return fail('You can change your code 3 times a month. Try again later.');
      await db.batch([
        db.prepare('INSERT INTO ref_aliases(code, user_id, created_at) VALUES(?,?,?) ON CONFLICT(code) DO NOTHING').bind(u.ref_code, u.id, now()),
        db.prepare('DELETE FROM ref_aliases WHERE code = ? AND user_id = ?').bind(code, u.id),
        db.prepare('UPDATE users SET ref_code = ? WHERE id = ?').bind(code, u.id),
      ]);
      return json({ ok: true, code });
    }
    if (path === '/avatar' && M === 'POST') {
      const img = decodeImage(body.image);
      if (!img) return fail('That image could not be used. Try a different photo (JPG, PNG or WebP).');
      const last = await db.prepare('SELECT updated_at FROM avatars WHERE user_id = ?').bind(u.id).first();
      if (last && now() - last.updated_at < 5000) return fail('Wait a few seconds before changing your photo again.', 429);
      const v = now();
      await db.batch([db.prepare('INSERT INTO avatars(user_id, mime, data, updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at').bind(u.id, img.mime, img.b64, v), db.prepare('UPDATE users SET avatar_v = ? WHERE id = ?').bind(v, u.id)]);
      return json({ ok: true, avatar: v });
    }
    if (path === '/avatar/delete' && M === 'POST') {
      await db.batch([db.prepare('DELETE FROM avatars WHERE user_id = ?').bind(u.id), db.prepare('UPDATE users SET avatar_v = 0 WHERE id = ?').bind(u.id)]);
      return json({ ok: true });
    }
    if (path === '/notifications' && M === 'GET') {
      const rows = (await db.prepare(`SELECT n.*, t.status AS tx_status, t.amount AS tx_amount, t.label AS tx_label, t.kind AS tx_kind, (SELECT r.status FROM release_requests r WHERE r.tx_id = n.tx_id ORDER BY r.id DESC LIMIT 1) AS release_status
        FROM notes n LEFT JOIN tx t ON t.id = n.tx_id WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 50`).bind(u.id).all()).results || [];
      return json({ rows: rows.map((n) => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, read: !!n.read, at: n.created_at, tx: n.tx_id || 0, can_release: n.tx_status === 'pending' && n.tx_kind !== 'cashout' && n.release_status !== 'requested', release_status: n.release_status || '', tx_label: n.tx_label || '', tx_amount: n.tx_amount || 0 })) });
    }
    if (path === '/notifications/read' && M === 'POST') {
      await db.prepare('UPDATE notes SET read = 1 WHERE user_id = ? AND read = 0').bind(u.id).run();
      return json({ ok: true });
    }
    if (path === '/daily' && M === 'POST') {
      if (!(s.daily_bonus > 0)) return fail('The daily bonus is turned off right now.');
      const r = await db.prepare('INSERT INTO daily(user_id, day) VALUES(?, ?) ON CONFLICT DO NOTHING RETURNING day').bind(u.id, today()).first();
      if (!r) return fail('You already claimed today. Come back tomorrow.');
      await credit(db, s, { userId: u.id, kind: 'bonus', amount: s.daily_bonus, source: 'daily', extId: u.id + ':' + today(), label: 'Daily bonus' });
      return json({ ok: true, amount: s.daily_bonus });
    }
    if (path.startsWith('/wall/') && M === 'GET') {
      const w = await db.prepare('SELECT name, url, kind, color, locked FROM walls WHERE slug = ? AND enabled = 1').bind(path.split('/')[2] || '').first();
      if (!w) return fail('This offer wall is not available.', 404);
      if (w.locked && !isAdmin(env, u)) return fail(w.name + ' is coming soon.', 403);
      if (!w.url) return fail(w.name + ' is a placeholder. Add its wall link in Admin first.', 404);
      { const g = await guard(env, db, s, request, u, ip, country, 'wall'); if (g) return fail(g, 403); }
      await db.prepare('INSERT INTO clicks(user_id, wall, offer_id, created_at) VALUES(?,?,?,?)').bind(u.id, path.split('/')[2], '*', now()).run();
      const src = w.url.replaceAll('{uid}', encodeURIComponent(u.id)).replaceAll('{user_id}', encodeURIComponent(u.id));
      return json({ name: w.name, kind: w.kind, color: w.color, src });
    }
    if (path === '/history' && M === 'GET') {
      const tx = (await db.prepare("SELECT t.id, t.kind, t.amount, t.status, t.label, t.created_at, t.release_at, (SELECT c.tx_hash FROM cashouts c WHERE t.source = 'cashout' AND t.ext_id = 'c:' || c.id) AS tx_hash, (SELECT c.method FROM cashouts c WHERE t.source = 'cashout' AND t.ext_id = 'c:' || c.id) AS method, (SELECT r.status FROM release_requests r WHERE r.tx_id = t.id ORDER BY r.id DESC LIMIT 1) AS release_status, (SELECT r.admin_note FROM release_requests r WHERE r.tx_id = t.id ORDER BY r.id DESC LIMIT 1) AS release_note FROM tx t WHERE t.user_id = ? ORDER BY t.id DESC LIMIT 100").bind(u.id).all()).results || [];
      const cashouts = (await db.prepare('SELECT id, method, dest, amount, status, note, tx_hash, created_at, updated_at FROM cashouts WHERE user_id = ? ORDER BY id DESC LIMIT 50').bind(u.id).all()).results || [];
      return json({ tx, cashouts });
    }
    if (path === '/invites' && M === 'GET') {
      const rows = (await db.prepare('SELECT r.id, r.note, r.status, r.code, r.created_at, i.uses, i.max_uses, i.active FROM invite_requests r LEFT JOIN invites i ON i.code = r.code WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 20').bind(u.id).all()).results || [];
      const open = rows.filter((r) => r.status === 'requested' || (r.status === 'approved' && r.active && r.uses < r.max_uses)).length;
      return json({ invite_only: !!s.invite_only, limit: s.member_invites, open, rows });
    }
    if (path === '/invites/request' && M === 'POST') {
      if (!s.invite_only) return fail('Sign-ups are open right now, so you can share your referral link instead.');
      if (u.frozen) return fail('Your account is under a quick security check. Contact support.', 403);
      const note = clip(String(body.note || '').replace(/\s+/g, ' '), 140);
      if (note.length < 2) return fail('Tell us who you\'re inviting, like their first name or how you know them.');
      const rows = (await db.prepare('SELECT r.status, i.uses, i.max_uses, i.active FROM invite_requests r LEFT JOIN invites i ON i.code = r.code WHERE r.user_id = ?').bind(u.id).all()).results || [];
      const open = rows.filter((r) => r.status === 'requested' || (r.status === 'approved' && r.active && r.uses < r.max_uses)).length;
      if (s.member_invites <= 0) return fail('Invite requests are closed right now.');
      if (open >= s.member_invites) return fail('You have ' + open + ' invite' + (open === 1 ? '' : 's') + ' waiting or unused. Once one is used, you can request another.');
      if ((await db.prepare("SELECT COUNT(*) AS n FROM invite_requests WHERE user_id = ? AND created_at > ?").bind(u.id, now() - DAY).first()).n >= 5) return fail('You\'ve sent a lot of requests today. Try again tomorrow.');
      await db.prepare('INSERT INTO invite_requests(user_id, note, created_at) VALUES(?,?,?)').bind(u.id, note, now()).run();
      return json({ ok: true });
    }
    if (path === '/referrals' && M === 'GET') {
      const list = (await db.prepare("SELECT u.id, u.name, u.username, u.avatar_v, u.created_at, COALESCE((SELECT SUM(r.amount) FROM tx r JOIN tx o ON r.ext_id = 'tx:' || o.id WHERE r.source = 'ref' AND r.status = 'approved' AND o.user_id = u.id), 0) AS earned FROM users u WHERE u.referred_by = ? ORDER BY u.id DESC LIMIT 100").bind(u.id).all()).results || [];
      const vol = await refVolume(db, u.id);
      const invUsed = (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE referred_by = ? AND via_invite = 'member'").bind(u.id).first()).n;
      return json({ invite_only: !!s.invite_only, invites_total: isAdmin(env, u) ? null : s.member_invites, invites_used: invUsed, code: u.ref_code, earned: u.ref_earned, pct: refPctFor(s, vol), volume: vol, tiers: refTiers(s), list: list.map((r) => ({ uid: r.id, av: r.avatar_v, n: pubName(r), at: r.created_at, earned: r.earned })) });
    }
    if (path === '/leaderboard' && M === 'GET') {
      const d0 = new Date(), monthStart = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), 1), monthEnd = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + 1, 1);
      const all = new URL(request.url).searchParams.get('range') === 'all', since = all ? 0 : monthStart;
      const rows = (await db.prepare("SELECT u.id, u.name, u.username, u.avatar_v, SUM(t.amount) AS earned, COUNT(*) AS n FROM tx t JOIN users u ON u.id = t.user_id WHERE t.kind = 'offer' AND t.status IN ('approved','pending') AND t.created_at > ? AND u.banned = 0 GROUP BY u.id ORDER BY earned DESC LIMIT 25").bind(since).all()).results || [];
      return json({ ends: all ? 0 : monthEnd, prizes: all ? [] : [s.lb_prize_1, s.lb_prize_2, s.lb_prize_3], rows: rows.map((r) => ({ uid: r.id, av: r.avatar_v, n: pubName(r), earned: r.earned, tasks: r.n, me: r.id === u.id })) });
    }
    if (path === '/flip' && M === 'GET') {
      const open = (await db.prepare("SELECT * FROM flips WHERE status = 'open' ORDER BY id DESC LIMIT 30").all()).results || [];
      const recent = (await db.prepare("SELECT * FROM flips WHERE status = 'done' ORDER BY done_at DESC LIMIT 12").all()).results || [];
      const mine = (await db.prepare("SELECT * FROM flips WHERE (creator_id = ?1 OR opponent_id = ?1) AND status = 'done' ORDER BY done_at DESC LIMIT 10").bind(u.id).all()).results || [];
      const conv = async (l) => { const o = []; for (const f of l) o.push(await flipView(db, f, u.id)); return o; };
      const bn = await botNet(db, u.id);
      return json({ on: !!s.flip_on, fake: s.flip_fake_pct, bot: !!s.flip_bot, bot_cap: s.flip_bot_cap, bot_net: bn, min: s.flip_min, max: s.flip_max, fee: s.flip_fee_pct, open: await conv(open), recent: await conv(recent), mine: await conv(mine) });
    }
    if (path.startsWith('/flip') && M === 'POST') {
      if (!s.flip_on && !/\/cancel$/.test(path)) return fail('Coin flip is closed right now.');
      if (u.frozen) return fail('Your account is under a quick security check. Contact support.', 403);
      if (path === '/flip') {
        const amount = Math.round(Number(body.amount) * 100), side = body.side === 'green' ? 'green' : 'red', bot = !!body.bot;
        if (!Number.isInteger(amount) || amount < s.flip_min || amount > s.flip_max) return fail('Bets are from ' + usd(s.flip_min) + ' to ' + usd(s.flip_max) + '.');
        if (bot && !s.flip_bot) return fail('Playing against the bot is turned off right now.');
        if (bot && s.flip_bot_cap > 0) {
          const left = s.flip_bot_cap - (await botNet(db, u.id));
          if (left < s.flip_min) return fail('You\'ve hit the ' + usd(s.flip_bot_cap) + ' daily limit for winnings against the bot. Battle other members, or try the bot again tomorrow.');
          if (amount > left) return fail('You can win ' + usd(left) + ' more from the bot today, so the biggest bot bet right now is ' + usd(left) + '.');
        }
        if (!bot && (await db.prepare("SELECT COUNT(*) AS n FROM flips WHERE creator_id = ? AND status = 'open'").bind(u.id).first()).n >= 3) return fail('You can have 3 open flips at a time.');
        const seed = rand(32), seed_hash = await sha256hex(seed);
        const row = await db.prepare("INSERT INTO flips(creator_id, bot, amount, side, status, seed, seed_hash, created_at) VALUES(?,?,?,?, 'pending', ?, ?, ?) RETURNING id").bind(u.id, bot ? 1 : 0, amount, side, seed, seed_hash, now()).first();
        if (!(await flipDebit(db, u.id, amount, row.id, 'Coin flip #' + row.id + ': bet on ' + side, 'bet'))) { await db.prepare('DELETE FROM flips WHERE id = ?').bind(row.id).run(); return fail('Your balance is too low for that bet.'); }
        if (!bot) { await db.prepare("UPDATE flips SET status = 'open' WHERE id = ?").bind(row.id).run(); return json({ ok: true, flip: await flipView(db, await db.prepare('SELECT * FROM flips WHERE id = ?').bind(row.id).first(), u.id) }); }
        const result = await flipResult(seed, row.id), won = result === side;
        await db.prepare("UPDATE flips SET status = 'done', result = ?, winner_id = ?, done_at = ? WHERE id = ?").bind(result, won ? u.id : 0, now(), row.id).run();
        if (won) await flipPay(db, u.id, amount * 2, row.id, 'Coin flip #' + row.id + ': won vs Mint Bot');
        return json({ ok: true, flip: await flipView(db, await db.prepare('SELECT * FROM flips WHERE id = ?').bind(row.id).first(), u.id) });
      }
      const m = path.match(/^\/flip\/(\d+)\/(join|cancel)$/);
      if (!m) return fail('Not found', 404);
      const id = +m[1], f = await db.prepare('SELECT * FROM flips WHERE id = ?').bind(id).first();
      if (!f || f.status !== 'open') return fail('This flip is no longer open.');
      if (m[2] === 'cancel') {
        if (f.creator_id !== u.id && !isAdmin(env, u)) return fail('Only the person who made it can cancel it.', 403);
        const r = await db.prepare("UPDATE flips SET status = 'cancelled', done_at = ? WHERE id = ? AND status = 'open'").bind(now(), id).run();
        if (!r.meta || !r.meta.changes) return fail('This flip is no longer open.');
        await flipPay(db, f.creator_id, f.amount, id, 'Coin flip #' + id + ': cancelled, bet returned');
        return json({ ok: true });
      }
      if (f.creator_id === u.id) return fail('You can\'t join your own flip.');
      if ((await linkedAccounts(db, u.id)).some((x) => x.id === f.creator_id)) { await riskEvent(db, u.id, 'flip_alt', 'Tried to join coin flip #' + id + ' against linked account #' + f.creator_id); return fail('You can\'t play against an account linked to yours.', 403); }
      const lock = await db.prepare("UPDATE flips SET status = 'joining', opponent_id = ? WHERE id = ? AND status = 'open'").bind(u.id, id).run();
      if (!lock.meta || !lock.meta.changes) return fail('Someone else just joined this flip.');
      if (!(await flipDebit(db, u.id, f.amount, id, 'Coin flip #' + id + ': bet on ' + (f.side === 'red' ? 'green' : 'red'), 'bet'))) { await db.prepare("UPDATE flips SET status = 'open', opponent_id = NULL WHERE id = ?").bind(id).run(); return fail('Your balance is too low for this flip.'); }
      const result = await flipResult(f.seed, id), winner = result === f.side ? f.creator_id : u.id;
      const pot = f.amount * 2, fee = Math.floor((pot * Math.max(0, Math.min(20, s.flip_fee_pct))) / 100);
      await db.prepare("UPDATE flips SET status = 'done', result = ?, winner_id = ?, fee = ?, done_at = ? WHERE id = ?").bind(result, winner, fee, now(), id).run();
      await flipPay(db, winner, pot - fee, id, 'Coin flip #' + id + ': won');
      const loser = winner === u.id ? f.creator_id : u.id;
      if (f.creator_id !== u.id) await notify(db, f.creator_id, 'flip', winner === f.creator_id ? 'You won a coin flip: +' + usd(pot - fee) : 'You lost a coin flip: −' + usd(f.amount), 'Coin flip #' + id + ' landed on ' + result + '.');
      return json({ ok: true, flip: await flipView(db, await db.prepare('SELECT * FROM flips WHERE id = ?').bind(id).first(), u.id), loser });
    }
    if (path === '/cashout' && M === 'POST') {
      if (u.frozen) return fail('Your withdrawals are frozen for a quick security check. Contact support.', 403);
      const method = String(body.method || ''), dest = clip(body.dest, 120), amount = Math.round(Number(body.amount));
      if (!methodList(s).includes(method)) return fail('That payout method is not available.');
      const me = METHODS[method];
      if (me.v === 'email' ? !EMAIL.test(dest) : !me.v.test(dest)) return fail(me.v === 'email' ? 'Enter a valid email address.' : 'That is not a valid ' + me.n + ' address.');
      if (!Number.isInteger(amount) || amount < s.min_cashout) return fail('The minimum cash out is $' + (s.min_cashout / 100).toFixed(2) + '.');
      // Trusted members (set by an admin) skip the new-account wait and the daily limit.
      if (!u.trusted && s.min_account_hours > 0 && now() - u.created_at < s.min_account_hours * 36e5) { const h = s.min_account_hours, left = Math.ceil((u.created_at + h * 36e5 - now()) / 36e5); return fail('New accounts can cash out ' + (h % 24 === 0 ? (h / 24 === 1 ? '1 day' : h / 24 + ' days') : h + ' hours') + ' after signing up. Try again in ' + (left >= 24 ? Math.ceil(left / 24) + (Math.ceil(left / 24) === 1 ? ' day' : ' days') : left + (left === 1 ? ' hour' : ' hours')) + '.'); }
      if (!u.trusted && s.max_cashouts_day > 0) {
        const today_n = (await db.prepare("SELECT COUNT(*) AS n FROM cashouts WHERE user_id = ? AND status IN ('requested','approved','paid') AND created_at > ?").bind(u.id, now() - DAY).first()).n;
        if (today_n >= s.max_cashouts_day) return fail('You can cash out ' + s.max_cashouts_day + ' times per day. Try again tomorrow.');
      }
      if (s.block_shared_payout) {
        const other = await db.prepare("SELECT user_id FROM cashouts WHERE lower(dest) = lower(?) AND user_id != ? AND status != 'cancelled' LIMIT 1").bind(dest, u.id).first();
        if (other) { await riskEvent(db, u.id, 'linked', 'Tried a payout address used by #' + other.user_id); await autoFreeze(db, s, u.id, 'Tried to cash out to a payout address used by account #' + other.user_id); return fail('This payout address is already used by another account. Contact support if this is a mistake.'); }
      }
      { const g = await guard(env, db, s, request, u, ip, country, 'cashout'); if (g) return fail(g, 403); }
      await reviewUser(env, db, s, u.id, 'cashout');
      if ((await db.prepare('SELECT frozen FROM users WHERE id = ?').bind(u.id).first()).frozen) return fail('Your withdrawals are frozen for a quick security check. Contact support.', 403);
      const open = (await db.prepare("SELECT COUNT(*) AS n FROM cashouts WHERE user_id = ? AND status IN ('requested','approved')").bind(u.id).first()).n;
      if (open >= 3) return fail('You already have 3 cash outs waiting. Wait for those to be paid first.');
      const r = await db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').bind(amount, u.id, amount).run();
      if (!r.meta || !r.meta.changes) return fail('Your balance is too low for that amount.');
      const c = await db.prepare("INSERT INTO cashouts(user_id, method, dest, amount, status, created_at, updated_at, ip, country) VALUES(?,?,?,?,'requested',?,?,?,?) RETURNING id").bind(u.id, method, dest, amount, now(), now(), ip, country).first();
      await db.prepare("INSERT INTO tx(user_id, kind, amount, status, source, ext_id, label, created_at) VALUES(?, 'cashout', ?, 'pending', 'cashout', ?, ?, ?)").bind(u.id, -amount, 'c:' + c.id, 'Cash out · ' + me.n, now()).run();
      return json({ ok: true, id: c.id });
    }
    if (/^\/cashout\/\d+\/cancel$/.test(path) && M === 'POST') {
      const id = +path.split('/')[2];
      const r = await db.prepare("UPDATE cashouts SET status = 'cancelled', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'requested' RETURNING amount").bind(now(), id, u.id).first();
      if (!r) return fail('This cash out can no longer be cancelled.');
      await db.batch([db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').bind(r.amount, u.id), db.prepare("UPDATE tx SET status = 'reversed', label = label || ' (cancelled)' WHERE source = 'cashout' AND ext_id = ?").bind('c:' + id)]);
      return json({ ok: true });
    }
    if (path === '/account' && M === 'POST') {
      const name = clip(body.name, 60);
      if (name.length < 2) return fail('Enter your name.');
      await db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, u.id).run();
      return json({ ok: true });
    }
    if (path === '/password' && M === 'POST') {
      const cur = String(body.current || ''), pw = String(body.password || '');
      if (u.pass && !safeEq(await hashPw(cur, u.salt), u.pass)) return fail('Your current password is not right.');
      if (pw.length < 8 || !/\d/.test(pw)) return fail('Use at least 8 characters, including a number.');
      const salt = rand(16);
      const t = cookies(request).cm_s;
      await db.batch([db.prepare('UPDATE users SET pass = ?, salt = ? WHERE id = ?').bind(await hashPw(pw, salt), salt, u.id), db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').bind(u.id, t)]);
      return json({ ok: true });
    }

    /* admin */
    if (path.startsWith('/admin/')) {
      const owner = isAdmin(env, u), mod = isMod(env, u);
      if (!owner && !mod) return fail('Admins only.', 403);
      const a = path.slice(7);
      // Moderators: review cash outs (approve or reject), look up members (devices, fingerprints, flags), ban or freeze, and see conversions.
      if (mod) {
        const okGet = M === 'GET' && (a === 'overview' || a === 'cashouts' || a === 'users' || /^users\/\d+$/.test(a) || a === 'conversions' || a === 'releases' || a === 'support' || /^support\/\d+$/.test(a));
        const okPost = M === 'POST' && ((/^cashouts\/\d+$/.test(a) && ['approve', 'reject'].includes(body.action)) || (/^users\/\d+$/.test(a) && ['ban', 'unban', 'freeze', 'unfreeze'].includes(body.action)) || /^releases\/\d+$/.test(a) || /^conversions\/\d+\/release$/.test(a) || /^support\/\d+(\/(close|reopen))?$/.test(a));
        if (!okGet && !okPost) return fail('Only the owner can do that.', 403);
        if (a === 'overview') {
          const q = async (sql, ...b) => (await db.prepare(sql).bind(...b).first()).n || 0;
          return json({ mod: true, users: await q('SELECT COUNT(*) AS n FROM users'), new7: await q('SELECT COUNT(*) AS n FROM users WHERE created_at > ?', now() - 7 * DAY), queue: await q("SELECT COUNT(*) AS n FROM cashouts WHERE status = 'requested'"), approvedN: await q("SELECT COUNT(*) AS n FROM cashouts WHERE status = 'approved'"),
            releases: await q("SELECT COUNT(*) AS n FROM release_requests WHERE status = 'requested'"),
            supportOpen: await q("SELECT COUNT(DISTINCT s.user_id) AS n FROM support s LEFT JOIN support_threads t ON t.user_id = s.user_id WHERE COALESCE(t.status, 'open') = 'open'") });
        }
        if (/^users\/\d+$/.test(a) && M === 'POST') {
          const t = await db.prepare('SELECT email, is_mod FROM users WHERE id = ?').bind(+a.split('/')[1]).first();
          if (!t) return fail('Member not found', 404);
          if (isAdmin(env, t) || t.is_mod || +a.split('/')[1] === u.id) return fail('Moderators can\'t ban or freeze the owner, other moderators or themselves.', 403);
        }
      }
      if (a === 'overview' && M === 'GET') {
        const q = async (sql, ...b) => (await db.prepare(sql).bind(...b).first()).n || 0;
        return json({ online: (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_seen > ?').bind(now() - ONLINE_MS).first()).n, 
          users: await q('SELECT COUNT(*) AS n FROM users'),
          new7: await q('SELECT COUNT(*) AS n FROM users WHERE created_at > ?', now() - 7 * DAY),
          owed: await q('SELECT COALESCE(SUM(balance),0) AS n FROM users WHERE balance > 0'),
          queue: await q("SELECT COUNT(*) AS n FROM cashouts WHERE status IN ('requested','approved')"),
          approvedN: await q("SELECT COUNT(*) AS n FROM cashouts WHERE status = 'approved'"),
          queueSum: await q("SELECT COALESCE(SUM(amount),0) AS n FROM cashouts WHERE status IN ('requested','approved')"),
          paid: await q("SELECT COALESCE(SUM(amount),0) AS n FROM cashouts WHERE status = 'paid'"),
          earned30: await q("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE kind = 'offer' AND status = 'approved' AND created_at > ?", now() - 30 * DAY),
          inviteReq: await q("SELECT COUNT(*) AS n FROM invite_requests WHERE status = 'requested'"),
          pendingSum: await q("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE kind = 'offer' AND status = 'pending'"),
          pendingN: await q("SELECT COUNT(*) AS n FROM tx WHERE kind = 'offer' AND status = 'pending'"),
          cb30: await q("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE kind = 'offer' AND status = 'reversed' AND created_at > ?", now() - 30 * DAY),
          cb30n: await q("SELECT COUNT(*) AS n FROM tx WHERE kind = 'offer' AND status = 'reversed' AND created_at > ?", now() - 30 * DAY),
          cbAll: await q("SELECT COALESCE(SUM(amount),0) AS n FROM tx WHERE kind = 'offer' AND status = 'reversed'"),
          walls: await q('SELECT COUNT(*) AS n FROM walls WHERE enabled = 1'),
          support: await q("SELECT COUNT(DISTINCT s.user_id) AS n FROM support s LEFT JOIN support_threads t ON t.user_id = s.user_id WHERE s.from_admin = 0 AND s.seen = 0 AND COALESCE(t.status, 'open') = 'open'"),
          releases: await q("SELECT COUNT(*) AS n FROM release_requests WHERE status = 'requested'"),
          supportOpen: await q("SELECT COUNT(DISTINCT s.user_id) AS n FROM support s LEFT JOIN support_threads t ON t.user_id = s.user_id WHERE COALESCE(t.status, 'open') = 'open'"),
        });
      }
      if (a === 'cashouts' && M === 'GET') {
        const st = new URL(request.url).searchParams.get('status') || 'requested';
        if (mod && !['requested', 'approved', 'rejected'].includes(st)) return fail('Only the owner can see that list.', 403);
        const rows = (await db.prepare("SELECT c.*, u.email, u.name, u.lifetime, u.signup_ip, u.country AS signup_country, u.created_at AS joined, u.banned, u.trusted FROM cashouts c JOIN users u ON u.id = c.user_id WHERE c.status = ? ORDER BY c.id " + (st === 'requested' ? 'ASC' : 'DESC') + ' LIMIT 100').bind(st).all()).results || [];
        for (const r of rows) {
          r.linked = await linkedAccounts(db, r.user_id);
          r.age_hours = Math.floor((r.created_at - r.joined) / 36e5);
          const prev = await db.prepare("SELECT COUNT(*) AS n FROM cashouts WHERE user_id = ? AND status = 'paid'").bind(r.user_id).first();
          r.paid_before = prev.n;
          if (r.approved_by) { const ab = await db.prepare('SELECT name FROM users WHERE id = ?').bind(r.approved_by).first(); r.approved_name = ab ? ab.name : ''; }
        }
        let pd = null; try { pd = JSON.parse((await db.prepare("SELECT v FROM settings WHERE k = 'pd_last'").first() || {}).v || 'null'); } catch (e) {}
        return json({ rows, detect: { on: !!s.auto_detect, last: pd } });
      }
      if (a === 'boosts' && M === 'GET') {
        const rows = (await db.prepare('SELECT * FROM boosts ORDER BY id DESC LIMIT 30').all()).results || [];
        return json({ rows: rows.map((b) => ({ ...b, active: !b.stopped && b.ends_at > now() && (b.label_only || b.budget === 0 || b.spent < b.budget) })) });
      }
      if (a === 'boosts' && M === 'POST') {
        const wall = String(body.wall || ''), pct = Math.round(Number(body.pct)), hours = Number(body.hours), budget = Math.round(Number(body.budget || 0) * 100), labelOnly = body.label_only ? 1 : 0;
        if (labelOnly && !wall) return fail('A partner boost needs a specific offer wall: the partner that is running it.');
        if (labelOnly && !body.confirm) return fail('Confirm the partner is really running this boost.');
        if (wall && !(await db.prepare('SELECT 1 FROM walls WHERE slug = ?').bind(wall).first())) return fail('Pick an offer wall.');
        if (!(pct >= 5 && pct <= 200)) return fail('The boost must be between 5% and 200%.');
        if (!(hours >= 1 && hours <= 24 * 60)) return fail('Pick how long the boost lasts (1 hour to 60 days).');
        if (!(budget >= 0 && budget <= 1e8)) return fail('Enter a budget in dollars, or 0 for no cap.');
        await db.prepare('INSERT INTO boosts(wall, pct, ends_at, budget, created_at, label_only, hide_src) VALUES(?,?,?,?,?,?,?)').bind(wall, pct, now() + Math.round(hours * 36e5), labelOnly ? 0 : budget, now(), labelOnly, labelOnly && body.hide_src ? 1 : 0).run();
        return json({ ok: true });
      }
      if (/^boosts\/\d+\/credit$/.test(a) && M === 'POST') {
        await db.prepare('UPDATE boosts SET hide_src = ? WHERE id = ? AND label_only = 1').bind(body.hide ? 1 : 0, +a.split('/')[1]).run();
        return json({ ok: true });
      }
      if (/^boosts\/\d+\/stop$/.test(a) && M === 'POST') {
        await db.prepare('UPDATE boosts SET stopped = 1 WHERE id = ?').bind(+a.split('/')[1]).run();
        return json({ ok: true });
      }
      if (a === 'online' && M === 'GET') {
        const rows = (await db.prepare('SELECT id, name, email, username, avatar_v, last_seen, last_page, last_ip, country, balance, lifetime, banned, trusted, frozen, linked_to, link_ok, created_at FROM users WHERE last_seen > ? ORDER BY last_seen DESC LIMIT 200').bind(now() - ONLINE_MS).all()).results || [];
        for (const r of rows) {
          const d = await db.prepare('SELECT info, country FROM devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT 1').bind(r.id).first();
          let i = {}; try { i = d ? JSON.parse(d.info) : {}; } catch (e) {}
          r.device = [i.type, i.model].filter(Boolean).join(' · '); r.browser = i.browser || '';
          r.admin = isAdmin(env, r);
          r.risk = (await db.prepare('SELECT COUNT(*) AS n FROM risk WHERE user_id = ? AND created_at > ?').bind(r.id, now() - 30 * DAY).first()).n;
        }
        const today = (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_seen > ?').bind(now() - DAY).first()).n;
        return json({ rows, today, window_min: ONLINE_MS / 6e4 });
      }
      if (a === 'invite-requests' && M === 'GET') {
        const rows = (await db.prepare("SELECT r.*, u.name, u.email FROM invite_requests r JOIN users u ON u.id = r.user_id ORDER BY CASE r.status WHEN 'requested' THEN 0 ELSE 1 END, r.id DESC LIMIT 60").all()).results || [];
        return json({ rows });
      }
      if (/^invite-requests\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1], r = await db.prepare("SELECT * FROM invite_requests WHERE id = ? AND status = 'requested'").bind(id).first();
        if (!r) return fail('This request was already handled.');
        if (body.action === 'deny') {
          await db.prepare("UPDATE invite_requests SET status = 'denied', updated_at = ? WHERE id = ?").bind(now(), id).run();
          await notify(db, r.user_id, 'invite', 'Invite request declined', 'Your invite request' + (r.note ? ' for ' + r.note : '') + ' wasn\'t approved this time.');
          return json({ ok: true });
        }
        let code;
        for (let k = 0; k < 6; k++) { code = 'MINT' + rand(3).toUpperCase(); if (!(await db.prepare('SELECT 1 FROM invites WHERE code = ?').bind(code).first()) && !(await referrerByCode(db, code))) break; }
        await db.prepare('INSERT INTO invites(code, max_uses, note, owner_id, created_at) VALUES(?,?,?,?,?)').bind(code, 1, clip('For ' + (r.note || 'a friend'), 60), r.user_id, now()).run();
        await db.prepare("UPDATE invite_requests SET status = 'approved', code = ?, updated_at = ? WHERE id = ?").bind(code, now(), id).run();
        await notify(db, r.user_id, 'invite', 'Invite approved: ' + code, 'Send your friend the code ' + code + ' or the link on your Invite page. It works once.');
        return json({ ok: true, code });
      }
      if (a === 'invites' && M === 'GET') {
        const rows = (await db.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 100').all()).results || [];
        return json({ rows });
      }
      if (a === 'invites' && M === 'POST') {
        let code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!code) code = 'MINT' + rand(3).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (code.length < 4 || code.length > 20) return fail('Use 4 to 20 letters or numbers for the code.');
        const max = Math.round(Number(body.max_uses) || 1);
        if (max < 1 || max > 10000) return fail('Uses must be between 1 and 10,000.');
        if (await referrerByCode(db, code) || await db.prepare('SELECT 1 FROM invites WHERE code = ?').bind(code).first()) return fail('That code is already taken.');
        await db.prepare('INSERT INTO invites(code, max_uses, note, created_at) VALUES(?,?,?,?)').bind(code, max, clip(body.note, 60), now()).run();
        return json({ ok: true, code });
      }
      if (/^invites\/[A-Z0-9]+\/(on|off)$/.test(a) && M === 'POST') {
        const [, code, st] = a.split('/');
        await db.prepare('UPDATE invites SET active = ? WHERE code = ?').bind(st === 'on' ? 1 : 0, code).run();
        return json({ ok: true });
      }
      if (a === 'webhook-test' && M === 'POST') {
        const r = body.which === 'offers' ? await postOffer(db, u.id, 520, 'Torox', 'Monopoly Go', true) : await postPayout(db, { user_id: u.id, amount: 500, method: 'sol' }, '', true);
        return r.ok ? json({ ok: true }) : fail(r.error || 'Could not reach Discord.');
      }
      if (a === 'payout-check' && M === 'POST') {
        const r = await checkPayouts(env, db);
        return json({ ok: true, ...r });
      }
      if (/^cashouts\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1], note = clip(body.note, 200);
        const c = await db.prepare("SELECT * FROM cashouts WHERE id = ? AND status IN ('requested','approved')").bind(id).first();
        if (!c) return fail('This cash out was already handled.');
        if (body.action === 'approve') {
          // Reviewed and cleared; the owner still sends the money and marks it paid.
          if (c.status === 'approved') return fail('This cash out is already approved.');
          await db.prepare("UPDATE cashouts SET status = 'approved', approved_by = ?, updated_at = ? WHERE id = ? AND status = 'requested'").bind(u.id, now(), id).run();
          return json({ ok: true });
        }
        if (body.action === 'paid') {
          const hash = CRYPTO.includes(c.method) ? (note.match(/\b(0x[a-fA-F0-9]{64}|[a-fA-F0-9]{64}|[1-9A-HJ-NP-Za-km-z]{80,90})\b/) || [])[0] || null : null;
          await db.batch([db.prepare("UPDATE cashouts SET status = 'paid', note = ?, tx_hash = COALESCE(?, tx_hash), updated_at = ? WHERE id = ?").bind(note, hash, now(), id), db.prepare("UPDATE tx SET status = 'approved' WHERE source = 'cashout' AND ext_id = ?").bind('c:' + id)]);
        } else if (body.action === 'reject') {
          await db.batch([db.prepare("UPDATE cashouts SET status = 'rejected', note = ?, updated_at = ? WHERE id = ?").bind(note, now(), id), db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').bind(c.amount, c.user_id), db.prepare("UPDATE tx SET status = 'reversed', label = label || ' (returned)' WHERE source = 'cashout' AND ext_id = ?").bind('c:' + id)]);
        } else if (body.action === 'forfeit') {
          // Rules violation: the cash out is cancelled and the money is NOT returned to the member's balance.
          if (note.length < 3) return fail('Give a reason. The member sees it.');
          await db.batch([db.prepare("UPDATE cashouts SET status = 'forfeited', note = ?, updated_at = ? WHERE id = ?").bind(note, now(), id), db.prepare("UPDATE tx SET status = 'approved', label = label || ' (forfeited)' WHERE source = 'cashout' AND ext_id = ?").bind('c:' + id)]);
        } else return fail('Unknown action');
        const mn = METHODS[c.method] ? METHODS[c.method].n : c.method;
        if (body.action === 'paid') {
          let h2 = (await db.prepare('SELECT tx_hash FROM cashouts WHERE id = ?').bind(id).first() || {}).tx_hash;
          if (!h2 && CRYPTO.includes(c.method) && s.auto_detect) {
            // No transaction ID pasted: look it up on the blockchain (owner already confirmed it was sent).
            try { const pr = await cryptoPrices(env); if (pr[c.method]) h2 = (await findPayment(env, db, s, { ...c, status: 'paid' }, pr[c.method], true)).hash || null; } catch (e) {}
            if (h2) await db.prepare('UPDATE cashouts SET tx_hash = ? WHERE id = ? AND tx_hash IS NULL').bind(h2, id).run();
          }
          if (h2 || !CRYPTO.includes(c.method) || !s.auto_detect) await postPayout(db, c, h2);
          else await db.prepare('UPDATE cashouts SET feed_pending = 1 WHERE id = ?').bind(id).run(); // posted once the payment shows up (or after 30 min)
        }
        if (body.action === 'paid') await notify(db, c.user_id, 'cashout_paid', 'Cash out sent: ' + usd(c.amount), 'Your ' + mn + ' cash out was paid.' + (CRYPTO.includes(c.method) && /\b(0x[a-fA-F0-9]{64}|[a-fA-F0-9]{64}|[1-9A-HJ-NP-Za-km-z]{80,90})\b/.test(note) ? ' Tap to see the transaction.' : note ? ' Reference: ' + note : ''));
        else if (body.action === 'reject') await notify(db, c.user_id, 'cashout_rejected', 'Cash out rejected', usd(c.amount) + ' was returned to your balance.' + (note ? ' Reason: ' + note : ''));
        else await notify(db, c.user_id, 'cashout_forfeited', 'Cash out forfeited', 'Your ' + usd(c.amount) + ' cash out was forfeited. Reason: ' + note);
        return json({ ok: true });
      }
      if (a === 'users' && M === 'GET') {
        const q = '%' + (new URL(request.url).searchParams.get('q') || '') + '%';
        const rows = (await db.prepare("SELECT id, email, name, balance, lifetime, ref_earned, banned, trusted, frozen, linked_to, link_ok, signup_ip, country, created_at, last_seen, is_mod, via_invite, referred_by FROM users WHERE email LIKE ? OR name LIKE ? OR CAST(id AS TEXT) = ? ORDER BY id DESC LIMIT 100").bind(q, q, q.slice(1, -1)).all()).results || [];
        for (const r of rows) { r.admin = isAdmin(env, r); r.mod = isMod(env, r); if (r.referred_by) { const rf = await db.prepare('SELECT name FROM users WHERE id = ?').bind(r.referred_by).first(); r.ref_name = rf ? rf.name : ''; } r.linked = (await linkedAccounts(db, r.id)).length; r.risk = (await db.prepare('SELECT COUNT(*) AS n FROM risk WHERE user_id = ? AND created_at > ?').bind(r.id, now() - 30 * DAY).first()).n; }
        return json({ rows });
      }
      if (/^users\/\d+$/.test(a) && M === 'GET') {
        const id = +a.split('/')[1];
        const user = await db.prepare('SELECT id, email, name, username, bio, avatar_v, is_mod, release_access, balance, lifetime, ref_earned, banned, trusted, frozen, frozen_note, linked_to, link_ok, signup_ip, country, created_at, referred_by, via_invite, google_sub IS NOT NULL AS google FROM users WHERE id = ?').bind(id).first();
        if (!user) return fail('Member not found', 404);
        const logins = (await db.prepare('SELECT ip, device, country, ua, kind, created_at FROM logins WHERE user_id = ? ORDER BY id DESC LIMIT 30').bind(id).all()).results || [];
        const cashouts = (await db.prepare('SELECT id, method, dest, amount, status, created_at, ip, country FROM cashouts WHERE user_id = ? ORDER BY id DESC LIMIT 20').bind(id).all()).results || [];
        const risk = (await db.prepare('SELECT kind, detail, created_at FROM risk WHERE user_id = ? ORDER BY id DESC LIMIT 40').bind(id).all()).results || [];
        const devices = (await db.prepare('SELECT fp, device, info, ip, country, ua, first_seen, last_seen FROM devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT 10').bind(id).all()).results || [];
        for (const d of devices) {
          try { d.info = JSON.parse(d.info); } catch (e) { d.info = {}; }
          d.shared_fp = (await db.prepare('SELECT DISTINCT u.id, u.name FROM logins l JOIN users u ON u.id = l.user_id WHERE l.fp = ? AND l.user_id != ? LIMIT 10').bind(d.fp, id).all()).results || [];
          d.shared_dev = d.device ? (await db.prepare('SELECT DISTINCT u.id, u.name FROM logins l JOIN users u ON u.id = l.user_id WHERE l.device = ? AND l.user_id != ? LIMIT 10').bind(d.device, id).all()).results || [] : [];
        }
        if (user.referred_by) { const rf = await db.prepare('SELECT id, name FROM users WHERE id = ?').bind(user.referred_by).first(); user.referrer = rf ? { id: rf.id, name: rf.name } : null; }
        return json({ user, linked: await linkedAccounts(db, id), logins, cashouts, risk, devices });
      }
      if (/^users\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1];
        if (body.action === 'mod' || body.action === 'unmod') {
          const t = await db.prepare('SELECT email FROM users WHERE id = ?').bind(id).first();
          if (!t) return fail('Member not found', 404);
          if (isAdmin(env, t)) return fail('Owners already have full access.');
          await db.prepare('UPDATE users SET is_mod = ? WHERE id = ?').bind(body.action === 'mod' ? 1 : 0, id).run();
          return json({ ok: true });
        }
        if (body.action === 'ban' || body.action === 'unban') {
          await db.prepare('UPDATE users SET banned = ? WHERE id = ?').bind(body.action === 'ban' ? 1 : 0, id).run();
          if (body.action === 'ban') await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
          return json({ ok: true });
        }
        if (body.action === 'resetstats') {
          // Permanently wipes a member's money history (e.g. the owner's test account). The account itself stays.
          if (body.confirm !== 'RESET') return fail('Type RESET to confirm.');
          await db.batch([
            db.prepare('DELETE FROM release_images WHERE request_id IN (SELECT id FROM release_requests WHERE user_id = ?)').bind(id),
            db.prepare('DELETE FROM release_requests WHERE user_id = ?').bind(id),
            db.prepare('DELETE FROM tx WHERE user_id = ?').bind(id),
            db.prepare('DELETE FROM cashouts WHERE user_id = ?').bind(id),
            db.prepare('DELETE FROM daily WHERE user_id = ?').bind(id),
            db.prepare('DELETE FROM clicks WHERE user_id = ?').bind(id),
            db.prepare('DELETE FROM notes WHERE user_id = ?').bind(id),
            db.prepare('UPDATE users SET balance = 0, lifetime = 0, ref_earned = 0 WHERE id = ?').bind(id),
          ]);
          return json({ ok: true });
        }
        // Clear every fraud flag and let the member cash out: wipes their flag history, unfreezes them,
        // allows linked accounts, and marks them trusted so the automatic checks don't freeze them again.
        if (body.action === 'manualpay') {
          if (!owner) return fail('Only the owner can do this.', 403);
          const err = await manualPayout(env, db, s, id, Math.round(Number(body.amount)), String(body.method || ''), clip(body.dest, 200).trim(), clip(body.note, 300).trim());
          return err ? fail(err) : json({ ok: true });
        }
        if (body.action === 'clearflags') {
          const was = await db.prepare('SELECT frozen FROM users WHERE id = ?').bind(id).first();
          if (!was) return fail('Member not found', 404);
          await db.batch([
            db.prepare('DELETE FROM risk WHERE user_id = ?').bind(id),
            db.prepare("UPDATE users SET frozen = 0, frozen_note = '', linked_to = NULL, link_ok = 1, trusted = 1 WHERE id = ?").bind(id),
          ]);
          if (was.frozen) await notify(db, id, 'unfrozen', 'Your withdrawals are back on', 'The security check is done. You can cash out again.');
          return json({ ok: true });
        }
        if (body.action === 'allowalt' || body.action === 'blockalt') {
          const ok = body.action === 'allowalt';
          await db.prepare('UPDATE users SET link_ok = ?, linked_to = ? WHERE id = ?').bind(ok ? 1 : 0, null, id).run();
          if (!ok) await linkCheck(env, db, id);
          return json({ ok: true });
        }
        if (body.action === 'freeze' || body.action === 'unfreeze') {
          const f = body.action === 'freeze';
          await db.prepare('UPDATE users SET frozen = ?, frozen_note = ? WHERE id = ?').bind(f ? 1 : 0, f ? clip(body.note, 200) : '', id).run();
          await notify(db, id, f ? 'frozen' : 'unfrozen', f ? 'Your withdrawals are frozen' : 'Your withdrawals are back on', f ? 'We\'re doing a quick security check. Contact support and we\'ll get you sorted.' : 'The security check is done. You can cash out again.');
          return json({ ok: true });
        }
        if (['relallow', 'relblock', 'reldefault'].includes(body.action)) {
          await db.prepare('UPDATE users SET release_access = ? WHERE id = ?').bind(body.action === 'relallow' ? 1 : body.action === 'relblock' ? -1 : 0, id).run();
          return json({ ok: true });
        }
        if (body.action === 'trust' || body.action === 'untrust') {
          await db.prepare('UPDATE users SET trusted = ? WHERE id = ?').bind(body.action === 'trust' ? 1 : 0, id).run();
          return json({ ok: true });
        }
        if (body.action === 'clearprofile') {
          await db.batch([db.prepare('DELETE FROM avatars WHERE user_id = ?').bind(id), db.prepare("UPDATE users SET avatar_v = 0, username = NULL, bio = '' WHERE id = ?").bind(id)]);
          return json({ ok: true });
        }
        if (body.action === 'adjust') {
          const amt = Math.round(Number(body.amount));
          if (!Number.isInteger(amt) || amt === 0 || Math.abs(amt) > 1e7) return fail('Enter an amount in cents, like 250 or -100.');
          await credit(db, s, { userId: id, kind: 'adjust', amount: amt, source: 'adjust', extId: rand(8), label: clip(body.note, 100) || 'Balance adjustment' });
          return json({ ok: true });
        }
        return fail('Unknown action');
      }
      if (a === 'walls' && M === 'GET') {
        const rows = ((await db.prepare('SELECT * FROM walls ORDER BY sort, id').all()).results || []).map(({ sign_secret, feed_hidden, feed_hidden_cats, ...w }) => ({ ...w, signed: !!sign_secret, hidden_n: jparse(feed_hidden, []).length + jparse(feed_hidden_cats, []).length }));
        return json({ rows });
      }
      if (a === 'walls' && M === 'POST') {
        const name = clip(body.name, 40), kind = body.kind === 'surveys' ? 'surveys' : 'offers';
        // Walls use different placeholders for the member ID; turn the common ones into {uid}.
        let url = clip(body.url, 600).trim().replace(/^http:\/\//i, 'https://');
        url = url.replace(/\{\s*(user_?id|userid|uid|sub_?id|subid|player_?id|external_?id|USER_?ID|USERID|UID|SUB_?ID|SUBID)\s*\}|\[\s*(user_?id|userid|uid|sub_?id|subid|USER_?ID|USERID|UID|SUB_?ID|SUBID)\s*\]|%(user_?id|userid|uid|subid|USER_?ID|USERID|UID|SUBID)%|\$\{?(user_?id|uid|USER_?ID|UID)\}?|\{\{\s*(user_?id|uid|USER_?ID|UID)\s*\}\}|YOUR_?USER_?ID|USER_?ID_?HERE/g, '{uid}');
        const color = /^#[0-9a-fA-F]{6}$/.test(body.color || '') ? body.color : '#3d5cff';
        let rate = Number(body.usd_per_unit);
        if (body.locked && !clip(body.url, 600).trim() && !(rate > 0)) rate = 0.001;
        if (name.length < 2) return fail('Give the wall a name.');
        // A locked wall with no link is a placeholder: it only shows as "Coming soon".
        const placeholder = !!body.locked && !url;
        if (!placeholder && body.id && !url) { const cur = await db.prepare('SELECT url FROM walls WHERE id = ?').bind(body.id).first(); if (cur && !cur.url) return fail('Add the wall link before unlocking this placeholder.'); }
        if (!placeholder && !/^https:\/\/[^\s]+$/.test(url)) return fail('The wall link must start with https://');
        if (!placeholder && !url.includes('{uid}')) return fail('Put {uid} in the wall link where the member\'s ID goes, e.g. https://wall.com/?app=123&user_id={uid}. Your wall\'s dashboard shows the link with its own placeholder like [USER_ID]; that works too.');
        if (!(rate > 0 && rate <= 100)) return fail('Enter how many dollars one unit of the wall\'s currency is worth, like 0.001.');
        const ips = clip(body.ips, 1000).split(/[\s,]+/).filter(Boolean).join(', ');
        const signNew = clip(body.sign_secret, 200), signClear = !!body.sign_clear;
        const feedUrl = clip(body.feed_url, 600);
        if (feedUrl && !/^https:\/\//.test(feedUrl)) return fail('The offer feed link must start with https://');
        if (ips && !/^[0-9a-fA-F:.*,\s]+$/.test(ips)) return fail('Allowed IPs should look like 1.2.3.4, separated by commas.');
        if (body.id) {
          await db.prepare('UPDATE walls SET name = ?, url = ?, kind = ?, color = ?, usd_per_unit = ?, enabled = ?, sort = ?, ips = ? WHERE id = ?').bind(name, url, kind, color, rate, body.enabled ? 1 : 0, Number(body.sort) || 0, ips, body.id).run();
          if (signNew || signClear) await db.prepare('UPDATE walls SET sign_secret = ? WHERE id = ?').bind(signClear ? '' : signNew, body.id).run();
          if (body.is_new !== undefined) await db.prepare('UPDATE walls SET is_new = ? WHERE id = ?').bind(body.is_new ? 1 : 0, body.id).run();
          if (body.locked !== undefined) await db.prepare('UPDATE walls SET locked = ? WHERE id = ?').bind(body.locked ? 1 : 0, body.id).run();
          if (body.feed_url !== undefined) { await db.prepare('UPDATE walls SET feed_url = ? WHERE id = ?').bind(feedUrl, body.id).run(); await db.prepare('DELETE FROM feed_cache WHERE wall_id = ?').bind(body.id).run(); }
        } else {
          let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'wall';
          if (await db.prepare('SELECT 1 FROM walls WHERE slug = ?').bind(slug).first()) slug += '-' + rand(2);
          await db.prepare('INSERT INTO walls(slug, name, kind, url, color, usd_per_unit, secret, enabled, sort, created_at, ips, sign_secret, feed_url) VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?)').bind(slug, name, kind, url, color, rate, rand(16), Number(body.sort) || 0, now(), ips, signNew, feedUrl).run();
          if (body.is_new) await db.prepare('UPDATE walls SET is_new = 1 WHERE slug = ?').bind(slug).run();
          if (body.locked) await db.prepare('UPDATE walls SET locked = 1 WHERE slug = ?').bind(slug).run();
        }
        return json({ ok: true });
      }
      if (/^walls\/\d+\/logo$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1];
        if (!(await db.prepare('SELECT 1 FROM walls WHERE id = ?').bind(id).first())) return fail('Wall not found', 404);
        if (body.remove) { await db.batch([db.prepare('DELETE FROM wall_logos WHERE wall_id = ?').bind(id), db.prepare('UPDATE walls SET logo_v = 0 WHERE id = ?').bind(id)]); return json({ ok: true }); }
        const img = decodeImage(body.image, 200000);
        if (!img) return fail('That logo could not be used. Try a PNG, JPG or WebP under 200 KB.');
        const v = now();
        await db.batch([db.prepare('INSERT INTO wall_logos(wall_id, mime, data) VALUES(?,?,?) ON CONFLICT(wall_id) DO UPDATE SET mime = excluded.mime, data = excluded.data').bind(id, img.mime, img.b64), db.prepare('UPDATE walls SET logo_v = ? WHERE id = ?').bind(v, id)]);
        return json({ ok: true, logo_v: v });
      }
      if (/^walls\/\d+\/(secret|delete)$/.test(a) && M === 'POST') {
        const [, id, act] = a.split('/');
        if (act === 'secret') await db.prepare('UPDATE walls SET secret = ? WHERE id = ?').bind(rand(16), +id).run();
        else await db.batch([db.prepare('DELETE FROM walls WHERE id = ?').bind(+id), db.prepare('DELETE FROM wall_logos WHERE wall_id = ?').bind(+id)]);
        return json({ ok: true });
      }
      if (a === 'settings' && M === 'GET') return json({ settings: { ...s, discord_client_secret: '', payout_webhook: '', offers_webhook: '' }, webhook_set: WEBHOOK_RE.test(s.payout_webhook || ''), offers_hook_set: WEBHOOK_RE.test(s.offers_webhook || ''), discord_secret_set: !!dcCreds(env, s).secret, discord_env: !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET), discord_ready: !!(dcCreds(env, s).id && dcCreds(env, s).secret), allMethods: Object.entries(METHODS).map(([id, m]) => ({ id, n: m.n })) });
      if (a === 'settings' && M === 'POST') {
        const stmts = [];
        for (const k of Object.keys(DEFAULTS)) {
          if (body[k] === undefined) continue;
          let v = body[k];
          if (k === 'methods') v = [].concat(v).map(String).filter((x) => METHODS[x]).join(',');
          else if (k === 'ann_v') v = now();
          else if (k === 'payout_from_eth') { v = String(v || '').trim(); if (v && !/^0x[a-fA-F0-9]{40}$/.test(v)) return fail('Your Ethereum sending address should start with 0x and be 42 characters.'); }
          else if (k === 'sol_rpc_url') { v = String(v || '').trim(); if (v && !/^https:\/\/[^\s<>"']{5,300}$/.test(v)) return fail('The Solana RPC link must start with https://.'); }
          else if (k === 'payout_from_sol') { v = String(v || '').trim(); if (v && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) return fail('That is not a valid Solana address.'); }
          else if (k === 'ann_title') v = clip(String(v || '').trim(), 80);
          else if (k === 'ann_text') v = clip(String(v || '').trim(), 240);
          else if (k === 'ann_label') v = clip(String(v || '').trim(), 30);
          else if (k === 'ann_style') { v = String(v); if (!['mint', 'blue', 'gold', 'red', 'purple'].includes(v)) v = 'mint'; }
          else if (k === 'ann_link') { v = String(v || '').trim(); if (v && !/^(https:\/\/[^\s<>"']{3,300}|#[a-z0-9-]{1,40})$/i.test(v)) return fail('The announcement link must start with https:// or be a page like #offers.'); }
          else if (k === 'discord_client_id') { v = String(v || '').trim(); if (v && !/^\d{17,20}$/.test(v)) return fail('The Discord Client ID is a long number (17 to 20 digits).'); }
          else if (k === 'offers_webhook') { v = String(v || '').trim(); if (!v) continue; if (v === '-') v = ''; else if (!WEBHOOK_RE.test(v)) return fail('Paste a Discord webhook link. It starts with https://discord.com/api/webhooks/'); }
          else if (k === 'payout_webhook') { v = String(v || '').trim(); if (!v) continue; if (v === '-') v = ''; else if (!WEBHOOK_RE.test(v)) return fail('Paste a Discord webhook link. It starts with https://discord.com/api/webhooks/'); }
          else if (k === 'discord_client_secret') { v = String(v || '').trim(); if (!v) continue; if (v === '-') v = ''; else if (!/^[A-Za-z0-9_-]{20,80}$/.test(v)) return fail('That does not look like a Discord Client Secret. Copy it again from the OAuth2 page.'); }
          else if (k === 'discord_guild_id') { v = String(v || '').trim(); if (v && !/^\d{17,20}$/.test(v)) return fail('The Discord server ID is a long number (17 to 20 digits).'); }
          else if (k === 'discord_url') { v = String(v || '').trim(); if (v && !/^https:\/\/(discord\.gg|(www\.)?discord\.com\/invite)\/[A-Za-z0-9-]{2,40}\/?$/.test(v)) return fail('Use a Discord invite link like https://discord.gg/abc123.'); }
          else { v = Math.round(Number(v)); if (!Number.isFinite(v) || v < 0 || v > 1e7) return fail('Check the value for ' + k.replace(/_/g, ' ') + '.'); if (/^ref_pct/.test(k) && v > 50) return fail('Referral share can be at most 50%.'); }
          stmts.push(db.prepare('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, String(v)));
        }
        if (stmts.length) await db.batch(stmts);
        return json({ ok: true });
      }
      if (a === 'releases' && M === 'GET') {
        const st = ['requested', 'approved', 'denied'].includes(new URL(request.url).searchParams.get('status')) ? new URL(request.url).searchParams.get('status') : 'requested';
        const rows = (await db.prepare("SELECT r.*, t.amount, t.label, t.status AS tx_status, t.created_at AS earned_at, t.release_at, u.name, u.email, u.lifetime, u.created_at AS joined, u.trusted, u.banned, (SELECT COUNT(*) FROM release_requests x WHERE x.user_id = r.user_id AND x.status = 'approved') AS approved_before FROM release_requests r JOIN tx t ON t.id = r.tx_id JOIN users u ON u.id = r.user_id WHERE r.status = ? ORDER BY r.id " + (st === 'requested' ? 'ASC' : 'DESC') + ' LIMIT 100').bind(st).all()).results || [];
        for (const r of rows) { r.images = ((await db.prepare('SELECT id FROM release_images WHERE request_id = ? ORDER BY id').bind(r.id).all()).results || []).map((x) => x.id); r.budget = await releaseUsage(db, s, r.user_id); }
        return json({ rows });
      }
      if (/^releases\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1], note = clip(body.note, 300);
        const r = await db.prepare("SELECT * FROM release_requests WHERE id = ? AND status = 'requested'").bind(id).first();
        if (!r) return fail('This request was already handled.');
        if (body.action === 'approve') {
          const t = await db.prepare('SELECT * FROM tx WHERE id = ?').bind(r.tx_id).first();
          if (s.release_budget_cents > 0 && !body.force) { const ru = await releaseUsage(db, s, r.user_id); if (ru.used + t.amount > ru.budget) return fail('Approving this would take the member past their ' + usd(ru.budget) + ' monthly early release budget (' + usd(Math.max(0, ru.budget - ru.used)) + ' left this month).', 409); }
          const up = await db.prepare("UPDATE tx SET status = 'approved' WHERE id = ? AND status = 'pending'").bind(r.tx_id).run();
          if (up.meta && up.meta.changes) await applyApproved(db, s, t);
          await db.prepare("UPDATE release_requests SET status = 'approved', admin_note = ?, updated_at = ? WHERE id = ?").bind(note, now(), id).run();
          await notify(db, r.user_id, 'release_ok', 'Early release approved', usd(t.amount) + ' from "' + offerName(t.label) + '" is now in your balance.' + (note ? ' ' + note : ''), t.id);
          return json({ ok: true, released: !!(up.meta && up.meta.changes) });
        }
        if (body.action === 'deny') {
          await db.prepare("UPDATE release_requests SET status = 'denied', admin_note = ?, updated_at = ? WHERE id = ?").bind(note, now(), id).run();
          const tt = await db.prepare('SELECT label, amount FROM tx WHERE id = ?').bind(r.tx_id).first();
          await notify(db, r.user_id, 'release_no', 'Early release denied', '"' + offerName(tt && tt.label) + '" stays on hold.' + (note ? ' Reason: ' + note : ''), r.tx_id);
          return json({ ok: true });
        }
        return fail('Unknown action');
      }
      // Staff can release a held offer reward straight away, without the member asking or sending proof.
      if (/^conversions\/\d+\/release$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1];
        const t = await db.prepare("SELECT * FROM tx WHERE id = ? AND kind != 'cashout'").bind(id).first();
        if (!t) return fail('Conversion not found', 404);
        if (t.status !== 'pending' || !(await releaseTx(db, s, t, 'Released by staff'))) return fail('This reward isn\'t on hold any more.');
        await notify(db, t.user_id, 'released', usd(t.amount) + ' is now available', '"' + offerName(t.label) + '" was released early and added to your balance.', t.id);
        return json({ ok: true });
      }
      // Owner sent a held offer's money by hand: release it, then record that amount as a paid cash out.
      if (/^conversions\/\d+\/manual$/.test(a) && M === 'POST') {
        if (!owner) return fail('Only the owner can do this.', 403);
        const id = +a.split('/')[1];
        const t = await db.prepare("SELECT * FROM tx WHERE id = ? AND kind != 'cashout'").bind(id).first();
        if (!t) return fail('Conversion not found', 404);
        if (!METHODS[String(body.method || '')]) return fail('Pick how you sent it.');
        if (await db.prepare("SELECT 1 FROM cashouts WHERE offer_tx = ? AND status = 'paid'").bind(id).first()) return fail('This offer is already marked as paid.');
        // Approved: the reward is already in their balance, so only take it off. Pending: release it first.
        if (t.status === 'approved') {
          const b = await db.prepare('SELECT balance FROM users WHERE id = ?').bind(t.user_id).first();
          if (!b || b.balance < t.amount) return fail('Their balance (' + usd(b ? b.balance : 0) + ') is lower than this offer. They may have cashed it out already.');
        } else if (t.status !== 'pending' || !(await releaseTx(db, s, t, 'Paid manually'))) return fail('This offer was reversed, so there is nothing to pay.');
        const err = await manualPayout(env, db, s, t.user_id, t.amount, String(body.method), clip(body.dest, 200).trim(), clip(body.note, 300).trim() || 'Paid manually for "' + offerName(t.label) + '"', id);
        return err ? fail(err) : json({ ok: true });
      }
      if (a === 'conversions' && M === 'GET') {
        const q = new URL(request.url).searchParams;
        const wall = clip(q.get('wall'), 60), st = ['approved', 'pending', 'reversed'].includes(q.get('status')) ? q.get('status') : '', who = clip(q.get('q'), 80), before = parseInt(q.get('before') || '0', 10) || 0;
        const where = ["t.kind = 'offer'"], args = [];
        if (wall) { where.push('t.source = ?'); args.push('wall:' + wall); }
        if (st) { where.push('t.status = ?'); args.push(st); }
        if (who) { where.push('(u.email LIKE ? OR u.name LIKE ? OR u.username LIKE ? OR CAST(u.id AS TEXT) = ?)'); args.push('%' + who + '%', '%' + who + '%', '%' + who + '%', who); }
        if (before) { where.push('t.id < ?'); args.push(before); }
        const rows = (await db.prepare(`SELECT t.id, t.user_id, t.amount, t.status, t.source, t.ext_id, t.label, t.created_at, t.release_at, u.name, u.email, u.username, u.avatar_v, u.banned, u.trusted, (SELECT 1 FROM cashouts c WHERE c.offer_tx = t.id AND c.status = 'paid') AS paid_manual
          FROM tx t JOIN users u ON u.id = t.user_id WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT 51`).bind(...args).all()).results || [];
        const more = rows.length > 50; if (more) rows.pop();
        const sum = async (since) => db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status != 'reversed' THEN amount ELSE 0 END),0) AS credited, COALESCE(SUM(CASE WHEN status = 'reversed' THEN amount ELSE 0 END),0) AS reversed, COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END),0) AS pending FROM tx WHERE kind = 'offer' AND created_at > ?" + (wall ? ' AND source = ?' : '')).bind(...(wall ? [since, 'wall:' + wall] : [since])).first();
        const d0 = new Date(); d0.setUTCHours(0, 0, 0, 0);
        const walls = (await db.prepare('SELECT slug, name, color FROM walls ORDER BY sort, id').all()).results || [];
        return json({ rows: rows.map((r) => ({ ...r, wall: r.source.startsWith('wall:') ? r.source.slice(5) : r.source, offer: String(r.label || '').split(': ').slice(1).join(': ') || r.label, wall_name: String(r.label || '').split(': ')[0], pub: pubName(r) })), more,
          totals: { today: await sum(d0.getTime()), week: await sum(now() - 7 * DAY), month: await sum(now() - 30 * DAY) }, walls });
      }
      if (/^feed\/\d+$/.test(a) && M === 'GET') {
        const w = await db.prepare('SELECT * FROM walls WHERE id = ?').bind(+a.split('/')[1]).first();
        if (!w || !w.feed_url) return fail('This wall has no offer feed.', 404);
        const f = await feedFor(db, w, new URL(request.url).searchParams.get('refresh') === '1');
        const clicks = ((await db.prepare('SELECT offer_id, COUNT(*) AS n FROM clicks WHERE wall = ? GROUP BY offer_id').bind(w.slug).all()).results || []).reduce((m, r) => ((m[r.offer_id] = r.n), m), {});
        return json({ wall: { id: w.id, name: w.name, usd_per_unit: w.usd_per_unit }, fetched_at: f.fetched_at, error: f.error, hidden: jparse(w.feed_hidden, []), hidden_cats: jparse(w.feed_hidden_cats, []),
          offers: f.offers.map((o) => ({ id: o.id, t: o.t, cat: o.cat, img: o.img, min: scaleCents(o.min, w), max: scaleCents(o.max, w), cc: o.cc.length > 6 ? o.cc.length + ' countries' : o.cc.join(', '), devices: o.devices, blocked: o.blocked.length, clicks: clicks[o.id] || 0 })) });
      }
      if (/^feed\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1];
        const hid = [].concat(body.hidden || []).map((x) => clip(x, 80)).slice(0, 2000), cats = [].concat(body.hidden_cats || []).map((x) => clip(x, 40)).slice(0, 100);
        await db.prepare('UPDATE walls SET feed_hidden = ?, feed_hidden_cats = ? WHERE id = ?').bind(JSON.stringify(hid), JSON.stringify(cats), id).run();
        return json({ ok: true });
      }
      if (a === 'support' && M === 'GET') {
        const st = new URL(request.url).searchParams.get('status') === 'closed' ? 'closed' : 'open';
        const rows = (await db.prepare(`SELECT t.user_id, t.last_id, t.last_at, t.unread, u.name, u.email, u.banned, l.body AS last_body, l.from_admin AS last_admin, COALESCE(th.status, 'open') AS status
          FROM (SELECT user_id, MAX(id) AS last_id, MAX(created_at) AS last_at, SUM(CASE WHEN from_admin = 0 AND seen = 0 THEN 1 ELSE 0 END) AS unread FROM support GROUP BY user_id) t
          JOIN users u ON u.id = t.user_id JOIN support l ON l.id = t.last_id LEFT JOIN support_threads th ON th.user_id = t.user_id
          WHERE COALESCE(th.status, 'open') = ? ORDER BY t.unread > 0 DESC, t.last_at DESC LIMIT 100`).bind(st).all()).results || [];
        return json({ rows });
      }
      if (/^support\/\d+$/.test(a) && M === 'GET') {
        const id = +a.split('/')[1];
        const user = await db.prepare('SELECT id, name, email, balance, lifetime, banned, created_at FROM users WHERE id = ?').bind(id).first();
        if (!user) return fail('Member not found', 404);
        const rows = ((await db.prepare('SELECT id, from_admin, body, created_at FROM support WHERE user_id = ? ORDER BY id DESC LIMIT 200').bind(id).all()).results || []).reverse();
        await db.prepare('UPDATE support SET seen = 1 WHERE user_id = ? AND from_admin = 0 AND seen = 0').bind(id).run();
        const th = await db.prepare('SELECT status, updated_at FROM support_threads WHERE user_id = ?').bind(id).first();
        return json({ user, status: th ? th.status : 'open', status_at: th ? th.updated_at : 0, messages: rows.map((r) => ({ id: r.id, admin: !!r.from_admin, t: r.body, at: r.created_at })) });
      }
      if (/^support\/\d+\/(close|reopen)$/.test(a) && M === 'POST') {
        const [, id, act] = a.split('/');
        if (!(await db.prepare('SELECT 1 FROM support WHERE user_id = ?').bind(+id).first())) return fail('No conversation with this member yet.', 404);
        const st = act === 'close' ? 'closed' : 'open';
        await db.batch([
          db.prepare('INSERT INTO support_threads(user_id, status, updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at').bind(+id, st, now()),
          db.prepare('UPDATE support SET seen = 1 WHERE user_id = ? AND from_admin = 0').bind(+id),
        ]);
        return json({ ok: true, status: st });
      }
      if (/^support\/\d+$/.test(a) && M === 'POST') {
        const id = +a.split('/')[1], t = clip(body.body, 2000);
        if (!t) return fail('Write a reply first.');
        if (!(await db.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first())) return fail('Member not found', 404);
        await db.prepare('INSERT INTO support(user_id, from_admin, body, created_at) VALUES(?, 1, ?, ?)').bind(id, t, now()).run();
        return json({ ok: true });
      }
      if (a === 'postbacks' && M === 'GET') {
        const rows = (await db.prepare('SELECT * FROM postbacks ORDER BY id DESC LIMIT 100').all()).results || [];
        return json({ rows });
      }
    }
    return fail('Not found', 404);
  } catch (e) {
    return fail('Something went wrong on our side. Try again in a moment.', 500);
  }
}
