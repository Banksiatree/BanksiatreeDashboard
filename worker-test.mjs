// Exercises the real worker.js router directly in plain Node (no wrangler/
// workerd), with an in-memory KV mock standing in for env.TOKENS and a
// mocked global fetch standing in for Xero/Gmail's real APIs. Rebuilt from
// scratch after the original ~90-assertion suite was lost to scratchpad
// rotation - this pass focuses on locking in every real bug found and fixed
// during that live-debugging session, plus a baseline smoke pass over the
// pre-existing endpoints (Owner Input, Budget, What-If, POS aggregation).
//
// UPDATE: the Gmail/OOLIO PDF pipeline (fetchGmailOolioReport) IS now
// covered end-to-end (see the "oolio backlog" test below) - unpdf is a
// real installed dependency here, not mocked, so a small hand-built PDF
// (makeSimplePdf) round-trips through the actual getDocumentProxy/
// extractText call exactly like a real emailed report would. Only the
// mocked layer is Gmail's own HTTP API (messages.list/get, attachments.get)
// and the PDF content itself (synthetic numbers, not a captured real
// report) - the parsing/merge code underneath is exercised for real.
// worker.js still doesn't export internal functions, so this all runs
// through the real HTTP router (/api/gmail/check, worker.scheduled()),
// same as everything else in this file.
//
// HOW TO RUN: worker.js has a top-level `import dashboardHtml from
// './dashboard.html'` that plain Node can't resolve on its own (Cloudflare's
// build handles it via the `rules` entry in wrangler.toml) - so run this
// against a stubbed copy, not worker.js directly:
//
//   sed "s|import dashboardHtml from './dashboard.html';|const dashboardHtml = '<html></html>';|" worker.js > .worker-under-test.mjs
//   sed "s|import worker from './worker.js';|import worker from './.worker-under-test.mjs';|" worker-test.mjs > .worker-test-run.mjs
//   node .worker-test-run.mjs
//   rm .worker-under-test.mjs .worker-test-run.mjs

import worker from './worker.js';
import fs from 'node:fs';

// Every test that mocks Xero calls needs a valid-looking OAuth token in KV
// first - getValidAccessToken throws (401) before fetch is ever called
// otherwise, which silently no-ops the whole call rather than failing loud.
function xeroKv(extra) {
  return makeKV({
    'tokens:accounting': JSON.stringify({ access_token: 'fake-token', expires_at: Date.now() + 3600000 }),
    ...(extra || {})
  });
}

// Same idea as xeroKv, for Gmail's own OAuth token.
function gmailKv(extra) {
  return makeKV({
    'tokens:gmail': JSON.stringify({ access_token: 'fake-gmail-token', expires_at: Date.now() + 3600000 }),
    ...(extra || {})
  });
}

function ddmmyyyy(iso) {
  const [y, m, d] = iso.split('-');
  return d + '/' + m + '/' + y;
}

function bytesToBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Hand-built minimal one-page PDF (uncompressed content stream, one row of
// Tj calls) - a real PDF unpdf's getDocumentProxy/extractText can actually
// decode, not a fake byte blob. Verified standalone that extractText round-
// trips these lines back out in order, one per '\n'.
function makeSimplePdf(lines) {
  const fontSize = 10, lineHeight = 12, top = 700;
  let content = 'BT /F1 ' + fontSize + ' Tf\n';
  lines.forEach((line, i) => {
    const y = top - i * lineHeight;
    const esc = String(line).replace(/([()\\])/g, '\\$1');
    content += '1 0 0 1 50 ' + y + ' Tm (' + esc + ') Tj\n';
  });
  content += 'ET';
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) { offsets.push(pdf.length); pdf += o; }
  const xrefStart = pdf.length;
  pdf += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= objs.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefStart + '\n%%EOF';
  return new Uint8Array(Buffer.from(pdf, 'latin1'));
}

// Matches the real "Reporting Groups.pdf" layout parseOolioReportingGroupsPdf
// expects: a "From:"/"To:" header (Australian date order) and a header row
// containing both "Reporting Group" and "Quantity", then one data row per
// group with its 6 trailing money columns.
function oolioReportingGroupsPdf(fromIso, toIso, rows) {
  const lines = [
    'Reporting Groups',
    'From: ' + ddmmyyyy(fromIso) + ' 00:00',
    'To: ' + ddmmyyyy(toIso) + ' 23:59',
    'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax'
  ];
  rows.forEach((r) => {
    lines.push(r.name + ' ' + r.qty + ' $' + r.gross.toFixed(2) + ' $' + r.discount.toFixed(2) + ' $' + r.surcharge.toFixed(2) + ' $' + r.net.toFixed(2) + ' $' + r.tax.toFixed(2) + ' $' + r.netExTax.toFixed(2));
  });
  lines.push('Created By: test');
  return makeSimplePdf(lines);
}

// Matches "Sales Summary.pdf": the literal "Sales Summary" header, then the
// first integer-followed-by-$amount pair anywhere after it is the count.
function oolioSalesSummaryPdf(count) {
  return makeSimplePdf(['Sales Summary', 'The Banksia Tree Cafe', count + ' $1000.00 $0.00 $0.00 $1000.00 $0.00 $1000.00']);
}

// Pins "now" for the code under test (new Date(), Date.now()). The Cash
// Split quarter logic depends on the real calendar - whether the latest
// quarter has settled yet - so those tests run at a fixed date instead of
// quietly changing meaning as the real date moves on.
const RealDate = Date;
function useFixedDate(iso) {
  const FIXED = new RealDate(iso + 'T12:00:00Z').getTime();
  global.Date = class extends RealDate {
    constructor(...a) { if (a.length === 0) super(FIXED); else super(...a); }
    static now() { return FIXED; }
  };
}
function restoreDate() { global.Date = RealDate; }

function gmailMessageFull(from, subject, attachments) {
  return {
    payload: {
      headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }],
      parts: attachments.map((a) => ({ filename: a.filename, body: { attachmentId: a.attachmentId } }))
    }
  };
}

function makeKV(seed) {
  const store = new Map(Object.entries(seed || {}));
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
    async list(opts) {
      const prefix = (opts && opts.prefix) || '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    },
    _dump() { return Object.fromEntries(store.entries()); },
    _store: store
  };
}

let failures = 0, passes = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.log('FAIL: ' + msg); }
  else { passes++; console.log('ok: ' + msg); }
}

// ---- Mock fetch: matches by URL substring, checked in registration order ----
function makeMockFetch(routes) {
  return async (url, init) => {
    const u = typeof url === 'string' ? url : url.url;
    for (const r of routes) {
      if (u.includes(r.match)) {
        const body = typeof r.body === 'function' ? r.body(u, init) : r.body;
        const status = (typeof r.status === 'function' ? r.status(u, init) : r.status) || 200;
        return {
          ok: status < 400,
          status,
          headers: { get: (n) => (r.headers && r.headers[n]) || null },
          json: async () => body,
          text: async () => JSON.stringify(body)
        };
      }
    }
    throw new Error('unmocked fetch: ' + u);
  };
}

const PASSCODE = 'test-passcode-123';

async function login(env) {
  const res = await worker.fetch(new Request('https://x/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode: PASSCODE })
  }), env);
  const setCookie = res.headers.get('Set-Cookie') || '';
  const m = /vd_session=([^;]+)/.exec(setCookie);
  return m ? 'vd_session=' + m[1] : null;
}

async function authedFetch(env, cookie, path, init) {
  return worker.fetch(new Request('https://x' + path, {
    ...(init || {}),
    headers: { ...(init && init.headers), Cookie: cookie }
  }), env);
}

// Real Xero P&L report shape, using the REAL account names confirmed live
// against the owner's actual Chart of Accounts tonight - not synthetic.
function xeroPLReport({ boh, foh, retail, revenue, wages, opex, ownerWages }) {
  return {
    Reports: [{
      Rows: [
        { RowType: 'Section', Title: 'Income', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Eftpos Sales' }, { Value: String(revenue) }] },
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Income' }, { Value: String(revenue) }] }
        ]},
        { RowType: 'Section', Title: 'Less Cost of Sales', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Bakery' }, { Value: String(boh) }] },
          { RowType: 'Row', Cells: [{ Value: 'Beer, wine & spirits' }, { Value: String(foh) }] },
          { RowType: 'Row', Cells: [{ Value: 'Retail Goods' }, { Value: String(retail) }] },
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Cost of Sales' }, { Value: String(boh + foh + retail) }] }
        ]},
        { RowType: 'Section', Title: null, Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Gross Profit' }, { Value: String(revenue - boh - foh - retail) }] }
        ]},
        { RowType: 'Section', Title: 'Plus Other Income', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Interest income' }, { Value: '0' }] },
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Other Income' }, { Value: '0' }] }
        ]},
        { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Wages & salaries - Staff Wages' }, { Value: String(wages) }] },
          { RowType: 'Row', Cells: [{ Value: 'Our Wages' }, { Value: String(ownerWages) }] },
          { RowType: 'Row', Cells: [{ Value: 'Rent' }, { Value: String(opex) }] },
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Operating Expenses' }, { Value: String(wages + ownerWages + opex) }] }
        ]},
        { RowType: 'Section', Title: null, Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Net Profit' }, { Value: '0.00' }] }
        ]}
      ]
    }]
  };
}

async function main() {
  // ---- Setup / session ----
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const cookie = await login(env);
    assert(!!cookie, 'setup: passcode login issues a session cookie');
    const res = await authedFetch(env, cookie, '/api/history?from=2026-01-01&to=2026-01-01');
    assert(res.status === 200, 'setup: session cookie authorises a real API call');
  }
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const res = await worker.fetch(new Request('https://x/api/history?from=2026-01-01&to=2026-01-01'), env);
    assert(res.status === 401, 'unauthenticated request is rejected');
  }

  // ================================================================
  // BUG #1: COGS BOH/FOH must classify by real account NAME, not a
  // food/beverage keyword guess (Bakery/Drystore/Consumables etc never
  // matched "food"; confirmed against the owner's real Chart of Accounts).
  // ================================================================
  {
    const env = {
      TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 4544.95, foh: 1777.42, retail: 0, revenue: 26480.16, wages: 8977.33, opex: 3642.39, ownerWages: 3702 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/pl?from=2026-08-24&to=2026-08-30');
    const json = await res.json();
    assert(json.available === true, 'COGS: /api/pl call succeeds');
    assert(json.cogs && json.cogs.boh === 4544.95, 'COGS: "Bakery" (real account name) classified as BOH, got ' + (json.cogs && json.cogs.boh));
    assert(json.cogs && json.cogs.foh === 1777.42, 'COGS: "Beer, wine & spirits" classified as FOH, got ' + (json.cogs && json.cogs.foh));
    assert(json.cogs && json.cogs.retail === 0, 'COGS: "Retail Goods" classified as retail (zero this week)');
  }

  // ================================================================
  // BUG #2: wages tracking category is literally named "Labour", not
  // "4 Labour" - confirmed live via GET TrackingCategories against the
  // owner's real org.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      // the wage split is pulled on the PAYROLL window (period + 4 days, Fri-Thu: 28 Aug - 3 Sep), same as History
      { match: 'Reports/ProfitAndLoss?fromDate=2026-08-28&toDate=2026-09-03&trackingCategoryID', body: {
        Reports: [{ Rows: [
          { RowType: 'Header', Cells: [{ Value: '' }, { Value: 'Admin' }, { Value: 'BOH' }, { Value: 'FOH' }] },
          { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [
            { RowType: 'Row', Cells: [{ Value: 'Wages & salaries' }, { Value: '444' }, { Value: '4713.53' }, { Value: '3819.56' }] }
          ]}
        ]}]
      }},
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 8977.33, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [{ Name: 'Labour', Status: 'ACTIVE', TrackingCategoryID: 'cat-1', Options: [{ Name: 'Admin', Status: 'ACTIVE' }, { Name: 'BOH', Status: 'ACTIVE' }, { Name: 'FOH', Status: 'ACTIVE' }] }] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/pl?from=2026-08-24&to=2026-08-30');
    const json = await res.json();
    assert(json.wages && json.wages.splitAvailable === true, 'wages: "Labour" category found, split available');
    assert(json.wages && json.wages.kitchenBoh === 4713.53, 'wages: BOH column read correctly, got ' + (json.wages && json.wages.kitchenBoh));
    assert(json.wages && json.wages.foh === 3819.56, 'wages: FOH column read correctly, got ' + (json.wages && json.wages.foh));
  }
  {
    // A category literally named "4 Labour" must NOT match - would prove
    // the old substring bug (or an over-broad one) is back.
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [{ Name: 'Something Else', Status: 'ACTIVE', TrackingCategoryID: 'cat-9', Options: [] }] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/pl?from=2026-08-24&to=2026-08-30');
    const json = await res.json();
    assert(json.wages && json.wages.splitAvailable === false, 'wages: no "labour"-matching category -> split unavailable, not silently wrong');
  }

  // ================================================================
  // BUG #3: wages posting-lag - payroll for a trading week is POSTED
  // (dated in Xero) 3 days after the week ends, so saveHistorySnapshot
  // must query wages on a window shifted +3 days from the plain week.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    const seenWagesUrls = [];
    global.fetch = makeMockFetch([
      { match: 'trackingCategoryID', body: (url) => { seenWagesUrls.push(url); return { Reports: [{ Rows: [
        { RowType: 'Header', Cells: [{ Value: '' }, { Value: 'BOH' }, { Value: 'FOH' }] },
        { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Wages' }, { Value: '1000' }, { Value: '2000' }] }
        ]}
      ]}]}; } },
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 3000, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [{ Name: 'Labour', Status: 'ACTIVE', TrackingCategoryID: 'cat-1', Options: [] }] } },
    ]);
    const cookie = await login(env);
    // 2026-08-17 is a Monday (week ending 2026-08-23) - payroll should be
    // queried on 2026-08-21 to 2026-08-27 (both dates +4: Friday to Thursday,
    // so a Thursday pay run after a Monday public holiday still counts).
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    const wagesUrl = seenWagesUrls[0] || '';
    assert(wagesUrl.includes('fromDate=2026-08-21'), 'wages lag: shifted window starts Fri 2026-08-21 (week start +4), got ' + wagesUrl);
    assert(wagesUrl.includes('toDate=2026-08-27'), 'wages lag: shifted window ends Thu 2026-08-27 (week end +4), got ' + wagesUrl);
  }

  // ================================================================
  // BUG #4: revenue-by-channel must NEVER be touched by a live Xero
  // pull - explicit owner instruction. A week with existing revenue data
  // must keep it unchanged after Run the Numbers; a brand-new week must
  // get no revenue field written by this path at all.
  // ================================================================
  {
    const env = {
      TOKENS: makeKV({
        'xero:tenantId': 'tenant-1',
        'history:week:2026-08-17': JSON.stringify({ week: '2026-08-17', weekEnding: '2026-08-23', source: 'live', revenueSource: 'oolio', revenue: { food: 14526.02, bev: 7573.89, uber: 0, event: 475, retail: 316.81 } })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.revenue.food === 14526.02, 'revenue protection: existing OOLIO-sourced revenue untouched by a live pull, got ' + JSON.stringify(rec.revenue));
  }
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.revenue === undefined, 'revenue protection: a brand-new week gets NO revenue field from a live pull at all, got ' + JSON.stringify(rec.revenue));
  }

  // ================================================================
  // BUG #5: mergeHistoryWeek must not let a patch's null fields
  // overwrite real data already sitting in a nested object (revenue/
  // cogs/wages) - a null means "unknown this time", not "erase it".
  // Exercised via two back-to-back apiOwnerWages calls: first with a
  // real COGS result, second with a report that returns nothing for
  // retail (simulating an empty/failed classification), confirming
  // food/bev survive untouched while a genuinely-provided 0 still lands.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 4544.95, foh: 1777.42, retail: 250, revenue: 26480.16, wages: 8977.33, opex: 3642.39, ownerWages: 3702 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    let rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.cogs.food === 4544.95 && rec.cogs.retail === 250, 'null-merge: first pull writes real cogs values, got ' + JSON.stringify(rec.cogs));
    assert(Array.isArray(rec.opexLines) && rec.opexLines.length === 1 && rec.opexLines[0].label === 'Rent' && rec.opexLines[0].value === 3642.39,
      'opex breakdown: a live pull captures itemised opexLines (Rent), not just the total, got ' + JSON.stringify(rec.opexLines));

    // Second pull: COGS report now shows retail with no matching account at
    // all this time (retail: 0) - food/bev should update, and the merge
    // itself should never null anything out (walkXeroCogsSplit always
    // returns numbers, never null, so this mainly locks in that contract).
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 5000, foh: 1800, retail: 0, revenue: 27000, wages: 9000, opex: 3700, ownerWages: 3700 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.cogs.food === 5000 && rec.cogs.retail === 0, 'null-merge: second pull updates cleanly, no stale/doubled values, got ' + JSON.stringify(rec.cogs));
  }

  useFixedDate('2026-12-15'); // all four quarters (Oct 2025 - Sep 2026) are settled by then
  // ================================================================
  // BUG #6: Cash Split rates must come from the last 4 completed
  // quarters (a rolling year), not just the single most recent one -
  // a strong/weak single quarter was skewing the derived rate.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    const seenUrls = [];
    global.fetch = makeMockFetch([
      { match: 'BankTransactions', body: (url) => { seenUrls.push(url); return { BankTransactions: [] }; } },
      { match: 'Payments', body: { Payments: [] } },
      { match: 'Reports/ProfitAndLoss', body: (url) => { seenUrls.push(url); return xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }); } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/cashsplit');
    const json = await res.json();
    assert(json.available === true, 'cashsplit: call succeeds');
    assert(json.period && json.period.label && json.period.label.includes('4 completed quarters'), 'cashsplit: period label says "4 completed quarters", got ' + (json.period && json.period.label));
    // ProfitAndLoss is now fetched per-quarter (fetchXeroPLOverRange, cached
    // the same way as GST below) rather than one 12-month call, so each
    // individual call should span ~3 months, not ~12 - and there should be
    // exactly 4 of them (one per quarter), covering the full rolling year
    // between them.
    const plUrls = seenUrls.filter((u) => u.includes('ProfitAndLoss'));
    assert(plUrls.length === 4, 'cashsplit: ProfitAndLoss fetched once per quarter (4 calls), got ' + plUrls.length);
    const fromMatch = /fromDate=(\d{4}-\d{2}-\d{2})/.exec(plUrls[0] || '');
    const toMatch = /toDate=(\d{4}-\d{2}-\d{2})/.exec(plUrls[0] || '');
    if (fromMatch && toMatch) {
      const months = (new Date(toMatch[1]) - new Date(fromMatch[1])) / (1000 * 60 * 60 * 24 * 30);
      assert(months > 2 && months < 4, 'cashsplit: each ProfitAndLoss call spans ~1 quarter (~3 months), got ' + fromMatch[1] + ' to ' + toMatch[1]);
    } else {
      assert(false, 'cashsplit: could not find a ProfitAndLoss date range to check');
    }
  }

  // ================================================================
  // BUG #6b: widening GST to 4 quarters made Cash Split page through
  // ~4x more BankTransactions/Payments every single load, tripping
  // Xero's own rate limit live (confirmed: HTTP 429). A completed
  // quarter's G1/1A/1B never changes once the quarter is over, so each
  // quarter must be cached and a second load must not re-fetch any
  // quarter it already has.
  //
  // BUG #6c: the COGS/Cash rate section (ProfitAndLoss) widened to the
  // same 4-quarter window but never got the same caching - it was still
  // fetching fresh, uncached, on every load ("COGS/Cash rate: HTTP 429"
  // reported live even after the GST fix shipped). Same fix, same test
  // shape: cold load = 1 ProfitAndLoss call per quarter, warm load = 0.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    let gstCallCount = 0, plCallCount = 0;
    global.fetch = makeMockFetch([
      { match: 'BankTransactions', body: () => { gstCallCount++; return { BankTransactions: [] }; } },
      { match: 'Payments', body: () => { gstCallCount++; return { Payments: [] }; } },
      { match: 'Reports/ProfitAndLoss', body: () => { plCallCount++; return xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }); } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/cashsplit');
    const firstLoadCalls = gstCallCount;
    assert(firstLoadCalls === 16, 'cashsplit: first (cold-cache) load makes 4 Xero calls per quarter x 4 quarters = 16, got ' + firstLoadCalls);
    assert(plCallCount === 4, 'cashsplit: first (cold-cache) load makes 1 ProfitAndLoss call per quarter x 4 quarters = 4, got ' + plCallCount);

    gstCallCount = 0; plCallCount = 0;
    await authedFetch(env, cookie, '/api/cashsplit');
    assert(gstCallCount === 0, 'cashsplit: second load re-fetches nothing - every quarter already cached, got ' + gstCallCount + ' calls');
    assert(plCallCount === 0, 'cashsplit: second load re-fetches no ProfitAndLoss either - every quarter already cached, got ' + plCallCount + ' calls');
  }

  // ================================================================
  // BUG #7: Cash Split Net Profit = Gross Profit + Other Income -
  // Operating Expenses, excluding ONLY "Distribution of profit" - not
  // Xero's own "Net Profit" line (which is always $0 for this business,
  // confirmed live: Distribution of profit sweeps all profit out as an
  // expense), and NOT a reconstruction that also excludes Wages/Owner
  // wages (those must stay inside Opex as real costs).
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    // Real numbers from the owner's actual (annual) report, divided by 4:
    // apiCashSplit now fetches ProfitAndLoss per-quarter and sums the 4
    // calls (fetchXeroPLOverRange, cached the same way as GST), and this
    // mock returns the same body for every quarter regardless of its
    // date range - so each "quarter" here carries exactly a quarter's
    // share of the real annual figures, and the 4 identical quarters sum
    // back to the real annual totals asserted below.
    const quarterReport = {
      Reports: [{ Rows: [
        { RowType: 'Section', Title: 'Income', Rows: [
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Income' }, { Value: '309619.8525' }] }
        ]},
        { RowType: 'Section', Title: 'Less Cost of Sales', Rows: [
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Cost of Sales' }, { Value: '72488.69' }] }
        ]},
        { RowType: 'Section', Title: null, Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Gross Profit' }, { Value: '237131.1625' }] }
        ]},
        { RowType: 'Section', Title: 'Plus Other Income', Rows: [
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Other Income' }, { Value: '3326.18' }] }
        ]},
        { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Distribution of profit' }, { Value: '25359.8975' }] },
          { RowType: 'Row', Cells: [{ Value: 'Our Wages' }, { Value: '35945.485' }] },
          { RowType: 'Row', Cells: [{ Value: 'Everything else' }, { Value: '179151.96' }] },
          { RowType: 'SummaryRow', Cells: [{ Value: 'Total Operating Expenses' }, { Value: '240457.3425' }] }
        ]},
        { RowType: 'Section', Title: null, Rows: [
          { RowType: 'Row', Cells: [{ Value: 'Net Profit' }, { Value: '0.00' }] }
        ]}
      ]}]
    };
    global.fetch = makeMockFetch([
      { match: 'BankTransactions', body: { BankTransactions: [] } },
      { match: 'Payments', body: { Payments: [] } },
      { match: 'Reports/ProfitAndLoss', body: quarterReport }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/cashsplit');
    const json = await res.json();
    assert(json.pl && Math.abs(json.pl.netProfit - 101439.59) < 0.01, 'cashsplit netProfit = Gross Profit + Other Income - Opex(excl. Distribution of profit), got ' + (json.pl && json.pl.netProfit));
    const expectedPct = 101439.59 / 948524.65;
    assert(json.pl && Math.abs(json.pl.cashPctRaw - expectedPct) < 0.0001, 'cashsplit cashPctRaw ~10.7%, got ' + (json.pl && (json.pl.cashPctRaw * 100).toFixed(2) + '%'));
  }

  restoreDate();

  // ================================================================
  // BUG #8: "Bank feeds" in History means Xero's Total Trading Income
  // (accrual), not real cash BankTransactions receipts.
  // ================================================================
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 22872, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23');
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.bankFeeds === 22872, 'Bank feeds = Total Trading Income (P&L revenue), got ' + rec.bankFeeds);
  }

  // ================================================================
  // BUG #9: P&L's transaction count must come from the exact same
  // History covers figures, not a separate POS-webhook count - the two
  // tabs disagreed live for the same month (2953 vs 3344) because they
  // used two different sources for what should be one number.
  // ================================================================
  {
    const env = {
      TOKENS: xeroKv({
        'xero:tenantId': 'tenant-1',
        'history:week:2026-08-03': JSON.stringify({ week: '2026-08-03', weekEnding: '2026-08-09', source: 'live', covers: 700 }),
        'history:week:2026-08-10': JSON.stringify({ week: '2026-08-10', weekEnding: '2026-08-16', source: 'live', covers: 663 }),
        'history:week:2026-08-17': JSON.stringify({ week: '2026-08-17', weekEnding: '2026-08-23', source: 'live', covers: 743 }),
        // weekEnding is in July, genuinely outside the requested August
        // range - must not be summed in.
        'history:week:2026-07-20': JSON.stringify({ week: '2026-07-20', weekEnding: '2026-07-26', source: 'live', covers: 9999 })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/pl?from=2026-08-01&to=2026-08-31');
    const json = await res.json();
    assert(json.transactions && json.transactions.actual === 700 + 663 + 743, 'P&L transactions = sum of History covers for weeks ending in August, got ' + (json.transactions && json.transactions.actual));
  }
  {
    // No history data for the period at all -> null, not a silent 0 or a
    // leftover POS-webhook number.
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/pl?from=2026-08-01&to=2026-08-31');
    const json = await res.json();
    assert(json.transactions && json.transactions.actual === null, 'P&L transactions is null (not 0) when History has nothing for the period, got ' + (json.transactions && json.transactions.actual));
  }

  // ================================================================
  // BUG #10: What-If's baseline transaction count had the exact same
  // POS-webhook-vs-History mismatch as P&L (BUG #9) - its Avg Spend
  // baseline (Revenue / Transactions) would come out inflated whenever
  // the old source undercounted.
  // ================================================================
  {
    const env = {
      TOKENS: xeroKv({
        'xero:tenantId': 'tenant-1',
        'history:week:2026-08-03': JSON.stringify({ week: '2026-08-03', weekEnding: '2026-08-09', source: 'live', covers: 700 }),
        'history:week:2026-08-10': JSON.stringify({ week: '2026-08-10', weekEnding: '2026-08-16', source: 'live', covers: 663 }),
        'history:week:2026-08-17': JSON.stringify({ week: '2026-08-17', weekEnding: '2026-08-23', source: 'live', covers: 743 }),
        'history:week:2026-08-24': JSON.stringify({ week: '2026-08-24', weekEnding: '2026-08-30', source: 'live', covers: 684 })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 22000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/whatif?from=2026-08-03&to=2026-08-30');
    const json = await res.json();
    assert(json.transactions === 700 + 663 + 743 + 684, 'What-If transactions = sum of History covers for the 4-week window, got ' + json.transactions);
  }

  // ================================================================
  // BUG #11: staff hours and notes must reach History immediately when
  // saved from Owner Input, not only the next time a Xero pull happens
  // to run for that week - owner reported hours "not saving", which was
  // really "saved, but never propagated" since the two only used to sync
  // at Run-the-Numbers time. Covers both a genuinely brand-new week (no
  // history:week: record at all yet) and an existing live week (must not
  // clobber its other fields).
  // ================================================================
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerinput/staffhours', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ week: '2026-09-07', staffHours: 231 }) });
    let rec = JSON.parse(env.TOKENS._store.get('history:week:2026-09-07'));
    assert(rec && rec.wages && rec.wages.hours === 231, 'staff hours reach a brand-new week\'s History record immediately, got ' + JSON.stringify(rec));

    await authedFetch(env, cookie, '/api/ownerinput/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ week: '2026-09-07', notes: 'quiet week' }) });
    rec = JSON.parse(env.TOKENS._store.get('history:week:2026-09-07'));
    assert(rec.notes === 'quiet week', 'notes reach History immediately too, got ' + rec.notes);
    assert(rec.wages && rec.wages.hours === 231, 'saving notes afterward does not clobber the hours saved moments earlier, got ' + JSON.stringify(rec.wages));
  }
  {
    // An existing live week with real wages/cogs already on it - staff
    // hours saved afterward must land without disturbing anything else.
    const env = {
      TOKENS: makeKV({
        'history:week:2026-08-31': JSON.stringify({ week: '2026-08-31', weekEnding: '2026-09-06', source: 'live', wages: { kitchen: 4000, foh: 3000, total: 7500 }, cogs: { food: 2000, bev: 800, retail: 0 } })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerinput/staffhours', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ week: '2026-08-31', staffHours: 245.5 }) });
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-31'));
    assert(rec.wages.hours === 245.5, 'staff hours land on an already-live week, got ' + rec.wages.hours);
    assert(rec.wages.kitchen === 4000 && rec.wages.total === 7500, 'that week\'s existing wages figures are untouched, got ' + JSON.stringify(rec.wages));
    assert(rec.cogs.food === 2000, 'that week\'s existing cogs is untouched too, got ' + JSON.stringify(rec.cogs));
  }

  // ================================================================
  // BUG #11b: the one-time backfill must retroactively push EVERY
  // already-entered ownerinput:staffhours/notes key into History, not
  // just newly-saved ones - owner reported months of previously-entered
  // hours missing from History entirely (only one stray week per month
  // showing, wherever a Xero pull happened to run after hours were
  // typed in).
  // ================================================================
  {
    const env = {
      TOKENS: makeKV({
        'ownerinput:staffhours:2026-08-03': JSON.stringify({ staffHours: 240 }),
        'ownerinput:staffhours:2026-08-10': JSON.stringify({ staffHours: 255 }),
        'ownerinput:staffhours:2026-09-07': JSON.stringify({ staffHours: 231 }),
        'ownerinput:notes:2026-08-03': JSON.stringify({ notes: 'busy long weekend' }),
        // Already has real wages/cogs from a live Xero pull - backfill
        // must add hours without disturbing them.
        'history:week:2026-08-10': JSON.stringify({ week: '2026-08-10', weekEnding: '2026-08-16', source: 'live', wages: { kitchen: 4000, foh: 3000, total: 7000 } })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/ownerinput/backfill-history');
    const json = await res.json();
    assert(json.ok === true && json.hoursBackfilled === 3, 'backfill reports 3 weeks of hours pushed, got ' + JSON.stringify(json));
    assert(json.notesBackfilled === 1, 'backfill reports 1 week of notes pushed, got ' + json.notesBackfilled);

    const w1 = JSON.parse(env.TOKENS._store.get('history:week:2026-08-03'));
    assert(w1.wages.hours === 240 && w1.notes === 'busy long weekend', 'a week with no prior History record gets both fields backfilled, got ' + JSON.stringify(w1));

    const w2 = JSON.parse(env.TOKENS._store.get('history:week:2026-08-10'));
    assert(w2.wages.hours === 255 && w2.wages.total === 7000, 'a week already live gets hours added without losing its real wages total, got ' + JSON.stringify(w2.wages));

    const w3 = JSON.parse(env.TOKENS._store.get('history:week:2026-09-07'));
    assert(w3.wages.hours === 231, 'a September week gets backfilled too, got ' + JSON.stringify(w3.wages));
  }

  // ================================================================
  // Baseline smoke coverage - pre-existing endpoints, so a future
  // change that breaks these fails loudly rather than silently.
  // ================================================================
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const cookie = await login(env);
    let res = await authedFetch(env, cookie, '/api/ownerinput?week=2026-08-17');
    let json = await res.json();
    assert(Array.isArray(json.owners) && json.owners.length === 0, 'owner input: fresh week has no owners');

    res = await authedFetch(env, cookie, '/api/ownerinput/owner', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Fabian' }) });
    json = await res.json();
    assert(json.ok === true && json.owners.includes('Fabian'), 'owner input: add owner succeeds');

    res = await authedFetch(env, cookie, '/api/ownerinput/entry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ week: '2026-08-17', ownerName: 'Fabian', daysOff: 1, workouts: 2, ownerHours: 40 }) });
    assert(res.status === 200, 'owner input: save entry succeeds');

    res = await authedFetch(env, cookie, '/api/ownerinput?week=2026-08-17');
    json = await res.json();
    assert(json.entries && json.entries.length === 1 && json.entries[0].ownerHours === 40, 'owner input: saved entry reads back correctly');
  }
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/budget?year=2026');
    const json = await res.json();
    assert(json.available === false && json.reason === 'not_connected', 'budget: not connected fails gracefully, got ' + JSON.stringify(json));
  }
  {
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 500, foh: 200, retail: 0, revenue: 4000, wages: 1200, opex: 300, ownerWages: 200 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/whatif?from=2026-08-01&to=2026-08-28');
    const json = await res.json();
    assert(json.available === true, 'whatif: call succeeds with mocked Xero, got ' + JSON.stringify(json).slice(0, 200));
  }

  // ================================================================
  // BUG #12: fetchGmailOolioReport used to only ever look at the single
  // newest labelled email and stop there - if even one week's check was
  // skipped, an older unprocessed week's report was ignored permanently,
  // even though it was sitting right there in Gmail under the same label
  // (confirmed live: real report emails existed the whole time, "Check
  // for OOLIO report now" just never looked at them). Now scans the
  // whole search window and merges every not-yet-processed week found,
  // oldest first. Runs the REAL PDF parse path (unpdf, not mocked) -
  // only Gmail's own HTTP API and the PDF content are faked.
  //
  // Also covers BUG #12b, found immediately after #12 shipped live: a
  // skip's own full detail used to only survive in debug:oolio-email:
  // latest if it happened to be the LAST candidate processed - a later
  // SUCCESS in the same run silently overwrote it, so the one email that
  // actually needed diagnosing was invisible while a fine one sat in its
  // place. Oldest-of-all "gm-x" here is deliberately unparsable and
  // gets processed FIRST (oldest-first order), with two real successes
  // processed after it in the same run.
  // ================================================================
  {
    const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
    const badPdf = makeSimplePdf([
      'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 10 $100.00 $0.00 $0.00 $100.00 $9.09 $90.91',
      'Created By: test'
    ]); // no From:/To: line at all -> oolioReportWeekFromText can't read a week
    const rgPdfA = oolioReportingGroupsPdf('2026-08-03', '2026-08-09', [
      { name: 'Food', qty: 500, gross: 10000, discount: 200, surcharge: 0, net: 9800, tax: 890, netExTax: 8910 },
      { name: 'Drink', qty: 300, gross: 4000, discount: 100, surcharge: 0, net: 3900, tax: 354, netExTax: 3546 }
    ]);
    const ssPdfA = oolioSalesSummaryPdf(612);
    const rgPdfB = oolioReportingGroupsPdf('2026-08-17', '2026-08-23', [
      { name: 'Food', qty: 707, gross: 16766.72, discount: 788.26, surcharge: 0.58, net: 15979.04, tax: 1453.02, netExTax: 14526.02 },
      { name: 'Drink', qty: 1151, gross: 8736.40, discount: 419.00, surcharge: 0, net: 8317.40, tax: 743.51, netExTax: 7573.89 }
    ]);
    const ssPdfB = oolioSalesSummaryPdf(684);

    let attachmentFetches = 0;
    global.fetch = makeMockFetch([
      // Newest-first, as Gmail returns it: gm-b (newest), gm-noise, gm-a, gm-x (oldest).
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-b' }, { id: 'gm-noise' }, { id: 'gm-a' }, { id: 'gm-x' }] } },
      { match: '/messages/gm-b?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 23/08/26: Weekly Sales summary', [{ filename: 'Reporting Groups.pdf', attachmentId: 'att-rg-b' }, { filename: 'Sales Summary.pdf', attachmentId: 'att-ss-b' }]) },
      { match: '/messages/gm-a?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 09/08/26: Weekly Sales summary', [{ filename: 'Reporting Groups.pdf', attachmentId: 'att-rg-a' }, { filename: 'Sales Summary.pdf', attachmentId: 'att-ss-a' }]) },
      { match: '/messages/gm-noise?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 23/08/26: Dashboard sales', [{ filename: 'Dashboard.pdf', attachmentId: 'att-dash' }]) },
      { match: '/messages/gm-x?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Weird one-off: Weekly Sales summary', [{ filename: 'Reporting Groups.pdf', attachmentId: 'att-rg-x' }]) },
      { match: '/attachments/att-rg-b', body: () => { attachmentFetches++; return { data: bytesToBase64Url(rgPdfB) }; } },
      { match: '/attachments/att-ss-b', body: () => { attachmentFetches++; return { data: bytesToBase64Url(ssPdfB) }; } },
      { match: '/attachments/att-rg-a', body: () => { attachmentFetches++; return { data: bytesToBase64Url(rgPdfA) }; } },
      { match: '/attachments/att-ss-a', body: () => { attachmentFetches++; return { data: bytesToBase64Url(ssPdfA) }; } },
      { match: '/attachments/att-rg-x', body: () => { attachmentFetches++; return { data: bytesToBase64Url(badPdf) }; } }
    ]);

    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' });
    const json = await res.json();
    assert(json.merged === true && json.weeks && json.weeks.length === 2, 'oolio backlog: one check catches up BOTH skipped weeks, not just the newest, got ' + JSON.stringify(json.weeks && json.weeks.map((w) => w.week)));
    assert(json.weeks[0] && json.weeks[0].week === '2026-08-03' && json.weeks[1] && json.weeks[1].week === '2026-08-17', 'oolio backlog: weeks land in chronological order, got ' + JSON.stringify((json.weeks || []).map((w) => w.week)));

    const recA = JSON.parse(env.TOKENS._store.get('history:week:2026-08-03'));
    const recB = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(recA.revenue.food === 8910 && recA.covers === 612, 'oolio backlog: older skipped week (Aug 3) actually merged with real parsed figures, got ' + JSON.stringify(recA.revenue) + ' covers=' + recA.covers);
    assert(recB.revenue.food === 14526.02 && recB.covers === 684, 'oolio backlog: newer week (Aug 17) also merged correctly, got ' + JSON.stringify(recB.revenue) + ' covers=' + recB.covers);

    assert(json.skipped && json.skipped.length === 1 && json.skipped[0].reason === 'could not read a Mon-Sun week from the report', 'oolio backlog: the unparsable one is reported as skipped with the right reason, got ' + JSON.stringify(json.skipped));
    assert(json.skipped[0].textSnippet && json.skipped[0].textSnippet.includes('Reporting Group'), 'oolio backlog: the skip includes its own raw text right in the response, got ' + JSON.stringify(json.skipped[0].textSnippet));

    const skippedRecords = JSON.parse(env.TOKENS._store.get('debug:oolio-email:skipped'));
    assert(skippedRecords.length === 1 && skippedRecords[0].parsedWeek === null, 'oolio backlog: the skip\'s FULL debug record survives even though two real successes were processed after it in the same run, got ' + JSON.stringify(skippedRecords));
    const latestRecord = JSON.parse(env.TOKENS._store.get('debug:oolio-email:latest'));
    assert(latestRecord.parsedWeek === '2026-08-17', 'oolio backlog: debug:oolio-email:latest still reflects the true last-processed (successful) candidate, got ' + latestRecord.parsedWeek);

    const callsAfterFirstCheck = attachmentFetches;
    await worker.scheduled({}, env, {});
    assert(attachmentFetches === callsAfterFirstCheck, 'oolio backlog: the next (unforced) poll does not re-download/re-merge already-processed weeks, got ' + (attachmentFetches - callsAfterFirstCheck) + ' extra attachment fetches');
  }

  // ================================================================
  // BUG #13: two REAL captured OOLIO reports (pulled by the owner via
  // /api/debug/oolio-email-skipped after these two specific weeks kept
  // showing as skipped) turned up a second, WIDER Reporting Groups
  // template - extra Refund/Cost/Profit/weather columns the original
  // simple template never had. Broke parsing two separate ways: the
  // header phrase wraps across several lines instead of one, and "the
  // money block is the trailing 6 tokens" grabs the wrong columns once
  // real trailing columns exist after it. One of the two reports'
  // internal "From:" date was also a day and 16 hours off a real Monday
  // (the owner suspects the same POS issue that week) while its own
  // subject line correctly said "Mon 27/07/26" - now a fallback source.
  // Text below is the REAL extracted text pasted back by the owner,
  // verbatim - round-tripped through a real PDF via unpdf again, not a
  // synthetic approximation of the format.
  // ================================================================
  {
    const wideReportWrappedHeader = [
      'From: 29/06/2026 00:00', 'To: 05/07/2026 23:59', 'Reporting Groups', 'Reporting',
      'Group Quantity Gross', 'Sales Discount Surcharges Net Sales Taxes Net Sales', 'ex Tax Refund',
      'count Refund', 'amount Sales (%) Cost Profit Profit (%) Precipitation Min', 'Temperature Max', 'Temperature',
      'Drink 1,389 $10,546.66 $569.45 $7.64 $9,984.85 $899.48 $9,085.37 2 -$6.60 3,152.2% $0.00 $9,085.37 3,156.76%',
      'Food 897 $20,675.73 $1,038.15 $34.02 $19,671.60 $1,788.87 $17,882.73 6,210.29% $15.20 $17,867.53 6,208.17%',
      '59 $1,382.50 $1.65 $3.59 $1,384.44 $125.88 $1,258.56 437.06% $0.00 $1,258.56 437.29%',
      'Retail 28 $359.95 $0.00 $0.00 $359.95 $32.72 $327.23 113.64% $8.00 $319.23 110.92%',
      'Instructions 11 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00 0% $0.00 $0.00 0%',
      'catering 1 $275.00 $0.00 $0.00 $275.00 $25.00 $250.00 86.82% $0.00 $250.00 86.86%',
      'Reporting Groups - The Banksia Tree Cafe', 'Created By: Oolio Insights Generated on 7/5/2026 Page 1 of 1'
    ];
    const wideReportBadDate = [
      'From: 26/07/2026 16:00', 'To: 02/08/2026 15:59', 'Reporting Groups', 'Reporting', 'Group',
      'Quantity Gross', 'Sales', 'Discount Surcharges Net Sales Taxes Net Sales', 'ex Tax', 'Refund',
      'count', 'Refund', 'amount', 'Sales', '(%)', 'Cost Profit Profit', '(%)', 'Precipitation Min',
      'Temperature', 'Max', 'Temperature',
      'Food 875 $18,059.64 $1,074.50 $3.06 $16,988.20 $1,544.90 $15,443.30 58.2% $16.00 $15,427.30 58.14%',
      'Drink 1,295 $10,134.72 $521.23 $4.25 $9,617.74 $858.17 $8,759.57 1 -$5.50 32.95% $0.00 $8,759.57 33.01%',
      'Others 29 $2,001.00 $0.00 $0.00 $2,001.00 $181.90 $1,819.10 6.86% $0.00 $1,819.10 6.86%',
      'Retail 28 $372.50 $0.00 $0.00 $372.50 $33.87 $338.63 1.28% $0.00 $338.63 1.28%',
      'catering 1 $209.00 $0.00 $0.00 $209.00 $19.00 $190.00 0.72% $0.00 $190.00 0.72%',
      'Instructions 28 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00 0% $0.00 $0.00 0%',
      'Reporting Groups - The Banksia Tree Cafe', 'Created By: Oolio Insights Generated on 8/2/2026 Page 1 of 1'
    ];

    const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
    const pdfWide1 = makeSimplePdf(wideReportWrappedHeader);
    const pdfWide2 = makeSimplePdf(wideReportBadDate);

    global.fetch = makeMockFetch([
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-w2' }, { id: 'gm-w1' }] } },
      { match: '/messages/gm-w1?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Mon 29/06/26 - Sun 05/07/26: Weekly Sales summary', [{ filename: 'Reporting Groups.pdf', attachmentId: 'att-w1' }]) },
      { match: '/messages/gm-w2?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Mon 27/07/26 - Sun 02/08/26: Weekly Sales summary', [{ filename: 'Reporting Groups.pdf', attachmentId: 'att-w2' }]) },
      { match: '/attachments/att-w1', body: { data: bytesToBase64Url(pdfWide1) } },
      { match: '/attachments/att-w2', body: { data: bytesToBase64Url(pdfWide2) } }
    ]);

    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' });
    const json = await res.json();
    assert(json.merged === true && json.weeks && json.weeks.length === 2, 'wide OOLIO template: both real reports now parse and merge instead of being skipped, got ' + JSON.stringify(json));

    const rec1 = JSON.parse(env.TOKENS._store.get('history:week:2026-06-29'));
    assert(rec1 && rec1.revenue.food === 17882.73, 'wide OOLIO template: wrapped-header week reads Food net-sales-ex-tax correctly (no refund columns present for Food that week), got ' + JSON.stringify(rec1 && rec1.revenue));
    assert(rec1 && rec1.revenue.bev === 9085.37, 'wide OOLIO template: Drink (DOES have a refund that week, extra columns present) still reads correctly, got ' + JSON.stringify(rec1 && rec1.revenue));
    assert(rec1 && rec1.revenue.uncategorised === 1258.56, 'wide OOLIO template: the nameless orphan row (likely a delivery-platform logo, not text) lands in uncategorised rather than being silently dropped, got ' + JSON.stringify(rec1 && rec1.revenue));

    const rec2 = JSON.parse(env.TOKENS._store.get('history:week:2026-07-27'));
    assert(rec2 && rec2.week === '2026-07-27' && rec2.revenue.food === 15443.30, 'wide OOLIO template: second report merges under the SUBJECT-line week (2026-07-27), not the PDF\'s own wrong "From:" date, got week=' + (rec2 && rec2.week) + ' revenue=' + JSON.stringify(rec2 && rec2.revenue));
  }

  // ================================================================
  // BUG #15: from the week ending 4 Oct 2026 OOLIO sent ONE combined
  // email (subject "Sun 04/10/26: Weekly sales summary, categories and
  // sales feed for dashboard") with four PDFs named "Weekly
  // Reconciliation.pdf", "Sales feed for dashboard.pdf", "Categories.pdf"
  // and "Weekly sales summary D.pdf" - no "Reporting Groups.pdf" at all.
  // Verified directly against the owner's Gmail (labelled oolio-reports,
  // in the inbox, nothing wrong with the label). The app matched the
  // report by filename only, so it found nothing. Detection is now by
  // each PDF's own content, and the week falls back to the "Sun DD/MM/YY"
  // subject (the report text here deliberately has no From: line).
  // ================================================================
  {
    const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
    const pdfRecon = makeSimplePdf(['Weekly Reconciliation', 'Shifts Summary', 'Gross Sales $19,681.09 $2,341.58']);
    const pdfFeed = makeSimplePdf(['Sales feed for dashboard', 'Total $1.00']);
    const pdfCats = makeSimplePdf(['Categories', 'Category Total', 'Coffee $100.00']);
    const pdfSummary = makeSimplePdf([
      'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 700 $16,000.00 $700.00 $0.00 $15,300.00 $1,390.00 $13,910.00',
      'Drink 1,200 $8,800.00 $300.00 $0.00 $8,500.00 $770.00 $7,730.00',
      'Retail 30 $600.00 $0.00 $0.00 $600.00 $45.00 $555.00',
      'catering 2 $400.00 $0.00 $0.00 $400.00 $36.00 $364.00',
      'Instructions 5 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00',
      'Reporting Groups - The Banksia Tree Cafe',
      'Created By: Oolio Insights Page 1 of 1'
    ]);
    global.fetch = makeMockFetch([
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-c' }] } },
      { match: '/messages/gm-c?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 04/10/26: Weekly sales summary, categories and sales feed for dashboard', [
        { filename: 'Weekly Reconciliation.pdf', attachmentId: 'att-c-recon' },
        { filename: 'Sales feed for dashboard.pdf', attachmentId: 'att-c-feed' },
        { filename: 'Categories.pdf', attachmentId: 'att-c-cat' },
        { filename: 'Weekly sales summary D.pdf', attachmentId: 'att-c-sum' }
      ]) },
      { match: '/attachments/att-c-recon', body: { data: bytesToBase64Url(pdfRecon) } },
      { match: '/attachments/att-c-feed', body: { data: bytesToBase64Url(pdfFeed) } },
      { match: '/attachments/att-c-cat', body: { data: bytesToBase64Url(pdfCats) } },
      { match: '/attachments/att-c-sum', body: { data: bytesToBase64Url(pdfSummary) } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' });
    const json = await res.json();
    assert(json.merged === true && json.weeks && json.weeks.length === 1 && json.weeks[0].week === '2026-09-28', 'combined OOLIO email: the renamed-attachment report is found by content and filed under the Monday before the "Sun 04/10/26" subject, got ' + JSON.stringify(json).slice(0, 300));
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-09-28'));
    assert(rec && rec.revenue.food === 13910 && rec.revenue.bev === 7730 && rec.revenue.retail === 555 && rec.revenue.event === 364, 'combined OOLIO email: revenue read from "Weekly sales summary D.pdf" correctly, got ' + JSON.stringify(rec && rec.revenue));
  }
  {
    // Nothing in the email looks like a Reporting Groups table -> must say
    // so plainly and name what WAS attached, not a vague "nothing found".
    const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-d' }] } },
      { match: '/messages/gm-d?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 11/10/26: Weekly sales summary and more', [{ filename: 'Mystery.pdf', attachmentId: 'att-d' }]) },
      { match: '/attachments/att-d', body: { data: bytesToBase64Url(makeSimplePdf(['Something else entirely'])) } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' });
    const json = await res.json();
    assert(json.found === false && /Mystery\.pdf/.test(json.reason || ''), 'combined OOLIO email: when nothing matches, the message names the attachments it saw, got ' + (json.reason || JSON.stringify(json)));
  }

  // ================================================================
  // BUG #16: the first content-based fix for #15 picked Categories.pdf
  // (it has its own Reporting Group table, over a long period starting
  // 25 May) before the real weekly PDF and merged it into the single
  // week 2026-05-25 - live data corruption, seen on the owner's screen.
  // A PDF whose From/To span is longer than a week must never be filed
  // as a week, and the real weekly one must win when both are present.
  // ================================================================
  {
    const longRange = (extra) => makeSimplePdf([
      'From: 25/05/2026 00:00', 'To: 04/10/2026 23:59', 'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 9000 $200000.00 $0.00 $0.00 $200000.00 $18000.00 $182000.00',
      'Reporting Groups - The Banksia Tree Cafe'
    ]);
    const weekly = makeSimplePdf([
      'From: 28/09/2026 00:00', 'To: 04/10/2026 23:59', 'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 700 $16,000.00 $700.00 $0.00 $15,300.00 $1,390.00 $13,910.00',
      'Reporting Groups - The Banksia Tree Cafe'
    ]);
    const mk = (parts, pdfs) => {
      global.fetch = makeMockFetch([
        { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-e' }] } },
        { match: '/messages/gm-e?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Sun 04/10/26: Weekly sales summary, categories and sales feed for dashboard', parts) },
        ...Object.keys(pdfs).map((id) => ({ match: '/attachments/' + id, body: { data: bytesToBase64Url(pdfs[id]) } }))
      ]);
    };
    {
      const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
      mk([{ filename: 'Categories.pdf', attachmentId: 'att-e1' }, { filename: 'Weekly sales summary D.pdf', attachmentId: 'att-e2' }], { 'att-e1': longRange(), 'att-e2': weekly });
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' })).json();
      assert(json.weeks && json.weeks.length === 1 && json.weeks[0].week === '2026-09-28', 'long-range PDF listed first: the real weekly PDF still wins, got ' + JSON.stringify((json.weeks || []).map((w) => w.week)));
      assert(!env.TOKENS._store.has('history:week:2026-05-25'), 'long-range PDF listed first: nothing is written to the 2026-05-25 week');
      assert(JSON.parse(env.TOKENS._store.get('history:week:2026-09-28')).revenue.food === 13910, 'long-range PDF listed first: weekly figures are the ones merged');
    }
    {
      const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
      mk([{ filename: 'Categories.pdf', attachmentId: 'att-e1' }], { 'att-e1': longRange() });
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' })).json();
      assert(!env.TOKENS._store.has('history:week:2026-05-25'), 'long-range PDF only: nothing is written to History at all');
      assert(json.skipped && json.skipped.length === 1 && /not a single week/.test(json.skipped[0].reason), 'long-range PDF only: reported as skipped with a plain reason, got ' + JSON.stringify(json.skipped));
      const ids = JSON.parse(env.TOKENS._store.get('gmail:oolio:processedIds') || '[]');
      assert(!ids.includes('gm-e'), 'long-range PDF only: email is NOT marked processed, so a corrected pick can still run later');
    }
  }

  // BUG #17: the span guard above did NOT stop the owner's real case - the
  // Categories PDF was merged into 2026-05-25 again. Its dates look like
  // an ordinary single week, just the WRONG one (25-31 May) on an email
  // whose subject says the week ending 4 Oct. A PDF may only be filed as
  // the week its own email says it is.
  {
    const wrongWeek = makeSimplePdf([
      'From: 25/05/2026 00:00', 'To: 31/05/2026 23:59', 'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 100 $1000.00 $0.00 $0.00 $1000.00 $90.00 $910.00',
      'Reporting Groups - The Banksia Tree Cafe'
    ]);
    const rightWeekPdf = makeSimplePdf([
      'From: 28/09/2026 00:00', 'To: 04/10/2026 23:59', 'Reporting Groups',
      'Reporting Group Quantity Gross Sales Discount Surcharges Net Sales Taxes Net Sales ex Tax',
      'Food 700 $16,000.00 $700.00 $0.00 $15,300.00 $1,390.00 $13,910.00',
      'Reporting Groups - The Banksia Tree Cafe'
    ]);
    const subj = 'Sun 04/10/26: Weekly sales summary, categories and sales feed for dashboard';
    const route = (parts, pdfs) => makeMockFetch([
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-f' }] } },
      { match: '/messages/gm-f?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', subj, parts) },
      ...Object.keys(pdfs).map((id) => ({ match: '/attachments/' + id, body: { data: bytesToBase64Url(pdfs[id]) } }))
    ]);
    {
      const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
      global.fetch = route([{ filename: 'Categories.pdf', attachmentId: 'att-f1' }, { filename: 'Weekly sales summary D.pdf', attachmentId: 'att-f2' }], { 'att-f1': wrongWeek, 'att-f2': rightWeekPdf });
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' })).json();
      assert(json.weeks && json.weeks.length === 1 && json.weeks[0].week === '2026-09-28', 'wrong-week PDF listed first: the PDF matching the email\'s own week wins, got ' + JSON.stringify((json.weeks || []).map((w) => w.week)));
      assert(!env.TOKENS._store.has('history:week:2026-05-25'), 'wrong-week PDF listed first: nothing is written to 2026-05-25');
    }
    {
      const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
      global.fetch = route([{ filename: 'Categories.pdf', attachmentId: 'att-f1' }], { 'att-f1': wrongWeek });
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' })).json();
      assert(!env.TOKENS._store.has('history:week:2026-05-25'), 'wrong-week PDF only: nothing is written to History');
      assert(json.skipped && json.skipped.length === 1 && /week of 2026-05-25 but the email is for the week of 2026-09-28/.test(json.skipped[0].reason), 'wrong-week PDF only: skipped with a plain reason naming both weeks, got ' + JSON.stringify(json.skipped));
    }
  }

  // ================================================================
  // BUG #18: viewing the Dashboard for last month showed dashes for every
  // money figure but still showed transactions. The Dashboard fans out
  // many Xero calls at once (this period + previous + year-ago, two P&L
  // calls each, plus a monthly trend), Xero rejects anything past ~5 in
  // flight with a 429, and fetchSlot swallowed the failure - dropping the
  // whole accounting source for the period with no reason given.
  // ================================================================
  {
    const plBody = xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 });
    const metricsUrl = '/api/metrics?cur=2026-09-01_2026-09-30';
    const conns = { match: 'api.xero.com/connections', body: [{ tenantId: 'tenant-1', tenantName: 'Test Cafe' }] };
    {
      // one-off 429 is retried after Xero's own Retry-After
      const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
      let plCalls = 0;
      global.fetch = makeMockFetch([
        conns,
        { match: 'Reports/ProfitAndLoss', body: () => { plCalls++; return plBody; }, status: () => (plCalls === 1 ? 429 : 200), headers: { 'Retry-After': '0' } }
      ]);
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, metricsUrl)).json();
      assert(json.periods.cur.accounting && json.periods.cur.accounting.revenue === 10000, 'dashboard: a one-off Xero 429 is retried and the money figures still arrive, got ' + JSON.stringify(json.periods.cur));
    }
    {
      // persistent 429: reason is reported, and the failure is not cached
      const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
      global.fetch = makeMockFetch([
        conns,
        { match: 'Reports/ProfitAndLoss', body: {}, status: 429, headers: { 'Retry-After': '0' } }
      ]);
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, metricsUrl)).json();
      assert(json.periods.cur.accounting === null && /slow down/i.test((json.periods.cur._errors || {}).accounting || ''), 'dashboard: a failed Xero call reports WHY instead of silent dashes, got ' + JSON.stringify(json.periods.cur));
      assert(![...env.TOKENS._store.keys()].some((k) => k.startsWith('metricscache:')), 'dashboard: a failed result is not cached');
      global.fetch = makeMockFetch([conns, { match: 'Reports/ProfitAndLoss', body: plBody }]);
      const again = await (await authedFetch(env, cookie, metricsUrl)).json();
      assert(again.periods.cur.accounting && again.periods.cur.accounting.revenue === 10000, 'dashboard: the very next load recovers - no stale failure served');
    }
    {
      // the fan-out never has more than 3 Xero requests in flight
      const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
      const inner = makeMockFetch([conns, { match: 'Reports/ProfitAndLoss', body: plBody }]);
      let inflight = 0, maxInflight = 0;
      global.fetch = async (url, init) => {
        inflight++; maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 15));
        try { return await inner(url, init); } finally { inflight--; }
      };
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/metrics?cur=2026-09-01_2026-09-30&prev=2026-08-01_2026-08-31&yoy=2025-09-01_2025-09-30')).json();
      assert(maxInflight <= 3 && maxInflight >= 1, 'dashboard: never more than 3 Xero requests in flight at once, saw ' + maxInflight);
      assert(json.periods.cur.accounting && json.periods.prev.accounting && json.periods.yoy.accounting, 'dashboard: all three periods still get their money figures under the cap');
    }
  }

  // ================================================================
  // BUG #19: owner reported owner wages "dipping" and wages missing for
  // the latest week. Checked against their real Xero: pay runs post
  // lumpily (nothing posted 1-7 Oct, two runs 8-14 Oct, nothing yet for
  // the week ending 1 Nov), and History pulled STAFF wages from the
  // payroll window (Thu after the week -> Wed after next Monday) but
  // OWNER wages from the plain Mon-Sun window - two different pay runs on
  // one row. Owner Input's "pay drawn" had the same mismatch. And a pay
  // window still open stored a flat $0, which reads as "paid nothing".
  // ================================================================
  {
    const pl = (owner) => xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: owner });
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: (u) => (u.includes('fromDate=2026-08-21&toDate=2026-08-27') ? pl(222) : pl(111)) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const json = await (await authedFetch(env, cookie, '/api/ownerwages?from=2026-08-17&to=2026-08-23')).json();
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-08-17'));
    assert(rec.ownerWages === 222, 'owner wages: History takes them from the same payroll window as staff wages (222), not the plain Mon-Sun week (111), got ' + rec.ownerWages);
    assert(json.actual === 222, 'Run the Numbers: Owner Input pay drawn is the owner wages in the same pay run (Fri-Thu window) as History, got ' + json.actual);
  }
  // ================================================================
  // BUG #21/#22: owner, every Monday: "after we have scheduled the pay run,
  // when we run the numbers you will pull those wages" - the week 16-22 Nov
  // is paid Wed 25 Nov, and on Monday 23 Nov that run is ALREADY in Xero as
  // a future-dated entry (a P&L reaching the Wednesday includes it). Their
  // rhythm never changes: pay week Mon-Sun, Monday the pay run is scheduled
  // and the numbers are run, paid Wednesday (Thursday after a Monday public
  // holiday). Three versions in a row hid a run that was already there
  // ("not posted yet" / wait for the pay day / look a week early) and left
  // the latest week blank on every single Monday. Rule now: use whatever is
  // in the Fri-Thu window; unknown (null, never $0) only when NOTHING is
  // there yet and the window hasn't ended; a $0 only once it has ended.
  // ================================================================
  {
    const wk = '2026-11-16'; // week Mon 16 - Sun 22 Nov; run paid Wed 25 Nov; window Fri 20 - Thu 26 Nov
    const mk = (wages, owner, extra) => {
      const env = {
        TOKENS: xeroKv({
          'xero:tenantId': 'tenant-1',
          ['history:week:' + wk]: JSON.stringify({ week: wk, weekEnding: '2026-11-22', source: 'live', wages: { hours: 243 } }),
          ...(extra || {})
        }),
        DASHBOARD_PASSCODE: PASSCODE
      };
      const seen = [];
      global.fetch = makeMockFetch([
        { match: 'Reports/ProfitAndLoss', body: (u) => { seen.push(u); return xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: u.includes('fromDate=2026-11-20&toDate=2026-11-26') ? wages : (u.includes('fromDate=2026-11-13&toDate=2026-11-19') ? 8888 : 1), opex: 1000, ownerWages: u.includes('fromDate=2026-11-20&toDate=2026-11-26') ? owner : 1 }); } },
        { match: 'TrackingCategories', body: { TrackingCategories: [] } }
      ]);
      env._seen = seen;
      return env;
    };
    const runNumbers = async (env) => {
      const cookie = await login(env);
      const json = await (await authedFetch(env, cookie, '/api/ownerwages?from=' + wk + '&to=2026-11-22')).json();
      return { json, rec: JSON.parse(env.TOKENS._store.get('history:week:' + wk)) };
    };
    useFixedDate('2026-11-23'); // MONDAY: the pay run for the week just ended has been scheduled
    let env = mk(7892.98, 3243);
    let r = await runNumbers(env);
    assert(r.rec.wages.total === 7892.98 && r.rec.ownerWages === 3243, 'MONDAY: the run already scheduled for Wednesday (future-dated in Xero) shows in History straight away, got ' + JSON.stringify({ w: r.rec.wages, o: r.rec.ownerWages }));
    assert(r.rec.wages.hours === 243, 'the hours already saved for that week survive, got ' + r.rec.wages.hours);
    assert(r.json.actual === 3243 && !r.json.pendingUntil, 'MONDAY: Run the Numbers shows the owner pay in that run, got ' + JSON.stringify(r.json));
    assert(env._seen.some((u) => u.includes('fromDate=2026-11-20&toDate=2026-11-26')), 'the wages were read from the Fri 20 - Thu 26 Nov window, reaching the Wednesday pay day');
    env = mk(0, 0); // nothing scheduled yet
    r = await runNumbers(env);
    assert(r.rec.wages.total == null && r.rec.ownerWages == null, 'nothing scheduled yet: unknown (a dash), never a stored $0, got ' + JSON.stringify({ w: r.rec.wages, o: r.rec.ownerWages }));
    assert(r.json.actual === null && r.json.pendingUntil === '2026-11-26', 'nothing scheduled yet: Run the Numbers says so (null + pendingUntil), got ' + JSON.stringify(r.json));
    useFixedDate('2026-11-30'); // window long over, still nothing: a real $0
    env = mk(0, 0);
    r = await runNumbers(env);
    assert(r.rec.wages.total === 0, 'window over with nothing in it: a real $0, got ' + JSON.stringify(r.rec.wages));
    // the Monday Run the Numbers also tops up the week before it that was saved blank
    useFixedDate('2026-11-23');
    {
      const prevWk = '2026-11-09';
      const env2 = mk(7892.98, 3243, {
        ['history:week:' + prevWk]: JSON.stringify({ week: prevWk, weekEnding: '2026-11-15', source: 'live', wages: { hours: 250 } }),
        'history:week:2026-11-02': JSON.stringify({ week: '2026-11-02', weekEnding: '2026-11-08', source: 'live', wages: { total: 9208.31 }, ownerWages: 3702 })
      });
      const r2 = await runNumbers(env2);
      const prev = JSON.parse(env2.TOKENS._store.get('history:week:' + prevWk));
      assert(prev.wages.total === 8888 && prev.wages.hours === 250, 'Monday run tops up the previous week that was saved blank (hours kept), got ' + JSON.stringify(prev.wages));
      const prev2 = JSON.parse(env2.TOKENS._store.get('history:week:2026-11-02'));
      assert(prev2.wages.total === 9208.31 && prev2.ownerWages === 3702, 'a week that already has real wages is left alone, got ' + JSON.stringify(prev2));
      assert(!env2._seen.some((u) => u.includes('fromDate=2026-11-06&toDate=2026-11-12')), 'no pointless Xero pull for a week that is already complete');
    }
    // the daily background job fills a blank recent week by itself
    useFixedDate('2026-11-24'); // the next day; the run was scheduled in the meantime
    env = mk(7892.98, 3243, {
      'history:week:2026-11-16': JSON.stringify({ week: '2026-11-16', weekEnding: '2026-11-22', source: 'live', wages: { hours: 243 } })
    });
    await worker.scheduled({}, env, {});
    r = { rec: JSON.parse(env.TOKENS._store.get('history:week:' + wk)) };
    assert(r.rec.wages.total === 7892.98, 'daily job tops up a finished week whose wages were saved blank, got ' + JSON.stringify(r.rec.wages));
    restoreDate();
  }

  // ================================================================
  // BUG #23: owner: "why do my targets etc always reset???". Settings
  // (targets, weeks in month, transaction/avg-spend/opex targets...) lived
  // only in the browser's localStorage, so clearing site data / Safari's
  // 7-day clean-up / a private window / another device wiped them. Now
  // stored on the server (KV) and synced by the page.
  // ================================================================
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const anon = await worker.fetch(new Request('https://x.test/api/settings'), env);
    assert(anon.status === 401, 'settings: not available without logging in, got ' + anon.status);
    const cookie = await login(env);
    let g = await (await authedFetch(env, cookie, '/api/settings')).json();
    assert(g.settings === null, 'settings: nothing saved yet reads back as null, got ' + JSON.stringify(g));
    const mine = { targets: { cogs: 27, wage: 31, overheads: 29, profit: 12, acs: 32, acsLow: 30 }, transactionsTargetWeekly: 800, avgSpendTarget: 34.5, weeksInMonth: [4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5], opexTargetWeekly: 2700 };
    const post = await authedFetch(env, cookie, '/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: mine }) });
    assert(post.status === 200, 'settings: save succeeds');
    g = await (await authedFetch(env, cookie, '/api/settings')).json();
    assert(JSON.stringify(g.settings) === JSON.stringify(mine), 'settings: the owner\'s targets read back exactly as saved (so any browser/device gets them), got ' + JSON.stringify(g.settings));
    const bad = await authedFetch(env, cookie, '/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: 'nope' }) });
    assert(bad.status === 400, 'settings: a non-object is refused, got ' + bad.status);
    const big = await authedFetch(env, cookie, '/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { x: 'a'.repeat(30000) } }) });
    assert(big.status === 413, 'settings: an oversized object is refused, got ' + big.status);
    g = await (await authedFetch(env, cookie, '/api/settings')).json();
    assert(g.settings && g.settings.avgSpendTarget === 34.5, 'settings: a refused save leaves the saved targets untouched');
  }

  // ================================================================
  // Cash Split PAYG: owner finds the PAYG to set aside by hand every week
  // and wants it added to the GST/PAYG section (GST % + the tax withheld on
  // this week's pay run, e.g. 7.57% + $1,682). The tax lives only in Xero
  // Payroll (new payroll.payruns.read scope, needs one reconnect).
  // ================================================================
  {
    const xd = (iso) => '/Date(' + Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) + '+0000)/';
    const run = (id, status, start, end, pay, tax) => ({ PayRunID: id, PayRunStatus: status, PayRunPeriodStartDate: xd(start), PayRunPeriodEndDate: xd(end), PaymentDate: xd(pay), Wages: 8000, Tax: tax, Super: 900, NetPay: 6000 });
    const cashMocks = (payrollRoute) => [
      { match: 'BankTransactions', body: { BankTransactions: [] } },
      { match: 'Payments', body: { Payments: [] } },
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      payrollRoute
    ];
    const getJson = async (env) => { const cookie = await login(env); return (await authedFetch(env, cookie, '/api/cashsplit?refresh=1')).json(); };
    let env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch(cashMocks({ match: 'payroll.xro/1.0/PayRuns', body: { PayRuns: [
      run('a', 'POSTED', '2026-11-02', '2026-11-08', '2026-11-11', 1500),
      run('b', 'POSTED', '2026-11-16', '2026-11-22', '2026-11-25', 1682.5),
      run('c', 'POSTED', '2026-11-09', '2026-11-15', '2026-11-18', 1600)
    ] } }));
    let json = await getJson(env);
    assert(json.payg && json.payg.error === null && json.payg.tax === 1682.5, 'PAYG: the tax on the pay run with the latest payment date (the one scheduled for Wednesday), got ' + JSON.stringify(json.payg));
    assert(json.payg.paymentDate === '2026-11-25' && json.payg.periodStart === '2026-11-16' && json.payg.periodEnd === '2026-11-22', 'PAYG: payment date and work period come through as plain dates, got ' + JSON.stringify(json.payg));
    assert(json.gst && json.gst.error === null && json.pl && json.pl.error === null, 'PAYG: the GST/COGS/Cash rates are unaffected');
    global.fetch = makeMockFetch(cashMocks({ match: 'payroll.xro/1.0/PayRuns', body: { PayRuns: [
      run('a', 'POSTED', '2026-11-09', '2026-11-15', '2026-11-18', 1600),
      run('d', 'DRAFT', '2026-11-16', '2026-11-22', '2026-11-25', 1700)
    ] } }));
    json = await getJson(env);
    assert(json.payg.status === 'DRAFT' && json.payg.tax === 1700, 'PAYG: a later DRAFT run (scheduled but not finalised) is used and labelled DRAFT, got ' + JSON.stringify(json.payg));
    // Xero pages pay runs 100 at a time - the latest may be on page 2
    const many = []; for (let i = 0; i < 100; i++) many.push(run('o' + i, 'POSTED', '2025-01-06', '2025-01-12', '2025-01-15', 100));
    global.fetch = makeMockFetch(cashMocks({ match: 'payroll.xro/1.0/PayRuns', body: (u) => (u.includes('page=2') ? { PayRuns: [run('z', 'POSTED', '2026-11-16', '2026-11-22', '2026-11-25', 1682)] } : { PayRuns: many }) }));
    json = await getJson(env);
    assert(json.payg.tax === 1682, 'PAYG: reads every page of pay runs, got ' + JSON.stringify(json.payg));
    // not reconnected yet (the payroll scope is new): says so, rates still work
    global.fetch = makeMockFetch(cashMocks({ match: 'payroll.xro/1.0/PayRuns', status: 403, body: { Detail: 'AuthenticationUnsuccessful' } }));
    json = await getJson(env);
    assert(json.payg && /reconnect/i.test(json.payg.error || ''), 'PAYG: without the payroll permission it asks for a reconnect instead of failing, got ' + JSON.stringify(json.payg));
    assert(json.gst.error === null && json.pl.error === null && json.available === true, 'PAYG: a missing payroll permission never breaks the other Cash Split rates');
    // the debug route used to check the first real pull
    global.fetch = makeMockFetch(cashMocks({ match: 'payroll.xro/1.0/PayRuns', body: { PayRuns: [run('b', 'POSTED', '2026-11-16', '2026-11-22', '2026-11-25', 1682.5)] } }));
    const cookie = await login(env);
    const dbg = await (await authedFetch(env, cookie, '/api/debug/payruns')).json();
    assert(dbg.count === 1 && dbg.picked && dbg.picked.tax === 1682.5, 'PAYG: debug route shows the pay runs the app can see, got ' + JSON.stringify(dbg));
  }

  // ================================================================
  // Break-even calculator ("Run Breakeven"): last 52 completed weeks from
  // Xero -> minimum weekly sales to cover every cost. Same formula as the
  // owner's sheet: (operating costs + staff wages + owner wages + typed
  // repayments x12) / (1 - COGS%). Distribution of profit is NOT a cost.
  // ================================================================
  {
    const row = (label, v) => ({ RowType: 'Row', Cells: [{ Value: label }, { Value: String(v) }] });
    const pl = ({ revenue, bakery, beer, rent, advertising, staff, ours, dist }) => ({ Reports: [{ Rows: [
      { RowType: 'Section', Title: 'Income', Rows: [row('Eftpos Sales', revenue), { RowType: 'SummaryRow', Cells: [{ Value: 'Total Income' }, { Value: String(revenue) }] }] },
      { RowType: 'Section', Title: 'Less Cost of Sales', Rows: [row('Bakery', bakery), row('Beer, wine & spirits', beer), { RowType: 'SummaryRow', Cells: [{ Value: 'Total Cost of Sales' }, { Value: String(bakery + beer) }] }] },
      { RowType: 'Section', Title: 'Less Operating Expenses', Rows: [
        row('Wages & salaries - Staff Wages', staff), row('Our Wages', ours), row('Distribution of profit', dist),
        row('Rent', rent), row('Advertising & marketing', advertising),
        { RowType: 'SummaryRow', Cells: [{ Value: 'Total Operating Expenses' }, { Value: String(staff + ours + dist + rent + advertising) }] }
      ] }
    ] }] });
    const seen = [];
    const mkMocks = (rent) => makeMockFetch([{ match: 'Reports/ProfitAndLoss', body: (u) => {
      seen.push(u);
      // plain window carries wage/distribution lines too (which must NOT count as operating costs)
      if (u.includes('fromDate=2025-11-24&toDate=2026-11-22')) return pl({ revenue: 1, bakery: 100000, beer: 20000, rent, advertising: 20000, staff: 999, ours: 888, dist: 777 });
      if (u.includes('fromDate=2025-11-25&toDate=2026-11-23')) return pl({ revenue: 600000, bakery: 0, beer: 0, rent: 0, advertising: 0, staff: 0, ours: 0, dist: 0 });
      if (u.includes('fromDate=2025-11-28&toDate=2026-11-26')) return pl({ revenue: 1, bakery: 0, beer: 0, rent: 0, advertising: 0, staff: 220000, ours: 80000, dist: 50000 });
      throw new Error('unexpected break-even window ' + u);
    } }]);
    useFixedDate('2026-11-25');
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    // the fake Xero token is good for an hour from NOW; the test moves "today" on, so renew it each time
    const renew = () => env.TOKENS._store.set('tokens:accounting', JSON.stringify({ access_token: 'fake-token', expires_at: Date.now() + 3600000 }));
    const anon = await worker.fetch(new Request('https://x.test/api/breakeven/runs'), env);
    assert(anon.status === 401, 'break-even: needs a login, got ' + anon.status);
    global.fetch = mkMocks(30000);
    const cookie = await login(env);
    const post = (b) => authedFetch(env, cookie, '/api/breakeven/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    let r = await (await post({ repayments: [{ label: 'Bank loan', monthly: 1000 }, { label: 'junk', monthly: -5 }, { label: 'ATO', monthly: 'abc' }], weekdaySharePct: 50 })).json();
    assert(r.ok === true && r.run, 'break-even: run succeeds, got ' + JSON.stringify(r).slice(0, 200));
    const run = r.run;
    assert(run.period.from === '2025-11-24' && run.period.to === '2026-11-22' && run.period.weeks === 52, 'break-even: the last 52 COMPLETED weeks (Mon 24 Nov 2025 - Sun 22 Nov 2026 on Wed 25 Nov), got ' + JSON.stringify(run.period));
    assert(run.wagesWindow.from === '2025-11-28' && run.wagesWindow.to === '2026-11-26', 'break-even: wages read from the 52 pay runs window, got ' + JSON.stringify(run.wagesWindow));
    assert(run.revenue === 600000 && run.cogs === 120000 && Math.abs(run.cogsPct - 0.2) < 1e-9, 'break-even: revenue 600,000, COGS 120,000 (food + bev together) = 20%, got ' + JSON.stringify({ rev: run.revenue, cogs: run.cogs, pct: run.cogsPct }));
    assert(run.opex.total === 50000, 'break-even: operating costs are Rent + Advertising only - wages, owner wages and distribution are not in it, got ' + run.opex.total);
    assert(run.wages.staff === 220000 && run.wages.owner === 80000, 'break-even: staff 220,000 and owner (Our Wages) 80,000, got ' + JSON.stringify(run.wages));
    assert(run.wages.distributionExcluded === 50000, 'break-even: Distribution of profit (50,000) is left out and shown as excluded, got ' + run.wages.distributionExcluded);
    assert(run.repayments.monthly === 1000 && run.repayments.annual === 12000, 'break-even: typed repayments x12, junk/negative ignored, got ' + JSON.stringify(run.repayments));
    // (50,000 + 220,000 + 80,000 + 12,000) / (1 - 0.2) = 452,500 a year
    assert(run.fixed.annual === 362000 && run.bep.annual === 452500, 'break-even: fixed 362,000 -> break-even 452,500 a year, got ' + JSON.stringify({ f: run.fixed, b: run.bep }));
    assert(run.bep.weekly === 8701.92 && run.bep.monthly === 37708.33, 'break-even: weekly 8,701.92 and monthly 37,708.33, got ' + JSON.stringify(run.bep));
    assert(run.bep.weekdayEach === 870.19 && run.bep.weekendDayEach === 2175.48, 'break-even: 50% of the week over Mon-Fri (870.19 each) and 50% over Sat-Sun (2,175.48 each), got ' + JSON.stringify(run.bep));
    assert(run.avgWeeklyRevenue === 11538.46 && run.aboveBreakeven === 2836.54, 'break-even: average week 11,538.46 vs break-even = 2,836.54 above, got ' + JSON.stringify({ a: run.avgWeeklyRevenue, ab: run.aboveBreakeven }));
    // no repayments and a 60/40 weekday/weekend split: (50,000+220,000+80,000)/0.8 = 437,500 -> 8,413.46 a week
    useFixedDate('2026-11-26'); renew();
    global.fetch = mkMocks(30000);
    r = await (await post({ repayments: [], weekdaySharePct: 60 })).json();
    assert(r.run.bep.annual === 437500 && r.run.bep.weekly === 8413.46, 'break-even: without repayments 437,500 a year / 8,413.46 a week, got ' + JSON.stringify(r.run.bep));
    assert(r.run.bep.weekdayEach === 1009.62 && r.run.bep.weekendDayEach === 1682.69, 'break-even: a 60/40 split gives 1,009.62 per weekday and 1,682.69 per weekend day, got ' + JSON.stringify(r.run.bep));
    // higher rent next time -> a higher break-even, and every run is kept, newest first
    useFixedDate('2026-11-27'); renew();
    global.fetch = mkMocks(42000);
    r = await (await post({ repayments: [], weekdaySharePct: 50 })).json();
    const list = await (await authedFetch(env, cookie, '/api/breakeven/runs')).json();
    assert(list.runs.length === 3 && list.runs[0].ranAt > list.runs[1].ranAt && list.runs[1].ranAt > list.runs[2].ranAt, 'break-even: every run is saved, newest first, got ' + list.runs.length);
    assert(list.runs[0].bep.weekly > list.runs[1].bep.weekly, 'break-even: the change shows - higher rent gives a higher break-even, got ' + JSON.stringify(list.runs.map((x) => x.bep.weekly)));
    // cost of goods 100%+ -> no break-even, nothing saved
    useFixedDate('2026-11-28'); renew();
    global.fetch = makeMockFetch([{ match: 'Reports/ProfitAndLoss', body: (u) => (u.includes('fromDate=2025-11-24&toDate=2026-11-22') ? pl({ revenue: 1, bakery: 700000, beer: 0, rent: 1, advertising: 1, staff: 1, ours: 1, dist: 1 }) : pl({ revenue: 600000, bakery: 0, beer: 0, rent: 0, advertising: 0, staff: 1, ours: 1, dist: 0 })) }]);
    r = await (await post({ repayments: [] })).json();
    assert(r.ok === false && /100%|break-even/i.test(r.error || ''), 'break-even: COGS of 100% or more says so instead of a nonsense number, got ' + JSON.stringify(r));
    // Xero down -> says so, nothing saved
    global.fetch = makeMockFetch([{ match: 'Reports/ProfitAndLoss', status: 500, body: {} }]);
    r = await (await post({ repayments: [] })).json();
    const after = await (await authedFetch(env, cookie, '/api/breakeven/runs')).json();
    assert(r.available === false && after.runs.length === 3, 'break-even: a Xero failure reports an error and saves nothing');
    restoreDate();
  }

  // ================================================================
  // BUG #24: owner: "number of transactions doesn't match what is in OOLIO".
  // Found: OOLIO renamed the report to "Weekly sales summary (D)" (lower-case
  // s/s, one combined email, new subject "Mon 16/11/26 - Sun 22/11/26") and
  // the Sales Count parser only recognised the exact text "Sales Summary", so
  // OOLIO's count was silently skipped and the app used its own POS-feed
  // count, which runs 2-10% higher (761 vs OOLIO's 730 for 16-22 Nov, +17,
  // +70, +31, +35 over four weeks). Fixed: read it case-insensitively, and a
  // week's OOLIO-report (or typed) count is never overwritten by the POS feed.
  // ================================================================
  {
    const env = { TOKENS: gmailKv(), DASHBOARD_PASSCODE: PASSCODE };
    const rgPdf = oolioReportingGroupsPdf('2026-11-16', '2026-11-22', [
      { name: 'Food', qty: 900, gross: 20000, discount: 900, surcharge: 20, net: 19120, tax: 1738, netExTax: 17382 },
      { name: 'Drink', qty: 1500, gross: 9000, discount: 400, surcharge: 40, net: 8640, tax: 785, netExTax: 7855 }
    ]);
    const summaryPdf = makeSimplePdf([
      'From: 16/11/2026 00:00', 'To: 22/11/2026 23:59', 'Weekly sales summary (D)',
      'Store Sales Count Gross Sales Discounts Surcharges Refund Amount Net Sales Taxes Net Sales Ex Tax Tips Payment Surcharges Platform Fee',
      'The Banksia Tree 730 $28,743.45 $1,336.19 $61.25 -$37.00 $27,468.51 $2,481.11 $24,987.40 $78.01 $0.00 $0.00',
      'Weekly sales summary (D) - The Banksia Tree Cafe', 'Created By: Oolio Insights'
    ]);
    const reconPdf = makeSimplePdf(['From: 16/11/2026', 'To: 22/11/2026', 'Weekly Reconciliation', 'Gross Sales $28,734.75 $3,331.00', 'Created By: Oolio']);
    const feedPdf = makeSimplePdf(['From: 16/11/2026 00:00', 'To: 22/11/2026 23:59', 'Sales feed for dashboard', 'SP-1-102368-20261119 Takeaway 19/11/2026 08:18 The Banksia Tree Halie $6.90 $0.00']);
    global.fetch = makeMockFetch([
      { match: '/gmail/v1/users/me/messages?', body: { messages: [{ id: 'gm-nov' }] } },
      { match: '/messages/gm-nov?format=full', body: gmailMessageFull('Oolio Reports <reports@oolio.com>', 'Mon 16/11/26 – Sun 22/11/26: Weekly sales summary, categories and sales feed for dashboard', [
        { filename: 'Weekly Reconciliation.pdf', attachmentId: 'att-recon' }, { filename: 'Sales feed for dashboard.pdf', attachmentId: 'att-feed' },
        { filename: 'Categories.pdf', attachmentId: 'att-cats' }, { filename: 'Weekly sales summary D.pdf', attachmentId: 'att-wss' }
      ]) },
      { match: '/attachments/att-recon', body: () => ({ data: bytesToBase64Url(reconPdf) }) },
      { match: '/attachments/att-feed', body: () => ({ data: bytesToBase64Url(feedPdf) }) },
      { match: '/attachments/att-cats', body: () => ({ data: bytesToBase64Url(rgPdf) }) },
      { match: '/attachments/att-wss', body: () => ({ data: bytesToBase64Url(summaryPdf) }) }
    ]);
    const cookie = await login(env);
    const json = await (await authedFetch(env, cookie, '/api/gmail/check', { method: 'POST' })).json();
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-11-16') || 'null');
    assert(rec && rec.covers === 730, 'transactions: the new "Weekly sales summary (D)" Sales Count (730) is read, got ' + JSON.stringify(json).slice(0, 300) + ' covers=' + (rec && rec.covers));
    assert(rec && rec.coversSource === 'oolio-report', 'transactions: the week records that its count came from OOLIO\'s report, got ' + (rec && rec.coversSource));
  }
  {
    // Run the Numbers must NOT replace OOLIO's count with the POS feed's higher live count
    useFixedDate('2026-11-30');
    const posDay = (n) => JSON.stringify({ count: n });
    const seed = {
      'xero:tenantId': 'tenant-1',
      'history:week:2026-11-16': JSON.stringify({ week: '2026-11-16', weekEnding: '2026-11-22', source: 'live', covers: 730, coversSource: 'oolio-report' }),
      'history:week:2026-11-09': JSON.stringify({ week: '2026-11-09', weekEnding: '2026-11-15', source: 'live', covers: 700 })
    };
    ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'].forEach((d, i) => { seed['data:pos:' + d] = posDay(i === 0 ? 111 : 100); }); // 711 live
    ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15'].forEach((d) => { seed['data:pos:' + d] = posDay(120); }); // 840 live
    const env = { TOKENS: xeroKv(seed), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-11-16&to=2026-11-22');
    await authedFetch(env, cookie, '/api/ownerwages?from=2026-11-09&to=2026-11-15');
    const locked = JSON.parse(env.TOKENS._store.get('history:week:2026-11-16'));
    const open = JSON.parse(env.TOKENS._store.get('history:week:2026-11-09'));
    assert(locked.covers === 730 && locked.coversSource === 'oolio-report', 'transactions: Run the Numbers leaves OOLIO\'s count (730) alone instead of the POS feed\'s 711, got ' + JSON.stringify({ c: locked.covers, s: locked.coversSource }));
    assert(open.covers === 840, 'transactions: a week with no OOLIO count still gets the POS feed count (840), got ' + open.covers);
    restoreDate();
  }

  // ================================================================
  // Dashboard transactions use OOLIO's weekly report count for finished weeks
  // (owner: "this shows the correct amount of finished, recorded
  // transactions"); the live POS tally only fills the days no such week
  // covers.
  // ================================================================
  {
    const seed = { 'xero:tenantId': 'tenant-1' };
    const week = (mon, covers, src) => { seed['history:week:' + mon] = JSON.stringify({ week: mon, covers, ...(src ? { coversSource: src } : {}) }); };
    week('2026-11-02', 762, 'oolio-report'); week('2026-11-09', 729, 'oolio-report'); week('2026-11-16', 730, 'oolio-report'); week('2026-11-23', 814, 'oolio-report');
    week('2026-10-26', 700); // an older week with NO OOLIO count: only the live tally is known
    const tallyDays = (from, n, each) => { const d0 = new Date(from + 'T12:00:00Z'); for (let i = 0; i < n; i++) { const d = new Date(d0.getTime() + i * 86400000).toISOString().slice(0, 10); seed['data:pos:' + d] = JSON.stringify({ count: each }); } };
    tallyDays('2026-10-26', 7, 120);  // 840 live for 26 Oct - 1 Nov (no official count for that week)
    tallyDays('2026-11-02', 28, 125); // the POS tally runs high: 125 a day = 875 a week vs OOLIO's 729-814
    tallyDays('2026-11-30', 1, 3);
    const env = { TOKENS: xeroKv(seed), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const metrics = async (cur) => (await (await authedFetch(env, cookie, '/api/metrics?cur=' + cur + '&refresh=1')).json()).periods.cur.pos;
    let pos = await metrics('2026-11-16_2026-11-22');
    assert(pos.count === 730 && pos.source === 'oolio-report', 'dashboard: last week = OOLIO\'s report count (730), not the POS tally (875), got ' + JSON.stringify(pos));
    pos = await metrics('2026-11-02_2026-11-29');
    assert(pos.count === 762 + 729 + 730 + 814 && pos.source === 'oolio-report', 'dashboard: four finished weeks = the sum of OOLIO\'s four counts (3,035), got ' + JSON.stringify(pos));
    pos = await metrics('2026-11-01_2026-11-30');
    assert(pos.source === 'mixed' && pos.count === 762 + 729 + 730 + 814 + 120 + 3, 'dashboard: a calendar month = the whole finished weeks from OOLIO plus the live tally for the two edge days only (1 Nov = 120, 30 Nov = 3), got ' + JSON.stringify(pos));
    pos = await metrics('2026-10-26_2026-11-01');
    assert(pos.source === 'live-tally' && pos.count === 840, 'dashboard: a week OOLIO has no count for yet falls back to the live tally, got ' + JSON.stringify(pos));
    pos = await metrics('2026-11-30_2026-11-30');
    assert(pos.source === 'live-tally' && pos.count === 3, 'dashboard: today / the week in progress is the live tally, got ' + JSON.stringify(pos));
  }

  // ================================================================
  // Safety net: an exception that escapes a handler used to reach Cloudflare
  // as its generic "Worker threw exception" HTML page - every Xero screen
  // (and the Connections screen, which reads its statuses from /api/metrics)
  // looked broken with no clue why. Now it comes back as JSON with the message.
  // ================================================================
  {
    const kv = xeroKv({ 'xero:tenantId': 'tenant-1' });
    const realPut = kv.put.bind(kv);
    kv.put = async (key, value, opts) => {
      if (String(key).startsWith('lastSync:')) throw new Error('KV put() limit exceeded for the day.');
      return realPut(key, value, opts);
    };
    const env = { TOKENS: kv, DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'BankTransactions', body: { BankTransactions: [] } },
      { match: 'Payments', body: { Payments: [] } },
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'payroll.xro/1.0/PayRuns', body: { PayRuns: [] } }
    ]);
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/cashsplit');
    const ctype = res.headers.get('Content-Type') || '';
    const body = await res.json().catch(() => null);
    assert(res.status === 500 && /json/.test(ctype) && body && body.error === 'server_error' && /limit exceeded/.test(body.message || ''), 'safety net: an unexpected exception returns JSON with its message, not Cloudflare\'s HTML crash page, got ' + res.status + ' ' + ctype + ' ' + JSON.stringify(body));
    const ok = await authedFetch(env, cookie, '/api/settings');
    assert(ok.status === 200, 'safety net: other endpoints are unaffected');
  }

  // ================================================================
  // BUG #25: owner: "why is the connections all broken?" Every Xero screen
  // (Cash Split, Dashboard figures, P&L, History pulls, the Connections
  // statuses) failed in under a second with Cloudflare's "Worker threw
  // exception" while pages that don't touch Xero worked. Cause: the shared
  // limit on simultaneous Xero calls (and the shared token-refresh lock) were
  // never given back when a request was cancelled mid-flight (the dashboard
  // aborts its own loads when the period changes or the tab closes), so after
  // three such leaks every later Xero call waited forever. Both are now
  // self-healing. These tests abandon requests that never finish and check
  // that a normal request still completes.
  // ================================================================
  {
    globalThis.XERO_SLOT_TTL_MS = 400;
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    const mocks = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } },
      { match: '/Accounts', body: { Accounts: [] } }
    ]);
    // any Xero call for the year 2020 "never returns" (its request was cancelled)
    global.fetch = (url, init) => ((typeof url === 'string' ? url : url.url).includes('2020-01') ? new Promise(() => {}) : mocks(url, init));
    const cookie = await login(env);
    for (let i = 0; i < 3; i++) authedFetch(env, cookie, '/api/pl?from=2020-01-0' + (i + 1) + '&to=2020-01-0' + (i + 2)).catch(() => {});
    await new Promise((r) => setTimeout(r, 100)); // all three are now stuck holding a place
    const winner = await Promise.race([
      authedFetch(env, cookie, '/api/pl?from=2026-08-03&to=2026-08-09').then((r) => r.json()),
      new Promise((r) => setTimeout(() => r('HUNG'), 6000))
    ]);
    assert(winner !== 'HUNG' && winner && winner.available === true, 'stuck Xero calls: after three abandoned requests hold every place, a normal request still completes once their places are taken back, got ' + (winner === 'HUNG' ? 'HUNG (the old behaviour)' : JSON.stringify(winner).slice(0, 120)));
    delete globalThis.XERO_SLOT_TTL_MS;
  }
  {
    // a token refresh whose request was cancelled never settles - the next request must not wait on it forever
    globalThis.XERO_STUCK_MS = 300;
    const env = {
      TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }),
      DASHBOARD_PASSCODE: PASSCODE, ACCOUNTING_CLIENT_ID: 'id', ACCOUNTING_CLIENT_SECRET: 'secret'
    };
    env.TOKENS._store.set('tokens:accounting', JSON.stringify({ access_token: 'old', refresh_token: 'r1', expires_at: 0 }));
    const mocks = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 }) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } },
      { match: '/Accounts', body: { Accounts: [] } },
      { match: 'identity.xero.com/connect/token', body: { access_token: 'fresh', refresh_token: 'r2', expires_in: 1800 } }
    ]);
    let tokenCalls = 0;
    global.fetch = (url, init) => {
      const u = typeof url === 'string' ? url : url.url;
      if (u.includes('identity.xero.com/connect/token') && ++tokenCalls === 1) return new Promise(() => {}); // the first refresh never comes back
      return mocks(url, init);
    };
    const cookie = await login(env);
    authedFetch(env, cookie, '/api/pl?from=2026-08-03&to=2026-08-09').catch(() => {}); // starts the refresh that hangs
    await new Promise((r) => setTimeout(r, 100));
    const winner = await Promise.race([
      authedFetch(env, cookie, '/api/pl?from=2026-08-10&to=2026-08-16').then((r) => r.json()),
      new Promise((r) => setTimeout(() => r('HUNG'), 6000))
    ]);
    assert(winner !== 'HUNG' && winner && winner.available === true, 'stuck token refresh: a later request abandons the stuck refresh and does its own instead of waiting forever, got ' + (winner === 'HUNG' ? 'HUNG (the old behaviour)' : JSON.stringify(winner).slice(0, 120)));
    delete globalThis.XERO_STUCK_MS;
  }

  // ================================================================
  // P&L on 13 four-week periods (owner instruction) with wages from the
  // payroll window. The period/budget maths lives in dashboard.html, so
  // this lifts those exact functions out of the real file and runs them
  // (nothing re-implemented here) with a fixed "today".
  // ================================================================
  {
    const html = fs.readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
    const line = (m) => { const i = html.indexOf(m); return html.slice(i, html.indexOf('\n', i)); };
    const src = [line('function stamp('), line('function addDays('), line('function iso('),
      html.slice(html.indexOf('var PL_ANCHOR = stamp'), html.indexOf('/* Cache key includes the period'))].join('\n');
    const WIM = [4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5];
    const load = (y, m, d) => new Function('tradingToday', 'weeksInMonthSetting',
      src + '\nreturn { plPeriodByIndex, resolvePLPeriod, plPeriodBudget, plPeriodName, iso, stamp };')(() => new Date(Date.UTC(y, m - 1, d, 12)), (i) => WIM[i]);

    const a = load(2026, 11, 2);
    const p1 = a.plPeriodByIndex(0), p13 = a.plPeriodByIndex(12), p14 = a.plPeriodByIndex(13);
    assert(a.iso(p1.from) === '2025-12-29' && a.iso(p1.end) === '2026-01-25' && a.plPeriodName(p1) === 'Period 1 2026', 'periods: Period 1 2026 is 29 Dec 2025 - 25 Jan 2026, got ' + a.iso(p1.from) + ' to ' + a.iso(p1.end));
    assert(a.iso(p13.from) === '2026-11-30' && a.iso(p13.end) === '2026-12-27' && a.plPeriodName(p13) === 'Period 13 2026', 'periods: Period 13 2026 ends 27 Dec 2026, got ' + a.iso(p13.end));
    assert(a.iso(p14.from) === '2026-12-28' && a.plPeriodName(p14) === 'Period 1 2027', 'periods: the next year starts on 28 Dec 2026 as Period 1 2027, got ' + a.plPeriodName(p14));

    const cur = a.resolvePLPeriod('thisPeriod'), last = a.resolvePLPeriod('lastPeriod'), ytd = a.resolvePLPeriod('ytd');
    assert(a.iso(cur.from) === '2026-11-02' && a.iso(cur.periodTo) === '2026-11-29' && a.plPeriodName(a.plPeriodByIndex(11)) === 'Period 12 2026' && Math.abs(cur.elapsedFraction - 1 / 28) < 1e-9, 'periods: on 2 Nov this period is Period 12 (2-29 Nov), 1/28 elapsed, got ' + a.iso(cur.from) + ' ' + cur.elapsedFraction);
    assert(a.iso(last.from) === '2026-10-05' && a.iso(last.to) === '2026-11-01' && last.elapsedFraction === 1, 'periods: last period is 5 Oct - 1 Nov, got ' + a.iso(last.from) + ' to ' + a.iso(last.to));
    assert(a.iso(ytd.from) === '2025-12-29' && a.iso(ytd.to) === '2026-11-01' && !ytd.empty, 'periods: completed periods this year run 29 Dec - 1 Nov, got ' + a.iso(ytd.to));
    assert(load(2026, 1, 10).resolvePLPeriod('ytd').empty === true, 'periods: nothing completed yet during Period 1 -> empty');
    const picked = a.resolvePLPeriod('p:3');
    assert(a.iso(picked.from) === '2026-03-23' && a.iso(picked.to) === '2026-04-19', 'periods: a picked period (P4) is 23 Mar - 19 Apr, got ' + a.iso(picked.from) + ' to ' + a.iso(picked.to));

    // budget: each month's budget becomes weeks (month / weeks-in-month), a week
    // belongs to the month it ENDS in; last period 5 Oct-1 Nov = 3 Oct weeks + 1 Nov week
    const byMonth = { '2026-10': { revenue: 400, cogs: 100, wages: 200, opex: 40 }, '2026-11': { revenue: 500, cogs: 120, wages: 240, opex: 60 } };
    const b = a.plPeriodBudget(last, byMonth);
    assert(b.revenue === 3 * (400 / 4) + 500 / 4 && b.wages === 3 * (200 / 4) + 240 / 4, 'period budget: 3 October weeks + 1 November week, got ' + JSON.stringify(b));
    assert(b.netProfit === b.revenue - b.cogs - b.wages - b.opex, 'period budget: net profit target = revenue - cogs - wages - opex');
    const nb = a.plPeriodBudget(last, { '2026-10': byMonth['2026-10'] });
    assert(nb.revenue === null && nb.netProfit === null, 'period budget: a week in a month with no budget gives null, never a part-total, got ' + JSON.stringify(nb));
  }
  {
    // /api/pl wages and owner wages come from the payroll window (period + 4 days, Fri-Thu)
    const pl = (wages, owner) => xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages, opex: 1000, ownerWages: owner });
    const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1' }), DASHBOARD_PASSCODE: PASSCODE };
    global.fetch = makeMockFetch([
      { match: 'Reports/ProfitAndLoss', body: (u) => (u.includes('fromDate=2026-08-07&toDate=2026-09-03') ? pl(1000, 400) : pl(111, 11)) },
      { match: 'TrackingCategories', body: { TrackingCategories: [] } }
    ]);
    const cookie = await login(env);
    const d = await (await authedFetch(env, cookie, '/api/pl?from=2026-08-03&to=2026-08-30')).json();
    assert(d.wages && d.wages.total === 1000 && d.ownerWages && d.ownerWages.actual === 400, 'P&L: wages (1000) and owner wages (400) come from the payroll window, not the plain period (111/11), got ' + JSON.stringify({ w: d.wages && d.wages.total, o: d.ownerWages && d.ownerWages.actual }));
    assert(d.payroll && d.payroll.from === '2026-08-07' && d.payroll.to === '2026-09-03' && d.payroll.pendingUntil === null, 'P&L: a finished period reports its payroll window and nothing pending, got ' + JSON.stringify(d.payroll));
    assert(d.opex && d.opex.total === 1000 && d.cogs, 'P&L: COGS/Opex still come from the plain period');
    // period still in progress: pay runs may be on their way
    const today = new Date(); const from = new Date(today.getTime() - 10 * 86400000).toISOString().slice(0, 10); const to = new Date(today.getTime() + 30 * 86400000).toISOString().slice(0, 10); /* well ahead, so UTC vs Sydney 'today' can never matter */
    global.fetch = makeMockFetch([{ match: 'Reports/ProfitAndLoss', body: pl(500, 200) }, { match: 'TrackingCategories', body: { TrackingCategories: [] } }]);
    const live = await (await authedFetch(env, cookie, '/api/pl?from=' + from + '&to=' + to)).json();
    assert(live.payroll && !!live.payroll.pendingUntil, 'P&L: a period still in progress says its last pay run is pending, got ' + JSON.stringify(live.payroll));
  }

  // ================================================================
  // BUG #20: the Cash Split saved each quarter the FIRST time it was looked
  // at - so a quarter loaded just after it closed (before late bank feed
  // lines, bills and the last pay runs were in) stayed frozen incomplete:
  // the owner's screen read COGS 23.41% / cash 8.86% against Xero's 23.39% /
  // 8.89%. A quarter is now only saved once it has settled (6 weeks after
  // it closes); until then it's fetched live. "Refresh rates" re-pulls.
  // Old saved entries (no settle rule) are ignored via a new key version.
  // ================================================================
  {
    const plBody = xeroPLReport({ boh: 100, foh: 100, retail: 0, revenue: 10000, wages: 500, opex: 1000, ownerWages: 500 });
    const run = async (isoDate, seedKv, steps) => {
      useFixedDate(isoDate);
      try {
        const env = { TOKENS: xeroKv({ 'xero:tenantId': 'tenant-1', ...(seedKv || {}) }), DASHBOARD_PASSCODE: PASSCODE };
        let gst = 0, pl = 0;
        global.fetch = makeMockFetch([
          { match: 'BankTransactions', body: () => { gst++; return { BankTransactions: [] }; } },
          { match: 'Payments', body: () => { gst++; return { Payments: [] }; } },
          { match: 'Reports/ProfitAndLoss', body: () => { pl++; return plBody; } }
        ]);
        const cookie = await login(env);
        const out = [];
        for (const path of steps) { gst = 0; pl = 0; await authedFetch(env, cookie, path); out.push({ gst, pl }); }
        return { out, env };
      } finally { restoreDate(); }
    };

    // 9 Nov 2026: the Jul-Sep quarter closed 30 Sep, only 40 days ago - NOT settled
    let r = await run('2026-11-09', null, ['/api/cashsplit', '/api/cashsplit']);
    assert(r.out[0].gst === 16 && r.out[0].pl === 4, 'quarter settling: first load fetches all four quarters, got ' + JSON.stringify(r.out[0]));
    assert(r.out[1].gst === 4 && r.out[1].pl === 1, 'quarter settling: the unsettled latest quarter is re-fetched live every time (4 GST + 1 P&L), the other three are served saved, got ' + JSON.stringify(r.out[1]));
    assert(!r.env.TOKENS._store.has('xero:gst-quarter:v2:2026-07-01') && r.env.TOKENS._store.has('xero:gst-quarter:v2:2026-04-01'), 'quarter settling: the unsettled quarter is not saved, the settled ones are');

    // 12 Nov 2026: 43 days after close - settled, so saved for good
    r = await run('2026-11-12', null, ['/api/cashsplit', '/api/cashsplit']);
    assert(r.out[1].gst === 0 && r.out[1].pl === 0 && r.env.TOKENS._store.has('xero:pl-quarter:v2:2026-07-01'), 'quarter settled: all four saved, second load makes no Xero calls, got ' + JSON.stringify(r.out[1]));

    // Refresh rates re-pulls everything and ignores the saved copies
    r = await run('2026-12-15', null, ['/api/cashsplit', '/api/cashsplit', '/api/cashsplit?refresh=1']);
    assert(r.out[1].gst === 0 && r.out[2].gst === 16 && r.out[2].pl === 4, 'refresh: normal reload uses saved quarters, ?refresh=1 re-pulls all four, got ' + JSON.stringify(r.out));

    // anything saved under the old rule is never trusted
    const stale = JSON.stringify({ g1: 999, oneA: 999, oneB: 0, counts: {} });
    r = await run('2026-12-15', { 'xero:gst-quarter:2026-07-01': stale, 'xero:gst-quarter:2026-04-01': stale, 'xero:gst-quarter:2026-01-01': stale, 'xero:gst-quarter:2025-10-01': stale }, ['/api/cashsplit']);
    assert(r.out[0].gst === 16, 'old saved quarters (pre-settle rule) are ignored and re-fetched, got ' + JSON.stringify(r.out[0]));
  }

  // ================================================================
  // BUG #14: OOLIO can genuinely fail to send a week's report at all
  // (confirmed live, repeatedly - their own developers acknowledged it
  // for one week; two more weeks showed the identical pattern the same
  // day) - nothing for Gmail-based fetchGmailOolioReport to find or
  // parse in that case, since nothing was ever sent. New
  // /api/history/manual-revenue lets the owner type the same Reporting
  // Groups figures straight from OOLIO's own dashboard for that one
  // week, tagged revenueSource:'manual' so it stays distinguishable from
  // a real OOLIO-sourced week later.
  // ================================================================
  {
    const env = { TOKENS: makeKV(), DASHBOARD_PASSCODE: PASSCODE };
    const cookie = await login(env);
    const res = await authedFetch(env, cookie, '/api/history/manual-revenue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ week: '2026-09-14', food: 13314.81, bev: 7272.13, retail: 544.88, event: 371.00, uncategorised: 0, covers: '' })
    });
    assert(res.status === 200, 'manual revenue: call succeeds');
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-09-14'));
    assert(rec.revenue.food === 13314.81 && rec.revenue.bev === 7272.13 && rec.revenue.retail === 544.88 && rec.revenue.event === 371, 'manual revenue: figures land in History exactly as typed, got ' + JSON.stringify(rec.revenue));
    assert(rec.revenueSource === 'manual', 'manual revenue: tagged revenueSource:manual, not oolio, got ' + rec.revenueSource);
    assert(rec.covers === undefined, 'manual revenue: an empty covers field is left alone rather than written as 0/NaN, got ' + rec.covers);
    // figures copied from a real exported OOLIO report are filed AS an OOLIO report
    await authedFetch(env, cookie, '/api/history/manual-revenue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ week: '2026-09-14', source: 'oolio', food: 1, bev: 2, retail: 3, event: 4, uncategorised: 5 })
    });
    const rec2 = JSON.parse(env.TOKENS._store.get('history:week:2026-09-14'));
    assert(rec2.revenueSource === 'oolio' && rec2.revenue.food === 1, 'manual revenue: source:oolio files figures from an exported OOLIO report as an OOLIO report, got ' + rec2.revenueSource);
  }
  {
    // A week with a real transaction count too, and where a live pull had
    // already set unrelated fields (cogs/wages) - manual revenue must not
    // disturb those, same null-merge contract as every other partial
    // contributor to history:week:.
    const env = {
      TOKENS: makeKV({
        'history:week:2026-09-21': JSON.stringify({ week: '2026-09-21', weekEnding: '2026-09-27', source: 'live', cogs: { food: 3000, bev: 900, retail: 0 } })
      }),
      DASHBOARD_PASSCODE: PASSCODE
    };
    const cookie = await login(env);
    await authedFetch(env, cookie, '/api/history/manual-revenue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ week: '2026-09-21', food: 14472.51, bev: 7453.51, retail: 708.60, event: 258.00, uncategorised: -46.35, covers: 672 })
    });
    const rec = JSON.parse(env.TOKENS._store.get('history:week:2026-09-21'));
    assert(rec.revenue.uncategorised === -46.35 && rec.covers === 672, 'manual revenue: a negative uncategorised figure and real covers both land correctly, got ' + JSON.stringify({ revenue: rec.revenue, covers: rec.covers }));
    assert(rec.cogs && rec.cogs.food === 3000, 'manual revenue: an existing live week\'s cogs is left untouched, got ' + JSON.stringify(rec.cogs));
  }

  console.log('\n' + passes + ' passed, ' + failures + ' failed');
  if (failures > 0) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
