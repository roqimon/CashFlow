const assert = require('node:assert/strict');
const { test } = require('node:test');

const store = {};
global.localStorage = {
  getItem: k => (Object.hasOwn(store, k) ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
  clear: () => { for (const k of Object.keys(store)) delete store[k]; }
};

const idFin = require('../id-finance.js');

test('computeWalletBalances tracks opening balances, normal tx, transfers, and settled debts', () => {
  localStorage.clear();
  const wallets = [
    { id: 'wallet-cash', name: 'Tunai', type: 'cash', icon: '💵', openingBalance: 500000 },
    { id: 'wallet-bank', name: 'Bank', type: 'bank', icon: '🏦', openingBalance: 2000000 }
  ];
  const txs = [
    { id: '1', type: 'expense', amount: 50000, walletId: 'wallet-cash', txKind: 'normal' },
    { id: '2', type: 'expense', amount: 200000, walletId: 'wallet-bank', toWalletId: 'wallet-cash', txKind: 'transfer' },
    { id: '3', type: 'expense', amount: 100000, walletId: 'wallet-cash', txKind: 'receivable', debtStatus: 'open' },
    { id: '4', type: 'income', amount: 150000, walletId: 'wallet-bank', txKind: 'debt', debtStatus: 'settled', settledWalletId: 'wallet-bank' }
  ];
  const res = idFin.computeWalletBalances(wallets, txs);
  const cash = res.wallets.find(w => w.id === 'wallet-cash');
  const bank = res.wallets.find(w => w.id === 'wallet-bank');
  assert.equal(cash.balance, 550000); // 500k - 50k + 200k - 100k
  assert.equal(bank.balance, 1800000); // 2000k - 200k + 150k - 150k
  assert.equal(res.totalBalance, 2350000);
});

test('inferWalletId detects Indonesian payment channels', () => {
  assert.equal(idFin.inferWalletId('kopi kenangan 25rb qris'), 'wallet-ewallet');
  assert.equal(idFin.inferWalletId('bayar listrik via bca'), 'wallet-bank');
  assert.equal(idFin.inferWalletId('parkir motor 2rb tunai'), 'wallet-cash');
});

test('parseBankOrQrisText extracts merchant, amount, and wallet hint', () => {
  const res = idFin.parseBankOrQrisText('Pembayaran QRIS Rp 45.000 di Kopi Kenangan via BCA berhasil');
  assert.ok(res);
  assert.equal(res.title, 'Kopi Kenangan');
  assert.equal(res.amount, 45000);
  assert.equal(res.type, 'expense');
  assert.equal(res.walletId, 'wallet-bank');
});

test('parseBankOrQrisText: notifikasi transfer masuk terbaca sebagai pemasukan + nama pengirim utuh', () => {
  const bca = idFin.parseBankOrQrisText('BCA: Transfer masuk Rp1.500.000 dari BUDI SANTOSO tgl 18/12/2026');
  assert.equal(bca.type, 'income');
  assert.equal(bca.amount, 1500000);
  assert.equal(bca.title, 'Budi Santoso');
  assert.equal(bca.walletId, 'wallet-bank');
  assert.equal(bca.date, '2026-12-18');
  assert.equal(bca.formattedInput, '+Budi Santoso 1500000 18/12/2026');

  const dana = idFin.parseBankOrQrisText('DANA: Kamu menerima transfer Rp 250.000 dari Ani. Saldo kini Rp 1.250.000');
  assert.equal(dana.type, 'income');
  assert.equal(dana.amount, 250000, 'nominal saldo tidak boleh dipakai');
  assert.equal(dana.title, 'Ani');
  assert.equal(dana.walletId, 'wallet-ewallet');

  const ovo = idFin.parseBankOrQrisText('OVO: Transfer dari Andi Rp 100.000 berhasil diterima');
  assert.equal(ovo.type, 'income');
  assert.equal(ovo.title, 'Andi');
  assert.equal(ovo.amount, 100000);

  const bni = idFin.parseBankOrQrisText('BNI: Dana masuk Rp 350.000 dari PT MAJU JAYA via transfer');
  assert.equal(bni.type, 'income');
  assert.equal(bni.title, 'PT Maju Jaya');
  assert.equal(bni.walletId, 'wallet-bank');
});

test('parseBankOrQrisText: pengeluaran tetap pengeluaran, nominal saldo & dompet awalan benar', () => {
  const gopay = idFin.parseBankOrQrisText('GoPay: Pembayaran ke Tokopedia Rp125.500 berhasil. Ref 123456');
  assert.equal(gopay.type, 'expense');
  assert.equal(gopay.title, 'Tokopedia');
  assert.equal(gopay.amount, 125500);
  assert.equal(gopay.walletId, 'wallet-ewallet');

  const debit = idFin.parseBankOrQrisText('BRI: Transaksi debit Rp 75.000 di Indomaret tgl 18-12-2026 pukul 14:03');
  assert.equal(debit.type, 'expense');
  assert.equal(debit.title, 'Indomaret');
  assert.equal(debit.walletId, 'wallet-bank');

  const cc = idFin.parseBankOrQrisText('BCA: Kartu kredit Anda digunakan Rp 500.000 di TOKOPEDIA');
  assert.equal(cc.type, 'expense');
  assert.equal(cc.title, 'Tokopedia');

  const ccPay = idFin.parseBankOrQrisText('BCA: Pembayaran kartu kredit Rp 750.000 berhasil');
  assert.equal(ccPay.type, 'expense');
  assert.equal(ccPay.title, 'Pembayaran Kartu Kredit');

  const topup = idFin.parseBankOrQrisText('GoPay: Top up berhasil Rp 100.000');
  assert.equal(topup.type, 'expense');
  assert.equal(topup.title, 'Top Up');

  // Saldo disebut lebih dulu, nominal transaksi tetap yang dipilih.
  const saldoDulu = idFin.parseBankOrQrisText('Saldo Anda Rp 1.250.000. Transfer masuk Rp 250.000 dari Ani');
  assert.equal(saldoDulu.amount, 250000);
  assert.equal(saldoDulu.type, 'income');
  assert.equal(saldoDulu.title, 'Ani');

  // Awalan bank menang atas kata "tunai" di teks.
  const tarik = idFin.parseBankOrQrisText('Mandiri: Penarikan tunai Rp 200.000 di ATM Sudirman');
  assert.equal(tarik.type, 'expense');
  assert.equal(tarik.walletId, 'wallet-bank');

  assert.equal(idFin.parseBankOrQrisText('tidak ada nominal di sini'), null);
});

test('parseBankOrQrisText: tanggal notifikasi ikut tercatat (dd/mm/yyy, dd-mm-yyyy, "18 Des 2026", ISO)', () => {
  const slash = idFin.parseBankOrQrisText('BCA: Transfer masuk Rp1.500.000 dari BUDI SANTOSO tgl 15/12/2026');
  assert.equal(slash.date, '2026-12-15');
  assert.equal(slash.formattedInput, '+Budi Santoso 1500000 15/12/2026');

  const dash = idFin.parseBankOrQrisText('BRI: Transaksi debit Rp 75.000 di Indomaret tgl 14-12-2026 pukul 14:03');
  assert.equal(dash.date, '2026-12-14');
  assert.equal(dash.type, 'expense');

  const teks = idFin.parseBankOrQrisText('DANA: Kamu menerima transfer Rp 250.000 dari Ani tgl 12 Des 2026. Saldo kini Rp 1.250.000');
  assert.equal(teks.date, '2026-12-12');
  assert.equal(teks.title, 'Ani');

  const iso = idFin.parseBankOrQrisText('BNI: Dana masuk Rp 350.000 dari PT MAJU JAYA 2026-12-10');
  assert.equal(iso.date, '2026-12-10');
  assert.equal(iso.title, 'PT Maju Jaya');

  // Tanggal masa depan / tidak valid diabaikan, nominal tetap terbaca.
  const future = idFin.parseBankOrQrisText('BCA: Transfer masuk Rp 1.500.000 dari BUDI tgl 31/12/2099');
  assert.equal(future.date, null);
  assert.equal(future.amount, 1500000);
  assert.equal(future.formattedInput, '+Budi 1500000');

  const bad = idFin.parseBankOrQrisText('BCA: Transfer masuk Rp 1.500.000 dari BUDI tgl 32/13/2026');
  assert.equal(bad.date, null);

  // Notif tanpa tanggal tetap tanpa token tanggal.
  const none = idFin.parseBankOrQrisText('Pembayaran QRIS Rp 45.000 di Kopi Kenangan via BCA berhasil');
  assert.equal(none.date, null);
  assert.equal(none.formattedInput, 'Kopi Kenangan 45000');
});

test('getPendingBillsForCycle excludes paid bills for current cycle', () => {
  const cycleStart = new Date(2026, 10, 25);
  const cKey = idFin.cycleKeyFromDate(cycleStart);
  const bills = [
    { id: 'b1', title: 'WiFi', amount: 300000, dueDay: 10, isActive: true, lastPaidCycleKey: '' },
    { id: 'b2', title: 'Listrik', amount: 250000, dueDay: 5, isActive: true, lastPaidCycleKey: cKey }
  ];
  assert.equal(idFin.totalPendingBillsAmount(cycleStart, bills), 300000);
});

test('getDueSoonBills flags overdue and upcoming bills within 3 days', () => {
  const cycleStart = new Date(2026, 10, 25); // Nov 25
  const cycleEnd = new Date(2026, 11, 24);   // Dec 24
  const now = new Date(2026, 11, 7);         // Dec 7
  const bills = [
    { id: 'b1', title: 'Listrik', amount: 200000, dueDay: 5, isActive: true, lastPaidCycleKey: '' }, // -2 days (overdue)
    { id: 'b2', title: 'WiFi', amount: 300000, dueDay: 10, isActive: true, lastPaidCycleKey: '' },   // +3 days (due soon)
    { id: 'b3', title: 'Kos', amount: 1000000, dueDay: 20, isActive: true, lastPaidCycleKey: '' }    // +13 days (not yet)
  ];
  const due = idFin.getDueSoonBills(cycleStart, cycleEnd, now, 3, bills);
  assert.deepEqual(due.map(d => d.id), ['b1', 'b2']);
  assert.equal(due[0].diffDays, -2);
  assert.equal(due[1].diffDays, 3);
});
