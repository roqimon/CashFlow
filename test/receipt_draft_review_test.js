const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Bulk input nota: hasil AI tampil sebagai baris yang bisa diedit semua kolomnya
// (keterangan, nominal, tanggal, jenis, kategori, pos) sebelum disimpan.
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

const draftStart = html.indexOf('<div id="scanDraftSection"');
assert.ok(draftStart > 0, 'modal nota harus punya bagian baris hasil AI');
const draftEnd = html.indexOf('<div class="form-grid" id="scanManualSection">', draftStart);
assert.ok(draftEnd > draftStart, 'bagian baris harus berada sebelum form manual');
const draftMarkup = html.slice(draftStart, draftEnd);

for (const id of ['scanDraftSummary', 'scanDraftList', 'scanDraftAddBtn', 'scanDraftSaveBtn']) {
  assert.ok(draftMarkup.includes(`id="${id}"`), `#${id} harus ada di bagian baris`);
}

// Setiap kolom punya input sendiri dan bisa diubah.
for (const cls of ['scan-draft-title', 'scan-draft-amount', 'scan-draft-date', 'scan-draft-type', 'scan-draft-category', 'scan-draft-pocket']) {
  assert.ok(html.includes(cls), `kolom ${cls} harus tersedia`);
}
assert.ok(/scan-draft-amount thousands-input/.test(html), 'nominal memakai pemformat ribuan');
assert.ok(/scan-draft-date" type="date"/.test(html), 'tanggal per baris memakai input date');
assert.ok(/data-draft-del=/.test(html), 'setiap baris bisa dihapus');

// Simpan membaca isi baris (bukan nilai yang ditangkap saat AI membaca).
assert.match(html, /function collectScanDrafts\([\s\S]*?querySelectorAll\('\.scan-draft-row'\)/);
assert.match(html, /async function saveScanDrafts\([\s\S]*?collectScanDrafts\(/);
assert.match(html, /async function saveScanDrafts\([\s\S]*?saveReceiptWithChoice\(/);
assert.match(html, /function saveScanDrafts|async function saveScanDrafts/);
assert.match(html, /if\(parsed\.error\)\{alert\(parsed\.error\);return\}/, 'nominal kosong harus ditolak, bukan disimpan');

// Pecahan per malam tetap menghasilkan tanggal berbeda per baris.
assert.match(html, /function buildReceiptDrafts\([\s\S]*?scanSplitParts\(splitRange,amount\)/);
assert.match(html, /function buildReceiptDrafts\([\s\S]*?scanDateInputValue\(part\.createdAt\)/);

// Menambah baris mewarisi kolom baris terakhir supaya tidak mengetik ulang.
assert.match(html, /function addScanDraftRow\(seed\)\{[\s\S]*?const last=scanDraftRows\[scanDraftRows\.length-1\]/);

// Ganti berkas baru harus mengosongkan baris lama.
assert.match(html, /receiptScanCompleted=false;\n  setScanSplitRange\(null\);\n  hideScanDrafts\(\);/, 'berkas baru harus mereset baris');

console.log('receipt_draft_review_test: OK');
