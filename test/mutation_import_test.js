const test = require('node:test');
const assert = require('node:assert/strict');
const MI = require('../mutation-import.js');

const NOW = new Date('2026-12-18T09:00:00+07:00');

test('parseAmountToken: format Indonesia dan internasional', () => {
  assert.equal(MI.parseAmountToken('Rp 1.234.567,00').value, 1234567);
  assert.equal(MI.parseAmountToken('50.000').value, 50000);
  assert.equal(MI.parseAmountToken('-50.000').negative, true);
  assert.equal(MI.parseAmountToken('-50.000').value, 50000);
  assert.equal(MI.parseAmountToken('(75.500)').negative, true);
  assert.equal(MI.parseAmountToken('1,234,567.89').value, 1234567.89);
  assert.equal(MI.parseAmountToken('Rp 250.000,00 DB').marker, 'db');
  assert.equal(MI.parseAmountToken('250.000,00 CR').marker, 'cr');
  assert.equal(MI.parseAmountToken('12,50').value, 12.5);
  assert.equal(MI.parseAmountToken('abc'), null);
});

test('parseDateToken: berbagai format', () => {
  assert.equal(MI.parseDateToken('01/12/2026', { now: NOW }), '2026-12-01');
  assert.equal(MI.parseDateToken('1-12-26', { now: NOW }), '2026-12-01');
  assert.equal(MI.parseDateToken('2026-12-01', { now: NOW }), '2026-12-01');
  assert.equal(MI.parseDateToken('1 Des 2026', { now: NOW }), '2026-12-01');
  assert.equal(MI.parseDateToken('01/12/2026 08:30', { now: NOW }), '2026-12-01');
  assert.equal(MI.parseDateToken('31/02/2026', { now: NOW }), '');
  assert.equal(MI.parseDateToken('01/01/2029', { now: NOW }), '');
});

test('CSV titik-koma dengan kolom Debit/Kredit/Saldo (gaya rekening bank)', () => {
  const csv = [
    'Tanggal;Keterangan;Debit;Kredit;Saldo',
    '01/12/2026;TRANSFER KE BUDI;500.000,00;;2.500.000,00',
    '02/12/2026;GAJI DESEMBER;;5.000.000,00;7.500.000,00',
    '03/12/2026;BAYAR LISTRIK;250.000,00;;7.250.000,00',
    '04/12/2026;SALDO AWAL;;;7.250.000,00',
    '05/12/2026;BELANJA INDOMARET;45.500,00;;7.204.500,00',
    'Keterangan: saldo akhir 7.204.500,00'
  ].join('\n');
  const res = MI.parse(csv, { now: NOW });
  assert.equal(res.meta.mode, 'delimited');
  assert.equal(res.meta.delimiter, ';');
  assert.equal(res.meta.columns.mode, 'split');
  assert.equal(res.rows.length, 4);
  assert.deepEqual(res.rows[0], { date: '2026-12-01', title: 'TRANSFER KE BUDI', amount: 500000, type: 'expense', raw: res.rows[0].raw, line: 2 });
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[1].amount, 5000000);
  assert.equal(res.rows[2].amount, 250000);
  assert.equal(res.rows[3].title, 'BELANJA INDOMARET');
});

test('CSV koma dengan kutip dan kolom Amount bertanda negatif (gaya e-wallet)', () => {
  const csv = [
    'Date,Description,Amount',
    '2026-12-01,"Kopi Kenangan, Senayan",-25000',
    '2026-12-02,"Top Up GoPay",100000',
    '2026-12-03,"GoFood, Bakmi",-42000'
  ].join('\n');
  const res = MI.parse(csv, { now: NOW });
  assert.equal(res.meta.delimiter, ',');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].title, 'Kopi Kenangan, Senayan');
  assert.equal(res.rows[0].type, 'expense');
  assert.equal(res.rows[0].amount, 25000);
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[1].amount, 100000);
  assert.equal(res.rows[2].amount, 42000);
});

test('CSV dengan kolom Tipe (DB/CR) dan nominal selalu positif', () => {
  const csv = [
    'Tanggal;Keterangan;Nominal;Tipe;Saldo',
    '01/12/2026;TARIK TUNAI ATM;200.000;DB;800.000',
    '02/12/2026;TRANSFER MASUK;1.000.000;CR;1.800.000'
  ].join('\n');
  const res = MI.parse(csv, { now: NOW });
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].type, 'expense');
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[1].amount, 1000000);
});

test('CSV tanpa header: infer kolom tanggal, keterangan, nominal, saldo', () => {
  const csv = [
    '01/12/2026;TRANSFER KE BUDI;-500.000;2.500.000',
    '02/12/2026;GAJI MASUK;5.000.000;7.500.000',
    '03/12/2026;BAYAR LISTRIK;-250.000;7.250.000'
  ].join('\n');
  const res = MI.parse(csv, { now: NOW });
  assert.equal(res.meta.inferred, true);
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].amount, 500000);
  assert.equal(res.rows[0].type, 'expense');
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[2].title, 'BAYAR LISTRIK');
});

test('teks PDF: nominal + saldo berjalan menentukan masuk/keluar', () => {
  const text = [
    'REKENING TABUNGAN - MUTASI',
    'Tanggal Transaksi   Keterangan   Mutasi   Saldo',
    '01/12/2026 TRANSFER KE BUDI 500.000,00 2.500.000,00',
    '02/12/2026 GAJI DESEMBER 5.000.000,00 7.500.000,00',
    '03/12/2026 BAYAR LISTRIK 250.000,00 DB 7.250.000,00',
    'Halaman 1 dari 2'
  ].join('\n');
  const res = MI.parse(text, { now: NOW });
  assert.equal(res.meta.mode, 'lines');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].type, 'expense');
  assert.equal(res.rows[0].title, 'TRANSFER KE BUDI');
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[1].amount, 5000000);
  assert.equal(res.rows[2].type, 'expense');
  assert.equal(res.rows[2].amount, 250000);
});

test('teks tanpa kolom saldo: penanda CR/DB dan kata kunci pemasukan', () => {
  const text = [
    '01/12/2026 BAYAR KOPI Rp 25.000 DB',
    '02/12/2026 TERIMA TRANSFER DARI ANDI Rp 150.000 CR',
    '03/12/2026 BENSIN 100.000'
  ].join('\n');
  const res = MI.parse(text, { now: NOW });
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].type, 'expense');
  assert.equal(res.rows[0].amount, 25000);
  assert.equal(res.rows[0].title, 'BAYAR KOPI');
  assert.equal(res.rows[1].type, 'income');
  assert.equal(res.rows[1].amount, 150000);
  assert.equal(res.rows[2].amount, 100000);
  assert.equal(res.rows[2].title, 'BENSIN');
});

test('baris rusak dilaporkan di skipped, bukan diimpor sebagai nol', () => {
  const csv = [
    'Tanggal;Keterangan;Nominal;Saldo',
    '01/12/2026;BELANJA;50.000;950.000',
    '02/12/2026;TANPA NOMINAL;;900.000'
  ].join('\n');
  const res = MI.parse(csv, { now: NOW });
  assert.equal(res.rows.length, 1);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /Nominal/);
});

test('teks kosong / sampah menghasilkan nol baris tanpa error', () => {
  const res = MI.parse('halo dunia\nini bukan mutasi', { now: NOW });
  assert.equal(res.rows.length, 0);
  assert.equal(MI.parse('', { now: NOW }).rows.length, 0);
});
