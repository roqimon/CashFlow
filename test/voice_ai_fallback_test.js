const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const ShortcutDate = require(path.join(root, 'shortcut-date.js'));

function extractFunction(text, name) {
  const isAsync = text.includes(`async function ${name}(`);
  const start = isAsync ? text.indexOf(`async function ${name}(`) : text.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `fungsi ${name} tidak ditemukan`);
  let depth = 0, opened = false;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') { depth++; opened = true; }
    else if (text[i] === '}') { depth--; if (opened && depth === 0) return text.slice(start, i + 1); }
  }
  throw new Error(`fungsi ${name} tidak lengkap`);
}

const constLine = (name) => {
  const m = source.match(new RegExp(`const ${name}=[^\\n]+;`));
  assert.ok(m, `konstanta ${name} tidak ditemukan`);
  return m[0];
};

// --- sandbox -------------------------------------------------------------
const savedCalls = [];
let confirmAnswer = true;
let aiReply = '';

const sandbox = {
  window: { ShortcutDate },
  console,
  Date, Math, Number, String, Array, Object, RegExp, Set, Map, JSON, Promise, isNaN, parseInt, parseFloat,
  getCatList: () => ['Makan', 'Transport', 'Jajan', 'Lainnya'],
  getTX: () => [],
  smartInferCat: (text) => (/kopi/i.test(text) ? 'Jajan' : /bensin|parkir|servis/i.test(text) ? 'Transport' : 'Lainnya'),
  activeCategory: (cat) => cat || 'Lainnya',
  norm: (s) => String(s || '').toLowerCase().trim(),
  hasConfiguredCustomAi: () => true,
  getGeminiApiKey: () => '',
  money: (n) => 'Rp ' + Number(n).toLocaleString('id-ID'),
  esc: (s) => String(s),
  render: () => {},
  toast: () => {},
  $: () => null,
  page: 'home',
  addFrom: (...args) => { savedCalls.push({ kind: 'addFrom', args }); },
  saveDirectTransaction: (data) => { savedCalls.push({ kind: 'save', data }); return { ...data, id: 'tx-' + savedCalls.length }; },
  confirmBox: async () => confirmAnswer,
  pratinjau: () => {},
  parseInput: (text) => (/\d/.test(text) ? { ok: true, item: { amount: 1000, title: 'X' } } : { ok: false, msg: 'Tambahkan nominal.' }),
  callGeminiWithRollingKeys: async () => ({ candidates: [{ content: { parts: [{ text: aiReply }] } }] })
};

vm.createContext(sandbox);
for (const name of ['extractAmountMatches', 'parseAmount', 'cleanSpeechDuplicates', 'txDateLabel', 'voiceIsoDate', 'voiceNeedsAiFallback', 'aiParseVoiceTransactions', 'confirmVoiceAiDraft', 'handleVoiceTranscript', 'parseDateInfo']) {
  vm.runInContext(extractFunction(source, name), sandbox);
}
vm.runInContext(constLine('VOICE_DATE_HINT_RE'), sandbox);

// --- 1. Kapan AI dipakai sebagai cadangan --------------------------------
const needs = (text) => sandbox.voiceNeedsAiFallback(text, sandbox.parseInput(text));

const clear = needs('kemarin beli kopi 94rb');
assert.equal(clear.needed, false, 'kalimat jelas tidak perlu AI');
assert.equal(clear.reason, '');
assert.equal(needs('kopi 20rb bensin 50rb').reason, 'multi_amount', 'dua nominal berbeda -> AI');
assert.equal(needs('servis motor 150rb akhir bulan').reason, 'date_unclear', 'frasa waktu tidak pasti -> AI');
assert.equal(needs('beli sesuatu yang aneh').reason, 'unparsed', 'tidak terbaca -> AI');
assert.equal(needs('').needed, false);
assert.equal(needs('bayar parkir 5rb besok').reason, 'date_unclear', 'tanggal masa depan -> AI');

// --- 2. Normalisasi jawaban AI -----------------------------------------
aiReply = '```json\n' + JSON.stringify({
  i: [
    { n: 'Kopi Susu', a: 20000, c: 2, k: 'e', t: '2026-12-11' },
    { n: 'Bensin', a: 50000, c: 'Transport', k: 'e', t: null },
    { n: 'Servis', a: 150000, c: 3, k: 'e', t: '2030-01-01' },
    { n: 'Gaji', a: 5000000, c: 0, k: 'i', t: '2026-12-01' },
    { n: '', a: 9000, k: 'e' },
    { n: 'Nol', a: 0, k: 'e' },
    { n: 'Minus', a: -5000, k: 'e' }
  ]
}) + '\n```';

(async () => {
  const items = await sandbox.aiParseVoiceTransactions('kopi 20rb bensin 50rb servis akhir bulan gaji 5jt');
  assert.equal(items.length, 4, 'hanya item valid yang lolos');
  assert.equal(items[0].title, 'Kopi Susu');
  assert.equal(items[0].amount, 20000);
  assert.equal(items[0].category, 'Jajan', 'index kategori 2 -> Jajan');
  assert.ok(items[0].date && items[0].date.startsWith('2026-12-11'), 'tanggal valid dipertahankan');
  assert.equal(items[1].category, 'Transport', 'nama kategori juga diterima');
  assert.equal(items[1].date, null, 'tanpa tanggal -> null');
  assert.equal(items[2].category, 'Transport', 'Lainnya untuk pengeluaran diganti hasil inferensi');
  assert.equal(items[2].date, null, 'tanggal mustahil ditolak');
  assert.equal(items[3].type, 'income');

  // Jawaban tidak masuk akal -> daftar kosong, tidak menyimpan apa pun
  aiReply = 'maaf saya tidak paham';
  assert.equal((await sandbox.aiParseVoiceTransactions('halo')).length, 0, 'jawaban bukan JSON -> kosong');
  aiReply = JSON.stringify({ i: [] });
  assert.equal((await sandbox.aiParseVoiceTransactions('halo')).length, 0, 'daftar kosong -> kosong');

  // --- 3. Konfirmasi sebelum simpan -------------------------------------
  savedCalls.length = 0;
  confirmAnswer = false;
  const declined = await sandbox.confirmVoiceAiDraft('kopi 20rb', [{ title: 'Kopi', amount: 20000, type: 'expense', category: 'Jajan', date: '2026-12-11T04:00:00.000Z' }]);
  assert.equal(declined.declined, true);
  assert.equal(declined.saved, 0);
  assert.equal(savedCalls.length, 0, 'batal konfirmasi tidak boleh menyimpan');

  confirmAnswer = true;
  const approved = await sandbox.confirmVoiceAiDraft('kopi 20rb bensin 50rb', [
    { title: 'Kopi', amount: 20000, type: 'expense', category: 'Jajan', date: '2026-12-11T04:00:00.000Z' },
    { title: 'Bensin', amount: 50000, type: 'expense', category: 'Transport', date: null }
  ]);
  assert.equal(approved.saved, 2);
  assert.equal(savedCalls.length, 2);
  assert.equal(savedCalls[0].data.typeLock, true, 'tipe dari AI tidak boleh ditimpa deteksi teks');
  assert.equal(savedCalls[0].data.createdAt, '2026-12-11T04:00:00.000Z');
  assert.equal(savedCalls[1].data.createdAt, undefined, 'tanpa tanggal -> pakai waktu sekarang');

  // --- 4. Alur ucapan: lokal vs AI --------------------------------------
  savedCalls.length = 0;
  aiReply = JSON.stringify({ i: [{ n: 'Kopi', a: 20000, c: 2, k: 'e', t: null }] });
  const local = await sandbox.handleVoiceTranscript('kemarin beli kopi 94rb');
  assert.equal(local.path, 'local');
  assert.equal(savedCalls[0].kind, 'addFrom', 'kasus jelas langsung lewat parser lokal');

  savedCalls.length = 0;
  const viaAi = await sandbox.handleVoiceTranscript('kopi 20rb bensin 50rb');
  assert.equal(viaAi.path, 'ai');
  assert.equal(viaAi.saved, 1);
  assert.equal(savedCalls[0].kind, 'save');

  savedCalls.length = 0;
  confirmAnswer = false;
  const declinedFlow = await sandbox.handleVoiceTranscript('kopi 20rb bensin 50rb');
  assert.equal(declinedFlow.handled, false);
  assert.equal(savedCalls.length, 0, 'batal konfirmasi tidak boleh jatuh ke simpan lokal');

  console.log('voice_ai_fallback_test: OK');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
