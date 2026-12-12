const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const ShortcutDate = require(path.join(root, 'shortcut-date.js'));

function extractFunction(text, name) {
  const start = text.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `fungsi ${name} tidak ditemukan`);
  let depth = 0, opened = false;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') { depth++; opened = true; }
    else if (text[i] === '}') { depth--; if (opened && depth === 0) return text.slice(start, i + 1); }
  }
  throw new Error(`fungsi ${name} tidak lengkap`);
}

const NOW = new Date(2026, 11, 12, 9, 30, 0, 0); // Sabtu, 12 Desember 2026

// --- 1. Parser tanggal relatif pada ShortcutDate -------------------------
const single = (text) => ShortcutDate.parse(text, NOW);

const kopiKemarin = single('kemarin beli kopi 94 ribu');
assert.equal(kopiKemarin.kind, 'single');
assert.equal(kopiKemarin.start, '2026-12-11');
assert.equal(kopiKemarin.cleanText, 'beli kopi 94 ribu');

assert.equal(single('kopi kemarin').start, '2026-12-11');
assert.equal(single('kemarin lusa bensin 50rb').start, '2026-12-10');
assert.equal(single('kemarin dulu bensin 50rb').start, '2026-12-10');
assert.equal(single('tiga hari yang lalu bensin 50rb').start, '2026-12-09');
assert.equal(single('2 hari lalu jajan 20rb').start, '2026-12-10');
assert.equal(single('seminggu lalu makan 25rb').start, '2026-12-05');
assert.equal(single('2 minggu lalu jajan 20rb').start, '2026-11-28');
assert.equal(single('bulan lalu gaji 5jt').start, '2026-11-12');
assert.equal(single('tadi kopi 94k').start, '2026-12-12');
assert.equal(single('tadi pagi kopi 15rb').start, '2026-12-12');
assert.equal(single('tadi pagi kopi 15rb').cleanText, 'kopi 15rb');
assert.equal(single('tadi malam kopi 15rb').start, '2026-12-11');
assert.equal(single('hari ini parkir 5rb').start, '2026-12-12');
assert.equal(single('semalam makan 30rb').start, '2026-12-11');

// Tanggal relatif harus menang atas tebakan angka ("3 hari lalu" bukan nominal).
assert.equal(single('tiga hari lalu bensin 50rb').cleanText, 'bensin 50rb');

// Tanpa kata tanggal relatif, tidak boleh ada deteksi palsu.
assert.equal(single('kopi 94k').kind, 'none');
assert.equal(single('makan siang 35 ribu').kind, 'none');

// Format rentang & tanggal eksplisit tetap jalan.
const range = single('1-5 Oktober makan 10rb');
assert.equal(range.kind, 'range');
assert.equal(range.start, '2026-10-01');
assert.equal(single('tgl 5 Des kopi 20rb').start, '2026-12-05');

// Akhir bulan dipertahankan saat memakai "bulan lalu".
assert.equal(ShortcutDate.parse('bulan lalu', new Date(2026, 2, 31, 10, 0)).start, '2026-02-28');

// --- 2. Integrasi parseDateInfo (dipakai parseInput & input suara) -------
const sandbox = vm.createContext({ window: { ShortcutDate }, Date, Number, String, Math, isNaN });
vm.runInContext(extractFunction(source, 'parseDateInfo'), sandbox);
vm.runInContext(extractFunction(source, 'txDateLabel'), sandbox);

const info = sandbox.parseDateInfo('kemarin beli kopi 94 ribu');
assert.equal(info.hasDate, true);
const expected = new Date(2026, 11, 11, 12, 0, 0, 0);
assert.equal(new Date(info.date).getTime(), expected.getTime(), 'tanggal harus 11 Des 2026 jam 12:00 lokal');
assert.equal(info.cleanText, 'beli kopi 94 ribu');

const noDate = sandbox.parseDateInfo('kopi 94 ribu');
assert.equal(noDate.hasDate, false);

// Label tanggal untuk pratinjau & toast.
const todayIso = new Date(2026, 11, 12, 8, 0, 0, 0).toISOString();
assert.equal(sandbox.txDateLabel(todayIso), '', 'transaksi hari ini tidak perlu badge tanggal');
assert.equal(sandbox.txDateLabel(new Date(2026, 11, 11, 8).toISOString()), 'kemarin');
assert.equal(sandbox.txDateLabel(new Date(2026, 11, 10, 8).toISOString()), 'kemarin lusa');
assert.equal(sandbox.txDateLabel(new Date(2026, 11, 9, 8).toISOString()), '3 hari lalu');

console.log('relative_date_voice_test: OK');
