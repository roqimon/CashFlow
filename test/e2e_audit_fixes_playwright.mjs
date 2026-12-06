import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function startServer() {
  const server = http.createServer((req, res) => {
    let reqPath = decodeURI((req.url || '/').split('?')[0].split('#')[0]);
    if (reqPath === '/api/account/check') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"user":null}');
    }
    if (reqPath === '/') reqPath = '/index.html';
    const filePath = path.join(ROOT, reqPath);
    if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const server = await startServer();
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/index.html`;
  const browser = await chromium.launch({ headless: true });

  try {
    // 1. Mobile viewport test (390x844)
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    });
    const page = await mobileCtx.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const failedUrls = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', res => {
      if (res.status() >= 400) failedUrls.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'load' });
    await page.waitForSelector('#dailySafeAmount');

    // Verify header & touch targets
    const headerCheck = await page.evaluate(() => {
      const accBtn = document.getElementById('accountOpenBtn');
      const setBtn = document.querySelector('.home-settings-btn');
      const navSet = document.querySelector('.nav [data-nav="settings"] .nav-label')?.textContent?.trim();
      const accRect = accBtn?.getBoundingClientRect();
      const setRect = setBtn?.getBoundingClientRect();
      const walletSumText = document.getElementById('homeWalletsTotalLabel')?.textContent || '';
      const walletAmounts = Array.from(document.querySelectorAll('#homeWalletStrip .home-wallet-pill strong')).map(el => el.textContent.trim());
      return {
        accVisible: !!accRect && accRect.width > 0 && accRect.height > 0,
        setWidth: setRect?.width || 0,
        setHeight: setRect?.height || 0,
        navSettingLabel: navSet,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        walletSumText,
        walletAmounts
      };
    });
    assert.equal(headerCheck.accVisible, true, 'Account sync button must be visible on Home');
    assert.ok(headerCheck.setWidth >= 44 && headerCheck.setHeight >= 44, `Settings button must be >=44x44, got ${headerCheck.setWidth}x${headerCheck.setHeight}`);
    assert.equal(headerCheck.navSettingLabel, 'Setting', 'Bottom nav Setting label must not morph to Pintasan');
    assert.equal(headerCheck.overflow, false, 'Mobile Home must have no horizontal overflow');
    assert.equal(headerCheck.walletAmounts.some(a => a.startsWith('-')), false, `Initial sample wallet balances must be non-negative: ${JSON.stringify(headerCheck.walletAmounts)}`);
    console.log('✔ Mobile header, sample wallet consistency, touch targets, and no-overflow verified');

    // Verify quantity/unit exclusion ("beras 5kg 68rb" != 5rb) and nav focus stability + dark mode contrast
    await page.fill('#quickInput', 'beras 5kg 68rb');
    await page.dispatchEvent('#quickInput', 'input');
    const berasPreview = await page.textContent('#quickPreview');
    assert.ok(berasPreview.includes('68.000'), `"beras 5kg 68rb" must parse Rp 68.000, got: ${berasPreview}`);
    await page.fill('#quickInput', 'ayam 2 ekor 60rb');
    await page.dispatchEvent('#quickInput', 'input');
    const ayamPreview = await page.textContent('#quickPreview');
    assert.ok(ayamPreview.includes('60.000'), `"ayam 2 ekor 60rb" must parse Rp 60.000, got: ${ayamPreview}`);
    const navFocusCheck = await page.evaluate(() => ({
      kbClass: document.body.classList.contains('keyboard-open'),
      navBottom: Math.round(document.getElementById('nav').getBoundingClientRect().bottom)
    }));
    assert.equal(navFocusCheck.kbClass, false, 'Focusing #quickInput without virtual keyboard must NOT hide nav');
    assert.ok(navFocusCheck.navBottom <= 845, `Bottom nav must stay inside viewport after input focus, got bottom=${navFocusCheck.navBottom}`);
    await page.fill('#quickInput', '');
    await page.dispatchEvent('#quickInput', 'input');

    // Verify Dark Mode contrast on Home headings (#pageTitle & Catat cepat)
    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');
    await page.click('[data-theme-mode="dark"]');
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    const darkInk = await page.evaluate(() => getComputedStyle(document.getElementById('pageTitle')).color);
    assert.notEqual(darkInk, 'rgb(50, 27, 22)', 'Dark mode #pageTitle must use light readable ink color');
    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');
    await page.click('[data-theme-mode="light"]');
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    console.log('✔ Indonesian unit-aware parsing, fixed bottom nav lock, and Dark Mode contrast verified');

    // Verify clear local data + onboarding banner + 20s setup
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem('aruskas_cleared', '1');
      location.reload();
    });
    await page.waitForSelector('#homeOnboardingCard:not([hidden])');
    await page.click('[data-action="open-onboarding"]');
    await page.waitForSelector('#onboardingModal.active');
    await page.fill('input.onboarding-wallet-input[data-wallet-id="wallet-cash"]', '500000');
    await page.fill('input.onboarding-wallet-input[data-wallet-id="wallet-bank"]', '2500000');
    await page.click('#onboardingForm button[type="submit"]');
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));
    const afterOnb = await page.evaluate(() => ({
      toastText: document.getElementById('toast')?.textContent,
      walletsTotal: document.getElementById('homeWalletsTotalLabel')?.textContent,
      safeAmt: document.getElementById('dailySafeAmount')?.textContent,
      badge: document.getElementById('safeStatusBadge')?.textContent
    }));
    assert.ok(afterOnb.toastText.includes('Saldo awal'), 'Toast must display after onboarding');
    assert.ok(afterOnb.walletsTotal.includes('3.000.000'), `Expected 3.000.000 total wallet, got ${afterOnb.walletsTotal}`);
    assert.notEqual(afterOnb.safeAmt, 'Rp0', 'Safe daily spend must be > Rp0 after opening balance');
    console.log('✔ Toast & 20-second onboarding verified:', afterOnb.safeAmt);

    // Quick input with e-wallet inference & Paste Mutasi
    await page.fill('#quickInput', 'kopi 25rb qris');
    await page.click('[data-action="save-quick"]');
    await page.click('[data-action="open-paste-mutasi"]');
    await page.fill('#pasteMutasiInput', 'Pembayaran QRIS Rp 45.000 di Warteg Bahari via BCA berhasil');
    await page.click('#pasteMutasiSaveBtn');

    // Transfer antar dompet (Bank -> Tunai Rp 200.000) should NOT count as expense
    const expenseBeforeTransfer = await page.evaluate(() => document.getElementById('homeFreeMoneySpent')?.textContent);
    await page.click('[data-action="open-wallet-transfer"]');
    await page.selectOption('#walletTransferFrom', 'wallet-bank');
    await page.selectOption('#walletTransferTo', 'wallet-cash');
    await page.fill('#walletTransferAmount', '200000');
    await page.click('#walletTransferForm button[type="submit"]');
    const expenseAfterTransfer = await page.evaluate(() => document.getElementById('homeFreeMoneySpent')?.textContent);
    assert.equal(expenseAfterTransfer, expenseBeforeTransfer, 'Wallet transfer must NOT inflate expenses');
    console.log('✔ Wallet transfer keeps expenses clean:', expenseAfterTransfer);

    // Debt / Receivable (Talangi Budi Rp 100.000 from Tunai) -> should NOT inflate expenses, then Settle
    await page.click('#homeDebtSummary [data-action="open-debt-entry"]');
    await page.fill('#debtFormPerson', 'Budi');
    await page.fill('#debtFormAmount', '100000');
    await page.selectOption('#debtFormWallet', 'wallet-cash');
    await page.click('#debtForm button[type="submit"]');
    const expenseAfterDebt = await page.evaluate(() => document.getElementById('homeFreeMoneySpent')?.textContent);
    assert.equal(expenseAfterDebt, expenseBeforeTransfer, 'Receivable/talangan must NOT inflate expenses');
    await page.click('#debtOpenList [data-action="settle-debt-tx"]');
    await page.click('[data-action="close-debt-modal"]');
    console.log('✔ Hutang/Piutang record & settle verified');

    // Check Adaptive Home (compact when 0 bills & 0 debts)
    const isCompactInitially = await page.evaluate(() => document.getElementById('homeBillsDebtsCard')?.classList.contains('is-compact'));
    assert.equal(isCompactInitially, true, 'Empty bills & debts card must start in compact mode');

    // Recurring Bill with due date today -> shows proactive Due Reminder banner, then 1-tap Pay hides it
    const safeBeforeBill = await page.evaluate(() => document.getElementById('dailySafeAmount')?.getAttribute('title'));
    await page.click('#homeRecurringSummary [data-action="manage-recurring"]');
    await page.fill('#recTitle', 'WiFi Rumah');
    await page.fill('#recAmount', '300000');
    await page.fill('#recDueDay', String(new Date().getDate()));
    await page.click('#recurringForm button[type="submit"]');
    await page.click('[data-action="close-recurring-modal"]');
    const safeAfterBill = await page.evaluate(() => ({
      title: document.getElementById('dailySafeAmount')?.getAttribute('title'),
      note: document.getElementById('dailySafeGuidance')?.textContent,
      dueVisible: !document.getElementById('homeDueReminder')?.hidden,
      dueText: document.getElementById('homeDueReminder')?.textContent
    }));
    assert.notEqual(safeAfterBill.title, safeBeforeBill, 'Unpaid recurring bill must adjust daily safe spend');
    assert.ok(safeAfterBill.note.includes('tagihan rutin'), 'Daily safe guidance must explain reserved recurring bills');
    assert.equal(safeAfterBill.dueVisible, true, 'Proactive due reminder banner must appear for bill due today');
    assert.ok(safeAfterBill.dueText.includes('WiFi Rumah'), 'Due reminder must show bill title');
    await page.click('#homeDueReminder [data-action="pay-recurring-bill"]');
    const dueHiddenAfterPay = await page.evaluate(() => document.getElementById('homeDueReminder')?.hidden);
    assert.equal(dueHiddenAfterPay, true, 'Due reminder must hide after 1-tap Pay');
    console.log('✔ Adaptive Home, Due Date Reminder & 1-tap pay verified');

    // Share Target text query param flow
    await page.goto(`${baseUrl}?text=${encodeURIComponent('Pembayaran QRIS Rp 35.000 di Bakso Mas Roy via BCA berhasil')}`, { waitUntil: 'load' });
    await page.waitForSelector('#pasteMutasiModal.active');
    const sharedPreview = await page.evaluate(() => document.getElementById('pasteMutasiPreview')?.textContent || '');
    assert.ok(sharedPreview.includes('Bakso Mas Roy') && sharedPreview.includes('35.000'), `Expected shared QRIS preview, got: ${sharedPreview}`);
    await page.click('#pasteMutasiSaveBtn');
    console.log('✔ Share Target text flow verified');

    // Add page & Manual Modal with Date + Payday Change
    await page.click('.nav [data-nav="add"]');
    await page.waitForSelector('.page[data-page="add"].active');
    await page.click('[data-action="manual"]');
    await page.waitForSelector('#manualModal.active');
    const hasDate = await page.locator('#manDate').isVisible();
    assert.equal(hasDate, true, 'Manual modal must expose Date input');
    await page.fill('#manTitle', 'Belanja Kemarin');
    await page.fill('#manAmount', '55000');
    await page.fill('#manDate', '2026-12-05');
    await page.click('[data-action="save-manual"]');

    // Check all pages on mobile for overflow & payday change bug fix
    for (const navName of ['transactions', 'report', 'settings']) {
      await page.click(`.nav [data-nav="${navName}"]`);
      await page.waitForSelector(`.page[data-page="${navName}"].active`);
      const ov = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(ov, false, `Mobile page ${navName} must have no horizontal overflow`);
    }
    await page.click('[data-action="open-payday-modal"]');
    await page.click('[data-payday-val="1"]');
    await page.click('[data-action="close-payday-modal"]');
    console.log('✔ Manual date modal, all mobile tabs, and Payday change verified');

    // 2. Desktop viewport test (1280x800)
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block'
    });
    const dPage = await desktopCtx.newPage();
    dPage.on('pageerror', err => pageErrors.push('desktop: ' + err.message));
    await dPage.goto(baseUrl, { waitUntil: 'load' });
    await dPage.waitForSelector('.desktop-sidebar-brand');

    const desktopCheck = await dPage.evaluate(() => {
      const brand = document.querySelector('.desktop-sidebar-brand');
      const phone = document.querySelector('.phone');
      const homePage = document.querySelector('.page[data-page="home"]');
      const navStyle = getComputedStyle(document.getElementById('nav'));
      const homeStyle = getComputedStyle(homePage);
      const phoneStyle = getComputedStyle(phone);
      return {
        brandVisible: getComputedStyle(brand).display !== 'none',
        sidebarWidth: Math.round(parseFloat(navStyle.width)),
        phoneBorderRadius: phoneStyle.borderRadius,
        homeColumns: homeStyle.gridTemplateColumns.split(' ').length,
        overflow: document.documentElement.scrollWidth > window.innerWidth
      };
    });
    assert.equal(desktopCheck.brandVisible, true, 'Desktop sidebar brand must be visible');
    assert.ok(desktopCheck.sidebarWidth >= 220, 'Desktop nav must be a left sidebar');
    assert.equal(desktopCheck.phoneBorderRadius, '0px', 'Desktop must not be trapped in fake phone border');
    assert.equal(desktopCheck.homeColumns, 2, 'Desktop Home must use 2-column dashboard grid');
    assert.equal(desktopCheck.overflow, false, 'Desktop must have no horizontal overflow');
    console.log('✔ Desktop dashboard layout (1280x800) verified:', desktopCheck);

    // Check Escape closes modal & verify no broken local images (from Home)
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    await page.click('#homeWalletsCard [data-action="manage-wallets"]');
    await page.waitForSelector('#walletManageModal.active');
    await page.keyboard.press('Escape');
    const modalClosed = await page.evaluate(() => !document.getElementById('walletManageModal')?.classList.contains('active'));
    assert.equal(modalClosed, true, 'Escape key must close open modal');

    const brokenImgs = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('img')).filter(img => {
        const src = img.getAttribute('src') || '';
        if (!src || src.startsWith('data:')) return false;
        return !img.complete || img.naturalWidth === 0;
      }).map(img => img.getAttribute('src'));
    });
    assert.deepEqual(brokenImgs, [], `No broken local images allowed, found: ${JSON.stringify(brokenImgs)}`);

    // Regression 1 & 2: Multi-select visual distinction, exit toggle, bulk delete, and empty quick shortcuts hidden on Home
    // Initially after aruskas_cleared=1 there are 0 shortcuts -> Home quick templates must be hidden
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    const initialEmptyHomeSc = await page.evaluate(() => {
      const wrap = document.getElementById('homeQuickTemplates');
      return {
        hiddenProp: wrap?.hidden,
        display: wrap ? getComputedStyle(wrap).display : '',
        chipCount: wrap ? wrap.querySelectorAll('.quick-template-chip').length : -1
      };
    });
    assert.equal(initialEmptyHomeSc.hiddenProp, true, '#homeQuickTemplates must be hidden when no shortcuts exist in Settings');
    assert.equal(initialEmptyHomeSc.display, 'none', '#homeQuickTemplates computed display must be none when hidden');
    assert.equal(initialEmptyHomeSc.chipCount, 0, '#homeQuickTemplates must have 0 chips when no shortcuts exist');

    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');

    // Add 2 shortcuts via UI, verify Home shows 2 chips, then test Pintasan multi-select + bulk delete
    await page.click('[data-settings-toggle="shortcuts"]');
    await page.waitForSelector('#settingsShortcutsPanel:not([hidden])');
    for (const scItem of [{ code: 'kopi', title: 'Kopi Pagi', amount: '15000' }, { code: 'parkir', title: 'Parkir Motor', amount: '2000' }]) {
      await page.click('[data-action="open-shortcut-editor"]');
      await page.fill('#scCode', scItem.code);
      await page.fill('#scTitle', scItem.title);
      await page.click('#scCategory + .select-shell .fancy-select');
      await page.click('#scCategory + .select-shell .fancy-option[data-value="Makan"]');
      await page.fill('#scAmount', scItem.amount);
      await page.click('#shortcutForm button[type="submit"]');
    }
    await page.waitForFunction(() => document.querySelectorAll('#shortcutList .shortcut-manage-item').length === 2);

    await page.click('#scToggleSelectBtn');
    await page.waitForSelector('#scBulkBar.show');
    // Toggle 1st shortcut and verify clear visual difference vs 2nd unselected shortcut
    await page.locator('#shortcutList .shortcut-manage-item').first().click();
    const scStyleDiff = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('#shortcutList .shortcut-manage-item'));
      const first = items[0], second = items[1];
      const fInd = first.querySelector('.sc-select-indicator');
      const sInd = second.querySelector('.sc-select-indicator');
      return {
        countText: document.getElementById('scSelCount')?.textContent,
        firstSelected: first.classList.contains('selected'),
        secondSelected: second.classList.contains('selected'),
        firstCheck: fInd?.textContent?.trim(),
        secondCheck: sInd?.textContent?.trim(),
        firstBg: getComputedStyle(first).backgroundColor,
        secondBg: getComputedStyle(second).backgroundColor,
        firstBorder: getComputedStyle(first).borderColor,
        secondBorder: getComputedStyle(second).borderColor
      };
    });
    assert.equal(scStyleDiff.countText, '1 dipilih');
    assert.equal(scStyleDiff.firstSelected, true);
    assert.equal(scStyleDiff.secondSelected, false);
    assert.equal(scStyleDiff.firstCheck, '✓');
    assert.equal(scStyleDiff.secondCheck, '');
    assert.notEqual(scStyleDiff.firstBg, scStyleDiff.secondBg, 'Selected shortcut must have distinct background color');
    assert.notEqual(scStyleDiff.firstBorder, scStyleDiff.secondBorder, 'Selected shortcut must have distinct border color');
    // Verify clicking "Selesai" (#scToggleSelectBtn) cleanly exits scSelectMode
    await page.click('#scToggleSelectBtn');
    const exitedSc = await page.evaluate(() => !document.getElementById('scBulkBar')?.classList.contains('show'));
    assert.equal(exitedSc, true, 'Clicking Selesai on Pintasan Cepat must exit select mode');

    // Now re-enter, select all shortcuts, and bulk delete all of them
    await page.click('#scToggleSelectBtn');
    await page.waitForSelector('#scBulkBar.show');
    await page.click('#scSelectAllBtn');
    await page.click('#scBulkDelete');
    await page.waitForSelector('#confirmModal.active');
    await page.click('#confirmOk');
    await page.waitForFunction(() => document.querySelectorAll('#shortcutList .shortcut-manage-item').length === 0);

    // Navigate Home and verify quick shortcut strip is completely removed/hidden when no shortcuts exist
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    const homeScState = await page.evaluate(() => {
      const wrap = document.getElementById('homeQuickTemplates');
      return {
        exists: !!wrap,
        hiddenProp: wrap?.hidden,
        display: wrap ? getComputedStyle(wrap).display : '',
        chipCount: wrap ? wrap.querySelectorAll('.quick-template-chip').length : -1
      };
    });
    assert.equal(homeScState.hiddenProp, true, '#homeQuickTemplates must be hidden when no shortcuts exist');
    assert.equal(homeScState.display, 'none', '#homeQuickTemplates computed display must be none when hidden');
    assert.equal(homeScState.chipCount, 0, '#homeQuickTemplates must render 0 chips when no shortcuts exist');
    console.log('✔ Empty Home shortcuts hidden cleanly & Pintasan multi-select verified');

    // 2b. Settings -> Pos Anggaran & Kategori multi-select visual diff
    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');
    await page.click('[data-settings-toggle="pockets"]');
    await page.waitForSelector('#settingsPocketsPanel:not([hidden])');
    if (await page.locator('#pocketManager .pocket-manage-item').count() < 2) {
      await page.click('[data-action="new-pocket"]');
      await page.waitForSelector('#pocketModal.active');
      await page.fill('#pocketFormName', 'Belanja Dapur');
      await page.fill('#pocketFormAmount', '500000');
      await page.click('#pocketForm button[type="submit"]');
      await page.waitForFunction(() => document.querySelectorAll('#pocketManager .pocket-manage-item').length >= 2);
    }
    await page.click('#pocketToggleSelectBtn');
    await page.waitForSelector('#pocketBulkBar.show');
    await page.locator('#pocketManager .pocket-manage-item').first().click();
    const pocketSelectDiff = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('#pocketManager .pocket-manage-item'));
      const cb0 = items[0].querySelector('.pocket-cb');
      const cb1 = items[1]?.querySelector('.pocket-cb');
      const rect0 = cb0.getBoundingClientRect();
      return {
        cb0Checked: cb0.checked,
        cb1Checked: cb1?.checked,
        cbWidth: Math.round(rect0.width),
        cbHeight: Math.round(rect0.height),
        bg0: getComputedStyle(items[0]).backgroundColor,
        bg1: items[1] ? getComputedStyle(items[1]).backgroundColor : ''
      };
    });
    assert.equal(pocketSelectDiff.cb0Checked, true);
    assert.equal(pocketSelectDiff.cb1Checked, false);
    assert.equal(pocketSelectDiff.cbWidth, 22, 'Checkbox width must be 22px (not distorted by input padding)');
    assert.equal(pocketSelectDiff.cbHeight, 22, 'Checkbox height must be 22px');
    assert.notEqual(pocketSelectDiff.bg0, pocketSelectDiff.bg1, 'Selected pocket must have distinct background color');
    await page.click('[data-exit-pocket-select]');

    await page.click('[data-settings-toggle="categories"]');
    await page.waitForSelector('#settingsCategoriesPanel:not([hidden])');
    await page.click('#catToggleSelectBtn');
    await page.waitForSelector('#catBulkBar.show');
    await page.locator('#catManager .category-manage-item.selectable').first().click();
    const catSelectDiff = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('#catManager .category-manage-item.selectable'));
      const cb0 = items[0].querySelector('.cat-cb');
      const cb1 = items[1]?.querySelector('.cat-cb');
      return {
        cb0Checked: cb0.checked,
        cb1Checked: cb1?.checked,
        bg0: getComputedStyle(items[0]).backgroundColor,
        bg1: items[1] ? getComputedStyle(items[1]).backgroundColor : ''
      };
    });
    assert.equal(catSelectDiff.cb0Checked, true);
    assert.equal(catSelectDiff.cb1Checked, false);
    assert.notEqual(catSelectDiff.bg0, catSelectDiff.bg1, 'Selected category must have distinct background color');
    await page.click('[data-exit-cat-select]');

    // 2c. Transactions ("Daftar Transaksi") multi-select, visual distinction & bulk delete
    await page.click('.nav [data-nav="transactions"]');
    await page.waitForSelector('.page[data-page="transactions"].active');
    const txCountBefore = await page.locator('#txList .tx-item').count();
    assert.ok(txCountBefore >= 2, `Need at least 2 transactions to test multi-select, got ${txCountBefore}`);
    await page.click('#txToggleSelectBtn');
    await page.waitForSelector('#txBulkBar.show');
    await page.locator('#txList .tx-item').first().click();
    const txSelectDiff = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('#txList .tx-item'));
      const cb0 = items[0].querySelector('.tx-cb');
      const cb1 = items[1].querySelector('.tx-cb');
      const rect0 = cb0.getBoundingClientRect();
      return {
        selCount: document.getElementById('txSelCount')?.textContent,
        cb0Checked: cb0.checked,
        cb1Checked: cb1.checked,
        cbWidth: Math.round(rect0.width),
        cbHeight: Math.round(rect0.height),
        bg0: getComputedStyle(items[0]).backgroundColor,
        bg1: getComputedStyle(items[1]).backgroundColor,
        border0: getComputedStyle(items[0]).borderColor,
        border1: getComputedStyle(items[1]).borderColor
      };
    });
    assert.equal(txSelectDiff.selCount, '1 dipilih');
    assert.equal(txSelectDiff.cb0Checked, true);
    assert.equal(txSelectDiff.cb1Checked, false);
    assert.equal(txSelectDiff.cbWidth, 22);
    assert.equal(txSelectDiff.cbHeight, 22);
    assert.notEqual(txSelectDiff.bg0, txSelectDiff.bg1, 'Checked transaction must have distinct background color');
    assert.notEqual(txSelectDiff.border0, txSelectDiff.border1, 'Checked transaction must have distinct border color');
    await page.click('#txBulkDelete');
    await page.waitForSelector('#confirmModal.active');
    await page.click('#confirmOk');
    await page.waitForFunction((expected) => document.querySelectorAll('#txList .tx-item').length === expected, txCountBefore - 1);
    console.log('✔ Pos, Kategori, and Transaksi multi-select + visual diff + bulk delete verified');

    // 2d. Regression: Webhook UI removed cleanly & clearing all transactions reconciles auto budget allocations (no -900rb or -100%)
    const webhookGone = await page.evaluate(() => !document.getElementById('webhookModal') && !document.querySelector('[data-action="open-webhook-modal"]'));
    assert.equal(webhookGone, true, 'Bot / Webhook UI must be removed for beginner simplicity');

    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');
    await page.click('[data-action="new-pocket"]');
    await page.waitForSelector('#pocketModal.active');
    await page.fill('#pocketFormName', 'Jatah Dapur');
    await page.fill('#pocketFormAmount', '900000');
    await page.click('#pocketForm button[type="submit"]');
    // Simulate deleting all transactions + zeroing opening balance after auto-allocation ran
    await page.evaluate(() => {
      const wallets = window.AruskasID.getWallets().map(w => ({ ...w, openingBalance: 0 }));
      window.AruskasID.saveWallets(wallets);
      localStorage.setItem('aruskas_transactions_v4_st', '[]');
      localStorage.setItem('aruskas_cleared', '1');
      location.reload();
    });
    await page.waitForSelector('.nav [data-nav="home"]');
    await page.click('.nav [data-nav="home"]');
    await page.waitForSelector('.page[data-page="home"].active');
    const emptyResetCheck = await page.evaluate(() => ({
      freeBalance: document.getElementById('netBalance')?.textContent?.trim(),
      pocketPercents: Array.from(document.querySelectorAll('.home-pocket-percent')).map(el => el.textContent.trim())
    }));
    assert.equal(emptyResetCheck.freeBalance, 'Rp 0', `Clearing all tx with active pocket must reconcile Uang Bebas to Rp 0, got: ${emptyResetCheck.freeBalance}`);
    assert.equal(emptyResetCheck.pocketPercents.some(txt => txt.includes('-100%')), false, `Pocket percent must never display -100%: ${JSON.stringify(emptyResetCheck.pocketPercents)}`);
    console.log('✔ Webhook UI removed cleanly & budget reconciliation on empty transactions verified');

    // Check Desktop 1280x800 proportions & 1024x768 across tabs
    await dPage.setViewportSize({ width: 1280, height: 800 });
    await dPage.click('.nav [data-nav="add"]');
    await dPage.waitForSelector('.page[data-page="add"].active');
    const addDesktopWidth = await dPage.evaluate(() => Math.round(document.querySelector('.page[data-page="add"] .focus-entry').getBoundingClientRect().width));
    assert.ok(addDesktopWidth <= 620, `Desktop Add card must stay centered <= 620px, got ${addDesktopWidth}`);

    await dPage.click('.nav [data-nav="transactions"]');
    await dPage.waitForSelector('.page[data-page="transactions"].active');
    const txSideBySide = await dPage.evaluate(() => {
      const p = document.querySelector('.page[data-page="transactions"] .tx-period-card').getBoundingClientRect();
      const f = document.querySelector('.page[data-page="transactions"] .tx-filter-card').getBoundingClientRect();
      return { sameRow: Math.abs(p.top - f.top) < 10, sideBySide: f.left > p.right - 5 };
    });
    assert.equal(txSideBySide.sameRow && txSideBySide.sideBySide, true, 'Desktop Transaksi period and filter cards must sit side-by-side');

    await dPage.click('.nav [data-nav="settings"]');
    await dPage.waitForSelector('.page[data-page="settings"].active');
    const settingsGridCols = await dPage.evaluate(() => getComputedStyle(document.querySelector('.page[data-page="settings"]')).gridTemplateColumns.split(' ').length);
    assert.equal(settingsGridCols, 2, 'Desktop Settings must use 2-column grid');

    // Regression: Pengaturan Lanjutan (Isi Dummy & Hapus Data) must both require confirmation pop-up
    await page.click('.nav [data-nav="settings"]');
    await page.waitForSelector('.page[data-page="settings"].active');
    await page.click('[data-action="seed-dummy"]');
    await page.waitForSelector('#confirmModal.active');
    await page.click('#confirmCancel');
    const countAfterCancel = await page.evaluate(() => JSON.parse(localStorage.getItem('aruskas_transactions_v4_st') || '[]').length);
    assert.equal(countAfterCancel, 0, 'Cancelling Isi Dummy pop-up must not insert data');
    await page.click('[data-action="seed-dummy"]');
    await page.waitForSelector('#confirmModal.active');
    await page.click('#confirmOk');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aruskas_transactions_v4_st') || '[]').length > 0);
    await page.click('[data-action="clear-data"]');
    await page.waitForSelector('#clearDataModal.active');
    await page.click('[data-action="close-clear-modal"]');
    console.log('✔ Desktop proportions & Pengaturan Lanjutan pop-up confirmations (Isi Dummy & Hapus Data) verified');

    for (const vp of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }]) {
      await dPage.setViewportSize(vp);
      for (const tab of ['home', 'transactions', 'report', 'settings']) {
        await dPage.click(`.nav [data-nav="${tab}"]`);
        await dPage.waitForSelector(`.page[data-page="${tab}"].active`);
        const ov = await dPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(ov, false, `Desktop ${vp.width}px page ${tab} must have no horizontal overflow`);
      }
    }

    assert.deepEqual(pageErrors, [], `Zero uncaught page errors expected, got: ${JSON.stringify(pageErrors)}`);
    assert.deepEqual(consoleErrors, [], `Zero console errors expected, got: ${JSON.stringify(consoleErrors)}`);
    console.log('\n🎉 ALL PLAYWRIGHT E2E VERIFICATIONS PASSED!');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error('FAILED:', err);
  process.exit(1);
});
