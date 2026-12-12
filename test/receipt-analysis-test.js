const test = require('node:test');
const assert = require('node:assert/strict');
const ReceiptAnalysis = require('../receipt-analysis.js');

test('uses a valid printed date and falls back for absent or impossible dates', () => {
  const upload = new Date('2026-10-21T08:15:00+07:00');
  assert.equal(ReceiptAnalysis.receiptDate('2026-10-19', upload), '2026-10-19T12:00:00.000Z');
  assert.equal(ReceiptAnalysis.receiptDate('19/10/2026', upload), '2026-10-19T12:00:00.000Z');
  assert.equal(ReceiptAnalysis.receiptDate('31/02/2026', upload), upload.toISOString());
  assert.equal(ReceiptAnalysis.receiptDate(null, upload), upload.toISOString());
});

test('accepts reconciled product rows and never adds the receipt total twice', () => {
  const result = ReceiptAnalysis.chooseTransactions({merchant:'Indomaret',total:18000,items:[{title:'Roti',amount:8000,category:'Makan'},{title:'Air mineral',amount:10000,category:'Belanja'}]}, ['Makan','Belanja']);
  assert.equal(result.mode, 'items');
  assert.equal(result.items.length, 2);
  assert.equal(result.items.reduce((sum, item) => sum + item.amount, 0), 18000);
});

test('falls back to one merchant total when product rows are incomplete', () => {
  const result = ReceiptAnalysis.chooseTransactions({merchant:'Indomaret',total:20000,items:[{title:'Roti',amount:8000,category:'Makan'}]}, ['Makan']);
  assert.equal(result.mode, 'total');
  assert.deepEqual(result.items.map(item => [item.title,item.amount]), [['Indomaret',20000]]);
});

test('rejects an unverified subtotal as a complete receipt', () => {
  const result = ReceiptAnalysis.chooseTransactions({merchant:'Toko',items:[{title:'Roti',amount:8000}]}, ['Makan']);
  assert.equal(result.mode, 'manual');
});

test('reads a hotel stay as nights, not calendar days (20-23 Nov = 3 malam)', () => {
  const upload = new Date('2026-12-12T08:00:00+07:00');
  const range = ReceiptAnalysis.receiptRange('2026-11-20', '2026-11-23', null, upload);
  assert.equal(range.days, 3);
  assert.deepEqual(range.dates, ['2026-11-20T12:00:00.000Z', '2026-11-21T12:00:00.000Z', '2026-11-22T12:00:00.000Z']);
  assert.equal(range.end, '2026-11-23T12:00:00.000Z');
});

test('uses the printed night count when the checkout date is missing', () => {
  const upload = new Date('2026-12-12T08:00:00+07:00');
  const range = ReceiptAnalysis.receiptRange('20/11/2026', null, 3, upload);
  assert.equal(range.days, 3);
  assert.equal(range.dates.length, 3);
});

test('ignores ranges that are not a real multi-day stay', () => {
  const upload = new Date('2026-12-12T08:00:00+07:00');
  assert.equal(ReceiptAnalysis.receiptRange('2026-11-20', '2026-11-20', null, upload), null);
  assert.equal(ReceiptAnalysis.receiptRange('2026-11-23', '2026-11-20', null, upload), null);
  assert.equal(ReceiptAnalysis.receiptRange('2026-11-20', null, 1, upload), null);
  assert.equal(ReceiptAnalysis.receiptRange('2027-02-20', '2027-02-23', null, upload), null);
  assert.equal(ReceiptAnalysis.receiptRange('2026-11-20', '2027-06-23', null, upload), null);
});

test('splits a total evenly and keeps the sum exact', () => {
  const parts = ReceiptAnalysis.splitAmount(1000000, 3);
  assert.deepEqual(parts, [333334, 333333, 333333]);
  assert.equal(parts.reduce((sum, part) => sum + part, 0), 1000000);
  assert.deepEqual(ReceiptAnalysis.splitAmount(1000, 3), [334, 333, 333]);
});

test('refuses splits that would create empty rows', () => {
  assert.deepEqual(ReceiptAnalysis.splitAmount(100, 1), []);
  assert.deepEqual(ReceiptAnalysis.splitAmount(2, 3), []);
  assert.deepEqual(ReceiptAnalysis.splitAmount(0, 3), []);
});
