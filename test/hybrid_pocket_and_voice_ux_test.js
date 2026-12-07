const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('index.html', 'utf8');
const serverJs = fs.readFileSync('account-service/server.mjs', 'utf8');

function extractFunction(source, fnName) {
  const isAsync = source.indexOf(`async function ${fnName}(`) !== -1;
  const start = isAsync ? source.indexOf(`async function ${fnName}(`) : source.indexOf(`function ${fnName}(`);
  if (start === -1) throw new Error(`Function ${fnName} not found`);
  let braceCount = 0, started = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') { braceCount++; started = true; }
    else if (source[i] === '}') {
      braceCount--;
      if (started && braceCount === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

const catMetaMatch = html.match(/const catMeta\s*=\s*(\{[\s\S]*?\});/);
const expenseRulesMatch = html.match(/const EXPENSE_RULES\s*=\s*(\[\[[\s\S]*?\]\]);/);
const incomeRulesMatch = html.match(/const INCOME_RULES\s*=\s*(\[[\s\S]*?\]);/);
const stopwordsMatch = html.match(/const INDONESIAN_STOPWORDS\s*=\s*(new Set\([^\n]+);/);
const merchantMatch = html.match(/const GENERIC_MERCHANT_WORDS\s*=\s*(new Set\([^\n]+);/);

// 1. Verify Home UI removed recommendation & destination chips and replaced top-right settings/sync with AI Revise
const homeSection = html.slice(html.indexOf('data-page="home"'), html.indexOf('data-page="savings"'));
const topbarSection = html.slice(html.indexOf('<header class="topbar home-topbar">'), html.indexOf('</header>'));
assert.ok(!homeSection.includes('id="homeQuickTemplates"'), 'Home page must not contain #homeQuickTemplates');
assert.ok(!homeSection.includes('id="homeDestinationChips"'), 'Home page must not contain #homeDestinationChips');
assert.ok(!topbarSection.includes('home-settings-btn'), 'Home topbar must not contain settings button');
assert.ok(!topbarSection.includes('id="accountOpenBtn"'), 'Home topbar must not contain sync/account button');
assert.ok(topbarSection.includes('id="homeAiScreenBtn"') && topbarSection.includes('data-action="run-ai-screen"'), 'Home topbar must contain AI Revise icon button');
assert.ok(html.includes('showTransientVoiceNotice(box'), 'rec.onerror and voice catch must use auto-hiding transient notice');

// 2. Build sandbox with real functions from index.html
let txStore = [];
let catMem = {};
let pocketMem = {};
let titleMem = {};
const pockets = [
  { id: 'bebas', name: 'Uang Bebas', icon: '⚪', amount: 0, categories: [], isSystem: true, isActive: true },
  { id: 'pocket-bensin', name: 'Bensin', icon: '⛽', amount: 500000, categories: ['bensin', 'bbm', 'pertalite', 'transportasi'], isActive: true },
  { id: 'pocket-jajan', name: 'Jajan', icon: '☕', amount: 500000, categories: ['jajan', 'kopi', 'snack', 'cemilan', 'permen'], isActive: true }
];

const storage = new Map();
const mockPreviewBox = { className: '', style: { display: 'none' }, innerHTML: '', textContent: '', dataset: {} };

const sandbox = {
  window: {
    __APP_CONFIG__: {
      CUSTOM_AI_PROVIDERS: [
        { name: 'deepseek-official', endpoint: 'https://api.deepseek.com/v1', apiKey: 'test-key', model: 'deepseek-flash', thinkingDisabled: true }
      ]
    },
    AccountSync: { markDirty: () => {} }
  },
  localStorage: {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); }
  },
  console, Date, Math, String, Number, Array, Object, RegExp, Set, Map, JSON,
  AbortController, setTimeout, clearTimeout,
  KEY_CATMEM: 'aruskas_catmem_v1',
  KEY_POCKETMEM: 'aruskas_pocketmem_v1',
  KEY_TITLEMEM: 'aruskas_titlemem_v1',
  $: id => (id === 'quickPreview' ? mockPreviewBox : null),
  esc: s => String(s),
  money: n => 'Rp' + n,
  render: () => {},
  getTX: () => txStore,
  saveTX: arr => { txStore = arr; },
  getPockets: () => pockets,
  isPocketActive: p => p && p.isActive !== false,
  isDedicatedSTPocket: p => /st\b|dinas/i.test(p?.name || ''),
  getCatList: () => Object.keys(sandbox.catMeta),
  getActiveSTSession: () => null,
  getGeminiApiKeys: () => [],
  getGeminiApiKey: () => '',
  isCatDeleted: () => false,
  findCatRecord: () => null,
  FUZZY_CACHE: null,
  isListening: false,
  voiceNoticeTimer: null,
  fetch: async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const sys = body.messages.find(m => m.role === 'system')?.content || '';
    const userMsg = body.messages.find(m => m.role === 'user')?.content || '';
    assert.ok(!/:\s*Lainnya\b/.test(sys) && !/\b\d+:Lainnya\b/.test(sys), 'Expense AI prompt must omit Lainnya from selectable categories');
    if (sys.includes('"u":[{"i":')) {
      const items = JSON.parse(userMsg);
      assert.ok(items.some(it => String(it.d || '').includes('gula pasir')), 'Batch AI revision must pass actual raw/note detail (gula pasir)');
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"u":[{"i":0,"n":"Indomaret Gula Pasir & Minyak","c":0,"p":-1}]}' } }]
        })
      };
    }
    assert.ok(sys.includes('p:0:Bensin,1:Jajan'), 'AI prompt must include compact active pockets list');
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"n":"Indomaret Kopi Permen","c":2,"p":1}' } }]
      })
    };
  }
};

vm.createContext(sandbox);
vm.runInContext(`
  var catMeta = ${catMetaMatch[1]};
  var EXPENSE_RULES = ${expenseRulesMatch[1]};
  var INCOME_RULES = ${incomeRulesMatch[1]};
  var INDONESIAN_STOPWORDS = ${stopwordsMatch[1]};
  var GENERIC_MERCHANT_WORDS = ${merchantMatch[1]};
  ${extractFunction(html, 'norm')}
  ${extractFunction(html, 'icon')}
  ${extractFunction(html, 'activeCategory')}
  ${extractFunction(html, 'getCatMem')}
  ${extractFunction(html, 'saveCatMem')}
  ${extractFunction(html, 'getPocketMem')}
  ${extractFunction(html, 'savePocketMem')}
  ${extractFunction(html, 'learnPocket')}
  ${extractFunction(html, 'getTitleMem')}
  ${extractFunction(html, 'saveTitleMem')}
  ${extractFunction(html, 'learnCategory')}
  ${extractFunction(html, 'learnTitle')}
  ${extractFunction(html, 'cleanSpeechDuplicates')}
  ${extractFunction(html, 'smartInferCat')}
  ${extractFunction(html, 'inferPocket')}
  ${extractFunction(html, 'hasConfiguredCustomAi')}
  ${extractFunction(html, 'hasKnownCategorySignal')}
  ${extractFunction(html, 'needsAiRefinement')}
  ${extractFunction(html, 'callGeminiWithRollingKeys')}
  ${extractFunction(html, 'aiRefineSavedTransaction')}
  ${extractFunction(html, 'runLocalAiExpenseRevision')}
  ${extractFunction(html, 'clearVoiceNoticeTimer')}
  ${extractFunction(html, 'showTransientVoiceNotice')}
`, sandbox);

(async () => {
  const cats = sandbox.getCatList();

  // 3. Indomaret / Alfamart content-based classification
  assert.strictEqual(sandbox.smartInferCat('indomaret gula pasir minyak beras 85rb', 'expense', cats, []), 'Dapur & Bahan Makanan');
  assert.strictEqual(sandbox.smartInferCat('indomaret kopi permen cemilan 25rb', 'expense', cats, []), 'Jajan & Nongkrong');
  assert.strictEqual(sandbox.smartInferCat('alfamart sabun rinso tisu 40rb', 'expense', cats, []), 'Kebutuhan Rumah');
  assert.strictEqual(sandbox.smartInferCat('indomaret minyak kayu putih 22rb', 'expense', cats, []), 'Kesehatan');
  assert.strictEqual(sandbox.smartInferCat('indomaret minyak telon popok 65rb', 'expense', cats, []), 'Anak & Pendidikan');
  assert.strictEqual(sandbox.smartInferCat('indomaret 50rb', 'expense', cats, []), 'Lainnya');
  assert.strictEqual(sandbox.needsAiRefinement('indomaret 50rb', { category: 'Lainnya', type: 'expense' }, false), true);

  // Store name must NOT be learned into catMem
  sandbox.learnCategory('indomaret gula pasir 20rb', 'Dapur & Bahan Makanan');
  assert.strictEqual(sandbox.getCatMem().indomaret, undefined, 'Generic store name must not poison catMem');
  assert.strictEqual(sandbox.getCatMem().gula, 'Dapur & Bahan Makanan');
  console.log('✔ Indomaret/Alfamart content-based classification & store-noise guard PASSED');

  // 4. Relevance-based pocket routing + affinity + learned pocket memory
  assert.strictEqual(sandbox.inferPocket('Jajan & Nongkrong', 'Kopi Permen', pockets), 'pocket-jajan');
  assert.strictEqual(sandbox.inferPocket('Makan & Minum', 'Nasi Padang', pockets), 'pocket-jajan');
  assert.strictEqual(sandbox.inferPocket('Transportasi', 'Pertalite SPBU', pockets), 'pocket-bensin');
  sandbox.learnPocket('warung pak budi', 'pocket-bensin');
  assert.strictEqual(sandbox.inferPocket('Lainnya', 'Warung Pak Budi', pockets), 'pocket-bensin');
  console.log('✔ Relevance-based pocket routing & learned pocket memory PASSED');

  // 5. Async Micro-AI updates category AND pocketId
  txStore = [{ id: 'tx-indo-1', title: 'Indomaret', amount: 25000, type: 'expense', category: 'Lainnya', icon: '📦', pocketId: null }];
  const refined = await sandbox.aiRefineSavedTransaction('tx-indo-1', 'indomaret 25rb', txStore[0], null);
  assert.strictEqual(refined.title, 'Indomaret Kopi Permen');
  assert.strictEqual(refined.category, 'Jajan & Nongkrong');
  assert.strictEqual(refined.pocketId, 'pocket-jajan');
  assert.strictEqual(refined.aiPreviousTitle, 'Indomaret');
  assert.strictEqual(refined.aiPreviousCategory, 'Lainnya');
  console.log('✔ Async Micro-AI pocketId + category + undo metadata update PASSED');

  // 5b. Batch local AI expense revision inspects actual details inside Indomaret & clears Lainnya
  txStore = [
    { id: 'tx-rev-1', title: 'Indomaret', rawInput: 'indomaret gula pasir minyak 45rb', note: '', amount: 45000, type: 'expense', category: 'Kebutuhan Rumah', icon: '🏠', pocketId: null }
  ];
  const revRes = await sandbox.runLocalAiExpenseRevision();
  assert.strictEqual(revRes.checkedCount, 1);
  assert.strictEqual(revRes.updatedCount, 1);
  assert.strictEqual(txStore[0].title, 'Indomaret Gula Pasir & Minyak');
  assert.strictEqual(txStore[0].category, 'Dapur & Bahan Makanan');
  assert.strictEqual(txStore[0].pocketId, 'bebas');
  console.log('✔ Batch Revisi AI actual-content inspection & zero-Lainnya enforcement PASSED');

  // 6. Voice transient notice auto-hides after duration
  sandbox.showTransientVoiceNotice(mockPreviewBox, '⚠️ Input suara dihentikan.', true, 40);
  assert.strictEqual(mockPreviewBox.style.display, 'block');
  assert.strictEqual(mockPreviewBox.dataset.voiceNotice, '1');
  await new Promise(r => setTimeout(r, 70));
  assert.strictEqual(mockPreviewBox.style.display, 'none');
  assert.strictEqual(mockPreviewBox.dataset.voiceNotice, undefined);
  console.log('✔ Transient voice stop/aborted notice auto-hide PASSED');

  // 7. Server-side suspect reason checks minimarket & jajan/dapur mismatches
  const suspectSandbox = { RegExp, String };
  vm.createContext(suspectSandbox);
  vm.runInContext(extractFunction(serverJs, 'getSuspectCategoryReason'), suspectSandbox);
  assert.strictEqual(suspectSandbox.getSuspectCategoryReason({ title: 'Indomaret', category: 'Kebutuhan Rumah', type: 'expense' }), 'ambiguous_minimarket');
  assert.strictEqual(suspectSandbox.getSuspectCategoryReason({ title: 'Kopi Permen', category: 'Belanja', type: 'expense' }), 'mismatch_jajan');
  assert.strictEqual(suspectSandbox.getSuspectCategoryReason({ title: 'Gula Pasir', category: 'Kebutuhan Rumah', type: 'expense' }), 'mismatch_dapur');
  console.log('✔ Server-side suspect reason detection PASSED');

  console.log('\nAll Hybrid Pocket, Indomaret Content, & Voice UX Tests PASSED!');
})();
