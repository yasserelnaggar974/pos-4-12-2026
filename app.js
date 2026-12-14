/* app.js — UI behavior. Data access goes through DB (db.js) only. */
const titles = {
  sell: 'بيع', search: 'بحث', add: 'إدخال صنف', stock: 'عرض المخزون',
  invoice: 'طباعة الفاتورة', settings: 'الإعدادات'
};
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------- navigation ---------- */
function show(v) {
  $$('.view').forEach(e => e.classList.toggle('active', e.id === 'view-' + v));
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  $('#viewTitle').textContent = titles[v];
  const focus = { sell: '#barcodeInput', add: '#newBarcode', search: '#searchInput', settings: '#setPharm' }[v];
  if (focus) $(focus).focus();
  if (v === 'stock') renderStock();
  if (v === 'invoice') invoiceLoad = loadInvoiceList();
  if (v === 'settings') refreshDataCard();
}
$$('[data-view]').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.id);
  toast.id = setTimeout(() => t.classList.remove('on'), 2400);
}

/* ---------- clock ---------- */
const fmt = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });
function tick() {
  const n = fmt.format(new Date());
  $('#clock').textContent = n;
}

/* ---------- settings: pharmacy + branch ---------- */
const fields = {
  pharmacy_name: '#setPharm', branch_name: '#setBranch', branch_code: '#setBranchCode',
  phone: '#setPhone', address: '#setAddress', cashier: '#setCashier'
};

function applySettings(s) {
  const pharm = s.pharmacy_name || 'Pharma cash';
  $('#brandPharm').textContent = s.pharmacy_name || 'بيع ومتابعة المخزون';
  $('#brandBranch').textContent = s.branch_name ? 'الفرع: ' + s.branch_name : '';
  $('#invPharm').textContent = pharm;
  $('#invBranch').textContent = [s.branch_name && (/^فرع/.test(s.branch_name) ? s.branch_name : 'فرع ' + s.branch_name), s.phone, s.address].filter(Boolean).join(' — ');
  $('#cashierName').textContent = s.cashier || 'المستخدم';
  document.title = (s.pharmacy_name ? s.pharmacy_name + ' | ' : '') + 'Pharma cash';
}

async function loadSettings() {
  const s = await DB.getSettings();
  for (const [key, sel] of Object.entries(fields)) $(sel).value = s[key] || '';
  applySettings(s);
  return s;
}

$('#saveSettings').addEventListener('click', async () => {
  const patch = {};
  for (const [key, sel] of Object.entries(fields)) patch[key] = $(sel).value.trim();
  if (!patch.pharmacy_name || !patch.branch_name) { toast('من فضلك أدخل اسم الصيدلية واسم الفرع'); return; }
  const saved = await DB.saveSettings(patch);
  if (!saved) { toast('تعذّر الحفظ على هذا الجهاز'); return; }
  applySettings(saved);
  schedulePersist();
  toast('تم حفظ الإعدادات');
  show('sell');
});

/* ================================================================
   Persistence: localStorage mirror + folder snapshot
   ================================================================ */

const FSA = ('showDirectoryPicker' in window);

/* File System Access handle stored in IndexedDB via DB.getDirHandle/setDirHandle */
let dirHandleCache = null;

async function getDirHandle() {
  if (dirHandleCache) return dirHandleCache;
  try { dirHandleCache = await DB.getDirHandle(); } catch (_) { dirHandleCache = null; }
  return dirHandleCache;
}

async function verifyDirPermission(handle, { request = false } = {}) {
  if (!handle) return 'no-handle';
  if (!handle.queryPermission) return 'granted';
  const opts = { mode: 'readwrite' };
  let st = await handle.queryPermission(opts);
  if (st === 'prompt' && request && handle.requestPermission) {
    st = await handle.requestPermission(opts);
  }
  return st;      // 'granted' | 'prompt' | 'denied'
}

/* Debounced persist: called after any change that should hit the mirror and/or folder. */
let persistTimer = null;
function schedulePersist(delay = 1200) {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistNow().catch(() => {}); }, delay);
}

async function persistNow() {
  // 1) localStorage mirror (small, fast, always safe)
  const m = await DB.mirrorToLS();
  if (!m.ok && m.reason === 'OVERSIZE' && !persistNow._warned) {
    persistNow._warned = true;
    toast('⚠️ النسخة المحلية ممتلئة — استخدم «حفظ نسخة الآن» في الإعدادات');
  }

  // 2) folder snapshot (if linked + permission granted)
  if (FSA) {
    const handle = await getDirHandle();
    if (handle) {
      const perm = await verifyDirPermission(handle, { request: false });
      if (perm === 'granted') {
        try {
          await DB.writeSnapshotToDir(handle);
          lastFolderSaveAt = new Date();
        } catch (e) {
          console.warn('snapshot write failed', e);
        }
      }
    }
  }
}

let lastFolderSaveAt = null;

/* ---------- Settings: data card ---------- */
function fmtSaved(date) {
  if (!date) return '—';
  return fmt.format(date instanceof Date ? date : new Date(date));
}

async function refreshDataCard() {
  // Status rows
  const handle = FSA ? await getDirHandle() : null;
  const folderState = $('#dataFolderState');
  const lastSaved   = $('#dataLastSaved');
  const mirrorInfo  = $('#dataMirrorInfo');
  const noFSA       = $('#dataNoFSA');
  const linkBtn     = $('#btnLinkFolder');
  const unlinkBtn   = $('#btnUnlinkFolder');

    if (!FSA) {
    noFSA.hidden = false;
    linkBtn.hidden = true;
    const isBrave = !!(navigator.brave && navigator.brave.isBrave);
    folderState.textContent = isBrave
      ? 'Brave يحجب هذه الميزة — استخدم Microsoft Edge أو زر «حفظ نسخة الآن»'
      : 'غير مدعوم في هذا المتصفح — استخدم زر «حفظ نسخة الآن»';
    folderState.className = 'data-value warn';
  } else if (!handle) {
    noFSA.hidden = true;
    linkBtn.hidden = false;
    unlinkBtn.hidden = true;
    folderState.textContent = 'غير مرتبط';
    folderState.className = 'data-value warn';
  } else {
    const perm = await verifyDirPermission(handle, { request: false });
    noFSA.hidden = true;
    linkBtn.hidden = false;
    unlinkBtn.hidden = false;
    if (perm === 'granted') {
      folderState.textContent = 'مرتبط بمجلد: ' + (handle.name || '(folder)');
      folderState.className = 'data-value ok';
    } else if (perm === 'prompt') {
      folderState.textContent = '⚠️ يحتاج إذنًا — انقر «حفظ نسخة الآن» لمنح الإذن';
      folderState.className = 'data-value warn';
    } else {
      folderState.textContent = '⛔ الإذن مرفوض — أعد الربط';
      folderState.className = 'data-value bad';
    }
  }

  lastSaved.textContent = fmtSaved(lastFolderSaveAt);

  // Mirror summary
  const sum = DB.mirrorSummary();
  if (sum) {
    const kb = (sum.bytes / 1024).toFixed(1);
    mirrorInfo.textContent = sum.item_count + ' صنف · ' + kb + ' ك.ب · ' + fmtSaved(sum.saved_at);
  } else {
    mirrorInfo.textContent = 'لا توجد نسخة محلية بعد';
  }
}

$('#btnSaveNow').addEventListener('click', async () => {
  // Try folder first; if no handle, ask to pick one; if unsupported, download.
  if (!FSA) {
    await downloadSnapshotZip();
    return;
  }
  let handle = await getDirHandle();
  if (!handle) {
    try {
      handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'pharma-cash-data' });
    } catch (e) { return; }
    await DB.setDirHandle(handle);
    dirHandleCache = handle;
  } else {
    const perm = await verifyDirPermission(handle, { request: true });
    if (perm !== 'granted') { toast('لم يُمنح الإذن للوصول إلى المجلد'); return; }
  }
  try {
    await DB.writeSnapshotToDir(handle);
    lastFolderSaveAt = new Date();
    await DB.mirrorToLS();
    await refreshDataCard();
    toast('✅ تم حفظ ستة ملفات في المجلد');
  } catch (e) {
    console.error(e);
    toast('تعذّر الحفظ في المجلد');
  }
});

$('#btnLinkFolder').addEventListener('click', async () => {
  if (!FSA) return;
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'pharma-cash-data' });
    await DB.setDirHandle(handle);
    dirHandleCache = handle;
    const info = await DB.writeSnapshotToDir(handle);
    lastFolderSaveAt = new Date();
    await refreshDataCard();
    toast('✅ تم الربط بمجلد «' + (info.folder || handle.name || '') + '» — سيُحفظ تلقائيًا بعد كل تغيير');
  } catch (e) {
    if (e.name !== 'AbortError') toast('تعذّر ربط المجلد');
  }
});

$('#btnUnlinkFolder').addEventListener('click', async () => {
  if (!confirm('إلغاء ربط المجلد؟ سيتم إيقاف الحفظ التلقائي في الملفات.')) return;
  await DB.clearDirHandle();
  dirHandleCache = null;
  lastFolderSaveAt = null;
  await refreshDataCard();
  toast('تم إلغاء الربط');
});

$('#btnQuickRestore').addEventListener('click', async () => {
  if (!DB.hasMirror()) { toast('لا توجد نسخة محلية للاستعادة'); return; }
  if (!confirm('استعادة البيانات الأساسية من النسخة المحلية؟ سيتم استبدال الإعدادات والأصناف الحالية.')) return;
  try {
    await DB.restoreFromLS();
    const s = await loadSettings();
    applySettings(s);
    await refreshDrugStatus();
    await renderStock();
    await renderCart();
    onPayTypeChange();
    await refreshDataCard();
    toast('✅ تمت الاستعادة السريعة');
  } catch (e) {
    console.error(e);
    toast('تعذّرت الاستعادة السريعة: ' + e.message);
  }
});

/* Full restore: user picks a folder, we read the six files and call DB.restoreFromSnapshot */
$('#restoreFilesInput').addEventListener('change', async e => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (!files.length) return;
  try {
    const byName = new Map();
    for (const f of files) byName.set(f.name.replace(/^.*\//, ''), f);

    const readJSON = async (name) => {
      const f = byName.get(name);
      if (!f) return null;
      return JSON.parse(await f.text());
    };

    const meta      = await readJSON('meta.json');
    const inventory = await readJSON('inventory.json');
    if (!meta || !inventory) { toast('المجلد لا يحتوي على meta.json و inventory.json'); return; }
    const six = {
      meta, inventory,
      sales_cash:      await readJSON('sales-cash.json'),
      sales_credit:    await readJSON('sales-credit.json'),
      sales_insurance: await readJSON('sales-insurance.json'),
      sales_card:      await readJSON('sales-card.json'),
      compounds:       (await readJSON('compounds.json') || {}).compounds || []
    };

    if (!confirm('استعادة كاملة من هذه الملفات؟ سيتم استبدال البيانات الحالية.')) return;

    await DB.restoreFromSnapshot(six, { mode: 'replace' });
    const s = await loadSettings();
    applySettings(s);
    await refreshDrugStatus();
    await renderStock();
    await renderCart();
    onPayTypeChange();
    await refreshDataCard();
    toast('✅ تمت الاستعادة الكاملة');
  } catch (err) {
    console.error(err);
    toast('تعذّرت الاستعادة: ' + err.message);
  }
});

/* Fallback: one JSON download containing everything (six virtual files) for browsers without FSA */
async function downloadSnapshotZip() {
  const snap = await DB.buildSnapshot();
  const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'pharma-cash-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast('تم تنزيل نسخة واحدة تحتوي على كل البيانات');
}

/* ---------- drug catalog import ---------- */
function parseCSV(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  const head = rows.shift().map(h => h.replace(/^\uFEFF/, '').trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] == null ? '' : r[i]])));
}

function setDrugUI(msg, pct) {
  $('#drugStatus').textContent = msg;
  if (pct != null) $('#drugBar').style.width = pct + '%';
}

async function refreshDrugStatus() {
  const n = await DB.drugCount();
  const meta = await DB.getCatalogMeta();
  if (n) {
    const when = meta && meta.loaded_at ? ' — آخر تحميل: ' + fmt.format(new Date(meta.loaded_at)) : '';
    setDrugUI('القاعدة محمّلة على هذا الجهاز: ' + n.toLocaleString('ar-EG') + ' دواء' + when, 100);
  } else {
    setDrugUI('لم يتم التحميل بعد.', 0);
  }
  return n;
}

async function importFromText(text) {
  const t = text.trim();
  let rows = t[0] === '[' || t[0] === '{' ? JSON.parse(t) : parseCSV(t);
  if (!Array.isArray(rows)) rows = rows.drugs || rows.data || [];
  rows = rows.filter(r => r.commercial_name_en || r.commercial_name_ar)
             .map(r => ({ ...r, price_egp: parseFloat(r.price_egp) || null }));
  if (!rows.length) { setDrugUI('الملف لا يحتوي على بيانات أدوية صالحة.', 0); return; }
  setDrugUI('جارٍ الحفظ على الجهاز…', 0);
  await DB.importDrugs(rows, (d, total) => setDrugUI('جارٍ الحفظ: ' + d.toLocaleString('ar-EG') + ' / ' + total.toLocaleString('ar-EG'), Math.round(d / total * 100)));
  await DB.setCatalogMeta({ hash: DB.catalogHash(text), count: rows.length, loaded_at: new Date().toISOString() });
  await refreshDrugStatus();
  toast('تم تحميل قاعدة الأدوية');
  return rows.length;
}

/* Detect a file:// context — the browser blocks fetch() of local files there. */
const IS_FILE_PROTOCOL = location.protocol === 'file:';

/* Load catalog from ROOT directory. Called on startup when empty, and from the Settings button.
   On file:// we cannot fetch() — instead we quietly trigger the existing file picker. */
async function loadCatalogFromRoot({ silent = false, triggerPickerOnFile = true } = {}) {
  if (IS_FILE_PROTOCOL) {
    if (triggerPickerOnFile) {
      setDrugUI('المتصفح يمنع قراءة الملفات تلقائيًا من file:// — اختر الملف يدويًا من الزر المجاور.', 0);
      if (!silent) toast('ℹ️ اختر ملف egyptian-drugs.json يدويًا');
      // give the user a beat to read the message, then open the picker
      setTimeout(() => $('#drugFile').click(), 400);
    } else {
      setDrugUI('المتصفح يمنع قراءة الملفات تلقائيًا من file:// — اختر الملف يدويًا من الزر المجاور.', 0);
    }
    return false;
  }
  try {
    setDrugUI('جارٍ تنزيل الملف من المجلد الرئيسي…', 5);
    const r = await fetch('egyptian-drugs.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    await importFromText(text);
    return true;
  } catch (e) {
    console.error(e);
    setDrugUI('ملف قاعدة الأدوية (egyptian-drugs.json) غير موجود في المجلد الرئيسي.', 0);
    if (!silent) toast('⚠️ ملف قاعدة الأدوية (egyptian-drugs.json) غير موجود في المجلد الرئيسي');
    return false;
  }
}

$('#loadDrugs').addEventListener('click', () => loadCatalogFromRoot());
$('#drugFile').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  try { await importFromText(await f.text()); }
  catch (err) { console.error(err); setDrugUI('تعذّرت قراءة الملف: ' + err.message, 0); }
});

/* Startup catalog check with hash detection.
   On file:// we cannot fetch() — we still trigger the picker if the catalog is empty,
   but we skip the hash check entirely (it needs to download the file). */
async function checkCatalogOnStartup() {
  const count = await DB.drugCount();
  if (count === 0) {
    await loadCatalogFromRoot({ silent: true });
    return;
  }
  if (IS_FILE_PROTOCOL) return;                     // no fetch() possible, and hash check needs it
  try {
    const r = await fetch('egyptian-drugs.json', { cache: 'no-store' });
    if (!r.ok) return;
    const text = await r.text();
    const h = DB.catalogHash(text);
    const meta = await DB.getCatalogMeta();
    if (!meta || meta.hash !== h) {
      if (confirm('تم العثور على إصدار جديد من قاعدة الأدوية (egyptian-drugs.json). تحديث الآن؟')) {
        await importFromText(text);
      } else if (meta) {
        await DB.setCatalogMeta({ ...meta, hash: h });
      }
    }
  } catch (_) { /* offline or file missing — fine */ }
}

/* ---------- search: own items + drug catalog ---------- */
const TYPE_AR = { medicine: 'دواء', cosmetic: 'تجميل', baby: 'أطفال', supply: 'مستلزمات', compound: 'تركيبة' };
const STATUS = { ok: ['ok', 'متوفر'], low: ['warn', 'كمية قليلة'], expiring: ['bad', 'قارب الانتهاء'], expired: ['bad', 'منتهي'], out: ['bad', 'نفد'] };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null ? '—' : Number(n).toFixed(2));
let scope = 'all', seq = 0, timer, drugsById = new Map(), itemsById = new Map();
const emptyRow = (msg, cols = 5) => '<tr><td colspan="' + cols + '" class="hint">' + msg + '</td></tr>';

async function runSearch() {
  const q = $('#searchInput').value.trim();
  const mine = ++seq;
  const body = $('#searchBody');
  if (!q) { body.innerHTML = emptyRow('اكتب اسم الدواء أو المادة الفعالة أو الباركود للبحث.'); return; }

  let items = [], drugs = [];
  if (scope !== 'drugs') {
    const stock = await DB.getStock();
    const words = DB.norm(q).split(' ');
    items = stock.filter(i => words.every(w => i.name_key.includes(w)));
    if (/^\d{6,}$/.test(q)) {
      const hit = await DB.findByBarcode(q);
      if (hit && !items.some(i => i.id === hit.id)) { const s = stock.find(i => i.id === hit.id); if (s) items.unshift(s); }
    }
    items = items.slice(0, 30);
  }
  if (scope !== 'items') drugs = await DB.searchDrugs(q, 30);
  if (mine !== seq) return;

  drugsById = new Map(drugs.map(d => [String(d.id), d]));
  itemsById = new Map(items.map(i => [i.id, i]));
  let html = items.map(i => {
    const [cls, label] = STATUS[i.status];
    return '<tr><td>' + (TYPE_AR[i.type] || '') + '</td><td>' + esc(i.name_ar || i.name_en) +
      '</td><td class="num">' + money(i.price_now) + '</td><td>' + i.qty + ' <span class="badge ' + cls + '">' + label + '</span></td><td>' + (i.qty > 0 ? '<button class="btn small primary" data-cart="' + i.id + '">للسلة</button>' : '') + '</td></tr>';
  }).join('');
  html += drugs.map(d =>
    '<tr><td class="tag">كتالوج</td><td>' + esc(d.name_ar || d.name_en) +
    '<span class="sub">' + esc([d.name_en, d.scientific, d.manufacturer].filter(Boolean).join(' · ')) + '</span></td>' +
    '<td class="num">' + money(d.price) + '</td><td>—</td>' +
    '<td><button class="btn small primary" data-drug="' + d.id + '">أضف لأصنافي</button></td></tr>').join('');

  if (!html) {
    const n = scope !== 'items' ? await DB.drugCount() : 1;
    html = emptyRow(n ? 'لا توجد نتائج.' : 'قاعدة الأدوية غير محمّلة. حمّلها من شاشة الإعدادات.');
  }
  body.innerHTML = html;
}
const searchSoon = () => { clearTimeout(timer); timer = setTimeout(runSearch, 200); };
$('#searchInput').addEventListener('input', searchSoon);
$('#searchInput').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
$('#view-search .code-row .btn').addEventListener('click', runSearch);
$$('.chip').forEach(c => c.addEventListener('click', () => {
  $$('.chip').forEach(x => x.classList.toggle('on', x === c));
  scope = c.dataset.scope; runSearch();
}));

$('#searchBody').addEventListener('click', e => {
  const b = e.target.closest('[data-drug]');
  const d = b && drugsById.get(b.dataset.drug);
  if (d) pickDrug(d, true);
});

/* ---------- add item: save, barcode lookup, suggestions ---------- */
const AR = /[\u0600-\u06FF]/;
let existingItem = null, pendingDrug = null, suggestMap = new Map(), sugSeq = 0, sugTimer;

function clearItemMode() {
  existingItem = null; pendingDrug = null;
  $('#itemName').readOnly = false; $('#itemType').disabled = false;
  $('#itemMode').hidden = true; $('#itemSuggest').hidden = true;
}
function useExisting(it) {
  clearItemMode();
  existingItem = it;
  $('#itemName').value = it.name_ar || it.name_en; $('#itemName').readOnly = true;
  $('#itemPrice').value = it.sell_price || '';
  if ([...$('#itemType').options].some(o => o.value === it.type)) $('#itemType').value = it.type;
  $('#itemType').disabled = true;
  const m = $('#itemMode');
  m.hidden = false;
  m.innerHTML = 'صنف مسجّل بالفعل (المتاح الآن: ' + (it.qty == null ? 0 : it.qty) + '). أدخل الكمية وتاريخ الصلاحية لإضافة دفعة جديدة. <button type="button" class="link" id="itemModeClear">إلغاء</button>';
  $('#itemSuggest').hidden = true;
}
function pickDrug(d, goAdd) {
  clearItemMode();
  pendingDrug = d;
  $('#itemName').value = d.name_ar || d.name_en;
  $('#itemPrice').value = d.price || '';
  $('#itemType').value = 'medicine';
  if (goAdd) { show('add'); toast('تم نقل بيانات الدواء. أكمل الباركود والكمية والصلاحية.'); }
  else $('#itemCost').focus();
}
$('#itemMode').addEventListener('click', e => {
  if (e.target.id === 'itemModeClear') { clearItemMode(); $('#itemName').value = ''; $('#itemPrice').value = ''; $('#itemName').focus(); }
});
$('#itemForm').addEventListener('reset', () => { clearItemMode(); $('#newBarcode').value = ''; });

$('#newBarcode').addEventListener('keydown', async e => {
  if (e.key !== 'Enter') return;
  const code = e.target.value.trim();
  if (!code) return;
  e.preventDefault();
  const it = await DB.findByBarcode(code);
  if (it) {
    const st = (await DB.getStock()).find(x => x.id === it.id);
    useExisting(st || it);
    toast('الصنف موجود: ' + (it.name_ar || it.name_en));
    $('#itemQty').focus();
  } else {
    toast('باركود جديد. ابحث بالاسم أو أدخل بيانات الصنف.');
    $('#itemName').focus();
  }
});

async function showSuggest() {
  const q = $('#itemName').value.trim(), box = $('#itemSuggest'), mine = ++sugSeq;
  if (q.length < 2 || existingItem) { box.hidden = true; return; }
  const [stock, drugs] = await Promise.all([DB.getStock(), DB.searchDrugs(q, 6)]);
  if (mine !== sugSeq) return;
  const words = DB.norm(q).split(' ');
  const items = stock.filter(i => words.every(w => i.name_key.includes(w))).slice(0, 4);
  suggestMap = new Map();
  let html = '';
  items.forEach(i => { suggestMap.set('i' + i.id, { it: i }); html += '<button type="button" class="sug" data-k="i' + i.id + '">' + esc(i.name_ar || i.name_en) + '<span class="sub">أصنافي · المتاح ' + i.qty + '</span></button>'; });
  drugs.forEach(d => { suggestMap.set('d' + d.id, { d }); html += '<button type="button" class="sug" data-k="d' + d.id + '">' + esc(d.name_ar || d.name_en) + '<span class="sub">' + esc([d.name_en, d.scientific, d.manufacturer].filter(Boolean).join(' · ')) + '</span></button>'; });
  box.innerHTML = html; box.hidden = !html;
}
$('#itemName').addEventListener('input', () => { pendingDrug = null; clearTimeout(sugTimer); sugTimer = setTimeout(showSuggest, 200); });
$('#itemSuggest').addEventListener('click', e => {
  const b = e.target.closest('[data-k]'), s = b && suggestMap.get(b.dataset.k);
  if (!s) return;
  if (s.it) { useExisting(s.it); $('#itemQty').focus(); } else pickDrug(s.d, false);
});

async function saveItem() {
  const code = $('#newBarcode').value.trim();
  const qty = Number($('#itemQty').value) || 0, cost = Number($('#itemCost').value) || 0;
  const exp = $('#itemExp').value.trim(), price = Number($('#itemPrice').value);
  const type = $('#itemType').value, typed = $('#itemName').value.trim();
  let item = existingItem;

  if (!item && !typed) { toast('اكتب اسم الصنف'); return; }
  if (!(price > 0)) { toast('اكتب سعر البيع'); return; }
  if (qty > 0) {
    if ((item ? item.type : type) === 'medicine' && !exp) { toast('تاريخ الصلاحية مطلوب للأدوية'); return; }
    if (exp && !/^\d{4}-\d{2}(-\d{2})?$/.test(exp)) { toast('اكتب الصلاحية بصيغة 2027-04'); return; }
  }
  try {
    if (!item) {
      const d = pendingDrug && typed === (pendingDrug.name_ar || pendingDrug.name_en) ? pendingDrug : null;
      const data = d ? { name_ar: d.name_ar, name_en: d.name_en, scientific: d.scientific, manufacturer: d.manufacturer, drug_id: d.id }
                     : (AR.test(typed) ? { name_ar: typed } : { name_en: typed });
      const key = DB.norm((data.name_ar || '') + ' ' + (data.name_en || '') + ' ' + (data.scientific || ''));
      const dup = (await DB.getStock()).find(i => i.name_key === key);
      if (dup) { useExisting(dup); toast('الصنف مسجّل بالفعل. أضف له كمية بدل تكراره.'); return; }
      item = await DB.addItem({ type, sell_price: price, barcode: code || undefined, ...data });
    } else {
      if (price !== item.sell_price) await DB.updateItem(item.id, { sell_price: price });
      if (code) await DB.linkBarcode(code, item.id);
    }
    if (qty > 0) await DB.receiveStock({ item_id: item.id, qty, expiry: exp, cost_price: cost });
    toast('تم الحفظ' + (qty > 0 ? ': أُضيف ' + qty + ' للمخزون' : ''));
    $('#itemForm').reset();
    $('#newBarcode').focus();
    schedulePersist();
  } catch (err) {
    console.error(err);
    toast(err.message === 'BARCODE_TAKEN' ? 'هذا الباركود مسجّل لصنف آخر' : 'تعذّر الحفظ: ' + err.message);
  }
}
$('#itemForm').addEventListener('submit', e => { e.preventDefault(); saveItem(); });

/* ---------- stock screen ---------- */
const ORDER = { expired: 0, out: 1, low: 2, expiring: 3, ok: 4 };
const itemName = i => i.name_ar || i.name_en;
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
let stockCache = [];
let expanded = new Set();

async function renderStock() {
  stockCache = (await DB.getStock()).sort((a, b) => ORDER[a.status] - ORDER[b.status] || itemName(a).localeCompare(itemName(b), 'ar'));
  const st = stockCache;
  $('#statCount').textContent = st.length.toLocaleString('ar-EG');
  $('#statLow').textContent = st.filter(i => i.status === 'low' || i.status === 'out').length.toLocaleString('ar-EG');
  $('#statExp').textContent = st.filter(i => i.status === 'expiring' || i.status === 'expired').length.toLocaleString('ar-EG');
  $('#statValue').innerHTML = Math.round(st.reduce((a, i) => a + i.value, 0)).toLocaleString('ar-EG') + ' <small>ج.م</small>';
  await paintStock();
}

function shipRowHtml(item, batches) {
  if (!batches.length) {
    return '<tr class="ship-subrow"><td colspan="7" class="hint">لا توجد دفعات بها كمية.</td></tr>';
  }
  const rows = batches.map(b => {
    const exp = b.expiry || '—';
    const expBadge = b.expired ? ' <span class="badge bad">منتهي</span>' : '';
    const price = b.sell_price != null ? money(b.sell_price)
      : money(item.sell_price) + ' <span class="tag">(افتراضي)</span>';
    return (
      '<tr>' +
        '<td>' + esc(exp) + expBadge + '</td>' +
        '<td class="num">' + b.qty + '</td>' +
        '<td class="num">' + price + '</td>' +
      '</tr>'
    );
  }).join('');
  return (
    '<tr class="ship-subrow"><td colspan="7">' +
      '<table class="ship-table"><thead><tr>' +
        '<th>الصلاحية</th><th>الكمية</th><th>سعر البيع للوحدة</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>' +
    '</td></tr>'
  );
}

async function paintStock() {
  const words = DB.norm($('#stockFilter').value).split(' ').filter(Boolean);
  const rows = stockCache.filter(i =>
    !words.length || words.every(w =>
      i.name_key.includes(w) || (i.barcode || '').includes(w)
    )
  );

  if (!rows.length) {
    $('#stockBody').innerHTML = emptyRow(
      stockCache.length ? 'لا توجد نتائج.' : 'لا توجد أصناف بعد. أضف أول صنف من شاشة إدخال صنف.',
      7
    );
    return;
  }

  const batchMap = new Map();
  await Promise.all(rows.map(async i => {
    batchMap.set(i.id, await DB.getBatches(i.id));
  }));

  const html = rows.map(i => {
    const [cls, label] = STATUS[i.status];
    const isOpen = expanded.has(i.id);
    const batches = batchMap.get(i.id) || [];
    const nameSub = i.name_en ? '<span class="sub-name-en">' + esc(i.name_en) + '</span>' : '';
    return (
      '<tr>' +
        '<td><button class="expander" data-exp="' + i.id + '" aria-label="عرض الدفعات">' +
          (isOpen ? '▾' : '▸') + '</button></td>' +
        '<td class="num">' + esc(i.barcode || '—') + '</td>' +
        '<td>' + esc(i.name_ar || i.name_en) + nameSub + '</td>' +
        '<td>' + i.qty +
          (i.expired_qty ? ' <span class="tag">(+' + i.expired_qty + ' منتهي)</span>' : '') + '</td>' +
        '<td>' + esc(i.next_expiry || '—') + '</td>' +
        '<td><span class="badge ' + cls + '">' + label + '</span></td>' +
        '<td><button class="btn small ghost" data-edit="' + i.id + '">تعديل</button></td>' +
      '</tr>' +
      (isOpen ? shipRowHtml(i, batches) : '')
    );
  }).join('');

  $('#stockBody').innerHTML = html;
}

$('#stockFilter').addEventListener('input', paintStock);
$('#stockBody').addEventListener('click', async e => {
  const x = e.target.closest('[data-exp]');
  if (x) {
    const id = x.dataset.exp;
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    await paintStock();
    return;
  }
  const b = e.target.closest('[data-edit]');
  if (b) openEdit(b.dataset.edit);
});

/* ---------- sell screen: cart ---------- */
let payType = 'نقدي', cart = [], lastSaleId = null, invoiceLoad = null;
let sellHits = [], sellHi = -1, sellSeq = 0, sellTimer;
let insCardPhotoData = null;

/* ---------- accounting type (inline on sell screen) ---------- */
function onPayTypeChange() {
  payType = $('#payTypeSelect').value;
  $('#payBadge').textContent = payType;
  const isIns = payType === 'تأمين';
  const isCredit = payType === 'آجل';

  $('#customerRow').hidden = !isCredit;               // ← only credit asks for customer name
  $('#insuranceFields').hidden = !isIns;
  $('#coPayRow').hidden = !isIns;
  $('#discountRow').hidden = isIns;

  if (!isIns) {
    $('#insCompany').value = '';
    $('#insClientCode').value = '';
    $('#insClientName').value = '';
    $('#insCardPhoto').value = '';
    $('#cartCoPay').value = '';
    insCardPhotoData = null;
  }
  updateTotals();
}
$('#payTypeSelect').addEventListener('change', onPayTypeChange);

$('#insCardPhoto').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) { insCardPhotoData = null; return; }
  try {
    const url = URL.createObjectURL(f);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const k = Math.min(1, 1100 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    insCardPhotoData = { name: f.name, type: 'image/jpeg', data_url: c.toDataURL('image/jpeg', 0.72) };
    toast('📷 تم حفظ صورة الكارت');
  } catch (_) { insCardPhotoData = null; toast('تعذّرت قراءة الصورة'); }
});

$('#printBtn').addEventListener('click', () => window.print());

function parseDiscount(txt, sub) {
  txt = String(txt || '').trim().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  let v = parseFloat(txt);
  if (!(v > 0)) return 0;
  if (txt.endsWith('%')) v = sub * v / 100;
  return r2(Math.min(v, sub));
}
/* split a cart line across shipments (earliest expiry first); each shipment has its own price */
function allocate(l) {
  let need = l.qty; const out = [];
  for (const lot of (l.item.lots || [])) {
    if (need <= 0) break;
    const take = Math.min(lot.qty, need);
    out.push({ qty: take, price: lot.price }); need -= take;
  }
  if (need > 0) out.push({ qty: need, price: l.item.sell_price });
  return out;
}
const lineTotal = l => r2(allocate(l).reduce((a, x) => a + x.qty * x.price, 0));
const linePrices = l => [...new Set(allocate(l).map(x => money(x.price)))].join(' / ');
const cartSub = () => r2(cart.reduce((a, l) => a + lineTotal(l), 0));

function updateTotals() {
  const sub = cartSub();
  let net;
  if (payType === 'تأمين') {
    const pct = Math.max(0, Math.min(100, Number($('#cartCoPay').value) || 0));
    net = r2(sub * pct / 100);
  } else {
    const disc = parseDiscount($('#cartDisc').value, sub);
    net = r2(sub - disc);
  }
  $('#cartSub').textContent = money(sub);
  $('#cartTotal').innerHTML = money(net) + ' <small>ج.م</small>';
}

function renderCart() {
  $('#cartBody').innerHTML = cart.length ? cart.map(l => {
    const id = l.item.id;
    return '<tr><td>' + esc(itemName(l.item)) + (l.item.status === 'expiring' ? ' <span class="badge bad">قارب الانتهاء</span>' : '') + '</td>' +
      '<td class="num">' + linePrices(l) + '</td>' +
      '<td class="qty"><button type="button" class="step" data-act="inc" data-id="' + id + '" aria-label="زيادة">+</button>' +
      '<input class="qin" type="number" min="1" max="' + l.avail + '" value="' + l.qty + '" data-id="' + id + '" aria-label="الكمية">' +
      '<button type="button" class="step" data-act="dec" data-id="' + id + '" aria-label="إنقاص">−</button></td>' +
      '<td class="num">' + money(lineTotal(l)) + '</td>' +
      '<td><button type="button" class="icon-btn" data-act="del" data-id="' + id + '" aria-label="حذف">✕</button></td></tr>';
  }).join('') : emptyRow('السلة فارغة. امسح باركود أو اكتب اسم صنف.');
  updateTotals();
}
function addToCart(item) {
  if (item.qty <= 0) { toast('نفد الصنف: ' + itemName(item)); return false; }
  const ex = cart.find(l => l.item.id === item.id);
  if (ex) {
    if (ex.qty + 1 > ex.avail) { toast('المتاح من هذا الصنف ' + ex.avail + ' فقط'); return false; }
    ex.qty++;
  } else cart.push({ item, qty: 1, avail: item.qty });
  renderCart();
  return true;
}
$('#cartBody').addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  const l = b && cart.find(x => x.item.id === b.dataset.id);
  if (!l) return;
  if (b.dataset.act === 'del') cart = cart.filter(x => x !== l);
  else if (b.dataset.act === 'inc') { if (l.qty < l.avail) l.qty++; else toast('المتاح من هذا الصنف ' + l.avail + ' فقط'); }
  else if (l.qty > 1) l.qty--;
  renderCart();
});
$('#cartBody').addEventListener('change', e => {
  const inp = e.target.closest('.qin');
  const l = inp && cart.find(x => x.item.id === inp.dataset.id);
  if (!l) return;
  let v = Math.floor(Number(inp.value));
  if (!(v >= 1)) v = 1;
  if (v > l.avail) { v = l.avail; toast('المتاح من هذا الصنف ' + l.avail + ' فقط'); }
  l.qty = v; renderCart();
});
$('#cartDisc').addEventListener('input', updateTotals);
$('#cartCoPay').addEventListener('input', updateTotals);

function resetSale() {
  cart = [];
  $('#cartDisc').value = '';
  $('#cartCoPay').value = '';
  $('#customerName').value = '';
  $('#insCompany').value = '';
  $('#insClientCode').value = '';
  $('#insClientName').value = '';
  $('#insCardPhoto').value = '';
  insCardPhotoData = null;
  $('#payTypeSelect').value = 'نقدي'; onPayTypeChange();   // next customer starts as a normal cash sale
  renderCart();
}
$('#clearCart').addEventListener('click', () => { if (cart.length && confirm('إلغاء الفاتورة الحالية؟')) resetSale(); });

/* ---------- sell screen: one box for barcode OR name ---------- */
function hideSell() { sellSeq++; sellHits = []; sellHi = -1; $('#sellSuggest').hidden = true; }
function sellNotice(html) { const n = $('#sellNotice'); n.innerHTML = html || ''; n.hidden = !html; }
function paintSell() {
  const box = $('#sellSuggest');
  box.innerHTML = sellHits.map((i, n) => {
    const extra = i.status === 'ok' ? '' : ' · ' + STATUS[i.status][1];
    return '<button type="button" class="sug' + (i.qty <= 0 ? ' off' : '') + (n === sellHi ? ' hi' : '') + '" data-n="' + n + '">' + esc(itemName(i)) +
      '<span class="sub">السعر ' + money(i.price_now) + ' · المتاح ' + i.qty + extra + '</span></button>';
  }).join('');
  box.hidden = !sellHits.length;
}
async function sellSearch() {
  const q = $('#barcodeInput').value.trim(), mine = ++sellSeq;
  sellNotice('');
  if (!q) { hideSell(); return; }
  const stock = await DB.getStock();
  if (mine !== sellSeq) return;
  const words = DB.norm(q).split(' ').filter(Boolean), digits = /^\d{3,}$/.test(q);
  sellHits = stock.filter(i => words.every(w => i.name_key.includes(w)) || (digits && (i.barcode || '').includes(q)))
    .sort((a, b) => (b.qty > 0) - (a.qty > 0)).slice(0, 8);
  sellHi = -1; paintSell();
}
function pickSell(item) {
  if (addToCart(item)) { $('#barcodeInput').value = ''; hideSell(); sellNotice(''); }
  $('#barcodeInput').focus();
}
async function submitSell() {
  const q = $('#barcodeInput').value.trim();
  if (!q) return;
  if (sellHi >= 0 && sellHits[sellHi]) return pickSell(sellHits[sellHi]);
  const hit = await DB.findByBarcode(q);
  if (hit) { const st = (await DB.getStock()).find(i => i.id === hit.id); if (st) return pickSell(st); }
  clearTimeout(sellTimer); await sellSearch();
  if (sellHits.length) return pickSell(sellHits[0]);
  if (/^\d{6,}$/.test(q)) sellNotice('الباركود ' + esc(q) + ' غير مسجّل. <button type="button" class="link" data-newcode="' + esc(q) + '">إضافته كصنف جديد</button>');
  else toast('لا يوجد صنف بهذا الاسم');
}
$('#barcodeInput').addEventListener('input', () => { clearTimeout(sellTimer); sellTimer = setTimeout(sellSearch, 150); });
$('#barcodeInput').addEventListener('keydown', e => {
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && sellHits.length) {
    e.preventDefault();
    sellHi = (sellHi + (e.key === 'ArrowDown' ? 1 : -1) + sellHits.length) % sellHits.length; paintSell();
  } else if (e.key === 'Escape') hideSell();
  else if (e.key === 'Enter') { e.preventDefault(); submitSell(); }
});
$('#addByCode').addEventListener('click', submitSell);
$('#sellSuggest').addEventListener('click', e => { const b = e.target.closest('[data-n]'); if (b) pickSell(sellHits[+b.dataset.n]); });
$('#sellNotice').addEventListener('click', e => {
  const b = e.target.closest('[data-newcode]');
  if (!b) return;
  const code = b.dataset.newcode;
  show('add'); $('#newBarcode').value = code; $('#itemName').focus();
  toast('اكتب بيانات الصنف ليُربط به هذا الباركود');
});
document.addEventListener('click', e => { if (!e.target.closest('.scanner-card')) hideSell(); });
$('#searchBody').addEventListener('click', e => {
  const b = e.target.closest('[data-cart]'), it = b && itemsById.get(b.dataset.cart);
  if (it && addToCart(it)) toast('أُضيف للسلة: ' + itemName(it));
});

/* ---------- complete sale + invoice ---------- */
async function refreshCartAvail() {
  const stock = await DB.getStock();
  cart = cart.map(l => { const s = stock.find(i => i.id === l.item.id); return s ? { ...l, item: s, avail: s.qty, qty: Math.min(l.qty, s.qty) } : l; }).filter(l => l.qty > 0);
  renderCart();
}
async function completeSale(print) {
  if (!cart.length) { toast('السلة فارغة'); return; }

  const isIns = payType === 'تأمين';
  const isCredit = payType === 'آجل';
  const customer = isIns ? $('#insClientName').value.trim() : $('#customerName').value.trim();

  if (isCredit && !customer) {
    toast('اكتب اسم العميل للبيع الآجل'); $('#customerName').focus(); return;
  }
  if (isIns) {
    if (!$('#insCompany').value.trim()) { toast('اكتب اسم شركة التأمين'); $('#insCompany').focus(); return; }
    if (!$('#insClientCode').value.trim()) { toast('اكتب كود العميل'); $('#insClientCode').focus(); return; }
    if (!customer) { toast('اكتب اسم العميل'); $('#insClientName').focus(); return; }
    const cp = $('#cartCoPay').value.trim();
    if (cp === '' || !(Number(cp) >= 0 && Number(cp) <= 100)) { toast('اكتب نسبة تحمل العميل من 0 إلى 100'); $('#cartCoPay').focus(); return; }
    if (!insCardPhotoData) {
      toast('📷 تذكير: لم تُرفق صورة كارت التأمين (اختياري)');
    }
  }

  const discount = isIns ? 0 : parseDiscount($('#cartDisc').value, cartSub());
  const coPayPercent = isIns ? Math.max(0, Math.min(100, Number($('#cartCoPay').value) || 0)) : 0;

  try {
    const sale = await DB.createSale({
      pay_type: payType,
      discount,
      co_pay_percent: coPayPercent,
      insurance_company: isIns ? $('#insCompany').value.trim() : '',
      client_code: isIns ? $('#insClientCode').value.trim() : '',
      client_name: isIns ? customer : '',
      insurance_card_photo: isIns ? insCardPhotoData : null,
      customer,
      lines: cart.map(l => ({ item_id: l.item.id, qty: l.qty }))
    });
    lastSaleId = sale.id;
    resetSale();
    schedulePersist();                                // write mirror + folder after sale
    if (print) { show('invoice'); await invoiceLoad; setTimeout(() => window.print(), 250); }
    else { toast('تم حفظ الفاتورة رقم ' + sale.number); $('#barcodeInput').focus(); }
  } catch (err) {
    console.error(err);
    if (err.message === 'INSUFFICIENT_STOCK') {
      toast('الكمية غير كافية: ' + (err.item ? itemName(err.item) : ''));
      await refreshCartAvail();
    } else toast('تعذّر إتمام البيع: ' + err.message);
  }
}
$('#finishPrint').addEventListener('click', () => completeSale(true));
$('#finishNoPrint').addEventListener('click', () => completeSale(false));

function renderInvoice(sale) {
  if (!sale) {
    $('#invNumber').textContent = '—'; $('#invoiceDate').textContent = '';
    $('#invBody').innerHTML = emptyRow('لا توجد فاتورة بعد.', 4);
    $('#invSub').textContent = '0.00'; $('#invDiscRow').hidden = true;
    $('#invTotal').textContent = '0.00 ج.م'; $('#invMeta').textContent = '';
    return;
  }

  const lines = new Map();
  for (const r of sale.items) {
    const k = (r.item_id || r.compound_id) + '|' + r.price + '|' + (r.batch_id || '');
    const x = lines.get(k) || {
      name: r.name, name_en: r.name_en || '', barcode: r.barcode || '',
      qty: 0, price: r.price, total: 0
    };
    x.qty += r.qty;
    x.total = r2(x.total + r.total);
    lines.set(k, x);
  }

  $('#invNumber').textContent = '#' + String(sale.number).padStart(5, '0');
  $('#invoiceDate').textContent = fmt.format(new Date(sale.date));

  $('#invBody').innerHTML = [...lines.values()].map(x => {
    const sub = [x.barcode, x.name_en].filter(Boolean).join(' · ');
    return (
      '<tr>' +
        '<td>' + esc(x.name) +
          (sub ? '<span class="inv-line-sub"><span class="inv-line-barcode">' + esc(x.barcode || '') + '</span>' +
                 (x.barcode && x.name_en ? ' · ' : '') + esc(x.name_en || '') + '</span>' : '') +
        '</td>' +
        '<td>' + x.qty + '</td>' +
        '<td class="num">' + money(x.price) + '</td>' +
        '<td class="num">' + money(x.total) + '</td>' +
      '</tr>'
    );
  }).join('');

  $('#invSub').textContent = money(sale.subtotal);

  const isIns = sale.pay_type === 'تأمين';
  if (isIns) {
    $('#invDiscRow').hidden = false;
    $('#invDiscLabel').textContent = 'تحمل العميل ' + (sale.co_pay_percent || 0) + '%';
    $('#invDisc').textContent = money(sale.total);
  } else {
    $('#invDiscRow').hidden = !(sale.discount > 0);
    $('#invDiscLabel').textContent = 'الخصم';
    $('#invDisc').textContent = money(sale.discount);
  }
  $('#invTotal').textContent = money(sale.total) + ' ج.م';

  const meta = ['طريقة الدفع: ' + sale.pay_type];
  if (sale.customer) meta.push('العميل: ' + sale.customer);
  if (isIns) {
    if (sale.insurance_company) meta.push('التأمين: ' + sale.insurance_company);
    if (sale.client_code) meta.push('كود: ' + sale.client_code);
  }
  if (sale.cashier) meta.push('الكاشير: ' + sale.cashier);
  $('#invMeta').textContent = meta.join(' — ');
}
async function loadInvoiceList() {
  const sales = await DB.lastSales(30), sel = $('#invPicker');
  sel.innerHTML = sales.map(s => '<option value="' + s.id + '">#' + String(s.number).padStart(5, '0') + ' — ' + esc(fmt.format(new Date(s.date))) + ' — ' + money(s.total) + ' ج.م</option>').join('');
  $('#invPickWrap').hidden = !sales.length;
  if (!sales.length) { renderInvoice(null); return; }
  const id = sales.some(s => s.id === lastSaleId) ? lastSaleId : sales[0].id;
  sel.value = id; lastSaleId = id;
  renderInvoice(await DB.getSale(id));
}
$('#invPicker').addEventListener('change', async e => { lastSaleId = e.target.value; renderInvoice(await DB.getSale(lastSaleId)); });

/* ---------- edit item dialog ---------- */
const dlg = $('#editDlg'), MOVE_AR = { receive: 'وارد', return: 'مرتجع', remove: 'إنقاص' };
const fmtDay = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium' });
let editId = null, moveKind = 'receive';

function setMoveKind(k) {
  moveKind = k;
  $$('#edMoveType .seg').forEach(b => b.classList.toggle('on', b.dataset.move === k));
  $('#edExpWrap').hidden = $('#edCostWrap').hidden = k === 'remove';
  $('#edSellPriceWrap').hidden = k === 'remove';
}
async function paintEditStock() {
  const [stock, batches, moves, codes] = await Promise.all([DB.getStock(), DB.getBatches(editId), DB.getMoves(editId, 6), DB.getBarcodes(editId)]);
  const it = stock.find(x => x.id === editId);
  $('#edStockInfo').textContent = it ? ' (المتاح: ' + it.qty + (it.expired_qty ? ' · منتهي: ' + it.expired_qty : '') + ')' : '';
  $('#edBatches').innerHTML = batches.length ? batches.map(b =>
    '<tr><td>' + esc(b.expiry || '—') + (b.expired ? ' <span class="badge bad">منتهي</span>' : '') +
    '</td><td>' + b.qty +
    '</td><td class="num">' + money(b.cost_price) +
    '</td><td class="num">' + (b.sell_price != null ? money(b.sell_price) : '—') +
    '</td></tr>').join('')
    : emptyRow('لا توجد دفعات بها كمية.', 4);
  $('#edMoves').textContent = moves.length ? 'آخر الحركات: ' + moves.map(m => MOVE_AR[m.kind] + ' ' + m.qty + (m.note ? ' (' + m.note + ')' : '') + ' — ' + fmtDay.format(new Date(m.date))).join(' | ') : '';
  $('#edCodes').innerHTML = codes.length ? codes.map(c => '<span class="tagchip">' + esc(c) + '<button type="button" data-unlink="' + esc(c) + '" aria-label="حذف الباركود">✕</button></span>').join('') : '<span class="tag">لا توجد باركودات لهذا الصنف.</span>';
  return { it, batches };
}
async function openEdit(id) {
  editId = id;
  const { it, batches } = await paintEditStock();
  if (!it) return;
  $('#editTitle').textContent = 'تعديل: ' + itemName(it);
  $('#edNameAr').value = it.name_ar; $('#edNameEn').value = it.name_en;
  $('#edType').value = it.type; $('#edPrice').value = it.sell_price; $('#edMin').value = it.min_qty || 0;
  const last = batches.slice().sort((a, b) => b.received_at.localeCompare(a.received_at))[0];
  $('#edCost').value = last ? last.cost_price : '';
  $('#edSellPrice').value = '';
  $('#edQty').value = $('#edExp').value = $('#edNote').value = $('#edNewCode').value = '';
  setMoveKind('receive');
  dlg.showModal();
}
$('#editClose').addEventListener('click', () => dlg.close());
$$('#edMoveType .seg').forEach(b => b.addEventListener('click', () => setMoveKind(b.dataset.move)));

$('#edSave').addEventListener('click', async () => {
  const nameAr = $('#edNameAr').value.trim(), nameEn = $('#edNameEn').value.trim(), price = Number($('#edPrice').value);
  if (!nameAr && !nameEn) { toast('اكتب اسم الصنف'); return; }
  if (!(price > 0)) { toast('اكتب سعر البيع'); return; }
  try {
    await DB.updateItem(editId, { name_ar: nameAr, name_en: nameEn, type: $('#edType').value, sell_price: r2(price), min_qty: Number($('#edMin').value) || 0 });
    toast('تم حفظ بيانات الصنف'); dlg.close(); renderStock(); schedulePersist();
  } catch (err) { console.error(err); toast('تعذّر الحفظ: ' + err.message); }
});
async function addEditCode() {
  const code = $('#edNewCode').value.trim();
  if (!code) return;
  try { await DB.linkBarcode(code, editId); $('#edNewCode').value = ''; await paintEditStock(); renderStock(); schedulePersist(); }
  catch (err) { toast(err.message === 'BARCODE_TAKEN' ? 'هذا الباركود مسجّل لصنف آخر' : 'تعذّر الحفظ'); }
}
$('#edAddCode').addEventListener('click', addEditCode);
$('#edNewCode').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addEditCode(); } });
$('#edCodes').addEventListener('click', async e => {
  const b = e.target.closest('[data-unlink]');
  if (!b) return;
  await DB.unlinkBarcode(b.dataset.unlink); await paintEditStock(); renderStock(); schedulePersist();
});
$('#edMove').addEventListener('click', async () => {
  const qty = Number($('#edQty').value);
  const note = $('#edNote').value.trim();
  const exp = $('#edExp').value.trim();
  const sellPriceRaw = $('#edSellPrice').value.trim();
  const sellPrice = sellPriceRaw === '' ? null : Number(sellPriceRaw);

  if (!(qty > 0)) { toast('اكتب الكمية'); return; }
  try {
    if (moveKind === 'remove') {
      await DB.removeStock({ item_id: editId, qty, note, includeExpired: true });
    } else {
      const it = (await DB.getStock()).find(x => x.id === editId);
      if (it.type === 'medicine' && !exp) { toast('تاريخ الصلاحية مطلوب للأدوية'); return; }
      if (exp && !/^\d{4}-\d{2}(-\d{2})?$/.test(exp)) { toast('اكتب الصلاحية بصيغة 2027-04'); return; }
      await DB.receiveStock({
        item_id: editId, qty, expiry: exp,
        cost_price: Number($('#edCost').value) || 0,
        sell_price: sellPrice,
        kind: moveKind, note
      });
    }
    toast('تم تسجيل الحركة');
    $('#edQty').value = $('#edNote').value = $('#edExp').value = '';
    $('#edSellPrice').value = '';
    await paintEditStock(); renderStock(); schedulePersist();
  } catch (err) {
    console.error(err);
    toast(err.message === 'INSUFFICIENT_STOCK' ? 'الكمية المطلوبة أكبر من المتاح' : 'تعذّر التسجيل: ' + err.message);
  }
});
$('#edDelete').addEventListener('click', async () => {
  if (!confirm('حذف هذا الصنف من القوائم؟ تبقى فواتيره القديمة كما هي.')) return;
  try { await DB.archiveItem(editId); toast('تم حذف الصنف'); dlg.close(); renderStock(); schedulePersist(); }
  catch (err) { toast(err.message === 'HAS_STOCK' ? 'لا يمكن حذف صنف له كمية. أنقص الكمية أولًا.' : 'تعذّر الحذف: ' + err.message); }
});

/* ---------- start ---------- */
(async function init() {
  tick(); setInterval(tick, 30000);
  renderCart();

  // If IndexedDB is empty but a mirror exists → restore silently, then continue.
  const existing = await DB.getSettings();
  const isEmpty = !existing.pharmacy_name && !existing.branch_name;
  if (isEmpty && DB.hasMirror()) {
    try {
      await DB.restoreFromLS();
      toast('✅ تمت استعادة البيانات الأساسية من النسخة المحلية');
    } catch (e) { console.warn('mirror restore failed', e); }
  }

  const s = await loadSettings();
  await refreshDrugStatus();

  // wire sell-screen accounting type
  $('#payTypeSelect').value = payType;
  onPayTypeChange();

  // attempt to load the catalog from the root file if empty; else check for version change
  await checkCatalogOnStartup();

  // Data card fallback (FSA not supported → show hint)
  refreshDataCard().catch(() => {});

  if (!s.pharmacy_name || !s.branch_name) { show('settings'); toast('ابدأ بإدخال اسم الصيدلية والفرع'); }
  else show('sell');
})();