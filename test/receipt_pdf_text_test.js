const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const PdfText = require('../receipt-pdf-text.js');

function buildPdf(rows) {
  const content = rows.map(([size, x, y, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${String(text).replace(/([()\\])/g, '\\$1')}) Tj ET`).join('\n');
  const compressed = zlib.deflateSync(Buffer.from(content, 'latin1'));
  const chunks = [];
  const push = value => chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1'));
  push('%PDF-1.4\n');
  const offsets = [0];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  ];
  objects.forEach((body, index) => {
    offsets[index + 1] = Buffer.concat(chunks).length;
    push(`${index + 1} 0 obj\n${body}\nendobj\n`);
  });
  offsets[5] = Buffer.concat(chunks).length;
  push(`5 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`);
  push(compressed);
  push('\nendstream\nendobj\n');
  const xrefAt = Buffer.concat(chunks).length;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(`${xref}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
  return Buffer.concat(chunks);
}

const NOW = new Date('2026-12-12T09:00:00+07:00');

test('reads a rental car invoice: grand total wins over subtotal and deposit', async () => {
  const pdf = buildPdf([
    [18, 50, 790, 'PT MAJU RENTAL MOBIL'],
    [10, 50, 760, 'Invoice No: INV/2026/0912'],
    [10, 50, 740, 'Tanggal: 12/12/2026'],
    [11, 50, 700, 'Sewa Mobil Avanza - 2 hari'],
    [11, 50, 680, 'Subtotal Rp 1.500.000'],
    [11, 50, 660, 'DP Rp 500.000'],
    [13, 50, 630, 'GRAND TOTAL Rp 1.000.000']
  ]);
  const result = await PdfText.analyze(pdf, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.total.value, 1000000);
  assert.equal(result.date, '2026-12-12');
  assert.match(result.title, /RENTAL/i);
});

test('reads a ferry ticket total written with IDR and thousand dots', async () => {
  const pdf = buildPdf([
    [16, 50, 790, 'ASDP INDONESIA FERRY'],
    [10, 50, 760, 'Tiket Kapal - Kelas Ekonomi'],
    [10, 50, 740, 'Tanggal beli 12/12/2026'],
    [10, 50, 720, 'Berangkat 2026-12-20'],
    [11, 50, 700, 'Harga Satuan Rp 385.000'],
    [11, 50, 680, 'Jumlah Penumpang 2'],
    [12, 50, 650, 'TOTAL BAYAR IDR 770.000']
  ]);
  const result = await PdfText.analyze(pdf, { now: NOW });
  assert.equal(result.total.value, 770000);
  assert.equal(result.date, '2026-12-12');
});

test('handles Indonesian amount formats', () => {
  assert.equal(PdfText.parseAmountToken('1.250.000'), 1250000);
  assert.equal(PdfText.parseAmountToken('1,250,000'), 1250000);
  assert.equal(PdfText.parseAmountToken('1250000'), 1250000);
  assert.equal(PdfText.parseAmountToken('1.250.000,00'), 1250000);
  assert.equal(PdfText.parseAmountToken('385.000,-'), 385000);
  assert.equal(PdfText.parseAmountToken(''), 0);
});

test('guesses the receipt date from numeric and named formats', () => {
  assert.equal(PdfText.guessDate('Tanggal cetak 05/01/2026', NOW), '2026-01-05');
  assert.equal(PdfText.guessDate('Tanggal 05 Januari 2026', NOW), '2026-01-05');
  assert.equal(PdfText.guessDate('nomor 12/13/2026 tidak valid', NOW), null);
});

test('falls back to the largest plausible amount when no keyword exists', () => {
  const total = PdfText.guessTotal('Pembayaran\nRp 250.000\nRp 90.000');
  assert.equal(total.value, 250000);
});

test('rejects files that are not PDFs and PDFs without readable text', async () => {
  const notPdf = await PdfText.analyze(Buffer.from('hello world'));
  assert.equal(notPdf.ok, false);
  const empty = await PdfText.analyze(buildPdf([]));
  assert.equal(empty.ok, false);
});

function buildScannedPdf(jpegBytes) {
  const chunks = [];
  const push = value => chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1'));
  push('%PDF-1.4\n');
  const offsets = [0];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>'
  ];
  objects.forEach((body, index) => {
    offsets[index + 1] = Buffer.concat(chunks).length;
    push(`${index + 1} 0 obj\n${body}\nendobj\n`);
  });
  offsets[4] = Buffer.concat(chunks).length;
  push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
  push(jpegBytes);
  push('\nendstream\nendobj\n');
  offsets[5] = Buffer.concat(chunks).length;
  const content = Buffer.from('q 400 0 0 500 60 200 cm /Im0 Do Q', 'latin1');
  push(`5 0 obj\n<< /Length ${content.length} >>\nstream\n`);
  push(content);
  push('\nendstream\nendobj\n');
  const xrefAt = Buffer.concat(chunks).length;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(`${xref}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
  return Buffer.concat(chunks);
}

test('exposes the embedded JPEG of a scanned PDF for the vision fallback', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const result = await PdfText.analyze(buildScannedPdf(jpeg));
  assert.equal(result.ok, false);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].length, jpeg.length);
});
