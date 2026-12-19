// test/gemini_rolling_keys_test.js
// Aturan user (2026-12-19): aplikasi tidak boleh memakai Gemini lagi.
// Semua pembacaan nota & voice lewat server akun -> Sumopod glm-5.3-flash.
const assert = require('assert');
const fs = require('fs');

const html = fs.readFileSync('index.html', 'utf8');
const server = fs.readFileSync('account-service/server.mjs', 'utf8');
const envPath = '/etc/cashflow-account.env';
let env = '';
try { env = fs.readFileSync(envPath, 'utf8'); } catch { env = ''; } // 640 root: dicek terpisah via sudo

assert.ok(html.includes('async function callGeminiWithRollingKeys('), 'callGeminiWithRollingKeys harus tetap ada (nama dipakai banyak pemanggil)');
assert.ok(html.includes('window.AccountSync.callAi'), 'AI harus lewat AccountSync.callAi (server proxy)');
assert.ok(!html.includes('generativelanguage.googleapis.com'), 'index.html tidak boleh memanggil Gemini langsung');
assert.ok(!html.includes('generateContent'), 'tidak boleh ada generateContent Gemini');
assert.ok(html.includes('// Gemini dinonaktifkan'), 'getGeminiApiKeys harus dinonaktifkan');
assert.ok(server.includes("p.model === 'glm-5.3-flash'"), 'server harus mengunci model glm-5.3-flash');
assert.ok(server.includes('https://ai.sumopod.com/v1'), 'server hanya boleh memakai endpoint Sumopod');
assert.ok(!server.includes('deepseek-official'), 'provider DeepSeek lama harus hilang');
if (env) {
  assert.ok(!/^\s*DEEPSEEK_API_KEY=/m.test(env), 'DEEPSEEK_API_KEY tidak boleh aktif di env CashFlow');
  const m = env.match(/AI_PROVIDERS_JSON=(.*)/);
  assert.ok(m, 'AI_PROVIDERS_JSON harus ada');
  const providers = JSON.parse(m[1].replace(/^"|"$/g, ''));
  assert.strictEqual(providers.length, 1, 'hanya satu provider AI diizinkan');
  assert.strictEqual(providers[0].model, 'glm-5.3-flash');
  assert.strictEqual(providers[0].endpoint.replace(/\/+$/, ''), 'https://ai.sumopod.com/v1');
}
console.log('OK: hanya glm-5.3-flash Sumopod; Gemini & provider lain dinonaktifkan');
