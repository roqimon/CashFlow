const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Catat cepat: nota berdurasi (hotel/rental) harus dipecah per hari, bukan ditumpuk di satu tanggal.
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const ShortcutDate = require(path.join(root, 'shortcut-date.js'));
const ReceiptAnalysis = require(path.join(root, 'receipt-analysis.js'));

function extractFunction(name) {
  const marker = `function ${name}(`;
  const start = html.indexOf(marker);
  assert.ok(start >= 0, `fungsi ${name} tidak ditemukan`);
  let depth = 0, opened = false;
  for (let i = start; i < html.length; i++) {
    if (html[i] === '{') { depth++; opened = true; }
    else if (html[i] === '}') { depth--; if (opened && depth === 0) return html.slice(start, i + 1); }
  }
  throw new Error(`fungsi ${name} tidak lengkap`);
}

function extractConst(name) {
  const match = html.match(new RegExp(`const ${name}=([^\\n]+);`));
  assert.ok(match, `konstanta ${name} tidak ditemukan`);
  return `const ${name}=${match[1]};`;
}

const sandbox = {
  console,
  window: { ShortcutDate, ReceiptAnalysis },
  localStorage: { getItem: () => null, setItem: () => {} },
  document: { getElementById: () => null },
  Date, Number, String, Math, JSON, Array, Object, RegExp, parseInt, parseFloat, isNaN
};
vm.createContext(sandbox);

vm.runInContext(`
  ${extractFunction('norm')}
  ${extractFunction('money')}
  ${extractFunction('parseAmount')}
  ${extractFunction('extractAmountMatches')}
  ${extractFunction('title')}
  ${extractFunction('inferType')}
  ${extractFunction('dateInput')}
  ${extractFunction('isoDayShift')}
  ${extractFunction('parseDateInfo')}
  ${extractFunction('matchShortcut')}
  ${extractConst('SCAN_SPLIT_RE')}
  ${extractFunction('quickSplitDays')}
  ${extractConst('INDONESIAN_STOPWORDS')}
  const INCOME_RULES = ${html.match(/const INCOME_RULES=(\[\[.*?\]\]);/)[1]};
  const EXPENSE_RULES = ${html.match(/const EXPENSE_RULES=(\[\[.*?\]\]);/)[1]};
  ${extractFunction('smartInferCat')}
  function getSC() { return []; }
  function getCatRecords() { return []; }
  function findCatRecordByCode() { return null; }
  function getCatMem() { return {}; }
  function getTitleMem() { return {}; }
  function getCatList() { return ['Makan', 'Transport', 'Belanja', 'Rumah', 'Tagihan', 'Hiburan & Hobi', 'Lainnya']; }
  function getTX() { return []; }
  function getPockets() { return []; }
  function getActiveSTSession() { return null; }
  function getSTPocket() { return null; }
  function getOrCreateSTPocket() { return null; }
  function getSTSessions() { return []; }
  function getOrCreateSTDepositSession() { return null; }
  function matchPocketPrefix() { return null; }
  function explicitBudgetPocket() { return null; }
  function detectInputType() { return ''; }
  function icon() { return '🍽️'; }
  function tx(o) { return o; }
  function fmt(t) { return t.title + ' ' + t.amount; }
  ${extractFunction('parseInput')}
`, sandbox);

const parse = text => sandbox.parseInput(text);

const hotel = parse('hotel grand zuri 1.5jt 20-23 nov 2026');
assert.ok(hotel.ok, hotel.msg);
assert.equal(hotel.items.length, 3, 'hotel 20-23 Nov harus 3 malam');
assert.deepEqual(hotel.items.map(item => item.amount), [500000, 500000, 500000]);
assert.deepEqual(hotel.items.map(item => item.createdAt.slice(0, 10)), ['2026-11-20', '2026-11-21', '2026-11-22']);
assert.equal(hotel.items[0].title, 'Hotel Grand Zuri (1/3)');
assert.equal(hotel.items.reduce((sum, item) => sum + item.amount, 0), 1500000);
assert.equal(hotel.split.days, 3);

const odd = parse('hotel 1jt 20-23 nov 2026');
assert.equal(odd.items.length, 3);
assert.equal(odd.items.reduce((sum, item) => sum + item.amount, 0), 1000000, 'sisa pembulatan tidak boleh hilang');

// "3 malam" adalah durasi, bukan nominal Rp 3.000.
const nights = parse('hotel 3 malam 1.5jt 20 nov 2026');
assert.ok(nights.ok, nights.msg);
assert.equal(nights.items.length, 3);
assert.equal(nights.items[0].amount, 500000);
assert.deepEqual(nights.items.map(item => item.createdAt.slice(0, 10)), ['2026-11-20', '2026-11-21', '2026-11-22']);

// Rentang tanpa kata hotel/rental tetap satu transaksi seperti sebelumnya.
const plain = parse('makan 20-23 nov 300rb');
assert.ok(plain.ok, plain.msg);
assert.equal(plain.items, undefined);
assert.equal(plain.item.amount, 300000);
assert.match(plain.item.note, /Periode: 20 November 2026/);

// Nota harian biasa tidak boleh ikut terpecah.
const single = parse('indomaret 45rb 10 des 2026');
assert.equal(single.items, undefined);
assert.equal(single.item.amount, 45000);
assert.equal(single.item.createdAt.slice(0, 10), '2026-12-10');

// Durasi tanpa tanggal mulai tidak dipecah (tidak membuat transaksi bertanggal masa depan).
const noDate = parse('hotel 3 malam 1.5jt');
assert.ok(noDate.ok, noDate.msg);
assert.equal(noDate.items, undefined);
assert.equal(noDate.item.amount, 1500000);

console.log('quick_add_duration_split_test: OK');
