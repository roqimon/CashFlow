(function (root) {
  'use strict';

  const KEY_WALLETS = 'aruskas_wallets_v1';
  const KEY_RECURRING = 'aruskas_recurring_v1';
  const KEY_ONBOARDING = 'aruskas_onboarding_v1';

  const DEFAULT_WALLETS = [
    { id: 'wallet-cash', name: 'Tunai', type: 'cash', icon: '💵', openingBalance: 0, color: '#3f704b' },
    { id: 'wallet-bank', name: 'Bank', type: 'bank', icon: '🏦', openingBalance: 0, color: '#2d74da' },
    { id: 'wallet-ewallet', name: 'E-Wallet', type: 'ewallet', icon: '📱', openingBalance: 0, color: '#b65337' }
  ];

  const BILL_PRESETS = [
    { title: 'Listrik / Token PLN', amount: 250000, dueDay: 5, category: 'Tagihan & Utilitas', icon: '💡' },
    { title: 'WiFi / Internet', amount: 300000, dueDay: 10, category: 'Tagihan & Utilitas', icon: '📶' },
    { title: 'Cicilan / Angsuran', amount: 1000000, dueDay: 15, category: 'Cicilan & Finansial', icon: '💳' },
    { title: 'Kirim Orang Tua', amount: 500000, dueDay: 26, category: 'Sosial & Sedekah', icon: '🤲' },
    { title: 'Kos / Kontrakan', amount: 1200000, dueDay: 1, category: 'Tagihan & Utilitas', icon: '🏠' },
    { title: 'BPJS Kesehatan', amount: 150000, dueDay: 10, category: 'Kesehatan', icon: '🩺' }
  ];

  function safeParse(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  function safeSave(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      console.error('[ArusKasID] Failed saving', key, err);
      return false;
    }
  }

  function normalizeWallet(w) {
    if (!w || typeof w !== 'object') return null;
    const id = String(w.id || '').trim();
    const name = String(w.name || '').trim().slice(0, 40);
    if (!id || !name) return null;
    const type = ['cash', 'bank', 'ewallet'].includes(w.type) ? w.type : 'cash';
    const openingBalance = Math.round(Number(w.openingBalance) || 0);
    return {
      id,
      name,
      type,
      icon: String(w.icon || (type === 'bank' ? '🏦' : type === 'ewallet' ? '📱' : '💵')).trim(),
      openingBalance,
      color: String(w.color || '#3f704b')
    };
  }

  function getWallets() {
    const raw = safeParse(KEY_WALLETS, null);
    if (!Array.isArray(raw) || !raw.length) {
      const defaults = DEFAULT_WALLETS.map(w => ({ ...w }));
      safeSave(KEY_WALLETS, defaults);
      return defaults;
    }
    const cleaned = raw.map(normalizeWallet).filter(Boolean);
    return cleaned.length ? cleaned : DEFAULT_WALLETS.map(w => ({ ...w }));
  }

  function saveWallets(list) {
    const cleaned = (Array.isArray(list) ? list : []).map(normalizeWallet).filter(Boolean);
    if (!cleaned.length) return false;
    return safeSave(KEY_WALLETS, cleaned);
  }

  function getTotalOpeningBalance(wallets = getWallets()) {
    return (wallets || []).reduce((sum, w) => sum + (Number(w.openingBalance) || 0), 0);
  }

  /**
   * Compute current balance per wallet using opening balance + transaction cash movements.
   * Normal income/expense affect their assigned walletId; transfers move between walletId -> toWalletId;
   * debts/receivables affect cash wallets on creation and on settlement.
   */
  function computeWalletBalances(wallets = getWallets(), transactions = []) {
    const balances = new Map();
    (wallets || []).forEach(w => {
      balances.set(w.id, { ...w, balance: Number(w.openingBalance) || 0, txCount: 0 });
    });

    const addDelta = (walletId, delta) => {
      if (!walletId || !balances.has(walletId)) return;
      const entry = balances.get(walletId);
      entry.balance += delta;
      entry.txCount += 1;
    };

    let unassignedNet = 0;
    for (const t of transactions || []) {
      if (!t || t.source === 'st') continue;
      const amt = Number(t.amount) || 0;
      if (amt <= 0) continue;
      const kind = t.txKind || 'normal';

      if (kind === 'transfer') {
        addDelta(t.walletId, -amt);
        addDelta(t.toWalletId, amt);
        continue;
      }

      if (kind === 'receivable') {
        // Mengutangi/talangi: uang keluar saat dicatat, masuk kembali saat lunas.
        if (t.walletId && balances.has(t.walletId)) addDelta(t.walletId, -amt);
        else unassignedNet -= amt;
        if (t.debtStatus === 'settled') {
          const dest = t.settledWalletId || t.walletId;
          if (dest && balances.has(dest)) addDelta(dest, amt);
          else unassignedNet += amt;
        }
        continue;
      }

      if (kind === 'debt') {
        // Berhutang: uang masuk saat pinjam, keluar saat bayar lunas.
        if (t.walletId && balances.has(t.walletId)) addDelta(t.walletId, amt);
        else unassignedNet += amt;
        if (t.debtStatus === 'settled') {
          const src = t.settledWalletId || t.walletId;
          if (src && balances.has(src)) addDelta(src, -amt);
          else unassignedNet -= amt;
        }
        continue;
      }

      const delta = t.type === 'income' ? amt : -amt;
      if (t.walletId && balances.has(t.walletId)) {
        addDelta(t.walletId, delta);
      } else {
        unassignedNet += delta;
      }
    }

    const list = Array.from(balances.values());
    const totalWallets = list.reduce((sum, w) => sum + w.balance, 0);
    return {
      wallets: list,
      unassignedNet,
      totalBalance: totalWallets + unassignedNet
    };
  }

  /**
   * Detect likely wallet from Indonesian text keywords (e.g., QRIS/GoPay -> E-Wallet, ATM/transfer -> Bank, tunai -> Tunai).
   */
  function inferWalletId(text, wallets = getWallets()) {
    const raw = String(text || '').toLowerCase();
    const list = Array.isArray(wallets) && wallets.length ? wallets : getWallets();
    const byType = type => list.find(w => w.type === type)?.id || list[0]?.id || 'wallet-cash';
    const EW_RE = /\b(gopay|ovo|dana|shopeepay|spay|linkaja|isaku)\b/i;
    const BANK_RE = /\b(bca|bri|bni|mandiri|bsi|cimb|permata|danamon|jago|seabank|blu|livin|brimo|jenius|m-?banking|mbanking)\b/i;
    // Awalan notifikasi ("BNI: …", "DANA: …") = sumber dompet paling kuat
    // (mengalahkan nama dompet lain yang kebetulan disebut, mis. "tunai").
    const prefix = raw.match(/^\s*(?:notif(?:ikasi)?\s*)?([a-z][a-z0-9.&-]{1,24})\s*[:\-\u2013]/);
    if (prefix && prefix[1]) {
      if (BANK_RE.test(prefix[1])) return byType('bank');
      if (EW_RE.test(prefix[1])) return byType('ewallet');
    }
    for (const w of list) {
      const wName = w.name.toLowerCase();
      if (wName.length >= 3 && new RegExp(`\\b${wName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(raw)) {
        return w.id;
      }
    }
    if (/\b(gopay|ovo|dana|shopeepay|spay|linkaja|isaku|e-?wallet|ewallet|gojek|grab|maxim|gofood|grabfood|shopeefood)\b/i.test(raw)) {
      return byType('ewallet');
    }
    if (/\b(bca|bri|bni|mandiri|bsi|cimb|permata|danamon|jago|seabank|blu|livin|brimo|m-?banking|mbanking|va|virtual account|debit|tf|transfer|rekening)\b/i.test(raw)) {
      return byType('bank');
    }
    if (/\bqris\b/i.test(raw)) {
      return byType('ewallet');
    }
    if (/\b(tunai|cash|dompet|uang pas|warung|parkir)\b/i.test(raw)) {
      return byType('cash');
    }
    return '';
  }

  function normalizeRecurringBill(b) {
    if (!b || typeof b !== 'object') return null;
    const id = String(b.id || '').trim();
    const title = String(b.title || '').trim().slice(0, 80);
    const amount = Math.round(Number(b.amount) || 0);
    const dueDay = Math.max(1, Math.min(31, parseInt(b.dueDay, 10) || 1));
    if (!id || !title || amount <= 0) return null;
    return {
      id,
      title,
      amount,
      dueDay,
      category: String(b.category || 'Tagihan & Utilitas').trim(),
      icon: String(b.icon || '💡').trim(),
      walletId: String(b.walletId || ''),
      pocketId: String(b.pocketId || ''),
      isActive: b.isActive !== false,
      lastPaidCycleKey: String(b.lastPaidCycleKey || '')
    };
  }

  function getRecurringBills() {
    const raw = safeParse(KEY_RECURRING, []);
    return (Array.isArray(raw) ? raw : []).map(normalizeRecurringBill).filter(Boolean);
  }

  function saveRecurringBills(list) {
    const cleaned = (Array.isArray(list) ? list : []).map(normalizeRecurringBill).filter(Boolean);
    return safeSave(KEY_RECURRING, cleaned);
  }

  function cycleKeyFromDate(startDate) {
    const d = startDate instanceof Date ? startDate : new Date(startDate || Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function getPendingBillsForCycle(cycleStart, bills = getRecurringBills()) {
    const cKey = cycleKeyFromDate(cycleStart);
    return (bills || []).filter(b => b.isActive !== false && b.lastPaidCycleKey !== cKey);
  }

  function totalPendingBillsAmount(cycleStart, bills = getRecurringBills()) {
    return getPendingBillsForCycle(cycleStart, bills).reduce((sum, b) => sum + b.amount, 0);
  }

  function getOpenDebtsSummary(transactions = []) {
    let receivableTotal = 0;
    let debtTotal = 0;
    const openItems = [];
    for (const t of transactions || []) {
      if (!t || (t.txKind !== 'debt' && t.txKind !== 'receivable')) continue;
      if (t.debtStatus === 'settled') continue;
      const amt = Number(t.amount) || 0;
      if (t.txKind === 'receivable') receivableTotal += amt;
      else debtTotal += amt;
      openItems.push(t);
    }
    return {
      receivableTotal,
      debtTotal,
      openCount: openItems.length,
      openItems
    };
  }

  function getOnboardingState() {
    const def = { completed: false, dismissed: false, incomeMode: 'payday', completedAt: null };
    const stored = safeParse(KEY_ONBOARDING, null);
    return stored && typeof stored === 'object' ? { ...def, ...stored } : def;
  }

  function saveOnboardingState(patch) {
    const next = { ...getOnboardingState(), ...(patch || {}) };
    safeSave(KEY_ONBOARDING, next);
    return next;
  }

  /**
   * Parse rich Indonesian m-Banking / QRIS / e-wallet notifications into clean title + amount + wallet hint.
   */
  function parseBankOrQrisText(raw) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;

    const toAmount = numStr => {
      let s = numStr;
      // Format Indonesia (45.000,00) atau internasional (45,000.00).
      if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
      else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
      else s = s.replace(/\./g, '').replace(',', '.');
      return Math.round(parseFloat(s) || 0);
    };
    // Kumpulkan semua nominal Rp/IDR; nominal saldo ("Saldo kini Rp …") dilewati
    // selama ada nominal transaksi lain di teks yang sama.
    const amtRe = /(?:rp\.?|idr)\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/ig;
    const candidates = [];
    let mm;
    while ((mm = amtRe.exec(text))) {
      const before = text.slice(Math.max(0, mm.index - 28), mm.index).toLowerCase();
      const after = text.slice(mm.index + mm[0].length, mm.index + mm[0].length + 18).toLowerCase();
      const isBalance = /\b(saldo|balance)\b/.test(before) || /^\s*[),-]?\s*(?:adalah\s+|jadi\s+)?(?:saldo|sisa\s+saldo)\b/.test(after);
      const amount = toAmount(mm[1]);
      if (amount > 0) candidates.push({ amount, balance: isBalance });
    }
    if (!candidates.length) return null;
    const amount = (candidates.find(c => !c.balance) || candidates[0]).amount;

    // "kartu kredit" adalah transaksi keluar, bukan pemasukan.
    const dirText = text.replace(/\bkartu\s+kredit\b/gi, 'kartu');
    const PAY_WORDS = /\b(pembayaran|bayar|membayar|dibayar|pembelian|belanja|berbelanja|qris|kirim|mengirim|transfer\s+ke|kirim\s+ke|debit|db|penarikan|tarik\s+tunai|tagihan|biaya\s+admin|purchase|payment)\b/i;
    const INCOME_WORDS = /\b(transfer\s+masuk|dana\s+masuk|uang\s+masuk|pemasukan|kredit|cr|menerima|diterima|anda\s+terima|kamu\s+terima|cashback|refund|pengembalian\s+dana|setoran|reversal|pembatalan\s+transaksi)\b/i;
    const FROM_CUE = /\b(?:transfer|dana|dikirim|diterima)\b.{0,40}\bdari\s+[a-z]/i;
    const isIncome = INCOME_WORDS.test(dirText) ? !PAY_WORDS.test(dirText) : (!PAY_WORDS.test(dirText) && FROM_CUE.test(dirText));

    const titleCaseName = s => {
      const clean = String(s || '').replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '');
      if (!clean) return '';
      // Biarkan nama yang sudah campuran huruf ("Andi", "Kopi Kenangan").
      if (clean !== clean.toUpperCase()) return clean;
      const keep = { pt: 'PT', cv: 'CV', tbk: 'Tbk', dr: 'dr.', ir: 'Ir.', hj: 'Hj.' };
      return clean.split(' ').map(w => keep[w.toLowerCase()] || (w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ');
    };

    let title = '';
    if (isIncome) {
      const senderMatch = text.match(/\b(?:dari|dr\.?)\s+(?:(?:rek(?:ening)?|akun|nama)\s+)?([A-Za-z][A-Za-z .'@_-]{1,40}?)(?=\s+(?:tgl|tanggal|pada|jam|pukul|ref|no\.?\s*ref|nomor|berhasil|sukses|saldo|cabang|ke|di|rp|idr|sebesar|sebanyak|via|melalui|lewat|dengan|\d{4}-\d{2}-\d{2}|\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b|\s*[.,;]|\s*$)/i);
      title = senderMatch ? titleCaseName(senderMatch[1]) : '';
      if (!title) title = 'Transfer Masuk';
    } else {
      const merchantMatch = text.match(/(?:merchant|toko|di|ke|kepada|penerima)\s+([A-Za-z0-9\s.&'_-]{2,40}?)(?=\s+(?:via|ref|berhasil|sukses|pada|sebesar|nominal|rp|idr|tgl|tanggal|jam|\d{2}[\/-])|\s*[.,;]|\s*$)/i);
      if (merchantMatch && merchantMatch[1]) {
        title = titleCaseName(merchantMatch[1].replace(/\b(?:pt|cv|tbk|rek|rekening|berhasil|sukses)\b/gi, ''));
      }
      if (!title) {
        title = /\bkartu\s+kredit\b/i.test(text) ? 'Pembayaran Kartu Kredit'
          : /\b(?:top\s?up|isi\s+saldo)\b/i.test(text) ? 'Top Up'
          : /\b(?:penarikan|tarik\s+tunai)\b/i.test(text) ? 'Penarikan Tunai'
          : 'Pembayaran QRIS';
      }
    }

    // Tanggal transaksi dari notif: "tgl 18/12/2026", "18-12-2026", "18 Des 2026",
    // "2026-12-18". Ditulis dd/mm/yyyy di formattedInput karena parseInput hanya
    // mengenali format itu (18-12-2026 dan 2026-12-18 lolos jadi bagian judul).
    const makeDate = (y, mo, d) => {
      y = Number(y); mo = Number(mo); d = Number(d);
      if (y < 100) y += 2000;
      if (!(y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
      const dt = new Date(y, mo - 1, d);
      if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const oldest = new Date(today); oldest.setDate(oldest.getDate() - 400);
      if (dt > today || dt < oldest) return null;
      const p2 = n => String(n).padStart(2, '0');
      return { iso: `${y}-${p2(mo)}-${p2(d)}`, tok: `${p2(d)}/${p2(mo)}/${y}` };
    };
    let parsedDate = null;
    const dmy = text.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/);
    if (dmy) parsedDate = makeDate(dmy[3], dmy[2], dmy[1]);
    if (!parsedDate) {
      const iso = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
      if (iso) parsedDate = makeDate(iso[1], iso[2], iso[3]);
    }
    if (!parsedDate) {
      const MON = { jan: 1, feb: 2, peb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, agu: 8, agt: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12 };
      const txt = text.match(/\b(\d{1,2})\s+(jan|feb|peb|mar|apr|mei|may|jun|jul|agu|agt|aug|sep|okt|oct|nov|des|dec)[a-z]*\.?\s+(\d{4})\b/i);
      if (txt) parsedDate = makeDate(txt[3], MON[txt[2].toLowerCase()], txt[1]);
    }
    const walletId = inferWalletId(text);
    return {
      title,
      amount,
      type: isIncome ? 'income' : 'expense',
      walletId,
      date: parsedDate ? parsedDate.iso : null,
      formattedInput: `${isIncome ? '+' : ''}${title} ${amount}${parsedDate ? ' ' + parsedDate.tok : ''}`
    };
  }

  const KEY_FAMILY_PREFS = 'aruskas_family_prefs_v1';
  const KEY_DUE_NOTIF_ENABLED = 'aruskas_due_notif_enabled_v1';
  const KEY_DUE_NOTIFIED = 'aruskas_due_notified_v1';

  /**
   * Return active unpaid bills for the current payday cycle whose dueDay is overdue or within daysAhead days.
   */
  function getDueSoonBills(cycleStart, cycleEnd, now = new Date(), daysAhead = 3, bills = getRecurringBills()) {
    const pending = getPendingBillsForCycle(cycleStart, bills);
    if (!pending.length) return [];
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const start = new Date(cycleStart.getFullYear(), cycleStart.getMonth(), cycleStart.getDate());
    const end = new Date(cycleEnd.getFullYear(), cycleEnd.getMonth(), cycleEnd.getDate());
    const results = [];
    for (const b of pending) {
      let dueDate = null;
      const cur = new Date(start);
      while (cur <= end) {
        const lastDayOfMonth = new Date(cur.getFullYear(), cur.getMonth() + 1, 0).getDate();
        const targetDay = Math.min(b.dueDay, lastDayOfMonth);
        if (cur.getDate() === targetDay) {
          dueDate = new Date(cur);
          break;
        }
        cur.setDate(cur.getDate() + 1);
      }
      if (!dueDate) dueDate = new Date(end);
      const diffDays = Math.round((dueDate.getTime() - today.getTime()) / 86400000);
      if (diffDays <= daysAhead) {
        results.push({ ...b, diffDays, dueDate });
      }
    }
    return results.sort((a, b) => a.diffDays - b.diffDays);
  }

  function getFamilyPrefs() {
    const def = { autoShareNewTx: false };
    const stored = safeParse(KEY_FAMILY_PREFS, null);
    return stored && typeof stored === 'object' ? { ...def, ...stored } : def;
  }

  function saveFamilyPrefs(patch) {
    const next = { ...getFamilyPrefs(), ...(patch || {}) };
    safeSave(KEY_FAMILY_PREFS, next);
    return next;
  }

  function isDueNotifEnabled() {
    return localStorage.getItem(KEY_DUE_NOTIF_ENABLED) === '1';
  }

  function setDueNotifEnabled(enabled) {
    try {
      if (enabled) localStorage.setItem(KEY_DUE_NOTIF_ENABLED, '1');
      else localStorage.removeItem(KEY_DUE_NOTIF_ENABLED);
    } catch {}
  }

  function maybeNotifyDueBills(cycleStart, cycleEnd, now = new Date()) {
    if (!isDueNotifEnabled() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return 0;
    const dueSoon = getDueSoonBills(cycleStart, cycleEnd, now, 3);
    if (!dueSoon.length) return 0;
    const todayKey = cycleKeyFromDate(now);
    const notified = safeParse(KEY_DUE_NOTIFIED, {});
    let count = 0;
    for (const bill of dueSoon) {
      if (notified[bill.id] === todayKey) continue;
      try {
        const statusTxt = bill.diffDays < 0 ? `terlambat ${Math.abs(bill.diffDays)} hari` : bill.diffDays === 0 ? 'jatuh tempo hari ini' : `${bill.diffDays} hari lagi`;
        new Notification(`Pengingat Tagihan: ${bill.title}`, {
          body: `Rp ${Number(bill.amount).toLocaleString('id-ID')} (${statusTxt})`,
          icon: './icons/icon-192-v3.png'
        });
        notified[bill.id] = todayKey;
        count++;
      } catch {}
    }
    if (count > 0) safeSave(KEY_DUE_NOTIFIED, notified);
    return count;
  }

  const api = {
    KEY_WALLETS,
    KEY_RECURRING,
    KEY_ONBOARDING,
    KEY_FAMILY_PREFS,
    DEFAULT_WALLETS,
    BILL_PRESETS,
    getWallets,
    saveWallets,
    getTotalOpeningBalance,
    computeWalletBalances,
    inferWalletId,
    getRecurringBills,
    saveRecurringBills,
    cycleKeyFromDate,
    getPendingBillsForCycle,
    totalPendingBillsAmount,
    getDueSoonBills,
    getFamilyPrefs,
    saveFamilyPrefs,
    isDueNotifEnabled,
    setDueNotifEnabled,
    maybeNotifyDueBills,
    getOpenDebtsSummary,
    getOnboardingState,
    saveOnboardingState,
    parseBankOrQrisText
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AruskasID = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
