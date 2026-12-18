(function (root) {
  'use strict';

  /* Parser mutasi rekening: CSV / TSV / teks (PDF atau salin-tempel).
     Mengembalikan baris yang siap ditinjau pengguna: {date, title, amount, type, raw, line}. */

  const MONTHS = {
    jan: 1, januari: 1, feb: 2, februari: 2, peb: 2, mar: 3, maret: 3, apr: 4, april: 4,
    mei: 5, may: 5, jun: 6, juni: 6, jul: 7, juli: 7, agu: 8, agt: 8, agustus: 8, aug: 8,
    sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, oct: 10, nov: 11, november: 11,
    des: 12, desember: 12, dec: 12
  };

  const RX = {
    dateHdr: /(tanggal|tgl|date|waktu|time|posting)/i,
    descHdr: /(keterangan|deskripsi|uraian|berita|rincian|remark|description|merchant|nama|detail|narasi|transaksi|kategori|note|memo)/i,
    debitHdr: /(debit|debet|keluar|pengeluaran|withdraw|penarikan|\bdb\b)/i,
    creditHdr: /(kredit|credit|masuk|pemasukan|setoran|deposit|penambahan|\bcr\b)/i,
    amountHdr: /(jumlah|nominal|amount|nilai|mutasi|besaran|total)/i,
    balanceHdr: /(saldo|balance)/i,
    typeHdr: /(tipe|jenis|\btype\b|arah|direction|d\/k|\bdk\b)/i,
    skipTitle: /(saldo\s*awal|saldo\s*akhir|opening\s*balance|closing\s*balance|^total\b|^subtotal\b|^jumlah\b|grand\s*total|total\s+(debit|kredit|mutasi|transaksi)|^saldo\b)/i,
    pureDate: /^\s*(?:\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{1,2}[\s\-]+[A-Za-z]{3,9}[\s\-]+\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*$/,
    incomeHint: /(terima|masuk|kredit|setoran|gaji|refund|cashback|bunga|hadiah|top\s*up|transfer\s+dari|pengembalian|dividen)/i
  };

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function makeDate(y, m, d) {
    y = Number(y); m = Number(m); d = Number(d);
    if (y < 100) y = 2000 + y;
    if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return '';
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
    return y + '-' + pad2(m) + '-' + pad2(d);
  }

  function parseDateToken(raw, opts) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    const now = (opts && opts.now) ? new Date(opts.now) : new Date();
    const maxDate = new Date(now.getTime() + 2 * 86400000);
    let out = '';
    let m;
    if ((m = s.match(/(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) out = makeDate(m[1], m[2], m[3]);
    if (!out && (m = s.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/))) out = makeDate(m[3], m[2], m[1]);
    if (!out && (m = s.match(/(\d{1,2})[\s\-./]+([A-Za-z]{3,9})[\s\-./]+(\d{2,4})/))) {
      const mon = MONTHS[m[2].toLowerCase()];
      if (mon) out = makeDate(m[3], mon, m[1]);
    }
    if (!out) return '';
    const d = new Date(out + 'T12:00:00Z');
    if (d.getTime() > maxDate.getTime()) return '';
    return out;
  }

  function parseAmountToken(raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    let negative = false;
    let marker = '';
    if (/^\(.*\)$/.test(s)) negative = true;
    if (/\b(?:db|dr|debit|debet)\b/i.test(s)) marker = 'db';
    else if (/\b(?:cr|kredit|credit)\b/i.test(s)) marker = 'cr';
    s = s.replace(/\b(?:db|dr|debit|debet|cr|kredit|credit)\b/gi, ' ');
    s = s.replace(/rp\.?|idr/gi, ' ').trim();
    if (/^-/.test(s) || /-$/.test(s)) negative = true;
    s = s.replace(/[^0-9.,]/g, '');
    if (!s || !/\d/.test(s)) return null;
    let dec = '';
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      dec = lastDot > lastComma ? '.' : ',';
    } else if (lastDot >= 0 || lastComma >= 0) {
      const sep = lastDot >= 0 ? '.' : ',';
      const parts = s.split(sep);
      const allThousand = parts.length >= 2 && parts.slice(1).every(function (p) { return p.length === 3; });
      if (!allThousand) dec = sep;
    }
    let normalized = s;
    if (dec) {
      const other = dec === '.' ? ',' : '.';
      normalized = normalized.split(other).join('');
      normalized = normalized.replace(dec, '.');
    } else {
      normalized = normalized.replace(/[.,]/g, '');
    }
    const num = Number(normalized);
    if (!isFinite(num)) return null;
    return { value: Math.round(Math.abs(num) * 100) / 100, negative: negative, marker: marker };
  }

  function splitDelimited(line, delim) {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
        } else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === delim) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map(function (c) { return String(c).trim(); });
  }

  function mapHeaderCells(cells) {
    const map = { date: -1, desc: -1, debit: -1, credit: -1, amount: -1, balance: -1, type: -1 };
    if (!cells || cells.length < 2) return null;
    let headerScore = 0;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (!c) continue;
      if (RX.dateHdr.test(c)) {
        headerScore++;
        if (map.date < 0 || (/transaksi|date|waktu/i.test(c) && !/valuta/i.test(c) && !/transaksi|date|waktu/i.test(cells[map.date] || ''))) map.date = i;
      }
      if (RX.balanceHdr.test(c)) { headerScore++; if (map.balance < 0) map.balance = i; }
    }
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]; if (!c) continue;
      if (i === map.date || i === map.balance) continue;
      if (RX.debitHdr.test(c) && map.debit < 0) { map.debit = i; headerScore++; }
      else if (RX.creditHdr.test(c) && map.credit < 0) { map.credit = i; headerScore++; }
      else if (RX.amountHdr.test(c) && map.amount < 0) { map.amount = i; headerScore++; }
      else if (RX.typeHdr.test(c) && map.type < 0) { map.type = i; headerScore++; }
    }
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]; if (!c) continue;
      if (i === map.date || i === map.balance || i === map.debit || i === map.credit || i === map.amount || i === map.type) continue;
      if (RX.descHdr.test(c) && map.desc < 0) { map.desc = i; headerScore++; }
    }
    if (map.date >= 0 && (map.amount >= 0 || map.debit >= 0 || map.credit >= 0)) {
      map.mode = (map.debit >= 0 || map.credit >= 0) ? 'split' : 'single';
      map.headerScore = headerScore;
      return map;
    }
    return null;
  }

  function detectDelimiter(lines) {
    const sample = lines.map(function (l) { return l.trim(); }).filter(Boolean).slice(0, 80);
    if (sample.length < 2) return '';
    let best = '';
    let bestScore = 0;
    const cands = ['\t', ';', '|', ','];
    for (let ci = 0; ci < cands.length; ci++) {
      const d = cands[ci];
      let rowsLike = 0;
      let dateRows = 0;
      let headerRows = 0;
      for (let i = 0; i < sample.length; i++) {
        const line = sample[i];
        if (line.indexOf(d) < 0) continue;
        const cells = splitDelimited(line, d);
        if (cells.length < 2) continue;
        let hasDate = false;
        for (let j = 0; j < cells.length; j++) if (RX.pureDate.test(cells[j])) { hasDate = true; break; }
        if (hasDate) dateRows++;
        else if (mapHeaderCells(cells)) headerRows++;
        else if (cells.some(function (c) { return /\d/.test(c); })) rowsLike++;
      }
      const total = dateRows + headerRows + rowsLike;
      const score = dateRows * 3 + headerRows * 3 + rowsLike;
      if (dateRows + headerRows >= 2 && total >= sample.length * 0.4 && score > bestScore) {
        best = d; bestScore = score;
      }
    }
    return best;
  }

  function inferMapping(rowCells) {
    const votes = { date: {}, desc: {}, numeric: {} };
    for (let r = 0; r < rowCells.length; r++) {
      const cells = rowCells[r];
      let dateSeen = false;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (!c) continue;
        if (!dateSeen && RX.pureDate.test(c)) { votes.date[i] = (votes.date[i] || 0) + 1; dateSeen = true; continue; }
        if (/^[-+]?\(?[\d.,]+\)?(?:\s*(?:db|cr|dr))?$/i.test(c) && /\d/.test(c)) { votes.numeric[i] = (votes.numeric[i] || 0) + 1; continue; }
        if (!RX.pureDate.test(c) && /[A-Za-z]{3,}/.test(c)) votes.desc[i] = (votes.desc[i] || 0) + 1;
      }
    }
    function top(v) {
      let best = -1, n = 0;
      Object.keys(v).forEach(function (k) { if (v[k] > n) { n = v[k]; best = Number(k); } });
      return best;
    }
    const dateIdx = top(votes.date);
    if (dateIdx < 0) return null;
    const numIdx = Object.keys(votes.numeric).map(Number).sort(function (a, b) { return (votes.numeric[b] - votes.numeric[a]) || (a - b); });
    const map = { date: dateIdx, desc: top(votes.desc), debit: -1, credit: -1, amount: -1, balance: -1, type: -1 };
    if (numIdx.length >= 2) {
      // Kolom angka paling kanan dianggap saldo berjalan, sebelumnya nominal.
      const sorted = numIdx.slice().sort(function (a, b) { return a - b; });
      map.amount = sorted[sorted.length - 2];
      map.balance = sorted[sorted.length - 1];
    } else if (numIdx.length === 1) {
      map.amount = numIdx[0];
    } else {
      return null;
    }
    map.mode = 'single';
    map.inferred = true;
    return map;
  }

  function cleanTitle(s) {
    return String(s || '').replace(/\s+/g, ' ').replace(/^[\s\-–—:;,*•]+|[\s\-–—:;,*•]+$/g, '').slice(0, 120);
  }

  function decideType(amountTok, mapType, cells, map) {
    if (mapType && map && map.type >= 0) {
      const t = String(cells[map.type] || '').toLowerCase();
      if (/(db|debit|debet|keluar|dr\b|out|withdraw|penarikan)/.test(t)) return 'expense';
      if (/(cr|kredit|credit|masuk|in\b|deposit|setoran)/.test(t)) return 'income';
    }
    if (amountTok.marker === 'db') return 'expense';
    if (amountTok.marker === 'cr') return 'income';
    return amountTok.negative ? 'expense' : 'income';
  }

  function parseDelimited(text, lines, delim, opts) {
    let headerIdx = -1;
    let map = null;
    for (let i = 0; i < Math.min(lines.length, 40); i++) {
      if (!lines[i] || lines[i].trim() === '') continue;
      const cells = splitDelimited(lines[i], delim);
      if (cells.length < 2) continue;
      const m = mapHeaderCells(cells);
      if (m) { headerIdx = i; map = m; break; }
    }
    if (!map) {
      const sample = [];
      for (let i = 0; i < lines.length && sample.length < 40; i++) {
        if (!lines[i] || lines[i].trim() === '') continue;
        const cells = splitDelimited(lines[i], delim);
        if (cells.length >= 2 && cells.some(function (c) { return RX.pureDate.test(c); })) sample.push(cells);
      }
      map = inferMapping(sample);
    }
    const rows = [];
    const skipped = [];
    if (!map) {
      return { rows: rows, skipped: [{ line: 0, reason: 'Kolom tanggal/nominal tidak dikenali', raw: '' }], meta: { mode: 'delimited', delimiter: delim, headerRow: headerIdx, columns: null, scannedLines: lines.length } };
    }
    const start = headerIdx >= 0 ? headerIdx + 1 : 0;
    for (let i = start; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.trim() === '') continue;
      const cells = splitDelimited(line, delim);
      if (cells.length < 2) continue;
      if (mapHeaderCells(cells)) continue; // header berulang (multi-halaman)
      let date = map.date >= 0 ? parseDateToken(cells[map.date], opts) : '';
      if (!date) {
        // Kolom tanggal bisa bergeser; cari sel tanggal murni.
        for (let j = 0; j < cells.length; j++) {
          if (RX.pureDate.test(cells[j])) { date = parseDateToken(cells[j], opts); if (date) break; }
        }
        if (!date) continue; // baris footer/judul
      }
      let title = cleanTitle(map.desc >= 0 ? cells[map.desc] : '');
      let amountTok = null;
      let type = '';
      if (map.mode === 'split') {
        const dv = map.debit >= 0 ? parseAmountToken(cells[map.debit]) : null;
        const cv = map.credit >= 0 ? parseAmountToken(cells[map.credit]) : null;
        if (dv && dv.value > 0) { amountTok = dv; type = 'expense'; }
        else if (cv && cv.value > 0) { amountTok = cv; type = 'income'; }
        else { if (!RX.skipTitle.test(title)) skipped.push({ line: i + 1, reason: 'Nominal debit/kredit kosong', raw: line.slice(0, 200) }); continue; }
      } else {
        amountTok = map.amount >= 0 ? parseAmountToken(cells[map.amount]) : null;
        if (!amountTok || !(amountTok.value > 0)) { if (!RX.skipTitle.test(title)) skipped.push({ line: i + 1, reason: 'Nominal tidak ditemukan', raw: line.slice(0, 200) }); continue; }
        type = decideType(amountTok, true, cells, map);
      }
      if (RX.skipTitle.test(title)) continue;
      if (!title) title = 'Transaksi bank';
      rows.push({ date: date, title: title, amount: amountTok.value, type: type, raw: line.slice(0, 300), line: i + 1 });
    }
    return {
      rows: rows,
      skipped: skipped,
      meta: { mode: 'delimited', delimiter: delim, headerRow: headerIdx, columns: map, scannedLines: lines.length, inferred: !!map.inferred }
    };
  }

  function takeTrailingAmounts(rest) {
    const cleaned = String(rest || '').replace(/\bRp\.?\s*/gi, ' ');
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const amounts = [];
    let i = tokens.length - 1;
    let pendingMarker = '';
    while (i >= 0 && amounts.length < 4) {
      const tok = tokens[i];
      if (/^(db|dr|cr|debit|debet|kredit)$/i.test(tok)) {
        pendingMarker = /^(db|dr|debit|debet)$/i.test(tok) ? 'db' : 'cr';
        i--;
        continue;
      }
      if (!/^[-+]?\(?[\d.,]+\)?[-+]?(db|cr|dr)?$/i.test(tok)) break;
      const parsed = parseAmountToken(tok);
      if (!parsed || !(parsed.value > 0)) break;
      if (!parsed.marker && pendingMarker) parsed.marker = pendingMarker;
      pendingMarker = '';
      amounts.unshift(parsed);
      i--;
    }
    return { amounts: amounts, rest: tokens.slice(0, i + 1).join(' ') };
  }

  function parseLines(text, opts) {
    const lines = text.split(/\r?\n/);
    const rows = [];
    const skipped = [];
    let prevBalance = null;
    const dateStart = /^(\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{1,2}[\s\-.]+[A-Za-z]{3,9}[\s\-.]+\d{2,4})(?:\s+|$)/;
    const looseStart = /^(?:[A-Za-z]{3,9},?\s+|\W+)(\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4})(?:\s+|$)/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\s+/g, ' ').trim();
      if (!line) continue;
      let m = line.match(dateStart);
      if (!m) m = line.match(looseStart);
      if (!m) continue;
      const date = parseDateToken(m[1], opts);
      if (!date) continue;
      let rest = line.slice(m[0].length).trim();
      rest = rest.replace(/^(\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4})\s+/, '');
      const t = takeTrailingAmounts(rest);
      if (!t.amounts.length) {
        skipped.push({ line: i + 1, reason: 'Nominal tidak ditemukan', raw: line.slice(0, 200) });
        continue;
      }
      let amountTok, balanceTok = null;
      if (t.amounts.length >= 2) {
        amountTok = t.amounts[t.amounts.length - 2];
        balanceTok = t.amounts[t.amounts.length - 1];
      } else {
        amountTok = t.amounts[0];
      }
      if (!(amountTok.value > 0)) continue;
      let title = cleanTitle(t.rest);
      if (RX.skipTitle.test(title)) continue;
      if (!title) title = 'Transaksi bank';
      let type;
      if (amountTok.marker === 'db') type = 'expense';
      else if (amountTok.marker === 'cr') type = 'income';
      else if (amountTok.negative) type = 'expense';
      else if (balanceTok && prevBalance != null) {
        const delta = balanceTok.value - prevBalance;
        if (Math.abs(delta - amountTok.value) < 0.01) type = 'income';
        else if (Math.abs(delta + amountTok.value) < 0.01) type = 'expense';
        else if (Math.abs(delta) > 0.005) type = delta < 0 ? 'expense' : 'income';
        else type = RX.incomeHint.test(title) ? 'income' : 'expense';
      } else {
        type = RX.incomeHint.test(title) ? 'income' : 'expense';
      }
      if (balanceTok) prevBalance = balanceTok.value;
      rows.push({ date: date, title: title, amount: amountTok.value, type: type, raw: line.slice(0, 300), line: i + 1 });
    }
    return { rows: rows, skipped: skipped };
  }

  function parse(text, opts) {
    const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/);
    const delim = detectDelimiter(lines);
    if (delim) return parseDelimited(raw, lines, delim, opts);
    const out = parseLines(raw, opts);
    out.meta = { mode: 'lines', delimiter: '', headerRow: -1, columns: null, scannedLines: lines.length };
    return out;
  }

  const api = {
    parse: parse,
    parseDateToken: parseDateToken,
    parseAmountToken: parseAmountToken,
    splitDelimited: splitDelimited,
    detectDelimiter: detectDelimiter,
    parseLines: parseLines
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.MutationImport = api;
})(typeof window !== 'undefined' ? window : null);
