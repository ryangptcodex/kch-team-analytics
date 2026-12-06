const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function loadFirestoreDb(options = {}) {
  const owner = 'owner@example.test';
  const calls = [];
  const logs = [];
  const props = Object.assign({}, options.props || {});
  const store = new Map();
  const sheetData = Object.assign({}, options.sheetData || {});

  const defaultFetch = (url, opts) => {
    const method = (opts.method || 'get').toLowerCase();
    if (method === 'patch') {
      const body = JSON.parse(opts.payload);
      const name = url.replace('https://firestore.googleapis.com/v1/', '');
      const doc = { name, fields: body.fields };
      store.set(name, doc);
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(doc) };
    }
    if (method === 'get') {
      const name = url.replace('https://firestore.googleapis.com/v1/', '');
      if (!store.has(name)) return { getResponseCode: () => 404, getContentText: () => '{}' };
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(store.get(name)) };
    }
    if (method === 'post' && url.endsWith(':commit')) {
      const body = JSON.parse(opts.payload);
      for (const write of body.writes || []) {
        if (write.update) store.set(write.update.name, { name: write.update.name, fields: write.update.fields });
      }
      return { getResponseCode: () => 200, getContentText: () => '{}' };
    }
    if (method === 'post' && url.endsWith(':batchGet')) {
      const body = JSON.parse(opts.payload);
      const out = (body.documents || []).map(name => (store.has(name) ? { found: store.get(name) } : { missing: name }));
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(out) };
    }
    return { getResponseCode: () => 200, getContentText: () => '{}' };
  };

  const c = vm.createContext({
    TIMEZONE: 'Asia/Jakarta',
    KCH_BOOTSTRAP_ADMIN_EMAIL_: owner,
    KCH_TX_REQUEST_SHEET_: '_KCH_TX_REQUESTS',
    KCH_OPERATIONS_: '_KCH_OPERATIONS',
    KCH_OPERATION_HEADERS_: ['operation_id', 'operation_date', 'kind', 'reference_id', 'sales_id', 'reason', 'lines_json', 'amount', 'actor_email', 'created_at'],
    isKchProduction_: () => options.production !== false,
    normalizeKey_: v => String(v || '').trim().toLowerCase(),
    txHash_: text => crypto.createHash('sha256').update(String(text)).digest('hex'),
    txMetadata_: () => options.meta || { _KCH_TX_REQUESTS: {}, SALES_TRANSACTIONS: {}, ATTENDANCE: {} },
    txReceipts_: () => options.receipts || [],
    txHasPending_: rows => rows.some(r => r.state === 'PENDING'),
    txRead_: (_ctx, names) => Object.fromEntries(names.map(n => [n, []])),
    txTable_: (_name, values, headers) => ({ headers: headers || (values[0] || []), rows: [] }),
    archiveEnabled_: () => false,
    filterAuthorizedRows_: (sheetName, rows) => (options.filterAuthorizedRows ? options.filterAuthorizedRows(sheetName, rows) : rows),
    readRawActiveSheetData_: name => sheetData[name] || { headers: ['id'], rows: [] },
    getFirebaseWebConfig_: () => ({ projectId: options.projectId || 'kch-team-analytics-production' }),
    getKchSpreadsheetId_: () => 'prod-sheet',
    getKchSpreadsheet_: () => ({ getId: () => 'prod-sheet', getSheetByName: () => null }),
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    Session: {
      getActiveUser: () => ({ getEmail: () => options.active ?? owner }),
      getEffectiveUser: () => ({ getEmail: () => options.effective ?? owner })
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getId: () => options.source || 'prod-sheet', getSheetByName: () => null })
    },
    ScriptApp: { getOAuthToken: () => 'secret-oauth-token' },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (Object.prototype.hasOwnProperty.call(props, k) ? props[k] : null),
        setProperty: (k, v) => { props[k] = String(v); },
        deleteProperty: k => { delete props[k]; }
      })
    },
    Utilities: {
      formatDate: () => options.nowWib || '2026-12-07 01:00:00',
      newBlob: str => ({ getBytes: () => Buffer.from(String(str), 'utf8') })
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        calls.push({ url, opts });
        if (options.fetch) return options.fetch(url, opts, defaultFetch);
        return defaultFetch(url, opts);
      }
    },
    console: { log: s => logs.push(s) }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'firestore-db.gs'), 'utf8'), c);
  return { c, calls, logs, props, store };
}

test('fsEncodeFields_ and fsDecodeFields_ round-trip supported types', () => {
  const { c } = loadFirestoreDb();
  const sample = {
    str: 'KCH Lhokseumawe',
    intVal: 42,
    floatVal: 12.75,
    boolVal: true,
    nil: null,
    list: ['a', 2, false],
    nested: { code: 'PRD-01', qty: 10 }
  };
  assert.deepEqual(JSON.parse(JSON.stringify(c.fsDecodeFields_(c.fsEncodeFields_(sample)))), sample);
});

test('cekKoneksiFirestore writes and reads back health document without leaking token', () => {
  const { c, calls, logs } = loadFirestoreDb();
  const result = c.cekKoneksiFirestore();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'FIRESTORE_CONNECTED');
  assert.equal(calls.length, 2);
  assert.doesNotMatch(logs.join(''), /secret-oauth-token|Bearer/);
});

test('cekKoneksiFirestore denies non-admin, non-production, or wrong spreadsheet before HTTP call', () => {
  for (const opts of [
    { active: '' },
    { active: 'sales@example.test' },
    { production: false },
    { source: 'other-sheet' },
    { projectId: 'kch-team-analytics---uji-coba' }
  ]) {
    const { c, calls, logs } = loadFirestoreDb(opts);
    assert.throws(() => c.cekKoneksiFirestore(), /ACCESS_DENIED|belum terkonfirmasi/);
    assert.equal(calls.length, 0);
    assert.equal(logs.length, 0);
  }
});

test('cekKoneksiFirestore returns actionable Indonesian guidance on scope or 404 errors', () => {
  const scopeEnv = loadFirestoreDb({
    fetch: () => ({
      getResponseCode: () => 403,
      getContentText: () => JSON.stringify({
        error: {
          status: 'PERMISSION_DENIED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }]
        }
      })
    })
  });
  assert.throws(() => scopeEnv.c.cekKoneksiFirestore(), /ACCESS_TOKEN_SCOPE_INSUFFICIENT.*datastore/);

  const notFoundEnv = loadFirestoreDb({
    fetch: () => ({
      getResponseCode: () => 404,
      getContentText: () => JSON.stringify({ error: { status: 'NOT_FOUND' } })
    })
  });
  assert.throws(() => notFoundEnv.c.cekKoneksiFirestore(), /Database \(default\) Firestore belum dibuat/);
});

test('sinkronkanSheetsKeFirestore, bandingkanSheetsDanFirestore, and aktifkanBacaFirestore work end-to-end with safety interlock', () => {
  const sheetData = {
    PRODUCTS: { headers: ['product_id', 'product_name'], rows: [{ product_id: 'P1', product_name: 'Kopi' }] },
    SALES: { headers: ['sales_id', 'full_name'], rows: [{ sales_id: 'S1', full_name: 'Budi' }, { sales_id: 'S2', full_name: 'Andi' }] }
  };
  const { c, props } = loadFirestoreDb({ sheetData });

  // Before sync, activation MUST be blocked because parity fails
  assert.throws(() => c.aktifkanBacaFirestore(), /Aktivasi ditahan/);
  assert.equal(c.fsReadEnabled_(), false);

  // Sync all tables
  const syncRes = c.sinkronkanSheetsKeFirestore();
  assert.equal(syncRes.status, 'FIRESTORE_SYNC_OK');
  assert.equal(syncRes.counts.PRODUCTS, 1);
  assert.equal(syncRes.counts.SALES, 2);

  // Parity matches 100%
  const parity = c.bandingkanSheetsDanFirestore();
  assert.equal(parity.ok, true);
  assert.equal(parity.status, 'PARITY_100_PERCENT_MATCH');

  // Now activation succeeds
  const act = c.aktifkanBacaFirestore();
  assert.equal(act.status, 'FIRESTORE_READ_ENABLED');
  assert.equal(props.KCH_FIRESTORE_READ_ENABLED, '1');
  assert.equal(c.fsReadEnabled_(), true);

  // Instant rollback works
  const off = c.nonaktifkanBacaFirestore();
  assert.equal(off.status, 'FIRESTORE_READ_DISABLED_FALLBACK_SHEETS');
  assert.equal(c.fsReadEnabled_(), false);
});

test('fsChunkRows_ splits large tables and fsPreloadTables_ reassembles them accurately', () => {
  const bigRows = Array.from({ length: 40 }, (_, i) => ({ id: 'R' + i, text: 'X'.repeat(50) }));
  const { c } = loadFirestoreDb({
    sheetData: { PRODUCTS: { headers: ['id', 'text'], rows: bigRows } }
  });
  c.KCH_FIRESTORE_CHUNK_BYTES_ = 600;
  c.sinkronkanSheetsKeFirestore();
  c.aktifkanBacaFirestore();
  c.KCH_FS_REQ_CACHE_ = null;

  const loaded = c.fsReadTableForApp_('PRODUCTS', true);
  assert.equal(loaded.rows.length, 40);
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.rows[39])), bigRows[39]);
});

test('fsReadTableForApp_ applies authorization filtering and falls back to null on dirty tables', () => {
  const sheetData = {
    SALES: { headers: ['sales_id'], rows: [{ sales_id: 'S1' }, { sales_id: 'S2' }] }
  };
  const { c } = loadFirestoreDb({
    sheetData,
    filterAuthorizedRows: (_name, rows) => rows.filter(r => r.sales_id === 'S1')
  });
  c.sinkronkanSheetsKeFirestore();
  c.aktifkanBacaFirestore();
  c.KCH_FS_REQ_CACHE_ = null;

  const authorized = c.fsReadTableForApp_('SALES', true);
  assert.deepEqual(JSON.parse(JSON.stringify(authorized.rows)), [{ sales_id: 'S1' }]);

  // Dirty table must return null so caller falls back to Google Sheets instead of stale data
  c.fsMarkDirtyTables_(['SALES']);
  assert.equal(c.fsReadTableForApp_('SALES', true), null);
});

test('sinkronkanSheetsKeFirestore blocks while PENDING transaction receipt exists', () => {
  const { c } = loadFirestoreDb({ receipts: [{ state: 'PENDING' }] });
  assert.throws(() => c.sinkronkanSheetsKeFirestore(), /PENDING/);
});

test('fsSyncAfterApiWrite_ marks table dirty if Firestore write fails without throwing', () => {
  let failCommits = false;
  const { c, props } = loadFirestoreDb({
    fetch: (url, opts, fallback) => {
      if (failCommits && url.endsWith(':commit')) {
        return { getResponseCode: () => 503, getContentText: () => '{}' };
      }
      return fallback(url, opts);
    }
  });
  c.sinkronkanSheetsKeFirestore();
  failCommits = true;
  // Must NOT throw when dual-write encounters transient Firestore error
  c.fsSyncAfterApiWrite_('saveTodayPlan', { success: true });
  const dirty = JSON.parse(props.KCH_FIRESTORE_DIRTY_TABLES || '[]');
  assert.ok(dirty.includes('TODAY_PLAN'));
  assert.ok(dirty.includes('ACTIVITY_LOGS'));
});
