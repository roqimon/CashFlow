const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('index.html', 'utf8');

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

let txStore = [];
let catMem = {};
let titleMem = {};
let aiCalls = 0;

const sandbox = {
  window: {
    __APP_CONFIG__: {
      CUSTOM_AI_PROVIDERS: [
        { name: 'deepseek-official', endpoint: 'https://api.deepseek.com/v1', apiKey: 'test-key', model: 'deepseek-flash', thinkingDisabled: true }
      ]
    }
  },
  console, Date, Math, String, Number, Array, Object, RegExp, Set, Map, JSON,
  AbortController, setTimeout, clearTimeout,
  $: () => null, esc: s => String(s), money: n => 'Rp' + n, render: () => {},
  getTX: () => txStore, saveTX: arr => { txStore = arr; },
  getCatMem: () => catMem, saveCatMem: (k, c) => { catMem[k] = c; },
  getTitleMem: () => titleMem, saveTitleMem: (k, t) => { titleMem[k] = t; },
  getCatList: () => Object.keys(sandbox.catMeta),
  getActiveSTSession: () => null,
  getGeminiApiKeys: () => [], getGeminiApiKey: () => '',
  isCatDeleted: () => false, findCatRecord: () => null, FUZZY_CACHE: null,
  fetch: async (_url, opts) => {
    aiCalls++;
    const body = JSON.parse(opts.body);
    assert.strictEqual(body.model, 'deepseek-flash');
    assert.deepStrictEqual(body.thinking, { type: 'disabled' });
    assert.deepStrictEqual(body.response_format, { type: 'json_object' });
    const sys = body.messages.find(m => m.role === 'system')?.content || '';
    if (sys.includes('"a":num,"c":idx,"k":"e|i"')) {
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"n":"Bensin Pertamax","a":50000,"c":5,"k":"e","s":"p"}' } }] }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"n":"Bensin SPBU","c":5}' } }] }) };
  }
};

vm.createContext(sandbox);
vm.runInContext(`
  var catMeta = ${catMetaMatch[1]};
  var EXPENSE_RULES = ${expenseRulesMatch[1]};
  var INCOME_RULES = ${incomeRulesMatch[1]};
  var INDONESIAN_STOPWORDS = ${stopwordsMatch[1]};
  ${extractFunction(html, 'norm')}
  ${extractFunction(html, 'icon')}
  ${extractFunction(html, 'activeCategory')}
  ${extractFunction(html, 'learnCategory')}
  ${extractFunction(html, 'learnTitle')}
  ${extractFunction(html, 'cleanSpeechDuplicates')}
  ${extractFunction(html, 'smartInferCat')}
  ${extractFunction(html, 'hasConfiguredCustomAi')}
  ${extractFunction(html, 'hasKnownCategorySignal')}
  ${extractFunction(html, 'needsAiRefinement')}
  ${extractFunction(html, 'callGeminiWithRollingKeys')}
  ${extractFunction(html, 'aiRefineSavedTransaction')}
  ${extractFunction(html, 'aiCorrectTransactionText')}
`, sandbox);

(async () => {
  // 1. Poisoned history defense: 0 AI calls when domain rule is clear
  const poisoned = [{ title: 'BBM', category: 'Makan & Minum', type: 'expense', note: 'Makan' }];
  const localCat = sandbox.smartInferCat('bbm pertalite 50000', 'expense', sandbox.getCatList(), poisoned);
  assert.strictEqual(localCat, 'Transportasi');
  assert.strictEqual(sandbox.needsAiRefinement('bbm pertalite 50000', { category: localCat, type: 'expense' }, true), false);
  assert.strictEqual(aiCalls, 0);
  console.log('✔ Test 1: Clear domain keyword bypasses poisoned history & uses 0 AI tokens');

  // 2. Voice mishearing / wrong category triggers micro-AI with compact indexed JSON
  txStore = [{ id: 'tx-1', title: 'Bebeem Spbu', amount: 50000, type: 'expense', category: 'Makan & Minum', icon: '🍽️' }];
  assert.strictEqual(sandbox.needsAiRefinement('bebeem spbu 50000', txStore[0], true), true);
  const refined = await sandbox.aiRefineSavedTransaction('tx-1', 'bebeem spbu 50000', txStore[0], null);
  assert.strictEqual(refined.title, 'Bensin SPBU');
  assert.strictEqual(refined.category, 'Transportasi');
  assert.strictEqual(aiCalls, 1);
  console.log('✔ Test 2: Micro-AI decodes compact indexed schema & updates category to Transportasi');

  // 3. Full fallback voice parser decodes compact indexed JSON
  const full = await sandbox.aiCorrectTransactionText('tadi isi bensin pertamax lima puluh ribu', '');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(full)), {
    title: 'Bensin Pertamax',
    amount: 50000,
    category: 'Transportasi',
    type: 'expense',
    source: 'personal',
    note: ''
  });
  assert.strictEqual(aiCalls, 2);
  console.log('✔ Test 3: Full voice fallback decodes compact indexed JSON accurately');

  console.log('\nAll AI Token Efficiency Tests PASSED!');
})();
