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

let txStore = [];
let catMem = {};
let pocketMem = {};
let titleMem = {};
let aiCalls = 0;
let lastPromptTokens = 0;
const storage = new Map();
const mockPreviewBox = { className: '', style: { display: 'none' }, innerHTML: '', textContent: '', dataset: {} };

const pockets = [
  { id: 'bebas', name: 'Uang Bebas', icon: '⚪', amount: 0, categories: [], isSystem: true, isActive: true },
  { id: 'pocket-rumah', name: 'Rumah', icon: '🏠', amount: 1000000, categories: ['kebutuhan rumah', 'tagihan', 'perawatan'], isActive: true }
];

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
  fetch: async (_url, opts) => {
    aiCalls++;
    const body = JSON.parse(opts.body);
    lastPromptTokens = body.max_tokens;
    const sys = body.messages.find(m => m.role === 'system')?.content || '';
    if (sys.includes('"u":[{"i":')) {
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                u: [
                  { i: 0, n: 'Servis AC Ruang Tamu', c: 3, p: 0 },
                  { i: 1, n: 'Shopee Kabel Charger', c: 8, p: -1 }
                ]
              })
            }
          }]
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"n":"Bensin Pertamax SPBU","c":5,"p":-1}' } }]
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
  ${extractFunction(html, 'hasCategoryConflict')}
  ${extractFunction(html, 'needsAiRefinement')}
  ${extractFunction(html, 'callGeminiWithRollingKeys')}
  ${extractFunction(html, 'aiRefineSavedTransaction')}
  ${extractFunction(html, 'aiRefineBatchTransactions')}
`, sandbox);

(async () => {
  const cats = sandbox.getCatList();

  // 1. System-first: clear rule input needs 0 AI calls
  const clearCat = sandbox.smartInferCat('pertalite 50rb', 'expense', cats, []);
  assert.strictEqual(clearCat, 'Transportasi');
  assert.strictEqual(sandbox.needsAiRefinement('pertalite 50rb', { title: 'Pertalite', type: 'expense', category: clearCat }, false), false);

  // 2. Typed category conflict & marketplace trigger AI refinement
  assert.strictEqual(sandbox.hasCategoryConflict('bensin spbu 40rb', { title: 'Bensin SPBU', type: 'expense', category: 'Makan & Minum' }), true);
  assert.strictEqual(sandbox.needsAiRefinement('bensin spbu 40rb', { title: 'Bensin SPBU', type: 'expense', category: 'Makan & Minum' }, false), true);
  assert.strictEqual(sandbox.needsAiRefinement('shopee 120rb', { title: 'Shopee', type: 'expense', category: 'Belanja & Pakaian' }, false), true);

  // 3. Manual choice protection (saveManual sets manualEdited: true, AI skips manualEdited)
  const saveManualFn = extractFunction(html, 'saveManual');
  assert.ok(saveManualFn.includes('manualEdited:true'), 'saveManual must protect manual category choice with manualEdited:true');
  assert.strictEqual(sandbox.needsAiRefinement('servis ac 250rb', { title: 'Servis AC', type: 'expense', category: 'Lainnya', manualEdited: true }, false), false);

  // 4. Micro-AI uses >= 200 maxOutputTokens and skips manualEdited
  txStore = [{ id: 'tx-conflict', title: 'Bensin SPBU', amount: 40000, type: 'expense', category: 'Makan & Minum', icon: '🍽️' }];
  const refinedSingle = await sandbox.aiRefineSavedTransaction('tx-conflict', 'bensin spbu 40rb', txStore[0], 'quickPreview');
  assert.strictEqual(refinedSingle.category, 'Transportasi');
  assert.ok(lastPromptTokens >= 200, 'Micro-AI maxOutputTokens must be >= 200 to prevent truncated JSON');

  // 5. Batch AI refinement fixes Lainnya & marketplace in 1 call and respects manualEdited
  aiCalls = 0;
  txStore = [
    { id: 'b1', title: 'Servis Ac Ruang Tamu', rawInput: 'servis ac ruang tamu 250rb', amount: 250000, type: 'expense', category: 'Lainnya', icon: '📦', pocketId: null },
    { id: 'b2', title: 'Shopee', rawInput: 'shopee 75rb', amount: 75000, type: 'expense', category: 'Lainnya', icon: '📦', pocketId: null },
    { id: 'b3', title: 'Manual Lainnya', rawInput: 'manual', amount: 50000, type: 'expense', category: 'Lainnya', icon: '📦', manualEdited: true, pocketId: null }
  ];
  const batchRes = await sandbox.aiRefineBatchTransactions(txStore, 'quickPreview');
  assert.strictEqual(aiCalls, 1, 'Batch AI refinement must send exactly 1 batched AI request');
  assert.strictEqual(batchRes.updatedCount, 2);
  assert.strictEqual(txStore[0].category, 'Kebutuhan Rumah');
  assert.strictEqual(txStore[0].pocketId, 'pocket-rumah');
  assert.strictEqual(txStore[1].category, 'Belanja & Pakaian');
  assert.strictEqual(txStore[2].category, 'Lainnya', 'manualEdited transaction must never be overwritten by batch AI');

  // 5b. Deleted legacy short categories map to canonical active Indonesian categories instead of Lainnya
  const deletedLegacy = new Set(['Makan', 'Jajan', 'Transport', 'Belanja', 'Rumah', 'Tagihan', 'Akademik', 'Digital', 'Investasi']);
  const origIsCatDeleted = sandbox.isCatDeleted;
  sandbox.isCatDeleted = c => deletedLegacy.has(c);
  assert.strictEqual(sandbox.activeCategory('Jajan', 'expense'), 'Jajan & Nongkrong');
  assert.strictEqual(sandbox.activeCategory('Transport', 'expense'), 'Transportasi');
  const activeOnlyCats = cats.filter(c => !deletedLegacy.has(c));
  assert.strictEqual(sandbox.smartInferCat('resto keluarga 120rb', 'expense', activeOnlyCats, []), 'Makan & Minum');
  assert.strictEqual(sandbox.smartInferCat('langganan chatgpt 300rb', 'expense', activeOnlyCats, []), 'Tagihan & Utilitas');
  assert.strictEqual(sandbox.smartInferCat('bayar kuliah 2jt', 'expense', activeOnlyCats, []), 'Anak & Pendidikan');
  sandbox.isCatDeleted = origIsCatDeleted;

  // 6. Server webhook ingest AI revision
  let serverAiCalls = 0;
  const serverSandbox = {
    RegExp, String, Number, Array, Object, JSON, Date, Math,
    console,
    randomUUID: () => 'uuid-1234',
    getSuspectCategoryReason: null,
    getConfiguredAiProviders: () => [{ name: 'mock' }],
    getAccountCategories: async () => cats,
    getAccountPockets: async () => pockets.filter(p => p.id !== 'bebas'),
    recordAiUsage: async () => {},
    callUpstreamAi: async () => {
      serverAiCalls++;
      return { text: '{"n":"Servis AC Ruang Tamu","c":3,"p":0}', usage: {}, provider: 'mock', model: 'mock', latencyMs: 10 };
    }
  };
  vm.createContext(serverSandbox);
  vm.runInContext(`
    ${extractFunction(serverJs, 'getSuspectCategoryReason')}
    ${extractFunction(serverJs, 'pickCategoryIcon')}
    ${extractFunction(serverJs, 'parseIndonesianIngestText')}
    ${extractFunction(serverJs, 'refineIngestedTransactionWithAi')}
  `, serverSandbox);

  // Clear webhook text skips AI
  const clearWebhook = serverSandbox.parseIndonesianIngestText('token listrik 100rb');
  assert.strictEqual(clearWebhook.category, 'Tagihan & Utilitas');
  const clearOut = await serverSandbox.refineIngestedTransactionWithAi('acc-1', clearWebhook, 'token listrik 100rb');
  assert.strictEqual(serverAiCalls, 0);
  assert.strictEqual(clearOut.category, 'Tagihan & Utilitas');

  // Unidentified webhook text gets AI revised before DB insert
  const unknownWebhook = serverSandbox.parseIndonesianIngestText('servis ac ruang tamu 250rb');
  assert.strictEqual(unknownWebhook.category, 'Lainnya');
  const revisedWebhook = await serverSandbox.refineIngestedTransactionWithAi('acc-1', unknownWebhook, 'servis ac ruang tamu 250rb');
  assert.strictEqual(serverAiCalls, 1);
  assert.strictEqual(revisedWebhook.category, 'Kebutuhan Rumah');
  assert.strictEqual(revisedWebhook.pocketId, 'pocket-rumah');
  assert.strictEqual(revisedWebhook.aiPreviousCategory, 'Lainnya');

  console.log('All Auto AI Revision Tests (Single, Conflict, Manual Guard, Batch, & Webhook) PASSED!');
})();
