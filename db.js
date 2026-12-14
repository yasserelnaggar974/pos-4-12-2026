/* db.js — the ONLY file that touches storage (IndexedDB, works offline).
   Screens call DB.* and never know what is underneath, so we can move to
   SQLite (desktop) or add Supabase sync later without touching the UI.

   Stores:
   meta        key/value: settings, invoice_counter, file_handle, catalog_meta
   drugs       reference catalog (Egyptian drug database), read-only, re-imported from egyptian-drugs.json
   items       what THIS pharmacy sells: medicine | cosmetic | baby | supply | compound
   barcodes    code -> item_id (learned the first time a box is scanned)
   batches     stock lots: qty + expiry + cost + optional sell_price (sold earliest-expiry first)
   sales / sale_items   invoices and their lines (pay_type: نقدي | آجل | تأمين | بطاقة)
   compounds   pharmacist-prepared prescriptions (ingredients deduct stock)
   stock_moves audit trail of every receive / return / remove
   Every record we write carries pharmacy_id, branch_id, created_at, updated_at.

   Persistence model (added):
   - IndexedDB is the source of truth (transactional, fast, offline).
   - A tiny localStorage mirror holds settings + basic inventory summary + invoice counter
     → survives an IndexedDB wipe and restores the pharmacy in ~30 seconds.
   - A folder (File System Access API) receives six derived JSON files for full backup/reports:
       meta.json, inventory.json, sales-cash.json, sales-credit.json,
       sales-insurance.json, sales-card.json
   - The catalog (drugs) is NEVER in the mirror or the folder snapshot; it is reloaded
     from egyptian-drugs.json in the root directory. */
const DB = (() => {
  const NAME = window.PHARMA_DB_NAME || 'pharmacash';
  const VERSION = 2;
  const TYPES = ['medicine', 'cosmetic', 'baby', 'supply', 'compound'];
  const PAY = ['نقدي', 'آجل', 'تأمين', 'بطاقة'];
  const EXPIRING_DAYS = 90;
  const MIRROR_KEY = 'pharmacash:mirror';
  const MIRROR_MAX_BYTES = 4 * 1024 * 1024;    // leave headroom under the ~5 MB quota

  /* ---------- helpers ---------- */
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(16).slice(2));
  const now = () => new Date().toISOString();
  const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const rq = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const fail = (code, extra) => Object.assign(new Error(code), extra || {});

  /* search key: lowercase, no tashkeel, unified alef/ya/ta-marbuta, Arabic digits -> latin */
  const norm = s => String(s == null ? '' : s).toLowerCase()
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim();

  /* expiry is 'YYYY-MM-DD' or 'YYYY-MM' (month = valid through its last day) */
  function expiryDate(e) {
    if (!e) return null;
    const [y, m, d] = String(e).split('-').map(Number);
    return d ? new Date(y, m - 1, d, 23, 59, 59) : new Date(y, m, 0, 23, 59, 59);
  }
  const isExpired = e => { const d = expiryDate(e); return !!d && d < new Date(); };

  /* FNV-1a 32-bit — cheap, synchronous, good enough to detect catalog changes */
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h * 0x01000193) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  /* ---------- open / transaction ---------- */
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(NAME, VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        const mk = (n, opt, idx = []) => {
          if (db.objectStoreNames.contains(n)) return;      // upgrade from v1 only adds what is missing
          const s = db.createObjectStore(n, opt);
          idx.forEach(([a, b, o]) => s.createIndex(a, b, o || {}));
        };
        mk('meta', { keyPath: 'key' });
        mk('drugs', { keyPath: 'id', autoIncrement: true });
        mk('items', { keyPath: 'id' }, [['type', 'type'], ['drug_id', 'drug_id']]);
        mk('barcodes', { keyPath: 'code' }, [['item_id', 'item_id']]);
        mk('batches', { keyPath: 'id' }, [['item_id', 'item_id'], ['expiry', 'expiry']]);
        mk('sales', { keyPath: 'id' }, [['number', 'number', { unique: true }], ['date', 'date'], ['pay_type', 'pay_type']]);
        mk('sale_items', { keyPath: 'id' }, [['sale_id', 'sale_id'], ['item_id', 'item_id']]);
        mk('compounds', { keyPath: 'id' }, [['date', 'date']]);
        mk('stock_moves', { keyPath: 'id' }, [['item_id', 'item_id'], ['date', 'date']]);
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }

  /* Runs fn(transaction); resolves with fn's result after the transaction commits.
     If fn throws, the whole transaction is rolled back (nothing is half-saved).
     Inside fn, only await IndexedDB requests (rq) — never other async work. */
  async function tx(stores, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(stores, mode);
      let out;
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || fail('ABORTED'));
      Promise.resolve().then(() => fn(t)).then(v => { out = v; }, e => { rej(e); try { t.abort(); } catch (_) {} });
    });
  }
  const all = (store, idx, key) => tx(store, 'readonly', t => {
    const s = t.objectStore(store);
    return rq((idx ? s.index(idx) : s).getAll(key));
  });

  /* ---------- settings ---------- */
  let settingsCache = null;
  async function getSettings() {
    if (settingsCache) return settingsCache;
    const row = await tx('meta', 'readonly', t => rq(t.objectStore('meta').get('settings')));
    if (row) return (settingsCache = row.value);
    let s = null;                                   // migrate old localStorage settings once
    try { const v = localStorage.getItem('pharmacash:settings'); if (v) s = JSON.parse(v); } catch (_) {}
    s = s || { pharmacy_id: uid(), branch_id: uid(), pharmacy_name: '', branch_name: '', branch_code: '', phone: '', address: '', cashier: '' };
    await tx('meta', 'readwrite', t => rq(t.objectStore('meta').put({ key: 'settings', value: s })));
    return (settingsCache = s);
  }
  async function saveSettings(patch) {
    const s = { ...(await getSettings()), ...patch };
    await tx('meta', 'readwrite', t => rq(t.objectStore('meta').put({ key: 'settings', value: s })));
    return (settingsCache = s);
  }
  async function base() { const s = await getSettings(); return { pharmacy_id: s.pharmacy_id, branch_id: s.branch_id }; }

  /* ---------- drug catalog (reference) ---------- */
  let drugCache = null;
  /* rows = array of objects with the CSV/JSON columns of egyptian-drugs.json */
  async function importDrugs(rows, onProgress) {
    await tx('drugs', 'readwrite', t => rq(t.objectStore('drugs').clear()));
    const CH = 2000;
    for (let i = 0; i < rows.length; i += CH) {
      const part = rows.slice(i, i + CH);
      await tx('drugs', 'readwrite', async t => {
        const s = t.objectStore('drugs');
        for (const r of part) {
          const d = {
            name_en: r.commercial_name_en || '', name_ar: r.commercial_name_ar || '',
            scientific: r.scientific_name || '', manufacturer: r.manufacturer || '',
            drug_class: r.drug_class || '', route: r.route || '',
            price: r.price_egp == null || r.price_egp === '' ? null : Number(r.price_egp)
          };
          d.key = norm(d.name_en + ' ' + d.name_ar + ' ' + d.scientific);
          s.put(d);
        }
      });
      if (onProgress) onProgress(Math.min(i + CH, rows.length), rows.length);
    }
    drugCache = null;
    return rows.length;
  }
  const drugCount = () => tx('drugs', 'readonly', t => rq(t.objectStore('drugs').count()));
  async function searchDrugs(q, limit = 30) {
    const words = norm(q).split(' ').filter(Boolean);
    if (!words.length) return [];
    if (!drugCache) drugCache = await all('drugs');
    const starts = [], rest = [];
    for (const d of drugCache) {
      if (!words.every(w => d.key.includes(w))) continue;
      (norm(d.name_ar).startsWith(words[0]) || norm(d.name_en).startsWith(words[0]) ? starts : rest).push(d);
      if (starts.length >= limit) break;
    }
    return starts.concat(rest).slice(0, limit);
  }

  /* ---------- catalog metadata (for version detection) ---------- */
  async function getCatalogMeta() {
    const row = await tx('meta', 'readonly', t => rq(t.objectStore('meta').get('catalog_meta')));
    return row ? row.value : null;
  }
  async function setCatalogMeta(v) {
    const value = { ...(v || {}), saved_at: now() };
    await tx('meta', 'readwrite', t => rq(t.objectStore('meta').put({ key: 'catalog_meta', value })));
    return value;
  }

  /* ---------- items & barcodes ---------- */
  function linkBarcodeIn(t, code, item_id, b) {
    const s = t.objectStore('barcodes');
    return rq(s.get(code)).then(ex => {
      if (ex && ex.item_id !== item_id) throw fail('BARCODE_TAKEN', { item_id: ex.item_id });
      return rq(s.put({ code, item_id, ...b, created_at: now() }));
    });
  }
  async function addItem(d) {
    if (!TYPES.includes(d.type)) throw fail('BAD_TYPE');
    if (!String(d.name_ar || d.name_en || '').trim()) throw fail('NAME_REQUIRED');
    const b = await base();
    const item = {
      id: uid(), type: d.type, name_ar: d.name_ar || '', name_en: d.name_en || '',
      drug_id: d.drug_id == null ? null : d.drug_id,
      scientific: d.scientific || '', manufacturer: d.manufacturer || '', unit: d.unit || '',
      sell_price: r2(d.sell_price || 0), min_qty: Number(d.min_qty) || 0,
      ...b, created_at: now(), updated_at: now()
    };
    item.name_key = norm(item.name_ar + ' ' + item.name_en + ' ' + item.scientific);
    await tx(['items', 'barcodes'], 'readwrite', async t => {
      await rq(t.objectStore('items').put(item));
      if (d.barcode) await linkBarcodeIn(t, String(d.barcode).trim(), item.id, b);
    });
    return item;
  }
  async function updateItem(id, patch) {
    return tx('items', 'readwrite', async t => {
      const s = t.objectStore('items');
      const it = await rq(s.get(id));
      if (!it) throw fail('ITEM_NOT_FOUND');
      const n = { ...it, ...patch, id, updated_at: now() };
      n.name_key = norm(n.name_ar + ' ' + n.name_en + ' ' + n.scientific);
      await rq(s.put(n));
      return n;
    });
  }
  /* "scan once, remember forever": attach a scanned code to an existing item */
  async function linkBarcode(code, item_id) {
    const b = await base();
    return tx('barcodes', 'readwrite', t => linkBarcodeIn(t, String(code).trim(), item_id, b));
  }
  async function findByBarcode(code) {
    code = String(code || '').trim();
    if (!code) return null;
    return tx(['barcodes', 'items'], 'readonly', async t => {
      const bc = await rq(t.objectStore('barcodes').get(code));
      return bc ? (await rq(t.objectStore('items').get(bc.item_id))) || null : null;
    });
  }
  async function searchItems(q, limit = 30) {
    const words = norm(q).split(' ').filter(Boolean);
    const items = (await all('items')).filter(i => !i.archived);
    if (!words.length) return items.slice(0, limit);
    return items.filter(i => words.every(w => i.name_key.includes(w))).slice(0, limit);
  }

  /* ---------- stock ---------- */
  /* kind: 'receive' (new shipment) | 'return' (customer return) — both add a batch and log a movement.
     sell_price (optional) overrides the item's sell_price for this specific shipment only. */
  async function receiveStock({ item_id, qty, expiry, cost_price, sell_price, kind = 'receive', note = '' }) {
    qty = Number(qty);
    if (!(qty > 0)) throw fail('BAD_QTY');
    const b = await base();
    const batch = {
      id: uid(), item_id, qty, qty_in: qty,
      expiry: expiry || '',
      cost_price: r2(cost_price || 0),
      sell_price: Number(sell_price) > 0 ? r2(sell_price) : null,
      received_at: now(), ...b, created_at: now(), updated_at: now()
    };
    await tx(['items', 'batches', 'stock_moves'], 'readwrite', async t => {
      if (!(await rq(t.objectStore('items').get(item_id)))) throw fail('ITEM_NOT_FOUND');
      await rq(t.objectStore('batches').put(batch));
      await rq(t.objectStore('stock_moves').put({
        id: uid(), item_id, kind, qty, expiry: batch.expiry,
        cost_price: batch.cost_price, sell_price: batch.sell_price,
        note, date: now(), ...b
      }));
    });
    return batch;
  }
  /* take stock out (damaged / expired / stocktake correction). includeExpired lets you write off expired lots */
  async function removeStock({ item_id, qty, note = '', includeExpired = false }) {
    qty = Number(qty);
    if (!(qty > 0)) throw fail('BAD_QTY');
    const b = await base();
    return tx(['items', 'batches', 'stock_moves'], 'readwrite', async t => {
      if (!(await rq(t.objectStore('items').get(item_id)))) throw fail('ITEM_NOT_FOUND');
      const slices = await deductFEFO(t, item_id, qty, includeExpired);
      await rq(t.objectStore('stock_moves').put({ id: uid(), item_id, kind: 'remove', qty, note, date: now(), ...b }));
      return slices;
    });
  }
  /* every item with sellable qty, expired qty, nearest expiry and a status */
  async function getStock() {
    const [items, batches, codes] = await Promise.all([all('items'), all('batches'), all('barcodes')]);
    const codeOf = new Map();
    for (const c of codes) if (!codeOf.has(c.item_id)) codeOf.set(c.item_id, c.code);
    const by = new Map();
    for (const bt of batches) { if (bt.qty > 0) (by.get(bt.item_id) || by.set(bt.item_id, []).get(bt.item_id)).push(bt); }
    const soon = new Date(Date.now() + EXPIRING_DAYS * 864e5);
    return items.filter(it => !it.archived).map(it => {
      const bs = by.get(it.id) || [];
      const good = bs.filter(x => !isExpired(x.expiry));
      const qty = good.reduce((a, x) => a + x.qty, 0);
      const expired_qty = bs.reduce((a, x) => a + x.qty, 0) - qty;
      const exps = good.map(x => x.expiry).filter(Boolean).sort();
      const next_expiry = exps[0] || '';
      let status = 'ok';
      if (qty === 0) status = expired_qty > 0 ? 'expired' : 'out';
      else if (qty <= it.min_qty) status = 'low';
      else if (next_expiry && expiryDate(next_expiry) <= soon) status = 'expiring';
      const value = r2(good.reduce((a, x) => a + x.qty * x.cost_price, 0));
      const lots = good.map(x => ({ id: x.id, qty: x.qty, expiry: x.expiry, price: x.sell_price != null ? x.sell_price : it.sell_price }))
        .sort((a, b) => (a.expiry || '9999').localeCompare(b.expiry || '9999'));
      const price_now = lots.length ? lots[0].price : it.sell_price;     // price of the shipment that sells first
      return { ...it, qty, expired_qty, next_expiry, status, value, price_now, lots, barcode: codeOf.get(it.id) || '' };
    });
  }

  async function getBatches(item_id) {
    return (await all('batches', 'item_id', item_id)).filter(b => b.qty > 0)
      .map(b => ({ ...b, expired: isExpired(b.expiry) }))
      .sort((a, b) => (a.expiry || '9999').localeCompare(b.expiry || '9999'));
  }
  async function getMoves(item_id, n = 6) {
    return (await all('stock_moves', 'item_id', item_id)).sort((a, b) => b.date.localeCompare(a.date)).slice(0, n);
  }
  async function getBarcodes(item_id) { return (await all('barcodes', 'item_id', item_id)).map(c => c.code); }
  async function unlinkBarcode(code) { return tx('barcodes', 'readwrite', t => rq(t.objectStore('barcodes').delete(String(code)))); }
  /* "delete" = hide from lists; old invoices keep their data. Only allowed when no stock is left. */
  async function archiveItem(id) {
    return tx(['items', 'batches', 'barcodes'], 'readwrite', async t => {
      const it = await rq(t.objectStore('items').get(id));
      if (!it) throw fail('ITEM_NOT_FOUND');
      const bs = await rq(t.objectStore('batches').index('item_id').getAll(id));
      if (bs.some(b => b.qty > 0)) throw fail('HAS_STOCK');
      const codes = await rq(t.objectStore('barcodes').index('item_id').getAllKeys(id));
      for (const c of codes) await rq(t.objectStore('barcodes').delete(c));
      await rq(t.objectStore('items').put({ ...it, archived: true, updated_at: now() }));
    });
  }

  /* take qty from batches, earliest expiry first; expired lots only when includeExpired */
  async function deductFEFO(t, item_id, qty, includeExpired = false) {
    const bs = (await rq(t.objectStore('batches').index('item_id').getAll(item_id)))
      .filter(x => x.qty > 0 && (includeExpired || !isExpired(x.expiry)))
      .sort((a, b) => (a.expiry || '9999').localeCompare(b.expiry || '9999'));
    if (bs.reduce((a, x) => a + x.qty, 0) < qty) throw fail('INSUFFICIENT_STOCK', { item_id });
    const slices = [];
    let need = qty;
    for (const bt of bs) {
      if (need <= 0) break;
      const take = Math.min(bt.qty, need);
      need -= take;
      await rq(t.objectStore('batches').put({ ...bt, qty: bt.qty - take, updated_at: now() }));
      slices.push({ batch_id: bt.id, qty: take, cost_price: bt.cost_price, sell_price: bt.sell_price == null ? null : bt.sell_price });
    }
    return slices;
  }

  /* ---------- sales ---------- */
  /* lines: [{item_id, qty, price?}]  or  [{compound_id}]   -> all-or-nothing
     For insurance sales: total = subtotal × co_pay_percent / 100.
     insurance_card_photo is optional: { name, type, data_url } or null. */
  async function createSale({
    pay_type = 'نقدي', discount = 0, co_pay_percent = null,
    insurance_company = '', client_code = '', client_name = '',
    insurance_card_photo = null, lines, customer = ''
  }) {
    if (!PAY.includes(pay_type)) throw fail('BAD_PAY_TYPE');
    if (!lines || !lines.length) throw fail('EMPTY_SALE');
    if (pay_type === 'تأمين') {
      if (!String(insurance_company).trim() || !String(client_code).trim() || !String(client_name).trim()) throw fail('INSURANCE_INFO_REQUIRED');
      const p = Number(co_pay_percent);
      if (co_pay_percent === '' || co_pay_percent == null || !(p >= 0 && p <= 100)) throw fail('BAD_COPAY');
    }
    const b = await base();
    const s = await getSettings();
    return tx(['items', 'batches', 'sales', 'sale_items', 'compounds', 'meta', 'barcodes'], 'readwrite', async t => {
      const meta = t.objectStore('meta');
      const number = ((await rq(meta.get('invoice_counter'))) || { value: 0 }).value + 1;
      await rq(meta.put({ key: 'invoice_counter', value: number }));

      const sale = {
        id: uid(), number, date: now(), pay_type, customer,
        cashier: s.cashier || '',
        insurance_company, client_code, client_name,
        insurance_card_photo,   // { name, type, data_url } or null
        ...b, created_at: now(), updated_at: now()
      };

      const rows = [];
      for (const l of lines) {
        if (l.compound_id) {
          const c = await rq(t.objectStore('compounds').get(l.compound_id));
          if (!c) throw fail('COMPOUND_NOT_FOUND');
          rows.push({ item_id: null, compound_id: c.id, name: 'تركيبة: ' + (c.prescription_ref || ''), name_en: '', barcode: '', batch_id: null, qty: 1, price: c.price, cost_price: 0 });
          continue;
        }
        const qty = Number(l.qty);
        if (!(qty > 0)) throw fail('BAD_QTY');
        const item = await rq(t.objectStore('items').get(l.item_id));
        if (!item) throw fail('ITEM_NOT_FOUND', { item_id: l.item_id });
        let slices;
        try { slices = await deductFEFO(t, item.id, qty); }
        catch (e) { if (e.message === 'INSUFFICIENT_STOCK') e.item = item; throw e; }

        // Barcode: first one from barcodes store (best-effort, no extra transaction)
        let barcode = '';
        try {
          const bcs = await rq(t.objectStore('barcodes').index('item_id').getAll(item.id));
          if (bcs.length) barcode = bcs[0].code;
        } catch (_) {}

        const itemNameAr = item.name_ar || item.name_en;
        const itemNameEn = item.name_en || '';
        for (const sl of slices) {
          // Per-shipment sell_price wins; explicit line price wins over both
          const price = r2(
            l.price != null ? l.price :
            (sl.sell_price != null ? sl.sell_price : item.sell_price)
          );
          rows.push({
            item_id: item.id, compound_id: null,
            name: itemNameAr, name_en: itemNameEn, barcode,
            batch_id: sl.batch_id, qty: sl.qty, price, cost_price: sl.cost_price
          });
        }
      }

      sale.subtotal = r2(rows.reduce((a, r) => a + r.qty * r.price, 0));
      sale.discount = r2(discount);

      if (pay_type === 'تأمين') {
        const pct = Math.max(0, Math.min(100, Number(co_pay_percent) || 0));
        sale.co_pay_percent = pct;
        sale.total = r2(sale.subtotal * pct / 100);
      } else {
        sale.co_pay_percent = 0;
        sale.total = r2(Math.max(0, sale.subtotal - sale.discount));
      }

      await rq(t.objectStore('sales').put(sale));
      for (const [n, r] of rows.entries()) {
        await rq(t.objectStore('sale_items').put({
          id: uid(), sale_id: sale.id, seq: n, ...r,
          total: r2(r.qty * r.price), ...b
        }));
      }
      return { ...sale, items: rows };
    });
  }
  async function getSale(id) {
    return tx(['sales', 'sale_items'], 'readonly', async t => {
      const s = await rq(t.objectStore('sales').get(id));
      if (!s) return null;
      return { ...s, items: (await rq(t.objectStore('sale_items').index('sale_id').getAll(id))).sort((a, b) => (a.seq || 0) - (b.seq || 0)) };
    });
  }
  async function lastSales(n = 20) {
    return (await all('sales')).sort((a, b) => b.number - a.number).slice(0, n);
  }

  /* ---------- compounded prescriptions ---------- */
  /* ingredients: [{item_id, qty}] are deducted from stock; price is set by the pharmacist */
  async function addCompound({ prescription_ref = '', doctor = '', patient = '', ingredients = [], price = 0, notes = '' }) {
    if (!ingredients.length) throw fail('NO_INGREDIENTS');
    const b = await base();
    const c = { id: uid(), prescription_ref, doctor, patient, notes, price: r2(price), date: now(), ingredients: [], ...b, created_at: now(), updated_at: now() };
    await tx(['items', 'batches', 'compounds'], 'readwrite', async t => {
      for (const ing of ingredients) {
        const item = await rq(t.objectStore('items').get(ing.item_id));
        if (!item) throw fail('ITEM_NOT_FOUND', { item_id: ing.item_id });
        const sl = await deductFEFO(t, item.id, Number(ing.qty));
        c.ingredients.push({ item_id: item.id, name: item.name_ar || item.name_en, qty: Number(ing.qty), cost: r2(sl.reduce((a, x) => a + x.qty * x.cost_price, 0)) });
      }
      await rq(t.objectStore('compounds').put(c));
    });
    return c;
  }

  /* ---------- backup / restore (single-file legacy — kept for db-test.html) ---------- */
  const BACKUP_STORES = ['meta', 'items', 'barcodes', 'batches', 'sales', 'sale_items', 'compounds', 'stock_moves'];
  async function exportAll({ includeDrugs = false } = {}) {
    const names = includeDrugs ? BACKUP_STORES.concat('drugs') : BACKUP_STORES;
    const out = { app: 'pharma-cash', version: VERSION, exported_at: now(), stores: {} };
    for (const n of names) out.stores[n] = await all(n);
    return out;
  }
  async function importAll(data) {
    if (!data || data.app !== 'pharma-cash' || !data.stores) throw fail('BAD_BACKUP');
    const names = Object.keys(data.stores).filter(n => BACKUP_STORES.concat('drugs').includes(n));
    await tx(names, 'readwrite', async t => {
      for (const n of names) {
        const s = t.objectStore(n);
        await rq(s.clear());
        for (const row of data.stores[n]) s.put(row);
      }
    });
    settingsCache = null; drugCache = null;
    return names.length;
  }

  /* ================================================================
     NEW: six-file snapshot + tiny localStorage mirror
     ================================================================ */

  /* What goes in each of the six files (derived from IndexedDB; never the drugs store). */
  async function buildSnapshot() {
    const [settings, invoiceCounterRow, items, barcodes, batches, stock_moves, salesAll, sale_items, compounds] =
      await Promise.all([
        getSettings(),
        tx('meta', 'readonly', t => rq(t.objectStore('meta').get('invoice_counter'))),
        all('items'),
        all('barcodes'),
        all('batches'),
        all('stock_moves'),
        all('sales'),
        all('sale_items'),
        all('compounds')
      ]);
    const itemsById = new Map(sale_items.map(r => [r.sale_id, r]));   // not used; but keeps bundle hot
    void itemsById;

    // Group sale_items by sale_id once for O(n) partitioning
    const linesBySale = new Map();
    for (const r of sale_items) {
      if (!linesBySale.has(r.sale_id)) linesBySale.set(r.sale_id, []);
      linesBySale.get(r.sale_id).push(r);
    }
    const byPay = { 'نقدي': [], 'آجل': [], 'تأمين': [], 'بطاقة': [] };
    for (const s of salesAll) {
      const bucket = byPay[s.pay_type] || (byPay[s.pay_type] = []);
      bucket.push({ ...s, items: (linesBySale.get(s.id) || []).sort((a, b) => (a.seq || 0) - (b.seq || 0)) });
    }

    const meta = {
      app: 'pharma-cash', version: VERSION, exported_at: now(),
      settings,
      invoice_counter: invoiceCounterRow ? invoiceCounterRow.value : 0
    };
    const inventory = { exported_at: now(), items, barcodes, batches, stock_moves };
    const wrap = (key, arr) => ({ exported_at: now(), pay_type: key, count: arr.length, sales: arr });

    return {
      meta,
      inventory,
      sales_cash:      wrap('نقدي',   byPay['نقدي']),
      sales_credit:    wrap('آجل',    byPay['آجل']),
      sales_insurance: wrap('تأمين',  byPay['تأمين']),
      sales_card:      wrap('بطاقة',  byPay['بطاقة']),
      compounds
    };
  }

  /* Merge a six-file snapshot back into IndexedDB.
     mode: 'replace' (wipe stores first — default) or 'merge' (upsert, keep existing rows).
     Never touches the drugs store. */
  async function restoreFromSnapshot(six, { mode = 'replace' } = {}) {
    if (!six || !six.meta || !six.inventory) throw fail('BAD_SNAPSHOT');
    const storesNeeded = ['meta', 'items', 'barcodes', 'batches', 'stock_moves', 'sales', 'sale_items', 'compounds'];

    await tx(storesNeeded, 'readwrite', async t => {
      if (mode === 'replace') {
        for (const n of storesNeeded) await rq(t.objectStore(n).clear());
      }

      const metaStore = t.objectStore('meta');
      // settings
      if (six.meta.settings) await rq(metaStore.put({ key: 'settings', value: six.meta.settings }));
      // invoice counter
      if (typeof six.meta.invoice_counter === 'number') {
        await rq(metaStore.put({ key: 'invoice_counter', value: six.meta.invoice_counter }));
      }

      const inv = six.inventory;
      for (const n of ['items', 'barcodes', 'batches', 'stock_moves']) {
        for (const row of inv[n] || []) await rq(t.objectStore(n).put(row));
      }

      const pushSales = async (bundle) => {
        if (!bundle || !Array.isArray(bundle.sales)) return;
        for (const s of bundle.sales) {
          const items = s.items || [];
          const { items: _omit, ...head } = s;   // don't nest items on the sales row
          void _omit;
          await rq(t.objectStore('sales').put(head));
          for (const r of items) await rq(t.objectStore('sale_items').put(r));
        }
      };
      await pushSales(six.sales_cash);
      await pushSales(six.sales_credit);
      await pushSales(six.sales_insurance);
      await pushSales(six.sales_card);

      for (const c of six.compounds || []) await rq(t.objectStore('compounds').put(c));
    });

    settingsCache = null;
    return true;
  }

  /* ---------- localStorage mirror (small, fast, survives IndexedDB wipe) ---------- */
  function _mirrorPayload(settings, invoiceCounter, items, barcodes, batches) {
    const codeMap = new Map();                    // item_id → [codes]
    for (const c of barcodes) {
      if (!codeMap.has(c.item_id)) codeMap.set(c.item_id, []);
      codeMap.get(c.item_id).push(c.code);
    }
    const qtyByItem = new Map();                  // item_id → {qty, next_expiry}
    for (const bt of batches) {
      if (!(bt.qty > 0)) continue;
      if (isExpired(bt.expiry)) continue;
      const cur = qtyByItem.get(bt.item_id) || { qty: 0, next_expiry: '' };
      cur.qty += bt.qty;
      if (!cur.next_expiry || (bt.expiry && bt.expiry < cur.next_expiry)) cur.next_expiry = bt.expiry || '';
      qtyByItem.set(bt.item_id, cur);
    }
    const summary = items.filter(i => !i.archived).map(i => {
      const q = qtyByItem.get(i.id) || { qty: 0, next_expiry: '' };
      return {
        id: i.id, type: i.type, name_ar: i.name_ar, name_en: i.name_en,
        scientific: i.scientific || '', manufacturer: i.manufacturer || '',
        sell_price: i.sell_price, min_qty: i.min_qty || 0,
        barcodes: codeMap.get(i.id) || [],
        total_qty: q.qty, next_expiry: q.next_expiry
      };
    });
    return {
      version: 1,
      saved_at: now(),
      meta: { ...settings, invoice_counter: invoiceCounter || 0 },
      inventory_summary: summary
    };
  }

  async function mirrorToLS() {
    try {
      const [settings, invoiceRow, items, barcodes, batches] = await Promise.all([
        getSettings(),
        tx('meta', 'readonly', t => rq(t.objectStore('meta').get('invoice_counter'))),
        all('items'), all('barcodes'), all('batches')
      ]);
      const payload = _mirrorPayload(settings, invoiceRow ? invoiceRow.value : 0, items, barcodes, batches);
      const str = JSON.stringify(payload);
      if (str.length > MIRROR_MAX_BYTES) {
        localStorage.setItem('pharmacash:mirror_oversize', '1');
        return { ok: false, reason: 'OVERSIZE', bytes: str.length };
      }
      localStorage.setItem(MIRROR_KEY, str);
      localStorage.removeItem('pharmacash:mirror_oversize');
      return { ok: true, bytes: str.length };
    } catch (e) {
      return { ok: false, reason: e.name || 'ERROR', message: e.message };
    }
  }

  function hasMirror() {
    try { return !!localStorage.getItem(MIRROR_KEY); } catch (_) { return false; }
  }
  function mirrorSummary() {
    try {
      const raw = localStorage.getItem(MIRROR_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      return {
        saved_at: p.saved_at || '',
        item_count: (p.inventory_summary || []).length,
        bytes: raw.length,
        invoice_counter: p.meta ? p.meta.invoice_counter : 0
      };
    } catch (_) { return null; }
  }

  /* Restores settings + basic inventory (items + barcodes + one opening batch per item
     at zero cost so totals match the summary; users are told this is a *basic* restore).
     Never touches drugs or sales. */
  async function restoreFromLS() {
    let raw = null;
    try { raw = localStorage.getItem(MIRROR_KEY); } catch (_) {}
    if (!raw) throw fail('NO_MIRROR');
    const p = JSON.parse(raw);
    if (!p || !p.meta) throw fail('BAD_MIRROR');

    await tx(['meta', 'items', 'barcodes', 'batches'], 'readwrite', async t => {
      const metaStore = t.objectStore('meta');
      await rq(metaStore.put({ key: 'settings', value: p.meta }));
      await rq(metaStore.put({ key: 'invoice_counter', value: p.meta.invoice_counter || 0 }));

      const b = await base();          // pharmacy_id/branch_id from the restored settings
      const itemsS = t.objectStore('items');
      const codesS = t.objectStore('barcodes');
      const batchesS = t.objectStore('batches');
      for (const s of p.inventory_summary || []) {
        const name_key = norm((s.name_ar || '') + ' ' + (s.name_en || '') + ' ' + (s.scientific || ''));
        const item = {
          id: s.id, type: s.type || 'medicine',
          name_ar: s.name_ar || '', name_en: s.name_en || '',
          scientific: s.scientific || '', manufacturer: s.manufacturer || '',
          sell_price: r2(s.sell_price || 0), min_qty: Number(s.min_qty) || 0,
          name_key, ...b, created_at: now(), updated_at: now()
        };
        await rq(itemsS.put(item));
        for (const code of s.barcodes || []) {
          await rq(codesS.put({ code: String(code), item_id: s.id, ...b, created_at: now() }));
        }
        if (s.total_qty > 0) {
          await rq(batchesS.put({
            id: uid(), item_id: s.id, qty: s.total_qty, qty_in: s.total_qty,
            expiry: s.next_expiry || '', cost_price: 0, sell_price: null,
            received_at: now(), ...b, created_at: now(), updated_at: now()
          }));
        }
      }
    });
    settingsCache = null;
    return true;
  }

  /* ---------- folder handle (File System Access API) ---------- */
  async function getDirHandle() {
    const row = await tx('meta', 'readonly', t => rq(t.objectStore('meta').get('file_handle')));
    return row ? row.value : null;
  }
  async function setDirHandle(handle) {
    await tx('meta', 'readwrite', t => rq(t.objectStore('meta').put({ key: 'file_handle', value: handle })));
    return handle;
  }
  async function clearDirHandle() {
    await tx('meta', 'readwrite', t => rq(t.objectStore('meta').delete('file_handle')));
  }

  /* Writes the six JSON files into a folder handle (must have 'readwrite' permission). */
  async function writeSnapshotToDir(dirHandle) {
    if (!dirHandle) throw fail('NO_DIR');
    const snap = await buildSnapshot();
    const files = {
      'meta.json':            JSON.stringify(snap.meta, null, 2),
      'inventory.json':       JSON.stringify(snap.inventory, null, 2),
      'sales-cash.json':      JSON.stringify(snap.sales_cash, null, 2),
      'sales-credit.json':    JSON.stringify(snap.sales_credit, null, 2),
      'sales-insurance.json': JSON.stringify(snap.sales_insurance, null, 2),
      'sales-card.json':      JSON.stringify(snap.sales_card, null, 2),
      'compounds.json':       JSON.stringify({ exported_at: now(), compounds: snap.compounds || [] }, null, 2)
    };
    for (const [name, text] of Object.entries(files)) {
      const fh = await dirHandle.getFileHandle(name, { create: true });
      const w  = await fh.createWritable();
      await w.write(text);
      await w.close();
    }
    // also drop a tiny readme so the folder is self-explanatory
    try {
      const readme = await dirHandle.getFileHandle('README.txt', { create: true });
      const w = await readme.createWritable();
      await w.write(
        'Pharma cash — data folder\n' +
        '---------------------------------\n' +
        'meta.json            settings + invoice counter\n' +
        'inventory.json       items, barcodes, batches, stock_moves\n' +
        'sales-cash.json      invoices with pay_type = نقدي\n' +
        'sales-credit.json    invoices with pay_type = آجل\n' +
        'sales-insurance.json invoices with pay_type = تأمين\n' +
        'sales-card.json      invoices with pay_type = بطاقة\n' +
        'compounds.json       compounded prescriptions\n' +
        '\nThe drugs catalog is NOT stored here — it is re-imported from egyptian-drugs.json.\n'
      );
      await w.close();
    } catch (_) {}
    return { folder: dirHandle.name || '(folder)', files: Object.keys(files) };
  }

  /* Reads the six JSON files back from a folder handle. */
  async function readSnapshotFromDir(dirHandle) {
    if (!dirHandle) throw fail('NO_DIR');
    const read = async (name) => {
      try {
        const fh = await dirHandle.getFileHandle(name, { create: false });
        return JSON.parse(await (await fh.getFile()).text());
      } catch (_) { return null; }
    };
    const [meta, inventory, sales_cash, sales_credit, sales_insurance, sales_card, compounds] = await Promise.all([
      read('meta.json'), read('inventory.json'),
      read('sales-cash.json'), read('sales-credit.json'),
      read('sales-insurance.json'), read('sales-card.json'),
      read('compounds.json')
    ]);
    if (!meta || !inventory) throw fail('BAD_FOLDER');
    return {
      meta, inventory, sales_cash, sales_credit, sales_insurance, sales_card,
      compounds: compounds ? (compounds.compounds || []) : []
    };
  }

  /* ---------- hashes for catalog change detection ---------- */
  function catalogHash(text) { return fnv1a(String(text || '')); }

  return {
    TYPES, PAY, uid, norm, isExpired,
    getSettings, saveSettings,
    importDrugs, drugCount, searchDrugs,
    getCatalogMeta, setCatalogMeta, catalogHash,
    addItem, updateItem, linkBarcode, findByBarcode, searchItems,
    receiveStock, removeStock, getStock, getBatches, getMoves, getBarcodes, unlinkBarcode, archiveItem,
    createSale, getSale, lastSales,
    addCompound,
    exportAll, importAll,
    /* new */
    buildSnapshot, restoreFromSnapshot,
    mirrorToLS, restoreFromLS, hasMirror, mirrorSummary,
    getDirHandle, setDirHandle, clearDirHandle,
    writeSnapshotToDir, readSnapshotFromDir
  };
})();