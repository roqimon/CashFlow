// Regresi untuk temuan audit: C-01 (data rusak tidak boleh ditimpa),
// C-02 (gagal simpan tidak boleh dilaporkan sukses), C-04 (field tambahan tidak boleh hilang),
// H-03 (validasi transaksi per baris + toleransi jam).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const serverSrc = fs.readFileSync(path.join(root, 'account-service', 'server.mjs'), 'utf8');

function extractFunction(src, name) {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `fungsi ${name} tidak ditemukan`);
  let depth = 0, opened = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; opened = true; }
    else if (src[i] === '}') { depth--; if (opened && depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`fungsi ${name} tidak lengkap`);
}

function extractBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `penanda awal tidak ditemukan: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end >= 0, `penanda akhir tidak ditemukan: ${endMarker}`);
  return src.slice(start, end + endMarker.length);
}

// ---------------------------------------------------------------- sandbox frontend
function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  let failKeys = new Set();
  return {
    map,
    failKeys,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (failKeys.has(k)) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
      map.set(k, String(v));
    },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); }
  };
}

function buildTxSandbox(storage) {
  const txSrc = extractFunction(html, 'tx');
  const io = extractBetween(html, "const KEY_TX_CORRUPT=", 'window.invalidateTxCache=invalidateTxCache;');
  const keyTx = html.match(/const KEY_TX='([^']+)'/)[1];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    id: () => 'id-' + Math.random().toString(36).slice(2),
    icon: () => '•',
    KEY_TX: keyTx,
    localStorage: storage,
    toast() {},
    navigate() {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    confirmBox: async () => false,
    downloadFile: () => true,
    dateInput: () => '2026-12-13',
    window: {}
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${txSrc}\n${io}`, sandbox);
  return sandbox;
}

// ---------------------------------------------------------------- C-04
{
  const sandbox = buildTxSandbox(makeStorage());
  const out = sandbox.tx({
    title: 'UPD dinas', amount: 100000, type: 'expense', source: 'st',
    stSessionId: 'ST-1', reimburseStatus: 'pending', updFlag: true,
    notificationId: 'n-9', packageName: 'com.bca'
  });
  assert.equal(out.source, 'st', 'source harus dipertahankan');
  assert.equal(out.stSessionId, 'ST-1', 'stSessionId tidak boleh hilang');
  assert.equal(out.reimburseStatus, 'pending', 'reimburseStatus tidak boleh hilang');
  assert.equal(out.updFlag, true, 'updFlag tidak boleh hilang');
  assert.equal(out.notificationId, 'n-9', 'field integrasi Android harus ikut');
  assert.equal(out.packageName, 'com.bca', 'packageName harus ikut');

  const plain = sandbox.tx({ title: 'Kopi', amount: 18000, type: 'expense' });
  assert.equal(plain.source, 'personal', 'default source tetap personal');
  const income = sandbox.tx({ title: 'Gaji', amount: 1000000, type: 'income', pocketId: 'dapur' });
  assert.equal(income.pocketId, 'bebas', 'pemasukan selalu ke Uang Bebas');
  console.log('C-04 tx() mempertahankan field tambahan: OK');
}

// ---------------------------------------------------------------- C-01
{
  const storage = makeStorage({ aruskas_transactions_v4_st: '[{rusak' });
  const sandbox = buildTxSandbox(storage);
  const list = sandbox.getTX();
  assert.deepEqual([...list], [], 'data rusak dibaca sebagai daftar kosong untuk UI');
  assert.equal(storage.getItem('aruskas_transactions_v4_st'), '[{rusak', 'data rusak TIDAK boleh ditimpa');
  assert.equal(storage.getItem('aruskas_transactions_corrupt_v1'), '[{rusak', 'salinan mentah harus disimpan');

  const saved = sandbox.saveTX([{ id: 'x', title: 'Bakso', amount: 20000, type: 'expense' }]);
  assert.equal(saved, false, 'penulisan harus ditolak selama data lama belum dipulihkan');
  assert.equal(storage.getItem('aruskas_transactions_v4_st'), '[{rusak', 'kunci utama tetap utuh');
  console.log('C-01 data rusak tidak ditimpa: OK');
}

// ---------------------------------------------------------------- C-02
{
  const storage = makeStorage();
  const sandbox = buildTxSandbox(storage);
  storage.failKeys.add('aruskas_transactions_v4_st');
  const ok = sandbox.saveTX([{ id: 'x', title: 'Kopi', amount: 18000, type: 'expense' }]);
  assert.equal(ok, false, 'saveTX harus melaporkan kegagalan');
  assert.equal(storage.getItem('aruskas_transactions_v4_st'), null, 'tidak ada data tersimpan');
  assert.equal(vm.runInContext('TX_SAVE_FAILED', sandbox), true, 'bendera gagal simpan harus aktif untuk menahan toast sukses');

  storage.failKeys.clear();
  assert.equal(sandbox.saveTX([{ id: 'y', title: 'Teh', amount: 5000, type: 'expense' }]), true);
  assert.equal(vm.runInContext('TX_SAVE_FAILED', sandbox), false, 'bendera pulih setelah simpan sukses');
  assert.equal(JSON.parse(storage.getItem('aruskas_transactions_v4_st')).length, 1);
  console.log('C-02 kegagalan simpan terdeteksi: OK');
}

// ---------------------------------------------------------------- H-03
{
  const validateSrc = extractFunction(serverSrc, 'validateTransaction');
  const reasonSrc = extractFunction(serverSrc, 'rejectReason');
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(`${validateSrc}\n${reasonSrc}`, sandbox);

  const good = sandbox.validateTransaction({ id: 'a', title: 'Kopi', amount: 18000, type: 'expense' });
  assert.ok(good, 'transaksi normal harus lolos');

  assert.equal(sandbox.validateTransaction({ id: 'b', title: 'X', amount: 1e20, type: 'expense' }), null);
  assert.match(sandbox.rejectReason({ id: 'b', title: 'X', amount: 1e20, type: 'expense' }), /bilangan bulat aman/);
  // 2e15 masih safe integer tetapi di luar batas wajar aplikasi kas.
  assert.equal(sandbox.validateTransaction({ id: 'b2', title: 'X', amount: 2e15, type: 'expense' }), null);
  assert.match(sandbox.rejectReason({ id: 'b2', title: 'X', amount: 2e15, type: 'expense' }), /terlalu besar/);

  assert.equal(sandbox.validateTransaction({ id: 'c', title: 'x'.repeat(301), amount: 1, type: 'expense' }), null);
  assert.match(sandbox.rejectReason({ id: 'c', title: 'x'.repeat(301), amount: 1, type: 'expense' }), /300 karakter/);

  // Jam perangkat maju 2 jam: dulu memblokir seluruh sinkronisasi, sekarang dipatok ke sekarang.
  const future = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const clamped = sandbox.validateTransaction({ id: 'd', title: 'Kopi', amount: 1000, type: 'expense', updatedAt: future });
  assert.ok(clamped, 'transaksi dengan jam maju tetap diterima');
  assert.ok(new Date(clamped.updatedAt).getTime() <= Date.now() + 1000, 'updatedAt dipatok ke waktu sekarang');

  assert.equal(sandbox.validateTransaction({ id: 'e', title: 'Kopi', amount: -5, type: 'expense' }), null);
  console.log('H-03 validasi per baris + toleransi jam: OK');
}

console.log('audit_integrity_test: OK');
