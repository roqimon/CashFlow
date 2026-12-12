(function(root){
  const DAY_MS = 86400000;
  function parseDay(value) {
    if (typeof value !== 'string') return null;
    const input = value.trim();
    const iso = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    const local = input.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if (!iso && !local) return null;
    const year = Number(iso ? iso[1] : local[3]);
    const month = Number(iso ? iso[2] : local[2]);
    const day = Number(iso ? iso[3] : local[1]);
    const date = new Date(Date.UTC(year, month - 1, day, 12));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || year < 2000) return null;
    return date;
  }
  function receiptDate(value, uploadedAt = new Date()) {
    const fallback = uploadedAt.toISOString();
    const date = parseDay(value);
    if (!date || date.getTime() > uploadedAt.getTime() + DAY_MS) return fallback;
    return date.toISOString();
  }
  // Rentang menginap/sewa: check-in .. check-out. 20-23 Nov = 3 malam, bukan 4 hari.
  function receiptRange(startValue, endValue, printedDays, uploadedAt = new Date(), maxDays = 60) {
    const start = parseDay(startValue);
    if (!start || start.getTime() > uploadedAt.getTime() + DAY_MS) return null;
    const end = parseDay(endValue);
    let days = 0;
    if (end && end.getTime() > start.getTime()) {
      days = Math.round((end.getTime() - start.getTime()) / DAY_MS);
    } else {
      const printed = Number(printedDays);
      if (Number.isSafeInteger(printed) && printed > 1) days = printed;
    }
    if (!(days > 1) || days > maxDays) return null;
    const dates = [];
    for (let i = 0; i < days; i++) dates.push(new Date(start.getTime() + i * DAY_MS).toISOString());
    return {
      start: dates[0],
      end: new Date(start.getTime() + days * DAY_MS).toISOString(),
      days,
      dates
    };
  }
  // Bagi total ke N hari; sisa pembulatan ditaruh di hari awal supaya jumlahnya tetap persis.
  function splitAmount(total, days) {
    const amount = Math.round(Number(total) || 0);
    const count = Math.floor(Number(days) || 0);
    if (!(amount > 0) || !(count > 1)) return [];
    const base = Math.floor(amount / count);
    if (base < 1) return [];
    const rest = amount - base * count;
    const out = [];
    for (let i = 0; i < count; i++) out.push(base + (i < rest ? 1 : 0));
    return out;
  }
  function positiveAmount(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : 0;
  }
  function chooseTransactions(data, categories = []) {
    const merchant = String(data?.merchant || 'Nota').trim().slice(0, 100) || 'Nota';
    const total = positiveAmount(data?.total);
    const rows = Array.isArray(data?.items) ? data.items : [];
    const items = rows.map(row => ({
      title: String(row?.title || '').trim().slice(0, 100),
      amount: positiveAmount(row?.amount),
      category: categories.includes(row?.category) ? row.category : null
    }));
    const complete = total && items.length > 1 && items.length <= 50 && items.every(item => item.title && item.amount) && items.reduce((sum, item) => sum + item.amount, 0) === total;
    if (complete) return { mode:'items', merchant, items };
    if (total) return { mode:'total', merchant, items:[{title:merchant,amount:total,category:null}] };
    return { mode:'manual', merchant, items:[] };
  }
  const api = { receiptDate, receiptRange, splitAmount, chooseTransactions };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ReceiptAnalysis = api;
})(typeof window !== 'undefined' ? window : null);
