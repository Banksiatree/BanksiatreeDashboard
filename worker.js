/* ============================================================================
   Venue dashboard - Worker shell (ships in the FC Member Dashboard Kit)

   You are the AI running this build. This file is YOURS to finish; the owner
   never sees it. The shell already does the hard plumbing:

     - serves the dashboard page
     - a metrics API with a fixed contract the page already understands
     - an OAuth2 begin/callback flow with token storage
     - automatic access-token refresh, INCLUDING rotating refresh tokens
       (Xero rotates the refresh token on every refresh - the store persists
       the new one every time; never cache tokens outside the store)
     - plain-English connection status for the Connections screen
     - the no-API rungs built in: POST /api/ingest (file/export data in),
       an email() handler stub for emailed reports, a scheduled() cron hook,
       and a KV day-store the export-fed adapters read from

   What you fill in: the three ADAPTERS (accounting / pos / rostering), each
   marked with  >>> ADAPTER ...  blocks. Wire them against the provider's
   CURRENT documentation, per capability-matrix.md and playbook.md.

   Rules that bind every adapter (kpi-spec.md is the law):
     - accounting supplies EVERY money figure, always ex GST/sales tax
     - pos supplies ONE number: completed transaction count (no voids/refunds)
     - rostering supplies rostered cost only (projected wage %)
     - read-only scopes/permissions everywhere
     - secrets ONLY via Worker secrets (wrangler secret put NAME) - never in
       this file, never in the repo, never echoed to the owner

   Bindings expected (wrangler.toml): TOKENS (KV). Secrets: see each adapter.
============================================================================ */

import dashboardHtml from './dashboard.html';
import PostalMime from 'postal-mime';

/* ----------------------------------------------------------------------------
   Provider adapters - THE PART YOU BUILD.
   Flip `configured: true` per source as you wire it. Until then the
   dashboard honestly shows "not configured" (never a fake zero).
---------------------------------------------------------------------------- */
/* OPTIONAL no-API hooks any adapter may add (the fallback-ladder rungs):
     mode: 'export'           - source is fed by exports, not a live API
     parseExport(env, h, raw) - raw = { text, contentType }: parse the tool's
                                exported CSV/report into day rows:
                                  pos:        [{ date:'YYYY-MM-DD', count }]
                                  accounting: [{ date, revenue, cogs, wagesSuper, overheads }]
                                  rostering:  [{ date, cost }]
                                Adding parseExport makes the dashboard's
                                Connections screen offer a file-upload panel
                                for this source (the guided-upload rung).
     scheduledPull(env, h)    - cron hook (uncomment [triggers] in
                                wrangler.toml): fetch the tool's own export
                                (its report scheduler's output, a saved export
                                URL) and h.saveIngestedRows(rows).
   In export mode, implement fetchRange/fetchMonthly via h.readIngested /
   h.monthlyIngested instead of provider calls. Emailed reports: complete the
   email() handler at the bottom (needs the owner's domain on their Cloudflare
   with Email Routing pointed at this Worker). Ingest auth: the INGEST_TOKEN
   secret; if the owner uploads by hand, that same value is their upload code. */
const ADAPTERS = {

  /* >>> ADAPTER 1: ACCOUNTING (connect this FIRST - it feeds most of the board)
     Contract:
       auth: 'oauth' with the oauth{} block filled, or 'token' for a pasted key
       status(env, h)        -> { connected, org, sandbox, lastSync }
       fetchRange(env, h, q) -> { revenue, cogs, wagesSuper, overheads }
                                 (numbers, ex GST/sales tax, for q.from..q.to
                                  inclusive, dates in the venue's books)
       fetchMonthly(env, h, q)-> { months:['YYYY-MM',...], revenue:[...],
                                   cogs:[...], wagesSuper:[...], overheads:[...] }
                                 (align arrays to months; null where no data)
     Map the owner's P&L faithfully: Revenue/Income section (trading income
     only - Other Income excluded), Cost of Sales section, wage + super
     accounts, Operating Expenses less wages/super. Do not re-categorise
     their books. See kpi-spec.md.
     Example (Xero): oauth with tokenAuth:'basic' (the token endpoint wants
     HTTP Basic client auth), scopes 'offline_access
     accounting.reports.profitandloss.read', P&L report endpoint, org name
     from the connections endpoint, sandbox = tenant name contains
     'Demo Company'. Secrets: ACCOUNTING_CLIENT_ID, ACCOUNTING_CLIENT_SECRET.
  */
  accounting: {
    configured: true,
    auth: 'oauth',
    oauth: {
      authorizeUrl: 'https://login.xero.com/identity/connect/authorize',
      tokenUrl: 'https://identity.xero.com/connect/token',
      /* accounting.banktransactions.read + accounting.payments.read added
         for the Cash Split tab's GST/PAYG rate, calculated from real
         BankTransactions/Payments (see fetchXeroCashBasisGst below) - no
         BAS/Activity Statement API exists to pull a report from (confirmed
         against Xero's full official OpenAPI spec, not guessed - see that
         function's comment). Note this app is on Xero's new granular-scope
         system (created after 2 March 2026): the older, broader
         "accounting.transactions.read" scope is invalid for apps like this
         one and Xero's OAuth screen rejects it outright with
         error=invalid_scope - it had to be split into these two specific
         ones instead. Any already-connected org needs to Reconnect on the
         Connections screen once before a new scope takes effect - the old
         token was issued without it. */
      /* accounting.budgets.read added for the P&L/Budget tabs' Budget
         Manager pull (GET Budgets). accounting.settings.read added so
         classifyAccount (see below) can read the Chart of Accounts (GET
         Accounts) - the reliable way to tell Revenue/COGS/Wages/Opex
         accounts apart, replacing an earlier attempt that read an
         undocumented report-cell field and didn't work. Any already-
         connected org needs to Reconnect once more before either new scope
         takes effect. */
      /* payroll.payruns.read added for the Cash Split tab's PAYG: the tax
         withheld on the week's pay run lives only in Xero Payroll, not in the
         P&L the rest of the app reads. Already-connected orgs need to
         Reconnect once before it takes effect; until then Cash Split says so
         and the PAYG figure can be typed in. */
      scopes: 'offline_access accounting.reports.profitandloss.read accounting.banktransactions.read accounting.payments.read accounting.budgets.read accounting.settings.read payroll.payruns.read',
      clientIdSecret: 'ACCOUNTING_CLIENT_ID',
      clientSecretSecret: 'ACCOUNTING_CLIENT_SECRET',
      tokenAuth: 'basic'
    },
    async status(env, h) {
      const tokens = await h.getTokens();
      if (!tokens) return { connected: false };
      const conns = await h.fetchJson('https://api.xero.com/connections');
      const tenant = Array.isArray(conns) ? conns[0] : null;
      return {
        connected: !!tenant,
        org: tenant ? tenant.tenantName : null,
        sandbox: !!(tenant && /demo company/i.test(tenant.tenantName || '')),
        lastSync: null
      };
    },
    async fetchRange(env, h, q) {
      const tenantId = await xeroTenantId(env, h);
      /* Revenue and the rest of the P&L are queried on DIFFERENT windows, per
         the owner's explicit instruction: Revenue is tracked via Xero's bank
         feed, which lags a trading day behind, so it's queried Tue-Mon to
         land on the right deposits. COGS/Wages/Overheads are recorded in
         Xero on their own accrual dates (bills, payroll), no lag, so they're
         queried on the true Mon-Sun trading week - the same q.from/q.to
         OOLIO uses. q.from/q.to here ARE that true Mon-Sun week. */
      const revenueQ = { from: shiftIsoDate(q.from, 1), to: shiftIsoDate(q.to, 1) };
      const [revenueResult, expenseResult] = await Promise.all([
        fetchXeroPL(h, tenantId, revenueQ.from, revenueQ.to),
        fetchXeroPL(h, tenantId, q.from, q.to)
      ]);
      return {
        revenue: revenueResult.revenue,
        cogs: expenseResult.cogs,
        wagesSuper: expenseResult.wagesSuper,
        overheads: expenseResult.overheads
      };
    },
    async fetchMonthly(env, h, q) {
      const tenantId = await xeroTenantId(env, h);
      const months = monthList(q.fromMonth, q.toMonth);
      const out = { months, revenue: [], cogs: [], wagesSuper: [], overheads: [] };
      /* Same Tue-Mon-for-Revenue vs Mon-Sun-for-everything-else split as
         fetchRange, just per calendar month instead of per week. Two P&L
         calls per month (revenue window + expense window), all months and
         both windows fetched in parallel. */
      const results = await Promise.all(months.map(async (mo) => {
        const [y, m] = mo.split('-').map(Number);
        const monthFrom = mo + '-01';
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const monthTo = mo + '-' + String(lastDay).padStart(2, '0');
        const revFrom = shiftIsoDate(monthFrom, 1);
        const revTo = shiftIsoDate(monthTo, 1);
        try {
          const [revenueResult, expenseResult] = await Promise.all([
            fetchXeroPL(h, tenantId, revFrom, revTo),
            fetchXeroPL(h, tenantId, monthFrom, monthTo)
          ]);
          return {
            revenue: revenueResult.revenue,
            cogs: expenseResult.cogs,
            wagesSuper: expenseResult.wagesSuper,
            overheads: expenseResult.overheads
          };
        } catch (e) { return null; }
      }));
      for (const r of results) {
        out.revenue.push(r ? r.revenue : null);
        out.cogs.push(r ? r.cogs : null);
        out.wagesSuper.push(r ? r.wagesSuper : null);
        out.overheads.push(r ? r.overheads : null);
      }
      return out;
    }
  },

  /* >>> ADAPTER 2: POS
     Contract:
       status(env, h)        -> { connected, org, sandbox, lastSync }
       fetchRange(env, h, q) -> { count }   (completed transactions only;
                                  exclude voided/cancelled; refunds never
                                  reduce the count; q.rollover shifts the
                                  trading-day boundary by that many hours)
       fetchMonthly(env, h, q)-> { months:[...], count:[...] }
     NEVER return a dollar figure from the POS.
     Example (Square): pasted production personal access token (secret
     POS_API_TOKEN); sandbox sign = token only answers on
     connect.squareupsandbox.com.
  */
  pos: {
    configured: true,
    auth: null,
    mode: 'export', /* OOLIO has no self-serve GET/reporting API - fed by CSV export (fallback ladder rung 4, guided upload)
                        AND, once set up in OOLIO, by their signed order.complete webhook
                        (POST /api/webhook/oolio, see apiWebhookOolio below) - both write
                        the same KV day-store. fetchRange also reconciles against per-event
                        markers written by the webhook (see writeOolioEventMarker below). */
    oauth: {},
    async status(env, h) {
      const ls = await lastSync(env, 'pos');
      return { connected: !!ls, org: 'OOLIO Sales Feed (CSV upload)', sandbox: false, lastSync: ls };
    },
    async fetchRange(env, h, q) {
      /* Reconciled against per-event markers (see writeOolioEventMarker) day
         by day, taking whichever is higher - the running total can lose a
         count when two DIFFERENT webhook deliveries land at the same instant
         (KV has no atomic increment), the markers can't. Scoped to fetchRange
         only (This week/Last week/etc, always a short range) rather than
         fetchMonthly, to keep the 24-month trend on its existing fast path. */
      const allDates = eachDate(q.from, q.to);
      const official = await oolioReportedWeeks(env, q.from, q.to);
      const dates = allDates.filter((d) => !official.covered.has(d));
      const [blobRaws, markerCounts] = await Promise.all([
        Promise.all(dates.map((d) => env.TOKENS.get('data:pos:' + d))),
        Promise.all(dates.map((d) => countOolioEventMarkers(env, d)))
      ]);
      let total = official.total;
      dates.forEach((d, i) => {
        let blobCount = 0;
        if (blobRaws[i]) { try { blobCount = JSON.parse(blobRaws[i]).count || 0; } catch (e) {} }
        total += Math.max(blobCount, markerCounts[i]);
      });
      /* source: where the number comes from, so the page can say when part of it
         is only the live running count (OOLIO's final figure arrives Monday). */
      const source = dates.length === 0 ? 'oolio-report' : (official.covered.size ? 'mixed' : 'live-tally');
      return { count: total, source };
    },
    async fetchMonthly(env, h, q) {
      const r = await h.monthlyIngested(q.fromMonth, q.toMonth);
      return { months: r.months, count: r.byMonth.map((m) => (m ? (m.count || 0) : null)) };
    },
    /* OOLIO Sales Feed CSV columns (confirmed from a real export):
       Order No., Type, Date/Time, Store, Created By, Gross Sales, Discounts,
       Surcharges, Net Sales, Taxes, Net Sales ex Tax, Tips, Payment Surcharges,
       Cash Rounding, Total Collected, Receipt
       No Status column - a transaction counts as completed unless it's an
       exact duplicate row (re-exported overlap) or a true all-zero row
       (Gross Sales, Net Sales and Total Collected all $0.00). */
    async parseExport(env, h, raw) {
      const rows = parseCsv(raw.text);
      if (!rows.length) return [];
      const header = rows[0].map((c) => c.trim());
      const idx = (name) => header.indexOf(name);
      const iDateTime = idx('Date/Time');
      const iGross = idx('Gross Sales');
      const iNet = idx('Net Sales');
      const iTotal = idx('Total Collected');
      if (iDateTime < 0 || iGross < 0 || iNet < 0 || iTotal < 0) {
        throw new Error('unexpected OOLIO export columns');
      }
      const seen = new Set();
      const byDate = {};
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.length < header.length) continue;
        const key = r.join('\u0001');
        if (seen.has(key)) continue; /* exact duplicate row - skip */
        seen.add(key);
        if (r[iGross] === '$0.00' && r[iNet] === '$0.00' && r[iTotal] === '$0.00') continue; /* all-zero row */
        const isoDate = oolioDateToIso(r[iDateTime]);
        if (!isoDate) continue;
        byDate[isoDate] = (byDate[isoDate] || 0) + 1;
      }
      return Object.entries(byDate).map(([date, count]) => ({ date, count }));
    }
  },

  /* >>> ADAPTER 3: ROSTERING (optional - only if the owner has one)
     Contract:
       status(env, h)        -> { connected, org, sandbox, lastSync }
       fetchRange(env, h, q) -> { cost }    (rostered labour cost for the
                                  period; powers the PROJECTED wage % only)
     If this source is gated or absent, leave configured:false - the actual
     Wage % from accounting already covers the board (fallback ladder).
     Example (Deputy): pasted permanent token (secret ROSTERING_API_TOKEN).
  */
  rostering: {
    configured: false,
    auth: null,
    oauth: {},
    async status(env, h) { return { connected: false }; },
    async fetchRange(env, h, q) { throw new NotConfigured('rostering'); },
    async fetchMonthly(env, h, q) { return { months: [], cost: [] }; }
  },

  /* >>> Not a KPI adapter - a report-delivery mechanism. The owner's email
     is Google-hosted, so rather than moving their domain's DNS to
     Cloudflare (needed for the Email Routing rung, and real risk to their
     live email if done wrong), OOLIO's scheduled Revenue Performance
     Report email is instead read straight out of Gmail via Google's own
     API - no DNS/nameserver changes at all. Added as its own ADAPTERS
     entry purely so it can reuse the existing generic OAuth machinery
     (authStart/authCallback/getValidAccessToken/makeHelpers, all keyed by
     ADAPTERS[source]) - it deliberately has no fetchRange/fetchMonthly/
     status of the KPI-adapter shape, and is NOT in the 'accounting'/'pos'/
     'rostering' lists used by apiMetrics/apiCashSplit/the Connections
     loop, so it can never be mistaken for a business-data source there.
     Scope is read-only and narrow (gmail.readonly) - see
     fetchGmailOolioReport below for exactly what it reads (only
     messages under a Gmail label the owner sets up themselves, never the
     whole inbox). access_type=offline + prompt=consent (extraAuthParams)
     because Google only returns a refresh_token on the first consent
     otherwise, silently breaking the daily poll days or weeks later. */
  gmail: {
    configured: true,
    auth: 'oauth',
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/gmail.readonly',
      clientIdSecret: 'GMAIL_CLIENT_ID',
      clientSecretSecret: 'GMAIL_CLIENT_SECRET',
      tokenAuth: 'post',
      extraAuthParams: { access_type: 'offline', prompt: 'consent' }
    },
    async status(env, h) {
      const tokens = await h.getTokens();
      return { connected: !!(tokens && tokens.access_token) };
    }
  }
};

/* ----------------------------------------------------------------------------
   Xero helpers: tenant id lookup (cached in KV - avoids a /connections call
   on every metrics request) and the P&L section walker.
---------------------------------------------------------------------------- */
async function xeroTenantId(env, h) {
  const cached = env.TOKENS ? await env.TOKENS.get('xero:tenantId') : null;
  if (cached) return cached;
  const conns = await h.fetchJson('https://api.xero.com/connections');
  const tenant = Array.isArray(conns) ? conns[0] : null;
  if (!tenant) { const e = new Error('no Xero tenant'); e.status = 401; throw e; }
  if (env.TOKENS) await env.TOKENS.put('xero:tenantId', tenant.tenantId, { expirationTtl: 3600 });
  return tenant.tenantId;
}

/* Wage/super keyword match, per capability-matrix.md. "Our Wages", "Owner
   Super Expense" and "Distribution of Profit" are the owner's own
   equity-style drawings, not operating wages or overheads, so all three are
   excluded entirely rather than counted as wagesSuper or overheads.
   CORRECTED to match the owner's real chart of accounts (confirmed against
   an actual P&L export) - the owner's wage account is literally named "Our
   Wages", not "Owner Wages and Salaries" as first assumed, which is why
   Wage % was running ~40pts too high every week: owner's wages were being
   counted as staff wage cost instead of excluded. The bookkeeper has since
   also split super into separate "Owner Super Expense" (excluded, same as
   wages) and "Staff Super Expense" (a real wage cost - matches the general
   WAGE_KEYWORD_RE below, no separate rule needed). */
const WAGE_KEYWORD_RE = /wages|salaries|superannuation|super|payroll|annual leave|long service|workcover/i;
const OWNER_WAGE_RE = /^our\s+wages$/i;
const OWNER_SUPER_RE = /owner['’]?s?\s+super(annuation)?(\s+expense)?/i;
const DISTRIBUTION_OF_PROFIT_RE = /distribution\s+of\s+profit/i;

function xeroCellValue(row, periodIndex) {
  const c = row.Cells && row.Cells[periodIndex + 1];
  if (!c) return 0;
  const v = parseFloat(String(c.Value || '0').replace(/[^0-9.\-]/g, ''));
  return isFinite(v) ? v : 0;
}
function findXeroSummary(section) {
  for (const row of section.Rows || []) {
    if (row.RowType === 'SummaryRow') return row;
    if (row.RowType === 'Section') { const s = findXeroSummary(row); if (s) return s; }
  }
  return null;
}
function walkXeroOpex(section, periodIndex, acc) {
  for (const row of section.Rows || []) {
    if (row.RowType === 'Row') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      const val = xeroCellValue(row, periodIndex);
      if (DISTRIBUTION_OF_PROFIT_RE.test(label)) continue; /* excluded entirely */
      if (OWNER_WAGE_RE.test(label)) continue; /* excluded entirely */
      if (OWNER_SUPER_RE.test(label)) continue; /* excluded entirely */
      if (WAGE_KEYWORD_RE.test(label)) acc.wagesSuper += val;
      else acc.overheads += val;
    } else if (row.RowType === 'Section') {
      walkXeroOpex(row, periodIndex, acc);
    }
  }
}
/* CONFIRMED LIVE (not a guess): reading Xero's own bottom-line "Net
   Profit" row doesn't work for this business - their Chart of Accounts
   includes a "Distribution of profit" operating-expense line that
   sweeps whatever profit exists out as an expense, so Xero's own Net
   Profit always computes to exactly $0.00 (Gross Profit + Other Income
   - Operating Expenses cancels out to the cent, every period - verified
   directly against the real report). Cash Split's own Net Profit is
   instead Gross Profit + Other Income - Operating Expenses, EXCLUDING
   only "Distribution of profit" specifically (a profit-sweep mechanism,
   not a real cost) - Wages/Owner wages (e.g. "Our Wages") stay INSIDE
   this total as real costs, explicit owner instruction, deliberately
   different from walkXeroOpex's exclusions used elsewhere in this file
   (P&L tab, History) which pull owner wages out as their own separate
   line - this is a distinct formula for this one rate only. */
function findXeroRowByLabel(rows, labelRe) {
  for (const row of rows || []) {
    if (row.RowType === 'Row' || row.RowType === 'SummaryRow') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      if (labelRe.test(label.trim())) return row;
    }
    if (row.Rows) {
      const found = findXeroRowByLabel(row.Rows, labelRe);
      if (found) return found;
    }
  }
  return null;
}
function sumXeroSectionExcluding(section, periodIndex, excludeRe) {
  let total = 0;
  for (const row of section.Rows || []) {
    if (row.RowType === 'Row') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      if (excludeRe.test(label)) continue;
      total += xeroCellValue(row, periodIndex);
    } else if (row.RowType === 'Section') {
      total += sumXeroSectionExcluding(row, periodIndex, excludeRe);
    }
  }
  return total;
}

function walkXeroPL(reportRows, periodIndex) {
  let revenue = 0, cogs = 0, otherIncome = 0, opexExclDistribution = null;
  const opexAcc = { wagesSuper: 0, overheads: 0 };
  for (const row of reportRows) {
    if (row.RowType !== 'Section') continue;
    const title = (row.Title || '').toLowerCase();
    /* Cost of Sales checked FIRST and revenue matching explicitly excludes
       it - both titles can contain the word "sales", so order/exclusion
       here matters to avoid COGS being miscounted as Revenue. */
    if (title.includes('cost of sales')) {
      const s = findXeroSummary(row);
      cogs += s ? xeroCellValue(s, periodIndex) : 0;
    } else if (title.includes('other income')) {
      const s = findXeroSummary(row);
      otherIncome += s ? xeroCellValue(s, periodIndex) : 0;
    } else if (!title.includes('other') && (title.includes('income') || title.includes('revenue') || title.includes('trading income'))) {
      const s = findXeroSummary(row);
      revenue += s ? xeroCellValue(s, periodIndex) : 0;
    } else if (title.includes('operating expenses') || title === 'expenses' || title.includes('less operating expenses')) {
      walkXeroOpex(row, periodIndex, opexAcc);
      opexExclDistribution = sumXeroSectionExcluding(row, periodIndex, DISTRIBUTION_OF_PROFIT_RE);
    }
  }
  const grossProfitRow = findXeroRowByLabel(reportRows, /^gross profit$/i);
  const grossProfit = grossProfitRow ? xeroCellValue(grossProfitRow, periodIndex) : (revenue - cogs);
  const netProfit = opexExclDistribution == null ? null : (grossProfit + otherIncome - opexExclDistribution);
  return { revenue, cogs, wagesSuper: opexAcc.wagesSuper, overheads: opexAcc.overheads, netProfit };
}

/* Issues one Xero P&L call for a date range and returns the parsed figures.
   Used twice per period by the accounting adapter (once for Revenue's Tue-
   Mon window, once for COGS/Wages/Overheads' Mon-Sun window). */
async function fetchXeroPL(h, tenantId, from, to) {
  const url = 'https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=' + from + '&toDate=' + to;
  const data = await h.fetchJson(url, { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const rows = (data && data.Reports && data.Reports[0] && data.Reports[0].Rows) || [];
  return walkXeroPL(rows, 0);
}

/* ----------------------------------------------------------------------------
   P&L tab (banksia-dashboard-spec.md #3.2). Xero has no public API for saved/
   custom report layouts ("Profit and Loss - Weekly KPI (COGS/WAGES)" only
   exist as report-designer layouts in the Xero UI, not fetchable by name or
   ID - confirmed against Xero's own developer forum, an open unimplemented
   feature request). Same underlying ledger though, so this replicates the
   same figures via the plain Reports/ProfitAndLoss endpoint:
     - Wages split (Kitchen/BOH, FOH, Owner): the "Labour" tracking
       category IS fetchable - trackingCategoryID returns one column per
       tracking option, covering the whole P&L.
     - COGS split (FOH/BOH/Retail): no tracking category confirmed for this
       one, so it's a keyword/account-code match on the Cost of Sales rows,
       with anything unmatched landing in a visible "uncategorised" bucket
       rather than being silently guessed into FOH or BOH.
   dashboard.html computes every derived figure (status colour, catch-up
   gaps, transaction targets) from the raw numbers this returns - same rule
   as the rest of the file (see dashboard.html's own header comment).
---------------------------------------------------------------------------- */

/* Account-name lookup, not keyword regex - confirmed directly against the
   owner's real Chart of Accounts (their "COGS BOH"/"COGS FOH" custom saved
   report, which Xero's API can't fetch by name - a documented limitation,
   not something guessable from account names either: real BOH accounts
   here are things like "Drystore/frozen" and "Consumables", which no
   food/kitchen keyword would ever match). Anything not in this list falls
   into 'uncategorised' rather than being guessed - same visible-catch-all
   principle as before, but the catch-all should now only ever catch a
   genuinely NEW account the owner adds later, not most of BOH like before.
   Keep this list in sync with the owner's Chart of Accounts if they add or
   rename Cost of Sales accounts. */
const COGS_BOH_ACCOUNTS = new Set([
  'bakery', 'consumables', 'drystore/frozen', 'eggs', 'freight',
  'fruit & vegetables', 'processed meats', 'raw meat', 'seafood', 'packaging - boh'
]);
const COGS_FOH_ACCOUNTS = new Set([
  'beer, wine & spirits', 'coffee, milk & tea', 'juices', 'packaging - foh', 'soft drinks'
]);
const COGS_RETAIL_RE = /5-3600|retail/i;

function walkXeroCogsSplit(section, periodIndex, acc) {
  for (const row of section.Rows || []) {
    if (row.RowType === 'Row') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      const value = xeroCellValue(row, periodIndex);
      const key = label.trim().toLowerCase();
      let bucket;
      if (COGS_RETAIL_RE.test(label)) bucket = 'retail';
      else if (COGS_BOH_ACCOUNTS.has(key)) bucket = 'boh';
      else if (COGS_FOH_ACCOUNTS.has(key)) bucket = 'foh';
      else bucket = 'uncategorised';
      acc.buckets[bucket] += value;
      acc.lines.push({ label, value, bucket });
    } else if (row.RowType === 'Section') {
      walkXeroCogsSplit(row, periodIndex, acc);
    }
  }
}

/* Revenue-by-channel (Food/Bev/Uber/Event/Retail) is NEVER derived from
   Xero - removed entirely per explicit owner instruction, after this
   venue's Trading Income accounts were confirmed to be organised by
   payment channel (Cash deposits/Eftpos Sales/Delivery sales/...), not
   product category, making any Xero-side keyword guess structurally
   wrong, and after a guess-based "safe fallback" version of this still
   caused real data loss on a live pull. The only source for this
   breakdown is OOLIO's own Reporting Groups report (see
   fetchGmailOolioReport / oolioRevenueFromReportingGroups below). */

/* Splits Operating Expenses into: owner's own equity-style drawings
   (excluded from every other bucket, same OWNER_WAGE_RE/OWNER_SUPER_RE/
   DISTRIBUTION_OF_PROFIT_RE as walkXeroOpex - becomes the waterfall's
   "Owner wages" line), staff wages (WAGE_KEYWORD_RE), and everything else
   (the Opex line-item list the P&L tab's "Opex total" dropdown shows -
   whatever new accounts the bookkeeper adds later show up here
   automatically, nothing to hardcode). */
function walkXeroOpexDetail(section, periodIndex, acc) {
  for (const row of section.Rows || []) {
    if (row.RowType === 'Row') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      const value = xeroCellValue(row, periodIndex);
      if (DISTRIBUTION_OF_PROFIT_RE.test(label) || OWNER_WAGE_RE.test(label) || OWNER_SUPER_RE.test(label)) {
        acc.ownerWages += value;
        acc.ownerWagesLines.push({ label, value });
      } else if (WAGE_KEYWORD_RE.test(label)) {
        acc.wagesSuperExclOwner += value;
        acc.wageLines.push({ label, value });
      } else {
        acc.opexTotal += value;
        acc.opexLines.push({ label, value });
      }
    } else if (row.RowType === 'Section') {
      walkXeroOpexDetail(row, periodIndex, acc);
    }
  }
}

function walkXeroPLSplit(reportRows, periodIndex) {
  let revenue = 0;
  const cogsAcc = { buckets: { foh: 0, boh: 0, retail: 0, uncategorised: 0 }, lines: [] };
  const opexAcc = { opexLines: [], opexTotal: 0, wageLines: [], wagesSuperExclOwner: 0, ownerWages: 0, ownerWagesLines: [] };
  for (const row of reportRows) {
    if (row.RowType !== 'Section') continue;
    const title = (row.Title || '').toLowerCase();
    if (title.includes('cost of sales')) {
      walkXeroCogsSplit(row, periodIndex, cogsAcc);
    } else if (!title.includes('other') && (title.includes('income') || title.includes('revenue') || title.includes('trading income'))) {
      const s = findXeroSummary(row);
      revenue += s ? xeroCellValue(s, periodIndex) : 0;
    } else if (title.includes('operating expenses') || title === 'expenses' || title.includes('less operating expenses')) {
      walkXeroOpexDetail(row, periodIndex, opexAcc);
    }
  }
  return { revenue, cogs: cogsAcc, opex: opexAcc };
}

/* Same plain report call fetchXeroPL uses, just returning the fuller split
   structure walkXeroPLSplit builds instead of walkXeroPL's flat totals. */
async function fetchXeroPLSplit(h, tenantId, from, to) {
  const url = 'https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=' + from + '&toDate=' + to;
  const data = await h.fetchJson(url, { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const rows = (data && data.Reports && data.Reports[0] && data.Reports[0].Rows) || [];
  return walkXeroPLSplit(rows, 0);
}

/* Tracking category lookup, cached in KV like xeroTenantId - avoids a
   TrackingCategories call on every P&L fetch. Case-insensitive substring
   match on Name (e.g. "Labour"), only considers ACTIVE categories. */
async function xeroTrackingCategoryId(env, h, tenantId, nameSubstring) {
  const cacheKey = 'xero:trackingcat:' + nameSubstring.toLowerCase();
  const cached = env.TOKENS ? await env.TOKENS.get(cacheKey) : null;
  if (cached) return cached;
  const data = await h.fetchJson('https://api.xero.com/api.xro/2.0/TrackingCategories', { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const cats = (data && data.TrackingCategories) || [];
  const needle = nameSubstring.toLowerCase();
  const match = cats.find((c) => c.Status === 'ACTIVE' && (c.Name || '').toLowerCase().includes(needle));
  if (!match) return null;
  if (env.TOKENS) await env.TOKENS.put(cacheKey, match.TrackingCategoryID, { expirationTtl: 3600 });
  return match.TrackingCategoryID;
}

const WAGE_OWNER_OPTION_RE = /admin/i;
const WAGE_BOH_OPTION_RE = /boh|kitchen|back/i;
const WAGE_FOH_OPTION_RE = /foh|front/i;

function walkXeroWageColumns(section, columnCount, sums) {
  for (const row of section.Rows || []) {
    if (row.RowType === 'Row') {
      const label = (row.Cells && row.Cells[0] && row.Cells[0].Value) || '';
      if (!WAGE_KEYWORD_RE.test(label) || OWNER_WAGE_RE.test(label) || OWNER_SUPER_RE.test(label) || DISTRIBUTION_OF_PROFIT_RE.test(label)) continue;
      for (let i = 0; i < columnCount; i++) sums[i] += xeroCellValue(row, i);
    } else if (row.RowType === 'Section') {
      walkXeroWageColumns(row, columnCount, sums);
    }
  }
}

/* Reports/ProfitAndLoss with trackingCategoryID (no trackingOptionID)
   returns ONE period but a column PER tracking option instead of a single
   total column - the Header row's cells (after the label column) name each
   option. Wage-keyword rows are summed per column, then each column is
   matched to a display bucket by keyword; anything that doesn't match
   Admin/BOH/FOH keeps its own literal Xero option name rather than being
   dropped, same "nothing silently goes missing" rule as the Opex lines. */
async function fetchXeroWagesSplit(h, tenantId, from, to, trackingCategoryId) {
  const url = 'https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=' + from + '&toDate=' + to + '&trackingCategoryID=' + trackingCategoryId;
  const data = await h.fetchJson(url, { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const report = data && data.Reports && data.Reports[0];
  const rows = (report && report.Rows) || [];
  const headerRow = rows.find((r) => r.RowType === 'Header');
  const headerCells = (headerRow && headerRow.Cells) || [];
  const optionNames = headerCells.slice(1).map((c) => c.Value || 'Unassigned');
  if (!optionNames.length) return null;
  const sums = optionNames.map(() => 0);
  for (const row of rows) {
    if (row.RowType !== 'Section') continue;
    const title = (row.Title || '').toLowerCase();
    if (title.includes('operating expenses') || title === 'expenses' || title.includes('less operating expenses')) {
      walkXeroWageColumns(row, optionNames.length, sums);
    }
  }
  const buckets = { kitchenBoh: 0, foh: 0, owner: 0, other: {} };
  optionNames.forEach((name, i) => {
    const val = sums[i];
    if (WAGE_OWNER_OPTION_RE.test(name)) buckets.owner += val;
    else if (WAGE_BOH_OPTION_RE.test(name)) buckets.kitchenBoh += val;
    else if (WAGE_FOH_OPTION_RE.test(name)) buckets.foh += val;
    else buckets.other[name] = (buckets.other[name] || 0) + val;
  });
  return buckets;
}

/* Chart of Accounts, cached in KV (~1hr - it rarely changes and both the
   P&L and Budget tabs need it on every fetch) same TTL-caching pattern as
   xeroTenantId. This is the RELIABLE way to classify an account
   (Revenue/COGS/Wages/Opex) - Xero tags every account with a Type
   (confirmed against Xero's own OpenAPI spec: SALES/REVENUE, DIRECTCOSTS,
   OVERHEADS/EXPENSE, plus balance-sheet types this app doesn't care about).
   Replaces an earlier attempt that read an account-id field off
   Reports/ProfitAndLoss cells, which doesn't reliably carry one. */
async function fetchXeroAccounts(env, h, tenantId) {
  const cacheKey = 'xero:accounts';
  if (env.TOKENS) {
    const cached = await env.TOKENS.get(cacheKey);
    if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  }
  const data = await h.fetchJson('https://api.xero.com/api.xro/2.0/Accounts', { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const accounts = (data && data.Accounts) || [];
  if (env.TOKENS) await env.TOKENS.put(cacheKey, JSON.stringify(accounts), { expirationTtl: 3600 });
  return accounts;
}

/* 'revenue'|'cogs'|'wages'|'owner'|'opex', or null (excluded - balance
   sheet accounts, Other Income). Same OWNER_WAGE_RE/OWNER_SUPER_RE/
   DISTRIBUTION_OF_PROFIT_RE/WAGE_KEYWORD_RE that already govern this
   classification everywhere else in the file - one rule, not a second one
   that could drift out of sync. */
function classifyAccount(account) {
  const type = account.Type || '';
  const name = account.Name || '';
  if (type === 'SALES' || type === 'REVENUE') return 'revenue';
  if (type === 'DIRECTCOSTS') return 'cogs';
  if (type === 'OVERHEADS' || type === 'EXPENSE') {
    if (DISTRIBUTION_OF_PROFIT_RE.test(name) || OWNER_WAGE_RE.test(name) || OWNER_SUPER_RE.test(name)) return 'owner';
    if (WAGE_KEYWORD_RE.test(name)) return 'wages';
    return 'opex';
  }
  return null;
}

/* AccountID -> bucket, and AccountID -> Name (the latter for the Budget
   tab's Opex line-item labels). Shared by apiPL's budget section and
   apiBudget. */
function buildAccountBucketMap(accounts) {
  const bucketMap = {}, nameMap = {};
  accounts.forEach((a) => {
    const bucket = classifyAccount(a);
    if (!bucket) return;
    bucketMap[a.AccountID] = bucket;
    nameMap[a.AccountID] = a.Name;
  });
  return { bucketMap, nameMap };
}

/* Budget Manager (whole-of-business only - Xero's Budget Manager has no
   tracking-category split, per the spec). GET Budgets with no BudgetID
   returns the default Overall Budget: BudgetLines keyed by AccountID, each
   with a monthly BudgetBalances array. Split into a raw fetch and a pure
   per-month bucketing function so both the P&L tab (sums whichever months
   fall in its requested range) and the Budget tab (exposes all 12 months
   of a year) share the same underlying code. */
/* Two calls, not one - confirmed against Xero's own OpenAPI spec (its
   official example response for the plain list call shows BudgetLines: []
   on every budget, even real approved ones with real data): GET /Budgets
   only ever returns budget METADATA (BudgetID, Type, Description, Status),
   never populated BudgetLines - you have to follow up with GET
   /Budgets/{BudgetID} for the one budget that matters to actually get its
   line items. This was the real reason the table stayed empty even after
   the Chart-of-Accounts fix (which was correct on its own, just fetching
   from an endpoint that can never have data). Picks the Type:'OVERALL'
   budget (matches the spec's whole-of-business-only requirement); falls
   back to the first budget in the list if none is explicitly OVERALL. */
/* dateFrom/dateTo (YYYY-MM-DD) are passed explicitly to the detail call -
   left unscoped, live testing against the real org showed Xero silently
   narrows the response to a default handful of periods clustered around
   today (three identical-looking months, not real distinct budget data),
   rather than the whole budget. */
async function fetchXeroBudgetLines(h, tenantId, dateFrom, dateTo, debugOut) {
  const listData = await h.fetchJson('https://api.xero.com/api.xro/2.0/Budgets', { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const list = (listData && listData.Budgets) || [];
  if (debugOut) debugOut.budgetList = list.map((b) => ({ BudgetID: b.BudgetID, Type: b.Type, Description: b.Description, Status: b.Status }));
  if (!list.length) return [];
  const chosen = list.find((b) => b.Type === 'OVERALL') || list[0];
  const params = new URLSearchParams({ DateFrom: dateFrom, DateTo: dateTo });
  const detailData = await h.fetchJson('https://api.xero.com/api.xro/2.0/Budgets/' + chosen.BudgetID + '?' + params.toString(), { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
  const detail = (detailData && detailData.Budgets && detailData.Budgets[0]) || (detailData && detailData.Budgets);
  const lines = (detail && detail.BudgetLines) || [];
  if (debugOut) debugOut.sampleFullBudgetBalances = (lines[0] && lines[0].BudgetBalances) || null;
  return lines;
}

/* bucketMap/nameMap from buildAccountBucketMap. Returns { 'YYYY-MM':
   {revenue,cogs,wages,opex,ownerPay,opexLines:[{label,value}],matched},
   ... } for every month any matched line has a balance for - matched
   counts how many balances actually resolved to a bucket, so the caller
   can tell a genuinely-zero budget apart from the bucketing not working.
   opexLines is the Budget tab's line-item detail, one entry per budgeted
   opex account for that month - mirrors the P&L tab's own Opex dropdown. */
/* BudgetBalance.Period is documented as looking like "2019-08", but Xero's
   own OpenAPI spec flags it x-is-msdate - the same ".NET-wrapped"
   /Date(1234567890000+0000)/ format parseXeroApiDate already handles for
   other endpoints in this file, not a plain "YYYY-MM" string. Handles all
   three shapes actually seen in the wild (wrapped date, YYYY-MM-DD, bare
   YYYY-MM) rather than betting on the docs being right about just one. */
function xeroPeriodMonth(period) {
  if (!period) return null;
  const s = String(period);
  const m = /\/Date\((\d+)/.exec(s);
  if (m) return new Date(Number(m[1])).toISOString().slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 7);
  return null;
}

function bucketBudgetLinesByMonth(lines, bucketMap, nameMap) {
  const byMonth = {};
  for (const line of lines) {
    const bucket = bucketMap[line.AccountID];
    if (!bucket) continue;
    const label = (nameMap && nameMap[line.AccountID]) || 'Unknown account';
    for (const bal of line.BudgetBalances || []) {
      const month = xeroPeriodMonth(bal.Period);
      if (!month) continue;
      if (!byMonth[month]) byMonth[month] = { revenue: 0, cogs: 0, wages: 0, opex: 0, ownerPay: 0, opexLines: [], matched: 0 };
      /* Number(...) not a bare || fallback - Xero's own example response
         for this field shows it quoted ("1000") even though the schema
         types it as a number, so coerce defensively rather than risk
         string concatenation. */
      const amt = Number(bal.Amount) || 0;
      const key = bucket === 'owner' ? 'ownerPay' : bucket;
      byMonth[month][key] = (byMonth[month][key] || 0) + amt;
      if (bucket === 'opex') byMonth[month].opexLines.push({ label, value: amt });
      byMonth[month].matched++;
    }
  }
  return byMonth;
}

/* Thin wrapper kept for apiPL: sums whichever months in byMonth fall in
   [from,to] into one range total, same shape apiPL has always depended on. */
async function fetchXeroBudget(h, tenantId, from, to, bucketMap, nameMap) {
  const lines = await fetchXeroBudgetLines(h, tenantId, from, to);
  const byMonth = bucketBudgetLinesByMonth(lines, bucketMap, nameMap);
  const fromMonth = from.slice(0, 7), toMonth = to.slice(0, 7);
  const totals = { revenue: 0, cogs: 0, wages: 0, opex: 0, ownerPay: 0 };
  const monthly = {};
  let matchedLines = 0;
  for (const [month, vals] of Object.entries(byMonth)) {
    if (month < fromMonth || month > toMonth) continue;
    for (const b of ['revenue', 'cogs', 'wages', 'opex', 'ownerPay']) { totals[b] += vals[b] || 0; }
    matchedLines += vals.matched;
    /* The P&L tab runs on 4-week periods that straddle calendar months, so
       it needs each month's budget on its own (to turn into weeks), not
       only the sum across the range. */
    monthly[month] = { revenue: vals.revenue, cogs: vals.cogs, wages: vals.wages, opex: vals.opex, ownerPay: vals.ownerPay };
  }
  totals.netProfit = totals.revenue - totals.cogs - totals.wages - totals.opex;
  return { totals, byMonth: monthly, matchedLines, totalLines: lines.length };
}

/* GET /api/pl - powers the P&L tab. Every section is fetched independently
   and wrapped in its own try/catch (same "one source failing never breaks
   the rest of the payload" rule as apiCashSplit) - a Budget Manager hiccup
   should never blank out the actual figures, and vice versa. Every derived
   figure (status colour, catch-up gaps, transaction targets) is left to
   dashboard.html, same rule as the rest of the app: the Worker supplies raw
   data, the dashboard computes metrics. */

/* P&L's transaction count and History's transaction count used to come
   from two different places (the POS webhook/CSV feed vs OOLIO's own
   Sales Summary report once History pulls one in) and could genuinely
   disagree for the same month, confirmed live (2953 vs 3344) - explicit
   owner instruction to make both always agree, by having P&L read the
   exact same covers figure History already has per week, rather than
   pulling its own separate count. Sums history:week:'s covers field for
   every week whose weekEnding falls in [from,to] - the same "which month
   does this week belong to" rule History's own month grouping uses
   (weekEnding.slice(0,7)), so a P&L calendar-month period lines up with
   the same weeks History would show for that month. Returns null (not
   0) if no week in range has a covers figure yet, so the dashboard can
   tell "genuinely zero" from "nothing pulled for this period yet". */
async function sumHistoryCoversInRange(env, from, to) {
  let total = 0, any = false;
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: 'history:week:', cursor } : { prefix: 'history:week:' });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    raws.forEach((raw) => {
      if (!raw) return;
      let rec; try { rec = JSON.parse(raw); } catch (e) { return; }
      if (rec.weekEnding >= from && rec.weekEnding <= to && typeof rec.covers === 'number') {
        total += rec.covers;
        any = true;
      }
    });
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return any ? total : null;
}

async function apiPL(env, url) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });

  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return json({ error: 'bad range' }, 400);
  }

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }

  const revFrom = shiftIsoDate(from, 1);
  const revTo = shiftIsoDate(to, 1);

  const errors = {};
  let split = null;
  try {
    split = await fetchXeroPLSplit(h, tenantId, from, to);
  } catch (err) { errors.pl = plainError(err.status || 500); }

  let revenueOnly = null;
  try {
    revenueOnly = (await fetchXeroPLSplit(h, tenantId, revFrom, revTo)).revenue;
  } catch (err) { errors.revenue = plainError(err.status || 500); }

  /* Wages and owner wages come from the PAYROLL window (see payrollWindow):
     a week's pay run is scheduled on the Monday after the week and paid that
     Wednesday (Thursday after a Monday holiday), future-dated in Xero. Same
     rule History uses, so the two tabs agree. Shifting the whole period by
     PAYROLL_LAG_DAYS (4: Friday to Thursday) takes the first week's run to
     the Friday-start and the last week's run to the Thursday after the
     period ends. While the period itself is still running, the later weeks'
     runs can't exist yet - reported as payroll.pendingUntil, never silently
     shown as a finished figure. */
  const wagesFrom = shiftIsoDate(from, PAYROLL_LAG_DAYS);
  const wagesTo = shiftIsoDate(to, PAYROLL_LAG_DAYS);
  const todayIso = todaySydneyIso();
  let wagesFlat = null;
  try {
    wagesFlat = await fetchXeroPLSplit(h, tenantId, wagesFrom, wagesTo);
  } catch (err) { errors.wages = plainError(err.status || 500); }

  let wagesSplit = null;
  try {
    const trackingCategoryId = await xeroTrackingCategoryId(env, h, tenantId, 'labour');
    if (trackingCategoryId) wagesSplit = await fetchXeroWagesSplit(h, tenantId, wagesFrom, wagesTo, trackingCategoryId);
  } catch (err) { errors.wages = plainError(err.status || 500); }

  let transactions = null;
  try {
    transactions = await sumHistoryCoversInRange(env, from, to);
  } catch (err) { errors.transactions = plainError(err.status || 500); }

  let budget = null;
  if (split) {
    try {
      const accounts = await fetchXeroAccounts(env, h, tenantId);
      const { bucketMap, nameMap } = buildAccountBucketMap(accounts);
      /* Reaches past `to`: for the period still in progress `to` is today,
         but its later weeks can end in NEXT month, whose budget the page
         needs to build the full-period target. */
      const b = await fetchXeroBudget(h, tenantId, from, shiftIsoDate(to, 34), bucketMap, nameMap);
      budget = { available: b.matchedLines > 0, ...b.totals, byMonth: b.byMonth, matchedLines: b.matchedLines, totalLines: b.totalLines };
    } catch (err) { errors.budget = plainError(err.status || 500); }
  }

  await noteSync(env, 'accounting');
  return json({
    available: true,
    period: { from, to },
    revenue: { actual: revenueOnly },
    transactions: { actual: transactions },
    cogs: split ? { ...split.cogs.buckets, total: split.cogs.buckets.foh + split.cogs.buckets.boh + split.cogs.buckets.retail + split.cogs.buckets.uncategorised, lines: split.cogs.lines } : null,
    wages: (split && wagesFlat) ? {
      splitAvailable: !!wagesSplit,
      kitchenBoh: wagesSplit ? wagesSplit.kitchenBoh : null,
      foh: wagesSplit ? wagesSplit.foh : null,
      owner: wagesSplit ? wagesSplit.owner : null,
      other: wagesSplit ? wagesSplit.other : null,
      unassigned: wagesSplit ? null : wagesFlat.opex.wagesSuperExclOwner,
      total: wagesFlat.opex.wagesSuperExclOwner
    } : null,
    opex: split ? { lines: split.opex.opexLines, total: split.opex.opexTotal } : null,
    ownerWages: (split && wagesFlat) ? { actual: wagesFlat.opex.ownerWages, lines: wagesFlat.opex.ownerWagesLines } : null,
    netProfit: (split && wagesFlat) ? { actual: (revenueOnly || 0) - split.cogs.buckets.foh - split.cogs.buckets.boh - split.cogs.buckets.retail - split.cogs.buckets.uncategorised - wagesFlat.opex.wagesSuperExclOwner - split.opex.opexTotal - wagesFlat.opex.ownerWages } : null,
    payroll: { from: wagesFrom, to: wagesTo, pendingUntil: to >= todayIso ? to : null },
    budget,
    errors
  });
}

/* GET /api/budget?year=YYYY - powers the Budget tab (banksia-dashboard-
   spec.md #3.3): a read-only, whole-of-business, month-by-month view of
   Xero's Budget Manager for the given calendar year (Jan-Dec, not the
   business's July-June financial year - the spec is explicit that this tab
   mirrors the old spreadsheet's Jan-Dec Budget tab). Targets only, no
   actuals/variance here - that's the P&L tab. Account classification comes
   straight from the Chart of Accounts (fetchXeroAccounts/classifyAccount),
   independent of any date range, so unlike the P&L tab's budget section
   this needs no separate actuals call just to build the bucket map. */
async function apiBudget(env, url) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });

  const year = url.searchParams.get('year');
  if (!year || !/^\d{4}$/.test(year)) return json({ error: 'bad year' }, 400);

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }

  const errors = {};
  let byMonth = {}, totalLines = 0, accountsFetched = 0, debug = null;
  try {
    const accounts = await fetchXeroAccounts(env, h, tenantId);
    accountsFetched = accounts.length;
    const { bucketMap, nameMap } = buildAccountBucketMap(accounts);
    const debugOut = {};
    const lines = await fetchXeroBudgetLines(h, tenantId, year + '-01-01', year + '-12-31', debugOut);
    byMonth = bucketBudgetLinesByMonth(lines, bucketMap, nameMap);
    totalLines = lines.length;
    /* TEMP diagnostic - this exact pipeline (account classification, then
       matching budget lines to it) has been wrong three times already on
       assumptions that looked right in the docs but weren't in practice.
       If it's STILL not matching, surface the raw shape directly instead
       of guessing again. Remove once a real org has confirmed
       budgetAvailable:true. */
    if (Object.keys(byMonth).length < 12) {
      debug = {
        accountsFetched,
        totalBudgetLines: totalLines,
        monthsWithData: Object.keys(byMonth).sort(),
        budgetList: debugOut.budgetList || null,
        sampleAccount: accounts[0] || null,
        sampleBudgetLine: (lines && lines[0]) || null,
        sampleFullBudgetBalances: debugOut.sampleFullBudgetBalances || null
      };
    }
  } catch (err) {
    errors.budget = plainError(err.status || 500);
    errors.budgetDebug = String((err && err.message) || err) + (err && err.body ? (' | body=' + String(err.body).slice(0, 300)) : '');
  }

  const months = [];
  let matchedLines = 0;
  for (let m = 1; m <= 12; m++) {
    const key = year + '-' + String(m).padStart(2, '0');
    const v = byMonth[key];
    if (v) matchedLines += v.matched;
    const netProfit = v ? (v.revenue - v.cogs - v.wages - v.opex) : null;
    months.push({
      month: key,
      revenue: v ? v.revenue : null,
      cogs: v ? v.cogs : null,
      wages: v ? v.wages : null,
      opex: v ? v.opex : null,
      opexLines: v ? v.opexLines : [],
      ownerPay: v ? v.ownerPay : null,
      netProfit,
      actualProfit: (v && netProfit != null) ? netProfit - v.ownerPay : null
    });
  }

  await noteSync(env, 'accounting');
  return json({
    available: true,
    year,
    months,
    budgetAvailable: matchedLines > 0,
    totalLines,
    debug,
    errors
  });
}

/* ----------------------------------------------------------------------------
   Cash Split tab: GST/PAYG rate calculated directly from real ledger
   transactions - not from a BAS/Activity Statement report. That report
   simply has no public API (confirmed by searching Xero's complete,
   official OpenAPI specification - every product, every endpoint - for
   "BAS", "IAS" and "Activity Statement" and finding nothing; two earlier
   attempts at named report endpoints both turned out not to exist). Xero's
   Activity Statements screen is a UI-only feature.

   What IS real and does exist (checked the same way, against the same
   spec): BankTransactions and Payments, both genuine, documented endpoints.
   This owner's BAS uses the CASH accounting method (confirmed from their
   real Activity Statement screen), so GST is recognised when money actually
   moves, not when something is invoiced - which these two endpoints
   together cover completely, with no overlap between them:
     - BankTransactions (Type RECEIVE/SPEND): money coded directly to the
       bank account without going through an invoice - the normal path for
       a cafe's day-to-day till/EFTPOS deposits and card-charged expenses.
       These carry their own Total/TotalTax directly, no calculation needed.
     - Payments (PaymentType ACCRECPAYMENT/ACCPAYPAYMENT): money applied to
       a sales invoice or a supplier bill. The payment itself has no GST
       split, so its GST is prorated by the paid amount's share of the
       underlying invoice/bill's Total - the standard way partial payments
       are handled for cash-basis GST.

   Deliberately scoped to the last FULLY COMPLETED quarter, never the
   current one in progress: you can't lodge a BAS for a quarter that hasn't
   ended, so the previous quarter is always either already lodged or ready
   to be - a stable, checkable answer. The current quarter is a moving
   target with every new transaction, which is exactly the kind of
   in-progress estimate this deliberately avoids.

   NOT YET VERIFIED against this owner's real numbers - built from Xero's
   real API surface (not guessed, unlike the two earlier BAS attempts
   tonight), but the only real test is comparing its output for the last
   completed quarter against the actual finalised figure on the owner's own
   Activity Statement screen before this is trusted.
---------------------------------------------------------------------------- */

/* Xero's JSON dates come back as either "/Date(1717200000000+0000)/" (the
   classic .NET format, still used by the Accounting API) or a plain
   YYYY-MM-DD string, depending on endpoint - handles both. */
function parseXeroApiDate(s) {
  if (!s) return null;
  const m = /\/Date\((\d+)/.exec(s);
  if (m) return new Date(Number(m[1])).toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return null;
}
function round2(x) { return Math.round((x + Number.EPSILON) * 100) / 100; }

/* The last fully completed calendar quarter (never the current one) - see
   the block comment above for why. */
function lastCompletedQuarter() {
  const now = new Date();
  const q = Math.floor(now.getUTCMonth() / 3);
  const startOfThisQuarter = new Date(Date.UTC(now.getUTCFullYear(), q * 3, 1));
  const endOfPrevQuarter = new Date(startOfThisQuarter.getTime() - 86400000);
  const startOfPrevQuarter = new Date(Date.UTC(endOfPrevQuarter.getUTCFullYear(), endOfPrevQuarter.getUTCMonth() - 2, 1));
  return {
    from: startOfPrevQuarter.toISOString().slice(0, 10),
    to: endOfPrevQuarter.toISOString().slice(0, 10)
  };
}

/* The last FOUR completed calendar quarters (a rolling year ending at the
   same quarter boundary lastCompletedQuarter uses) - explicit owner
   correction: GST% and Cash/profit% were being derived from a single
   quarter, which can be unusually strong or weak on its own and skew the
   rate (confirmed live: profit was coming out far too high). Same end
   date as lastCompletedQuarter, just starting 3 quarters earlier, so
   both GST (G1/1A/1B) and P&L (revenue/COGS/net profit) get summed over
   a full rolling year before the ratio is taken, same "sum over the
   full period, then divide once" approach the owner specified. */
function last4CompletedQuarters() {
  const last = lastCompletedQuarter();
  const lastFrom = new Date(last.from + 'T00:00:00Z');
  const start = new Date(Date.UTC(lastFrom.getUTCFullYear(), lastFrom.getUTCMonth() - 9, 1));
  return { from: start.toISOString().slice(0, 10), to: last.to };
}

/* Pages through a Xero list endpoint (BankTransactions/Payments both work
   the same way: up to 100 per page, `page` query param, 1-indexed). The
   `where` clause is sent as an optimisation, but the real, authoritative
   date-range check happens client-side on every item's own date field
   regardless - so even if Xero's `where` date syntax turns out to be
   subtly wrong, results stay correct, just less efficient to fetch. Sorted
   newest-first, so this can stop as soon as it walks past `from`. */
async function fetchXeroPaged(h, tenantId, path, whereClause, dateField, from, to) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const params = new URLSearchParams();
    if (whereClause) params.set('where', whereClause);
    params.set('order', dateField + ' DESC');
    params.set('page', String(page));
    const url = 'https://api.xero.com/api.xro/2.0/' + path + '?' + params.toString();
    const data = await h.fetchJson(url, { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
    const items = data[path] || [];
    if (!items.length) break;
    let wentPastRange = false;
    for (const item of items) {
      const iso = parseXeroApiDate(item[dateField]);
      if (!iso || iso > to) continue;
      if (iso < from) { wentPastRange = true; break; }
      out.push(item);
    }
    if (wentPastRange || items.length < 100) break;
  }
  return out;
}


/* Calculates G1/1A/1B for a date range from real transactions - see the
   block comment above for the full method. Known scope gap: doesn't include
   RECEIVE-OVERPAYMENT/RECEIVE-PREPAYMENT/SPEND-OVERPAYMENT/SPEND-PREPAYMENT
   bank transaction types, only plain RECEIVE/SPEND - if the validation
   check against a real completed quarter is off, that's the first thing to
   extend. */
async function fetchXeroCashBasisGst(h, tenantId, from, to) {
  const dateWhere = 'Date >= DateTime(' + from.split('-').map(Number).join(',') + ') && Date <= DateTime(' + to.split('-').map(Number).join(',') + ')';

  const [bankReceive, bankSpend, invoicePayments, billPayments] = await Promise.all([
    fetchXeroPaged(h, tenantId, 'BankTransactions', dateWhere + ' && Type=="RECEIVE"', 'Date', from, to),
    fetchXeroPaged(h, tenantId, 'BankTransactions', dateWhere + ' && Type=="SPEND"', 'Date', from, to),
    fetchXeroPaged(h, tenantId, 'Payments', dateWhere + ' && PaymentType=="ACCRECPAYMENT"', 'Date', from, to),
    fetchXeroPaged(h, tenantId, 'Payments', dateWhere + ' && PaymentType=="ACCPAYPAYMENT"', 'Date', from, to)
  ]);

  let g1 = 0, oneA = 0, oneB = 0;
  for (const bt of bankReceive) { g1 += bt.Total || 0; oneA += bt.TotalTax || 0; }
  for (const bt of bankSpend) { oneB += bt.TotalTax || 0; }
  for (const p of invoicePayments) {
    const amt = p.Amount || 0;
    g1 += amt;
    const inv = p.Invoice;
    if (inv && inv.Total) oneA += amt * ((inv.TotalTax || 0) / inv.Total);
  }
  for (const p of billPayments) {
    const amt = p.Amount || 0;
    const bill = p.Invoice; /* Xero's Payment schema calls a paid bill "Invoice" too - same object shape, Type ACCPAY */
    if (bill && bill.Total) oneB += amt * ((bill.TotalTax || 0) / bill.Total);
  }

  return {
    g1: round2(g1), oneA: round2(oneA), oneB: round2(oneB),
    counts: { bankReceive: bankReceive.length, bankSpend: bankSpend.length, invoicePayments: invoicePayments.length, billPayments: billPayments.length }
  };
}

/* Splits a date range into individual calendar quarters (assumes the
   range is already quarter-aligned, which last4CompletedQuarters()
   always produces). */
function quarterStepsInRange(from, to) {
  const out = [];
  let cur = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (cur.getTime() <= end.getTime()) {
    const qFrom = cur.toISOString().slice(0, 10);
    const qTo = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 3, 1) - 86400000);
    out.push({ from: qFrom, to: qTo.toISOString().slice(0, 10) });
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 3, 1));
  }
  return out;
}

/* CONFIRMED LIVE BUG (fixed here): widening GST to the last 4 completed
   quarters (rolling year) meant paging through roughly 4x more
   BankTransactions/Payments than before, every single time the Cash
   Split tab loaded - Xero has no direct BAS API, so this only way to
   get G1/1A/1B is summing every individual transaction, page by page.
   That volume was tripping Xero's own rate limit (confirmed live:
   HTTP 429). A completed quarter's figures never change once the
   quarter is over, so each quarter's G1/1A/1B is cached in KV
   indefinitely (no expiry) the first time it's computed - every later
   Cash Split load only ever needs a fresh Xero pull for whichever
   quarter (if any) hasn't been cached yet, not all four. Quarters are
   fetched one at a time, not in parallel, so even a cold cache (the very
   first load) spreads its Xero calls out instead of bursting all four
   quarters' worth at once. */
/* A quarter only counts as SETTLED - safe to save for good - once enough
   time has passed after it closed for late bank-feed lines, bills and the
   last pay runs to have been entered. 6 weeks. CONFIRMED against the
   owner's screen: saving a quarter the first time it was looked at (the
   first load after it closed) froze it a few hundred dollars short of
   what Xero held a month later - 23.41% vs 23.39% COGS, 8.86% vs 8.89%
   cash. Until it settles it is fetched live every time. */
const QUARTER_SETTLE_DAYS = 42;
function quarterSettled(qTo) {
  return new Date(qTo + 'T00:00:00Z').getTime() + QUARTER_SETTLE_DAYS * 86400000 <= Date.now();
}

/* The ":v2:" in these keys is deliberate: anything saved under the old
   rule (no settle period) may already hold a quarter frozen too early, so
   the old entries are simply never read again and everything re-fetches
   once. `refresh` (the Cash Split tab's "Refresh rates" button) skips the
   saved copy and re-pulls. */
async function fetchXeroCashBasisGstCached(env, h, tenantId, qFrom, qTo, refresh) {
  const cacheKey = 'xero:gst-quarter:v2:' + qFrom;
  const settled = quarterSettled(qTo);
  if (env.TOKENS && settled && !refresh) {
    const cached = await env.TOKENS.get(cacheKey);
    if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  }
  const bas = await fetchXeroCashBasisGst(h, tenantId, qFrom, qTo);
  if (env.TOKENS && settled) { try { await env.TOKENS.put(cacheKey, JSON.stringify(bas)); } catch (e) {} }
  return bas;
}

async function fetchXeroCashBasisGstOverRange(env, h, tenantId, from, to, refresh) {
  const quarters = quarterStepsInRange(from, to);
  let g1 = 0, oneA = 0, oneB = 0;
  const counts = { bankReceive: 0, bankSpend: 0, invoicePayments: 0, billPayments: 0 };
  for (const q of quarters) {
    const bas = await fetchXeroCashBasisGstCached(env, h, tenantId, q.from, q.to, refresh);
    g1 += bas.g1; oneA += bas.oneA; oneB += bas.oneB;
    for (const k of Object.keys(counts)) counts[k] += (bas.counts && bas.counts[k]) || 0;
  }
  return { g1: round2(g1), oneA: round2(oneA), oneB: round2(oneB), gstPct: g1 !== 0 ? (oneA - oneB) / g1 : 0, counts };
}

/* CONFIRMED LIVE BUG (fixed here): the Cash Split tab's COGS/Cash rate
   section (below, in apiCashSplit) widened to the same last-4-completed-
   quarters window as GST above, but never got the same per-quarter
   caching - it was still calling fetchXeroPL fresh, uncached, on every
   single Cash Split load. That's only one Xero report call per load (not
   paginated like GST's BankTransactions/Payments sum), but "COGS/Cash
   rate: HTTP 429" kept happening even after the GST fix shipped, which
   is consistent with this second, still-uncached call also occasionally
   landing during whatever cooldown window Xero was enforcing. Same fix,
   same reasoning: a completed quarter's P&L never changes, so cache each
   quarter's totals in KV indefinitely and only ever live-fetch whichever
   quarter isn't cached yet. */
async function fetchXeroPLCached(env, h, tenantId, qFrom, qTo, refresh) {
  const cacheKey = 'xero:pl-quarter:v2:' + qFrom;
  const settled = quarterSettled(qTo);
  if (env.TOKENS && settled && !refresh) {
    const cached = await env.TOKENS.get(cacheKey);
    if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  }
  const pl = await fetchXeroPL(h, tenantId, qFrom, qTo);
  if (env.TOKENS && settled) { try { await env.TOKENS.put(cacheKey, JSON.stringify(pl)); } catch (e) {} }
  return pl;
}

async function fetchXeroPLOverRange(env, h, tenantId, from, to, refresh) {
  const quarters = quarterStepsInRange(from, to);
  let revenue = 0, cogs = 0, wagesSuper = 0, overheads = 0, netProfit = 0, netProfitKnown = true;
  for (const q of quarters) {
    const pl = await fetchXeroPLCached(env, h, tenantId, q.from, q.to, refresh);
    revenue += pl.revenue; cogs += pl.cogs; wagesSuper += pl.wagesSuper; overheads += pl.overheads;
    if (pl.netProfit == null) netProfitKnown = false; else netProfit += pl.netProfit;
  }
  return { revenue, cogs, wagesSuper, overheads, netProfit: netProfitKnown ? netProfit : null };
}

/* Xero Payroll (AU) dates come as "/Date(1573171200000+0000)/" (UTC
   midnight); fall back to anything Date can read. -> 'YYYY-MM-DD' or null. */
function parseXeroPayrollDate(v) {
  if (!v) return null;
  const m = /\/Date\((-?\d+)/.exec(String(v));
  const d = m ? new Date(Number(m[1])) : new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
/* All pay runs (Xero pages them 100 at a time), tidied. */
async function fetchXeroPayRuns(h, tenantId) {
  const runs = [];
  for (let page = 1; page <= 15; page++) {
    const data = await h.fetchJson('https://api.xero.com/payroll.xro/1.0/PayRuns?page=' + page, { headers: { 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' } });
    const list = (data && data.PayRuns) || [];
    for (const r of list) {
      runs.push({
        payRunId: r.PayRunID || null,
        status: r.PayRunStatus || null,
        periodStart: parseXeroPayrollDate(r.PayRunPeriodStartDate),
        periodEnd: parseXeroPayrollDate(r.PayRunPeriodEndDate),
        paymentDate: parseXeroPayrollDate(r.PaymentDate),
        wages: Number(r.Wages) || 0,
        tax: Number(r.Tax) || 0,
        super: Number(r.Super) || 0,
        netPay: Number(r.NetPay) || 0
      });
    }
    if (list.length < 100) break;
  }
  return runs;
}
/* The pay run the owner is setting PAYG aside for: the one with the LATEST
   payment date (POSTED, or a DRAFT that is later) - on the Monday after the
   week it is the run just scheduled for that Wednesday. The payment date and
   period are returned so the page can show which run it is. */
function pickCurrentPayRun(runs) {
  const usable = runs.filter((r) => r.paymentDate && (r.status === 'POSTED' || r.status === 'DRAFT'));
  usable.sort((a, b) => (a.paymentDate < b.paymentDate ? -1 : a.paymentDate > b.paymentDate ? 1 : 0));
  return usable.length ? usable[usable.length - 1] : null;
}

/* ----------------------------------------------------------------------------
   GET /api/cashsplit - powers the Cash Split tab. Live GST%/COGS%/Cash% for
   the most recent BAS period, so the owner only has to type in the one
   number Xero can never supply: what actually landed in the bank this week.
   Per-section try/catch (gst vs pl), same "one source failing never breaks
   the rest of the payload" approach as fetchSlot - a missing/unparsable BAS
   report shouldn't also hide COGS/Cash, and vice versa.
---------------------------------------------------------------------------- */
async function apiCashSplit(env, url) {
  const refresh = !!(url && url.searchParams && url.searchParams.get('refresh') === '1');
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }

  /* Last FOUR completed quarters (a rolling year), always - explicit owner
     correction: a single quarter can be unusually strong or weak and skew
     GST%/Cash% on its own (confirmed live: profit was coming out far too
     high off just the last quarter). Same period is used for the COGS/
     Cash P&L figures below too, so all three rates come from the one
     consistent, stable, already-closed rolling year. */
  const period = last4CompletedQuarters();
  period.label = period.from + ' to ' + period.to + ' (last 4 completed quarters)';

  let gst = null, gstError = null;
  try {
    const bas = await fetchXeroCashBasisGstOverRange(env, h, tenantId, period.from, period.to, refresh);
    gst = { pct: bas.gstPct, g1: bas.g1, oneA: bas.oneA, oneB: bas.oneB, counts: bas.counts };
  } catch (err) {
    /* TEMP: appending raw diagnostic detail after the friendly message while
       this is still being validated against the owner's real numbers -
       trim back to plainError(...) alone once confirmed working. On a 429
       this now includes Xero's own Retry-After/X-Rate-Limit-Problem
       headers (see fetchJson below) so a future rate-limit hit says
       exactly which limit (minute/day/concurrent) was tripped, instead of
       having to guess. */
    const debugBits = [];
    debugBits.push('status=' + (err && err.status));
    debugBits.push('msg=' + String((err && err.message) || err).slice(0, 150));
    if (err && err.body) debugBits.push('xeroBody=' + String(err.body).slice(0, 400));
    if (err && err.retryAfter) debugBits.push('retryAfter=' + err.retryAfter);
    if (err && err.rateLimitProblem) debugBits.push('rateLimitProblem=' + err.rateLimitProblem);
    if (err && err.debug) debugBits.push(err.debug);
    gstError = plainError(err.status || 500) + '  [DEBUG: ' + debugBits.join(' | ') + ']';
  }

  let pl = null, plError = null;
  try {
    /* Net profit here is walkXeroPL's netProfit - Gross Profit + Other
       Income - Operating Expenses, excluding only "Distribution of
       profit" (see walkXeroPL's own comment: reading Xero's literal
       bottom-line "Net Profit" row doesn't work for this business, it
       always computes to exactly $0.00 because Distribution of profit
       sweeps all profit out as an expense - confirmed against the real
       report, not guessed). Wages/Owner wages stay INSIDE this total as
       real costs, explicit owner instruction - deliberately different
       from the P&L tab's/History's own "True net profit", which pulls
       owner wages out as a separate line. cogsPct is unchanged (revenue
       and cogs totals, not disputed). */
    const r = await fetchXeroPLOverRange(env, h, tenantId, period.from, period.to, refresh);
    const netRevenue = r.revenue - r.cogs;
    const netProfit = r.netProfit;
    const cogsPct = r.revenue ? r.cogs / r.revenue : 0;
    const cashPctRaw = (netRevenue && netProfit != null) ? netProfit / netRevenue : 0;
    pl = {
      revenue: r.revenue, cogs: r.cogs, wagesSuper: r.wagesSuper, overheads: r.overheads,
      netRevenue, netProfit, cogsPct,
      cashPctRaw, cashPct: Math.max(cashPctRaw, 0.01), cashFloored: cashPctRaw < 0.01
    };
  } catch (err) {
    /* Same DEBUG-detail treatment as the GST block above, added because
       "COGS/Cash rate: HTTP 429" was reported live with zero visibility
       into which Xero limit it actually was - this fetch is now
       per-quarter cached too (fetchXeroPLOverRange), but keep the
       diagnostic detail so any future failure here is confirmed, not
       guessed at. */
    const debugBits = [];
    debugBits.push('status=' + (err && err.status));
    debugBits.push('msg=' + String((err && err.message) || err).slice(0, 150));
    if (err && err.body) debugBits.push('xeroBody=' + String(err.body).slice(0, 400));
    if (err && err.retryAfter) debugBits.push('retryAfter=' + err.retryAfter);
    if (err && err.rateLimitProblem) debugBits.push('rateLimitProblem=' + err.rateLimitProblem);
    plError = plainError(err.status || 500) + '  [DEBUG: ' + debugBits.join(' | ') + ']';
  }

  /* PAYG = the tax withheld on the current pay run (Xero Payroll). Its own
     try/catch: needing a reconnect (the payroll scope is new) must never
     break the GST/COGS/Cash rates above. */
  let payg = null;
  try {
    const run = pickCurrentPayRun(await fetchXeroPayRuns(h, tenantId));
    payg = run ? { ...run, error: null } : { error: 'No pay run found in Xero Payroll yet.' };
  } catch (err) {
    const st = err && err.status;
    payg = { error: (st === 401 || st === 403)
      ? 'Xero needs one more reconnect before the dashboard can read your pay runs (Connections, then Reconnect). Until then, type the PAYG amount in.'
      : plainError(st || 500) };
  }

  await noteSync(env, 'accounting');
  return json({
    available: true,
    period,
    gst: gst ? { ...gst, error: null } : { error: gstError || 'unavailable' },
    pl: pl ? { ...pl, error: null } : { error: plError || 'unavailable' },
    payg
  });
}

/* ----------------------------------------------------------------------------
   OOLIO helpers: a small quoted-CSV line parser (commas can appear inside
   quoted fields, e.g. the "30 June 2026, 02:54 pm" Date/Time column) and the
   "30 June 2026" -> "2026-06-30" date converter.
---------------------------------------------------------------------------- */
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, ''); /* strip BOM */
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQuotes) {
      if (c === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\r') {
      /* skip - handled by \n */
    } else if (c === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
}
const OOLIO_MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
function oolioDateToIso(dateTimeStr) {
  /* Handles both "30 June 2026, 02:54 pm" and "09 Aug 2026, 03:04 pm" -
     OOLIO exports use full month names in some reports and abbreviated
     3-letter names in others, so match on the first 3 letters either way. */
  const m = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/.exec((dateTimeStr || '').trim());
  if (!m) return null;
  const mo = OOLIO_MONTHS[m[2].slice(0, 3).toLowerCase()];
  if (!mo) return null;
  return m[3] + '-' + mo + '-' + m[1].padStart(2, '0');
}

/* ----------------------------------------------------------------------------
   OOLIO webhook (Svix-signed, at-least-once delivery). See POST /api/webhook/oolio
   in the router and processOolioWebhookEvent() below.
   Secret: OOLIO_WEBHOOK_SECRET (the "whsec_..." value OOLIO/Svix issues per
   endpoint - set via `wrangler secret put OOLIO_WEBHOOK_SECRET`).
---------------------------------------------------------------------------- */
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(buf) {
  return btoa(String.fromCharCode.apply(null, new Uint8Array(buf)));
}
const SVIX_TIMESTAMP_TOLERANCE_SECONDS = 300; /* 5 minutes, standard Svix guidance */

/* Verifies svix-id / svix-timestamp / svix-signature against the raw request
   body per Svix's scheme: HMAC-SHA256("{id}.{timestamp}.{body}") using the
   secret after its "whsec_" prefix (base64) as the raw key, base64-encoded
   (standard, not url-safe), compared against any of the space-delimited
   "v1,<sig>" values in svix-signature (there can be more than one during
   secret rotation). Returns true/false; never throws. */
async function verifyOolioWebhook(secretRaw, svixId, svixTimestamp, rawBody, svixSignatureHeader) {
  if (!secretRaw || !svixId || !svixTimestamp || !rawBody || !svixSignatureHeader) return false;
  const tsNum = parseInt(svixTimestamp, 10);
  if (!isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TIMESTAMP_TOLERANCE_SECONDS) return false;
  try {
    const secretB64 = secretRaw.replace(/^whsec_/, '');
    const keyBytes = base64ToBytes(secretB64);
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signedContent = svixId + '.' + svixTimestamp + '.' + rawBody;
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedContent));
    const expected = bytesToB64(sigBuf);
    const candidates = svixSignatureHeader.split(' ').map((p) => p.trim()).filter(Boolean);
    for (const c of candidates) {
      const comma = c.indexOf(',');
      const sig = comma >= 0 ? c.slice(comma + 1) : c;
      if (timingSafeEqual(sig, expected)) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

/* Idempotency: a delivery (and its retries) share the same svix-id. Returns
   true if this id was already processed (caller should skip re-counting but
   still return 2xx), false the first time (and marks it seen). */
async function webhookAlreadySeen(env, id) {
  if (!env.TOKENS) return false;
  const key = 'webhookseen:oolio:' + id;
  const existing = await env.TOKENS.get(key);
  if (existing) return true;
  await env.TOKENS.put(key, '1', { expirationTtl: 172800 }); /* 48h - comfortably covers the ~24h retry window */
  return false;
}

/* Read-modify-write a single numeric field for one day's stored row. Used by
   the webhook (one event at a time) alongside saveIngestedRows (whole-day
   overwrite, used by CSV upload) - both write the same data:<source>:<date>
   KV row, so a later CSV upload for a day will overwrite whatever the
   webhook had accumulated for that day (intended for backfills/corrections,
   not routine double-entry). NOTE: KV has no atomic increment, so two
   webhook deliveries landing in the same instant could race; at this venue's
   volume that's an acceptable, documented limitation rather than a Durable
   Object-backed counter. (incrementIngestedField itself lives down in the
   ingest-storage section below, alongside saveIngestedRows/monthlyIngested,
   since it also has to keep the monthly aggregate in sync.) */

/* Permanent, uniquely-keyed marker per accepted webhook event - written
   ALONGSIDE incrementIngestedField's running total, not instead of it (the
   running total still feeds monthagg/the trend chart - see fetchMonthly,
   left untouched). Two different events always write two different keys,
   so unlike the running total these can never lose a count to a race - see
   the reconciliation in the pos adapter's fetchRange above. */
async function writeOolioEventMarker(env, date, eventId) {
  await env.TOKENS.put('evtpos:' + date + ':' + eventId, '1');
}
async function countOolioEventMarkers(env, date) {
  let count = 0, cursor;
  const prefix = 'evtpos:' + date + ':';
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix, cursor } : { prefix });
    count += page.keys.length;
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return count;
}

/* Handles one already-signature-verified OOLIO webhook event. Only
   order.complete increments the day's transaction count - order.refunded is
   intentionally ignored (per kpi-spec.md: refunds never reduce the count),
   and any other/unknown type is ignored too. Uses data.createdAt (order
   creation time) for the trading date, matching how the CSV export's
   Date/Time column was interpreted; pos data is stored and read on the true
   trading date with no shift - OOLIO has no reporting lag, so nothing needs
   correcting here. (Xero's own lag is handled inside the accounting
   adapter's fetchRange/fetchMonthly, which query two separate windows.)
   eventId (the same id apiWebhookOolio already dedupes deliveries on) is
   used to key this event's marker - see writeOolioEventMarker above. */
async function processOolioWebhookEvent(env, evt, eventId) {
  if (!evt || evt.type !== 'order.complete' || !evt.data) return;
  const createdAt = evt.data.createdAt;
  if (!createdAt || typeof createdAt !== 'string' || createdAt.length < 10) return;
  const date = createdAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  await incrementIngestedField(env, 'pos', date, 'count', 1);
  if (eventId) await writeOolioEventMarker(env, date, eventId);
}

/* POST /api/webhook/oolio - public (no dashboard session).
   OOLIO's support first described Svix-signed delivery (svix-id/timestamp/
   signature + a whsec_ secret), but when this endpoint was actually
   configured they confirmed THIS integration sends unsigned - "it doesn't
   need a signing key, data flows direct". So verification here is
   opportunistic, not required: if a secret is configured AND the request
   carries svix headers, the signature is checked and bad ones are rejected;
   otherwise the payload is trusted and processed as-is (this endpoint's
   only real protection, absent signing, is that its URL isn't published
   anywhere public). Idempotency falls back to data.id alone (an order
   should only ever be counted once) when there's no svix-id to key off.
   CHANGED from data.id + data.status: that combination let the same order
   be counted more than once if OOLIO fires order.complete again with a
   different status for it later (e.g. completed, then some other terminal
   status) - each status value produced a different dedupe key, so the
   second delivery wasn't recognised as the same order and got counted
   again. Confirmed as a real, observed problem (a real week's count ran 7
   over OOLIO's own number), not theoretical - not yet re-confirmed against
   a live week under this fix, so treat the same way as everything else
   this session: check a real day's count against OOLIO again once this is
   live for a few days.
   Must ack quickly (a slow non-2xx risks OOLIO treating it as failed) and
   be safe against being called more than once for the same event. */
async function apiWebhookOolio(env, request) {
  const rawBody = await request.text();
  const svixId = request.headers.get('svix-id');
  const svixTimestamp = request.headers.get('svix-timestamp');
  const svixSignature = request.headers.get('svix-signature');
  const secret = env.OOLIO_WEBHOOK_SECRET;

  if (secret && svixId && svixTimestamp && svixSignature) {
    const ok = await verifyOolioWebhook(secret, svixId, svixTimestamp, rawBody, svixSignature);
    if (!ok) return json({ error: 'invalid signature' }, 401);
  }

  let evt;
  try { evt = JSON.parse(rawBody); } catch (e) { return json({ error: 'bad json' }, 400); }

  const dedupeId = svixId || ((evt && evt.data && evt.data.id) ? evt.data.id : null);
  if (dedupeId && (await webhookAlreadySeen(env, dedupeId))) return json({ ok: true, duplicate: true });

  try {
    await processOolioWebhookEvent(env, evt, dedupeId);
    await noteSync(env, 'pos');
  } catch (e) {
    /* Already marked "seen" above (when we had a dedupeId), so a processing
       bug here won't cause endless retries to double count - but do surface
       a 500 so OOLIO's dashboard shows the failed delivery for us to
       investigate. */
    return json({ error: 'processing failed' }, 500);
  }
  return json({ ok: true });
}

/* ----------------------------------------------------------------------------
   Owner Input tab (banksia-dashboard-spec.md #3.1). Unlike Settings/Manual
   Entry (both localStorage, per-device), this data has to be visible across
   every owner's own device - the wage split needs everyone's hours for the
   week together, not just whichever device is open - so it lives in KV,
   behind these endpoints, same TOKENS namespace everything else uses.

   Keys:
     sys:owners                              -> JSON array of owner names
     ownerinput:entry:<weekMonday>:<slug>     -> { ownerName, daysOff,
                                                    workouts, ownerHours,
                                                    updatedAt }
                                                  one key per owner per week
                                                  so two owners saving in the
                                                  same week never clobber
                                                  each other
     ownerinput:staffhours:<weekMonday>       -> { staffHours, updatedAt }
                                                  one shared figure per week,
                                                  last write wins (same
                                                  low-friction rule as
                                                  everything else here)

   "Pay drawn" (the other half of the wage-rate formula, alongside the hours
   entered here) is deliberately NOT a field on this tab - the spec's field
   list is days off/workouts/owner hours/staff hours only, no typed-in
   dollar figure, which means it's the same Xero figure already pulled for
   the P&L tab's "Owner wages" line. apiOwnerWages below reuses
   fetchXeroPLSplit (built for P&L) rather than re-deriving it.
---------------------------------------------------------------------------- */
function slugify(name) {
  return String(name || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
async function getOwnersList(env) {
  const raw = await env.TOKENS.get('sys:owners');
  if (!raw) return [];
  try { return JSON.parse(raw); } catch (e) { return []; }
}
async function getOwnerWeekEntries(env, week) {
  const prefix = 'ownerinput:entry:' + week + ':';
  const out = [];
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix, cursor } : { prefix });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    raws.forEach((raw) => { if (raw) { try { out.push(JSON.parse(raw)); } catch (e) {} } });
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return out;
}

const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;

/* GET /api/ownerinput?week=<mondayISO> - cheap KV-only read (owners list +
   that week's entries + staff hours), no external API call, safe to
   auto-load on tab open. */
async function apiOwnerInputGet(env, url) {
  const week = url.searchParams.get('week');
  if (!week || !WEEK_RE.test(week)) return json({ error: 'bad week' }, 400);
  const [owners, entries, staffHoursRaw, notesRaw] = await Promise.all([
    getOwnersList(env),
    getOwnerWeekEntries(env, week),
    env.TOKENS.get('ownerinput:staffhours:' + week),
    env.TOKENS.get('ownerinput:notes:' + week)
  ]);
  let staffHours = null;
  if (staffHoursRaw) { try { staffHours = JSON.parse(staffHoursRaw); } catch (e) {} }
  let notes = null;
  if (notesRaw) { try { notes = JSON.parse(notesRaw); } catch (e) {} }
  return json({ owners, entries, staffHours, notes });
}

/* POST /api/ownerinput/entry - body {week, ownerName, daysOff, workouts,
   ownerHours}. Upserts one owner's entry for that week; editable any time,
   re-saving just overwrites the same key. */
async function apiOwnerInputEntry(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const week = body && body.week, ownerName = body && String(body.ownerName || '').trim();
  if (!week || !WEEK_RE.test(week) || !ownerName) return json({ ok: false, error: 'bad request' }, 400);
  const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
  const entry = {
    ownerName,
    daysOff: num(body.daysOff),
    workouts: num(body.workouts),
    ownerHours: num(body.ownerHours),
    updatedAt: new Date().toISOString()
  };
  await env.TOKENS.put('ownerinput:entry:' + week + ':' + slugify(ownerName), JSON.stringify(entry));
  return json({ ok: true });
}

/* POST /api/ownerinput/staffhours - body {week, staffHours}. Shared weekly
   figure, not tied to a specific owner.

   CONFIRMED LIVE BUG (fixed here): this used to only write
   ownerinput:staffhours:<week>, and History's wages.hours field only
   ever picked that up the next time saveHistorySnapshot ran for that
   week (a real Xero "Run the Numbers" pull). If staff hours were typed
   in AFTER that week's live pull had already happened - a completely
   normal sequence, since hours are often logged after the fact - the
   entered figure never reached History at all, looking exactly like
   "isn't saving" even though the value genuinely was saved (Owner Input
   itself would show it correctly). Now also merges the figure straight
   into that week's history:week: record immediately, via the same
   mergeHistoryWeek every other partial contributor (OOLIO's revenue)
   already uses - no Xero pull required to see it reflected in History. */
async function apiOwnerInputStaffHours(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const week = body && body.week;
  if (!week || !WEEK_RE.test(week)) return json({ ok: false, error: 'bad request' }, 400);
  const n = parseFloat(body.staffHours);
  const staffHours = isFinite(n) ? n : 0;
  const record = { staffHours, updatedAt: new Date().toISOString() };
  await env.TOKENS.put('ownerinput:staffhours:' + week, JSON.stringify(record));
  await mergeHistoryWeek(env, week, { wages: { hours: staffHours } });
  return json({ ok: true });
}

/* POST /api/ownerinput/notes - body {week, notes}. Shared weekly free-text
   note (same "whoever saves last wins" shared-field pattern as staff
   hours), matching the owner's own request that note-taking live "in the
   Input button" rather than as a separate History-only field.

   Same fix as staff hours above, same reasoning: now merges straight
   into that week's history:week: record immediately (mergeHistoryWeek),
   instead of only reaching History the next time a Xero pull happened to
   run for that week - a note typed after that week's pull already ran
   used to never show up in History at all. */
async function apiOwnerInputNotes(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const week = body && body.week;
  if (!week || !WEEK_RE.test(week)) return json({ ok: false, error: 'bad request' }, 400);
  const notes = String((body && body.notes) || '').trim().slice(0, 2000);
  const record = { notes, updatedAt: new Date().toISOString() };
  await env.TOKENS.put('ownerinput:notes:' + week, JSON.stringify(record));
  await mergeHistoryWeek(env, week, { notes });
  return json({ ok: true });
}

/* ----------------------------------------------------------------------------
   Break-even calculator (owner's "TBT Breakeven" sheet, now in the tool).
   Press "Run Breakeven" -> reads the last 52 completed weeks from Xero and
   works out the MINIMUM weekly sales needed to cover every cost:
     fixed costs = operating costs + staff wages/super + owner wages
                   + loan/ATO/other repayments (typed monthly, x12)
     break-even sales (year) = fixed costs / (1 - COGS %)
   where COGS % = food + bev cost of goods together / revenue. Same formula as
   the owner's sheet. Rules from the owner: Distribution of profit and
   Depreciation are NOT costs here (profit paid out / non-cash); owner wages
   ARE (Xero "Our Wages" + owner super); wages stay a fixed cost. The goal is
   the minimum to break even - never a best case.
   Dates are aligned exactly like the P&L tab: costs on the plain 52 weeks,
   revenue shifted +1 day (Tue-Mon posting), wages/owner wages on the pay-run
   window (+4 days, see payrollWindow) = 52 pay runs.
   Every run is saved (KV breakeven:run:<time>) so the change month to month
   can be seen. A run is a SNAPSHOT, so it is computed once here and stored
   with all its lines, rather than recomputed by the page later.
---------------------------------------------------------------------------- */
const BREAKEVEN_WEEKS = 52;
const BREAKEVEN_PREFIX = 'breakeven:run:';
function breakevenWindow() {
  const today = todaySydneyIso();
  const [y, m, d] = today.split('-').map(Number);
  const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; /* Mon = 0 */
  const thisMon = shiftIsoDate(today, -dow);
  const to = shiftIsoDate(thisMon, -1); /* last COMPLETED Sunday */
  const from = shiftIsoDate(to, -(BREAKEVEN_WEEKS * 7 - 1)); /* a Monday */
  return { from, to };
}
function breakevenRound(x) { return Math.round((x + Number.EPSILON) * 100) / 100; }
/* Pure maths - returns { error } or the break-even figures. */
function computeBreakeven(inp) {
  const { revenue, cogs, opex, staffWages, ownerWages, repaymentsMonthly, weekdaySharePct } = inp;
  if (!(revenue > 0)) return { error: 'No revenue found for those 52 weeks, so a COGS % can’t be worked out.' };
  const cogsPct = cogs / revenue;
  if (!(cogsPct < 1)) return { error: 'Cost of goods is 100% or more of revenue, so there is no break-even.' };
  const repaymentsAnnual = repaymentsMonthly * 12;
  const fixedAnnual = opex + staffWages + ownerWages + repaymentsAnnual;
  const bepAnnual = fixedAnnual / (1 - cogsPct);
  const weekly = bepAnnual / BREAKEVEN_WEEKS;
  const share = Math.min(Math.max(weekdaySharePct, 0), 100) / 100;
  const avgWeeklyRevenue = revenue / BREAKEVEN_WEEKS;
  return {
    cogsPct,
    repaymentsAnnual,
    fixedAnnual,
    fixedPerWeek: fixedAnnual / BREAKEVEN_WEEKS,
    bepAnnual,
    bepMonthly: bepAnnual / 12,
    bepWeekly: weekly,
    weekdayEach: weekly * share / 5,
    weekendDayEach: weekly * (1 - share) / 2,
    avgWeeklyRevenue,
    aboveBreakeven: avgWeeklyRevenue - weekly
  };
}
async function apiBreakevenRun(env, request) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });
  let body = {}; try { body = await request.json(); } catch (e) {}
  const cleanNum = (v) => { const n = parseFloat(v); return isFinite(n) && n >= 0 ? n : 0; };
  const repayments = (Array.isArray(body && body.repayments) ? body.repayments : []).slice(0, 10)
    .map((r) => ({ label: String((r && r.label) || 'Repayment').slice(0, 60), monthly: cleanNum(r && r.monthly) }));
  const weekdaySharePct = body && body.weekdaySharePct != null && isFinite(parseFloat(body.weekdaySharePct)) ? Math.min(Math.max(parseFloat(body.weekdaySharePct), 0), 100) : 50;
  const repaymentsMonthly = repayments.reduce((a, r) => a + r.monthly, 0);

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try { tenantId = await xeroTenantId(env, h); }
  catch (err) { return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) }); }

  const win = breakevenWindow();
  const wagesFrom = shiftIsoDate(win.from, PAYROLL_LAG_DAYS);
  const wagesTo = shiftIsoDate(win.to, PAYROLL_LAG_DAYS);
  let split, revSplit, wagesSplit;
  try {
    split = await fetchXeroPLSplit(h, tenantId, win.from, win.to);
    revSplit = await fetchXeroPLSplit(h, tenantId, shiftIsoDate(win.from, 1), shiftIsoDate(win.to, 1));
    wagesSplit = await fetchXeroPLSplit(h, tenantId, wagesFrom, wagesTo);
  } catch (err) {
    return json({ available: false, error: plainError(err.status || 500) });
  }
  await noteSync(env, 'accounting');

  const b = split.cogs.buckets;
  const cogs = b.foh + b.boh + b.retail + b.uncategorised;
  const ownerLines = wagesSplit.opex.ownerWagesLines || [];
  const ownerWages = ownerLines.filter((l) => !DISTRIBUTION_OF_PROFIT_RE.test(l.label)).reduce((a, l) => a + l.value, 0);
  const distributionExcluded = ownerLines.filter((l) => DISTRIBUTION_OF_PROFIT_RE.test(l.label)).reduce((a, l) => a + l.value, 0);
  const inputs = {
    revenue: revSplit.revenue, cogs, opex: split.opex.opexTotal,
    staffWages: wagesSplit.opex.wagesSuperExclOwner, ownerWages, repaymentsMonthly, weekdaySharePct
  };
  const c = computeBreakeven(inputs);
  if (c.error) return json({ available: true, ok: false, error: c.error });

  const ranAt = new Date().toISOString();
  const r2 = breakevenRound;
  const run = {
    id: ranAt,
    ranAt,
    period: { from: win.from, to: win.to, weeks: BREAKEVEN_WEEKS },
    wagesWindow: { from: wagesFrom, to: wagesTo },
    inputs: { repayments, weekdaySharePct },
    revenue: r2(inputs.revenue),
    cogs: r2(cogs),
    cogsPct: c.cogsPct,
    opex: { total: r2(inputs.opex), lines: (split.opex.opexLines || []).map((l) => ({ label: l.label, value: r2(l.value) })) },
    wages: { staff: r2(inputs.staffWages), owner: r2(ownerWages), ownerLines: ownerLines.filter((l) => !DISTRIBUTION_OF_PROFIT_RE.test(l.label)).map((l) => ({ label: l.label, value: r2(l.value) })), distributionExcluded: r2(distributionExcluded) },
    repayments: { monthly: r2(repaymentsMonthly), annual: r2(c.repaymentsAnnual) },
    fixed: { annual: r2(c.fixedAnnual), perWeek: r2(c.fixedPerWeek) },
    bep: { annual: r2(c.bepAnnual), monthly: r2(c.bepMonthly), weekly: r2(c.bepWeekly), weekdayEach: r2(c.weekdayEach), weekendDayEach: r2(c.weekendDayEach) },
    avgWeeklyRevenue: r2(c.avgWeeklyRevenue),
    aboveBreakeven: r2(c.aboveBreakeven)
  };
  await env.TOKENS.put(BREAKEVEN_PREFIX + ranAt, JSON.stringify(run));
  return json({ available: true, ok: true, run });
}
async function apiBreakevenRuns(env) {
  const runs = [];
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: BREAKEVEN_PREFIX, cursor } : { prefix: BREAKEVEN_PREFIX });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    for (const raw of raws) { if (!raw) continue; try { runs.push(JSON.parse(raw)); } catch (e) {} }
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  runs.sort((a, b) => (a.ranAt < b.ranAt ? 1 : -1));
  return json({ runs: runs.slice(0, 200) });
}

/* The owner's Settings (targets, weeks in month, transaction/avg-spend/opex
   targets, tolerances, surcharge/tax %, default period...) used to live ONLY
   in the browser's localStorage, so they silently reset whenever that
   browser's site data was cleared (Safari does it after ~7 days unused),
   in a private window, or on any other browser/device. Stored here in KV
   instead (one small JSON object); the page keeps localStorage only as an
   instant cache. */
const SETTINGS_KEY = 'sys:settings';
const SETTINGS_MAX_BYTES = 20000;
async function apiSettingsGet(env) {
  let settings = null;
  try { const raw = await env.TOKENS.get(SETTINGS_KEY); if (raw) settings = JSON.parse(raw); } catch (e) {}
  return json({ settings });
}
async function apiSettingsPost(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad request' }, 400); }
  const settings = body && body.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return json({ ok: false, error: 'bad request' }, 400);
  const text = JSON.stringify(settings);
  if (text.length > SETTINGS_MAX_BYTES) return json({ ok: false, error: 'too large' }, 413);
  await env.TOKENS.put(SETTINGS_KEY, text);
  return json({ ok: true });
}

/* POST /api/history/manual-revenue - body {week, food, bev, event, retail,
   uncategorised, covers}. For when OOLIO genuinely never sends a week's
   report at all - confirmed live, more than once now, a real recurring
   failure on OOLIO's own side (their own developers confirmed it for one
   week; a second and third week showed the exact same pattern - the
   labelled Gmail send simply never happened, nothing for the app to find
   or parse). Not fixable by anything on this app's side, since there is
   genuinely no email to read. Lets the owner type the same Reporting
   Groups figures OOLIO's own dashboard still shows (Net Sales ex Tax per
   group) straight in for that one week - same shape and same
   mergeHistoryWeek path oolioRevenueFromReportingGroups already uses,
   just revenueSource:'manual' instead of 'oolio' so a week entered this
   way stays distinguishable later. */
async function apiHistoryManualRevenue(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const week = body && body.week;
  if (!week || !WEEK_RE.test(week)) return json({ ok: false, error: 'bad request' }, 400);
  const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
  const revenue = {
    food: num(body.food), bev: num(body.bev), event: num(body.event),
    retail: num(body.retail), uncategorised: num(body.uncategorised)
  };
  /* source:'oolio' = the figures were copied from a real OOLIO Reporting
     Groups report the owner exported themselves (a downloaded CSV/PDF for
     a week whose email never arrived or was wrong) - that IS an OOLIO
     report and is filed as one. Anything else stays 'manual'. */
  const patch = { revenue, revenueSource: body.source === 'oolio' ? 'oolio' : 'manual' };
  const coversNum = parseFloat(body.covers);
  if (isFinite(coversNum)) { patch.covers = coversNum; patch.coversSource = body.source === 'oolio' ? 'oolio-report' : 'manual'; }
  const merged = await mergeHistoryWeek(env, week, patch);
  return json({ ok: true, week, merged });
}

/* TEMPORARY, ONE-TIME BACKFILL - the retroactive half of the staff-hours/
   notes propagation fix above. That fix only takes effect on saves made
   from today forward; every week's hours/notes entered before it -
   confirmed live: entered for every week this year, but only reaching
   History for whichever single week happened to have a Xero pull run
   after the hours were typed in - never got picked up, because the OLD
   code only ever wrote ownerinput:staffhours:<week>/ownerinput:notes:
   <week> and nothing else read those until saveHistorySnapshot next ran
   for that exact week. Walks every such key that already exists and
   merges each one straight into its matching history:week: record
   (creating a partial one if it doesn't exist yet, same pattern OOLIO's
   revenue and the fix above both use already) - pure KV to KV, no Xero
   connection needed. Remove this endpoint once run once. */
async function apiOwnerInputBackfillHistory(env) {
  let hoursCount = 0, notesCount = 0;
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: 'ownerinput:staffhours:', cursor } : { prefix: 'ownerinput:staffhours:' });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    for (let i = 0; i < page.keys.length; i++) {
      const week = page.keys[i].name.slice('ownerinput:staffhours:'.length);
      if (!WEEK_RE.test(week) || !raws[i]) continue;
      let rec; try { rec = JSON.parse(raws[i]); } catch (e) { continue; }
      if (typeof rec.staffHours !== 'number') continue;
      await mergeHistoryWeek(env, week, { wages: { hours: rec.staffHours } });
      hoursCount++;
    }
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  cursor = undefined;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: 'ownerinput:notes:', cursor } : { prefix: 'ownerinput:notes:' });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    for (let i = 0; i < page.keys.length; i++) {
      const week = page.keys[i].name.slice('ownerinput:notes:'.length);
      if (!WEEK_RE.test(week) || !raws[i]) continue;
      let rec; try { rec = JSON.parse(raws[i]); } catch (e) { continue; }
      if (!rec.notes) continue;
      await mergeHistoryWeek(env, week, { notes: rec.notes });
      notesCount++;
    }
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return json({ ok: true, hoursBackfilled: hoursCount, notesBackfilled: notesCount });
}

/* POST /api/ownerinput/owner - body {name}. Grows the simple name picker;
   not a real login/auth system, so anyone with the dashboard link can add
   one - matches the whole dashboard's already-open, unlisted-URL model. */
async function apiOwnerInputAddOwner(env, request) {
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const name = String((body && body.name) || '').trim();
  if (!name || name.length > 60) return json({ ok: false, error: 'bad name' }, 400);
  const owners = await getOwnersList(env);
  if (!owners.some((o) => o.toLowerCase() === name.toLowerCase())) {
    owners.push(name);
    await env.TOKENS.put('sys:owners', JSON.stringify(owners));
  }
  return json({ ok: true, owners });
}

/* GET /api/ownerwages?from=&to= - the "Run the Numbers" pull for this tab.
   Deliberately narrow: reuses fetchXeroPLSplit (already built for P&L) and
   returns just the one figure this tab displays, rather than re-fetching
   everything P&L/Cash Split already pull independently on their own
   buttons - the spec leaves "exact scope of what Run the Numbers fetches"
   open (see banksia-dashboard-spec.md #5), and every tab so far has its own
   independent on-demand trigger rather than one shared orchestrator. */
async function apiOwnerWages(env, url) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (!from || !to || !WEEK_RE.test(from) || !WEEK_RE.test(to)) return json({ error: 'bad range' }, 400);

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }
  try {
    /* Pay drawn for the week = the owner wages in THAT week's pay run
       (scheduled on the Monday, paid the Wednesday - see payrollWindow),
       i.e. the run that pays this week's owner hours. It is already in
       Xero, future-dated, when the owner runs the numbers on the Monday
       after scheduling it; if it isn't (not scheduled yet) report null +
       pendingUntil so the page can say so instead of showing $0. */
    const pw = payrollWindow(from);
    const split = await fetchXeroPLSplit(h, tenantId, pw.from, pw.to);
    await noteSync(env, 'accounting');
    /* Also extends this same "Run the Numbers" click to capture a full
       History snapshot (#3.4) for the week, since from/to here is always
       a real Mon-Sun trading week already. Best-effort: a History-saving
       failure (e.g. the "Labour" tracking category lookup hiccupping)
       must never break the owner-wage figure this endpoint has always
       returned, so it's wrapped in its own try/catch and swallowed. */
    try { await saveHistorySnapshot(env, h, tenantId, from); } catch (e) {}
    /* Also tops up the two weeks before this one if their wages are still
       blank (or a stale $0 saved before that pay run was scheduled).
       Best-effort, one week at a time (Xero allows few concurrent calls),
       never affecting the figure returned below. */
    try { await backfillHistoryWages(env, h, tenantId, from); } catch (e) {}
    const notIn = wagesNotInYet(pw, split);
    return json({ available: true, actual: notIn ? null : split.opex.ownerWages, pendingUntil: notIn ? pw.to : null });
  } catch (err) {
    return json({ available: false, error: plainError(err.status || 500) });
  }
}

/* ----------------------------------------------------------------------------
   History tab (banksia-dashboard-spec.md #3.4): a one-time import of the old
   spreadsheet's two "KPI Tracker" tabs (weekly rows going back to Jan 2025),
   then new weeks accumulate live whenever Owner Input's "Run the Numbers" is
   clicked (see saveHistorySnapshot above) - no more writes back to the sheet
   after that. Per the owner's explicit choice, going-forward weeks match the
   old sheet's exact categories (revenue by channel, COGS/wages by
   department, Bank feeds) rather than a simplified app-native shape.

   One record per week at history:week:<mondayISO>, source:'import'|'live' -
   both shapes carry the exact same fields (revenue by channel, bankFeeds,
   cogs, wages, ownerWages, covers, opex, notes) so dashboard.html runs
   every derived figure (COGS/wage % of Bank feeds, profit, avg $/sale,
   avg $/hour) through one path regardless of source, same "Worker/data
   supplies raw numbers only" rule as the rest of this file. A field is
   null when genuinely unknown for that week rather than guessed - an
   imported week's notes/ownerWages come from the sheet's own weekly-notes
   comment and its owner-wage+super columns; a live week's come from
   Owner Input's notes field and the same ownerWages figure the P&L tab's
   "Owner wages" line already shows.
---------------------------------------------------------------------------- */

/* Best-effort weekly capture - fetches COGS/wages/Owner wages/Opex splits
   (reusing exactly what P&L and Owner Wages already fetch, not rebuilt),
   Bank feeds, Covers, and whatever staff hours/notes are already logged
   for the week, and writes one history:week: record. Does NOT touch
   revenue-by-channel at all - that only ever comes from OOLIO's own
   report (see the section below). Called from apiOwnerWages, always with
   a real Mon-Sun week. Overwrites any existing record for the week
   (including a prior import) - the live figures are the more current
   source once the app is actually being used weekly.

   ownerWages reuses split.opex.ownerWages - the same "Our Wages"/owner-
   super-matched figure the P&L tab's own Owner Wages line already shows,
   which already combines wage + super (see OWNER_WAGE_RE/OWNER_SUPER_RE),
   so it lines up directly with the imported weeks' own combined owner
   wage+super figure. opex reuses split.opex.opexTotal - the real
   Operating Expenses total for the week, the same figure the P&L tab's
   "Opex total" already shows - replacing the old sheet's hand-typed
   "Cash Flow cost" with the real pulled number now that one exists. */
/* The Xero window that holds a trading week's WAGES. Owner-confirmed rhythm
   (never changes): the pay week runs Mon-Sun; on the MONDAY after, the pay
   run for that week is scheduled/posted in Xero payroll and then the
   numbers are run; it is PAID that Wednesday - the THURSDAY when that Monday
   is a public holiday (e.g. Labour Day Mon 5 Oct 2026 pushed the
   week-ending-4-Oct run to Thu 8 Oct). Xero dates the wage journal on the
   pay day, so on the Monday it is already there as a FUTURE-DATED entry:
   a P&L asked for dates reaching the Wednesday includes it. So a week's
   wages are the window Fri (week+4) .. Thu (week+10): that includes this
   week's run whether paid Wed or Thu and excludes the PREVIOUS week's
   run even when it was delayed to its Thursday (week+3).
   NEVER hide a run that is already in Xero because its pay day hasn't
   arrived yet (an earlier version did exactly that and showed a blank
   every Monday). Unknown (null, shown as a dash - never a $0 that reads
   as "paid nothing") only when NOTHING is in the window yet and the
   window hasn't ended: the pay run just hasn't been scheduled yet. */
const PAYROLL_LAG_DAYS = 4;
/* Today's date in the VENUE's timezone (Sydney), not UTC (a day behind
   until 11am Sydney). */
function todaySydneyIso() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch (e) {
    return new Date(Date.now() + 11 * 3600 * 1000).toISOString().slice(0, 10);
  }
}
function payrollWindow(week) {
  const from = shiftIsoDate(week, PAYROLL_LAG_DAYS);
  const to = shiftIsoDate(week, 6 + PAYROLL_LAG_DAYS);
  return { from, to, finished: todaySydneyIso() > to };
}
/* True when a week's pay run isn't in Xero yet and could still arrive. */
function wagesNotInYet(pw, plSplit) {
  return !pw.finished && !(plSplit.opex.wagesSuperExclOwner || plSplit.opex.ownerWages);
}

/* Re-snapshot the given (finished) weeks when their stored wages are
   missing/$0 - the pay run may have been scheduled since. */
async function topUpHistoryWages(env, h, tenantId, weeks) {
  for (const prev of weeks) {
    let rec = null;
    try { rec = JSON.parse(await env.TOKENS.get('history:week:' + prev)); } catch (e) {}
    const total = rec && rec.wages ? rec.wages.total : null;
    if (!rec || (total != null && total !== 0)) continue;
    await saveHistorySnapshot(env, h, tenantId, prev);
  }
}
/* Every Monday's Run the Numbers tops up the two weeks before it. */
async function backfillHistoryWages(env, h, tenantId, week) {
  await topUpHistoryWages(env, h, tenantId, [shiftIsoDate(week, -7), shiftIsoDate(week, -14)]);
}
/* The daily background job tops up the last four finished weeks, so a pay
   run scheduled later shows in History without anyone clicking. */
async function backfillRecentHistoryWages(env) {
  const h = makeHelpers(env, 'accounting');
  const tenantId = await xeroTenantId(env, h);
  const today = todaySydneyIso();
  const [y, m, d] = today.split('-').map(Number);
  const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  const thisMon = shiftIsoDate(today, -dow);
  await topUpHistoryWages(env, h, tenantId, [1, 2, 3, 4].map((k) => shiftIsoDate(thisMon, -7 * k)));
}

async function saveHistorySnapshot(env, h, tenantId, week) {
  const to = shiftIsoDate(week, 6);
  /* Wages for this trading week = the pay run scheduled on the Monday
     after and paid that Wednesday (see payrollWindow): in Xero, future-
     dated, by the time the owner runs the numbers. */
  const pw = payrollWindow(week);
  const wagesFrom = pw.from;
  const wagesTo = pw.to;
  const [split, staffHoursRaw, notesRaw, wagesFlatSplit] = await Promise.all([
    fetchXeroPLSplit(h, tenantId, week, to),
    env.TOKENS.get('ownerinput:staffhours:' + week),
    env.TOKENS.get('ownerinput:notes:' + week),
    fetchXeroPLSplit(h, tenantId, wagesFrom, wagesTo)
  ]);

  /* Unknown (stored as null, shown as a dash) only when the pay run isn't
     in Xero yet (not scheduled); a run that IS there is used at once. */
  const wagesUnknown = wagesNotInYet(pw, wagesFlatSplit);

  let wagesSplit = null;
  const trackingCategoryId = await xeroTrackingCategoryId(env, h, tenantId, 'labour');
  if (trackingCategoryId) wagesSplit = await fetchXeroWagesSplit(h, tenantId, wagesFrom, wagesTo, trackingCategoryId);

  /* The week's transaction count: OOLIO's own report count (or a typed one)
     is the truth and is never replaced by the POS feed's live count, which
     counts differently and runs high. Only a week with no better source gets
     the POS count. */
  let existingRec = null;
  try { existingRec = JSON.parse(await env.TOKENS.get('history:week:' + week)); } catch (e) {}
  const coversLocked = !!(existingRec && (existingRec.coversSource === 'oolio-report' || existingRec.coversSource === 'manual') && typeof existingRec.covers === 'number');
  let covers = null;
  const posAdapter = ADAPTERS.pos;
  if (!coversLocked && posAdapter && posAdapter.configured) {
    covers = (await posAdapter.fetchRange(env, h, { from: week, to })).count;
  }

  let staffHours = null;
  if (staffHoursRaw) { try { staffHours = JSON.parse(staffHoursRaw).staffHours; } catch (e) {} }
  let notes = null;
  if (notesRaw) { try { notes = JSON.parse(notesRaw).notes || null; } catch (e) {} }

  /* Revenue-by-channel (Food/Bev/Uber/Event/Retail) NEVER comes from Xero
     at all, full stop - explicit owner instruction, after two real
     incidents: this venue's Trading Income accounts are organised by
     payment channel (Cash deposits/Eftpos Sales/Delivery sales/Catering
     Income/Fee income), not by product category, so any Xero-based guess
     is structurally wrong for this chart of accounts; and an earlier
     guess-based attempt at a "safe fallback" actually wiped good data on
     a live pull. The ONLY source for this breakdown is OOLIO's own
     Reporting Groups report, read via Gmail (fetchGmailOolioReport,
     which calls mergeHistoryWeek directly with revenueSource:'oolio' -
     not through this function at all). saveHistorySnapshot simply never
     touches the revenue field, in either direction - a week with no
     OOLIO report yet keeps whatever it already has (usually nothing),
     and a week that does have one is never at risk of this function
     overwriting it, because this patch doesn't include revenue at all. */
  return mergeHistoryWeek(env, week, {
    source: 'live',
    bankFeeds: split.revenue, /* "Bank feeds" here means Xero's P&L "Total Trading Income" line for the week - explicit owner correction, was previously the sum of real BankTransactions (cash literally hitting the account), a different accrual-vs-cash figure entirely and the actual reason it kept looking wrong */
    cogs: { food: split.cogs.buckets.boh, bev: split.cogs.buckets.foh, retail: split.cogs.buckets.retail },
    /* CONFIRMED LIVE BUG (fixed here): ownerWages used to come from the
       plain Mon-Sun window (split) while staff wages came from the
       payroll window above - two DIFFERENT pay runs on the same History
       row (owner wages = the run for the week BEFORE). Owner wages are
       in the same pay run as staff wages, so they come from the same
       window. While that window is still open nothing is stored (null,
       shown as a dash) rather than a $0 that reads as "we paid nothing". */
    wages: {
      kitchen: (!wagesUnknown && wagesSplit) ? wagesSplit.kitchenBoh : null,
      foh: (!wagesUnknown && wagesSplit) ? wagesSplit.foh : null,
      hours: staffHours,
      total: wagesUnknown ? null : wagesFlatSplit.opex.wagesSuperExclOwner
    },
    ownerWages: wagesUnknown ? null : wagesFlatSplit.opex.ownerWages,
    ...(coversLocked ? {} : { covers }),
    opex: split.opex.opexTotal,
    /* Owner request: see inside the Opex box on the History-vs-Budget
       comparison, not just the lump total - Xero's Budget Manager
       already budgets Opex per individual account (the Budget tab's
       own opexLines), so History needs to start capturing the same
       per-account actuals to compare against, going forward. Reuses
       split.opex.opexLines directly - already computed by
       walkXeroOpexDetail for the P&L tab, not a new fetch. A week
       pulled before this existed (or an imported week) just won't
       have this field yet. */
    opexLines: split.opex.opexLines,
    notes
  });
}

/* POST /api/history/import - the one-time bulk write from the pre-parsed
   sheet JSON (see the History tab build plan for how that file was made
   and hand-verified). Body: { weeks: [ {week, weekEnding, source, ...}, ... ] }.

   PARTIAL replace, not all-or-nothing: every existing week whose record
   is still source:'import' gets deleted and replaced from the file (this
   is what lets a corrected import file - a parsing bug fixed, a missing
   field added - be re-run without the owner clearing anything by hand),
   but any week that has gone source:'live' (a real Run the Numbers/OOLIO
   pull happened for it) is left completely untouched, both as an
   existing record AND as a target the incoming file is allowed to write
   to. An earlier version of this refused the WHOLE import outright the
   moment even one week went live, which blocked fixing every other
   still-import-sourced week for an unrelated reason - this is the fix.
   dashboard.html still hides the big first-time panel once any data
   exists, but keeps a small "replace the import" option visible
   regardless of whether some weeks have already gone live. */
async function apiHistoryImport(env, request) {
  const existingKeys = await env.TOKENS.list({ prefix: 'history:week:' });
  const existingRaws = await Promise.all(existingKeys.keys.map((k) => env.TOKENS.get(k.name)));
  const liveWeeks = new Set();
  const importKeyNames = [];
  existingKeys.keys.forEach((k, i) => {
    let rec = null;
    try { rec = existingRaws[i] && JSON.parse(existingRaws[i]); } catch (e) {}
    if (rec && rec.source === 'live') liveWeeks.add(k.name.slice('history:week:'.length));
    else importKeyNames.push(k.name);
  });

  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
  const weeks = body && Array.isArray(body.weeks) ? body.weeks : null;
  if (!weeks || !weeks.length) return json({ ok: false, error: 'no weeks in file' }, 400);
  for (const w of weeks) {
    if (!w || !WEEK_RE.test(w.week)) return json({ ok: false, error: 'bad week in file: ' + JSON.stringify(w && w.week) }, 400);
  }

  const toWrite = weeks.filter((w) => !liveWeeks.has(w.week));
  const skipped = weeks.length - toWrite.length;

  await Promise.all(importKeyNames.map((name) => env.TOKENS.delete(name)));
  await Promise.all(toWrite.map((w) => env.TOKENS.put('history:week:' + w.week, JSON.stringify(w))));
  return json({ ok: true, imported: toWrite.length, skippedLive: skipped, replaced: importKeyNames.length > 0 });
}

/* GET /api/history?from=&to= - reads whichever history:week: records fall
   in [from,to] (both Monday ISO dates), for the drill-down/trend views.
   KV has no range query, so this lists every history:week: key (~90 of
   them even a couple of years in) and filters client-side of the list -
   trivially cheap at this scale, same "just list it" approach
   getOwnerWeekEntries already uses. */
async function apiHistoryGet(env, url) {
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (!from || !to || !WEEK_RE.test(from) || !WEEK_RE.test(to)) return json({ error: 'bad range' }, 400);

  const out = [];
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: 'history:week:', cursor } : { prefix: 'history:week:' });
    const keys = page.keys.filter((k) => {
      const week = k.name.slice('history:week:'.length);
      return week >= from && week <= to;
    });
    const raws = await Promise.all(keys.map((k) => env.TOKENS.get(k.name)));
    raws.forEach((raw) => { if (raw) { try { out.push(JSON.parse(raw)); } catch (e) {} } });
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  out.sort((a, b) => (a.week < b.week ? -1 : a.week > b.week ? 1 : 0));
  return json({ weeks: out });
}

/* POST /api/history/recompute-live - re-runs saveHistorySnapshot for every
   week that's already source:'live'. "Run the Numbers" only ever refreshes
   whichever week Owner Input currently calls "This week"/"Last week" - a
   week that went live earlier and has since rolled past "last week" can
   never be touched again through that path, so it just sits there forever
   with whatever numbers it was saved with, even after a real bug fix (like
   the COGS BOH/FOH keyword fix or the wages tracking-category name fix)
   that would produce completely different, correct numbers if it were
   just re-run. This is the manual, explicit "go fix every already-live
   week now that the code is right" action - same on-demand-only rule as
   every other Xero pull, just scoped to every live week instead of one. */
async function apiHistoryRecomputeLive(env) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });
  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }

  const liveWeeks = [];
  let cursor;
  for (;;) {
    const page = await env.TOKENS.list(cursor ? { prefix: 'history:week:', cursor } : { prefix: 'history:week:' });
    const raws = await Promise.all(page.keys.map((k) => env.TOKENS.get(k.name)));
    page.keys.forEach((k, i) => {
      let rec = null;
      try { rec = raws[i] && JSON.parse(raws[i]); } catch (e) {}
      if (rec && rec.source === 'live') liveWeeks.push(k.name.slice('history:week:'.length));
    });
    if (page.list_complete) break;
    cursor = page.cursor;
  }

  const failed = [];
  let recomputed = 0;
  for (const week of liveWeeks) {
    try {
      await saveHistorySnapshot(env, h, tenantId, week);
      recomputed++;
    } catch (err) {
      failed.push({ week, error: plainError(err.status || 500) });
    }
  }
  return json({ available: true, totalLive: liveWeeks.length, recomputed, failed });
}

/* POST /api/history/pull-week - body {week}. Pulls real Xero/OOLIO figures
   for ONE arbitrary past week and overwrites whatever's there, converting
   it to source:'live' regardless of whether it was previously import or
   already live. Owner Input's "Run the Numbers" only ever reaches "this
   week"/"last week" (both relative to today); a week further back than
   that - most of History, since only a couple of weeks have ever actually
   been live - has no other way to get real numbers pulled for it, so a
   week still carrying the old spreadsheet's placeholder/gap data (e.g. a
   week the sheet was never filled in for) just stays that way forever
   with no path to fix it. This is that path, for exactly one named week
   at a time, chosen deliberately by the owner rather than swept up in
   bulk like recompute-live above (which only ever touches weeks already
   confirmed live, since those are known-safe to blindly overwrite - an
   import week might carry hand-typed detail, like Bank feeds or notes,
   that pulling live could silently lose if done in bulk without the
   owner choosing each one). */
async function apiHistoryPullWeek(env, request) {
  const body = await request.json().catch(() => null);
  const week = body && body.week;
  if (!week || !WEEK_RE.test(week)) return json({ ok: false, error: 'bad week' }, 400);

  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });
  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }
  try {
    const saved = await saveHistorySnapshot(env, h, tenantId, week);
    return json({ available: true, saved });
  } catch (err) {
    return json({ available: false, error: plainError(err.status || 500) });
  }
}

/* ----------------------------------------------------------------------------
   OOLIO revenue-by-channel via Gmail (see the ADAPTERS.gmail comment for
   why Gmail rather than Cloudflare Email Routing). Polled from
   scheduled() below, not on a dashboard button - this is background
   housekeeping catching an asynchronous emailed report, not a live
   Xero/OOLIO pull, so it doesn't fall under the "nothing pulls live
   except on demand" rule every dashboard tab follows.

   Deliberately narrow scope: only ever searches messages under a Gmail
   LABEL the owner sets up themselves (via a Gmail filter matching OOLIO's
   sender) - never searches the inbox generally. "oolio-reports" is the
   expected label name; change GMAIL_OOLIO_LABEL below if the owner's
   filter uses a different one.

   Confirmed against a REAL emailed report (not guessed): OOLIO's
   scheduled report is three PDFs, not a CSV. The one that matters is
   "Reporting Groups" - a plain table (Reporting Group, Quantity, Gross
   Sales, Discount, Surcharges, Net Sales, Taxes, Net Sales ex Tax) for
   the exact Mon-Sun week (its own "From:"/"To:" header, which the real
   sample confirmed already lands on the app's own Monday convention).
   Text extracts cleanly via unpdf (Cloudflare-Workers-compatible PDF.js
   build) - verified line-by-line against the real file before writing
   parseOolioReportingGroupsPdf below.

   No Uber line in this report - OOLIO's till categories don't cover Uber
   Eats, and per explicit owner instruction Xero is never used for any
   part of revenue-by-channel any more (a prior Xero-based Uber refresh
   was removed along with the rest of that classification) - Uber simply
   has no live source right now and stays whatever it already is until
   one exists. gmail:oolio:processedIds stops the same emails being
   re-downloaded and re-parsed on every poll. */
const GMAIL_OOLIO_LABEL = 'oolio-reports';
/* CONFIRMED LIVE BUG (fixed below): this used to search just the 5 most
   recent labelled emails and, even among those, stop at the FIRST one
   with a Reporting Groups PDF - so a skipped week's check meant that
   week's report was never looked at again, ever, once a newer week's
   report existed (OOLIO sends ~4 separate emails per week under this
   label, so a handful of skipped weeks is enough to push an
   unprocessed week's email out of a 5-message window entirely, or just
   get walked past). Widened so a real backlog can be scanned and
   caught up in one go - still nowhere near Gmail's own per-page limit,
   just generous enough to cover several missed weeks at once. */
const GMAIL_OOLIO_SEARCH_LIMIT = 50;

function base64UrlToBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/* Reads a KV history:week: record if present, shallow-merges nested
   objects (revenue/cogs/wages) field by field rather than replacing them
   wholesale, and writes the result back. Lets two independent triggers -
   Owner Input's Run the Numbers (Xero) and the Gmail OOLIO poll - both
   contribute to the same week's record without one wiping out fields the
   other already set.

   CONFIRMED LIVE DATA LOSS BUG (fixed here): a nested-object patch's own
   `null` fields used to overwrite the existing value outright (plain
   object spread doesn't skip null/undefined keys) - so any OOLIO PDF
   parse that came back with no matching rows for a bucket (returns null
   for that bucket, by design, rather than guessing) silently WIPED
   whatever good revenue was already there for that week, including
   during early testing before the real PDF parser existed. This ran
   several times against real historical weeks before being caught. Now
   a patch's null/undefined values inside a merged nested object are
   skipped entirely - "unknown this time" no longer means "erase what we
   already knew". A top-level (non-nested) field can still be explicitly
   set to null on purpose (e.g. clearing notes). */
async function mergeHistoryWeek(env, week, patch) {
  const raw = await env.TOKENS.get('history:week:' + week);
  let existing = null;
  if (raw) { try { existing = JSON.parse(raw); } catch (e) {} }
  const merged = existing ? { ...existing } : { week, weekEnding: shiftIsoDate(week, 6), source: 'live' };
  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && merged[key] && typeof merged[key] === 'object') {
      const cleanVal = {};
      for (const [k2, v2] of Object.entries(val)) { if (v2 != null) cleanVal[k2] = v2; }
      merged[key] = { ...merged[key], ...cleanVal };
    } else {
      merged[key] = val;
    }
  }
  merged.savedAt = new Date().toISOString();
  await env.TOKENS.put('history:week:' + week, JSON.stringify(merged));
  return merged;
}

/* Parses the Reporting Groups PDF's extracted text into one row per
   reporting group.

   CONFIRMED LIVE BUG (fixed here): OOLIO sends (at least) two different
   template widths under the exact same report name. The original,
   simple one - Quantity + 6 money columns (Gross Sales, Discount,
   Surcharges, Net Sales, Taxes, Net Sales ex Tax), nothing else - is
   what every previously-working week actually had. But two real weeks
   turned up a WIDER template with extra trailing columns (Refund count,
   Refund amount, Sales %, Cost, Profit, Profit %, plus unfilled weather
   columns) - confirmed via /api/debug/oolio-email-skipped against the
   owner's actual reports. This broke parsing two separate ways:
     1. The header phrase "Reporting Group"/"Quantity" gets wrapped onto
        SEPARATE lines by the wider table's column widths, so a same-line
        substring check for both words never found it (real live symptom:
        "no data rows parsed" even though real rows were right there).
     2. "Take the trailing 6 tokens as the money block" only works when
        nothing follows Net Sales ex Tax - the wider template puts up to
        7 more tokens after it, so the trailing 6 were the WRONG columns
        entirely.
   Neither the header search nor the row search hard-codes a single
   template width any more:
     - The header, however many lines it wraps across, never itself
       contains a real $ amount - so the first REAL data row is simply
       the first line that has one, however far past the nominal header
       line that is.
     - Each row's 6 money columns are found as the FIRST run of 6
       consecutive $-shaped tokens after the group name/quantity - always
       Gross/Discount/Surcharges/Net/Taxes/NetExTax in that fixed order,
       in both template widths - and everything after that run (the
       newer template's extra columns) is simply not needed and ignored,
       rather than assumed to be exactly 6 tokens from the end.
   Refund columns are ALSO conditionally omitted per-row (present only
   when that group actually had a refund that week) - confirmed live,
   another reason a fixed trailing-column-count assumption doesn't hold.
   A row whose group name failed to extract as text at all (confirmed
   live: one row came through as bare numbers, no name - almost
   certainly a delivery-platform logo rendered as an image rather than
   text) still parses correctly with an empty name, which
   oolioRevenueFromReportingGroups already buckets into 'uncategorised'
   rather than dropping - the same visible-catch-all rule as everywhere
   else revenue gets classified in this file. */
function parseOolioReportingGroupsPdf(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const moneyRe = /^-?\$[\d,]+\.\d{2}$/;
  const qtyRe = /^-?[\d,]+$/;

  const firstDataIdx = lines.findIndex((l) => l.split(/\s+/).some((t) => moneyRe.test(t)));
  if (firstDataIdx < 0) return [];

  const rows = [];
  for (let i = firstDataIdx; i < lines.length; i++) {
    const line = lines[i];
    if (/^Reporting Groups\s*-/.test(line) || /^Created By:/.test(line)) break;
    const tokens = line.split(/\s+/);

    let moneyStart = -1;
    for (let j = 0; j + 6 <= tokens.length; j++) {
      if (tokens.slice(j, j + 6).every((t) => moneyRe.test(t))) { moneyStart = j; break; }
    }
    if (moneyStart < 0) continue;

    const before = tokens.slice(0, moneyStart);
    let quantity = null, nameTokens = before;
    const last = before[before.length - 1];
    if (last && qtyRe.test(last)) {
      quantity = parseInt(last.replace(/,/g, ''), 10);
      nameTokens = before.slice(0, -1);
    }
    const moneyTokens = tokens.slice(moneyStart, moneyStart + 6);
    const money = (s) => parseFloat(s.replace(/[$,]/g, ''));
    rows.push({
      name: nameTokens.join(' '),
      quantity,
      grossSales: money(moneyTokens[0]),
      discount: money(moneyTokens[1]),
      surcharges: money(moneyTokens[2]),
      netSales: money(moneyTokens[3]),
      taxes: money(moneyTokens[4]),
      netSalesExTax: money(moneyTokens[5])
    });
  }
  return rows;
}

/* OOLIO's "Sales Summary.pdf" - a single store row with a weekly
   transaction Count as its first data column (verified against the real
   report: "684 $26,125.44 $1,018.33 ..." right after the "Sales Summary"
   header/column-label block, confirmed matching the independently-summed
   per-channel counts on "Sales by Channel.pdf" exactly). The store name
   ("The Banksia Tree") and every column label above it wrap across
   several lines with no digits in them, so the first integer immediately
   followed by a dollar amount is unambiguously the Count, not a date or
   a column header. */
function parseOolioSalesSummaryCount(text) {
  /* CONFIRMED LIVE BUG (fixed here): OOLIO renamed the report from "Sales
     Summary" to "Weekly sales summary (D)" (lower-case s/s) and this looked
     for the exact capitalisation "Sales Summary", so it silently found
     nothing and the app fell back to its own POS-feed count, which runs 2-10%
     higher than OOLIO's (761 vs OOLIO's 730 the week of 16 Nov). Matched
     case-insensitively now. The new report's first data column is "Sales
     Count": "The Banksia Tree 730 $28,743.45 ...". */
  const s = String(text || '');
  const idx = s.search(/sales summary/i);
  if (idx < 0) return null;
  const m = /(\d[\d,]*)\s+\$[\d,]+\.\d{2}/.exec(s.slice(idx));
  if (!m) return null;
  return parseInt(m[1].replace(/,/g, ''), 10);
}

/* The report's own "From: DD/MM/YYYY ..." line (Australian date order,
   confirmed in the real sample) gives the exact Mon-Sun week - no
   shifting or guessing needed, unlike the Xero pulls elsewhere in this
   file. Returns null (rather than a wrong week) if the date can't be
   read or doesn't actually land on a Monday - a one-off "send now" with
   a non-standard range should never silently misfile itself under the
   wrong week. */
function oolioReportWeekFromText(text) {
  const m = /From:\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(String(text || ''));
  if (!m) return null;
  const iso = m[3] + '-' + m[2] + '-' + m[1];
  const d = new Date(iso + 'T00:00:00Z');
  if (isNaN(d.getTime()) || d.getUTCDay() !== 1) return null;
  return iso;
}

/* True when the week a PDF says it is for and the week its email's
   subject says are the same week (within one day, to allow for the one
   real report whose From: was a day early). Unknown on either side counts
   as agreeing - this only refuses a PDF that positively contradicts its
   own email. CONFIRMED LIVE MISTAKE: Categories.pdf on the 4 Oct email
   was dated the week of 2026-05-25 and was merged into that week even
   though the email said it was for the week ending 4 Oct. */
function oolioWeekAgrees(expectedIso, actualIso) {
  if (!expectedIso || !actualIso) return true;
  const a = new Date(expectedIso + 'T00:00:00Z').getTime();
  const b = new Date(actualIso + 'T00:00:00Z').getTime();
  return Math.abs(a - b) <= 86400000;
}

/* How many days the report's own "From: ... To: ..." header covers
   (inclusive), or null if either date can't be read. CONFIRMED LIVE
   MISTAKE (fixed here): the content-based PDF detection first shipped
   without any check on this, picked the combined email's Categories.pdf
   (which also has a Reporting Group table, over a much longer period
   starting 25 May) and merged it into the single week of 2026-05-25,
   overwriting that week's revenue with a multi-month total. A weekly
   report is 7 days (8 at most, allowing for the one real report whose
   From: was a day early); anything longer is not a week and must never
   be filed as one. */
function oolioReportSpanDays(text) {
  const f = /From:\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(String(text || ''));
  const t = /To:\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(String(text || ''));
  if (!f || !t) return null;
  const a = new Date(f[3] + '-' + f[2] + '-' + f[1] + 'T00:00:00Z');
  const b = new Date(t[3] + '-' + t[2] + '-' + t[1] + 'T00:00:00Z');
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000) + 1;
}

/* CONFIRMED LIVE GAP (fixed here): a real week's "From:" field can itself
   be wrong - one real report read "From: 26/07/2026 16:00" (a Sunday
   afternoon, not a Monday midnight) while its own email subject said
   "Mon 27/07/26 - Sun 02/08/26" - a one-day, several-hour discrepancy in
   the PDF's own internal timestamp (likely the same POS-side issue the
   owner flagged for that week), not anything wrong with this app's
   parsing. oolioReportWeekFromText's Monday guard correctly refused to
   guess rather than misfile the week - but the email's own subject line
   is a second, independent source for the same date and, being short
   plain text rather than a PDF-rendered value, isn't subject to the same
   failure mode. Used only as a fallback when the PDF's own date doesn't
   check out; still refuses (returns null) rather than misfile if the
   subject doesn't parse to a real Monday either. */
function oolioReportWeekFromSubject(subject) {
  const s = String(subject || '');
  const m = /Mon\s+(\d{2})\/(\d{2})\/(\d{2})/.exec(s);
  if (m) {
    const iso = '20' + m[3] + '-' + m[2] + '-' + m[1];
    const d = new Date(iso + 'T00:00:00Z');
    if (!isNaN(d.getTime()) && d.getUTCDay() === 1) return iso;
    return null;
  }
  /* The combined email OOLIO started sending for the week ending 4 Oct
     2026 is subjected "Sun 04/10/26: ..." - just the Sunday the week
     ended, no Monday - so the week starts 6 days before it. */
  const sun = /Sun\s+(\d{2})\/(\d{2})\/(\d{2})/.exec(s);
  if (!sun) return null;
  const end = new Date('20' + sun[3] + '-' + sun[2] + '-' + sun[1] + 'T00:00:00Z');
  if (isNaN(end.getTime()) || end.getUTCDay() !== 0) return null;
  return new Date(end.getTime() - 6 * 86400000).toISOString().slice(0, 10);
}

/* Keyword match on the group's own name (same "classify by keyword, keep
   a visible catch-all" pattern as the Xero-side revenue/COGS splits) -
   the owner can rename or add Reporting Groups in OOLIO later without
   this silently breaking. "Instructions" (always $0 in the real sample -
   looks like a non-revenue admin group) and anything else unmatched
   fold into uncategorised rather than being dropped. */
/* CONFIRMED LIVE BUG (fixed here): a bucket with no matching reporting
   group used to come back null - reasonable-looking on its own ("we
   don't know"), but mergeHistoryWeek now correctly skips null patch
   fields to avoid clobbering good data (see its own comment), so a null
   uncategorised here left a STALE PLACEHOLDER VALUE from before this
   report existed sitting untouched instead of being zeroed out -
   doubling a week's revenue total (real category split PLUS the old
   placeholder, both counted). Once a real report has been successfully
   parsed at all (rows.length > 0, i.e. this function is even called),
   every bucket is a genuinely KNOWN value - 0 if that reporting group
   simply had no sales that week, never null - so the merge always
   overwrites whatever guess/placeholder was there before with the real,
   complete picture this report actually has. */
function oolioRevenueFromReportingGroups(rows) {
  const revenue = { food: 0, bev: 0, event: 0, retail: 0, uncategorised: 0 };
  for (const r of rows) {
    const name = r.name || '';
    let bucket;
    if (/instruction/i.test(name)) continue; /* non-revenue admin group, not counted at all */
    else if (/food/i.test(name)) bucket = 'food';
    else if (/drink|bev/i.test(name)) bucket = 'bev';
    else if (/cater|event/i.test(name)) bucket = 'event';
    else if (/retail/i.test(name)) bucket = 'retail';
    else bucket = 'uncategorised';
    revenue[bucket] += r.netSalesExTax;
  }
  for (const k of Object.keys(revenue)) revenue[k] = Math.round(revenue[k] * 100) / 100;
  return revenue;
}

/* force:true (the dashboard's own "Check for OOLIO report now" button)
   re-examines every candidate found in this scan, even ones already
   marked processed - the daily background poll (scheduled() below,
   force left false) is what actually needs the processed-id guard, to
   avoid redoing the same work every day. Without this split, a genuine
   code fix (e.g. teaching this to read a PDF it couldn't read before)
   could never be retried against emails already marked processed from
   a failed earlier attempt. */
async function fetchGmailOolioReport(env, h, force) {
  const searchUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=' +
    encodeURIComponent('label:' + GMAIL_OOLIO_LABEL + ' has:attachment') + '&maxResults=' + GMAIL_OOLIO_SEARCH_LIMIT;
  const search = await h.fetchJson(searchUrl);
  const messages = search.messages || [];
  if (!messages.length) return { checked: true, found: false, reason: 'no messages under label:' + GMAIL_OOLIO_LABEL };

  /* Confirmed live that OOLIO actually sends SEVERAL SEPARATE emails each
     week under this label ("Weekly Sales summary", "Reconciliation
     report-weekly", "Dashboard sales", "Categories", ...), arriving
     within seconds of each other. The "Weekly Sales summary" email
     itself carries THREE PDFs - "Reporting Groups.pdf" (revenue by
     category, already used), "Sales by Channel.pdf", and "Sales
     Summary.pdf" (a single clean weekly transaction count, e.g. "684" -
     confirmed matching the sum of Sales by Channel's per-channel counts
     exactly). */
  function findPdfPart(part, nameRe) {
    if (!part) return null;
    if (part.filename && nameRe.test(part.filename) && /\.pdf$/i.test(part.filename) && part.body && part.body.attachmentId) return part;
    for (const child of part.parts || []) {
      const found = findPdfPart(child, nameRe);
      if (found) return found;
    }
    return null;
  }

  /* CONFIRMED LIVE BUG (fixed here): this used to check only messages[0]
     (or the first of a small handful) and give up entirely if it lacked
     a Reporting Groups PDF, and process at most that ONE match before
     stopping - so any older, still-unprocessed week sitting right there
     under the same label was never looked at again, permanently, once a
     newer week's email existed. Now scans every message in the search
     window and collects every one that has a Reporting Groups PDF,
     rather than stopping at the first. */
  const processedRaw = await env.TOKENS.get('gmail:oolio:processedIds');
  let processed = [];
  if (processedRaw) { try { processed = JSON.parse(processedRaw); } catch (e) {} }
  const processedSet = new Set(processed);

  function listPdfParts(part, out) {
    out = out || [];
    if (!part) return out;
    if (part.filename && /\.pdf$/i.test(part.filename) && part.body && part.body.attachmentId) out.push(part);
    for (const child of part.parts || []) listPdfParts(child, out);
    return out;
  }
  const { getDocumentProxy, extractText } = await import('unpdf');
  async function pdfTextOf(msgId, part) {
    const att = await h.fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + msgId + '/attachments/' + part.body.attachmentId);
    const doc = await getDocumentProxy(base64UrlToBytes(att.data));
    const { text } = await extractText(doc, { mergePages: true });
    return text;
  }

  /* CONFIRMED LIVE BREAK (fixed here): from the week ending 4 Oct 2026 OOLIO
     stopped sending separate emails and sent ONE combined email instead
     ("Weekly sales summary, categories and sales feed for dashboard") whose
     attachments are named "Weekly Reconciliation.pdf", "Sales feed for
     dashboard.pdf", "Categories.pdf" and "Weekly sales summary D.pdf" -
     there is no "Reporting Groups.pdf" or "Sales Summary.pdf" any more,
     so a filename match found nothing even though the email was labelled
     and sitting right there (verified directly against the owner's Gmail,
     not guessed). Filename is no longer trusted: when no attachment is
     NAMED like the Reporting Groups report, every PDF on a sales-summary
     email is opened and the one whose own text carries the "Reporting
     Group" table heading is used - content, not name, decides. */
  const candidates = [];
  const newestSeen = [];
  const scanSummary = [];
  for (const msg of messages) {
    const candidate = await h.fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + msg.id + '?format=full');
    const found = findPdfPart(candidate.payload, /report.*group/i);
    const hdrs = (candidate.payload && candidate.payload.headers) || [];
    const subjHdr = hdrs.find((x) => x.name.toLowerCase() === 'subject');
    const subject = subjHdr ? subjHdr.value : '';
    const pdfParts = listPdfParts(candidate.payload);
    if (newestSeen.length < 3) newestSeen.push('"' + subject + '" [' + pdfParts.map((p) => p.filename).join(', ') + ']');
    if (found) { candidates.push({ msgId: msg.id, full: candidate, pdfPart: found }); continue; }
    if (!/sales summary/i.test(subject)) continue;
    if (!force && processedSet.has(msg.id)) continue;
    const scanned = [];
    for (const part of pdfParts) {
      let text = '';
      try { text = await pdfTextOf(msg.id, part); } catch (e) { continue; }
      scanned.push({ part, text });
    }
    const hasTable = (s) => /Reporting Group/i.test(s.text) && parseOolioReportingGroupsPdf(s.text).length > 0;
    const isWeekly = (s) => { const d = oolioReportSpanDays(s.text); return d == null || d <= 8; };
    const expectedWeek = oolioReportWeekFromSubject(subject);
    const rightWeek = (s) => oolioWeekAgrees(expectedWeek, oolioReportWeekFromText(s.text));
    scanSummary.push('"' + subject + '" PDFs: ' + scanned.map((s) => s.part.filename + ' (' + (oolioReportWeekFromText(s.text) || 'no week') + ', ' + (/Reporting Group/i.test(s.text) ? 'has Reporting Group table' : 'no Reporting Group table') + ')').join('; '));
    const rg = scanned.find((s) => hasTable(s) && isWeekly(s) && rightWeek(s))
      || scanned.find((s) => hasTable(s) && rightWeek(s))
      || scanned.find(hasTable)
      || scanned.find((s) => /Reporting Group/i.test(s.text));
    if (rg) {
      const ss = scanned.find((s) => s !== rg && /Sales Summary/i.test(s.text) && parseOolioSalesSummaryCount(s.text) != null);
      candidates.push({ msgId: msg.id, full: candidate, pdfPart: rg.part, text: rg.text, salesSummaryText: ss ? ss.text : null });
    }
  }
  if (!candidates.length) {
    return { checked: true, found: false, reason: 'none of the ' + messages.length + ' most recent labelled emails had a PDF containing a Reporting Groups table. Newest emails seen: ' + newestSeen.join(' | ') + (scanSummary.length ? ' || Opened: ' + scanSummary.slice(0, 3).join(' | ') : '') };
  }

  /* Gmail returns newest-first; process oldest-first instead so weeks
     land in History in chronological order and a genuine multi-week
     backlog reads sensibly in the merged list below. */
  candidates.reverse();

  const merged = [], skipped = [], skippedDebugRecords = [];
  let lastDebugRecord = null;
  for (const { msgId, full, pdfPart, text: preText, salesSummaryText } of candidates) {
    if (!force && processedSet.has(msgId)) continue;

    const headers = (full.payload && full.payload.headers) || [];
    const headerVal = (name) => { const hh = headers.find((x) => x.name.toLowerCase() === name.toLowerCase()); return hh ? hh.value : null; };

    const text = preText != null ? preText : await pdfTextOf(msgId, pdfPart);

    const week = oolioReportWeekFromText(text) || oolioReportWeekFromSubject(headerVal('Subject'));
    const rows = parseOolioReportingGroupsPdf(text);

    /* Sales Summary is a sibling attachment on this same message - best
       effort, missing/unparsable doesn't block the revenue merge below. */
    let transactions = null;
    try {
      if (salesSummaryText) {
        transactions = parseOolioSalesSummaryCount(salesSummaryText);
      } else {
        const salesSummaryPart = findPdfPart(full.payload, /^sales summary\.pdf$/i);
        if (salesSummaryPart) transactions = parseOolioSalesSummaryCount(await pdfTextOf(msgId, salesSummaryPart));
      }
    } catch (e) { /* revenue merge still proceeds without a transaction count */ }

    lastDebugRecord = {
      from: headerVal('From'),
      to: 'gmail:' + GMAIL_OOLIO_LABEL,
      subject: headerVal('Subject'),
      receivedAt: new Date().toISOString(),
      attachmentNames: [pdfPart.filename],
      csvFilename: pdfPart.filename,
      csvText: text,
      parsedWeek: week,
      parsedRows: rows,
      transactions
    };
    const spanDays = oolioReportSpanDays(text);
    const subjWeek = oolioReportWeekFromSubject(headerVal('Subject'));
    const pdfWeek = oolioReportWeekFromText(text);
    let refuse = null;
    if (spanDays != null && spanDays > 8) refuse = 'this PDF covers ' + spanDays + ' days, not a single week - not merged';
    else if (!oolioWeekAgrees(subjWeek, pdfWeek)) refuse = 'this PDF is dated for the week of ' + pdfWeek + ' but the email is for the week of ' + subjWeek + ' - not merged';
    if (refuse) {
      /* Deliberately NOT marked processed - a later, corrected pick of the
         right PDF on this same email must still be able to run. */
      skippedDebugRecords.push(lastDebugRecord);
      skipped.push({
        subject: headerVal('Subject'), filename: pdfPart.filename,
        reason: refuse,
        textSnippet: text.slice(0, 500)
      });
      continue;
    }
    processedSet.add(msgId);

    if (!week || !rows.length) {
      /* CONFIRMED LIVE GAP (fixed here): a skip's own full debugRecord used
         to only ever survive if it happened to be the LAST candidate this
         run - a later success overwrote debug:oolio-email:latest, silently
         erasing the one detail actually needed to diagnose why THIS one
         failed. Every skip's full text now survives under its own key,
         and the response includes a snippet directly so a failure can be
         diagnosed from the check result alone, no separate debug lookup
         needed. */
      skippedDebugRecords.push(lastDebugRecord);
      skipped.push({
        subject: headerVal('Subject'), filename: pdfPart.filename,
        reason: !week ? 'could not read a Mon-Sun week from the report' : 'no data rows parsed',
        textSnippet: text.slice(0, 500)
      });
      continue;
    }

    const revenue = oolioRevenueFromReportingGroups(rows);
    const patch = { revenue, revenueSource: 'oolio' };
    if (transactions != null) { patch.covers = transactions; patch.coversSource = 'oolio-report'; }
    await mergeHistoryWeek(env, week, patch);
    merged.push({ week, subject: headerVal('Subject'), filename: pdfPart.filename, revenue, transactions });
  }

  if (lastDebugRecord) await env.TOKENS.put('debug:oolio-email:latest', JSON.stringify(lastDebugRecord));
  if (skippedDebugRecords.length) await env.TOKENS.put('debug:oolio-email:skipped', JSON.stringify(skippedDebugRecords));
  /* Capped, not left to grow forever - this only ever needs to remember
     enough ids to cover the search window above (real cadence is ~4
     labelled emails/week, so 200 covers roughly a year even generously). */
  await env.TOKENS.put('gmail:oolio:processedIds', JSON.stringify(Array.from(processedSet).slice(-200)));

  if (!merged.length && !skipped.length) {
    return { checked: true, found: true, merged: false, reason: 'already processed' };
  }
  return {
    checked: true, found: true,
    merged: merged.length > 0,
    weeks: merged,
    skipped,
    subject: lastDebugRecord && lastDebugRecord.subject,
    filename: lastDebugRecord && lastDebugRecord.csvFilename
  };
}

/* GET /api/whatif?from=&to= - the "last 4 completed weeks" baseline for the
   What-If calculator (banksia-dashboard-spec.md #3.5). from/to is the true
   Mon-Sun window the client computes (4 full weeks); revenue is pulled on
   the same Tue-Mon-shifted window every other Xero pull in this file uses,
   for the same bank-feed-lag reason. Raw 4-week totals only - dashboard.html
   divides by 4 and derives every ratio (avg spend, COGS/wage/opex %), same
   "Worker supplies raw data" rule as P&L/Budget. */
async function apiWhatIf(env, url) {
  const adapter = ADAPTERS.accounting;
  if (!adapter || !adapter.configured) return json({ available: false, reason: 'not_configured' });
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (!from || !to || !WEEK_RE.test(from) || !WEEK_RE.test(to)) return json({ error: 'bad range' }, 400);

  const h = makeHelpers(env, 'accounting');
  let tenantId;
  try {
    tenantId = await xeroTenantId(env, h);
  } catch (err) {
    return json({ available: false, reason: 'not_connected', error: plainError(err.status || 401) });
  }

  const errors = {};
  let split = null;
  try {
    split = await fetchXeroPLSplit(h, tenantId, from, to);
  } catch (err) { errors.pl = plainError(err.status || 500); }

  let revenue = null;
  try {
    const revFrom = shiftIsoDate(from, 1), revTo = shiftIsoDate(to, 1);
    revenue = (await fetchXeroPLSplit(h, tenantId, revFrom, revTo)).revenue;
  } catch (err) { errors.revenue = plainError(err.status || 500); }

  /* Same fix as P&L's transaction count (see sumHistoryCoversInRange's own
     comment): read the exact figure History already has per week instead
     of a second, separately-sourced POS-webhook count - the two used to
     disagree for the same period, and What-If's Avg Spend baseline
     (Revenue / Transactions) would come out inflated whenever the old
     source undercounted. from/to here is already a real 4-week Mon-Sun
     window, so every week's weekEnding lines up cleanly inside it. */
  let transactions = null;
  try {
    transactions = await sumHistoryCoversInRange(env, from, to);
  } catch (err) { errors.transactions = plainError(err.status || 500); }

  await noteSync(env, 'accounting');
  return json({
    available: true,
    revenue,
    transactions,
    cogs: split ? (split.cogs.buckets.foh + split.cogs.buckets.boh + split.cogs.buckets.retail + split.cogs.buckets.uncategorised) : null,
    wages: split ? split.opex.wagesSuperExclOwner : null,
    opex: split ? split.opex.opexTotal : null,
    errors
  });
}

/* ============================================================================
   Everything below is the shell. You should rarely need to edit it.
============================================================================ */

class NotConfigured extends Error {
  constructor(source) { super('not configured: ' + source); this.source = source; }
}

const PLAIN_ERRORS = {
  401: 'This connection needs reconnecting. Click Reconnect and log in again.',
  403: 'This connection is missing a permission it needs. Your AI will sort out the access.',
  429: 'The tool is asking us to slow down. Wait a few minutes, then refresh.',
  500: 'The tool had a problem at its end. Try refresh in a little while.'
};
function plainError(status) {
  return PLAIN_ERRORS[status] || ('Something went wrong talking to this tool (code ' + status + '). Try refresh; if it persists, tell your AI.');
}

/* ---------------- Token store (KV) with refresh built in ---------------- */

async function getTokens(env, source) {
  const raw = await env.TOKENS.get('tokens:' + source);
  return raw ? JSON.parse(raw) : null;
}
async function saveTokens(env, source, tokens) {
  await env.TOKENS.put('tokens:' + source, JSON.stringify(tokens));
}
async function clearTokens(env, source) {
  await env.TOKENS.delete('tokens:' + source);
}
async function noteSync(env, source) {
  await env.TOKENS.put('lastSync:' + source, new Date().toISOString());
}
async function lastSync(env, source) {
  return await env.TOKENS.get('lastSync:' + source);
}

/* Build the POST to an OAuth token endpoint, honouring the adapter's client-auth
   method. tokenAuth:'basic' -> client id+secret in an HTTP Basic Authorization
   header, NOT in the body (Xero and most OpenID providers expect this); 'post'
   (or unset, for back-compat) -> client_id/client_secret in the form body. */
function tokenRequestInit(cfg, params, env) {
  const id = env[cfg.clientIdSecret] || '';
  const secret = env[cfg.clientSecretSecret] || '';
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams(params);
  if ((cfg.tokenAuth || 'post') === 'basic') {
    headers['Authorization'] = 'Basic ' + btoa(id + ':' + secret);
  } else {
    body.set('client_id', id);
    body.set('client_secret', secret);
  }
  return { method: 'POST', headers: headers, body: body.toString() };
}

/* Coalesces concurrent refresh attempts for the same source. Xero (and most
   OAuth providers that rotate refresh tokens) invalidates the old refresh
   token the instant it's used - so if two callers both see an expiring
   token and both fire a refresh with the SAME refresh_token, only one can
   succeed; the other gets rejected and (before this fix) would surface as a
   broken/incorrect period. This became reachable once apiMetrics started
   fetching cur/prev/yoy concurrently instead of one-at-a-time. */
const _refreshInFlight = new Map(); /* source -> Promise<accessToken> */

/* Returns a valid access token for an OAuth source, refreshing (and
   persisting the ROTATED refresh token) when needed. */
async function getValidAccessToken(env, source) {
  const adapter = ADAPTERS[source];
  const tokens = await getTokens(env, source);
  if (!tokens || !tokens.access_token) { const e = new Error('no tokens'); e.status = 401; throw e; }
  const skewMs = 60 * 1000;
  if (!tokens.expires_at || Date.now() < tokens.expires_at - skewMs) return tokens.access_token;

  /* Another request is already refreshing this source's token. Wait for it - but
     not forever: if THAT request was cancelled mid-refresh (page closed or
     switched while loading), its promise never settles and every later Xero
     call would hang, which Cloudflare reports instantly as "Worker threw
     exception" (the whole dashboard looks broken). After a while, abandon the
     stuck refresh and do it here. */
  if (_refreshInFlight.has(source)) {
    const stuckMs = typeof globalThis.XERO_STUCK_MS === 'number' ? globalThis.XERO_STUCK_MS : 10000;
    const existing = _refreshInFlight.get(source);
    const outcome = await Promise.race([
      existing.then((v) => ({ v }), (e) => ({ e })),
      new Promise((resolve) => setTimeout(() => resolve({ stuck: true }), stuckMs))
    ]);
    if (outcome.stuck) {
      if (_refreshInFlight.get(source) === existing) _refreshInFlight.delete(source);
    } else if ('e' in outcome) {
      throw outcome.e;
    } else {
      return outcome.v;
    }
  }

  const doRefresh = (async () => {
    /* Re-check under the "lock" - another concurrent caller may have already
       completed the refresh while we were waiting our turn. */
    const latest = await getTokens(env, source);
    if (latest && latest.access_token && latest.expires_at && Date.now() < latest.expires_at - skewMs) {
      return latest.access_token;
    }
    const cfg = adapter.oauth || {};
    if (!latest || !latest.refresh_token || !cfg.tokenUrl) { const e = new Error('cannot refresh'); e.status = 401; throw e; }
    const res = await fetch(cfg.tokenUrl, tokenRequestInit(cfg, {
      grant_type: 'refresh_token',
      refresh_token: latest.refresh_token
    }, env));
    if (!res.ok) {
      /* refresh failed: force a reconnect rather than silently serving stale data */
      const e = new Error('refresh failed'); e.status = 401; throw e;
    }
    const fresh = await res.json();
    const updated = {
      ...latest,
      access_token: fresh.access_token,
      /* CRITICAL: many providers (Xero!) rotate the refresh token - always keep the new one */
      refresh_token: fresh.refresh_token || latest.refresh_token,
      expires_at: Date.now() + ((fresh.expires_in || 1800) * 1000)
    };
    await saveTokens(env, source, updated);
    return updated.access_token;
  })();

  _refreshInFlight.set(source, doRefresh);
  try {
    return await doRefresh;
  } finally {
    if (_refreshInFlight.get(source) === doRefresh) _refreshInFlight.delete(source);
  }
}

/* Xero allows only about 5 requests in flight at once per organisation and
   rejects the rest with an immediate 429. The Dashboard fans out far past
   that (this period + previous + year-ago at two P&L calls each, then a
   12-month trend at two calls per month, all in parallel), and
   fetchSlot/fetchMonthly swallow any failure - so a single rejected call
   quietly turned a whole period's money figures into dashes while
   transactions (a different source) still showed. Every Xero request now
   passes through this gate (3 at a time, leaving headroom), and a 429 is
   retried after Xero's own Retry-After when that's short. */
const XERO_MAX_CONCURRENT = 3;
/* The gate is shared by every request the Worker handles. A request that is
   cancelled while it holds a place (the dashboard aborts its own in-flight
   loads whenever the period changes or the tab is closed) never runs its
   cleanup, so places leaked for good: after three leaks every later Xero call
   waited forever and Cloudflare answered each one, instantly, with "Worker
   threw exception" - Cash Split, Dashboard figures, P&L, History pulls and the
   Connections screen all looked broken while pages that don't touch Xero kept
   working. Now each place is timestamped and taken back after XERO_SLOT_TTL_MS,
   and a caller never waits longer than that. */
const _xeroGate = { holders: new Map(), waiting: [], seq: 0 };
function xeroSlotTtlMs() { return typeof globalThis.XERO_SLOT_TTL_MS === 'number' ? globalThis.XERO_SLOT_TTL_MS : 45000; }
async function withXeroSlot(fn) {
  const ttl = xeroSlotTtlMs();
  const giveUpAt = Date.now() + ttl;
  for (;;) {
    const now = Date.now();
    for (const [id, t] of _xeroGate.holders) if (now - t > ttl) _xeroGate.holders.delete(id);
    if (_xeroGate.holders.size < XERO_MAX_CONCURRENT || now >= giveUpAt) break;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(1000, Math.max(50, ttl / 4)));
      _xeroGate.waiting.push(() => { clearTimeout(timer); resolve(); });
    });
  }
  const id = ++_xeroGate.seq;
  _xeroGate.holders.set(id, Date.now());
  try { return await fn(); } finally {
    _xeroGate.holders.delete(id);
    const next = _xeroGate.waiting.shift();
    if (next) next();
  }
}

/* Helpers handed to every adapter call */
function makeHelpers(env, source) {
  return {
    getValidAccessToken: () => getValidAccessToken(env, source),
    getTokens: () => getTokens(env, source),
    saveTokens: (t) => saveTokens(env, source, t),
    noteSync: () => noteSync(env, source),
    saveIngestedRows: (rows) => saveIngestedRows(env, source, rows),
    readIngested: (from, to) => readIngested(env, source, from, to),
    monthlyIngested: (fromMonth, toMonth) => monthlyIngested(env, source, fromMonth, toMonth),
    /* fetch JSON with one automatic refresh-and-retry on 401 (OAuth sources) */
    fetchJson: async (url, init, opts) => {
      const useAuth = !opts || opts.auth !== false;
      const doFetch = async () => {
        const headers = new Headers((init && init.headers) || {});
        if (useAuth && ADAPTERS[source].auth === 'oauth') {
          headers.set('Authorization', 'Bearer ' + await getValidAccessToken(env, source));
        }
        return source === 'accounting'
          ? withXeroSlot(() => fetch(url, { ...(init || {}), headers }))
          : fetch(url, { ...(init || {}), headers });
      };
      let res = await doFetch();
      if (res.status === 429 && source === 'accounting') {
        for (let attempt = 0; attempt < 2 && res.status === 429; attempt++) {
          const ra = parseFloat(res.headers && res.headers.get ? res.headers.get('Retry-After') : '');
          const waitMs = isFinite(ra) ? ra * 1000 : 2000;
          if (waitMs > 10000) break;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          res = await doFetch();
        }
      }
      if (res.status === 401 && useAuth && ADAPTERS[source].auth === 'oauth') {
        const t = await getTokens(env, source);
        if (t) { t.expires_at = 0; await saveTokens(env, source, t); } /* force refresh */
        res = await doFetch();
      }
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const e = new Error('HTTP ' + res.status);
        e.status = res.status;
        e.body = bodyText;
        /* Xero reports which specific limit a 429 tripped via these
           headers (per-minute vs daily vs concurrent) - captured so any
           future rate-limit error is diagnosed from Xero's own answer,
           not guessed at from symptom timing. */
        if (res.status === 429 && res.headers && res.headers.get) {
          e.retryAfter = res.headers.get('Retry-After');
          e.rateLimitProblem = res.headers.get('X-Rate-Limit-Problem');
        }
        throw e;
      }
      return res.json();
    }
  };
}

/* ---------------- OAuth begin + callback (generic, per-source) ---------- */

function randomState() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------------- Owner login: one passcode + a signed session cookie ----
   The owner sets the dashboard password on the dashboard's own FIRST-RUN screen;
   it is stored PBKDF2-hashed in KV (sys:passcode_hash) - no Cloudflare Variables
   step. (env.DASHBOARD_PASSCODE still works as an override, e.g. when the
   one-click button collected it in its wizard.) The session-signing key is
   generated and stored in KV on first run (env.SESSION_SECRET overrides if set).
   Until a password exists the dashboard shows the SET-PASSWORD screen, never an
   open page; once set, the page and every data route require a valid session. */
const SESSION_TTL = 60 * 60 * 24 * 30;
/* A password exists if the owner set one (first-run -> KV) or the deploy provided
   one as an env override (the one-click button's wizard). */
async function passcodeSet(env) {
  if (env.DASHBOARD_PASSCODE) return true;
  if (env.TOKENS) return !!(await env.TOKENS.get('sys:passcode_hash'));
  return false;
}
/* PBKDF2-SHA256 of a passcode with a hex salt -> base64url (at-rest hashing). */
async function pbkdf2B64(passcode, saltHex) {
  const salt = Uint8Array.from((saltHex.match(/.{2}/g) || []).map((h) => parseInt(h, 16)));
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(passcode), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: salt, iterations: 100000, hash: 'SHA-256' }, km, 256);
  return b64url(bits);
}
let _sessionKeyCache = null;
async function getSessionKey(env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (_sessionKeyCache) return _sessionKeyCache;
  if (env.TOKENS) {
    let k = await env.TOKENS.get('sys:session_secret');
    if (!k) {
      const b = new Uint8Array(32);
      crypto.getRandomValues(b);
      k = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
      await env.TOKENS.put('sys:session_secret', k);
    }
    _sessionKeyCache = k;
    return k;
  }
  return env.DASHBOARD_PASSCODE || 'unset';
}
function b64url(buf) {
  return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmacB64(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}
async function shaB64(s) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function makeSession(env) {
  const payload = 'v1.' + Math.floor(Date.now() / 1000);
  return payload + '.' + await hmacB64(await getSessionKey(env), payload);
}
async function validSession(env, token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 0) return false;
  const payload = token.slice(0, i);
  if (!timingSafeEqual(token.slice(i + 1), await hmacB64(await getSessionKey(env), payload))) return false;
  const issued = parseInt(payload.split('.')[1], 10);
  return !!issued && (Date.now() / 1000 - issued) <= SESSION_TTL;
}
function getCookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}
async function isLoggedIn(request, env) {
  return await validSession(env, getCookie(request, 'vd_session'));
}
function htmlResponse(html) {
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
}
async function apiLogin(env, request) {
  if (!(await passcodeSet(env))) return json({ ok: false, error: 'no_passcode' }, 400);
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const passcode = String((body && body.passcode) || '');
  let okPass = false;
  if (env.DASHBOARD_PASSCODE) {
    okPass = timingSafeEqual(await shaB64(passcode), await shaB64(env.DASHBOARD_PASSCODE));
  } else if (env.TOKENS) {
    const stored = await env.TOKENS.get('sys:passcode_hash');
    if (stored) {
      const dot = stored.indexOf('.');
      okPass = timingSafeEqual(await pbkdf2B64(passcode, stored.slice(0, dot)), stored.slice(dot + 1));
    }
  }
  if (!okPass) return json({ ok: false }, 401);
  const token = await makeSession(env);
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': 'vd_session=' + encodeURIComponent(token) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + SESSION_TTL } });
}

/* First-run (or authenticated change): set the dashboard password. Allowed only
   when none is set yet, OR when the caller already holds a valid session - so a
   stranger can never overwrite an existing password. Stored PBKDF2-hashed in KV. */
async function apiSetup(env, request) {
  if (!env.TOKENS) return json({ ok: false, error: 'no_store' }, 400);
  if ((await passcodeSet(env)) && !(await isLoggedIn(request, env))) return json({ ok: false, error: 'exists' }, 403);
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false }, 400); }
  const passcode = String((body && body.passcode) || '');
  if (passcode.length < 6) return json({ ok: false, error: 'too_short' }, 400);
  const saltB = new Uint8Array(16); crypto.getRandomValues(saltB);
  const saltHex = Array.from(saltB).map((x) => x.toString(16).padStart(2, '0')).join('');
  await env.TOKENS.put('sys:passcode_hash', saltHex + '.' + (await pbkdf2B64(passcode, saltHex)));
  const token = await makeSession(env);
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': 'vd_session=' + encodeURIComponent(token) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + SESSION_TTL } });
}
function apiLogout() {
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': 'vd_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' } });
}
function loginPage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Khand:wght@600;700&family=DM+Sans:wght@300;400;500&display=swap" rel="stylesheet">'
    + '<style>'
    + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#FAF7F2;font-family:"DM Sans",sans-serif;color:#2A2420}'
    + '.box{width:90%;max-width:360px;background:#fffdf9;border:1px solid rgba(13,13,13,0.08);border-radius:16px;padding:2rem 1.75rem}'
    + 'h1{font-family:"Khand",sans-serif;font-size:30px;font-weight:700;color:#0D0D0D;margin:0 0 0.4rem}'
    + 'p{font-size:14px;color:#8C8075;margin:0 0 1.25rem;line-height:1.6}'
    + 'input{width:100%;font-family:"DM Sans",sans-serif;font-size:15px;padding:12px 14px;border:1px solid rgba(13,13,13,0.14);border-radius:10px;background:#fff;color:#2A2420;box-sizing:border-box}'
    + 'input:focus{outline:none;border-color:#F2A900}'
    + 'button{width:100%;margin-top:12px;padding:13px;font-size:15px;font-weight:500;font-family:"DM Sans",sans-serif;color:#0D0D0D;background:#F2A900;border:none;border-radius:10px;cursor:pointer}'
    + '.err{color:#C04B28;font-size:13px;margin-top:10px;min-height:16px}'
    + '</style></head><body>'
    + '<div class="box"><h1>Your dashboard</h1><p>Enter the password for this dashboard.</p>'
    + '<form id="f"><input id="p" type="password" autocomplete="current-password" placeholder="Password" autofocus>'
    + '<button type="submit">Sign in</button><div class="err" id="e"></div></form></div>'
    + '<script>'
    + 'var f=document.getElementById("f");'
    + 'f.onsubmit=function(ev){ev.preventDefault();var e=document.getElementById("e");e.textContent="";'
    + 'fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({passcode:document.getElementById("p").value})})'
    + '.then(function(r){if(r.ok){location.reload();}else{e.textContent="That password did not match. Try again.";}})'
    + '.catch(function(){e.textContent="Something went wrong. Try again.";});};'
    + '</script></body></html>';
}

function setupPage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Set your password</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Khand:wght@600;700&family=DM+Sans:wght@300;400;500&display=swap" rel="stylesheet">'
    + '<style>'
    + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#FAF7F2;font-family:"DM Sans",sans-serif;color:#2A2420}'
    + '.box{width:90%;max-width:360px;background:#fffdf9;border:1px solid rgba(13,13,13,0.08);border-radius:16px;padding:2rem 1.75rem}'
    + 'h1{font-family:"Khand",sans-serif;font-size:30px;font-weight:700;color:#0D0D0D;margin:0 0 0.4rem}'
    + 'p{font-size:14px;color:#8C8075;margin:0 0 1.25rem;line-height:1.6}'
    + 'input{width:100%;font-family:"DM Sans",sans-serif;font-size:15px;padding:12px 14px;border:1px solid rgba(13,13,13,0.14);border-radius:10px;background:#fff;color:#2A2420;box-sizing:border-box}'
    + 'input:focus{outline:none;border-color:#F2A900}'
    + 'button{width:100%;margin-top:12px;padding:13px;font-size:15px;font-weight:500;font-family:"DM Sans",sans-serif;color:#0D0D0D;background:#F2A900;border:none;border-radius:10px;cursor:pointer}'
    + '.err{color:#C04B28;font-size:13px;margin-top:10px;min-height:16px}'
    + '</style></head><body>'
    + '<div class="box"><h1>Set your password</h1><p>Choose a password for your dashboard. You\u2019ll type it each time you open it - pick something only you and your team know, at least 6 characters.</p>'
    + '<form id="f"><input id="p" type="password" autocomplete="new-password" placeholder="New password" autofocus>'
    + '<input id="p2" type="password" autocomplete="new-password" placeholder="Confirm password" style="margin-top:10px">'
    + '<button type="submit">Save and open my dashboard</button><div class="err" id="e"></div></form></div>'
    + '<script>'
    + 'var f=document.getElementById("f");'
    + 'f.onsubmit=function(ev){ev.preventDefault();var e=document.getElementById("e");e.textContent="";'
    + 'var p=document.getElementById("p").value,p2=document.getElementById("p2").value;'
    + 'if(p.length<6){e.textContent="Use at least 6 characters.";return;}'
    + 'if(p!==p2){e.textContent="The two passwords do not match.";return;}'
    + 'fetch("/api/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({passcode:p})})'
    + '.then(function(r){if(r.ok){location.reload();}else{e.textContent="Could not save that. Try again.";}})'
    + '.catch(function(){e.textContent="Something went wrong. Try again.";});};'
    + '</script></body></html>';
}

async function authStart(env, source, url) {
  const adapter = ADAPTERS[source];
  if (!adapter || adapter.auth !== 'oauth' || !adapter.oauth.authorizeUrl) {
    return new Response('This connection is not set up for browser authorisation yet.', { status: 404 });
  }
  const cfg = adapter.oauth;
  const state = randomState();
  await env.TOKENS.put('oauthstate:' + source, state, { expirationTtl: 600 });
  const redirectUri = url.origin + '/auth/' + source + '/callback';
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: env[cfg.clientIdSecret] || '',
    redirect_uri: redirectUri,
    scope: cfg.scopes || '',
    state,
    /* Provider-specific extras (e.g. Google's access_type=offline&
       prompt=consent, needed to guarantee a refresh_token comes back) -
       harmless no-op for adapters that don't set this. */
    ...(cfg.extraAuthParams || {})
  });
  return Response.redirect(cfg.authorizeUrl + '?' + p.toString(), 302);
}

async function authCallback(env, source, url) {
  const adapter = ADAPTERS[source];
  const cfg = (adapter && adapter.oauth) || {};
  const code = url.searchParams.get('code');
  const gotState = url.searchParams.get('state');
  const wantState = await env.TOKENS.get('oauthstate:' + source);
  if (!code || !gotState || gotState !== wantState) {
    return new Response('That authorisation didn\u2019t complete cleanly. Go back to the dashboard and click Reconnect to try again.', { status: 400 });
  }
  await env.TOKENS.delete('oauthstate:' + source);
  const redirectUri = url.origin + '/auth/' + source + '/callback';
  const res = await fetch(cfg.tokenUrl, tokenRequestInit(cfg, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri
  }, env));
  if (!res.ok) {
    return new Response('The connection couldn\u2019t be finished (the tool said no: ' + res.status + '). Your AI will check the app settings - the usual cause is a redirect address that doesn\u2019t match exactly.', { status: 502 });
  }
  const t = await res.json();
  await saveTokens(env, source, {
    access_token: t.access_token,
    refresh_token: t.refresh_token || null,
    token_type: t.token_type || 'Bearer',
    expires_at: Date.now() + ((t.expires_in || 1800) * 1000),
    obtained_at: new Date().toISOString()
  });
  /* After token storage, adapters' status() should resolve org name etc. */
  return Response.redirect(url.origin + '/', 302);
}

/* ---------------- No-API ingest: KV day-store + endpoint ---------------- */

/* Day rows live at data:<source>:<YYYY-MM-DD> as JSON objects of numeric
   fields. Same-day re-uploads/webhook-increments overwrite/adjust in place
   (idempotent; re-ingesting a corrected export is safe and expected).

   PERFORMANCE: the dashboard requests a 24-month trend on every page load
   (see dashboard.html's trendStart calc). Summing 24 months of individual
   day rows on every load - up to ~730 sequential KV reads - was the actual
   cause of "the dashboard is so slow", especially on Connections/first load.
   Fix: keep a running monthly aggregate at monthagg:<source>:<YYYY-MM>,
   updated by the same small delta whenever a day's numbers change (whether
   from a whole-day CSV overwrite or a single webhook increment). A 24-month
   trend then costs 24 fast KV reads instead of hundreds. */

async function getMonthAgg(env, source, monthKey) {
  const raw = await env.TOKENS.get('monthagg:' + source + ':' + monthKey);
  return raw ? JSON.parse(raw) : null;
}
async function putMonthAgg(env, source, monthKey, agg) {
  await env.TOKENS.put('monthagg:' + source + ':' + monthKey, JSON.stringify(agg));
}
/* Applies a small delta to a month's running aggregate. isNewDay marks the
   first time this date has ever had data, so the month's "has any data"
   flag (_days) is only incremented once per date, not once per write. */
async function adjustMonthAgg(env, source, date, isNewDay, fieldDeltas) {
  const monthKey = date.slice(0, 7);
  const agg = (await getMonthAgg(env, source, monthKey)) || { _days: 0 };
  if (isNewDay) agg._days = (agg._days || 0) + 1;
  for (const [k, v] of Object.entries(fieldDeltas)) {
    if (typeof v === 'number' && isFinite(v) && v !== 0) agg[k] = (agg[k] || 0) + v;
  }
  await putMonthAgg(env, source, monthKey, agg);
}

/* One-time (or safe-to-rerun) repair: rebuilds EVERY month's aggregate from
   the actual stored daily rows, by listing all data:<source>:* keys. Needed
   because monthagg only started being maintained going forward from when it
   was introduced - any day rows written before that deploy have no matching
   aggregate contribution until this runs. Safe to run anytime (e.g. after a
   bulk CSV upload) since it always recomputes from the real daily data
   rather than trusting whatever aggregate currently exists. */
async function backfillMonthAgg(env, source) {
  const prefix = 'data:' + source + ':';
  const totals = {}; /* monthKey -> { _days, ...fields } */
  let cursor;
  do {
    const listOpts = cursor ? { prefix, cursor } : { prefix };
    const page = await env.TOKENS.list(listOpts);
    const validKeys = page.keys
      .map((k) => ({ name: k.name, date: k.name.slice(prefix.length) }))
      .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k.date));
    /* Read every day's value in this page IN PARALLEL - reading them one at
       a time here was the actual reason the repair button used to hang. */
    const raws = await Promise.all(validKeys.map((k) => env.TOKENS.get(k.name)));
    validKeys.forEach((k, i) => {
      const raw = raws[i];
      if (!raw) return;
      let row;
      try { row = JSON.parse(raw); } catch (e) { return; }
      const monthKey = k.date.slice(0, 7);
      if (!totals[monthKey]) totals[monthKey] = { _days: 0 };
      totals[monthKey]._days++;
      for (const [f, v] of Object.entries(row)) {
        if (typeof v === 'number' && isFinite(v)) totals[monthKey][f] = (totals[monthKey][f] || 0) + v;
      }
    });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  const months = Object.keys(totals);
  await Promise.all(months.map((mo) => putMonthAgg(env, source, mo, totals[mo])));
  return { source, monthsRebuilt: months.length, months };
}


/* Whole-day overwrite (CSV upload path). Computes the delta against
   whatever was there before so the month aggregate stays correct even when
   a day is re-uploaded with corrected numbers. */
async function saveIngestedRows(env, source, rows) {
  if (!Array.isArray(rows)) return 0;
  let saved = 0;
  for (const r of rows) {
    if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) continue;
    const clean = {};
    for (const [k, v] of Object.entries(r)) {
      if (k !== 'date' && typeof v === 'number' && isFinite(v)) clean[k] = v;
    }
    if (Object.keys(clean).length === 0) continue;
    const key = 'data:' + source + ':' + r.date;
    const oldRaw = await env.TOKENS.get(key);
    const oldRow = oldRaw ? JSON.parse(oldRaw) : null;
    const isNewDay = !oldRow;
    const deltas = {};
    for (const f of new Set([...(oldRow ? Object.keys(oldRow) : []), ...Object.keys(clean)])) {
      const oldV = oldRow && typeof oldRow[f] === 'number' ? oldRow[f] : 0;
      const newV = typeof clean[f] === 'number' ? clean[f] : 0;
      if (newV !== oldV) deltas[f] = newV - oldV;
    }
    await env.TOKENS.put(key, JSON.stringify(clean));
    await adjustMonthAgg(env, source, r.date, isNewDay, deltas);
    saved++;
  }
  return saved;
}

/* Single-field increment (webhook path). */
async function incrementIngestedField(env, source, date, field, delta) {
  const key = 'data:' + source + ':' + date;
  const raw = await env.TOKENS.get(key);
  const isNewDay = !raw;
  const row = raw ? JSON.parse(raw) : {};
  row[field] = (typeof row[field] === 'number' ? row[field] : 0) + delta;
  await env.TOKENS.put(key, JSON.stringify(row));
  await adjustMonthAgg(env, source, date, isNewDay, { [field]: delta });
}

/* OOLIO's own weekly report count is the authority for finished weeks (owner
   instruction: "this shows the correct amount of finished, recorded
   transactions"). Returns the total and the set of days covered by every whole
   Mon-Sun week inside [from, to] whose History record holds a count that came
   from OOLIO's report (or was typed in). The POS feed's own running tally only
   fills the days that no such week covers (e.g. the week still in progress). */
async function oolioReportedWeeks(env, from, to) {
  const out = { total: 0, covered: new Set() };
  if (!env.TOKENS || !from || !to) return out;
  let d = from;
  while (new Date(d + 'T12:00:00Z').getUTCDay() !== 1) { d = shiftIsoDate(d, 1); if (d > to) return out; }
  const mondays = [];
  for (; shiftIsoDate(d, 6) <= to && mondays.length < 120; d = shiftIsoDate(d, 7)) mondays.push(d);
  const raws = await Promise.all(mondays.map((m) => env.TOKENS.get('history:week:' + m)));
  raws.forEach((raw, i) => {
    if (!raw) return;
    let rec; try { rec = JSON.parse(raw); } catch (e) { return; }
    if (typeof rec.covers !== 'number' || (rec.coversSource !== 'oolio-report' && rec.coversSource !== 'manual')) return;
    out.total += rec.covers;
    for (let k = 0; k < 7; k++) out.covered.add(shiftIsoDate(mondays[i], k));
  });
  return out;
}

function eachDate(from, to, cap) {
  const out = [];
  const d = new Date(from + 'T12:00:00Z');
  const end = new Date(to + 'T12:00:00Z');
  while (d.getTime() <= end.getTime() && out.length < (cap || 400)) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/* Sum stored day rows across a range. Used for single-period queries (This
   week, Last month, etc - typically <=31 days), so reads all days in the
   range IN PARALLEL rather than one at a time. Returns
   { sums, daysWithData, lastDate }. */
async function readIngested(env, source, from, to) {
  const dates = eachDate(from, to);
  const raws = await Promise.all(dates.map((date) => env.TOKENS.get('data:' + source + ':' + date)));
  const sums = {};
  let daysWithData = 0, lastDate = null;
  dates.forEach((date, i) => {
    const raw = raws[i];
    if (!raw) return;
    daysWithData++; lastDate = date;
    try {
      const row = JSON.parse(raw);
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'number' && isFinite(v)) sums[k] = (sums[k] || 0) + v;
      }
    } catch (e) { /* skip bad row */ }
  });
  return { sums, daysWithData, lastDate };
}

/* Trend queries (up to 24 months, see dashboard.html): reads the monthly
   aggregate directly - one fast KV read per month - instead of re-summing
   every day in every month on every dashboard load. */
async function monthlyIngested(env, source, fromMonth, toMonth) {
  const months = monthList(fromMonth, toMonth);
  const aggs = await Promise.all(months.map((mo) => getMonthAgg(env, source, mo)));
  const byMonth = aggs.map((agg) => {
    if (!agg || !agg._days) return null;
    const { _days, ...rest } = agg;
    return rest;
  });
  return { months, byMonth };
}


/* POST /api/ingest?source=pos|accounting|rostering
   Authorization: Bearer <INGEST_TOKEN>. Body: the exported file's text.
   The source's adapter.parseExport() turns it into day rows. */
async function apiIngest(env, request, url) {
  const source = url.searchParams.get('source');
  if (!['accounting', 'pos', 'rostering'].includes(source)) return json({ error: 'unknown source' }, 400);
  const auth = request.headers.get('Authorization') || '';
  if (!env.INGEST_TOKEN || auth !== 'Bearer ' + env.INGEST_TOKEN) {
    return json({ error: 'not authorised', plain: 'That upload code didn\u2019t match. Check it with your AI and try again.' }, 401);
  }
  const adapter = ADAPTERS[source];
  if (!adapter || typeof adapter.parseExport !== 'function') {
    return json({ error: 'no parser', plain: 'This source isn\u2019t set up for file uploads yet. Your AI adds that when this path is chosen.' }, 501);
  }
  const text = await request.text();
  if (text.length > 2000000) return json({ error: 'too big', plain: 'That file is too large. Export a shorter date range and try again.' }, 413);
  try {
    const rows = await adapter.parseExport(env, makeHelpers(env, source), {
      text, contentType: request.headers.get('Content-Type') || ''
    });
    const saved = await saveIngestedRows(env, source, rows);
    if (!saved) return json({ error: 'nothing parsed', plain: 'No usable rows were found in that file. Check it\u2019s the right report, or show it to your AI.' }, 422);
    await noteSync(env, source);
    return json({ ok: true, days: saved });
  } catch (e) {
    return json({ error: 'parse failed', plain: 'That file couldn\u2019t be read. Check it\u2019s the right report, or show it to your AI.' }, 422);
  }
}

/* ---------------- Metrics API ---------------- */

function parseRange(s) {
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(s);
  return m ? { from: m[1], to: m[2] } : null;
}
function parseMonthRange(s) {
  if (!s) return null;
  const m = /^(\d{4}-\d{2})_(\d{4}-\d{2})$/.exec(s);
  return m ? { fromMonth: m[1], toMonth: m[2] } : null;
}

async function sourceStatus(env, source) {
  const adapter = ADAPTERS[source];
  if (!adapter || !adapter.configured) return { configured: false };
  try {
    const h = makeHelpers(env, source);
    const st = await adapter.status(env, h);
    return {
      configured: true,
      ingest: typeof adapter.parseExport === 'function',
      connected: !!(st && st.connected),
      org: (st && st.org) || null,
      sandbox: !!(st && st.sandbox),
      lastSync: (st && st.lastSync) || (await lastSync(env, source)) || null,
      error: null
    };
  } catch (err) {
    return {
      configured: true,
      ingest: typeof adapter.parseExport === 'function',
      connected: false,
      org: null,
      sandbox: false,
      lastSync: (await lastSync(env, source)) || null,
      error: { code: err.status || 0, plain: plainError(err.status || 500) }
    };
  }
}

/* Xero's Revenue (bank-feed driven, so it lags a trading day) and its
   COGS/Wages/Overheads (accrual-dated bills/payroll, no lag) are queried on
   two DIFFERENT windows - see the accounting adapter's fetchRange/
   fetchMonthly, which handle this internally with two P&L calls. OOLIO/pos
   is always queried on the plain, unshifted trading-day range (it's the
   point of sale - there's no lag to correct for). So fetchSlot itself needs
   no per-source date adjustment; every adapter gets the same q.from/q.to. */
function shiftIsoDate(s, days) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

async function fetchSlot(env, q) {
  /* One period slot: pull each configured source; null where unavailable. */
  const out = {};
  for (const source of ['accounting', 'pos', 'rostering']) {
    const adapter = ADAPTERS[source];
    if (!adapter || !adapter.configured) { out[source] = null; continue; }
    try {
      const h = makeHelpers(env, source);
      out[source] = await adapter.fetchRange(env, h, q);
      await noteSync(env, source);
    } catch (err) {
      out[source] = null; /* per-source failure never breaks the whole payload */
      /* ...but the REASON used to be thrown away, so a Xero failure just
         showed as dashes with no way to tell a rate limit from an expired
         connection. Kept alongside the data; the Dashboard shows it. */
      out._errors = out._errors || {};
      out._errors[source] = plainError(err.status || 500);
    }
  }
  return out;
}

const METRICS_CACHE_TTL = 120; /* seconds: brief cache for live provider data */

async function apiMetrics(env, url) {
  const cur = parseRange(url.searchParams.get('cur'));
  if (!cur) return json({ error: 'bad cur range' }, 400);
  const prev = parseRange(url.searchParams.get('prev'));
  const yoy = parseRange(url.searchParams.get('yoy'));
  const trend = parseMonthRange(url.searchParams.get('trend'));
  const tz = url.searchParams.get('tz') || 'Australia/Sydney';
  const rollover = Math.max(0, Math.min(6, parseInt(url.searchParams.get('rollover') || '0', 10) || 0));

  const base = { tz, rollover };
  const [sAcc, sPos, sRos] = await Promise.all([
    sourceStatus(env, 'accounting'),
    sourceStatus(env, 'pos'),
    sourceStatus(env, 'rostering')
  ]);

  /* The provider calls (periods + trend) are the expensive part and the only
     thing that brushes provider rate limits on quick reopens/refreshes. Cache
     them briefly in KV, keyed by the requested ranges; source status stays live.
     generatedAt is stored with the data so the dashboard's "last synced" reflects
     the real fetch time even when served from cache. ?refresh=1 forces fresh. */
  const cacheKey = 'metricscache:' + [
    url.searchParams.get('cur') || '', url.searchParams.get('prev') || '',
    url.searchParams.get('yoy') || '', url.searchParams.get('trend') || '',
    tz, rollover
  ].join('|');
  const force = url.searchParams.get('refresh') === '1';
  let data = null;
  if (!force && env.TOKENS) {
    const cached = await env.TOKENS.get(cacheKey);
    if (cached) { try { data = JSON.parse(cached); } catch (e) { data = null; } }
  }
  if (!data) {
    const periods = {};
    /* These three were previously awaited one after another - each one doing
       a live Xero call plus KV reads - which serialised their latency. They
       don't depend on each other, so run them concurrently. */
    const [curOut, prevOut, yoyOut] = await Promise.all([
      fetchSlot(env, { ...base, ...cur }),
      prev ? fetchSlot(env, { ...base, ...prev }) : Promise.resolve(null),
      yoy ? fetchSlot(env, { ...base, ...yoy }) : Promise.resolve(null)
    ]);
    periods.cur = curOut;
    periods.prev = prevOut;
    periods.yoy = yoyOut;

    let trendOut = null;
    if (trend) {
      trendOut = { months: monthList(trend.fromMonth, trend.toMonth) };
      for (const source of ['accounting', 'pos']) {
        const adapter = ADAPTERS[source];
        if (!adapter || !adapter.configured) { trendOut[source] = null; continue; }
        try {
          const h = makeHelpers(env, source);
          const series = await adapter.fetchMonthly(env, h, { ...base, ...trend });
          trendOut[source] = alignSeries(trendOut.months, series);
        } catch (err) { trendOut[source] = null; }
      }
    }
    data = { generatedAt: new Date().toISOString(), periods: periods, trend: trendOut };
    /* A result with a failed source is never cached - otherwise one
       rejected Xero call stayed visible for the full cache window even
       after the owner pressed refresh moments later. */
    const hadFailure = [curOut, prevOut, yoyOut].some((s) => s && s._errors);
    if (env.TOKENS && !hadFailure) {
      try { await env.TOKENS.put(cacheKey, JSON.stringify(data), { expirationTtl: METRICS_CACHE_TTL }); } catch (e) {}
    }
  }

  return json({
    generatedAt: data.generatedAt,
    protected: true,
    sources: { accounting: sAcc, pos: sPos, rostering: sRos },
    periods: data.periods,
    trend: data.trend
  });
}

function monthList(fromMonth, toMonth) {
  const out = [];
  let [y, m] = fromMonth.split('-').map(Number);
  const [ey, em] = toMonth.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(y + '-' + String(m).padStart(2, '0'));
    m++; if (m > 12) { m = 1; y++; }
    if (out.length > 60) break;
  }
  return out;
}
/* Adapters return {months:[...], <field>:[...]} - align onto the requested grid. */
function alignSeries(months, series) {
  if (!series || !Array.isArray(series.months)) return null;
  const idx = {};
  series.months.forEach((mo, i) => { idx[mo] = i; });
  const out = {};
  Object.keys(series).forEach((k) => {
    if (k === 'months') return;
    out[k] = months.map((mo) => (mo in idx && series[k] ? (series[k][idx[mo]] ?? null) : null));
  });
  return out;
}

/* ---------------- Router ---------------- */

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

const workerHandlers = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/favicon.ico') return new Response(null, { status: 204 });
    if (path === '/api/login' && request.method === 'POST') return apiLogin(env, request);
    if (path === '/api/setup' && request.method === 'POST') return apiSetup(env, request);
    if (path === '/api/logout' && request.method === 'POST') return apiLogout();
    if (path === '/api/ingest' && request.method === 'POST') return apiIngest(env, request, url);
    if (path === '/api/webhook/oolio' && request.method === 'POST') return apiWebhookOolio(env, request);

    const loggedIn = await isLoggedIn(request, env);

    if (path === '/' || path === '/index.html') {
      if (loggedIn) return htmlResponse(dashboardHtml);
      return htmlResponse((await passcodeSet(env)) ? loginPage() : setupPage());
    }
    if (path === '/api/metrics' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiMetrics(env, url);
    }
    if (path === '/api/cashsplit' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiCashSplit(env, url);
    }
    if (path === '/api/pl' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiPL(env, url);
    }
    if (path === '/api/ownerinput' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputGet(env, url);
    }
    if (path === '/api/ownerinput/entry' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputEntry(env, request);
    }
    if (path === '/api/ownerinput/staffhours' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputStaffHours(env, request);
    }
    if (path === '/api/ownerinput/notes' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputNotes(env, request);
    }
    if (path === '/api/breakeven/run' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiBreakevenRun(env, request);
    }
    if (path === '/api/breakeven/runs' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiBreakevenRuns(env);
    }
    if (path === '/api/settings' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiSettingsGet(env);
    }
    if (path === '/api/settings' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiSettingsPost(env, request);
    }
    if (path === '/api/history/manual-revenue' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiHistoryManualRevenue(env, request);
    }
    if (path === '/api/ownerinput/owner' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputAddOwner(env, request);
    }
    /* TEMPORARY, ONE-TIME - see apiOwnerInputBackfillHistory's comment.
       Remove once run once. */
    if (path === '/api/ownerinput/backfill-history' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerInputBackfillHistory(env);
    }
    if (path === '/api/ownerwages' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiOwnerWages(env, url);
    }
    if (path === '/api/budget' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiBudget(env, url);
    }
    if (path === '/api/whatif' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiWhatIf(env, url);
    }
    if (path === '/api/history' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiHistoryGet(env, url);
    }
    if (path === '/api/history/import' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiHistoryImport(env, request);
    }
    if (path === '/api/history/recompute-live' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiHistoryRecomputeLive(env);
    }
    if (path === '/api/history/pull-week' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return apiHistoryPullWeek(env, request);
    }
    /* TEMPORARY - see the email() handler's own comment. Lets the real
       OOLIO Revenue Performance Report email be inspected once one has
       landed, so the real parser can be built against real columns
       instead of guessed ones. Remove once that parser exists. */
    if (path === '/api/debug/oolio-email' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      const raw = await env.TOKENS.get('debug:oolio-email:latest');
      return json(raw ? JSON.parse(raw) : { found: false });
    }
    /* Companion to the above: full raw detail (including extracted PDF
       text) for every email a check found but could NOT merge, from the
       most recent run - unlike debug:oolio-email:latest (only the last
       candidate processed, which a later success can overwrite), every
       skip's own record survives here regardless of processing order. */
    if (path === '/api/debug/payruns' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      try {
        const h = makeHelpers(env, 'accounting');
        const tenantId = await xeroTenantId(env, h);
        const runs = await fetchXeroPayRuns(h, tenantId);
        runs.sort((a, b) => ((a.paymentDate || '') < (b.paymentDate || '') ? 1 : -1));
        return json({ count: runs.length, picked: pickCurrentPayRun(runs), latest: runs.slice(0, 6) });
      } catch (err) {
        return json({ error: String((err && err.message) || err), status: err && err.status, body: err && err.body ? String(err.body).slice(0, 400) : null }, 200);
      }
    }
    if (path === '/api/debug/oolio-email-skipped' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      const raw = await env.TOKENS.get('debug:oolio-email:skipped');
      return json({ skipped: raw ? JSON.parse(raw) : [] });
    }
    /* Manual trigger for testing - the real check runs on the cron
       schedule (scheduled() below), this just lets it be fired on demand
       right after connecting Gmail rather than waiting for the next
       scheduled run. */
    if (path === '/api/gmail/check' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      try {
        const result = await fetchGmailOolioReport(env, makeHelpers(env, 'gmail'), true);
        return json(result);
      } catch (err) {
        return json({ checked: false, error: plainError(err.status || 500) }, 200);
      }
    }
    if (path === '/api/gmail/status' && request.method === 'GET') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      return json(await ADAPTERS.gmail.status(env, makeHelpers(env, 'gmail')));
    }
    const authRoute = /^\/auth\/(accounting|pos|rostering|gmail)\/(start|callback)$/.exec(path);
    if (authRoute && request.method === 'GET') {
      if (!loggedIn) return Response.redirect(url.origin + '/', 302);
      return authRoute[2] === 'start' ? authStart(env, authRoute[1], url) : authCallback(env, authRoute[1], url);
    }
    if (path === '/api/disconnect' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      const source = url.searchParams.get('source');
      if (['accounting', 'pos', 'rostering', 'gmail'].includes(source)) {
        await clearTokens(env, source);
        return json({ ok: true });
      }
      return json({ error: 'unknown source' }, 400);
    }
    if (path === '/api/backfill-monthagg' && request.method === 'POST') {
      if (!loggedIn) return json({ error: 'auth' }, 401);
      const source = url.searchParams.get('source') || 'pos';
      if (!['accounting', 'pos', 'rostering'].includes(source)) return json({ error: 'unknown source' }, 400);
      try {
        const result = await backfillMonthAgg(env, source);
        return json({ ok: true, ...result });
      } catch (e) {
        /* Surface the real reason instead of letting an uncaught exception
           turn into a generic Cloudflare error page that breaks the
           frontend's JSON parsing and shows a useless "check your
           connection" message. */
        return json({ ok: false, error: 'backfill failed', message: String((e && e.message) || e) }, 500);
      }
    }
    return new Response('Not found', { status: 404 });
  },

  /* Cron rung: uncomment [triggers] in wrangler.toml and give any adapter a
     scheduledPull() to fetch its tool's own export on a schedule. */
  async scheduled(event, env, ctx) {
    for (const source of ['accounting', 'pos', 'rostering']) {
      const a = ADAPTERS[source];
      if (a && typeof a.scheduledPull === 'function') {
        try {
          await a.scheduledPull(env, makeHelpers(env, source));
          await noteSync(env, source);
        } catch (e) {
          console.log('scheduledPull failed for ' + source + ': ' + (e && e.message));
        }
      }
    }
    /* Only runs once Gmail is actually connected (Connections screen) -
       a missing/expired token just logs and skips, same as any other
       adapter's scheduledPull failing. */
    try {
      const tokens = await getTokens(env, 'gmail');
      if (tokens && tokens.access_token) {
        const result = await fetchGmailOolioReport(env, makeHelpers(env, 'gmail'));
        console.log('gmail OOLIO poll: ' + JSON.stringify(result));
      }
    } catch (e) {
      console.log('gmail OOLIO poll failed: ' + (e && e.message));
    }
    /* Pay runs post on the Wednesday (Thursday after a Monday holiday),
       after the Monday Run the Numbers - so fill in any recent week's
       wages that are still blank, automatically. */
    try {
      const adapter = ADAPTERS.accounting;
      if (adapter && adapter.configured) await backfillRecentHistoryWages(env);
    } catch (e) {
      console.log('history wages top-up failed: ' + (e && e.message));
    }
  },

  /* Email rung (Path B): the tool's own report scheduler emails its export;
     the owner's domain on their Cloudflare routes that address here (Email
     Routing -> this Worker).

     CAPTURE-FIRST, not parse-first: this is wired for OOLIO's Revenue
     Performance Report (the "by Category" export - see the History tab's
     revenue-by-channel work), but that report's real CSV column layout
     has never been seen, and guessing it is exactly the mistake that
     shipped the Budget tab broken three times. So for now this just
     stashes the latest email's CSV attachment (and enough metadata to
     tell it apart from a stray/wrong email) at debug:oolio-email:latest,
     readable via GET /api/debug/oolio-email. Once a real one has landed
     and its columns are confirmed, replace this with real parsing
     (adapter.parseExport-style) that turns it into weekly category
     totals and folds them into history:week: records. */
  async email(message, env, ctx) {
    try {
      const parsed = await PostalMime.parse(message.raw, { attachmentEncoding: 'utf8' });
      const attachments = parsed.attachments || [];
      const csvAttachment = attachments.find((a) => /\.csv$/i.test(a.filename || '') || (a.mimeType || '').includes('csv'));
      const record = {
        from: message.from,
        to: message.to,
        subject: parsed.subject || null,
        receivedAt: new Date().toISOString(),
        attachmentNames: attachments.map((a) => a.filename),
        csvFilename: csvAttachment ? csvAttachment.filename : null,
        csvText: csvAttachment ? String(csvAttachment.content) : null
      };
      await env.TOKENS.put('debug:oolio-email:latest', JSON.stringify(record));
      console.log('email captured from ' + message.from + ' subject="' + record.subject + '" csv=' + (csvAttachment ? csvAttachment.filename : 'none'));
    } catch (err) {
      await env.TOKENS.put('debug:oolio-email:latest', JSON.stringify({ error: String((err && err.message) || err), receivedAt: new Date().toISOString() }));
      console.log('email parse failed: ' + ((err && err.message) || err));
    }
  }
};
/* Safety net around every request. An exception that escaped a handler used to
   reach Cloudflare as its generic "Worker threw exception" page - an HTML 500
   that says nothing, makes every screen of the dashboard look "broken" (the
   Connections screen reads its statuses from /api/metrics) and gave no way to
   see what went wrong. Now the error is returned as JSON with its message, so
   the dashboard can show it. */
export default {
  async fetch(request, env, ctx) {
    try {
      return await workerHandlers.fetch(request, env, ctx);
    } catch (err) {
      const message = String((err && err.message) || err).slice(0, 300);
      console.log('unhandled error on ' + new URL(request.url).pathname + ': ' + message);
      return new Response(JSON.stringify({ error: 'server_error', message, name: (err && err.name) || null, status: (err && err.status) || null }), {
        status: 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }
  },
  scheduled: (event, env, ctx) => workerHandlers.scheduled(event, env, ctx),
  email: (message, env, ctx) => workerHandlers.email(message, env, ctx)
};
// EOF worker.js
