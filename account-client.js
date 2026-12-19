(function(root){
  'use strict';
  const CORE_KEYS = [
    'aruskas_shortcuts_v3_fixed','aruskas_catmem_v1','aruskas_pocketmem_v1','aruskas_titlemem_v1',
    'aruskas_deleted_categories_v1','aruskas_category_records_v1',
    'aruskas_budget_pockets_v1','aruskas_budget_transfers_v1',
    'aruskas_free_balance_adjustments_v1','aruskas_savings_goals_v1',
    'aruskas_share_wa_prefs_v1','aruskas_add_action_v1','aruskas_pocket_order_v1',
    'aruskas_payday_date_v1','aruskas_cleared','aruskas_pockets_cleared'
  ];
  const KEYS = [
    ...CORE_KEYS,
    'aruskas_wallets_v1','aruskas_recurring_v1','aruskas_onboarding_v1','aruskas_family_prefs_v1'
  ];
  const TX_KEY='aruskas_transactions_v4_st';
  const OWNER_KEY='aruskas_account_owner_v1';
  const READY_KEY='aruskas_account_ready_v1';
  const USER_KEY='aruskas_account_cache_v1';
  const PENDING_DOCS='aruskas_sync_pending_docs_v1';
  const PENDING_TX='aruskas_sync_pending_transactions_v1';
  const PENDING_DELETED='aruskas_sync_deleted_v1';
  const PENDING_RECEIPTS='aruskas_sync_pending_receipts_v1';
  const PENDING_RECEIPT_DELETES='aruskas_sync_deleted_receipts_v1';
  const KNOWN_IDS='aruskas_sync_known_ids_v1';
  // API_BASE dipakai kemasan APK (origin https://localhost) supaya request akun/AI tetap ke server produksi.
  const API_BASE=String(((root.__APP_CONFIG__||{}).API_BASE)||'').replace(/\/+$/,'');
  const TOKEN_KEY='aruskas_api_token_v1';
  const getApiToken=()=>{try{return localStorage.getItem(TOKEN_KEY)||''}catch{return ''}};
  const setApiToken=value=>{try{if(value)localStorage.setItem(TOKEN_KEY,value);else localStorage.removeItem(TOKEN_KEY)}catch{}};
  const apiUrl=path=>`${API_BASE}/api/account/${path}`;
  const DB_NAME='aruskas_account_cache_v1';
  let user=null, busy=false, applying=false, timer=null, dbPromise=null;

  const el=id=>document.getElementById(id);
  const readJson=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key)||'null')??fallback}catch{return fallback}};
  const writeJson=(key,value)=>localStorage.setItem(key,JSON.stringify(value));
  const accountReady=id=>{const value=readJson(READY_KEY,[]);return Array.isArray(value)?value.includes(id):value===id};
  const markAccountReady=id=>{const value=readJson(READY_KEY,[]),ids=new Set(Array.isArray(value)?value:[]);ids.add(id);writeJson(READY_KEY,[...ids])};
  const setMessage=(text,tone='muted')=>{const box=el('accountMessage');if(box){box.textContent=text;box.dataset.tone=tone;box.style.color=tone==='error'?'var(--danger)':tone==='success'?'var(--green)':tone==='warning'?'var(--ink)':''}};
  const localTransactions=()=>readJson(TX_KEY,[]).filter(item=>item&&item.id);
  const currentDocs=()=>KEYS.flatMap(key=>{const raw=localStorage.getItem(key);if(raw===null)return[];try{return[{key,value:JSON.parse(raw)}]}catch{return[]}});
  const serverCall=async(path,{method='GET',body}={})=>{
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),15000);
    try{
      const headers={};
      if(body)headers['Content-Type']='application/json';
      const token=getApiToken();
      if(token)headers.Authorization=`Bearer ${token}`;
      const response=await fetch(apiUrl(path),{method,credentials:API_BASE?'omit':'same-origin',headers:Object.keys(headers).length?headers:undefined,body:body?JSON.stringify(body):undefined,cache:'no-store',signal:controller.signal});
      const data=await response.json().catch(()=>({error:'Respons server tidak terbaca.'}));
      if(!response.ok){
        if(response.status===401&&token)setApiToken('');
        throw new Error(data.error||'Permintaan gagal.');
      }
      if(data&&data.authenticated&&typeof data.token==='string'&&data.token)setApiToken(data.token);
      return data;
    }finally{clearTimeout(timeout)}
  };
  function openDb(){
    if(dbPromise)return dbPromise;
    dbPromise=new Promise((resolve,reject)=>{
      if(!('indexedDB' in root))return reject(new Error('Penyimpanan lokal tidak tersedia.'));
      const request=indexedDB.open(DB_NAME,1);
      request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains('accounts'))request.result.createObjectStore('accounts',{keyPath:'id'})};
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error||new Error('Cache akun gagal dibuka.'));
    });
    return dbPromise;
  }
  async function cacheAccount(id){
    if(!id)return;
    const snapshot={docs:currentDocs(),transactions:localTransactions(),pendingTransactions:readJson(PENDING_TX,false),deletedIds:readJson(PENDING_DELETED,[]),pendingDocs:readJson(PENDING_DOCS,{}),knownIds:readJson(KNOWN_IDS,[])};
    const db=await openDb();
    await new Promise((resolve,reject)=>{const tx=db.transaction('accounts','readwrite');tx.objectStore('accounts').put({id,data:snapshot,updatedAt:new Date().toISOString()});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});
  }
  async function restoreAccount(id){
    const db=await openDb();
    const row=await new Promise((resolve,reject)=>{const tx=db.transaction('accounts','readonly');const request=tx.objectStore('accounts').get(id);request.onsuccess=()=>resolve(request.result||null);request.onerror=()=>reject(request.error)});
    return row?.data||null;
  }
  function setApply(value){applying=value}
  function noteTransactionChanges(){
    if(applying)return;
    const known=readJson(KNOWN_IDS,null);
    const now=localTransactions();
    if(Array.isArray(known)){
      const current=new Set(now.map(item=>String(item.id)));
      const deleted=new Set(readJson(PENDING_DELETED,[]));
      for(const id of known)if(!current.has(id))deleted.add(String(id));
      writeJson(PENDING_DELETED,[...deleted]);
    }
    writeJson(KNOWN_IDS,[...new Set([...readJson(KNOWN_IDS,[]),...now.map(item=>String(item.id))])]);
    writeJson(PENDING_TX,true);
    if(user){queueSync();saveCacheSoon()}
  }
  function noteDocumentChange(key,removed=false){
    if(applying||!KEYS.includes(key))return;
    const pending=readJson(PENDING_DOCS,{});
    pending[key]=removed?null:new Date().toISOString();
    writeJson(PENDING_DOCS,pending);
    if(user){queueSync();saveCacheSoon()}
  }
  function observeStorage(){
    const originalSet=Storage.prototype.setItem;
    const originalRemove=Storage.prototype.removeItem;
    Storage.prototype.setItem=function(key,value){const result=originalSet.call(this,key,value);if(this===root.localStorage&&KEYS.includes(String(key)))noteDocumentChange(String(key));return result};
    Storage.prototype.removeItem=function(key){const result=originalRemove.call(this,key);if(this===root.localStorage&&KEYS.includes(String(key)))noteDocumentChange(String(key),true);return result};
  }
  let cacheTimer;
  function saveCacheSoon(){if(!user)return;clearTimeout(cacheTimer);const id=user.id;cacheTimer=setTimeout(()=>cacheAccount(id).catch(()=>{}),300)}
  function queueSync(){if(!user||busy)return;if(!navigator.onLine){setMessage('Offline · perubahan tersimpan di HP dan menunggu koneksi.','warning');return}clearTimeout(timer);timer=setTimeout(()=>syncNow().catch(error=>setMessage(`${error.message} Perubahan tetap tersimpan di HP dan akan dicoba lagi.`, 'error')),1200)}
  function renderUser(){
    const signedIn=!!user;
    if(el('accountSignedOut'))el('accountSignedOut').hidden=signedIn;
    if(el('accountSignedIn'))el('accountSignedIn').hidden=!signedIn;
    if(el('accountEmail'))el('accountEmail').textContent=user?.email||'';
    if(el('accountStatusLabel'))el('accountStatusLabel').textContent=signedIn?'Akun aktif':'Belum masuk';
    if(el('accountSyncNow'))el('accountSyncNow').disabled=!signedIn||busy;
    if(el('accountLogout'))el('accountLogout').disabled=!signedIn||busy;
    if(el('accountLogoutAll'))el('accountLogoutAll').disabled=!signedIn||busy;
    if(el('settingsAccountEmail'))el('settingsAccountEmail').textContent=signedIn?(user?.email||''):'Belum masuk akun';
    if(el('settingsAccountBadge')){
      el('settingsAccountBadge').textContent=signedIn?(!navigator.onLine?'Offline':busy?'Sinkron...':'Aktif'):'Lokal';
      el('settingsAccountBadge').dataset.state=signedIn?(!navigator.onLine?'offline':'active'):'guest';
    }
    if(el('settingsAccountSyncBtn'))el('settingsAccountSyncBtn').disabled=!signedIn||busy;
    if(el('settingsAiScreenBtn'))el('settingsAiScreenBtn').disabled=!signedIn||busy;
    if(el('settingsAiUsageBtn'))el('settingsAiUsageBtn').disabled=!signedIn;
    const trigger=el('accountOpenBtn');
    if(trigger){const state=!signedIn?'signed-out':!navigator.onLine?'offline':busy?'syncing':'signed-in';trigger.dataset.state=state;trigger.title=state==='offline'?'Offline · perubahan menunggu koneksi':signedIn?'Akun tersambung':'Akun dan sinkronisasi';trigger.setAttribute('aria-label',trigger.title)}
  }
  function setAccountFormMode(mode='login'){
    for(const [name,id] of Object.entries({login:'accountLoginForm',signup:'accountSignupForm',recover:'accountRecoverForm',reset:'accountResetForm'})){const form=el(id);if(form)form.hidden=name!==mode}
    if(el('accountFormLinks'))el('accountFormLinks').hidden=mode!=='login';
  }
  function hasLocalData(){return localTransactions().length>0||currentDocs().length>0}
  function snapshotMeaningful(snapshot){return !!(snapshot&&(snapshot.transactions?.length||snapshot.docs?.length))}
  async function switchLocalAccount(nextId){
    const previousId=localStorage.getItem(OWNER_KEY);
    if(previousId&&previousId!==nextId){await cacheAccount(previousId);const snapshot=await restoreAccount(nextId);setApply(true);try{
      for(const key of KEYS)localStorage.removeItem(key);
      localStorage.setItem(TX_KEY,'[]');
      localStorage.setItem(PENDING_DOCS,'{}');localStorage.setItem(PENDING_TX,'false');localStorage.setItem(PENDING_DELETED,'[]');localStorage.setItem(KNOWN_IDS,'[]');
      if(snapshot){for(const doc of snapshot.docs||[])localStorage.setItem(doc.key,JSON.stringify(doc.value));localStorage.setItem(TX_KEY,JSON.stringify(snapshot.transactions||[]));writeJson(PENDING_DOCS,snapshot.pendingDocs||{});writeJson(PENDING_TX,!!snapshot.pendingTransactions);writeJson(PENDING_DELETED,snapshot.deletedIds||[]);writeJson(KNOWN_IDS,snapshot.knownIds||[])}
    }finally{setApply(false);root.invalidateTxCache?.()}}
    localStorage.setItem(OWNER_KEY,nextId);
  }
  function rememberUser(value){user={id:value.id,email:value.email};writeJson(USER_KEY,user);renderUser()}
  function setOnboarding(remote){
    const box=el('accountOnboarding');if(!box)return false;
    const localHas=hasLocalData(),remoteHas=!!(remote.transactions?.length||remote.documents?.length||remote.deletedIds?.length||remote.deletedDocumentKeys?.length);
    if(localHas&&remoteHas){box.hidden=false;setMessage('Data sudah ada di HP dan akun. Pilih cara menyatukannya sebelum sinkronisasi pertama.','warning');root.openAccountModal?.();return true}
    box.hidden=true;return false;
  }
  function setNewUserOnboarding(remote){
    const box=el('accountNewUserOnboarding');if(!box)return false;
    const localTx=localTransactions();
    const remoteHas=!!(remote.transactions?.length||remote.documents?.length||remote.deletedIds?.length||remote.deletedDocumentKeys?.length);
    if(!remoteHas&&localTx.length>0){
      box.hidden=false;
      setMessage('Akun baru siap. Pilih untuk mulai dari nol atau simpan data saat ini.','warning');
      root.openAccountModal?.();
      return true;
    }
    box.hidden=true;return false;
  }
  function mergeById(local,remote){
    if(Array.isArray(local)&&Array.isArray(remote)){
      const result=new Map();
      for(const item of remote){const key=item&&typeof item==='object'?(item.id||item.code||item.name||JSON.stringify(item)):String(item);result.set(String(key),item)}
      for(const item of local){const key=item&&typeof item==='object'?(item.id||item.code||item.name||JSON.stringify(item)):String(item);if(!result.has(String(key)))result.set(String(key),item)}
      return [...result.values()];
    }
    if(local&&remote&&typeof local==='object'&&typeof remote==='object'&&!Array.isArray(local)&&!Array.isArray(remote)){
      const result={...remote};for(const key of Object.keys(local))result[key]=key in remote?mergeById(local[key],remote[key]):local[key];return result;
    }
    return local;
  }
  function applyRemote(remote,{merge=false,replace=false,preserveDocs=[]}={}){
    setApply(true);
    try{
    const local=localTransactions(), byId=new Map(local.map(item=>[String(item.id),item]));
    const deleted=new Set(remote.deletedIds||[]);
    const incoming=(remote.transactions||[]).map(row=>row.transaction).filter(Boolean);
    const pending=readJson(PENDING_DOCS,{});
    let transactions;
    if(merge){
      let overwritten=0;
      for(const item of incoming){
        const prior=byId.get(String(item.id));
        if(prior&&(String(prior.title)!==String(item.title)||Number(prior.amount)!==Number(item.amount)||String(prior.category)!==String(item.category)))overwritten++;
        if(!prior||(item.updatedAt&&(!prior.updatedAt||item.updatedAt>=prior.updatedAt)))byId.set(String(item.id),item);
      }
      window.__lastSyncOverwritten=overwritten;
      transactions=[...byId.values()].filter(item=>!deleted.has(String(item.id)));
    }
    if(!merge)transactions=incoming.filter(item=>!deleted.has(String(item.id)));
    const cloudDocs=new Map((remote.documents||[]).map(item=>[item.key,item.value]));
    const removedDocs=new Set(remote.deletedDocumentKeys||[]);
    for(const key of KEYS){if(preserveDocs.includes(key))continue;if(cloudDocs.has(key))localStorage.setItem(key,JSON.stringify(cloudDocs.get(key)));else if(removedDocs.has(key)||(replace&&!merge))localStorage.removeItem(key)}
    root.saveAruskasTransactions?.(transactions);
    if(!transactions.length)localStorage.setItem('aruskas_cleared','1');
    writeJson(KNOWN_IDS,[...new Set([...transactions.map(item=>String(item.id)),...(remote.transactions||[]).map(row=>String(row.id))])]);
    if(replace&&!merge){writeJson(PENDING_DELETED,[]);writeJson(PENDING_TX,false);writeJson(PENDING_DOCS,{})}
    }finally{setApply(false)}
    root.refreshAruskas?.();
    saveCacheSoon();
  }
  async function pushLocal(){
    const buildPayload=(allowedKeys)=>{
      const documents=[];const pending=readJson(PENDING_DOCS,{});
      for(const [key,updatedAt] of Object.entries(pending)){if(!allowedKeys.includes(key)||updatedAt===null)continue;const raw=localStorage.getItem(key);if(raw===null)continue;try{documents.push({key,value:JSON.parse(raw),updatedAt})}catch{}}
      return {transactions:readJson(PENDING_TX,false)?localTransactions():[],deletedIds:readJson(PENDING_DELETED,[]),documents,deletedDocumentKeys:Object.entries(pending).filter(([key,value])=>value===null&&allowedKeys.includes(key)).map(([key])=>key)};
    };
    try{
      return await serverCall('sync',{method:'POST',body:buildPayload(KEYS)});
    }catch(err){
      if(/tidak valid|jumlah data/i.test(String(err?.message||''))){
        return serverCall('sync',{method:'POST',body:buildPayload(CORE_KEYS)});
      }
      throw err;
    }
  }
  async function syncNow(){
    if(!user||busy||!navigator.onLine)return;
    let retry=false;
    busy=true;renderUser();setMessage('Menyinkronkan data…');
    try{
      const sentTransactions=localTransactions();
      const sentPendingTx=readJson(PENDING_TX,false);
      const sentDeleted=readJson(PENDING_DELETED,[]);
      const sentDocs=readJson(PENDING_DOCS,{});
      const hasPending=sentPendingTx||sentDeleted.length||Object.keys(sentDocs).length;
      const remote=hasPending?await pushLocal():await serverCall('sync');
      if(hasPending){
        if(sentPendingTx&&JSON.stringify(localTransactions())===JSON.stringify(sentTransactions))writeJson(PENDING_TX,false);
        const currentDeleted=new Set(readJson(PENDING_DELETED,[]));for(const id of sentDeleted)currentDeleted.delete(id);writeJson(PENDING_DELETED,[...currentDeleted]);
        const pending=readJson(PENDING_DOCS,{});for(const [key,value] of Object.entries(sentDocs))if(pending[key]===value)delete pending[key];writeJson(PENDING_DOCS,pending);
      }
      const preserveDocs=Object.keys(readJson(PENDING_DOCS,{}));
      const rejected=Array.isArray(remote?.rejected)?remote.rejected:[];
      applyRemote(remote,{merge:true,preserveDocs});
      retry=!!(readJson(PENDING_TX,false)||readJson(PENDING_DELETED,[]).length||Object.keys(readJson(PENDING_DOCS,{})).length);
      const count=(remote.transactions||[]).length;
      const overwritten=Number(window.__lastSyncOverwritten)||0;
      if(root.ReceiptStore)await syncReceipts().catch(()=>{});
      await syncFamilyLedger().catch(()=>{});
      await refreshAiStatus().catch(()=>{});
      if(rejected.length){
        setMessage(`Tersinkron, tetapi ${rejected.length} transaksi ditolak server: ${rejected[0].reason}. Transaksi lain tetap aman.`,'error');
      }else if(overwritten>0){
        setMessage(`Tersinkron · ${count.toLocaleString('id-ID')} transaksi · ${overwritten} di antaranya diperbarui dari perangkat lain.`,'warning');
      }else{
        setMessage(`Tersinkron · ${count.toLocaleString('id-ID')} transaksi · ${new Date().toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'})}`,'success');
      }
    }finally{busy=false;renderUser();if(retry)queueSync()}
  }
  function blobToBase64(blob){
    return new Promise((resolve,reject)=>{
      const r=new FileReader();
      r.onload=()=>resolve(String(r.result||'').split(',')[1]||'');
      r.onerror=()=>reject(r.error||new Error('Gagal membaca berkas.'));
      r.readAsDataURL(blob);
    });
  }
  async function uploadReceiptToServer(record){
    if(!user||!navigator.onLine||!record?.blob)return false;
    const imageBase64=await blobToBase64(record.blob);
    await serverCall('receipts',{method:'POST',body:{id:record.id,title:record.title||'Nota',fileName:record.fileName||'',mimeType:record.blob.type||record.mimeType||'image/jpeg',capturedAt:record.capturedAt||new Date().toISOString(),categoryNames:record.categoryNames||[],transactionIds:record.transactionIds||[],imageBase64}});
    return true;
  }
  async function queueReceiptUpload(record){
    if(!record?.id)return;
    try{
      if(await uploadReceiptToServer(record))return;
    }catch{}
    const pending=new Set(readJson(PENDING_RECEIPTS,[]));
    pending.add(String(record.id));
    writeJson(PENDING_RECEIPTS,[...pending]);
  }
  async function queueReceiptDelete(receiptId){
    if(!receiptId)return;
    const pendingUp=new Set(readJson(PENDING_RECEIPTS,[]));
    if(pendingUp.delete(String(receiptId)))writeJson(PENDING_RECEIPTS,[...pendingUp]);
    if(user&&navigator.onLine){
      try{await serverCall(`receipts/${encodeURIComponent(receiptId)}`,{method:'DELETE'});return}catch{}
    }
    const pendingDel=new Set(readJson(PENDING_RECEIPT_DELETES,[]));
    pendingDel.add(String(receiptId));
    writeJson(PENDING_RECEIPT_DELETES,[...pendingDel]);
  }
  async function syncReceipts(){
    if(!user||!navigator.onLine||!root.ReceiptStore)return;
    const delIds=readJson(PENDING_RECEIPT_DELETES,[]);
    if(delIds.length){
      const nextDel=[];
      for(const rid of delIds){
        try{await serverCall(`receipts/${encodeURIComponent(rid)}`,{method:'DELETE'})}
        catch{nextDel.push(rid)}
      }
      writeJson(PENDING_RECEIPT_DELETES,nextDel);
    }
    const upIds=readJson(PENDING_RECEIPTS,[]);
    if(upIds.length){
      const nextUp=[];
      for(const rid of upIds){
        try{
          const rec=await root.ReceiptStore.get(rid);
          if(rec?.blob)await uploadReceiptToServer(rec);
        }catch{nextUp.push(rid)}
      }
      writeJson(PENDING_RECEIPTS,nextUp);
    }
    const remote=await serverCall('receipts');
    const remoteList=Array.isArray(remote?.receipts)?remote.receipts:[];
    const localList=await root.ReceiptStore.list();
    const localById=new Map(localList.map(r=>[String(r.id),r]));
    // Upload local receipts that don't exist on server yet
    for(const loc of localList){
      if(!remoteList.some(r=>String(r.id)===String(loc.id))){
        try{await uploadReceiptToServer(loc)}catch{}
      }
    }
    // Download server receipts missing locally
    for(const r of remoteList){
      if(localById.has(String(r.id)))continue;
      try{
        const rToken=getApiToken();
        const res=await fetch(apiUrl(`receipts/${encodeURIComponent(r.id)}`),{credentials:API_BASE?'omit':'same-origin',headers:rToken?{Authorization:`Bearer ${rToken}`}:undefined,cache:'no-store'});
        if(!res.ok)continue;
        const blob=await res.blob();
        await root.ReceiptStore.put({id:r.id,blob,mimeType:r.mimeType||blob.type||'image/jpeg',fileName:r.fileName||'',title:r.title||'Nota',capturedAt:r.capturedAt||r.createdAt||new Date().toISOString(),categoryNames:r.categoryNames||[],transactionIds:r.transactionIds||[]});
      }catch{}
    }
  }
  async function refreshAiStatus(){
    if(!user||!navigator.onLine)return null;
    const data=await serverCall('ai-status');
    const elInfo=el('settingsAiLastRun');
    if(elInfo){
      if(data?.lastRun){
        const r=data.lastRun;
        const when=new Date(r.created_at).toLocaleString('id-ID',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
        elInfo.textContent=`Terakhir (${r.trigger_type==='nightly'?'Tengah Malam':'Manual'}): ${when} · ${r.checked_count} dicek, ${r.updated_count} dirapikan`;
      }else{
        elInfo.textContent='Jadwal otomatis tiap 00:30 WIB (jam hemat Non-Peak)';
      }
    }
    const usage=await serverCall('ai-usage?days=30').catch(()=>null);
    const elUsage=el('settingsAiUsageSummary');
    if(elUsage&&usage?.summary){
      const s=usage.summary, t=usage.today||{};
      const idr30=Number(s.cost_idr||0).toLocaleString('id-ID',{maximumFractionDigits:2});
      const idrToday=Number(t.cost_idr||0).toLocaleString('id-ID',{maximumFractionDigits:2});
      elUsage.textContent=`Hari ini: ${Number(t.total_tokens||0).toLocaleString('id-ID')} token (Rp ${idrToday}) · 30 hari: ${Number(s.total_tokens||0).toLocaleString('id-ID')} token (Rp ${idr30})`;
    }
    return data;
  }
  async function getAiUsage(days=30){
    if(!user)throw new Error('Silakan masuk akun untuk melihat pengeluaran AI.');
    return serverCall(`ai-usage?days=${Math.min(90,Math.max(1,Number(days)||30))}`);
  }
  async function aiSettingGet(){ return serverCall('ai-setting'); }
  async function aiSettingSave(provider){ return serverCall('ai-setting',{method:'POST',body:{provider}}); }
  async function callAi(body){
    if(!user)throw new Error('Silakan masuk akun untuk menggunakan fitur AI.');
    return serverCall('ai',{method:'POST',body});
  }
  async function runAiScreen(scope='suspects'){
    if(!user)throw new Error('Silakan masuk akun untuk memeriksa transaksi dengan AI.');
    const res=await serverCall('ai-screen',{method:'POST',body:{scope}});
    await syncNow();
    return res;
  }
  async function initialSync(){
    const remote=await serverCall('sync');
    if(setOnboarding(remote)){
      el('accountMergeLocal').onclick=async()=>{el('accountOnboarding').hidden=true;busy=true;renderUser();try{setApply(true);try{const cloud=new Map((remote.documents||[]).map(item=>[item.key,item.value]));for(const key of KEYS){const raw=localStorage.getItem(key);if(raw===null)continue;let local;try{local=JSON.parse(raw)}catch{continue}if(cloud.has(key))localStorage.setItem(key,JSON.stringify(mergeById(local,cloud.get(key))))}writeJson(PENDING_DOCS,Object.fromEntries(currentDocs().map(doc=>[doc.key,new Date().toISOString()])));writeJson(PENDING_TX,true)}finally{setApply(false)}const result=await pushLocal();applyRemote(result,{replace:true});markAccountReady(user.id);setMessage('Data perangkat dan akun sudah digabung.','success')}finally{busy=false;renderUser()}};
      el('accountUseCloud').onclick=()=>{el('accountOnboarding').hidden=true;applyRemote(remote,{replace:true});markAccountReady(user.id);setMessage('Data akun dimuat di perangkat ini.','success')};
      return;
    }
    if(setNewUserOnboarding(remote)){
      el('accountStartFresh').onclick=async()=>{
        el('accountNewUserOnboarding').hidden=true;
        busy=true;renderUser();
        try{
          setApply(true);
          try{
            root.saveAruskasTransactions?.([]);
            localStorage.setItem('aruskas_cleared','1');
            writeJson(PENDING_TX,false);
            writeJson(PENDING_DELETED,[]);
            writeJson(KNOWN_IDS,[]);
            writeJson(PENDING_DOCS,Object.fromEntries(KEYS.filter(key=>localStorage.getItem(key)!==null).map(key=>[key,new Date().toISOString()])));
          }finally{
            setApply(false);
          }
          const result=await pushLocal();
          applyRemote(result,{replace:true});
          markAccountReady(user.id);
          root.refreshAruskas?.();
          setMessage('Buku kas baru Anda siap dari nol.','success');
        }finally{
          busy=false;renderUser();
        }
      };
      el('accountKeepLocal').onclick=async()=>{
        el('accountNewUserOnboarding').hidden=true;
        busy=true;renderUser();
        try{
          writeJson(PENDING_DOCS,Object.fromEntries(KEYS.filter(key=>localStorage.getItem(key)!==null).map(key=>[key,new Date().toISOString()])));
          writeJson(PENDING_TX,true);
          const result=await pushLocal();
          applyRemote(result,{replace:true});
          markAccountReady(user.id);
          setMessage('Data saat ini berhasil disimpan ke akun Anda.','success');
        }finally{
          busy=false;renderUser();
        }
      };
      return;
    }
    if(remote.transactions?.length||remote.documents?.length||remote.deletedIds?.length){applyRemote(remote,{replace:true});await syncNow();markAccountReady(user.id);return}
    if(hasLocalData()){writeJson(PENDING_DOCS,Object.fromEntries(KEYS.filter(key=>localStorage.getItem(key)!==null).map(key=>[key,new Date().toISOString()])));writeJson(PENDING_TX,true);await syncNow();markAccountReady(user.id);return}
    applyRemote(remote);
    markAccountReady(user.id);
  }
  async function activateAccount(value){
    await switchLocalAccount(value.id);
    rememberUser(value);
    if(accountReady(value.id))await syncNow();else await initialSync();
    renderUser();
  }
  async function submitForm(form,route){
    const data=Object.fromEntries(new FormData(form).entries());
    busy=true;renderUser();
    try{
      const result=await serverCall(route,{method:'POST',body:data});
      setMessage(result.message||'Berhasil.','success');
      if(result.authenticated){busy=false;await activateAccount(result)}
      form.reset();
    }catch(error){setMessage(error.message,'error')}
    finally{busy=false;renderUser()}
  }
  async function start(){
    observeStorage();
    el('accountOpenBtn')?.addEventListener('click',()=>root.openAccountModal?.());
    el('accountModalClose')?.addEventListener('click',()=>root.closeAccountModal?.());
    el('accountModal')?.addEventListener('click',event=>{if(event.target===event.currentTarget)root.closeAccountModal?.()});
    el('accountLoginForm')?.addEventListener('submit',event=>{event.preventDefault();submitForm(event.currentTarget,'login')});
    el('accountSignupForm')?.addEventListener('submit',event=>{event.preventDefault();submitForm(event.currentTarget,'signup')});
    el('accountResendVerification')?.addEventListener('click',async()=>{const email=String(new FormData(el('accountSignupForm')).get('email')||'').trim();if(!email)return setMessage('Isi email akun terlebih dahulu.','warning');try{const result=await serverCall('resend-verification',{method:'POST',body:{email}});setMessage(result.message,'success')}catch(error){setMessage(error.message,'error')}});
    el('accountRecoverForm')?.addEventListener('submit',event=>{event.preventDefault();submitForm(event.currentTarget,'recover')});
    el('accountResetForm')?.addEventListener('submit',event=>{event.preventDefault();const token=new URL(location.href).searchParams.get('account_token');submitFormWithToken(event.currentTarget,'reset',{token})});
    el('accountShowSignup')?.addEventListener('click',()=>setAccountFormMode('signup'));
    el('accountShowRecover')?.addEventListener('click',()=>setAccountFormMode('recover'));
    el('accountModal')?.querySelectorAll('[data-account-view="login"]').forEach(button=>button.addEventListener('click',()=>setAccountFormMode('login')));
    el('accountSyncNow')?.addEventListener('click',()=>syncNow().catch(error=>setMessage(`${error.message} Perubahan tetap tersimpan di HP.`,'error')));
    el('accountLogout')?.addEventListener('click',()=>logout('logout'));
    el('accountLogoutAll')?.addEventListener('click',()=>logout('logout-all'));
    root.addEventListener('online',()=>{renderUser();if(user)syncNow().catch(()=>{})});
    root.addEventListener('offline',()=>{renderUser();if(user)setMessage('Offline · perubahan tersimpan di HP dan menunggu koneksi.','warning')});
    root.document.addEventListener('visibilitychange',()=>{if(root.document.visibilityState==='visible'&&user&&navigator.onLine)syncNow().catch(()=>{})});
    setInterval(()=>{if(user&&navigator.onLine)syncNow().catch(()=>{})},300000);
    const params=new URL(location.href).searchParams;
    const token=params.get('account_token'), action=params.get('account_action');
    if(token&&action==='verify_email'){
      try{const result=await serverCall('verify',{method:'POST',body:{token}});setMessage(result.message,'success')}catch(error){setMessage(error.message,'error')}
      params.delete('account_token');params.delete('account_action');history.replaceState({},'',`${location.pathname}${params.toString()?`?${params}`:''}${location.hash}`);
    }else if(token&&action==='reset_password'){
      setAccountFormMode('reset');
      root.openAccountModal?.();
    }
    renderUser();
    let serverAnswered=false;
    try{const check=await serverCall('check',{method:'POST',body:{}});serverAnswered=true;if(check.authenticated){await activateAccount(check);return}}
    catch(error){if(navigator.onLine)setMessage(error.message,'error')}
    if(serverAnswered){localStorage.removeItem(USER_KEY);setApiToken('');user=null;renderUser()}
    const cached=readJson(USER_KEY,null);
    if(cached&&localStorage.getItem(OWNER_KEY)===cached.id){user=cached;renderUser();setMessage('Offline · data tersimpan di HP dan menunggu koneksi untuk sinkron.','warning')}
  }
  async function submitFormWithToken(form,route,extra){const body={...Object.fromEntries(new FormData(form).entries()),...extra};busy=true;renderUser();try{const result=await serverCall(route,{method:'POST',body});setMessage(result.message,'success');form.reset();form.hidden=true;if(route==='reset')setAccountFormMode('login');const url=new URL(location.href);url.searchParams.delete('account_token');url.searchParams.delete('account_action');history.replaceState({},'',url.pathname+url.search+url.hash)}catch(error){setMessage(error.message,'error')}finally{busy=false;renderUser()}}
  async function logout(route){if(!user)return;busy=true;renderUser();try{await serverCall(route,{method:'POST',body:{}});user=null;setApiToken('');localStorage.removeItem(USER_KEY);if(el('accountOnboarding'))el('accountOnboarding').hidden=true;if(el('accountNewUserOnboarding'))el('accountNewUserOnboarding').hidden=true;setMessage('Keluar berhasil. Data yang sudah tersimpan di HP tetap tersedia di perangkat ini.','success')}catch(error){setMessage(error.message,'error')}finally{busy=false;renderUser()}}
  const FAMILY_CACHE_KEY='aruskas_family_ledger_cache_v1';
  const FAMILY_PREFS_KEY='aruskas_family_prefs_v1';
  function getFamilyLedgerCache(){return readJson(FAMILY_CACHE_KEY,null)}
  function saveFamilyLedgerCache(ledger){try{localStorage.setItem(FAMILY_CACHE_KEY,JSON.stringify(ledger||null))}catch{}}
  function applyFamilyResponse(res){
    if(!res||!res.ledger){saveFamilyLedgerCache(null);return null}
    saveFamilyLedgerCache(res.ledger);
    setApply(true);
    try{
      const local=localTransactions();
      const byId=new Map(local.map(item=>[String(item.id),item]));
      const deleted=new Set(res.deletedIds||[]);
      for(const row of (res.transactions||[])){
        const item=row?.transaction;
        if(!item||!item.id||deleted.has(String(item.id)))continue;
        const prior=byId.get(String(item.id));
        if(!prior||(item.updatedAt&&(!prior.updatedAt||item.updatedAt>=prior.updatedAt))){
          byId.set(String(item.id),item);
        }
      }
      const next=[...byId.values()].filter(item=>!(item.familyLedgerId===res.ledger.id&&deleted.has(String(item.id))));
      root.saveAruskasTransactions?.(next);
    }finally{setApply(false)}
    root.refreshAruskas?.();
    return res.ledger;
  }
  async function syncFamilyLedger(){
    if(!user||!navigator.onLine)return getFamilyLedgerCache();
    const cached=getFamilyLedgerCache();
    if(!cached){
      const res=await serverCall('family');
      return applyFamilyResponse(res);
    }
    const localFamilyTx=localTransactions().filter(t=>t.familyLedgerId===cached.id);
    const deleted=readJson(PENDING_DELETED,[]);
    const res=await serverCall('family',{method:'POST',body:{action:'sync',transactions:localFamilyTx,deletedIds:deleted}});
    return applyFamilyResponse(res);
  }
  async function getFamilyInfo(){
    if(!user)return null;
    const res=await serverCall('family');
    return applyFamilyResponse(res);
  }
  async function createFamilyLedger(name){
    if(!user)throw new Error('Silakan masuk akun terlebih dahulu.');
    const res=await serverCall('family',{method:'POST',body:{action:'create',name}});
    saveFamilyLedgerCache(res.ledger||null);
    root.refreshAruskas?.();
    return res.ledger;
  }
  async function joinFamilyLedger(inviteCode){
    if(!user)throw new Error('Silakan masuk akun terlebih dahulu.');
    const res=await serverCall('family',{method:'POST',body:{action:'join',inviteCode}});
    return applyFamilyResponse(res);
  }
  async function leaveFamilyLedger(){
    if(!user)throw new Error('Silakan masuk akun terlebih dahulu.');
    const cached=getFamilyLedgerCache();
    await serverCall('family',{method:'POST',body:{action:'leave'}});
    saveFamilyLedgerCache(null);
    if(cached?.id){
      setApply(true);
      try{
        const kept=localTransactions().filter(t=>!(t.familyLedgerId===cached.id&&t.familyAuthorEmail&&t.familyAuthorEmail!==user.email));
        kept.forEach(t=>{if(t.familyLedgerId===cached.id)delete t.familyLedgerId});
        root.saveAruskasTransactions?.(kept);
      }finally{setApply(false)}
    }
    root.refreshAruskas?.();
    return null;
  }
  async function getIngestTokenStatus(){
    if(!user)return {active:false};
    return serverCall('ingest-token');
  }
  async function createIngestToken(){
    if(!user)throw new Error('Silakan masuk akun terlebih dahulu.');
    return serverCall('ingest-token',{method:'POST',body:{}});
  }
  async function revokeIngestToken(){
    if(!user)throw new Error('Silakan masuk akun terlebih dahulu.');
    return serverCall('ingest-token',{method:'DELETE'});
  }
  function storageDataChanged(){if(user){queueSync();saveCacheSoon()}}
  root.AccountSync={start,transactionsChanged:noteTransactionChanges,storageDataChanged,syncNow,uploadReceipt:queueReceiptUpload,deleteReceipt:queueReceiptDelete,callAi,runAiScreen,refreshAiStatus,aiSettingGet,aiSettingSave,getAiUsage,syncFamilyLedger,getFamilyInfo,getCachedFamily:getFamilyLedgerCache,createFamilyLedger,joinFamilyLedger,leaveFamilyLedger,getIngestTokenStatus,createIngestToken,revokeIngestToken,isSignedIn:()=>!!user,currentUser:()=>user};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>start().catch(error=>setMessage(error.message,'error')),{once:true});else start().catch(error=>setMessage(error.message,'error'));
})(window);
