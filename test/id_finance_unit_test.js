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
