import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import nodemailer from 'nodemailer';

const { Pool } = pg;
const scrypt = promisify(scryptCallback);
const PORT = Number(process.env.PORT || 3001);
const APP_ORIGIN = new URL(process.env.APP_ORIGIN || 'https://kas.bpservice.web.id').origin;
const RECEIPT_STORAGE_DIR = process.env.RECEIPT_STORAGE_DIR || '/opt/cashflow-receipts';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL wajib diatur untuk layanan akun CashFlow.');
if (process.env.NODE_ENV === 'production' && new URL(APP_ORIGIN).protocol !== 'https:') throw new Error('APP_ORIGIN produksi harus memakai HTTPS.');
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY = 12 * 1024 * 1024;
const MAX_BATCH = 20000;
const DOCUMENT_KEYS = new Set([
  'aruskas_shortcuts_v3_fixed', 'aruskas_catmem_v1', 'aruskas_pocketmem_v1', 'aruskas_titlemem_v1',
  'aruskas_deleted_categories_v1', 'aruskas_category_records_v1',
  'aruskas_budget_pockets_v1', 'aruskas_budget_transfers_v1',
  'aruskas_free_balance_adjustments_v1', 'aruskas_savings_goals_v1',
  'aruskas_share_wa_prefs_v1', 'aruskas_add_action_v1', 'aruskas_pocket_order_v1',
  'aruskas_payday_date_v1', 'aruskas_cleared', 'aruskas_pockets_cleared',
  'aruskas_wallets_v1', 'aruskas_recurring_v1', 'aruskas_onboarding_v1',
  'aruskas_family_prefs_v1'
]);
const ST_DOC_KEYS = ['aruskas_st_sessions_v1', 'aruskas_st_mode', 'aruskas_receipt_destination'];
const SAFE_RECEIPT_ID = /^[A-Za-z0-9_-]{4,80}$/;
const DEFAULT_EXPENSE_CATS = [
  'Dapur & Bahan Makanan', 'Makan & Minum', 'Jajan & Nongkrong', 'Kebutuhan Rumah',
  'Tagihan & Utilitas', 'Transportasi', 'Anak & Pendidikan', 'Kesehatan',
  'Belanja & Pakaian', 'Sosial & Sedekah', 'Hiburan & Hobi', 'Cicilan & Finansial', 'Lainnya'
];
const DEFAULT_INCOME_CATS = ['Gaji', 'Usaha & Jualan', 'Bonus', 'Pemasukan'];
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8, idleTimeoutMillis: 30000 });
let mailer;
const SECURE_COOKIE = new URL(APP_ORIGIN).protocol === 'https:';
// Origin tambahan (APK Capacitor: https://localhost) untuk CORS + Bearer token.
const EXTRA_ORIGINS = String(process.env.EXTRA_ORIGINS || '').split(',').map(item => item.trim()).filter(Boolean);
const ALLOWED_ORIGINS = new Set([APP_ORIGIN, ...EXTRA_ORIGINS]);
const isAllowedOrigin = origin => !!origin && ALLOWED_ORIGINS.has(origin);
const isExtraOrigin = origin => isAllowedOrigin(origin) && origin !== APP_ORIGIN;
function applyCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (!isAllowedOrigin(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  return true;
}

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const opaqueToken = () => randomBytes(32).toString('base64url');
const tokenHash = token => sha256(token);
const emailOk = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
const json = (res, status, data, extra = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(JSON.stringify(data));
};

function cookieOptions() {
  return `Path=/; HttpOnly;${SECURE_COOKIE ? ' Secure;' : ''} SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}`;
}
function setSession(res, token) { res.setHeader('Set-Cookie', `aruskas_session=${token}; ${cookieOptions()}`); }
function clearSession(res) { res.setHeader('Set-Cookie', `aruskas_session=; Path=/; HttpOnly;${SECURE_COOKIE ? ' Secure;' : ''} SameSite=Lax; Max-Age=0`); }
function requestToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  const part = String(req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('aruskas_session='));
  return part ? part.slice('aruskas_session='.length) : '';
}
async function bodyJson(req) {
  let raw = '', size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Permintaan terlalu besar.'), { status: 413 });
    raw += chunk;
  }
  try { return JSON.parse(raw || '{}'); }
  catch { throw Object.assign(new Error('Format data tidak valid.'), { status: 400 }); }
}
function sendError(res, error) {
  const status = Number(error?.status) || 500;
  if (status >= 500) console.error('[CashFlow account]', error?.code || error?.message || 'internal_error');
  json(res, status, { error: status >= 500 ? 'Layanan akun sedang mengalami gangguan. Coba lagi nanti.' : error.message });
}
async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt}$${Buffer.from(key).toString('hex')}`;
}
async function passwordMatches(password, stored) {
  const [kind, n, r, p, salt, expectedHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(await scrypt(password, salt, expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 }));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function configuredMailer() {
  if (mailer) return mailer;
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASSWORD || !process.env.SMTP_FROM) {
    throw Object.assign(new Error('Email belum dikonfigurasi di server.'), { status: 503 });
  }
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    connectionTimeout: 10000,
    socketTimeout: 15000
  });
  return mailer;
}
async function sendAccountLink(email, token, purpose) {
  const url = new URL('/', APP_ORIGIN);
  url.searchParams.set('account_token', token);
  url.searchParams.set('account_action', purpose);
  const instruction = purpose === 'verify_email' ? 'Verifikasi alamat email akun ArusKas' : 'Atur ulang kata sandi ArusKas';
  await configuredMailer().sendMail({
    from: process.env.SMTP_FROM,
    to: email,
    subject: instruction,
    text: `${instruction}: ${url.toString()}\nTautan berlaku selama satu jam. Jika Anda tidak meminta ini, abaikan email ini.`,
    html: `<p>${instruction}.</p><p><a href="${url.toString()}">Lanjutkan</a></p><p>Tautan berlaku selama satu jam. Jika Anda tidak meminta ini, abaikan email ini.</p>`
  });
}
async function limitRequest(req, purpose, email = '') {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const subjects = [sha256(`${purpose}:ip:${ip}`)];
  if (email) subjects.push(sha256(`${purpose}:email:${email}`));
  const cutoff = new Date(Date.now() - 60 * 60 * 1000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM cashflow_auth_attempts WHERE attempted_at < $1', [cutoff]);
    for (const subject of subjects) {
      const count = await client.query('SELECT count(*)::int AS n FROM cashflow_auth_attempts WHERE subject_hash = $1 AND attempted_at >= $2', [subject, cutoff]);
      const limit = purpose === 'login' ? 20 : purpose === 'ingest' ? 300 : 5;
      if (count.rows[0].n >= limit) {
        await client.query('ROLLBACK');
        return false;
      }
    }
    for (const subject of subjects) await client.query('INSERT INTO cashflow_auth_attempts(subject_hash) VALUES ($1)', [subject]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}
async function currentAccount(req) {
  const token = requestToken(req);
  if (!token || token.length > 100) return null;
  const { rows } = await pool.query(
    `SELECT a.id, a.email FROM cashflow_sessions s
     JOIN cashflow_accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.email_verified_at IS NOT NULL`,
    [tokenHash(token)]
  );
  return rows[0] || null;
}
function requireSameOrigin(req) {
  if (!isAllowedOrigin(req.headers.origin)) throw Object.assign(new Error('Asal permintaan tidak valid.'), { status: 403 });
}
function validateTransaction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id || '');
  const title = String(raw.title || '');
  const amount = Number(raw.amount);
  if (!id || id.length > 120) return null;
  if (!title || title.length > 300) return null;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1e15) return null;
  if (!['income', 'expense'].includes(raw.type)) return null;
  const payload = JSON.stringify(raw);
  if (payload.length > 32000) return null;
  const updatedAt = raw.updatedAt ? new Date(raw.updatedAt) : null;
  if (updatedAt && !Number.isFinite(updatedAt.getTime())) return null;
  // Jam perangkat yang maju tidak boleh menghentikan sinkronisasi: cukup dipatok ke sekarang.
  const safeUpdatedAt = updatedAt ? new Date(Math.min(updatedAt.getTime(), Date.now())) : null;
  return { id, payload: JSON.parse(payload), updatedAt: safeUpdatedAt ? safeUpdatedAt.toISOString() : null };
}

function rejectReason(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'format transaksi tidak dikenali';
  const id = String(raw.id || '');
  if (!id || id.length > 120) return 'id transaksi kosong atau terlalu panjang';
  const title = String(raw.title || '');
  if (!title || title.length > 300) return 'judul kosong atau melebihi 300 karakter';
  const amount = Number(raw.amount);
  if (!Number.isSafeInteger(amount)) return 'nominal bukan bilangan bulat aman';
  if (amount < 0) return 'nominal negatif';
  if (amount > 1e15) return 'nominal terlalu besar (maks 1 kuadriliun)';
  if (!['income', 'expense'].includes(raw.type)) return 'tipe harus income atau expense';
  if (JSON.stringify(raw).length > 32000) return 'data transaksi terlalu besar';
  const updatedAt = raw.updatedAt ? new Date(raw.updatedAt) : null;
  if (updatedAt && !Number.isFinite(updatedAt.getTime())) return 'tanggal update tidak valid';
  return 'tidak valid';
}
const DUMMY_PASSWORD_HASH = await passwordHash('cashflow-invalid-account-password');

// ---- Model AI global (diatur akun Rohim di ST/ArusKas; berlaku semua aplikasi & akun) ----
// Urutan default: Fenrir -> AppVerse -> Sumopod. Sumopod hanya glm-5.3-flash.
const AI_SETTING_FILE = process.env.AI_SETTING_FILE || '/var/lib/ai-model/setting.json';
const AI_PROVIDER_ORDER = ['fenrir', 'appverse', 'sumopod'];
const AI_PROVIDER_LABELS = { fenrir: 'Fenrir (unlimited)', appverse: 'AppVerse', sumopod: 'Sumopod' };
const AI_PROVIDER_MODELS = {
  fenrir: 'deepseek/deepseek-v4.1-flash',
  appverse: 'tokenplan/deepseek-v4.1-flash-1214-censored',
  sumopod: 'glm-5.3-flash',
};
function readAiModelSetting() {
  try {
    const raw = JSON.parse(readFileSync(AI_SETTING_FILE, 'utf8'));
    const id = String(raw?.provider || '').toLowerCase();
    if (AI_PROVIDER_ORDER.includes(id)) return id;
  } catch {}
  return 'fenrir';
}
function writeAiModelSetting(provider, updatedBy) {
  mkdirSync(path.dirname(AI_SETTING_FILE), { recursive: true });
  writeFileSync(AI_SETTING_FILE, JSON.stringify({ provider, updatedAt: new Date().toISOString(), updatedBy: updatedBy || '' }, null, 2));
  try { chmodSync(AI_SETTING_FILE, 0o666); } catch {}
}
function getConfiguredAiProviders() {
  let sumopod = null;
  try {
    const list = JSON.parse(process.env.AI_PROVIDERS_JSON || '[]');
    const found = (Array.isArray(list) ? list : []).find(p => p && p.apiKey && p.model === 'glm-5.3-flash'
      && String(p.endpoint || '').replace(/\/+$/, '') === 'https://ai.sumopod.com/v1');
    if (found) {
      sumopod = { ...found, endpoint: 'https://ai.sumopod.com/v1', model: 'glm-5.3-flash', reasoningEffort: 'low', timeoutMs: found.timeoutMs || 15000 };
    }
  } catch {}
  const defs = {
    fenrir: { name: 'fenrir-deepseek', endpoint: 'http://127.0.0.1:8788/v1', apiKey: process.env.FENRIR_API_KEY || 'fenrir-local', model: AI_PROVIDER_MODELS.fenrir, reasoningEffort: 'low', timeoutMs: 20000 },
    appverse: { name: 'appverse-deepseek', endpoint: 'https://ai.appverse.id/v1', apiKey: process.env.APPVERSE_API_KEY || '', model: AI_PROVIDER_MODELS.appverse, reasoningEffort: 'low', timeoutMs: 45000 },
    sumopod,
  };
  const start = Math.max(0, AI_PROVIDER_ORDER.indexOf(readAiModelSetting()));
  return AI_PROVIDER_ORDER.slice(start).map(id => defs[id]).filter(p => p && p.apiKey);
}

async function callUpstreamAi({ messages, max_tokens = 400, temperature = 0.1, response_format = null }) {
  const providers = getConfiguredAiProviders();
  if (!providers.length) throw Object.assign(new Error('Layanan AI belum dikonfigurasi di server.'), { status: 503 });
  let lastErr = null;
  for (const provider of providers) {
    const endpoint = String(provider.endpoint).replace(/\/+$/, '') + '/chat/completions';
    const body = {
      model: provider.model,
      max_tokens: Math.min(1024, Math.max(16, Number(max_tokens) || 400)),
      temperature: typeof temperature === 'number' ? temperature : 0.1,
      messages
    };
    if (response_format) body.response_format = response_format;
    if (provider.reasoningEffort) body.reasoning_effort = provider.reasoningEffort;
    if (provider.thinkingDisabled) body.thinking = { type: 'disabled' };

    const timeoutMs = Number(provider.timeoutMs) || 12000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const startedAt = Date.now();
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${provider.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) {
        const errText = await res.text();
        lastErr = new Error(`AI provider ${provider.name} error (${res.status}): ${errText.slice(0, 200)}`);
        continue;
      }
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      if (!String(text).trim()) {
        lastErr = new Error(`AI provider ${provider.name} mengembalikan respon kosong.`);
        continue;
      }
      return { text, model: provider.model, provider: provider.name, usage: data?.usage || {}, latencyMs: Date.now() - startedAt };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err?.name === 'AbortError'
        ? new Error(`Koneksi ke ${provider.name} timeout (>${Math.round(timeoutMs / 1000)}s).`)
        : err;
    }
  }
  throw Object.assign(lastErr || new Error('Semua penyedia AI gagal merespons.'), { status: 502 });
}

const AI_DAILY_CALL_LIMIT = Number(process.env.AI_DAILY_CALL_LIMIT || 400);
const AI_DAILY_COST_IDR_LIMIT = Number(process.env.AI_DAILY_COST_IDR || 0);

async function aiQuotaExceeded(accountId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS calls, coalesce(sum(cost_idr), 0)::float8 AS cost_idr
     FROM cashflow_ai_usage
     WHERE account_id = $1 AND (created_at AT TIME ZONE 'Asia/Jakarta')::date = (now() AT TIME ZONE 'Asia/Jakarta')::date`,
    [accountId]
  );
  const usage = rows[0] || { calls: 0, cost_idr: 0 };
  if (AI_DAILY_CALL_LIMIT > 0 && usage.calls >= AI_DAILY_CALL_LIMIT) return true;
  if (AI_DAILY_COST_IDR_LIMIT > 0 && Number(usage.cost_idr) >= AI_DAILY_COST_IDR_LIMIT) return true;
  return false;
}

const IDR_PER_USD = Number(process.env.IDR_PER_USD || 16000);

function isDeepSeekPeakUtc(now = new Date()) {
  const day = now.getUTCDay(); // 0=Sun .. 6=Sat
  if (day === 0 || day === 6) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return (mins >= 60 && mins < 240) || (mins >= 360 && mins < 600);
}

function estimateAiCost(providerName, modelName, usage = {}, now = new Date()) {
  const isPeak = isDeepSeekPeakUtc(now);
  const promptTokens = Number(usage?.prompt_tokens) || 0;
  const cachedFromDetails = Number(usage?.prompt_tokens_details?.cached_tokens) || 0;
  const hitTokens = Number(usage?.prompt_cache_hit_tokens ?? cachedFromDetails) || 0;
  const missTokens = Number(usage?.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - hitTokens)) || 0;
  const outTokens = Number(usage?.completion_tokens) || 0;
  const totalTokens = Number(usage?.total_tokens) || (promptTokens + outTokens);

  let rateHit = 0.003, rateMiss = 0.15, rateOut = 0.60;
  if (String(providerName).includes('fenrir')) {
    rateHit = 0; rateMiss = 0; rateOut = 0; // paket unlimited
  } else if (String(providerName).includes('appverse')) {
    rateHit = 0.04; rateMiss = 0.04; rateOut = 0.12; // deepseek-v4.1-flash-1214-censored
  } else if (String(modelName).includes('gpt-6-luna')) {
    rateHit = 0.01; rateMiss = 0.10; rateOut = 0.50;
  } else if (String(providerName).includes('sumopod') && String(modelName).includes('deepseek-flash')) {
    rateHit = 0.003; rateMiss = 0.15; rateOut = 0.60;
  } else if (isPeak) {
    rateHit = 0.006; rateMiss = 0.30; rateOut = 1.20;
  }
  const costUsd = (hitTokens * rateHit + missTokens * rateMiss + outTokens * rateOut) / 1_000_000;
  const costIdr = costUsd * IDR_PER_USD;
  return { isPeak, promptTokens, hitTokens, missTokens, outTokens, totalTokens, costUsd, costIdr };
}

async function recordAiUsage(accountId, feature, aiResult) {
  if (!accountId || !aiResult) return null;
  const metrics = estimateAiCost(aiResult.provider, aiResult.model, aiResult.usage || {});
  await pool.query(
    `INSERT INTO cashflow_ai_usage(id, account_id, feature, provider, model, is_peak, prompt_tokens, cache_hit_tokens, cache_miss_tokens, completion_tokens, total_tokens, cost_usd, cost_idr, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      randomUUID(), accountId, String(feature || 'other').slice(0, 40),
      String(aiResult.provider || 'unknown').slice(0, 60), String(aiResult.model || 'unknown').slice(0, 60),
      metrics.isPeak, metrics.promptTokens, metrics.hitTokens, metrics.missTokens,
      metrics.outTokens, metrics.totalTokens, metrics.costUsd, metrics.costIdr,
      Math.max(0, Math.round(Number(aiResult.latencyMs) || 0))
    ]
  ).catch(err => console.warn('[CashFlow AI usage log]', err?.message || err));
  return metrics;
}

function getSuspectCategoryReason(txPayload) {
  const cat = String(txPayload?.category || 'Lainnya');
  const title = String(txPayload?.title || '').toLowerCase();
  const type = txPayload?.type === 'income' ? 'income' : 'expense';
  if (cat === 'Lainnya') return 'uncategorized';
  if (type === 'expense') {
    if (/\b(?:bensin|bbm|pertalite|pertamax|dexlite|solar|spbu|tol|parkir|ojol|gojek|grab)\b/.test(title) && !/transport/i.test(cat)) return 'mismatch_transport';
    if (/\b(?:listrik|token|pln|pdam|wifi|indihome|pulsa|kuota)\b/.test(title) && !/tagihan|utilitas/i.test(cat)) return 'mismatch_tagihan';
    if (/\b(?:obat|apotek|apotik|dokter|klinik|rumah sakit|vitamin)\b/.test(title) && !/kesehatan/i.test(cat)) return 'mismatch_kesehatan';
    if (/\b(?:makan|sarapan|nasi|bakso|soto|ayam geprek|warteg|padang)\b/.test(title) && /transport|tagihan|kesehatan/i.test(cat)) return 'mismatch_makan';
    if (/\b(?:kopi|permen|coklat|snack|cemilan|chiki|roti|es krim|boba)\b/.test(title) && !/jajan/i.test(cat)) return 'mismatch_jajan';
    if (/\b(?:beras|minyak goreng|gula|gula pasir|telur|sayur|galon|elpiji)\b/.test(title) && !/dapur|bahan makanan/i.test(cat)) return 'mismatch_dapur';
    if (/\b(?:indomaret|alfamart|alfamidi|superindo|hypermart|minimarket|supermarket|shopee|tokopedia|lazada|tiktok shop|blibli)\b/.test(title) && /kebutuhan rumah|belanja/i.test(cat) && !/\b(?:sabun|sampo|deterjen|rinso|daia|sunlight|tisu|pembersih|wipol|baygon|odol|baju|kaos|celana|sepatu|sandal|skincare)\b/.test(title)) return 'ambiguous_minimarket';
  }
  return '';
}

async function getAccountPockets(accountId) {
  const { rows } = await pool.query(
    `SELECT payload FROM cashflow_documents
     WHERE account_id = $1 AND is_deleted = false AND document_key = 'aruskas_budget_pockets_v1'
     LIMIT 1`,
    [accountId]
  );
  const raw = Array.isArray(rows[0]?.payload) ? rows[0].payload : [];
  return raw.filter(p => {
    if (!p || p.id === 'bebas' || p.isActive === false) return false;
    const name = String(p.name || '').toLowerCase();
    const cats = Array.isArray(p.categories) ? p.categories.map(c => String(c || '').toLowerCase().trim()) : [];
    const isST = /(?:^|\s)st\b|surat\s*tugas|\bdinas\b/.test(name) || cats.some(c => ['st', 'dinas', 'surat tugas'].includes(c));
    return !isST;
  });
}

async function getAccountCategories(accountId) {
  const { rows } = await pool.query(
    `SELECT document_key, payload FROM cashflow_documents
     WHERE account_id = $1 AND is_deleted = false AND document_key IN ('aruskas_category_records_v1', 'aruskas_deleted_categories_v1')`,
    [accountId]
  );
  const byKey = new Map(rows.map(r => [r.document_key, r.payload]));
  const deleted = new Set((Array.isArray(byKey.get('aruskas_deleted_categories_v1')) ? byKey.get('aruskas_deleted_categories_v1') : []).map(x => String(x).toLowerCase()));
  const custom = Array.isArray(byKey.get('aruskas_category_records_v1')) ? byKey.get('aruskas_category_records_v1') : [];
  const names = [...DEFAULT_EXPENSE_CATS, ...DEFAULT_INCOME_CATS];
  for (const rec of custom) {
    if (rec?.name && !names.some(n => n.toLowerCase() === String(rec.name).toLowerCase())) names.push(String(rec.name));
  }
  return names.filter(n => !deleted.has(n.toLowerCase()));
}

async function runScreeningForAccount(accountId, { trigger = 'manual', scope = 'suspects' } = {}) {
  const todayWib = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const { rows } = await pool.query(
    `SELECT transaction_id, payload, revision FROM cashflow_transactions
     WHERE account_id = $1 AND is_deleted = false AND COALESCE(payload->>'source', 'personal') <> 'st'
     ORDER BY COALESCE(payload->>'createdAt', server_updated_at::text) DESC
     LIMIT 80`,
    [accountId]
  );
  const candidates = [];
  for (const row of rows) {
    const p = row.payload;
    if (!p || p.manualEdited || (p.txKind && p.txKind !== 'normal')) continue;
    const isExpenseLainnya = p.type !== 'income' && String(p.category || 'Lainnya') === 'Lainnya';
    if (p.aiScreenedAt && !isExpenseLainnya) continue;
    const reason = getSuspectCategoryReason(p);
    if (scope === 'recent') {
      const createdWib = p.createdAt ? new Date(new Date(p.createdAt).getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10) : '';
      if (reason || createdWib === todayWib) candidates.push({ id: row.transaction_id, payload: p, reason: reason || 'daily_audit' });
    } else if (reason) {
      candidates.push({ id: row.transaction_id, payload: p, reason });
    }
    if (candidates.length >= 20) break;
  }

  if (!candidates.length) {
    await pool.query(
      `INSERT INTO cashflow_ai_runs(id, account_id, run_date, trigger_type, checked_count, updated_count, changes, token_usage)
       VALUES ($1, $2, $3::date, $4, 0, 0, '[]'::jsonb, '{}'::jsonb)`,
      [randomUUID(), accountId, todayWib, trigger]
    );
    return { checkedCount: 0, updatedCount: 0, changes: [], usage: {} };
  }

  const cats = await getAccountCategories(accountId);
  const pockets = await getAccountPockets(accountId);
  const catIdxStr = cats.map((c, i) => c === 'Lainnya' ? null : `${i}:${c}`).filter(Boolean).join(',');
  const pocketIdxStr = pockets.length ? pockets.map((p, i) => `${i}:${p.name}`).join(',') : '';
  const compactItems = candidates.map((c, idx) => {
    const cleanRaw = String(c.payload.rawInput || '').replace(/^(?:suara|foto):\s*/i, '').trim();
    const detail = [cleanRaw, c.payload.note].filter(s => s && s.toLowerCase() !== String(c.payload.title || '').toLowerCase()).join(' · ').slice(0, 100);
    const isExpLainnya = c.payload.type !== 'income' && String(c.payload.category || 'Lainnya') === 'Lainnya';
    const obj = {
      i: idx,
      t: String(c.payload.title || '').slice(0, 80),
      a: Number(c.payload.amount) || 0,
      k: c.payload.type === 'income' ? 'i' : 'e',
      c: isExpLainnya ? -1 : cats.findIndex(x => x.toLowerCase() === String(c.payload.category || '').toLowerCase()),
      p: c.payload.pocketId === 'bebas' ? -1 : pockets.findIndex(p => p.id === c.payload.pocketId)
    };
    if (detail) obj.d = detail;
    return obj;
  });
  const sysPrompt = pocketIdxStr
    ? `Audit typo, kategori, & pos transaksi ID. Lihat isi aktual dari judul(t), detail(d), dan nominal(a). Utamakan isi barang jika minimarket(beras/gula/minyak->Dapur;kopi/permen/snack->Jajan;sabun/tisu->Rumah). Semua pengeluaran dg c:-1 (Lainnya) WAJIB dikategorikan ulang; JANGAN pernah pakai 'Lainnya' untuk pengeluaran. Hanya kembalikan item yg perlu diperbaiki di JSON {"u":[{"i":idx_item,"n":"judul rapi tanpa nominal","c":idx_kat,"p":idx_pos}]}.\nJika p=-1 artinya Uang Bebas.\nc:${catIdxStr}\np:${pocketIdxStr}`
    : `Audit typo & kategori transaksi ID. Lihat isi aktual dari judul(t), detail(d), dan nominal(a). Semua pengeluaran dg c:-1 (Lainnya) WAJIB dikategorikan ulang; JANGAN pernah pakai 'Lainnya' untuk pengeluaran. Hanya kembalikan item yang perlu diperbaiki di array JSON {"u":[{"i":idx_item,"n":"judul rapi tanpa nominal","c":idx_kat}]}.\nc:${catIdxStr}`;
  const aiResult = await callUpstreamAi({
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: JSON.stringify(compactItems) }
    ],
    max_tokens: 520,
    temperature: 0.1,
    response_format: { type: 'json_object' }
  });

  let parsed;
  try {
    let clean = aiResult.text.trim();
    if (clean.startsWith('```')) clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    parsed = JSON.parse(clean);
  } catch {
    parsed = { u: [] };
  }
  const updates = Array.isArray(parsed?.u) ? parsed.u : [];
  const updateMap = new Map();
  for (const u of updates) {
    const idx = Number(u?.i);
    if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) continue;
    const rawCatVal = u.c !== undefined ? cats[Number(u.c)] : null;
    const isExpense = candidates[idx]?.payload?.type !== 'income';
    const catVal = (isExpense && rawCatVal === 'Lainnya') ? null : rawCatVal;
    let pocketVal;
    if (pockets.length && u.p !== undefined && u.p !== null) {
      const pIdx = Number(u.p);
      if (pIdx === -1) pocketVal = 'bebas';
      else if (Number.isInteger(pIdx) && pockets[pIdx]) pocketVal = pockets[pIdx].id;
    }
    updateMap.set(idx, { title: String(u.n || '').trim(), category: catVal, pocketId: pocketVal });
  }

  const nowIso = new Date().toISOString();
  const changes = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      const next = updateMap.get(i);
      const nextPayload = { ...item.payload, aiScreenedAt: nowIso };
      let changed = false;
      if (next) {
        const nextTitle = next.title || item.payload.title;
        const nextCat = next.category || item.payload.category;
        const nextPocketId = next.pocketId !== undefined ? next.pocketId : item.payload.pocketId;
        const pocketChanged = next.pocketId !== undefined && nextPocketId !== item.payload.pocketId;
        if (nextTitle !== item.payload.title || nextCat !== item.payload.category || pocketChanged) {
          nextPayload.aiPreviousTitle = item.payload.title;
          nextPayload.aiPreviousCategory = item.payload.category;
          nextPayload.title = nextTitle;
          nextPayload.category = nextCat;
          if (nextCat !== item.payload.category) nextPayload.icon = pickCategoryIcon(nextCat, item.payload.type);
          if (next.pocketId !== undefined && item.payload.type !== 'income') nextPayload.pocketId = nextPocketId;
          nextPayload.updatedAt = nowIso;
          changed = true;
          changes.push({
            id: item.id,
            oldTitle: item.payload.title,
            newTitle: nextTitle,
            oldCategory: item.payload.category,
            newCategory: nextCat,
            oldPocketId: item.payload.pocketId || null,
            newPocketId: nextPayload.pocketId || null
          });
        }
      }
      await client.query(
        `UPDATE cashflow_transactions SET payload = $3::jsonb, client_updated_at = COALESCE(($4)::timestamptz, client_updated_at), server_updated_at = now(), revision = revision + 1
         WHERE account_id = $1 AND transaction_id = $2 AND is_deleted = false`,
        [accountId, item.id, JSON.stringify(nextPayload), changed ? nowIso : null]
      );
    }
    await client.query(
      `INSERT INTO cashflow_ai_runs(id, account_id, run_date, trigger_type, checked_count, updated_count, changes, token_usage)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [randomUUID(), accountId, todayWib, trigger, candidates.length, changes.length, JSON.stringify(changes), JSON.stringify(aiResult.usage || {})]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await recordAiUsage(accountId, trigger === 'nightly' ? 'screen_nightly' : 'screen_manual', aiResult);
  return { checkedCount: candidates.length, updatedCount: changes.length, changes, usage: aiResult.usage || {} };
}

async function runNightlyScreeningAllAccounts() {
  const { rows } = await pool.query(`SELECT id, email FROM cashflow_accounts WHERE email_verified_at IS NOT NULL`);
  const results = [];
  for (const acc of rows) {
    try {
      const res = await runScreeningForAccount(acc.id, { trigger: 'nightly', scope: 'recent' });
      results.push({ accountId: acc.id, ...res });
    } catch (err) {
      console.error(`[CashFlow nightly AI] account ${acc.id} failed:`, err?.message || err);
    }
  }
  return results;
}

function receiptPathFor(accountId, receiptId, mimeType) {
  if (!SAFE_RECEIPT_ID.test(receiptId)) throw Object.assign(new Error('ID nota tidak valid.'), { status: 400 });
  const ext = mimeType === 'application/pdf' ? 'pdf' : 'jpg';
  const dir = path.join(RECEIPT_STORAGE_DIR, String(accountId));
  return { dir, filePath: path.join(dir, `${receiptId}.${ext}`) };
}
async function syncGet(accountId, res, extra = {}) {
  const { rows } = await pool.query(
    `SELECT transaction_id, payload, is_deleted, client_updated_at, revision
     FROM cashflow_transactions WHERE account_id = $1 ORDER BY server_updated_at DESC LIMIT 50000`, [accountId]
  );
  const docs = await pool.query(
    `SELECT document_key, payload, is_deleted, client_updated_at, revision
     FROM cashflow_documents WHERE account_id = $1 ORDER BY document_key`, [accountId]
  );
  json(res, 200, {
    transactions: rows.filter(row => !row.is_deleted).map(row => ({ id: row.transaction_id, transaction: row.payload, revision: Number(row.revision), updatedAt: row.client_updated_at?.toISOString() || null })),
    deletedIds: rows.filter(row => row.is_deleted).map(row => row.transaction_id),
    documents: docs.rows.filter(row => !row.is_deleted).map(row => ({ key: row.document_key, value: row.payload, revision: Number(row.revision), updatedAt: row.client_updated_at?.toISOString() || null })),
    deletedDocumentKeys: docs.rows.filter(row => row.is_deleted).map(row => row.document_key),
    ...extra
  });
}
async function syncPost(accountId, data, res) {
  const incoming = Array.isArray(data.transactions) ? data.transactions : [];
  const deletedIds = Array.isArray(data.deletedIds) ? data.deletedIds : [];
  const documents = Array.isArray(data.documents) ? data.documents : [];
  const deletedDocumentKeys = Array.isArray(data.deletedDocumentKeys) ? data.deletedDocumentKeys : [];
  if (incoming.length > MAX_BATCH || deletedIds.length > MAX_BATCH) throw Object.assign(new Error(`Maksimal ${MAX_BATCH} transaksi per sinkronisasi.`), { status: 413 });
  if (documents.length > DOCUMENT_KEYS.size || deletedDocumentKeys.length > DOCUMENT_KEYS.size) throw Object.assign(new Error('Jumlah data akun tidak valid.'), { status: 413 });
  // Satu baris bermasalah tidak boleh menghentikan seluruh sinkronisasi.
  const rejected = [];
  const records = [];
  for (const raw of incoming) {
    const ok = validateTransaction(raw);
    if (ok) records.push(ok);
    else rejected.push({ id: String(raw?.id || '').slice(0, 120), reason: rejectReason(raw) });
  }
  const validDeletedIds = deletedIds.filter(id => typeof id === 'string' && id && id.length <= 120);
  if (validDeletedIds.length !== deletedIds.length) rejected.push({ id: '', reason: 'ada ID transaksi hapus yang tidak valid dan dilewati' });
  const validDocuments = documents.filter(doc => doc && DOCUMENT_KEYS.has(doc.key) && JSON.stringify(doc.value).length <= 256000 && (!doc.updatedAt || Number.isFinite(new Date(doc.updatedAt).getTime())));
  if (validDocuments.length !== documents.length) rejected.push({ id: '', reason: 'ada pengaturan akun tidak valid yang dilewati' });
  const validDeletedDocKeys = deletedDocumentKeys.filter(key => DOCUMENT_KEYS.has(key));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const row of records) {
      await client.query(
        `INSERT INTO cashflow_transactions(account_id, transaction_id, payload, client_updated_at)
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (account_id, transaction_id) DO UPDATE SET
           payload = EXCLUDED.payload,
           client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = now(), revision = cashflow_transactions.revision + 1
         WHERE cashflow_transactions.is_deleted = false
           AND cashflow_transactions.payload IS DISTINCT FROM EXCLUDED.payload
           AND EXCLUDED.client_updated_at IS NOT NULL
           AND (cashflow_transactions.client_updated_at IS NULL OR EXCLUDED.client_updated_at >= cashflow_transactions.client_updated_at)`,
        [accountId, row.id, JSON.stringify(row.payload), row.updatedAt]
      );
    }
    if (validDeletedIds.length) {
      await client.query(
        `INSERT INTO cashflow_transactions(account_id, transaction_id, payload, is_deleted)
         SELECT $1, ids.id, NULL, true FROM unnest($2::text[]) AS ids(id)
         ON CONFLICT (account_id, transaction_id) DO UPDATE SET payload = NULL, is_deleted = true,
           client_updated_at = NULL, server_updated_at = now(), revision = cashflow_transactions.revision + 1
         WHERE cashflow_transactions.is_deleted = false`, [accountId, [...new Set(validDeletedIds)]]
      );
    }
    for (const doc of validDocuments) {
      await client.query(
        `INSERT INTO cashflow_documents(account_id, document_key, payload, client_updated_at)
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (account_id, document_key) DO UPDATE SET payload = EXCLUDED.payload,
           is_deleted = false, client_updated_at = EXCLUDED.client_updated_at,
           server_updated_at = now(), revision = cashflow_documents.revision + 1
         WHERE cashflow_documents.payload IS DISTINCT FROM EXCLUDED.payload
           AND EXCLUDED.client_updated_at IS NOT NULL
           AND (cashflow_documents.client_updated_at IS NULL OR EXCLUDED.client_updated_at >= cashflow_documents.client_updated_at)`,
        [accountId, doc.key, JSON.stringify(doc.value), doc.updatedAt || null]
      );
    }
    if (validDeletedDocKeys.length) {
      await client.query(
        `INSERT INTO cashflow_documents(account_id, document_key, payload, is_deleted)
         SELECT $1, ids.id, NULL, true FROM unnest($2::text[]) AS ids(id)
         ON CONFLICT (account_id, document_key) DO UPDATE SET payload = NULL, is_deleted = true,
           client_updated_at = NULL, server_updated_at = now(), revision = cashflow_documents.revision + 1
         WHERE cashflow_documents.is_deleted = false`, [accountId, [...new Set(validDeletedDocKeys)]]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  await syncGet(accountId, res, rejected.length ? { rejected } : {});
}

let extraSchemaReady = null;
function ensureExtraSchema() {
  if (extraSchemaReady) return extraSchemaReady;
  extraSchemaReady = pool.query(`
    CREATE TABLE IF NOT EXISTS cashflow_family_ledgers (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      invite_code text NOT NULL UNIQUE,
      owner_account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS cashflow_family_members (
      ledger_id uuid NOT NULL REFERENCES cashflow_family_ledgers(id) ON DELETE CASCADE,
      account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
      role text NOT NULL CHECK (role IN ('owner', 'member')),
      joined_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (ledger_id, account_id)
    );
    CREATE INDEX IF NOT EXISTS cashflow_family_members_account_idx ON cashflow_family_members (account_id);
    CREATE TABLE IF NOT EXISTS cashflow_family_transactions (
      ledger_id uuid NOT NULL REFERENCES cashflow_family_ledgers(id) ON DELETE CASCADE,
      transaction_id text NOT NULL,
      author_account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
      author_email text NOT NULL,
      payload jsonb,
      is_deleted boolean NOT NULL DEFAULT false,
      client_updated_at timestamptz,
      server_updated_at timestamptz NOT NULL DEFAULT now(),
      revision bigint NOT NULL DEFAULT 1,
      PRIMARY KEY (ledger_id, transaction_id)
    );
    CREATE INDEX IF NOT EXISTS cashflow_family_transactions_updated_idx ON cashflow_family_transactions (ledger_id, server_updated_at);
    CREATE TABLE IF NOT EXISTS cashflow_ingest_tokens (
      id uuid PRIMARY KEY,
      account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
      token_hash char(64) NOT NULL UNIQUE,
      label text NOT NULL DEFAULT 'Bot / Webhook',
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS cashflow_ingest_tokens_account_idx ON cashflow_ingest_tokens (account_id, revoked_at);
  `).catch(err => {
    extraSchemaReady = null;
    throw err;
  });
  return extraSchemaReady;
}

function generateFamilyInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let code = 'KAS-';
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code;
}

function pickCategoryIcon(category, type) {
  if (type === 'income') return '💰';
  const c = String(category || '').toLowerCase();
  if (/dapur|bahan makanan/.test(c)) return '🛒';
  if (/makan/.test(c)) return '🍽️';
  if (/jajan|nongkrong/.test(c)) return '☕';
  if (/kebutuhan rumah|rumah/.test(c)) return '🏠';
  if (/tagihan|utilitas/.test(c)) return '💡';
  if (/transport/.test(c)) return '⛽';
  if (/anak|pendidikan/.test(c)) return '🎓';
  if (/kesehatan/.test(c)) return '💊';
  if (/belanja|pakaian/.test(c)) return '🛍️';
  if (/sosial|sedekah/.test(c)) return '🤲';
  if (/hiburan|hobi/.test(c)) return '🎟️';
  if (/cicilan|finansial/.test(c)) return '💳';
  return '⚡';
}

async function refineIngestedTransactionWithAi(accountId, parsedTx, rawText) {
  if (!parsedTx || parsedTx.type === 'income') return parsedTx;
  const reason = getSuspectCategoryReason(parsedTx);
  const isAmbiguous = /\b(?:indomaret|alfamart|alfamidi|lawson|familymart|superindo|hypermart|transmart|minimarket|supermarket|swalayan|shopee|tokopedia|lazada|tiktok shop|blibli)\b/i.test(String(rawText || ''));
  if (!reason && !isAmbiguous) return parsedTx;
  if (!getConfiguredAiProviders().length) return parsedTx;

  try {
    const cats = await getAccountCategories(accountId);
    const pockets = await getAccountPockets(accountId);
    const catIdxStr = cats.map((c, i) => c === 'Lainnya' ? null : `${i}:${c}`).filter(Boolean).join(',');
    const pocketIdxStr = pockets.length ? pockets.map((p, i) => `${i}:${p.name}`).join(',') : '';
    const sysPrompt = pocketIdxStr
      ? `Audit typo, kategori, & pos transaksi ID. Lihat teks input, nominal, & isi barang. JANGAN pilih Lainnya untuk pengeluaran; pilih kategori aktual terdekat & pos p(-1=Uang Bebas). JSON:{"n":"judul rapi tanpa nominal","c":idx_kat,"p":idx_pos}\nc:${catIdxStr}\np:${pocketIdxStr}`
      : `Audit typo & kategori transaksi ID. JANGAN pilih Lainnya untuk pengeluaran; pilih kategori aktual terdekat. JSON:{"n":"judul rapi tanpa nominal","c":idx_kat}\nc:${catIdxStr}`;
    const userMsg = `${parsedTx.title} | detail:${String(rawText || '').slice(0, 140)} | Rp${parsedTx.amount}`;
    const aiResult = await callUpstreamAi({
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userMsg }
      ],
      max_tokens: 180,
      temperature: 0.1,
      response_format: { type: 'json_object' }
    });
    await recordAiUsage(accountId, 'ingest_refine', aiResult);
    let clean = String(aiResult.text || '').trim();
    if (clean.startsWith('```')) clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const ai = JSON.parse(clean);
    const nextTitle = String(ai.n || '').trim() || parsedTx.title;
    const rawCat = ai.c !== undefined ? cats[Number(ai.c)] : null;
    const nextCat = (rawCat && rawCat !== 'Lainnya') ? rawCat : parsedTx.category;
    let nextPocketId = parsedTx.pocketId ?? null;
    if (pockets.length && ai.p !== undefined && ai.p !== null) {
      const pIdx = Number(ai.p);
      if (pIdx === -1) nextPocketId = 'bebas';
      else if (Number.isInteger(pIdx) && pockets[pIdx]) nextPocketId = pockets[pIdx].id;
    }
    const changed = nextTitle !== parsedTx.title || nextCat !== parsedTx.category || nextPocketId !== (parsedTx.pocketId ?? null);
    if (!changed) return parsedTx;
    const nowIso = new Date().toISOString();
    return {
      ...parsedTx,
      aiPreviousTitle: parsedTx.title,
      aiPreviousCategory: parsedTx.category,
      title: nextTitle,
      category: nextCat,
      icon: pickCategoryIcon(nextCat, parsedTx.type),
      pocketId: nextPocketId,
      aiScreenedAt: nextCat !== 'Lainnya' ? nowIso : null,
      updatedAt: nowIso
    };
  } catch (err) {
    console.warn('[CashFlow ingest AI refine skipped]', err?.message || err);
    return parsedTx;
  }
}

function parseIndonesianIngestText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // Support m-Banking / QRIS notifications first
  const bankAmt = text.match(/(?:rp\.?|idr)\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i);
  const shortAmt = text.match(/\b(\d+(?:[.,]\d+)?)\s*(juta|jt|m|ribu|rb|k)\b/i);
  const plainAmt = text.match(/\b(\d{1,3}(?:\.\d{3})+|\d+)\b/);

  let amount = 0;
  let cleanTitle = text;
  if (shortAmt) {
    const num = parseFloat(shortAmt[1].replace(',', '.')) || 0;
    const suf = shortAmt[2].toLowerCase();
    amount = Math.round(num * (['juta', 'jt', 'm'].includes(suf) ? 1e6 : 1e3));
    cleanTitle = text.replace(shortAmt[0], ' ').replace(/\s+/g, ' ').trim();
  } else if (bankAmt) {
    let s = bankAmt[1];
    if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
    else s = s.replace(/\./g, '').replace(',', '.');
    amount = Math.round(parseFloat(s) || 0);
    const merchantMatch = text.match(/(?:merchant|toko|di|ke|kepada|penerima)\s+([A-Za-z0-9\s.&'_-]{2,40}?)(?=\s+(?:via|ref|berhasil|sukses|pada|sebesar|nominal|rp|idr|tgl|tanggal|jam|\d{2}[\/-])|\s*$)/i);
    cleanTitle = merchantMatch?.[1]?.trim() || text.replace(bankAmt[0], ' ').replace(/\s+/g, ' ').trim();
  } else if (plainAmt) {
    const val = parseInt(plainAmt[1].replace(/\./g, ''), 10) || 0;
    amount = val > 0 && val < 1000 ? val * 1000 : val;
    cleanTitle = text.replace(plainAmt[0], ' ').replace(/\s+/g, ' ').trim();
  }
  if (!amount || amount <= 0) return null;

  const isIncome = /^\+/.test(text) || (/\b(gaji|gajian|bonus|thr|masuk|diterima|transfer masuk|pemasukan|income|refund)\b/i.test(text) && !/\b(bayar|beli|qris|keluar)\b/i.test(text));
  cleanTitle = cleanTitle.replace(/^[+\-]\s*/, '').trim() || (isIncome ? 'Pemasukan Webhook' : 'Pengeluaran Webhook');
  const titleFmt = cleanTitle.split(' ').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ').slice(0, 120);
  const category = isIncome
    ? (/\bgaji/i.test(text) ? 'Gaji' : 'Pemasukan')
    : (/\b(bensin|bbm|pertalite|pertamax|ojol|gojek|grab|parkir|tol)\b/i.test(text) ? 'Transportasi'
      : /\b(listrik|token|pln|wifi|pulsa|kuota|pdam)\b/i.test(text) ? 'Tagihan & Utilitas'
      : /\b(kopi|jajan|snack|boba|teh)\b/i.test(text) ? 'Jajan & Nongkrong'
      : /\b(beras|sayur|telur|minyak|galon|gas)\b/i.test(text) ? 'Dapur & Bahan Makanan'
      : /\b(makan|nasi|warteg|padang|soto|bakso|gofood|grabfood|sarapan|siang|malam)\b/i.test(text) ? 'Makan & Minum'
      : 'Lainnya');
  const nowIso = new Date().toISOString();
  return {
    id: 'wh-' + randomUUID(),
    title: titleFmt,
    amount,
    type: isIncome ? 'income' : 'expense',
    category,
    icon: isIncome ? '💰' : '⚡',
    note: 'Via Bot / Webhook',
    rawInput: text.slice(0, 200),
    shortcutCode: '',
    source: 'personal',
    pocketId: isIncome ? 'bebas' : null,
    txKind: 'normal',
    walletId: /\b(qris|gopay|dana|ovo|shopeepay)\b/i.test(text) && !/\b(bca|bri|bni|mandiri|seabank|jago)\b/i.test(text)
      ? 'wallet-ewallet'
      : (/\b(bca|bri|bni|mandiri|seabank|jago|transfer|rekening)\b/i.test(text) ? 'wallet-bank' : 'wallet-cash'),
    createdAt: nowIso,
    updatedAt: nowIso
  };
}

async function getAccountFamilyInfo(accountId) {
  await ensureExtraSchema();
  const { rows } = await pool.query(
    `SELECT l.id, l.name, l.invite_code, m.role
     FROM cashflow_family_members m
     JOIN cashflow_family_ledgers l ON l.id = m.ledger_id
     WHERE m.account_id = $1
     LIMIT 1`,
    [accountId]
  );
  if (!rows[0]) return null;
  const ledger = rows[0];
  const membersRes = await pool.query(
    `SELECT a.id, a.email, m.role, m.joined_at
     FROM cashflow_family_members m
     JOIN cashflow_accounts a ON a.id = m.account_id
     WHERE m.ledger_id = $1
     ORDER BY m.joined_at ASC`,
    [ledger.id]
  );
  return {
    id: ledger.id,
    name: ledger.name,
    inviteCode: ledger.invite_code,
    role: ledger.role,
    members: membersRes.rows.map(r => ({ id: r.id, email: r.email, role: r.role, joinedAt: r.joined_at?.toISOString() || null }))
  };
}

async function familyGet(accountId, res) {
  const ledger = await getAccountFamilyInfo(accountId);
  if (!ledger) return json(res, 200, { ledger: null, transactions: [], deletedIds: [] });
  const { rows } = await pool.query(
    `SELECT transaction_id, author_email, payload, is_deleted, client_updated_at, revision
     FROM cashflow_family_transactions
     WHERE ledger_id = $1
     ORDER BY server_updated_at DESC
     LIMIT 20000`,
    [ledger.id]
  );
  return json(res, 200, {
    ledger,
    transactions: rows.filter(r => !r.is_deleted).map(r => ({
      id: r.transaction_id,
      transaction: { ...(r.payload || {}), familyLedgerId: ledger.id, familyAuthorEmail: r.author_email },
      revision: Number(r.revision),
      updatedAt: r.client_updated_at?.toISOString() || null
    })),
    deletedIds: rows.filter(r => r.is_deleted).map(r => r.transaction_id)
  });
}

async function handle(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, APP_ORIGIN);
  if (url.pathname === '/health') return json(res, 200, { ok: true, service: 'cashflow-account' });
  if (!url.pathname.startsWith('/api/account/')) return json(res, 404, { error: 'Rute tidak ditemukan.' });
  const route = url.pathname.slice('/api/account/'.length);
  try {
    if (route === 'ingest') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
      await ensureExtraSchema();
      const data = await bodyJson(req);
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const rawToken = bearer || String(data.token || '').trim();
      if (!rawToken) return json(res, 401, { error: 'Token webhook diperlukan.' });
      const { rows } = await pool.query(
        `SELECT t.account_id, a.email
         FROM cashflow_ingest_tokens t
         JOIN cashflow_accounts a ON a.id = t.account_id
         WHERE t.token_hash = $1 AND t.revoked_at IS NULL
         LIMIT 1`,
        [tokenHash(rawToken)]
      );
      if (!rows[0]) return json(res, 401, { error: 'Token webhook tidak valid atau telah dicabut.' });
      if (!await limitRequest(req, 'ingest', tokenHash(rawToken))) return json(res, 429, { error: 'Terlalu banyak pesan. Coba lagi nanti.' });
      const rawParsed = parseIndonesianIngestText(data.text);
      if (!rawParsed) return json(res, 400, { error: 'Format pesan belum terbaca. Contoh: "makan siang 25rb".' });
      const accountId = rows[0].account_id;
      const authorEmail = rows[0].email;
      const parsed = await refineIngestedTransactionWithAi(accountId, rawParsed, data.text);
      // Idempotensi: ID diturunkan dari isi pesan (bukan acak), sehingga retry HTTP
      // atau notifikasi ganda tidak menghasilkan transaksi kedua.
      const externalId = String(data.external_id || req.headers['idempotency-key'] || '').trim().slice(0, 200);
      const idemSeed = externalId
        ? `ext:${externalId}`
        : ['txt', rawParsed.rawInput || data.text, rawParsed.amount, rawParsed.type, Math.floor(Date.now() / 600000)].join('|');
      parsed.id = 'wh-' + sha256(idemSeed).slice(0, 24);
      const family = data.shareToFamily ? await getAccountFamilyInfo(accountId) : null;
      if (family) {
        parsed.familyLedgerId = family.id;
        parsed.familyAuthorEmail = authorEmail;
      }
      const inserted = await pool.query(
        `INSERT INTO cashflow_transactions(account_id, transaction_id, payload, client_updated_at)
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (account_id, transaction_id) DO NOTHING`,
        [accountId, parsed.id, JSON.stringify(parsed), parsed.updatedAt]
      );
      const duplicate = !inserted.rowCount;
      if (family) {
        await pool.query(
          `INSERT INTO cashflow_family_transactions(ledger_id, transaction_id, author_account_id, author_email, payload, client_updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (ledger_id, transaction_id) DO NOTHING`,
          [family.id, parsed.id, accountId, authorEmail, JSON.stringify(parsed), parsed.updatedAt]
        );
      }
      return json(res, 200, { ok: true, duplicate, transaction: parsed });
    }
    if (req.method === 'POST') requireSameOrigin(req);
    if (route === 'ingest-token') {
      await ensureExtraSchema();
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      if (req.method === 'GET') {
        const { rows } = await pool.query(
          `SELECT id, label, created_at FROM cashflow_ingest_tokens WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
          [account.id]
        );
        return json(res, 200, { active: !!rows[0], label: rows[0]?.label || '', createdAt: rows[0]?.created_at?.toISOString() || null, endpoint: `${APP_ORIGIN}/api/account/ingest` });
      }
      if (req.method === 'POST') {
        const plain = 'ak_' + randomBytes(24).toString('base64url');
        await pool.query('UPDATE cashflow_ingest_tokens SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [account.id]);
        await pool.query(
          `INSERT INTO cashflow_ingest_tokens(id, account_id, token_hash, label) VALUES ($1, $2, $3, $4)`,
          [randomUUID(), account.id, tokenHash(plain), 'Bot / Webhook']
        );
        return json(res, 200, { active: true, token: plain, endpoint: `${APP_ORIGIN}/api/account/ingest` });
      }
      if (req.method === 'DELETE') {
        await pool.query('UPDATE cashflow_ingest_tokens SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [account.id]);
        return json(res, 200, { active: false });
      }
      return json(res, 405, { error: 'Metode tidak didukung.' });
    }
    if (route === 'family') {
      await ensureExtraSchema();
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      if (req.method === 'GET') return await familyGet(account.id, res);
      if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
      const data = await bodyJson(req);
      const action = String(data.action || 'sync');
      if (action === 'create') {
        const existing = await getAccountFamilyInfo(account.id);
        if (existing) return json(res, 200, { ledger: existing });
        const name = String(data.name || 'Kas Keluarga').trim().slice(0, 60) || 'Kas Keluarga';
        const ledgerId = randomUUID();
        const inviteCode = generateFamilyInviteCode();
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('INSERT INTO cashflow_family_ledgers(id, name, invite_code, owner_account_id) VALUES ($1, $2, $3, $4)', [ledgerId, name, inviteCode, account.id]);
          await client.query("INSERT INTO cashflow_family_members(ledger_id, account_id, role) VALUES ($1, $2, 'owner')", [ledgerId, account.id]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally { client.release(); }
        return json(res, 200, { ledger: await getAccountFamilyInfo(account.id) });
      }
      if (action === 'join') {
        const code = String(data.inviteCode || '').trim().toUpperCase();
        if (!code) return json(res, 400, { error: 'Masukkan kode undangan kas keluarga.' });
        const { rows } = await pool.query('SELECT id FROM cashflow_family_ledgers WHERE upper(invite_code) = $1 LIMIT 1', [code]);
        if (!rows[0]) return json(res, 404, { error: 'Kode undangan tidak ditemukan.' });
        await pool.query('DELETE FROM cashflow_family_members WHERE account_id = $1', [account.id]);
        await pool.query("INSERT INTO cashflow_family_members(ledger_id, account_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [rows[0].id, account.id]);
        return await familyGet(account.id, res);
      }
      if (action === 'leave') {
        await pool.query('DELETE FROM cashflow_family_members WHERE account_id = $1', [account.id]);
        return json(res, 200, { ledger: null, transactions: [], deletedIds: [] });
      }
      const ledger = await getAccountFamilyInfo(account.id);
      if (!ledger) return json(res, 404, { error: 'Anda belum tergabung dalam Kas Bersama.' });
      const incoming = Array.isArray(data.transactions) ? data.transactions : [];
      const deletedIds = Array.isArray(data.deletedIds) ? data.deletedIds : [];
      const records = incoming.map(validateTransaction);
      if (records.some(r => !r)) return json(res, 400, { error: 'Format transaksi keluarga tidak valid.' });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const row of records) {
          const payload = { ...row.payload, familyLedgerId: ledger.id, familyAuthorEmail: row.payload.familyAuthorEmail || account.email };
          await client.query(
            `INSERT INTO cashflow_family_transactions(ledger_id, transaction_id, author_account_id, author_email, payload, client_updated_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)
             ON CONFLICT (ledger_id, transaction_id) DO UPDATE SET
               payload = EXCLUDED.payload,
               client_updated_at = EXCLUDED.client_updated_at,
               server_updated_at = now(), revision = cashflow_family_transactions.revision + 1
             WHERE cashflow_family_transactions.is_deleted = false
               AND cashflow_family_transactions.payload IS DISTINCT FROM EXCLUDED.payload
               AND EXCLUDED.client_updated_at IS NOT NULL
               AND (cashflow_family_transactions.client_updated_at IS NULL OR EXCLUDED.client_updated_at >= cashflow_family_transactions.client_updated_at)`,
            [ledger.id, row.id, account.id, payload.familyAuthorEmail, JSON.stringify(payload), row.updatedAt]
          );
        }
        if (deletedIds.length) {
          await client.query(
            `INSERT INTO cashflow_family_transactions(ledger_id, transaction_id, author_account_id, author_email, payload, is_deleted)
             SELECT $1, ids.id, $2, $3, NULL, true FROM unnest($4::text[]) AS ids(id)
             ON CONFLICT (ledger_id, transaction_id) DO UPDATE SET payload = NULL, is_deleted = true,
               client_updated_at = NULL, server_updated_at = now(), revision = cashflow_family_transactions.revision + 1
             WHERE cashflow_family_transactions.is_deleted = false`,
            [ledger.id, account.id, account.email, [...new Set(deletedIds)]]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally { client.release(); }
      return await familyGet(account.id, res);
    }
    if (route === 'sync') {
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      if (req.method === 'GET') return await syncGet(account.id, res);
      if (req.method === 'POST') return await syncPost(account.id, await bodyJson(req), res);
      return json(res, 405, { error: 'Metode tidak didukung.' });
    }
    if (route === 'ai-setting') {
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      const adminEmail = String(process.env.AI_SETTING_ADMIN_EMAIL || 'roqimon@gmail.com').trim().toLowerCase();
      const canEdit = String(account.email || '').trim().toLowerCase() === adminEmail;
      const options = AI_PROVIDER_ORDER.map(id => ({ id, label: AI_PROVIDER_LABELS[id], model: AI_PROVIDER_MODELS[id] }));
      if (req.method === 'GET') return json(res, 200, { provider: readAiModelSetting(), canEdit, options });
      if (req.method === 'POST') {
        if (!canEdit) return json(res, 403, { error: 'Pengaturan model hanya untuk akun admin.' });
        const data = await bodyJson(req);
        const provider = String(data.provider || '').trim().toLowerCase();
        if (!AI_PROVIDER_ORDER.includes(provider)) return json(res, 400, { error: 'Provider tidak dikenal.' });
        try { writeAiModelSetting(provider, `ArusKas:${account.email}`); }
        catch { return json(res, 500, { error: 'Gagal menyimpan pengaturan model.' }); }
        return json(res, 200, { provider });
      }
      return json(res, 405, { error: 'Metode tidak didukung.' });
    }
    if (route === 'ai') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk akun untuk menggunakan fitur AI.' });
      const data = await bodyJson(req);
      if (!Array.isArray(data.messages) || !data.messages.length) return json(res, 400, { error: 'Permintaan AI tidak valid.' });
      if (await aiQuotaExceeded(account.id)) return json(res, 429, { error: 'Kuota AI harian akun ini sudah habis. Coba lagi besok.' });
      const result = await callUpstreamAi({
        messages: data.messages,
        max_tokens: data.max_tokens,
        temperature: data.temperature,
        response_format: data.response_format || null
      });
      const metrics = await recordAiUsage(account.id, data.feature || 'other', result);
      return json(res, 200, { ...result, metrics });
    }
    if (route === 'ai-usage') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Metode tidak didukung.' });
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') || 30)));
      const summaryRes = await pool.query(
        `SELECT
           count(*)::int AS calls,
           coalesce(sum(prompt_tokens), 0)::bigint AS prompt_tokens,
           coalesce(sum(cache_hit_tokens), 0)::bigint AS cache_hit_tokens,
           coalesce(sum(cache_miss_tokens), 0)::bigint AS cache_miss_tokens,
           coalesce(sum(completion_tokens), 0)::bigint AS completion_tokens,
           coalesce(sum(total_tokens), 0)::bigint AS total_tokens,
           coalesce(sum(cost_usd), 0)::float8 AS cost_usd,
           coalesce(sum(cost_idr), 0)::float8 AS cost_idr,
           coalesce(avg(latency_ms), 0)::int AS avg_latency_ms
         FROM cashflow_ai_usage
         WHERE account_id = $1 AND created_at >= now() - ($2 || ' days')::interval`,
        [account.id, String(days)]
      );
      const todayRes = await pool.query(
        `SELECT
           count(*)::int AS calls,
           coalesce(sum(total_tokens), 0)::bigint AS total_tokens,
           coalesce(sum(cost_idr), 0)::float8 AS cost_idr
         FROM cashflow_ai_usage
         WHERE account_id = $1 AND (created_at AT TIME ZONE 'Asia/Jakarta')::date = (now() AT TIME ZONE 'Asia/Jakarta')::date`,
        [account.id]
      );
      const byFeatureRes = await pool.query(
        `SELECT
           feature,
           count(*)::int AS calls,
           coalesce(sum(total_tokens), 0)::bigint AS total_tokens,
           coalesce(sum(cost_idr), 0)::float8 AS cost_idr,
           coalesce(avg(latency_ms), 0)::int AS avg_latency_ms
         FROM cashflow_ai_usage
         WHERE account_id = $1 AND created_at >= now() - ($2 || ' days')::interval
         GROUP BY feature ORDER BY cost_idr DESC`,
        [account.id, String(days)]
      );
      const recentRes = await pool.query(
        `SELECT feature, provider, model, is_peak, prompt_tokens, cache_hit_tokens, cache_miss_tokens, completion_tokens, total_tokens, cost_usd::float8, cost_idr::float8, latency_ms, created_at
         FROM cashflow_ai_usage
         WHERE account_id = $1
         ORDER BY created_at DESC LIMIT 12`,
        [account.id]
      );
      return json(res, 200, {
        days,
        isPeakNow: isDeepSeekPeakUtc(new Date()),
        idrPerUsd: IDR_PER_USD,
        today: todayRes.rows[0],
        summary: summaryRes.rows[0],
        byFeature: byFeatureRes.rows,
        recent: recentRes.rows
      });
    }
    if (route === 'ai-screen') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk akun untuk menjalankan pemeriksaan AI.' });
      const data = await bodyJson(req);
      if (await aiQuotaExceeded(account.id)) return json(res, 429, { error: 'Kuota AI harian akun ini sudah habis. Coba lagi besok.' });
      const result = await runScreeningForAccount(account.id, {
        trigger: 'manual',
        scope: data.scope === 'recent' ? 'recent' : 'suspects'
      });
      return json(res, 200, result);
    }
    if (route === 'ai-status') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Metode tidak didukung.' });
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      const { rows } = await pool.query(
        `SELECT run_date, trigger_type, checked_count, updated_count, changes, created_at
         FROM cashflow_ai_runs WHERE account_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [account.id]
      );
      return json(res, 200, { lastRun: rows[0] || null, recentRuns: rows });
    }
    if (route === 'purge-st') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      const txRes = await pool.query(
        `UPDATE cashflow_transactions SET payload = NULL, is_deleted = true, client_updated_at = NULL, server_updated_at = now(), revision = revision + 1
         WHERE account_id = $1 AND is_deleted = false AND payload->>'source' = 'st'`,
        [account.id]
      );
      await pool.query(
        `UPDATE cashflow_documents SET payload = NULL, is_deleted = true, client_updated_at = NULL, server_updated_at = now(), revision = revision + 1
         WHERE account_id = $1 AND document_key = ANY($2::text[]) AND is_deleted = false`,
        [account.id, ST_DOC_KEYS]
      );
      return json(res, 200, { purgedTransactions: txRes.rowCount || 0 });
    }
    if (route === 'receipts') {
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      if (req.method === 'GET') {
        const { rows } = await pool.query(
          `SELECT receipt_id, mime_type, metadata, created_at, updated_at
           FROM cashflow_receipts WHERE account_id = $1 AND is_deleted = false ORDER BY created_at DESC LIMIT 2000`,
          [account.id]
        );
        return json(res, 200, { receipts: rows.map(r => ({ id: r.receipt_id, mimeType: r.mime_type, ...r.metadata, createdAt: r.created_at, updatedAt: r.updated_at })) });
      }
      if (req.method === 'POST') {
        const data = await bodyJson(req);
        const receiptId = String(data.id || '');
        const mimeType = data.mimeType === 'application/pdf' ? 'application/pdf' : 'image/jpeg';
        const b64 = String(data.imageBase64 || '');
        if (!SAFE_RECEIPT_ID.test(receiptId) || !b64 || b64.length > 8 * 1024 * 1024) {
          return json(res, 400, { error: 'Data foto nota tidak valid atau terlalu besar.' });
        }
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > 6 * 1024 * 1024) return json(res, 400, { error: 'Ukuran berkas nota maksimal 6 MB.' });
        const { dir, filePath } = receiptPathFor(account.id, receiptId, mimeType);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(filePath, buf);
        const metadata = {
          title: String(data.title || 'Nota').slice(0, 120),
          fileName: String(data.fileName || '').slice(0, 180),
          capturedAt: data.capturedAt || new Date().toISOString(),
          categoryNames: Array.isArray(data.categoryNames) ? data.categoryNames.slice(0, 20) : [],
          transactionIds: Array.isArray(data.transactionIds) ? data.transactionIds.slice(0, 50) : []
        };
        await pool.query(
          `INSERT INTO cashflow_receipts(account_id, receipt_id, mime_type, file_path, metadata, is_deleted)
           VALUES ($1, $2, $3, $4, $5::jsonb, false)
           ON CONFLICT (account_id, receipt_id) DO UPDATE SET mime_type = EXCLUDED.mime_type, file_path = EXCLUDED.file_path, metadata = EXCLUDED.metadata, is_deleted = false, updated_at = now()`,
          [account.id, receiptId, mimeType, filePath, JSON.stringify(metadata)]
        );
        return json(res, 200, { ok: true, id: receiptId });
      }
      return json(res, 405, { error: 'Metode tidak didukung.' });
    }
    if (route.startsWith('receipts/')) {
      const account = await currentAccount(req);
      if (!account) return json(res, 401, { error: 'Silakan masuk kembali.' });
      const receiptId = decodeURIComponent(route.slice('receipts/'.length));
      if (!SAFE_RECEIPT_ID.test(receiptId)) return json(res, 400, { error: 'ID nota tidak valid.' });
      if (req.method === 'GET') {
        const { rows } = await pool.query(
          `SELECT mime_type, file_path FROM cashflow_receipts WHERE account_id = $1 AND receipt_id = $2 AND is_deleted = false LIMIT 1`,
          [account.id, receiptId]
        );
        if (!rows[0]) return json(res, 404, { error: 'Foto nota tidak ditemukan.' });
        const bytes = await fs.readFile(rows[0].file_path).catch(() => null);
        if (!bytes) return json(res, 404, { error: 'Berkas foto nota tidak ditemukan di server.' });
        res.writeHead(200, { 'Content-Type': rows[0].mime_type || 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        res.end(bytes);
        return;
      }
      if (req.method === 'DELETE') {
        const { rows } = await pool.query(
          `UPDATE cashflow_receipts SET is_deleted = true, updated_at = now()
           WHERE account_id = $1 AND receipt_id = $2 AND is_deleted = false RETURNING file_path`,
          [account.id, receiptId]
        );
        if (rows[0]?.file_path) await fs.unlink(rows[0].file_path).catch(() => {});
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: 'Metode tidak didukung.' });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Metode tidak didukung.' });
    const data = await bodyJson(req);
    if (route === 'signup') {
      const email = String(data.email || '').trim().toLowerCase();
      const password = String(data.password || '');
      if (!emailOk(email) || !password || password.length > 128) return json(res, 400, { error: 'Gunakan email valid dan isi kata sandi (maksimal 128 karakter).' });
      if (!await limitRequest(req, 'signup', email)) return json(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi nanti.' });
      configuredMailer();
      const id = randomUUID();
      const result = await pool.query('INSERT INTO cashflow_accounts(id, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id', [id, email, await passwordHash(password)]);
      if (result.rowCount) {
        const token = opaqueToken();
        await pool.query("INSERT INTO cashflow_auth_tokens(token_hash, account_id, purpose, expires_at) VALUES ($1, $2, 'verify_email', now() + interval '1 hour')", [tokenHash(token), id]);
        try { await sendAccountLink(email, token, 'verify_email'); }
        catch (error) { await pool.query('DELETE FROM cashflow_accounts WHERE id = $1', [id]); throw error; }
      }
      return json(res, 200, { message: 'Jika alamat dapat didaftarkan, tautan verifikasi akan dikirim ke email.' });
    }
    if (route === 'resend-verification') {
      const email = String(data.email || '').trim().toLowerCase();
      if (!emailOk(email)) return json(res, 200, { message: 'Jika akun menunggu verifikasi, tautan akan dikirim ke email.' });
      if (!await limitRequest(req, 'verify_email', email)) return json(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi nanti.' });
      const { rows } = await pool.query('SELECT id FROM cashflow_accounts WHERE lower(email) = $1 AND email_verified_at IS NULL LIMIT 1', [email]);
      if (rows[0]) {
        const token = opaqueToken();
        await pool.query("INSERT INTO cashflow_auth_tokens(token_hash, account_id, purpose, expires_at) VALUES ($1, $2, 'verify_email', now() + interval '1 hour')", [tokenHash(token), rows[0].id]);
        await sendAccountLink(email, token, 'verify_email');
      }
      return json(res, 200, { message: 'Jika akun menunggu verifikasi, tautan akan dikirim ke email.' });
    }
    if (route === 'login') {
      const email = String(data.email || '').trim().toLowerCase();
      const password = String(data.password || '');
      if (password.length > 128) return json(res, 401, { error: 'Email atau kata sandi tidak cocok.' });
      if (!await limitRequest(req, 'login', email.slice(0, 254))) return json(res, 429, { error: 'Terlalu banyak percobaan masuk. Coba lagi nanti.' });
      const { rows } = await pool.query('SELECT id, email, password_hash, email_verified_at FROM cashflow_accounts WHERE lower(email) = $1 LIMIT 1', [email]);
      const account = rows[0];
      const matches = await passwordMatches(password, account?.password_hash || DUMMY_PASSWORD_HASH);
      if (!account || !matches) return json(res, 401, { error: 'Email atau kata sandi tidak cocok.' });
      if (!account.email_verified_at) return json(res, 403, { error: 'Verifikasi email terlebih dahulu dari tautan yang kami kirim.' });
      const token = opaqueToken();
      await pool.query('INSERT INTO cashflow_sessions(token_hash, account_id, expires_at) VALUES ($1, $2, now() + interval \'30 days\')', [tokenHash(token), account.id]);
      setSession(res, token);
      // Aplikasi (origin tambahan) memakai Bearer token; web tetap memakai cookie HttpOnly.
      return json(res, 200, { authenticated: true, id: account.id, email: account.email, ...(isExtraOrigin(req.headers.origin) ? { token } : {}) });
    }
    if (route === 'check') {
      const account = await currentAccount(req);
      return json(res, 200, account ? { authenticated: true, ...account } : { authenticated: false });
    }
    if (route === 'verify') {
      const hash = tokenHash(String(data.token || ''));
      const result = await pool.query(
        `UPDATE cashflow_auth_tokens SET consumed_at = now() WHERE token_hash = $1 AND purpose = 'verify_email' AND consumed_at IS NULL AND expires_at > now() RETURNING account_id`, [hash]
      );
      if (!result.rowCount) return json(res, 400, { error: 'Tautan verifikasi tidak valid atau sudah kedaluwarsa.' });
      await pool.query('UPDATE cashflow_accounts SET email_verified_at = now() WHERE id = $1', [result.rows[0].account_id]);
      return json(res, 200, { message: 'Email terverifikasi. Silakan masuk.' });
    }
    if (route === 'recover') {
      const email = String(data.email || '').trim().toLowerCase();
      if (!emailOk(email)) return json(res, 200, { message: 'Jika akun ditemukan, tautan pemulihan akan dikirim.' });
      if (!await limitRequest(req, 'recover', email)) return json(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi nanti.' });
      const { rows } = await pool.query('SELECT id FROM cashflow_accounts WHERE lower(email) = $1', [email]);
      if (rows[0]) {
        const token = opaqueToken();
        await pool.query("INSERT INTO cashflow_auth_tokens(token_hash, account_id, purpose, expires_at) VALUES ($1, $2, 'reset_password', now() + interval '1 hour')", [tokenHash(token), rows[0].id]);
        await sendAccountLink(email, token, 'reset_password');
      }
      return json(res, 200, { message: 'Jika akun ditemukan, tautan pemulihan akan dikirim.' });
    }
    if (route === 'reset') {
      const password = String(data.password || '');
      if (!password || password.length > 128) return json(res, 400, { error: 'Isi kata sandi baru (maksimal 128 karakter).' });
      const client = await pool.connect();
      let accountId;
      try {
        await client.query('BEGIN');
        const used = await client.query("UPDATE cashflow_auth_tokens SET consumed_at = now() WHERE token_hash = $1 AND purpose = 'reset_password' AND consumed_at IS NULL AND expires_at > now() RETURNING account_id", [tokenHash(String(data.token || ''))]);
        if (!used.rowCount) { await client.query('ROLLBACK'); return json(res, 400, { error: 'Tautan pemulihan tidak valid atau sudah kedaluwarsa.' }); }
        accountId = used.rows[0].account_id;
        await client.query('UPDATE cashflow_accounts SET password_hash = $2 WHERE id = $1', [accountId, await passwordHash(password)]);
        await client.query('UPDATE cashflow_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [accountId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(); }
      return json(res, 200, { message: 'Kata sandi diperbarui. Silakan masuk kembali.' });
    }
    if (route === 'logout' || route === 'logout-all') {
      const account = await currentAccount(req);
      if (account) {
        if (route === 'logout-all') await pool.query('UPDATE cashflow_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [account.id]);
        else await pool.query('UPDATE cashflow_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash(requestToken(req))]);
      }
      clearSession(res);
      return json(res, 200, { message: 'Berhasil keluar.' });
    }
    return json(res, 404, { error: 'Rute tidak ditemukan.' });
  } catch (error) { return sendError(res, error); }
}

if (process.argv.includes('--nightly-screen')) {
  runNightlyScreeningAllAccounts()
    .then(summary => {
      console.log('[CashFlow nightly AI]', JSON.stringify(summary));
      return pool.end();
    })
    .then(() => process.exit(0))
    .catch(err => {
      console.error('[CashFlow nightly AI] fatal:', err);
      pool.end().finally(() => process.exit(1));
    });
} else {
  const server = http.createServer((req, res) => { handle(req, res).catch(error => sendError(res, error)); });
  server.listen(PORT, '127.0.0.1', () => console.log(`[CashFlow account] listening on 127.0.0.1:${PORT}`));
  setInterval(() => {
    pool.query("DELETE FROM cashflow_auth_tokens WHERE expires_at < now() - interval '1 day'").catch(() => {});
    pool.query("DELETE FROM cashflow_sessions WHERE expires_at < now() - interval '90 days' OR revoked_at < now() - interval '90 days'").catch(() => {});
    pool.query("DELETE FROM cashflow_auth_attempts WHERE attempted_at < now() - interval '1 day'").catch(() => {});
  }, 24 * 60 * 60 * 1000).unref();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => pool.end(() => process.exit(0))));
}
