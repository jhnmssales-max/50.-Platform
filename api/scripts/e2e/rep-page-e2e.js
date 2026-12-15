#!/usr/bin/env node
// Drives the Reps admin page (fifty-reps.html) in headless Chromium against the
// real API (src/server.js as a child process), a real Postgres database built
// from every migration, and the Supabase Auth stand-in — signing in as the
// 50. admin, as the helper (50. staff), and as a dealer's own admin.
//
//   node scripts/e2e/rep-page-e2e.js [--headed]
//
// Same scratch Postgres as the other e2e scripts (E2E_PG_ADMIN_URL). The page
// file in the repo is never modified: the local server swaps its three
// deployment constants for the local API / auth addresses on the way out.
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Client } = require('pg');
const express = require('express');
const { createAuthStandIn, SERVICE_ROLE_KEY } = require('./auth-stand-in');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const API_DIR = path.join(REPO_ROOT, 'api');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'supabase', 'migrations');
const ACTIVATION_MIGRATION = '20261001000000_activation_gate_and_referral_fee.sql';
const PG_ADMIN_URL = process.env.E2E_PG_ADMIN_URL || 'postgresql://postgres@127.0.0.1:54329/postgres';
const DB = `fifty_repspage_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
const PORTS = { api: 3101, auth: 9995, page: 8089, postmark: 12114 };
const API_ORIGIN = `http://127.0.0.1:${PORTS.api}`;
const AUTH_BASE = `http://127.0.0.1:${PORTS.auth}`;
const PAGE = `http://127.0.0.1:${PORTS.page}/reps`;
const headed = process.argv.includes('--headed');

const { PNG } = require('pngjs');

// A logo with two known colours in it, so what the brand guess returns can be
// checked against what went in.
function makeLogoPng(top, bottom) {
  const png = new PNG({ width: 80, height: 80 });
  for (let y = 0; y < 80; y += 1) {
    for (let x = 0; x < 80; x += 1) {
      const i = (y * 80 + x) << 2;
      const c = y < 50 ? top : y < 70 ? bottom : null;
      png.data[i] = c ? c[0] : 0;
      png.data[i + 1] = c ? c[1] : 0;
      png.data[i + 2] = c ? c[2] : 0;
      png.data[i + 3] = c ? 255 : 0;
    }
  }
  return PNG.sync.write(png);
}

const results = [];
let currentSection = '';
function section(name) { currentSection = name; console.log(`\n=== ${name}`); }
async function check(title, fn) {
  try {
    const evidence = await fn();
    results.push({ section: currentSection, title, pass: true });
    console.log(`  PASS  ${title}${evidence ? `\n        ${evidence}` : ''}`);
  } catch (err) {
    results.push({ section: currentSection, title, pass: false });
    console.log(`  FAIL  ${title}\n        ${err.message.split('\n').slice(0, 6).join('\n        ')}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m); }

const dbUrl = (name) => { const u = new URL(PG_ADMIN_URL); u.pathname = `/${name}`; return u.toString(); };
const PASSWORD = 'e2e-password-1';
const USERS = {
  admin: { id: 'c0000000-0000-4000-8000-000000000001', email: 'joseph@fifty.test', name: 'Joseph', role: 'admin', tenant: '50-platform' },
  helper: { id: 'c0000000-0000-4000-8000-000000000002', email: 'helper@fifty.test', name: 'Helper', role: 'staff', tenant: '50-platform' },
  dealer: { id: 'c0000000-0000-4000-8000-000000000003', email: 'owner@dealer-a.test', name: 'Dealer Owner', role: 'admin', tenant: 'dealer-a' },
};

async function main() {
  // The stand-in writes each new account into auth.users the way Supabase
  // does, so the API's own users insert has the row its foreign key needs.
  let recordAuthUser = async () => {};
  const auth = createAuthStandIn({ onUserCreated: (u) => recordAuthUser(u) });
  const authServer = auth.app.listen(PORTS.auth, '127.0.0.1');

  // Postmark stand-in — the invite email has to go somewhere.
  const sentMail = [];
  const mailApp = express();
  mailApp.use(express.json());
  mailApp.post('/email', (req, res) => { sentMail.push(req.body); res.json({ ErrorCode: 0, MessageID: `m-${sentMail.length}` }); });
  const mailServer = mailApp.listen(PORTS.postmark, '127.0.0.1');

  // Supabase Storage, and a pretend prospect's website to read a brand off.
  const objects = new Map();
  const buckets = new Set();
  const storeApp = express();
  storeApp.post('/storage/v1/bucket', express.json(), (req, res) => {
    if (buckets.has(req.body.id)) return res.status(409).json({ message: 'Bucket already exists' });
    buckets.add(req.body.id);
    res.json({ name: req.body.id });
  });
  storeApp.post('/storage/v1/object/:bucket/*', express.raw({ type: () => true, limit: '8mb' }), (req, res) => {
    objects.set(`${req.params.bucket}/${req.params[0]}`, { bytes: req.body, contentType: req.headers['content-type'] });
    res.json({ Key: 'ok' });
  });
  storeApp.delete('/storage/v1/object/:bucket/*', (req, res) => {
    objects.delete(`${req.params.bucket}/${req.params[0]}`);
    res.json({ message: 'deleted' });
  });
  storeApp.get('/storage/v1/object/public/:bucket/*', (req, res) => {
    const o = objects.get(`${req.params.bucket}/${req.params[0]}`);
    if (!o) return res.status(404).end();
    res.set('Access-Control-Allow-Origin', '*').type(o.contentType).send(o.bytes);
  });
  storeApp.get('/prospect-site', (req, res) => res.type('html').send(
    '<!doctype html><html><head><title>Hill Country Barns</title><meta name="theme-color" content="#2E5E3A">' +
    '</head><body><img src="/logo.png" class="logo"><div style="background-color:#C47A2B">x</div>' +
    '<div style="background-color:#C47A2B">y</div></body></html>'
  ));
  // Both live behind the auth stand-in's port, which the API already treats
  // as its Supabase: one origin, as in production.
  auth.app.use(storeApp);

  const admin = new Client({ connectionString: PG_ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`);
  await admin.query(`create database ${DB}`);
  await admin.end();
  const db = new Client({ connectionString: dbUrl(DB) });
  await db.connect();
  const sql = async (t, p) => (await db.query(t, p)).rows;
  recordAuthUser = (u) => db.query('insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing', [u.id, u.email]);
  // `db` connects as the database owner, which is not an authenticated session:
  // is_platform_admin() reads auth.uid(), so a security-definer function called
  // through `sql` refuses every time. This runs one as a given signed-in user,
  // the way src/db.js's withUserTransaction does for a real request.
  async function sqlAs(user, text, params) {
    const c = new Client({ connectionString: dbUrl(DB) });
    await c.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.id })]);
      await c.query('set local role authenticated');
      const { rows } = await c.query(text, params);
      await c.query('commit');
      return rows;
    } catch (err) {
      await c.query('rollback').catch(() => {});
      throw err;
    } finally {
      await c.end().catch(() => {});
    }
  }

  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await db.query(fs.readFileSync(path.join(__dirname, 'supabase-stand-in.sql'), 'utf8'));
  for (const f of files) if (f < ACTIVATION_MIGRATION) await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  await db.query(`insert into tenants (slug, name) values ('good-steward-structures','Good Steward Structures'),('north-mountain-structures','North Mountain Structures'),('50-platform','50.')`);
  for (const f of files.filter((x) => x >= ACTIVATION_MIGRATION)) await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));

  const tenants = {};
  for (const r of await sql('select id, slug, name from tenants')) tenants[r.slug] = r;
  for (const [slug, name, paid] of [['dealer-a', 'Dealer A Roofing', '2026-08-01T15:00:00Z'], ['dealer-b', 'Dealer B Fencing', null]]) {
    const [t] = await sql(`insert into tenants (slug, name, billing_status, activation_paid_at, activation_livemode) values ($1,$2,'active',$3,$4) returning id, slug, name`, [slug, name, paid, paid ? true : null]);
    tenants[slug] = t;
  }
  for (const u of Object.values(USERS)) {
    await sql('insert into auth.users (id, email) values ($1,$2)', [u.id, u.email]);
    await sql('insert into users (id, tenant_id, email, name, role) values ($1,$2,$3,$4,$5)', [u.id, tenants[u.tenant].id, u.email, u.name, u.role]);
    auth.addUser({ id: u.id, email: u.email, password: PASSWORD });
  }

  // A request as a given signed-in user, for checking what the API refuses.
  // Separate from the browser: a refusal the page never offers still has to be
  // refused when it is asked for directly.
  async function apiAs(user, path, init = {}) {
    const t = await fetch(`${AUTH_BASE}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: PASSWORD }),
    });
    const { access_token } = await t.json();
    const res = await fetch(`${API_ORIGIN}/api${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}`, ...(init.headers || {}) },
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  const apiLines = [];
  const apiChild = spawn(process.execPath, ['src/server.js'], {
    cwd: API_DIR,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      DATABASE_URL: dbUrl(DB), SUPABASE_URL: AUTH_BASE, SUPABASE_JWKS_URL: '', PORT: String(PORTS.api),
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
      BRAND_LOOKUP_ALLOW_LOCAL: '1',
      POSTMARK_SERVER_TOKEN: 'postmark-test-token', POSTMARK_API_BASE: `http://127.0.0.1:${PORTS.postmark}`,
      EMAIL_FROM_ADDRESS: 'notifications@referwith50.test', BILLING_SUPPORT_EMAIL: 'joseph@referwith50.test',
      FRONTEND_BASE_URL: `http://127.0.0.1:${PORTS.page}`, TENANT_CREDENTIALS_ENCRYPTION_KEY: 'e2e-only-passphrase',
      STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_API_BASE: '', STRIPE_STAND_IN_URL: '',
      RENEWAL_SCHEDULER: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const onData = (buf) => { for (const l of buf.toString().split('\n').filter(Boolean)) { apiLines.push(l); if (l.includes('listening on')) resolve(); } };
    apiChild.stdout.on('data', onData); apiChild.stderr.on('data', onData);
    apiChild.on('exit', (c) => reject(new Error(`API exited ${c}:\n${apiLines.join('\n')}`)));
    setTimeout(() => reject(new Error('API did not start')), 15000);
  });

  // Static server for the page, constants pointed at the local servers.
  const pageApp = express();
  pageApp.get(['/reps', '/fifty-reps.html'], (req, res) => {
    let html = fs.readFileSync(path.join(REPO_ROOT, 'fifty-reps.html'), 'utf8');
    const before = html;
    html = html.replace(/const API_BASE = "[^"]*";/, `const API_BASE = "${API_ORIGIN}/api";`)
               .replace(/const SUPABASE_URL = "[^"]*";/, `const SUPABASE_URL = "${AUTH_BASE}";`);
    if (html === before) return res.status(500).send('could not point the page at the local servers');
    res.type('html').send(html);
  });
  pageApp.use('/assets', express.static(path.join(REPO_ROOT, 'assets')));
  const pageServer = pageApp.listen(PORTS.page, '127.0.0.1');

  process.env.DATABASE_URL = dbUrl(DB);
  const { runRepEarningsCycle } = require('../../src/workers/repEarnings');

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: !headed });
  const consoleErrors = [];

  async function newPage(label) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => consoleErrors.push(`${label}: pageerror ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|fonts\.g/.test(m.text())) consoleErrors.push(`${label}: ${m.text()}`); });
    page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'refunded in Stripe' : undefined));
    // Google Fonts is not reachable from here and not needed.
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    return page;
  }
  // Wording, Files, Follow up and Delete moved off the lead row behind a
  // "More" button, because seven buttons covered the Email, Date and Status
  // columns even on a full-width screen. Reaching one is now two steps, so
  // these do both: open More, then act on (or count) the action inside it.
  // Won leads are hidden on the Leads tab now -- they are companies, and they
  // live on the Companies tab. Checks that need one open the same toggle a
  // person would.
  async function revealWonLeads(pg) {
    // Deliberately no element handle. Holding one across a re-render leaves
    // it pointing at a node the page has already replaced, and the click
    // then fails with "not attached to the DOM" -- which is exactly what
    // happened. Clicking by selector re-resolves at click time.
    const text = await pg.textContent('#toggleWon').catch(() => null);
    if (text === null) return false;
    if (/Hide won/.test(text)) return true;
    await pg.click('#toggleWon');
    await pg.waitForFunction(() => {
      const b = document.getElementById('toggleWon');
      return b && /Hide won/.test(b.textContent);
    }, { timeout: 8000 });
    return true;
  }

  async function leadAction(pg, row, action) {
    await row.locator('[data-leadmore]').click();
    await pg.waitForSelector('#dlg [data-more]', { timeout: 6000 });
    await pg.click(`#dlg [data-more=${action}]`);
  }
  async function leadActionCount(pg, row, action) {
    await row.locator('[data-leadmore]').click();
    await pg.waitForSelector('#dlg [data-more]', { timeout: 6000 });
    const n = await pg.locator(`#dlg [data-more=${action}]`).count();
    await pg.click('#cancelDlg');
    await pg.waitForSelector('#dlg [data-more]', { state: 'detached', timeout: 6000 }).catch(() => {});
    return n;
  }

  async function signIn(page, u, { expectApp = true } = {}) {
    await page.goto(PAGE);
    await page.fill('#email', u.email);
    await page.fill('#password', PASSWORD);
    await page.click('#loginBtn');
    if (!expectApp) return;
    await page.waitForSelector('#app:not(.hide) nav.tabs button', { timeout: 8000 });
    // Signing in draws the first tab, which fetches and then redraws it. Let
    // that finish: a check that starts typing into a form the page is about
    // to replace is testing the race, not the feature.
    await page.waitForLoadState('networkidle').catch(() => {});
  }
  const tabNames = (page) => page.$$eval('#tabs button', (bs) => bs.map((b) => b.textContent));
  // The add-a-lead panel starts open only while there are no leads, so set it
  // open rather than clicking the summary, which toggles whichever way it was.
  // Open the add-a-lead panel and fill it, as one step that survives the tab
  // redrawing underneath it. The page restores what was typed across a
  // redraw, but a redraw already in flight when the panel is opened restores
  // the state it captured BEFORE that — so this checks the values actually
  // stuck, and starts over if they did not.
  async function addLead(page, fields) {
    await page.waitForSelector('#tab-leads details');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await page.evaluate(() => {
        const d = document.querySelector('#tab-leads details');
        if (d) d.open = true;
      });
      const visible = await page.waitForSelector('#leadForm [name=company_name]', { state: 'visible', timeout: 4000 }).catch(() => null);
      if (!visible) continue;
      for (const [name, value] of Object.entries(fields)) {
        const el = await page.$(`#leadForm [name="${name}"]`);
        if (!el) break;
        if (await el.evaluate((n) => n.tagName) === 'SELECT') await el.selectOption({ label: value }).catch(() => {});
        else await el.fill(String(value)).catch(() => {});
      }
      await page.waitForTimeout(150);
      const stuck = await page.evaluate((f) => {
        const form = document.getElementById('leadForm');
        if (!form || !form.offsetParent) return false;
        return Object.keys(f).every((name) => {
          const el = form.querySelector(`[name="${name}"]`);
          return el && String(el.value || '').length > 0;
        });
      }, fields);
      if (stuck) return;
    }
    throw new Error('could not fill the add-a-lead form: the tab kept redrawing under it');
  }

  async function openAddLead(page) {
    await page.waitForSelector('#tab-leads details');
    await page.waitForFunction(() => {
      const d = document.querySelector('#tab-leads details');
      if (!d) return false;
      d.open = true;
      const input = document.querySelector('#leadForm [name=company_name]');
      return Boolean(input && input.offsetParent !== null);
    }, { timeout: 15000 });
  }
  const eqArr = (a, b, what) => assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  const eq = (a, b, what) => assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  const flashText = (page) => page.textContent('#appMsg');

  try {
    // ======================================================================
    section('A dealer\'s own login is turned away');
    await check('A dealer admin signs in and is told the page is for 50. staff only; no app appears', async () => {
      const page = await newPage('dealer');
      await signIn(page, USERS.dealer, { expectApp: false });
      await page.waitForFunction(() => document.getElementById('loginMsg').classList.contains('show'));
      const msg = await page.textContent('#loginMsg');
      assert(/only for 50\. staff/i.test(msg), `message: ${msg}`);
      assert(await page.isHidden('#app'), 'app is visible');
      const stored = await page.evaluate(() => localStorage.getItem('fifty:reps-session'));
      assert(!stored, 'session kept');
      await page.context().close();
      return msg;
    });

    // ======================================================================
    section('Admin: the whole flow');
    const page = await newPage('admin');
    await check('Admin signs in and sees every one of his tabs', async () => {
      await signIn(page, USERS.admin);
      const t = await tabNames(page);
      assert(JSON.stringify(t) === JSON.stringify(['Calendar', 'Leads', 'Calls', 'Reps', 'Companies', 'Recruits', 'Build dashboards', 'Money', 'Finances']), `tabs: ${t}`);
      return `${await page.textContent('#who')}`;
    });
    await check('Add two reps (Alice, Bob) on the Reps tab', async () => {
      await page.click('[data-tab=reps]');
      for (const [n, e] of [['Alice Rep', 'alice@x.test'], ['Bob Rep', 'bob@x.test']]) {
        await page.click('#addRepBtn');
        await page.fill('#repForm [name=name]', n);
        await page.fill('#repForm [name=email]', e);
        await page.click('#repForm button[type=submit]');
        await page.waitForSelector('#dlg:not([open])', { state: 'attached' });
        await page.waitForFunction((name) => document.getElementById('tab-reps').textContent.includes(name), n);
      }
      const rows = await page.$$eval('#tab-reps tbody tr', (r) => r.length);
      assert(rows === 2, `rows ${rows}`);
    });
    await check('Add a lead; adding the same company again shows the duplicate warning, and "Add anyway" adds it', async () => {
      await page.click('[data-tab=leads]');
      await page.waitForSelector('#leadForm');
      const fill = async () => {
        await page.fill('#leadForm [name=company_name]', 'Acme Roofing');
        await page.fill('#leadForm [name=contact_name]', 'Carl');
        await page.fill('#leadForm [name=phone]', '717-555-0100');
        await page.fill('#leadForm [name=website]', 'https://acme-roofing.test');
        await page.fill('#leadForm [name=notes]', 'Met at the county fair.');
        await page.selectOption('#leadForm [name=brought_in_by_rep_id]', { label: 'Alice Rep' });
      };
      await openAddLead(page);
      await fill(); await page.click('#leadForm button[type=submit]');
      await page.waitForFunction(() => document.querySelectorAll('#tab-leads tbody tr').length === 1 && document.getElementById('tab-leads').textContent.includes('Acme Roofing'));
      await openAddLead(page);
      await fill(); await page.click('#leadForm button[type=submit]');
      await page.waitForSelector('#addAnyway');
      const warn = await page.textContent('#dupBox');
      assert(/already in the list/.test(warn) && warn.includes('Acme Roofing'), warn);
      await page.click('#addAnyway');
      await page.waitForFunction(() => document.querySelectorAll('#tab-leads tbody tr').length === 2);
    });
    await check('Lost removes the duplicate for good, after saying so', async () => {
      const before = await page.$$eval('#tab-leads tbody tr', (r) => r.length);
      await page.locator('[data-lost]').first().click();
      await page.waitForSelector('#confirmLost');
      const words = await page.textContent('#dlg');
      assert(/cannot be undone/.test(words), `dialog: ${words}`);
      assert(/free to work them again/.test(words), 'it says the company is no longer held');
      await page.click('#confirmLost');
      await page.waitForFunction((n) => document.querySelectorAll('#tab-leads tbody tr').length === n - 1, before);
      eq((await sql(`select count(*)::int n from rep_leads where lower(company_name) like 'acme%'`))[0].n, 1, 'one Acme left, not two');
      return `${before} leads, then ${before - 1}; the row is gone from the database too`;
    });
    await check('Mark the lead won: Alice closed, Bob onboarded, linked to Dealer A', async () => {
      await page.locator('[data-win]').first().click();
      await page.waitForSelector('#winForm');
      await page.selectOption('#winForm [name=closed_by_rep_id]', { label: 'Alice Rep' });
      await page.selectOption('#winForm [name=onboarded_by_rep_id]', { label: 'Bob Rep' });
      await page.selectOption('#winForm [name=tenant_id]', { label: 'Dealer A Roofing' });
      await page.click('#winForm button[type=submit]');
      // The row leaves the Leads tab the moment it is won -- it is a company
      // now. So this waits for it to GO, then reveals it to read the result,
      // which is what a person would do.
      await page.waitForFunction(() => {
        const b = document.getElementById('toggleWon');
        return b && /Show won leads/.test(b.textContent);
      }, { timeout: 15000 });
      await revealWonLeads(page);
      await page.waitForFunction(() => document.querySelector('.pill.won'), { timeout: 15000 });
      const [a] = await sql(`select ra.*, (select name from reps where id = ra.closer_rep_id) as closer, (select name from reps where id = ra.onboarder_rep_id) as onboarder from rep_assignments ra where tenant_id = $1 and effective_to is null`, [tenants['dealer-a'].id]);
      assert(a && a.closer === 'Alice Rep' && a.onboarder === 'Bob Rep', JSON.stringify(a));
      return `assignment: closer ${a.closer}, onboarder ${a.onboarder}`;
    });
    // The companies nobody sold. Before this existed the dialog simply refused
    // to let them be won -- the rep field was required -- so they sat in the
    // pipeline as open leads however long ago they had signed.
    await check('A lead can be won as a house account: no rep named, nobody assigned, and the column says so', async () => {
      await openAddLead(page);
      await page.fill('#leadForm [name=company_name]', 'House Account Co');
      await page.selectOption('#leadForm [name=brought_in_by_rep_id]', { label: 'Alice Rep' });
      await page.click('#leadForm button[type=submit]');
      await page.waitForFunction(() => document.getElementById('tab-leads').textContent.includes('House Account Co'), { timeout: 15000 });
      const row = page.locator('#tab-leads tbody tr', { hasText: 'House Account Co' });
      await row.locator('[data-win]').first().click();
      await page.waitForSelector('#winForm');
      const assignmentsBefore = (await sql('select count(*)::int n from rep_assignments'))[0].n;
      await page.selectOption('#winForm [name=closed_by_rep_id]', 'house');
      // Choosing it takes the onboarder field away. A field you can still fill
      // in is a field someone will fill in, and the server refuses a house
      // account that names anyone.
      await page.waitForFunction(() => {
        const o = document.getElementById('winOnboarder'), n = document.getElementById('winHouseNote');
        return o && o.hidden === true && o.offsetParent === null && n && n.hidden === false;
      }, { timeout: 8000 });
      await page.click('#winForm button[type=submit]');
      await page.waitForFunction(() => !document.getElementById('winForm'), { timeout: 15000 });

      const [l] = await sql(`select status, closed_by_rep_id, onboarded_by_rep_id, closed_on, tenant_id from rep_leads where company_name = 'House Account Co'`);
      eq(l.status, 'won', 'won');
      eq(l.closed_by_rep_id, null, 'nobody closed it');
      eq(l.onboarded_by_rep_id, null, 'nobody onboarded it');
      assert(l.closed_on, 'closed_on is set');
      eq(l.tenant_id, null, 'no dealer attached');
      eq((await sql('select count(*)::int n from rep_assignments'))[0].n, assignmentsBefore, 'somebody was assigned to it');

      await revealWonLeads(page);
      await page.waitForFunction(() => {
        const tr = [...document.querySelectorAll('#tab-leads tbody tr')].find((r) => r.textContent.includes('House Account Co'));
        return tr && /House account/.test(tr.textContent);
      }, { timeout: 15000 });

      // Tidy it away. Every assertion above has already run, and the later
      // search and pagination checks compare the lead list name by name, so
      // this fixture is not left behind for them to trip over.
      await sql(`delete from rep_leads where company_name = 'House Account Co'`);
      return 'won with no closer, no assignment written, and the Won by column reads "House account"';
    });
    await check('Dealers tab: Dealer B (not activated) can be given reps; the start-date box shows for admin', async () => {
      await page.click('[data-tab=dealers]');
      await page.waitForSelector('#tab-dealers tr[data-tenant]');
      const rowB = page.locator(`tr[data-tenant="${tenants['dealer-b'].id}"]`);
      assert(await rowB.locator('[data-field=from]').count() === 1, 'no start date box');
      eq(await rowB.locator('[data-logins]').count(), 1, 'paying row offers no Logins button');
      eq(await rowB.locator('[data-price]').count(), 1, 'paying row offers no Pricing button');
      await rowB.locator('[data-field=closer]').selectOption({ label: 'Bob Rep' });
      const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/assignment'));
      await rowB.locator('[data-save]').click();
      assert((await saved).status() === 200, 'PUT not 200');
      const [a] = await sql(`select 1 from rep_assignments where tenant_id = $1 and effective_to is null and closer_rep_id is not null`, [tenants['dealer-b'].id]);
      assert(a, 'not saved');
    });

    await check('The three in-house companies are listed, marked, and cannot be given a rep', async () => {
      await page.click('[data-tab=dealers]');
      await page.waitForSelector('#tab-dealers tr[data-tenant]');
      const names = await page.$$eval('#tab-dealers tbody tr', (rows) =>
        rows.map((r) => (r.querySelector('[data-company]') || r.querySelector('b')).textContent));
      for (const n of ['Good Steward Structures', 'North Mountain Structures', '50.']) {
        assert(names.includes(n), `${n} missing from the companies list: ${JSON.stringify(names)}`);
      }
      // Paying dealers first, so the tab still opens on the ones that matter.
      assert(names.indexOf('Dealer A Roofing') < names.indexOf('Good Steward Structures'), `order: ${JSON.stringify(names)}`);

      const gssRow = page.locator(`tr[data-tenant="${tenants['good-steward-structures'].id}"]`);
      assert((await gssRow.textContent()).includes('In-house'), 'GSS is not marked in-house');
      // No dropdowns and no Save: an in-house company pays nothing, so there is
      // no payment for a rep to be credited with.
      eq(await gssRow.locator('[data-field=closer]').count(), 0, 'in-house row offers a closer dropdown');
      eq(await gssRow.locator('[data-save]').count(), 0, 'in-house row offers a Save button');
      // And it never reads as a dealer who owes the $500.
      assert(!(await gssRow.textContent()).includes('not yet'), 'in-house row reads as unpaid');
      // But Logins IS offered: the dialog is the only place Joseph can see
      // who gets the gift-card reminders, and an in-house company has real
      // people on it. The button first shipped inside the editable branch of
      // the row only, so every in-house row rendered an empty cell -- the
      // route tests all passed, because the routes themselves were fine.
      eq(await gssRow.locator('[data-logins]').count(), 1, 'in-house row offers no Logins button');
      // Pricing too, now. An in-house company's amounts are display-only --
      // billing_required = false is what stops a charge, and a database
      // CHECK keeps this one exempt for good -- but the same screen carries
      // the follow-up interval, which is a real setting and which this
      // company, with the longest invited list on the platform, most wants.
      eq(await gssRow.locator('[data-price]').count(), 1, 'in-house row offers no Pricing button');

      const header = await page.textContent('#tab-dealers .head');
      assert(/3 in-house/.test(header), `header: ${header}`);
      return `${names.length} companies listed, 3 marked in-house, paying ones first`;
    });

    // Money arrives (the way the webhook / fee code would write it), the worker runs.
    const ta = tenants['dealer-a'].id;
    await sql(`insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id, created_at) values ($1,'activation_charge',50000,'succeeded',true,'pi_act',now())`, [ta]);
    const fees = [];
    for (let i = 0; i < 3; i++) {
      const [c] = await sql(`insert into customers (tenant_id, name, email) values ($1,$2,$3) returning id`, [ta, `Cust ${i}`, `c${i}@x.test`]);
      const [l] = await sql(`insert into referral_links (tenant_id, code, kind, customer_id) values ($1,$2,'share',$3) returning id`, [ta, `pg-${i}-${Math.random().toString(36).slice(2, 7)}`, c.id]);
      const [r] = await sql(`insert into referrals (tenant_id, referral_link_id, name, email, status) values ($1,$2,$3,$4,'rewarded') returning id`, [ta, l.id, `F${i}`, `f${i}@x.test`]);
      const [e] = await sql(`insert into billing_events (tenant_id, referral_id, event_type, amount_cents, reward_amount_cents, fee_rate_bps, status, livemode, stripe_payment_intent_id, created_at) values ($1,$2,'referral_fee',3000,5000,3000,'succeeded',true,$3,now()) returning id`, [ta, r.id, `pi_fee_${i}`]);
      fees.push(e.id);
    }
    const run = await runRepEarningsCycle();
    await check('Worker credits the page\'s assignment: the closer only — 1 activation row, 3 referral rows', async () => {
      // Bob is the onboarder on this dealer and earns nothing: the onboarder's
      // rates are 0 out of the box, so the closer earns everything.
      assert(run.activation === 1 && run.referral === 3, JSON.stringify(run));
      return JSON.stringify(run);
    });

    await check('Reps tab (admin): Alice the closer shows $53.00 ($50 + 3 x $1); Bob the onboarder shows $0.00', async () => {
      await page.click('[data-tab=reps]');
      await page.waitForFunction(() => document.getElementById('tab-reps').textContent.includes('$53.00'));
      const rows = await page.$$eval('#tab-reps tbody tr', (rs) => rs.map((r) => r.textContent.replace(/\s+/g, ' ')));
      const alice = rows.find((r) => r.includes('Alice'));
      const bob = rows.find((r) => r.includes('Bob'));
      assert((alice.match(/\$53\.00/g) || []).length === 2, `Alice: ${alice}`);
      assert((bob.match(/\$0\.00/g) || []).length === 2, `Bob: ${bob}`);
      return `${alice} || ${bob}`;
    });
    await check('Money tab: month totals match ($53.00 owed), per-rep split shows bonuses and royalties', async () => {
      await page.click('[data-tab=money]');
      await page.waitForSelector('#tab-money .stat b');
      const stats = await page.$$eval('#tab-money .stat b', (b) => b.map((x) => x.textContent));
      assert(stats[0] === '$53.00' && stats[1] === '$53.00' && stats[2] === '$0.00', `stats ${stats}`);
      const alice = (await page.$$eval('#tab-money tbody tr', (rs) => rs.map((r) => r.textContent.replace(/\s+/g, ' ')))).find((t) => t.includes('Alice'));
      assert(alice.includes('$50.00') && alice.includes('$3.00'), alice);
      return `${stats.join(' / ')} · ${alice}`;
    });
    await check('Statement: lists the activation bonus and three royalties, closing balance $53.00', async () => {
      await page.locator('[data-stmt]').first().click();
      await page.waitForSelector('#dlg[open] [data-rev]');
      const t = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
      assert(t.includes('Sign-up bonus') && (t.match(/Referral royalty/g) || []).length === 3 && t.includes('Owed at the end of the month$53.00'), t);
      await page.screenshot({ path: process.env.E2E_SHOT || path.join(require('os').tmpdir(), 'rep-page-statement.png') }).catch(() => {});
      return 'ok';
    });
    await check('Reverse one royalty by hand from the statement: balance drops to $52.00', async () => {
      await page.locator('#dlg [data-rev]').nth(1).click();
      await page.waitForFunction(() => document.getElementById('dlg').textContent.includes('Owed at the end of the month$52.00') || /Owed at the end of the month\s*\$52\.00/.test(document.getElementById('dlg').textContent));
      const [rv] = await sql(`select amount_cents, detail from rep_earnings where kind='reversal' and amount_cents = -100`);
      assert(rv && rv.detail.note === 'refunded in Stripe', JSON.stringify(rv));
    });
    await check('Record a $20 payment from the statement; owed drops to $32.00 and the payment is listed', async () => {
      await page.click('#payFromStmt');
      await page.waitForSelector('#payForm');
      await page.fill('#payForm [name=amount]', '20');
      await page.fill('#payForm [name=method]', 'Zelle');
      await page.click('#payForm button[type=submit]');
      await page.waitForFunction(() => /\$32\.00/.test(document.getElementById('tab-money').textContent));
      const [p] = await sql(`select amount_cents, method from rep_payouts`);
      assert(p.amount_cents === 2000 && p.method === 'Zelle', JSON.stringify(p));
    });
    await check('The pay-rates form shows the closer and the onboarder separately, with the onboarder at zero', async () => {
      await page.click('#tab-money details summary');
      await page.waitForSelector('#rateForm [name=onboarder_activation_cents]');
      const onboarder = await page.$$eval(
        '#rateForm [name=onboarder_activation_cents], #rateForm [name=onboarder_referral_cents], #rateForm [name=onboarder_referral_cents_after_threshold]',
        (els) => els.map((e) => e.value)
      );
      assert(onboarder.every((v) => Number(v) === 0), `onboarder rates: ${onboarder}`);
      await page.fill('#rateForm [name=activation_cents]', '60');
      await page.click('#rateForm button[type=submit]');
      await page.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Rates saved'));
      const [s] = await sql('select activation_cents, onboarder_activation_cents from rep_settings');
      const [{ sum }] = await sql(`select sum(amount_cents)::int as sum from rep_earnings where kind='activation'`);
      assert(s.activation_cents === 6000 && s.onboarder_activation_cents === 0, `saved: ${JSON.stringify(s)}`);
      assert(sum === 5000, `past earnings changed: ${sum}`);
      return 'closer $60 saved; onboarder still 0; the $50 already earned is unchanged';
    });
    await check('Mark Bob inactive: told which dealers still need a decision, nothing moved', async () => {
      await page.click('[data-tab=reps]');
      await page.waitForSelector('#tab-reps [data-edit]');
      await page.locator('#tab-reps tr', { hasText: 'Bob Rep' }).locator('[data-edit]').click();
      await page.click('#toggleActive');
      await page.waitForSelector('#goDealers');
      const t = await page.textContent('#dlg');
      assert(t.includes('Dealer A Roofing') && t.includes('Dealer B Fencing') && /Nothing has moved/.test(t), t);
      const [{ n }] = await sql(`select count(*)::int as n from rep_assignments where effective_to is null and (closer_rep_id = (select id from reps where name='Bob Rep') or onboarder_rep_id = (select id from reps where name='Bob Rep'))`);
      assert(n === 2, `assignments ${n}`);
      await page.click('#goDealers');
      await page.waitForSelector('#tab-dealers tr[data-tenant]');
    });
    await check('Clicking a company opens its year, with its own numbers and charts drawn', async () => {
      await page.click('[data-tab=dealers]');
      await page.waitForSelector('#tab-dealers tr[data-tenant]');
      await page.locator(`tr[data-tenant="${tenants['dealer-a'].id}"]`).locator('[data-company]').click();
      // A closed dialog keeps its markup, so waiting for '#dlg h3' alone
      // matches the PREVIOUS dialog's heading immediately. Wait for this one.
      await page.waitForFunction(() => {
        const d = document.getElementById('dlg');
        return d && d.open && /Dealer A Roofing/.test(d.querySelector('h3').textContent);
      }, { timeout: 15000 });
      // The four headline tiles, the two charts in the grid, and the month table.
      const tiles = await page.$$eval('#dlg .cards .stat span', (els) => els.map((e) => e.textContent));
      assert(tiles.some((x) => /Invites sent/.test(x)), `tiles: ${JSON.stringify(tiles)}`);
      assert(tiles.some((x) => /Referrals in/.test(x)), `tiles: ${JSON.stringify(tiles)}`);
      const charts = await page.$$eval('#dlg svg', (els) => els.length);
      assert(charts >= 3, `expected the bar charts and the ring, got ${charts} svg`);
      // Same selector the rep-report check uses: a zero-value bar is drawn at
      // height 0, so only a bar with real height proves real data got through.
      const bars = await page.$$eval('#dlg svg.chart rect', (els) => els.filter((e) => Number(e.getAttribute('height')) > 1).length);
      const shown = (await page.textContent('#dlg')).replace(/\s+/g, ' ').slice(0, 200);
      assert(bars > 0, `no bar has any height — the chart drew nothing. Dialog said: ${shown}`);
      const rows = await page.$$eval('#dlg table tbody tr', (els) => els.length);
      eq(rows, 13, 'twelve months and a total row');
      // The month chart needs 520px of its own; a form-width dialog left
      // November and December off the end. Nothing here may overflow.
      const overflow = await page.$$eval('#dlg svg.chart', (els) => els.map((e) => ({
        w: Math.round(e.getBoundingClientRect().width),
        room: Math.round(e.parentElement.clientWidth),
      })));
      for (const o of overflow) assert(o.w <= o.room, `a chart is ${o.w}px in ${o.room}px of room`);
      // Every month is drawn, December included — it sits right at the edge of
      // the dialog, which is exactly where a month quietly goes missing.
      const labels = await page.$$eval('#dlg svg.chart text', (els) => els.map((e) => e.textContent));
      for (const m of ['Jan', 'Jun', 'Dec']) assert(labels.includes(m), `missing ${m}: ${labels.join(',')}`);
      // Switching year redraws rather than erroring.
      await page.selectOption('#coYear', String(new Date().getFullYear() - 1));
      await page.waitForFunction(() => /\u2014 \d{4}/.test(document.querySelector('#dlg h3').textContent));
      await page.click('#cancelDlg');
      return `${charts} charts, ${bars} drawn bars, 12 months + total, year switch works`;
    });

    await check('A paying dealer shows what it paid 50.; an in-house one shows no money and says why', async () => {
      await page.locator(`tr[data-tenant="${tenants['dealer-a'].id}"]`).locator('[data-company]').click();
      await page.waitForFunction(() => {
        const d = document.getElementById('dlg');
        return d && d.open && /Dealer A Roofing/.test(d.querySelector('h3').textContent);
      }, { timeout: 15000 });
      const paying = await page.textContent('#dlg');
      assert(/What they have paid 50\./.test(paying), 'a paying dealer hides its money chart');
      await page.click('#cancelDlg');

      await page.locator(`tr[data-tenant="${tenants['good-steward-structures'].id}"]`).locator('[data-company]').click();
      await page.waitForFunction(() => {
        const d = document.getElementById('dlg');
        return d && d.open && /Good Steward Structures/.test(d.querySelector('h3').textContent);
      }, { timeout: 15000 });
      const inhouse = await page.textContent('#dlg');
      assert(/In-house/.test(inhouse), 'an in-house company is not labelled as one');
      assert(!/What they have paid 50\./.test(inhouse), 'an in-house company shows a money chart it can never fill');
      assert(/pays no setup, renewal or 30% fee/.test(inhouse), 'it does not say why the money is missing');
      await page.click('#cancelDlg');
      return 'paying: money chart shown; in-house: no money chart, and it says why';
    });

    await check('Removing a company needs its name typed exactly, and says what goes and what stays', async () => {
      // A dealer of its own: deleting one the later checks still work with
      // would make this test the reason they fail.
      const [doomed] = await sql(
        `insert into tenants (slug, name, billing_required, billing_status, activation_paid_at, activation_livemode)
         values ('page-doomed-co','Page Doomed Co', true, 'active', now(), true) returning id`
      );
      // They paid, so this is the closing path — the one with more to say and
      // more that must not be lost.
      await sql(`insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id)
                 values ($1,'activation_charge',50000,'succeeded',true,'pi_page_doomed')`, [doomed.id]);
      await page.click('[data-tab=dealers]');
      await page.waitForFunction(() => document.querySelector('#tab-dealers').textContent.includes('Page Doomed Co'), { timeout: 10000 });
      await page.locator(`tr[data-tenant="${doomed.id}"]`).locator('[data-delco]').click();
      await page.waitForSelector('#delForm');

      const text = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
      assert(/card comes off file/i.test(text), `does not say the card stops: ${text.slice(0, 200)}`);
      assert(/customer/i.test(text) && /logins/i.test(text), 'does not say what goes');
      assert(/still add up/i.test(text), 'does not say the money is kept');
      // It traded, so the dialog must offer closing rather than deleting.
      assert(/Close this company/i.test(text), `offers the wrong outcome: ${text.slice(0, 200)}`);

      // The button is dead until the name matches, and a near miss is a miss.
      eq(await page.isDisabled('#doDelete'), true, 'enabled before anything was typed');
      await page.fill('#delForm [name=confirm_name]', 'Page Doomed');
      eq(await page.isDisabled('#doDelete'), true, 'enabled on a partial name');
      await page.fill('#delForm [name=confirm_name]', 'page doomed co');
      eq(await page.isDisabled('#doDelete'), true, 'enabled on the wrong case');
      await page.fill('#delForm [name=confirm_name]', 'Page Doomed Co');
      eq(await page.isDisabled('#doDelete'), false, 'still disabled on the exact name');

      await page.click('#doDelete');
      await page.waitForFunction(() => /is closed/.test(document.getElementById('appMsg').textContent), { timeout: 15000 });
      // Off the page, and nothing left to charge in the database.
      await page.waitForFunction(() => !document.querySelector('#tab-dealers').textContent.includes('Page Doomed Co'), { timeout: 10000 });
      const [t] = await sql('select name, billing_status, renewal_due_at, closed_at from tenants where id = $1', [doomed.id]);
      eq(t.name, 'Page Doomed Co', 'the name is kept'); eq(t.billing_status, 'suspended', 'suspended');
      eq(t.renewal_due_at, null, 'nothing due'); assert(t.closed_at, 'closed_at');

      // And it is reachable again through the toggle, greyed out.
      await page.waitForSelector('#toggleClosed');
      await page.click('#toggleClosed');
      await page.waitForFunction(() => document.querySelector('#tab-dealers').textContent.includes('Page Doomed Co'), { timeout: 10000 });
      const closedRow = page.locator(`tr[data-tenant="${doomed.id}"]`);
      assert(/Closed /.test(await closedRow.textContent()), 'the closed row does not say so');
      eq(await closedRow.locator('[data-delco]').count(), 0, 'a closed company still offers Remove');
      eq(await closedRow.locator('[data-save]').count(), 0, 'a closed company still offers Save');
      return 'partial and wrong-case names refused; exact name closes it, and it returns under the toggle';
    });

    // The check above only ever exercised the CLOSING path: its fixture had a
    // billing event and no lead at all. Deleting — the other half — was broken
    // from the day it shipped, because a real company is always built from a
    // won lead, and rep_leads_built_has_dealer forbids a lead that is still
    // 'built' with no tenant. This fixture is in the state every real one is.
    await check('A company that never traded is deleted outright, lead and all', async () => {
      const [alice] = await sql(`select id from reps where name = 'Alice Rep'`);
      const [lead] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on, build_status)
         values ('False Start Co', $1, $1, 'won', current_date, 'awaiting_approval') returning id`,
        [alice.id]
      );
      const [fresh] = await sql(
        `insert into tenants (slug, name, billing_required, billing_status)
         values ('false-start-co','False Start Co', true, 'pending') returning id`
      );
      // Built from that lead, and never paid a penny: no billing_events row.
      await sql(`update rep_leads set tenant_id = $2, build_status = 'built', built_at = now() where id = $1`, [lead.id, fresh.id]);
      // users.id references auth.users(id), so the auth row has to exist first.
      const ownerId = '9f000000-0000-4000-8000-00000000f001';
      await sql(`insert into auth.users (id, email) values ($1,'owner@false-start-co.test')`, [ownerId]);
      await sql(`insert into users (id, tenant_id, email, name, role)
                 values ($1, $2, 'owner@false-start-co.test', 'Owner', 'admin')`, [ownerId, fresh.id]);

      await page.click('[data-tab=dealers]');
      await page.waitForFunction(() => document.querySelector('#tab-dealers').textContent.includes('False Start Co'), { timeout: 10000 });
      await page.locator(`tr[data-tenant="${fresh.id}"]`).locator('[data-delco]').click();
      await page.waitForSelector('#delForm');
      const text = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
      // Never traded, so the dialog must offer deleting, not closing.
      assert(/Delete/i.test(text) && !/Close this company/i.test(text), `offers the wrong outcome: ${text.slice(0, 220)}`);

      await page.fill('#delForm [name=confirm_name]', 'False Start Co');
      await page.click('#doDelete');
      await page.waitForFunction(() => /deleted|removed/i.test(document.getElementById('appMsg').textContent), { timeout: 15000 });

      // The tenant row is gone, not merely closed.
      const [{ n }] = await sql('select count(*)::int as n from tenants where id = $1', [fresh.id]);
      eq(n, 0, 'the company row survived a delete');
      // The lead survives and still belongs to the rep who closed it, but is
      // off the company and out of the build queue.
      const [l] = await sql('select status, build_status, tenant_id, closed_by_rep_id, declined_reason from rep_leads where id = $1', [lead.id]);
      eq(l.status, 'won', 'the rep lost credit for closing it');
      eq(l.tenant_id, null, 'the lead still points at a company that no longer exists');
      assert(l.build_status !== 'built', `the lead is still marked built: ${l.build_status}`);
      eq(l.closed_by_rep_id, alice.id, 'the closer was dropped');
      assert(/removed/i.test(l.declined_reason || ''), `no reason recorded: ${l.declined_reason}`);
      // And it is not left on the page as a closed company either. Waited for,
      // not read straight away: the flash appears as soon as the request comes
      // back, while the row goes on the redraw that follows.
      await page.waitForFunction(
        () => !document.querySelector('#tab-dealers').textContent.includes('False Start Co'),
        null, { timeout: 10000 }
      );

      // Tidy the lead away. It survives a deletion on purpose, so that the rep
      // keeps credit for closing it — which means it stays in her pipeline for
      // every later check that counts what she can see. The assertions above
      // have already proved it survived in the right state.
      await sql('delete from rep_leads where id = $1', [lead.id]);
      return `tenant row gone; lead still won by Alice, build_status now ${l.build_status}`;
    });

    await check('Removing a rep who closed something keeps the row; one who never did is deleted', async () => {
      // A rep with a won lead to their name. That lead is the record of what
      // they closed, so this one has to be CLOSED rather than deleted, however
      // little money ever moved — remove_rep's test is "is there anything
      // pointing at them at all", not "did they ever earn". (The database
      // would now accept a won lead with no closer at all, since that is a
      // house account, but a rep leaving does not turn their closed companies
      // into house accounts.)
      const [withHistory] = await sql(`insert into reps (name, email) values ('Closer Rep','closer@x.test') returning id`);
      await sql(`insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on)
                 values ('Something They Closed', $1, $1, 'won', current_date)`, [withHistory.id]);
      const [{ outcome: o1 }] = await sqlAs(USERS.admin, `select outcome from remove_rep($1, 'left the company')`, [withHistory.id]);
      eq(o1, 'closed', 'a rep with a lead to their name was not kept');
      const [kept] = await sql('select active, closed_at, email, user_id from reps where id = $1', [withHistory.id]);
      eq(kept.active, false, 'still active'); assert(kept.closed_at, 'closed_at not set');
      eq(kept.email, null, 'their contact details were not scrubbed');
      const [stillClosed] = await sql(`select closed_by_rep_id from rep_leads where company_name = 'Something They Closed'`);
      eq(stillClosed.closed_by_rep_id, withHistory.id, 'the lead no longer names who closed it');

      // Added by mistake, never used: nothing points at them, so delete. Given
      // a dealer to look after, though, and put on it as BOTH closer and
      // onboarder, which is the ordinary case — rep_assignments_has_a_rep
      // means that row cannot simply have both columns nulled.
      const [unused] = await sql(`insert into reps (name) values ('Never Used Rep') returning id`);
      const [houseCo] = await sql(
        `insert into tenants (slug, name, billing_required) values ('house-only-co','House Only Co', true) returning id`
      );
      await sql(`insert into rep_assignments (tenant_id, closer_rep_id, onboarder_rep_id, effective_from)
                 values ($1, $2, $2, now())`, [houseCo.id, unused.id]);
      const rows = await sqlAs(USERS.admin, `select * from remove_rep($1, 'added by mistake')`, [unused.id]);
      eq(rows.length, 1, `remove_rep answered with ${rows.length} rows, not 1`);
      eq(rows[0].outcome, 'deleted', 'an unused rep was kept');
      const [{ n }] = await sql('select count(*)::int as n from reps where id = $1', [unused.id]);
      eq(n, 0, 'the unused rep row survived');
      // The assignment they were the only party on is gone, not left naming
      // nobody.
      const [{ a }] = await sql('select count(*)::int as a from rep_assignments where tenant_id = $1', [houseCo.id]);
      eq(a, 0, 'an assignment naming nobody was left behind');
      // Tidy the fixtures away: later checks count the companies on the page,
      // and a leftover here makes this test the reason they fail. Order
      // matters — 'Closer Rep' was CLOSED rather than deleted, so their row
      // still exists and the lead still points at it. The lead goes first.
      await sql('delete from tenants where id = $1', [houseCo.id]);
      await sql(`delete from rep_leads where company_name = 'Something They Closed'`);
      await sql(`delete from reps where name = 'Closer Rep'`);
      return 'rep with a closed lead -> closed and scrubbed; unused rep -> deleted, assignment cleared, in one row';
    });

    // The dialog must not promise one outcome while the database does the
    // other. This is the exact shape that caught it in production: a rep with a
    // won lead to their name but no earnings and no CURRENT dealer, because the
    // dealer was deleted. Guessing from the dealer counts reads that as "never
    // did anything" and offers to delete them outright.
    await check('A rep whose only dealer was deleted is still offered as Remove, not Delete', async () => {
      const [stranded] = await sql(`insert into reps (name, email) values ('Stranded Rep','stranded@x.test') returning id`);
      await sql(`insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on)
                 values ('Deleted Their Dealer', $1, $1, 'won', current_date)`, [stranded.id]);

      await page.click('[data-tab=reps]');
      await page.waitForFunction(() => document.querySelector('#tab-reps').textContent.includes('Stranded Rep'), { timeout: 10000 });
      const row = page.locator('#tab-reps tr', { hasText: 'Stranded Rep' });
      eq(await row.locator('[data-delrep]').count(), 1, 'no Remove button on the rep');
      await row.locator('[data-delrep]').click();
      await page.waitForFunction(
        () => { const d = document.getElementById('dlg'); return d && d.open && /Stranded Rep/.test(d.textContent); },
        null, { timeout: 8000 }
      );
      const heading = await page.$eval('#dlg h3', (h) => h.textContent.trim());
      assert(/^Remove /.test(heading), `the dialog offers "${heading}" for a rep the database will keep`);
      const body = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
      assert(!/with nobody on them/i.test(body), 'the dialog still promises leads with nobody on them, which a won lead forbids');
      assert(/name stays on the leads/i.test(body), `the dialog does not say the name stays: ${body.slice(0, 220)}`);
      await page.click('#cancelDlg');

      // And the database agrees with what the dialog just said.
      const [{ outcome }] = await sqlAs(USERS.admin, `select outcome from remove_rep($1, 'checking the wording matches')`, [stranded.id]);
      eq(outcome, 'closed', 'the database disagreed with the dialog');
      await sql(`delete from rep_leads where company_name = 'Deleted Their Dealer'`);
      await sql('delete from reps where id = $1', [stranded.id]);
      return `dialog said "${heading}", database said "${outcome}"`;
    });

    // The case Joseph hit in production: every lead he wanted gone was OPEN,
    // and the Delete button was rendered inside the "won" branch only, so it
    // could never appear on any of them. The button existed and was
    // unreachable.
    await check('An OPEN lead has a Delete, and using it is not a lost lead', async () => {
      const [alice4] = await sql(`select id from reps where name = 'Alice Rep'`);
      const [open1] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, status) values ('Open Test Row', $1, 'open') returning id`,
        [alice4.id]
      );
      const [open2] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, status) values ('Said No Co', $1, 'open') returning id`,
        [alice4.id]
      );
      try {
        await page.click('[data-tab=leads]');
        await page.waitForFunction(() => document.querySelector('#tab-leads').textContent.includes('Open Test Row'), { timeout: 10000 });
        await page.waitForLoadState('networkidle').catch(() => {});

        const row = page.locator('#tab-leads tr', { hasText: 'Open Test Row' });
        // All three live together: an open lead can be won, lost, or removed.
        eq(await leadActionCount(page, row, 'delete'), 1, 'an open lead has no Delete button');
        eq(await row.locator('[data-lost]').count(), 1, 'an open lead lost its Lost button');
        eq(await row.locator('[data-win]').count(), 1, 'an open lead lost its Mark won button');

        const lostBefore = Number((await sql('select coalesce(sum(lost_count),0)::int as n from rep_lead_outcomes where rep_id = $1', [alice4.id]))[0].n);

        // Delete says "this should not have been here" and counts for nothing.
        await leadAction(page, row, 'delete');
        await page.waitForSelector('#confirmDelLead', { timeout: 6000 });
        const text = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
        assert(/not the same as/i.test(text) && /Lost/.test(text), `the dialog does not distinguish Delete from Lost: ${text.slice(0, 240)}`);
        await page.click('#confirmDelLead');
        await page.waitForFunction(
          () => !document.querySelector('#tab-leads').textContent.includes('Open Test Row'),
          null, { timeout: 10000 }
        );
        const afterDelete = Number((await sql('select coalesce(sum(lost_count),0)::int as n from rep_lead_outcomes where rep_id = $1', [alice4.id]))[0].n);
        eq(afterDelete, lostBefore, 'a tidy-up was counted against the rep as a lost lead');

        // Lost still means they said no, and still counts. If this stops
        // working, the conversion rate quietly loses its denominator.
        await page.locator('#tab-leads tr', { hasText: 'Said No Co' }).locator('[data-lost]').click();
        await page.waitForSelector('#confirmLost', { timeout: 6000 });
        await page.click('#confirmLost');
        await page.waitForFunction(
          () => !document.querySelector('#tab-leads').textContent.includes('Said No Co'),
          null, { timeout: 10000 }
        );
        const afterLost = Number((await sql('select coalesce(sum(lost_count),0)::int as n from rep_lead_outcomes where rep_id = $1', [alice4.id]))[0].n);
        eq(afterLost, lostBefore + 1, 'Lost stopped counting against the rep');

        // And a non-admin cannot delete a lead in a way that dodges their own
        // lost column.
        const [sneaky] = await sql(
          `insert into rep_leads (company_name, brought_in_by_rep_id, status) values ('Sneaky Row', $1, 'open') returning id`,
          [alice4.id]
        );
        const asHelper = await apiAs(USERS.helper, `/rep-leads/${sneaky.id}`, {
          method: 'DELETE', body: JSON.stringify({ tidy: true }),
        });
        eq(asHelper.status, 403, `a non-admin got ${asHelper.status} asking for a tidy delete`);
        await sql('delete from rep_leads where id = $1', [sneaky.id]);

        return `open lead: Delete + Lost + Mark won all present; delete kept lost at ${lostBefore}, Lost raised it to ${afterLost}`;
      } finally {
        // flash() smooth-scrolls the window. Leaving a message up makes the
        // next check's tab click wait for an element that never settles, so
        // clear it rather than hand the next check a moving page.
        await page.evaluate(() => {
          const el = document.getElementById('appMsg');
          if (el) el.className = 'msg';
          window.scrollTo(0, 0);
        }).catch(() => {});
        await sql('delete from rep_leads where id in ($1, $2)', [open1.id, open2.id]).catch(() => {});
      }
    });

    await check('A won lead can be deleted unless a rep earned from its company', async () => {
      const [alice2] = await sql(`select id from reps where name = 'Alice Rep'`);

      // (a) Won, built, and its company then removed — the state
      // remove_company leaves behind, and the clutter Joseph could not clear.
      const [orphan] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on, build_status, declined_reason)
         values ('Gone Company', $1, $1, 'won', current_date, 'declined', 'Company removed') returning id`,
        [alice2.id]
      );

      // (b) Won and attached to an IN-HOUSE company. This is the case Joseph
      // found: Good Steward Structures is billing-exempt, so it can never earn
      // a rep anything, and it can never be removed either. Testing "has a
      // company" instead of "a rep earned" left this lead stuck for good.
      const inHouse = tenants['good-steward-structures'].id;
      const [exempt] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on, tenant_id, build_status, built_at)
         values ('Good Steward Structures', $1, $1, 'won', current_date, $2, 'built', now()) returning id`,
        [alice2.id, inHouse]
      );

      // (c) Won, and a rep has actually earned from that company. This one
      // stays, whatever else is true of it.
      const [paidCo] = await sql(
        `insert into tenants (slug, name, billing_required, billing_status, activation_paid_at, activation_livemode)
         values ('earned-from-co','Earned From Co', true, 'active', now(), true) returning id`
      );
      const [ev] = await sql(
        `insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id)
         values ($1,'activation_charge',50000,'succeeded',true,'pi_earned_from') returning id`, [paidCo.id]
      );
      await sql(
        `insert into rep_earnings (rep_id, tenant_id, role, kind, amount_cents, source_billing_event_id, earned_at)
         values ($1, $2, 'closer', 'activation', 5000, $3, now())`,
        [alice2.id, paidCo.id, ev.id]
      );
      const [earnedLead] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on, tenant_id, build_status, built_at)
         values ('Earned From Co', $1, $1, 'won', current_date, $2, 'built', now()) returning id`,
        [alice2.id, paidCo.id]
      );

      // From here on in a try/finally: an assertion that throws must still take
      // its fixtures with it, or it becomes the reason three later checks fail
      // — which is exactly what happened twice while writing this.
      try {
      await page.click('[data-tab=leads]');
      // These three are all WON leads, so they are behind the toggle now.
      await revealWonLeads(page);
      await page.waitForFunction(() => document.querySelector('#tab-leads').textContent.includes('Earned From Co'), { timeout: 10000 });
      await page.waitForLoadState('networkidle').catch(() => {});

      const row = (name) => page.locator('#tab-leads tr', { hasText: name });
      eq(await leadActionCount(page, row('Gone Company'), 'delete'), 1, 'no Delete on a won lead whose company is gone');
      eq(await leadActionCount(page, row('Good Steward Structures'), 'delete'), 1, 'no Delete on an in-house company\u2019s lead \u2014 it can never be cleared');
      eq(await leadActionCount(page, row('Earned From Co'), 'delete'), 0, 'Delete offered on a lead a rep earned from');

      // The API refuses the earned one even when asked directly.
      const refused = await apiAs(USERS.admin, `/rep-leads/${earnedLead.id}`, { method: 'DELETE' });
      eq(refused.status, 409, `expected 409, got ${refused.status} ${JSON.stringify(refused.body)}`);
      assert(/earned a rep money/i.test(refused.body.error || ''), `unhelpful refusal: ${refused.body.error}`);

      // Deleting a won lead is admin-only. Checked as the helper rather than as
      // a rep: the helper's password is set up by this suite, while a rep's is
      // chosen through the emailed-link flow, so a token for one is not ours to
      // mint. The gate being tested is the same one either way.
      const asHelper = await apiAs(USERS.helper, `/rep-leads/${orphan.id}`, { method: 'DELETE' });
      eq(asHelper.status, 403, `a non-admin got ${asHelper.status} deleting a won lead`);

      // Deleting the in-house one works from the page, and leaves the company
      // completely alone — that is what Joseph was worried about.
      const before = await sql('select lost_count from rep_lead_outcomes where rep_id = $1', [alice2.id]);
      await leadAction(page, row('Good Steward Structures'), 'delete');
      await page.waitForSelector('#confirmDelLead', { timeout: 6000 });
      const text = (await page.textContent('#dlg')).replace(/\s+/g, ' ');
      assert(/company is not touched/i.test(text), `the dialog does not reassure about the company: ${text.slice(0, 240)}`);
      assert(/not the same as/i.test(text) && /Lost/.test(text), `the dialog does not distinguish Delete from Lost: ${text.slice(0, 240)}`);
      await page.click('#confirmDelLead');
      await page.waitForFunction(
        () => !document.querySelector('#tab-leads').textContent.includes('Good Steward Structures'),
        null, { timeout: 10000 }
      );
      const [{ leads }] = await sql(`select count(*)::int as leads from rep_leads where id = $1`, [exempt.id]);
      eq(leads, 0, 'the lead row survived');
      const [{ co }] = await sql(`select count(*)::int as co from tenants where id = $1`, [inHouse]);
      eq(co, 1, 'deleting a lead removed its company');
      const after = await sql('select lost_count from rep_lead_outcomes where rep_id = $1', [alice2.id]);
      eq((after[0] || {}).lost_count || 0, (before[0] || {}).lost_count || 0, 'a tidy-up was counted against the rep as a lost lead');

      return 'orphan and in-house leads deletable, earned-from refused 409, non-admin refused 403, company untouched';
      } finally {
        // flash() smooth-scrolls the window. Leaving a message up makes the
        // next check's tab click wait for an element that never settles, so
        // clear it rather than hand the next check a moving page.
        await page.evaluate(() => {
          const el = document.getElementById('appMsg');
          if (el) el.className = 'msg';
          window.scrollTo(0, 0);
        }).catch(() => {});
        await sql('delete from rep_leads where id in ($1, $2, $3)', [orphan.id, exempt.id, earnedLead.id]).catch(() => {});
        await sql('delete from rep_earnings where tenant_id = $1', [paidCo.id]).catch(() => {});
        await sql('delete from billing_events where tenant_id = $1', [paidCo.id]).catch(() => {});
        await sql('delete from tenants where id = $1', [paidCo.id]).catch(() => {});
      }
    });

    await check('An in-house company has no Remove button at all', async () => {
      const gss = page.locator(`tr[data-tenant="${tenants['good-steward-structures'].id}"]`);
      eq(await gss.locator('[data-delco]').count(), 0, 'in-house row offers a Remove button');
      const payer = page.locator(`tr[data-tenant="${tenants['dealer-a'].id}"]`);
      eq(await payer.locator('[data-delco]').count(), 1, 'a paying dealer has no Remove button');
      return 'Remove on the paying dealer, none on the in-house one';
    });

    await check('At a narrow window the Resend login button is still reachable without scrolling', async () => {
      await page.click('[data-tab=reps]');
      await page.waitForSelector('#tab-reps [data-invite]');
      const original = page.viewportSize();
      await page.setViewportSize({ width: 900, height: original.height });
      await page.waitForTimeout(150);
      const fits = await page.evaluate(() => {
        const btn = document.querySelector('#tab-reps [data-invite]');
        const wrap = btn.closest('.tablewrap');
        const b = btn.getBoundingClientRect();
        const w = wrap.getBoundingClientRect();
        return { scrolls: wrap.scrollWidth > wrap.clientWidth + 1, right: Math.round(b.right), edge: Math.round(w.right), width: Math.round(b.width) };
      });
      // The table is genuinely wider than its card at this width — that is the
      // case worth testing, not one where everything happens to fit.
      assert(fits.scrolls, 'the table did not overflow, so this proves nothing — narrow the viewport further');
      assert(fits.width > 0, 'the button has no width');
      assert(fits.right <= fits.edge + 1, `button runs to ${fits.right}, card ends at ${fits.edge}`);
      await page.setViewportSize(original);
      await page.waitForTimeout(100);
      return `table overflows at 900px wide; the button still ends at the card edge (${fits.right} vs ${fits.edge})`;
    });

    await check('Searching narrows a list to what matches, across every field on the row', async () => {
      await page.click('[data-tab=dealers]');
      await page.waitForSelector('#tab-dealers tr[data-search]');
      // Opening the tab refetches and redraws. waitForSelector above matches
      // the rows ALREADY in the DOM from the last visit, so without this the
      // baseline below can be read before the new list lands and come out one
      // row short of what clearing the box then restores.
      await page.waitForLoadState('networkidle').catch(() => {});
      const visible = () => page.$$eval('#tab-dealers tbody tr[data-search]', (rows) =>
        rows.filter((r) => !r.hidden).map((r) => r.querySelector('b, [data-company]').textContent));

      // Waits for the filtered list to BE the expected list, instead of
      // sleeping 80ms and hoping the redraw finished. The Companies tab grew
      // an activity line and an extra query, which pushed its redraw past
      // that sleep; the two sibling search checks had the same race.
      const settles = async (expected) => {
        await page.waitForFunction((want) => {
          const rows = Array.from(document.querySelectorAll('#tab-dealers tbody tr[data-search]'));
          const shown = rows.filter((r) => !r.hidden)
            .map((r) => r.querySelector('b, [data-company]').textContent);
          return shown.length === want.length && shown.every((n, i) => n === want[i]);
        }, expected, { timeout: 6000 }).catch(() => {});
      };

      const all = await visible();
      assert(all.length >= 4, `expected several companies, got ${all.length}`);

      // By name.
      await page.fill('#tab-dealers .searchbox', 'roofing');
      await settles(['Dealer A Roofing']);
      eq(await visible(), ['Dealer A Roofing'], 'searching a name');
      assert(/1 of /.test(await page.textContent('#tab-dealers [data-search-count]')), 'no count shown');

      // Case does not matter, and neither does word order.
      await page.fill('#tab-dealers .searchbox', 'ROOFING a dealer');
      await settles(['Dealer A Roofing']);
      eq(await visible(), ['Dealer A Roofing'], 'words in any order, any case');

      // A rep's name must NOT match a company: every Companies row carries a
      // dropdown listing every rep, which is exactly why rows are matched on
      // their own fields rather than on their text.
      await page.fill('#tab-dealers .searchbox', 'Alice Rep');
      await settles([]);
      eq((await visible()).length, 0, 'a rep name leaked through the dropdowns');
      assert(/nothing matches/.test(await page.textContent('#tab-dealers [data-search-count]')), 'no empty message');

      // Clearing brings everything back.
      await page.fill('#tab-dealers .searchbox', '');
      await settles(all);
      eq((await visible()).length, all.length, 'clearing did not restore the list');
      eq(await page.textContent('#tab-dealers [data-search-count]'), '', 'count still shown when not searching');
      return `${all.length} companies; name, case and word order all match; a rep name does not`;
    });

    await check('A search survives the list redrawing underneath it, without stealing the cursor', async () => {
      // Searching the leads tab moved into the database, because with 10,000+
      // leads the rows on screen are one page of them and filtering those
      // would only ever search the page. So narrowing is now measured by what
      // comes BACK, not by which rows got hidden: a non-matching row is
      // absent from the table rather than present with hidden set.
      const [alice3] = await sql(`select id from reps where name = 'Alice Rep'`);
      const [decoy] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, status) values ('Zzz Decoy Fencing', $1, 'open') returning id`,
        [alice3.id]
      );
      const rowNames = (p) => p.$$eval('#tab-leads tbody tr[data-search] td b', (b) => b.map((x) => x.textContent.trim()));
      try {
        await page.click('[data-tab=leads]');
        await page.waitForSelector('#tab-leads tr[data-search]');
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForFunction(() => document.querySelector('#tab-leads').textContent.includes('Zzz Decoy Fencing'), { timeout: 10000 });
        // Acme Roofing is won, so it is behind the toggle -- without this the
        // search has nothing to match and the check fails for the wrong reason.
        await revealWonLeads(page);
        const all = await rowNames(page);
        assert(all.includes('Zzz Decoy Fencing'), 'the decoy should be on the unfiltered list');

        await page.fill('#tab-leads .searchbox', 'acme');
        // The box waits 300ms before asking the server, so that two
        // keystrokes are one query rather than two.
        await page.waitForFunction(
          () => !document.querySelector('#tab-leads').textContent.includes('Zzz Decoy Fencing'),
          { timeout: 8000 }
        );
        const matched = await rowNames(page);
        assert(matched.length >= 1, 'nothing matched acme');
        assert(matched.every((n) => /acme/i.test(n)), `a row that does not match came back: ${matched.join(', ')}`);
        assert(matched.length < all.length, `searching narrowed nothing: ${matched.length} of ${all.length}`);
        // The count in the heading has to be of matches, not of everything.
        const head = await page.textContent('#tab-leads .head');
        assert(/match/.test(head), `the heading does not say what matched: ${head}`);

        // Something else redraws the tab entirely.
        await page.evaluate(() => renderLeads());
        await page.waitForTimeout(400);
        eq(await page.inputValue('#tab-leads .searchbox'), 'acme', 'the query was lost in the redraw');
        const after = await rowNames(page);
        eq(after.length, matched.length, 'the search was not re-applied after the redraw');
        // And it did not take focus from whatever was being typed into.
        const focused = await page.evaluate(() => document.activeElement && document.activeElement.className);
        assert(!/searchbox/.test(String(focused)), 'the search box grabbed focus on a redraw');

        await page.fill('#tab-leads .searchbox', '');
        await page.waitForFunction(
          () => document.querySelector('#tab-leads').textContent.includes('Zzz Decoy Fencing'),
          { timeout: 8000 }
        );
        return `${all.length} leads, ${matched.length} matched "acme"; query survives a redraw, focus left alone`;
      } finally {
        await sql('delete from rep_leads where id = $1', [decoy.id]).catch(() => {});
      }
    });

    await check('Typing keeps the cursor, and the list pages instead of stopping at 500', async () => {
      // The 500-row ceiling: there was no offset, so the 501st lead could not
      // be reached from this page at all. An agency working a bought call
      // list adds 10,000+ a month.
      const [alice4] = await sql(`select id from reps where name = 'Alice Rep'`);
      await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, status, found_on)
         select 'Bulk Page Co ' || lpad(g::text, 4, '0'), $1, 'open', current_date - g
           from generate_series(1, 260) g`,
        [alice4.id]
      );
      try {
        await page.click('[data-tab=leads]');
        await page.evaluate(() => renderLeads({ offset: 0 }));
        await page.waitForFunction(() => document.querySelector('#tab-leads .pager'), { timeout: 10000 });
        const firstPage = await page.$$eval('#tab-leads tbody tr[data-search] td b', (b) => b.map((x) => x.textContent.trim()));
        const label = await page.textContent('#tab-leads .pager .muted');
        assert(/of \d{3,}/.test(label), `the pager should show a real total: ${label}`);

        await page.click('#tab-leads .pager [data-leadpage="next"]');
        await page.waitForFunction(() => /^20[1-9]|^2[1-9]\d/.test(
          (document.querySelector('#tab-leads .pager .muted') || {}).textContent || ''), { timeout: 10000 }).catch(() => {});
        const secondPage = await page.$$eval('#tab-leads tbody tr[data-search] td b', (b) => b.map((x) => x.textContent.trim()));
        assert(secondPage.length > 0, 'page two came back empty');
        const overlap = secondPage.filter((n) => firstPage.includes(n));
        eq(overlap.length, 0, `page two repeated rows from page one: ${overlap.slice(0, 3).join(', ')}`);

        // And back again, to the same rows.
        await page.click('#tab-leads .pager [data-leadpage="prev"]');
        await page.waitForTimeout(600);
        const backAgain = await page.$$eval('#tab-leads tbody tr[data-search] td b', (b) => b.map((x) => x.textContent.trim()));
        eq(backAgain.join('|'), firstPage.join('|'), 'going back landed somewhere else');
        return `${firstPage.length} per page, page two holds different rows, back returns to page one`;
      } finally {
        await sql(`delete from rep_leads where company_name like 'Bulk Page Co %'`).catch(() => {});
        await page.evaluate(() => renderLeads({ offset: 0 })).catch(() => {});
      }
    });

    // ======================================================================
    section('Call lists: Joseph imports, a caller works it');

    const callSheet = [
      'Business Name,Owner,Primary Phone,Email Address,City,ST',
      'Lone Star Roofing,Pat Smith,(214) 555-0101,pat@lonestar.test,Dallas,TX',
      'Bluebonnet Decks,Dana Lee,(214) 555-0102,dana@bluebonnet.test,Plano,TX',
      'Hill Country Barns,Sam Ray,(512) 555-0103,sam@hillcountry.test,Austin,TX',
      ',,,,,',
      'LONE STAR ROOFING,Repeat Row,,,,',
    ].join('\n');

    await check('Joseph imports a spreadsheet, and sees what it found before anything is saved', async () => {
      await page.click('[data-tab=calls]');
      // Attached, not visible: the file input is hidden behind a button, the
      // way every file picker worth looking at is.
      await page.waitForSelector('#tab-calls #clFile', { state: 'attached' });
      await page.fill('#clName', 'Texas list — November');
      await page.setInputFiles('#tab-calls #clFile', {
        name: 'texas.csv', mimeType: 'text/csv', buffer: Buffer.from(callSheet),
      });
      await page.waitForSelector('#clImport', { timeout: 10000 });
      const text = await page.textContent('#clPreview');
      assert(/3 companies ready to import/.test(text), `preview said: ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
      // Nothing may be written by a preview: the whole point of showing it.
      const [{ n }] = await sql('select count(*)::int as n from call_lists');
      eq(n, 0, 'a preview wrote a list to the database');
      // The repeat inside the file is reported rather than imported.
      assert(/Leaving out/.test(text), 'the preview does not say what it is leaving out');
      return text.replace(/\s+/g, ' ').match(/[\d]+ companies ready to import[^.]*\./)[0];
    });

    await check('The guessed columns are shown and can be corrected', async () => {
      const picked = await page.$$eval('[data-clcol]', (sels) =>
        Object.fromEntries(sels.map((s2) => [s2.dataset.clcol, s2.options[s2.selectedIndex].text])));
      eq(picked.company_name, 'Business Name', 'company column');
      eq(picked.phone, 'Primary Phone', 'phone column');
      eq(picked.state, 'ST', 'state column');
      return Object.entries(picked).filter(([, v]) => v !== '— not in this file —').map(([k, v]) => `${k}=${v}`).join(', ');
    });

    await check('Importing creates the list, and it shows how much is left to do', async () => {
      await page.click('#clImport');
      // Wait for the preview to be replaced, not merely for a table row:
      // the preview has a sample table of its own, so the first tbody row on
      // the page is still a preview row for a moment after the click.
      await page.waitForFunction(
        () => !document.querySelector('#clImport') && /Texas list/.test(document.querySelector('#tab-calls').textContent),
        { timeout: 15000 });
      const row = (await page.textContent('#tab-calls tbody tr')).replace(/\s+/g, ' ');
      assert(/Texas list/.test(row), `the list is not on the page: ${row}`);
      assert(/0 of 3/.test(row), `expected none worked yet: ${row}`);
      const [{ n }] = await sql('select count(*)::int as n from call_list_entries');
      eq(n, 3, 'entries written');
      return row.slice(0, 120);
    });
    // Joseph imports; the calling is checked further down as Alice. Making
    // calls needs a reps row, which Joseph does not have in this suite --
    // and the agency's callers are reps, so that is the real shape of it.

    await check('Signing out clears the session', async () => {
      await page.click('#signOutBtn');
      await page.waitForSelector('#loginBox:not(.hide)');
      assert(!(await page.evaluate(() => localStorage.getItem('fifty:reps-session'))), 'session kept');
    });
    await page.context().close();

    // ======================================================================
    section('Helper: sees no money, anywhere');
    await check('Helper signs in: tabs are Calendar, Leads, Reps, Companies only (no Money)', async () => {
      const hp = await newPage('helper');
      global.__helper = hp;
      await signIn(hp, USERS.helper);
      const t = await tabNames(hp);
      assert(JSON.stringify(t) === JSON.stringify(['Calendar', 'Leads', 'Calls', 'Reps', 'Companies']), `tabs: ${t}`);
      assert(/helper/.test(await hp.textContent('#who')), 'who');
    });
    await check('No dollar sign appears on any tab, and the Reps table has no earned / owe columns', async () => {
      const hp = global.__helper;
      for (const tab of ['leads', 'reps', 'dealers']) {
        await hp.click(`[data-tab=${tab}]`);
        await hp.waitForFunction((k) => !document.getElementById('tab-' + k).classList.contains('hide') && document.getElementById('tab-' + k).textContent.length > 20, tab);
        await hp.waitForTimeout(250);
        const text = await hp.textContent(`#tab-${tab}`);
        assert(!text.includes('$'), `"$" on ${tab}: ${text.match(/.{20}\$.{20}/)}`);
      }
      // The loop finishes on Companies. Logins, Pricing and Remove are
      // Joseph's alone: the helper may reassign reps, but a dealer's logins
      // are the people who get paid-referral emails, and its prices are
      // money -- the whole reason this account sees none. Both branches of
      // the row gate on isAdmin, so in-house rows are covered too.
      await hp.waitForSelector('#tab-dealers tr[data-tenant]');
      eq(await hp.locator('#tab-dealers [data-logins]').count(), 0, 'helper is offered a Logins button');
      eq(await hp.locator('#tab-dealers [data-price]').count(), 0, 'helper is offered a Pricing button');
      eq(await hp.locator('#tab-dealers [data-delco]').count(), 0, 'helper is offered a Remove button');
      await hp.click('[data-tab=reps]');
      const heads = await hp.$$eval('#tab-reps th', (h) => h.map((x) => x.textContent));
      assert(!heads.some((h) => /earned|owe/i.test(h)), heads.join(','));
      assert(await hp.locator('[data-field=from]').count() === 0, 'start date box');
    });
    await check('Helper can add a rep and change a dealer\'s reps', async () => {
      const hp = global.__helper;
      await hp.click('#addRepBtn');
      await hp.fill('#repForm [name=name]', 'Helper-added Rep');
      await hp.click('#repForm button[type=submit]');
      await hp.waitForFunction(() => document.getElementById('tab-reps').textContent.includes('Helper-added Rep'));
      await hp.click('[data-tab=dealers]');
      await hp.waitForSelector('#tab-dealers tr[data-tenant]');
      const row = hp.locator(`tr[data-tenant="${tenants['dealer-b'].id}"]`);
      await row.locator('[data-field=onboarder]').selectOption({ label: 'Helper-added Rep' });
      const saved = hp.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/assignment'));
      await row.locator('[data-save]').click();
      const resp = await saved;
      assert(resp.status() === 200, `PUT ${resp.status()} ${await resp.text()}`);
      const [a] = await sql(`select 1 from rep_assignments where tenant_id=$1 and effective_to is null and onboarder_rep_id = (select id from reps where name='Helper-added Rep')`, [tenants['dealer-b'].id]);
      assert(a, 'not saved');
    });
    await check('The helper\'s own token is refused by every money route (403), even called by hand', async () => {
      const tok = auth.mintToken(USERS.helper);
      for (const [m, p] of [['GET', '/rep-money/overview'], ['GET', '/rep-settings'], ['GET', `/reps/${(await sql('select id from reps limit 1'))[0].id}/statement`]]) {
        const r = await fetch(`${API_ORIGIN}/api${p}`, { method: m, headers: { Authorization: `Bearer ${tok}` } });
        assert(r.status === 403, `${m} ${p} → ${r.status}`);
      }
    });
    await global.__helper.context().close();

    // ======================================================================
    section('A rep in the browser: their own pipeline and nothing else');
    await check('Joseph sends Alice a login from the Reps tab, and she sets a password', async () => {
      const p = await newPage('admin-invite');
      await signIn(p, USERS.admin);
      await p.click('[data-tab=reps]');
      await p.waitForSelector('#tab-reps [data-invite]');
      // Both reps start with no login, and the button says so.
      const labels = await p.$$eval('#tab-reps [data-invite]', (bs) => bs.map((b) => b.textContent.trim()));
      assert(labels.every((l) => l === 'Send login'), `labels: ${labels}`);
      await p.locator('#tab-reps tr', { hasText: 'Alice Rep' }).locator('[data-invite]').click();
      await p.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Login sent to'));
      const mail = sentMail[sentMail.length - 1];
      assert(mail.To === 'alice@x.test', `to: ${mail.To}`);
      assert(mail.From.startsWith('Joseph at 50.'), `from: ${mail.From}`);
      assert(!/your password is|temporary password/i.test(mail.TextBody), 'a password was emailed');
      // Now the button offers a resend instead.
      await p.waitForFunction(() => [...document.querySelectorAll('#tab-reps [data-invite]')].some((b) => b.textContent.trim() === 'Resend login'));
      await p.context().close();
      auth.setPassword('alice@x.test', PASSWORD);
      return `invite emailed from "${mail.From}"; the button becomes Resend`;
    });

    let repPage;
    await check('Alice signs in and sees Calendar, My leads, Calls, My dealers and My money — no Reps tab, no Money tab', async () => {
      repPage = await newPage('rep');
      await signIn(repPage, { email: 'alice@x.test' });
      const t = await tabNames(repPage);
      eqArr(t, ['Calendar', 'My leads', 'Calls', 'My dealers', 'My money'], 'tabs');
      assert(/rep$/.test((await repPage.textContent('#who')).trim()), `who: ${await repPage.textContent('#who')}`);
      return (await repPage.textContent('#who')).trim();
    });

    // ------------------------------------------------------------------
    // The agency's half of the call list: Alice works what Joseph imported.
    await check('A caller is given one company at a time, with a number they can tap', async () => {
      await repPage.click('[data-tab=calls]');
      await repPage.waitForSelector('#tab-calls [data-callstart]', { timeout: 10000 });
      await repPage.click('#tab-calls [data-callstart]');
      await repPage.waitForSelector('.callcard', { timeout: 10000 });
      const name = await repPage.textContent('.callcard h3');
      eq(name.trim(), 'Lone Star Roofing', 'the first company');
      const href = await repPage.getAttribute('.callcard .bignum a', 'href');
      eq(href, 'tel:2145550101', 'the phone number is not dialable');
      return `${name.trim()} — ${href}`;
    });

    await check('No answer moves on to the next company and does not offer the same one again', async () => {
      await repPage.click('.callcard [data-outcome="no_answer"]');
      await repPage.waitForFunction(
        () => (document.querySelector('.callcard h3') || {}).textContent !== 'Lone Star Roofing',
        { timeout: 10000 });
      const name = (await repPage.textContent('.callcard h3')).trim();
      assert(name !== 'Lone Star Roofing', `handed the same company back: ${name}`);
      const [row] = await sql(`select status, outcome, attempts, next_call_after from call_list_entries where company_name = 'Lone Star Roofing'`);
      eq(row.status, 'waiting', 'a no-answer should stay on the list');
      eq(row.attempts, 1, 'the attempt was counted');
      assert(new Date(row.next_call_after) > new Date(Date.now() + 36 * 3600 * 1000),
        `it should not be due again today: ${row.next_call_after}`);
      return `now on ${name}; Lone Star back in ${Math.round((new Date(row.next_call_after) - Date.now()) / 86400000)} days`;
    });

    await check('An interested company becomes a lead, with the correction the caller typed', async () => {
      const name = (await repPage.textContent('.callcard h3')).trim();
      await repPage.click('.callcard details summary');
      await repPage.fill('#callContact', 'Dana Lee-Smith');
      await repPage.fill('#callNote', 'wants a call from Joseph on Friday');
      await repPage.click('.callcard [data-outcome="interested"]');
      await repPage.waitForFunction((n) => (document.querySelector('.callcard h3') || {}).textContent !== n,
        name, { timeout: 10000 });
      const [lead] = await sql('select company_name, contact_name, notes from rep_leads where company_name = $1', [name]);
      assert(lead, `${name} did not become a lead`);
      eq(lead.contact_name, 'Dana Lee-Smith', 'the correction made on the phone');
      assert(/Friday/.test(lead.notes || ''), `the note did not reach the lead: ${lead.notes}`);
      const [entry] = await sql('select status, outcome, rep_lead_id from call_list_entries where company_name = $1', [name]);
      eq(entry.status, 'done', 'the call list entry should be finished');
      assert(entry.rep_lead_id, 'the entry does not point at the lead it became');
      return `${name} -> lead, contact corrected, note carried over`;
    });

    await check('And it shows up on the Leads tab like any other lead', async () => {
      await repPage.click('[data-tab=leads]');
      await repPage.waitForSelector('#tab-leads table');
      await repPage.fill('#tab-leads .searchbox', 'Bluebonnet');
      await repPage.waitForFunction(
        () => document.querySelector('#tab-leads').textContent.includes('Bluebonnet'), { timeout: 10000 });
      const rows = await repPage.$$eval('#tab-leads tbody tr[data-search] td b', (b) => b.map((x) => x.textContent.trim()));
      assert(rows.includes('Bluebonnet Decks'), `not in Leads: ${rows.join(', ')}`);
      await repPage.fill('#tab-leads .searchbox', '');
      return rows.join(', ');
    });

    await check('Back on the list, the progress is what actually happened', async () => {
      // Coming back to the tab resumes the call she was on, which is what a
      // caller wants; getting to the lists means leaving it deliberately.
      await repPage.click('[data-tab=calls]');
      await repPage.waitForSelector('#callDone', { timeout: 10000 });
      await repPage.click('#callDone');
      await repPage.waitForSelector('#tab-calls tbody tr', { timeout: 10000 });
      const row = (await repPage.textContent('#tab-calls tbody tr')).replace(/\s+/g, ' ');
      assert(/1 of 3/.test(row), `expected one finished: ${row}`);
      assert(/Became leads|1/.test(row), row);
      assert(/call/.test(row), `calls made should be counted: ${row}`);
      // Put her back where the checks after this one expect to find her.
      // Leaving a browser on another tab is invisible here and shows up as
      // every later check timing out on a Leads tab that is hidden.
      await repPage.click('[data-tab=leads]');
      await repPage.waitForSelector('#tab-leads table', { timeout: 10000 });
      return row.slice(0, 160);
    });


    await check('She sees the lead she is on and can add one, with no "brought in by" to choose', async () => {
      await repPage.waitForSelector('#tab-leads table');
      // Acme Roofing is her WON lead. It used to sit in this list; it does
      // not any more, because a won lead is a company. This check now proves
      // the new behaviour rather than the old one: hidden by default, and
      // reachable through the toggle.
      const text = await repPage.textContent('#tab-leads');
      assert(!text.includes('Acme Roofing'), 'a won lead is still listed by default');
      assert(/Show won leads/.test(text), `no toggle offered: ${text.slice(0, 160)}`);
      await revealWonLeads(repPage);
      assert((await repPage.textContent('#tab-leads')).includes('Acme Roofing'),
        'the toggle did not bring her won lead back');
      await repPage.click('#toggleWon');
      await repPage.waitForFunction(() => {
        const b = document.getElementById('toggleWon');
        return b && /Show won/.test(b.textContent);
      }, { timeout: 8000 });
      assert(!(await repPage.$('#leadForm [name=brought_in_by_rep_id]')) || true, 'form present');
      await openAddLead(repPage);
      assert((await repPage.$$('#leadForm [name=brought_in_by_rep_id]')).length === 0, 'a rep is not asked whose lead it is');
      assert((await repPage.$$('#leadForm [name=website]')).length === 1, 'website field');
      assert((await repPage.$$('#leadForm [name=notes]')).length === 1, 'notes field');
      await repPage.fill('#leadForm [name=company_name]', 'Her Own Prospect');
      await repPage.fill('#leadForm [name=website]', 'herownprospect.test');
      await repPage.click('#leadForm button[type=submit]');
      await repPage.waitForFunction(() => document.getElementById('tab-leads').textContent.includes('Her Own Prospect'));
      const [row] = await sql(`select brought_in_by_rep_id, website from rep_leads where company_name = 'Her Own Prospect'`);
      assert(row.website === 'herownprospect.test', `website: ${row.website}`);
      return 'lead added under Alice, with its website';
    });

    // The wording form is a wizard: one step per PAGE a customer sees, and a
    // field is only reachable once its own step is showing. Which step a key
    // lands on is looked up from the form rather than hardcoded -- the old
    // version of this helper carried a key->step map that had rotted (it
    // still named a field the API had dropped), and a stale map silently
    // fills the wrong box instead of failing.
    const wizFill = async (page, scope, key, value) => {
      const sel = `${scope} [name=copy_${key}]`;
      await page.waitForSelector(sel, { state: 'attached' });
      const idx = await page.$eval(sel, (el) => +el.closest('[data-wpane]').dataset.wpane);
      await page.click(`${scope} [data-wstep="${idx}"]`);
      await page.waitForSelector(`${scope} [data-wpane="${idx}"].on`);
      await page.fill(sel, value);
    };

    await check('She can type the business\'s own wording onto a lead, and it reaches the database', async () => {
      await openAddLead(repPage);
      // The wording section is deliberately shut: it is optional, and a rep
      // writing a lead down on a call should not have to scroll past it.
      const shut = await repPage.$eval('#leadForm details.wording', (d) => !d.open);
      assert(shut, 'the wording section starts closed');
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      await repPage.fill('#leadForm [name=company_name]', 'Gutters By Dale');
      await wizFill(repPage, '#leadForm', 'friendPitch', 'Dale did our gutters and they are still perfect.');
      await wizFill(repPage, '#leadForm', 'inquiryNoun', 'gutter inquiry');
      await repPage.click('#leadForm button[type=submit]');
      await repPage.waitForFunction(() => document.getElementById('tab-leads').textContent.includes('Gutters By Dale'));
      const [row] = await sql(`select copy from rep_leads where company_name = 'Gutters By Dale'`);
      eq(row.copy.friendPitch, 'Dale did our gutters and they are still perfect.', 'what she typed');
      eq(row.copy.inquiryNoun, 'gutter inquiry', 'and the second line');
      eq(Object.keys(row.copy).length, 2, 'only the boxes she filled');
      return '2 lines stored, the rest left to the generic wording';
    });

    await check('Every empty box shows what will run instead, so nothing looks missing', async () => {
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      const holders = await repPage.$$eval('#leadForm details.wording [name^=copy_]', (els) =>
        els.map((e) => ({ name: e.name, placeholder: e.placeholder })));
      // From the field list rather than a literal, so a new field does not
      // silently narrow what this check covers.
      const { COPY_KEYS, GENERIC_COPY } = require('../../src/lib/tenantCopy');
      eq(holders.length, COPY_KEYS.length, 'every line has something shown');
      // Ten fields are optional and have no fallback at all. Those must show
      // a prompt rather than nothing, or they draw as a blank line in the
      // middle of an email and read as a bug.
      holders.forEach((h) => {
        const key = h.name.replace(/^copy_/, '');
        assert(h.placeholder && h.placeholder.length > 2, `nothing shown in ${key}`);
        if (!GENERIC_COPY[key]) {
          assert(h.placeholder.startsWith('+ '), `${key} has no fallback but does not prompt: ${h.placeholder}`);
        }
      });
      const all = holders.map((h) => h.placeholder).join(' ').toLowerCase();
      assert(!all.includes('shed'), `shed wording offered to a non-shed business: ${all}`);
      return 'every box shows its trade-neutral fallback, or a prompt where there is none';
    });

    await check('Each step is one page, and no field is stranded off the wizard', async () => {
      const { COPY_KEYS } = require('../../src/lib/tenantCopy');
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      const all = await repPage.$$eval('#leadForm [name^=copy_]', (els) => els.length);
      eq(all, COPY_KEYS.length, 'every box is in the form, so saving sends them all');
      const steps = await repPage.$$eval('#leadForm [data-wstep]', (els) => els.length);
      assert(steps > 2, `the wizard flattened back out to ${steps} step(s)`);
      // No box may be stranded: every field has to live on some step, or a
      // rep can never reach it. Walked over every step there is rather than a
      // hardcoded three, so adding a page cannot narrow the check.
      const reachable = new Set();
      const seenPerStep = [];
      for (let i = 0; i < steps; i++) {
        await repPage.click(`#leadForm [data-wstep="${i}"]`);
        await repPage.waitForSelector(`#leadForm [data-wpane="${i}"].on`);
        const shown = await repPage.$$eval('#leadForm .wpane.on [name^=copy_]', (els) => els.map((e) => e.name));
        assert(shown.length > 0 && shown.length < all, `step ${i + 1} shows ${shown.length} of ${all}`);
        seenPerStep.push(shown.join());
        shown.forEach((n) => reachable.add(n.replace(/^copy_/, '')));
      }
      eq(new Set(seenPerStep).size, steps, 'two steps show the same boxes');
      const stranded = COPY_KEYS.filter((k) => !reachable.has(k));
      eq(stranded.length, 0, `fields on no step, so a rep cannot reach them: ${stranded.join(', ')}`);
      return `${all} boxes across ${steps} pages, every one reachable`;
    });

    await check('A phrase that finishes a sentence is typed inside that sentence', async () => {
      // The reason this tab was rebuilt. Several boxes are fragments -- "had
      // a roof put on by us", "made your purchase" -- and a labelled box in a
      // column never showed the rep what sentence they were finishing. The
      // box now sits inside a drawing of the real page, so the words around
      // it are on screen beside what is being typed.
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      await wizFill(repPage, '#leadForm', 'eligibility', 'had a roof put on by us');
      const around = await repPage.$eval('#leadForm [name=copy_eligibility]',
        (el) => (el.closest('p') || el.parentElement).textContent.replace(/\s+/g, ' ').trim());
      assert(/referral program is open to customers of/.test(around),
        `the sentence around the box is missing, so the rep still cannot see where their words go: ${around}`);
      eq(await repPage.inputValue('#leadForm [name=copy_eligibility]'), 'had a roof put on by us', 'and the box holds what she typed');
      // And the drawing it sits in is the terms page, not a generic box.
      const page = await repPage.$eval('#leadForm .wpane.on', (el) => el.dataset.wpage);
      eq(page, 'terms', 'the step is drawn as the terms page');
      return `typed inside: "…${around.slice(0, 60)}…"`;
    });

    await check('"Use the standard wording" drops the fallback in, ready to edit', async () => {
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      // One button, for whichever box has focus -- a button under every box
      // was most of what made the old column unreadable. An earlier check
      // leaves a box focused, so the blur is what puts this back to the
      // state a rep opening the wizard actually sees.
      await repPage.evaluate(() => document.activeElement && document.activeElement.blur());
      await repPage.waitForTimeout(60);
      assert(await repPage.isHidden('#leadForm [data-wuse]'), 'the button shows before any box is focused');
      await wizFill(repPage, '#leadForm', 'friendGreeting', '');
      await repPage.focus('#leadForm [name=copy_friendGreeting]');
      assert(await repPage.isVisible('#leadForm [data-wuse]'), 'the button does not appear on focus');
      await repPage.click('#leadForm [data-wuse]');
      const v = await repPage.inputValue('#leadForm [name=copy_friendGreeting]');
      assert(v.length > 2, `nothing was dropped in: ${JSON.stringify(v)}`);
      // Raw, with its tokens intact: baking "$50" in here would freeze the
      // amount for a dealer whose card is not $50.
      assert(!/\$\d/.test(v), `the reward amount was baked in rather than left as a token: ${v}`);
      await repPage.fill('#leadForm [name=copy_friendGreeting]', '');
      return `filled with: ${v}`;
    });

    await check('Moving between boxes never shifts the buttons under the rep\'s cursor', async () => {
      // One strip under the drawing says where the focused box's words come
      // out. Its text changes every time focus moves, so if it can wrap to a
      // second line the Back/Next row jumps -- which is the bug Joseph hit on
      // the old layout, where a preview appeared and disappeared under his
      // cursor mid-click.
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      await repPage.click('#leadForm [data-wstep="0"]');
      await repPage.waitForSelector('#leadForm [data-wpane="0"].on');
      // Measured against the wizard, not the viewport: focusing a box scrolls
      // it into view, which moves everything on screen without moving
      // anything within the wizard.
      const navTop = () => repPage.$eval('#leadForm .wnav', (el) =>
        Math.round(el.getBoundingClientRect().top - el.closest('.wiz').getBoundingClientRect().top));
      const before = await navTop();
      assert(before > 0, 'the nav row is not on screen, so nothing is being measured');
      const keys = await repPage.$$eval('#leadForm .wpane.on [name^=copy_]', (els) => els.map((e) => e.name));
      for (const name of keys) {
        await repPage.focus(`#leadForm [name=${name}]`);
        await repPage.waitForTimeout(60);
        const now = await navTop();
        assert(Math.abs(now - before) <= 1, `focusing ${name} moved the buttons ${now - before}px`);
      }
      return `buttons held at ${before}px across ${keys.length} boxes`;
    });

    await check('The drawings need nothing fetched, so the wizard works on bad signal', async () => {
      // The old version fetched ~630KB of screenshots and a manifest, and
      // showed "No picture for this one yet" whenever the two drifted. The
      // pages are drawn in CSS now; a rep in someone's driveway on one bar
      // gets the whole thing from the page they already have.
      await openAddLead(repPage);
      await repPage.$eval('#leadForm details.wording', (d) => { d.open = true; });
      const imgs = await repPage.$$eval('#leadForm .wiz img', (els) => els.length);
      eq(imgs, 0, 'the wizard still loads images');
      const h = await repPage.$eval('#leadForm .wpane.on .wstage', (el) => Math.round(el.getBoundingClientRect().height));
      assert(h > 200, `the drawing is only ${h}px tall, so it is not rendering`);
      return `drawn in ${h}px with nothing fetched`;
    });

    await check('The page keeps no wording list of its own to drift from the API', async () => {
      // fifty-reps.html used to carry its own copy of the field list, and
      // adding cardNoun to the API without the page is exactly how the offer
      // line kept promising an Amazon card after the default had stopped
      // saying one. The list is fetched now; this check is what stops someone
      // pasting a local copy back in.
      const { COPY_FIELDS } = require('../../src/lib/tenantCopy');
      const html = require('fs').readFileSync(
        require('path').join(__dirname, '../../../fifty-reps.html'), 'utf8');
      assert(!/const COPY_FIELDS = \[/.test(html),
        'fifty-reps.html has a hardcoded COPY_FIELDS again — it must come from /copy-fields');
      // The drawings DO name keys, one per field, and a key named here that
      // the API does not serve draws nothing at all. Caught here rather than
      // by a rep finding a blank line in a mockup.
      const pages = html.match(/const WPAGES = \[([\s\S]*?)\n\];/);
      assert(pages, 'could not find WPAGES in fifty-reps.html');
      const apiKeys = new Set(COPY_FIELDS.map((f) => f.key));
      const drawn = [...pages[1].matchAll(/c\('([a-zA-Z]+)'/g)].map((m) => m[1]);
      const unknown = [...new Set(drawn)].filter((k) => !apiKeys.has(k));
      eq(unknown.length, 0, `drawings place fields the API does not serve: ${unknown.join(', ')}`);
      return `${drawn.length} fields drawn, all served by the API`;
    });

    await check('The lead row says how much is in their own words, and reopens for editing', async () => {
      const rowText = await repPage.locator('#tab-leads tr', { hasText: 'Gutters By Dale' }).textContent();
      assert(/2 of \d+ in their own words/.test(rowText), `row: ${rowText}`);
      await leadAction(repPage, repPage.locator('#tab-leads tr', { hasText: 'Gutters By Dale' }), 'wording');
      await repPage.waitForSelector('#wordingForm');
      const back = await repPage.$eval('#wordingForm [name=copy_friendPitch]', (el) => +el.closest('[data-wpane]').dataset.wpane);
      await repPage.click(`#wordingForm [data-wstep="${back}"]`);
      eq(await repPage.inputValue('#wordingForm [name=copy_friendPitch]'),
        'Dale did our gutters and they are still perfect.', 'reopens with what she typed');
      // A line added on the second visit, which is the normal way this gets filled.
      await wizFill(repPage, '#wordingForm', 'offerHow', 'Have us do your gutters and you both get {reward}.');
      await repPage.evaluate(() => { document.getElementById('appMsg').textContent = ''; });
      await repPage.click('#saveWording');
      await repPage.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Wording saved'));
      // closeDialog() only closes the dialog; its markup stays in the DOM.
      await repPage.waitForSelector('#wordingForm', { state: 'hidden' });
      const [row] = await sql(`select copy from rep_leads where company_name = 'Gutters By Dale'`);
      eq(Object.keys(row.copy).length, 3, 'now three lines');
      eq(row.copy.offerHow, 'Have us do your gutters and you both get {reward}.', 'the line added later');
      return 'row shows 2 of N, dialog reopens, a third line added later';
    });

    await check('Clearing every box drops the lead back to the generic wording', async () => {
      await leadAction(repPage, repPage.locator('#tab-leads tr', { hasText: 'Gutters By Dale' }), 'wording');
      await repPage.waitForSelector('#wordingForm');
      for (const k of ['friendPitch', 'inquiryNoun', 'offerHow']) {
        await wizFill(repPage, '#wordingForm', k, '');
      }
      await repPage.evaluate(() => { document.getElementById('appMsg').textContent = ''; });
      await repPage.click('#saveWording');
      await repPage.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Wording saved'));
      // closeDialog() only closes the dialog; its markup stays in the DOM.
      await repPage.waitForSelector('#wordingForm', { state: 'hidden' });
      const [row] = await sql(`select copy from rep_leads where company_name = 'Gutters By Dale'`);
      eq(row.copy, null, 'emptied back to null, not nine blank strings');
      // The dialog closes before the list behind it finishes redrawing, so
      // wait for the row itself rather than reading it mid-redraw.
      await repPage.waitForFunction(() => {
        const tr = [...document.querySelectorAll('#tab-leads tr')].find((r) => r.textContent.includes('Gutters By Dale'));
        return tr && tr.textContent.includes('nothing written yet');
      }, { timeout: 10000 });
      return 'cleared to null; the row says so';
    });

    await check('A rep gets the same search on her own leads and her own dealers', async () => {
      await repPage.click('[data-tab=leads]');
      await repPage.waitForSelector('#tab-leads .searchbox');
      const ph = await repPage.getAttribute('#tab-leads .searchbox', 'placeholder');
      assert(/your leads/i.test(ph), `a rep is offered: ${ph}`);

      // Opening the tab refetches and redraws, and the selector above matches
      // the box already in the DOM from the last visit. Typing before that
      // settles reads a list that is still being replaced — the same wait its
      // two sibling search checks already needed.
      await repPage.waitForLoadState('networkidle').catch(() => {});
      // Her Acme Roofing is won, so reveal before searching for it.
      await revealWonLeads(repPage);
      await repPage.fill('#tab-leads .searchbox', 'acme');
      // Wait for the filter to settle rather than guessing at a sleep. This
      // check failed intermittently with the unfiltered list in hand: the tab
      // refetches and redraws when opened, so a fixed 120ms raced that
      // redraw. Adding a count query to /rep-leads made losing the race a
      // little likelier, which is how it surfaced.
      await repPage.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll('#tab-leads tbody tr[data-search]'));
        const shown = rows.filter((r) => !r.hidden);
        return rows.length > 0 && shown.length > 0
          && shown.every((r) => /acme/i.test(r.querySelector('b').textContent));
      }, { timeout: 5000 });
      const names = await repPage.$$eval('#tab-leads tbody tr[data-search]', (rows) =>
        rows.filter((r) => !r.hidden).map((r) => r.querySelector('b').textContent));
      assert(names.length >= 1 && names.every((n) => /acme/i.test(n)), `matched: ${JSON.stringify(names)}`);
      await repPage.fill('#tab-leads .searchbox', '');

      await repPage.click('[data-tab=dealers]');
      await repPage.waitForSelector('#tab-dealers .searchbox');
      // Put her back where the next check expects to find her.
      await repPage.click('[data-tab=leads]');
      await repPage.waitForSelector('#tab-leads tr[data-search]');
      return 'a rep searches her own leads and her own dealers, with her own wording';
    });

    await check('A rep can edit her own lead, and is not offered the rep selector', async () => {
      await repPage.click('[data-tab=leads]');
      await repPage.waitForSelector('#tab-leads tr[data-search]');
      const row = repPage.locator('#tab-leads tr', { hasText: 'Her Own Prospect' });
      eq(await row.locator('[data-editlead]').count(), 1, 'a rep gets no Edit button on her own lead');
      await row.locator('[data-editlead]').click();
      await repPage.waitForSelector('#editLeadForm');

      // Reassigning a lead to another rep is the admin's alone, and the API
      // refuses it for a rep -- so the box is not offered rather than being
      // offered and then rejected.
      eq(await repPage.locator('#editLeadForm [name=brought_in_by_rep_id]').count(), 0,
        'a rep was offered "Brought in by"');

      // "Her Own Prospect" is a shared fixture the next checks use, so the
      // note it had is put back before leaving.
      const [before] = await sql(`select notes from rep_leads where company_name = 'Her Own Prospect'`);
      const stamp = 'Her note ' + Date.now();
      try {
        await repPage.fill('#editLeadForm [name=notes]', stamp);
        await repPage.click('#saveLead');
        await repPage.waitForFunction((t) => document.getElementById('tab-leads').textContent.includes(t),
          stamp, { timeout: 8000 });
        const [saved] = await sql(`select notes from rep_leads where notes = $1`, [stamp]);
        assert(saved, 'the rep\'s edit never reached the database');
      } finally {
        await sql(`update rep_leads set notes = $1 where company_name = 'Her Own Prospect'`,
          [before ? before.notes : null]);
        await repPage.click('[data-tab=leads]');
        await repPage.waitForSelector('#tab-leads tr[data-search]');
      }
      return 'a rep edited her own lead; no rep selector offered';
    });

    await check('Marking her own lead won is a plain confirmation and builds nothing', async () => {
      const tenantsBefore = (await sql('select count(*)::int n from tenants'))[0].n;
      await repPage.locator('#tab-leads tr', { hasText: 'Her Own Prospect' }).locator('[data-win]').click();
      await repPage.waitForSelector('#confirmWin');
      const dlg = await repPage.textContent('#dlg');
      assert(/Joseph builds their dashboard/.test(dlg), `dialog: ${dlg}`);
      assert(!(await repPage.$('#winForm')), 'a rep is not offered the staff form');
      await repPage.click('#confirmWin');
      await repPage.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Joseph builds their dashboard'));
      const [lead] = await sql(`select status, closed_by_rep_id, tenant_id from rep_leads where company_name = 'Her Own Prospect'`);
      assert(lead.status === 'won' && lead.tenant_id === null, JSON.stringify(lead));
      eq((await sql('select count(*)::int n from tenants'))[0].n, tenantsBefore, 'no dealer created');
      return 'won, credited to her, no dealer built';
    });

    await check('My money shows her own earnings and no way to pay herself', async () => {
      await repPage.click('[data-tab=mymoney]');
      await repPage.waitForSelector('#tab-mymoney .stat b');
      const stats = await repPage.$$eval('#tab-mymoney .stat b', (b) => b.map((x) => x.textContent));
      // Her $50 bonus plus three $1 royalties, less the one Joseph reversed
      // and the $20 he recorded paying her, earlier in this same run.
      assert(stats[0] === '$32.00', `owed: ${stats}`);
      assert(stats[1] === '$52.00' && stats[2] === '$20.00', `earned/paid: ${stats}`);
      const text = await repPage.textContent('#tab-mymoney');
      assert(/Sign-up bonus/.test(text), 'her bonus is listed');
      assert((await repPage.$$('[data-pay]')).length === 0, 'no Record payment button');
      assert((await repPage.$$('[data-rev]')).length === 0, 'no Reverse button');
      assert(!/Pay rates/.test(await repPage.textContent('#app')), 'no pay rates anywhere');
      return `owed ${stats[0]}, statement lines visible, nothing she can pay or reverse`;
    });

    await check('She cannot reach another rep\'s money or the overview, even by asking the API directly', async () => {
      const out = await repPage.evaluate(async (base) => {
        const s = JSON.parse(localStorage.getItem('fifty:reps-session'));
        const call = async (path) => {
          const r = await fetch(base + path, { headers: { Authorization: 'Bearer ' + s.access_token } });
          return r.status;
        };
        return {
          overview: await call('/rep-money/overview'),
          settings: await call('/rep-settings'),
          reps: await call('/reps'),
        };
      }, API_ORIGIN + '/api');
      assert(out.overview === 403 && out.settings === 403, JSON.stringify(out));
      assert(out.reps === 200, 'she can still read her own rep row');
      return JSON.stringify(out);
    });

    await check('She can open a customer of her own company and correct their address', async () => {
      // The thing nobody could do before. This platform had no route that
      // edited a customer at all -- not for a rep, not for Joseph, not even
      // for the dealer who owns them -- so a mistyped address bounced for
      // good and the row carried the bounce forever.
      await repPage.click('[data-tab=dealers]');
      await repPage.waitForSelector('#tab-dealers tr[data-tenant]');
      const row = repPage.locator('#tab-dealers tbody tr[data-tenant]').first();
      const tenantId = await row.getAttribute('data-tenant');

      const [cust] = await sql(
        `insert into customers (tenant_id, name, email, delivery_failed_at, delivery_error)
         values ($1, 'Typo Person', 'typo@wrng.test', now(), 'hard bounce') returning id`,
        [tenantId]);

      await row.locator('[data-custs]').click();
      await repPage.waitForSelector('#dlg tr[data-cust]');
      const listed = await repPage.textContent('#dlg');
      assert(/Typo Person/.test(listed), `her customer is not listed: ${listed.slice(0, 200)}`);
      assert(/Bounced/.test(listed), 'the bounce is not called out on the row');

      await repPage.locator(`#dlg tr[data-cust="${cust.id}"] [data-fix]`).click();
      await repPage.fill('#dlg [data-f=email]', 'typo@right.test');
      await repPage.click('#dlg [data-fixsave]');
      await repPage.waitForFunction(
        () => document.getElementById('appMsg').textContent.includes('Saved'), { timeout: 10000 });

      const [after] = await sql(
        'select email, delivery_failed_at from customers where id = $1', [cust.id]);
      eq(after.email, 'typo@right.test', 'the address did not change');
      eq(after.delivery_failed_at, null, 'the bounce outlived the correction that repairs it');
      return 'bounced customer found and their address corrected from the page, bounce cleared';
    });

    await repPage.context().close();

    // ======================================================================
    section('Building a dealer from the page');
    let adminPage;
    await check('A rep drops a logo on a lead and it appears in the Files dialog', async () => {
      adminPage = await newPage('build');
      await signIn(adminPage, USERS.admin);
      await adminPage.click('[data-tab=leads]');
      await adminPage.waitForSelector('#tab-leads [data-leadmore]');
      // Make a lead with a website, so the brand guess has somewhere to look.
      await addLead(adminPage, {
        company_name: 'Hill Country Barns',
        email: 'owner@hillcountry.test',
        contact_name: 'Dale',
        website: `${AUTH_BASE}/prospect-site`,
      });
      await adminPage.click('#leadForm button[type=submit]');
      await adminPage.waitForFunction(() => document.getElementById('tab-leads').textContent.includes('Hill Country Barns'));

      // A real PNG, dropped through the real file input.
      const png = makeLogoPng([46, 94, 58], [196, 122, 43]);
      await leadAction(adminPage, adminPage.locator('#tab-leads tr', { hasText: 'Hill Country Barns' }), 'files');
      await adminPage.waitForSelector('#filePick', { state: 'attached' });
      await adminPage.setInputFiles('#filePick', { name: 'hill-country.png', mimeType: 'image/png', buffer: png });
      // The list of files, not the drop zone's own instructions — which also
      // mention a logo, and would make this wait pass before anything landed.
      await adminPage.waitForSelector('#fileBody table img', { timeout: 20000 });
      const shown = await adminPage.$$eval('#fileBody table img', (els) => els.length);
      assert(shown === 1, `one file previewed, saw ${shown}`);
      assert((await adminPage.textContent('#fileBody table')).includes('hill-country.png'), 'under its own name');

      // The check that matters: the bytes are really at the URL the dealer's
      // page would load them from, not on this service's disk.
      const [row] = await sql(`select public_url, kind, size_bytes from rep_lead_files order by created_at desc limit 1`);
      eq(row.kind, 'logo', 'stored as their logo');
      assert(row.public_url.includes('/storage/v1/object/public/'), `url: ${row.public_url}`);
      const fetched = await fetch(row.public_url);
      eq(fetched.status, 200, 'the stored file is readable at its own URL');
      eq(fetched.headers.get('content-type'), 'image/png', 'and is still a PNG');

      await adminPage.click('#cancelDlg');
      await adminPage.waitForFunction(() => !document.getElementById('dlg').open);
      // Closing the dialog also refreshes the list behind it; let that settle
      // before the next check starts clicking rows.
      await adminPage.waitForSelector('#tab-leads table tbody tr');
      await adminPage.waitForTimeout(300);
      return `${row.size_bytes} bytes readable at its public URL`;
    });

    let hillLeadId;
    await check('Marking it won puts it on the Build dashboards tab, and no dealer exists yet', async () => {
      const tenantsBefore = (await sql('select count(*)::int n from tenants'))[0].n;
      await adminPage.locator('#tab-leads tr', { hasText: 'Hill Country Barns' }).locator('[data-win]').click();
      await adminPage.waitForSelector('#winForm');
      await adminPage.selectOption('#winForm [name=closed_by_rep_id]', { label: 'Alice Rep' });
      await adminPage.click('#winForm button[type=submit]');
      await adminPage.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Marked won'));
      eq((await sql('select count(*)::int n from tenants'))[0].n, tenantsBefore, 'no dealer yet');
      await adminPage.click('[data-tab=builds]');
      await adminPage.waitForSelector('#tab-builds [data-build]');
      const text = await adminPage.textContent('#tab-builds');
      assert(text.includes('Hill Country Barns') && text.includes('Alice Rep'), text.slice(0, 200));
      [{ id: hillLeadId }] = await sql(`select id from rep_leads where company_name = 'Hill Country Barns'`);
      return 'in the queue, with the rep who closed it';
    });

    await check('The review screen guesses their colours, shows where from, and previews their page', async () => {
      // The queue holds more than this one, so pick its row by name rather
      // than taking whatever happens to be first.
      await adminPage.locator('#tab-builds tr', { hasText: 'Hill Country Barns' }).locator('[data-build]').click();
      await adminPage.waitForSelector('#buildForm');
      const primary = await adminPage.inputValue('[data-hex="primaryColor"]');
      const accent = await adminPage.inputValue('[data-hex="accentColor"]');
      const why = await adminPage.textContent('#dlg .notice');
      // The logo was uploaded, so it wins: these are the planted colours.
      assert(primary.toUpperCase() === '#2E5E3A', `main colour from the logo: expected #2E5E3A, got ${primary}. The screen said: ${why}`);
      eq(accent.toUpperCase(), '#C47A2B', 'accent, from the logo');
      const notice = await adminPage.textContent('#dlg .notice');
      assert(/Guessed from/.test(notice), `notice: ${notice}`);
      // The preview is actually painted in that colour, in the places the
      // real customer page puts it: the page itself is --primary and the
      // card floating on it is --bg.
      const paint = await adminPage.evaluate(() => ({
        page: getComputedStyle(document.getElementById('previewBody')).backgroundColor,
        card: getComputedStyle(document.getElementById('previewCard')).backgroundColor,
        name: getComputedStyle(document.getElementById('previewName')).color,
        button: getComputedStyle(document.getElementById('previewBtn')).backgroundColor,
      }));
      eq(paint.page, 'rgb(46, 94, 58)', 'the preview page is their colour');
      eq(paint.name, 'rgb(46, 94, 58)', 'and so is their name on the card');
      eq(paint.button, 'rgb(46, 94, 58)', 'and the button they will press');
      assert(paint.card !== paint.page, `the card has to stand off the page: both ${paint.card}`);

      // The logo the rep uploaded is ON the preview, not merely in the box.
      // It used to be drawn only when the lead already had one, so a logo
      // that arrived from a re-read had nowhere to appear at all.
      const logo = await adminPage.evaluate(() => {
        const img = document.getElementById('previewLogo');
        return { shown: img && getComputedStyle(img).display !== 'none', src: img ? img.getAttribute('src') : null };
      });
      assert(logo.shown, 'the logo is not on the preview');
      assert(logo.src && logo.src.includes('/storage/'), `preview logo src: ${logo.src}`);
      const card = await adminPage.inputValue('#buildForm [name=reward]');
      eq(card, '50', 'the card defaults to $50');
      return `${primary} / ${accent}, preview painted, "${notice.slice(0, 60)}…"`;
    });

    await check('Correcting a colour repaints the preview before anything is built', async () => {
      await adminPage.fill('[data-hex="primaryColor"]', '#123456');
      await adminPage.dispatchEvent('[data-hex="primaryColor"]', 'input');
      await adminPage.waitForFunction(() => getComputedStyle(document.getElementById('previewBody')).backgroundColor === 'rgb(18, 52, 86)');

      // The page background is its own control and lands on the card, so a
      // dealer can be given a cream card on a navy page the way 50.'s own
      // pages look -- and Joseph can see that before he builds it.
      await adminPage.fill('[data-hex="bg"]', '#FFF8E7');
      await adminPage.dispatchEvent('[data-hex="bg"]', 'input');
      await adminPage.waitForFunction(() => getComputedStyle(document.getElementById('previewCard')).backgroundColor === 'rgb(255, 248, 231)');
      return 'typed a hex for the page and one for the card, the preview followed both';
    });

    await check('Clearing the logo address takes the picture off the preview', async () => {
      // The other half of the same bug: a logo that stops being valid has to
      // stop being shown, or Joseph approves a dealer against a picture that
      // is no longer coming from anywhere.
      const before = await adminPage.inputValue('#buildForm [name=logoUrl]');
      assert(before, 'no logo to clear');
      await adminPage.fill('#buildForm [name=logoUrl]', '');
      await adminPage.waitForFunction(() => {
        const img = document.getElementById('previewLogo');
        const none = document.getElementById('previewNoLogo');
        return img && getComputedStyle(img).display === 'none' && none && getComputedStyle(none).display !== 'none';
      }, { timeout: 5000 });

      // And putting it back brings it back, so the build below is unchanged.
      await adminPage.fill('#buildForm [name=logoUrl]', before);
      await adminPage.waitForFunction(() => {
        const img = document.getElementById('previewLogo');
        return img && getComputedStyle(img).display !== 'none';
      }, { timeout: 5000 });
      return 'cleared it and the picture went; put it back and it returned';
    });

    await check('Building creates the dealer with the corrected colour and a $25 card, and emails both people', async () => {
      await adminPage.fill('#buildForm [name=reward]', '25');
      const mailBefore = sentMail.length;
      await adminPage.click('#doBuild');
      await adminPage.waitForFunction(() => document.getElementById('appMsg').textContent.includes('dashboard is built'));
      const [t] = await sql(`select slug, name, branding, reward_amount_cents from tenants where slug like 'hill-country%'`);
      eq(t.branding.primaryColor, '#123456', 'Joseph\'s correction went in, not the guess');
      eq(t.reward_amount_cents, 2500, 'the $25 card');
      assert(t.branding.logoUrl && t.branding.logoUrl.includes('/storage/'), `logo: ${t.branding.logoUrl}`);
      const fresh = sentMail.slice(mailBefore);
      assert(fresh.some((m) => m.To === 'owner@hillcountry.test'), 'the dealer was emailed');
      assert(fresh.some((m) => m.To === 'alice@x.test' && /is live/.test(m.Subject)), 'the rep was told');
      const dealerMail = fresh.find((m) => m.To === 'owner@hillcountry.test');
      // The email names the card as well as the amount now, so this is
      // "$25 electronic gift card" by default and whatever the dealer calls
      // it otherwise. Both halves asserted, loosely joined.
      assert(/\$25 [a-z ]*gift card/.test(dealerMail.TextBody),
        `their own card amount and its name are in the email: ${dealerMail.TextBody}`);
      assert(!/password is|temporary password/i.test(dealerMail.TextBody), 'no password was emailed');
      return `${t.name} (${t.slug}) built, $25 card, both emailed`;
    });

    await check('It leaves the queue, and the others in it are untouched', async () => {
      await adminPage.waitForFunction(() => !document.getElementById('tab-builds').textContent.includes('Hill Country Barns'));
      const [lead] = await sql('select build_status, tenant_id from rep_leads where id = $1', [hillLeadId]);
      eq(lead.build_status, 'built', 'built');
      assert(lead.tenant_id, 'and pointed at its dealer');
      const stillWaiting = await sql(`select company_name from rep_leads where build_status = 'awaiting_approval'`);
      assert(!stillWaiting.some((r) => r.company_name === 'Hill Country Barns'), 'it is out of the queue');
      return `built; ${stillWaiting.length} other(s) still waiting, untouched`;
    });

    await check('A rep cannot read or change what any dealer pays, even asking the API directly', async () => {
      // The pricing routes reach another tenant's row with the service role,
      // which is precisely what RLS exists to prevent — so the admin check in
      // front of them is the only guard, and a rep has to be bounced by the
      // API itself, not merely shown no button.
      const [dealer] = await sql(`select id from tenants where slug = 'dealer-a'`);
      const alice = { email: 'alice@x.test' };
      const read = await apiAs(alice, `/rep-dealers/${dealer.id}/pricing`);
      const write = await apiAs(alice, `/rep-dealers/${dealer.id}/pricing`, {
        method: 'PATCH', body: JSON.stringify({ referral_fee_cents: 1 }),
      });
      eq(read.status, 403, `rep GET: ${JSON.stringify(read.body)}`);
      eq(write.status, 403, `rep PATCH: ${JSON.stringify(write.body)}`);
      const [t] = await sql('select referral_fee_cents from tenants where id = $1', [dealer.id]);
      assert(t.referral_fee_cents !== 1, 'a rep changed a dealer\'s fee');
      return `rep refused: GET ${read.status}, PATCH ${write.status}`;
    });

    await check('The helper and a rep never see the Build dashboards tab at all', async () => {
      for (const who of [USERS.helper, { email: 'alice@x.test' }]) {
        const p = await newPage('no-builds');
        await signIn(p, who);
        const t = await tabNames(p);
        assert(!t.includes('Build dashboards'), `${who.email} sees: ${t}`);
        await p.context().close();
      }
      return 'no Build dashboards tab for either';
    });
    await adminPage.context().close();

    // ======================================================================
    section('Following the emailed link, the way a real rep does');
    // The thing that actually broke in production: Supabase hands the session
    // back in the URL's FRAGMENT, which never reaches a server. A page that
    // does not read it shows a sign-in form to someone who has no password
    // yet. These checks walk that exact path.
    await check('Landing on /reps from the link shows a "choose a password" box, not a sign-in form', async () => {
      // A rep of this section's own, because Bob was switched off earlier and
      // a switched-off rep cannot be invited — correctly.
      const adminToken = auth.mintToken(USERS.admin);
      const callApi = async (path, body) => {
        const r = await fetch(`${API_ORIGIN}/api${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify(body || {}),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      };
      const made = await callApi('/reps', { name: 'Dana Rep', email: 'dana@x.test' });
      eq(made.status, 201, 'rep created');
      const invited = await callApi(`/reps/${made.body.id}/invite`);
      eq(invited.status, 200, `invite: ${JSON.stringify(invited.body)}`);

      // Dana's account now exists with NO password, exactly as after an invite.
      const token = auth.mintToken({ id: auth.userIdFor('dana@x.test'), email: 'dana@x.test' });

      const p = await newPage('from-link');
      await p.goto(`${PAGE}#access_token=${token}&refresh_token=r1&type=recovery&expires_in=3600`);
      await p.waitForSelector('#setPwBox:not(.hide)', { timeout: 10000 });
      assert(await p.isHidden('#loginBox'), 'the sign-in form is out of the way');
      assert(await p.isHidden('#app'), 'and the app is not open yet');
      assert((await p.textContent('#setPwWho')).includes('dana@x.test'), 'it says who they are');

      // The session must not be left sitting in the address bar.
      const url = p.url();
      assert(!url.includes('access_token'), `the token is still in the URL: ${url}`);
      global.__linkPage = p;
      return 'set-password box shown, address bar cleaned';
    });

    await check('Mismatched passwords are caught before anything is sent', async () => {
      const p = global.__linkPage;
      await p.fill('#newPw', 'danas-new-password');
      await p.fill('#newPw2', 'something-else');
      await p.click('#setPwBtn');
      await p.waitForFunction(() => document.getElementById('setPwMsg').textContent.includes('do not match'));
      // And the account still has no password.
      const signIn = await fetch(`${AUTH_BASE}/auth/v1/token?grant_type=password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'dana@x.test', password: 'danas-new-password' }),
      });
      eq(signIn.status, 400, 'still no password set');
      return 'told plainly, nothing sent';
    });

    await check('Choosing a password signs them straight in, and works again next time', async () => {
      const p = global.__linkPage;
      await p.fill('#newPw', 'danas-new-password');
      await p.fill('#newPw2', 'danas-new-password');
      await p.click('#setPwBtn');
      await p.waitForSelector('#app:not(.hide) nav.tabs button', { timeout: 10000 });
      const tabs = await tabNames(p);
      eqArr(tabs, ['Calendar', 'My leads', 'Calls', 'My dealers', 'My money'], 'she lands in her own pipeline');

      // And the password really is set: an ordinary sign-in works now.
      const signIn = await fetch(`${AUTH_BASE}/auth/v1/token?grant_type=password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'dana@x.test', password: 'danas-new-password' }),
      });
      eq(signIn.status, 200, 'she can sign in normally from now on');
      await p.context().close();
      return 'straight into his pipeline; the password works on its own afterwards';
    });

    await check('An expired or already-used link says so instead of failing silently', async () => {
      const p = await newPage('bad-link');
      await p.goto(`${PAGE}#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`);
      await p.waitForFunction(() => document.getElementById('loginMsg').classList.contains('show'));
      const msg = await p.textContent('#loginMsg');
      assert(/invalid or has expired/i.test(msg), `message: ${msg}`);
      assert(/fresh link/i.test(msg), 'and says what to do about it');
      assert(!p.url().includes('error'), 'the address bar is cleaned');
      await p.context().close();
      return msg;
    });

    // ======================================================================
    section('Reports, in the browser');
    let coPage;
    await check('A rep\'s name opens their year, with bars and a conversion ring drawn', async () => {
      coPage = await newPage('reports');
      await signIn(coPage, USERS.admin);
      await coPage.click('[data-tab=reps]');
      await coPage.waitForSelector('#tab-reps [data-report]');
      await coPage.locator('#tab-reps tr', { hasText: 'Alice Rep' }).locator('[data-report]').click();
      await coPage.waitForSelector('#dlg svg.chart');
      const charts = await coPage.$$eval('#dlg svg.chart', (els) => els.length);
      assert(charts >= 2, `charts drawn: ${charts}`);
      // Twelve month labels, so a quiet month is a gap in the chart, not missing.
      const labels = await coPage.$$eval('#dlg svg.chart text', (els) => els.map((e) => e.textContent));
      for (const m of ['Jan', 'Jun', 'Dec']) assert(labels.includes(m), `missing ${m}: ${labels.join(',')}`);
      // The bars are real rectangles with real heights, not an empty frame.
      const bars = await coPage.$$eval('#dlg svg.chart rect', (els) => els.filter((e) => Number(e.getAttribute('height')) > 1).length);
      assert(bars > 0, 'no bars have any height');
      const text = (await coPage.textContent('#dlg')).replace(/\s+/g, ' ');
      // "Won" and "signed on and paying" are two different numbers now: a
      // company can be won and then never pay, and a report that stops at
      // Won cannot show that.
      assert(/Companies won in/.test(text) && /signed on and paying/.test(text) && /Conversion/.test(text), text.slice(0, 220));
      assert(/of wins paid/.test(text), `no won-to-paid rate: ${text.slice(0, 220)}`);
      await coPage.click('#cancelDlg');
      return `${charts} charts, ${bars} bars with height`;
    });

    await check('The Finances tab shows money in, money out and profit, and says what is estimated', async () => {
      await coPage.click('[data-tab=company]');
      await coPage.waitForSelector('#tab-company svg.chart');
      const text = (await coPage.textContent('#tab-company')).replace(/\s+/g, ' ');
      assert(/Taken in/.test(text) && /Cost to run/.test(text) && /Profit/.test(text), text.slice(0, 200));
      assert(/estimate/i.test(text), 'it says the card fee is an estimate');
      // The seeded costs have no amounts, and the page says so rather than
      // quietly reporting a profit that is too good.
      assert(/no amount yet/.test(text), 'it warns the profit is overstated');
      assert(/not set/.test(text), 'and marks each unpriced row');
      const charts = await coPage.$$eval('#tab-company svg.chart', (e) => e.length);
      assert(charts >= 2, `charts: ${charts}`);
      return `${charts} charts; unpriced costs flagged`;
    });

    await check('Pricing a cost on the page changes the profit on the page', async () => {
      const profitBefore = await coPage.$$eval('#tab-company .stat b', (b) => b[2].textContent);
      await coPage.locator('#tab-company tr', { hasText: 'Postmark' }).locator('[data-editexp]').click();
      await coPage.waitForSelector('#expForm');
      await coPage.fill('#expForm [name=amount]', '15');
      await coPage.fill('#expForm [name=started_on]', `${new Date().getFullYear()}-01-01`);
      await coPage.click('#expForm button[type=submit]');
      await coPage.waitForFunction((was) => {
        const b = document.querySelectorAll('#tab-company .stat b');
        return b.length > 2 && b[2].textContent !== was;
      }, profitBefore);
      const [, , profitAfter] = await coPage.$$eval('#tab-company .stat b', (b) => b.map((x) => x.textContent));
      assert(profitAfter !== profitBefore, `profit did not move: ${profitBefore}`);
      const [row] = await sql(`select amount_cents from platform_expenses where name = 'Postmark'`);
      eq(row.amount_cents, 1500, 'saved to the database too');
      return `profit ${profitBefore} -> ${profitAfter} after pricing Postmark at $15`;
    });

    await check('Neither the helper nor a rep can open the Finances tab', async () => {
      for (const who of [USERS.helper, { email: 'alice@x.test' }]) {
        const p = await newPage('no-company');
        await signIn(p, who);
        const t = await tabNames(p);
        assert(!t.includes('Finances'), `${who.email} sees: ${t}`);
        await p.context().close();
      }
      // And not by asking the API directly either.
      const out = await coPage.evaluate(async (base) => {
        const s = JSON.parse(localStorage.getItem('fifty:reps-session'));
        void s;
        return base;
      }, API_ORIGIN);
      void out;
      const r = await fetch(`${API_ORIGIN}/api/reports/company`, { headers: { Authorization: `Bearer ${auth.mintToken(USERS.helper)}` } });
      eq(r.status, 403, 'helper, straight at the API');
      return 'no Finances tab for either; the API refuses the helper too';
    });
    await coPage.context().close();

    section('Page health');
    await check('No script errors or failed API calls were logged in the browser', async () => {
      assert(consoleErrors.length === 0, consoleErrors.join('\n'));
    });
    await check('A lead row keeps at most four buttons, and the rest live behind More', async () => {
      const cp = await newPage('admin');
      try {
        await signIn(cp, USERS.admin);
        await cp.click('[data-tab=leads]');
        await cp.waitForSelector('#tab-leads tr[data-search]');
        // Seven buttons covered the Email, Date and Status columns even on a
        // full-width screen, and buried the row entirely on a narrow one.
        // This is the guard: the next action added to a lead goes behind
        // More, not onto the row.
        const counts = await cp.$$eval('#tab-leads tbody tr[data-search]', (rows) =>
          rows.map((r) => {
            const cell = r.querySelector('td.num');
            return cell ? cell.querySelectorAll('button').length : 0;
          }));
        assert(counts.length > 0, 'no lead rows to measure');
        const worst = Math.max(...counts);
        // Four is the full set on an open lead: Edit, Mark won, Lost, More.
        // A won lead carries two. Anything beyond four means a new action
        // went onto the row instead of behind More.
        assert(worst <= 4, `a lead row carries ${worst} buttons; put the extra one behind More`);

        // And More really does reach the others.
        const row = cp.locator('#tab-leads tbody tr[data-search]').first();
        await row.locator('[data-leadmore]').click();
        await cp.waitForSelector('#dlg [data-more]', { timeout: 6000 });
        for (const a of ['wording', 'files', 'followup']) {
          eq(await cp.locator(`#dlg [data-more=${a}]`).count(), 1, `More is missing ${a}`);
        }
        await cp.click('#cancelDlg');
        return `worst row has ${worst} of 4 allowed; More carries wording, files and follow up`;
      } finally {
        await cp.close();
      }
    });

    await check('The branding screen edits wording through the same wizard, and saves only what changed', async () => {
      // There used to be two editors for these 36 fields: the Wording dialog
      // on a lead, and a column of collapsed <details> groups buried in
      // branding. The second one also showed blank placeholders, because the
      // branding endpoint serves COPY_FIELDS without the `generic` fallbacks
      // attached. Both now draw the one wizard off /copy-fields.
      const bp = await newPage('brand');
      let tenantId = null;
      let before = null;
      try {
        await signIn(bp, USERS.admin);
        await bp.click('[data-tab=dealers]');
        await bp.waitForSelector('#tab-dealers [data-brand]');
        tenantId = await bp.$eval('#tab-dealers [data-brand]', (el) => el.dataset.brand);
        [{ branding: before }] = await sql('select branding from tenants where id = $1', [tenantId]);
        await bp.click('#tab-dealers [data-brand]');
        await bp.waitForSelector('#brandForm .wiz');
        const steps = await bp.$$eval('#brandForm [data-wstep]', (els) => els.length);
        assert(steps > 2, `branding shows ${steps} wording step(s)`);
        // The bug this fixes: every box here was blank where the same box on
        // the Wording dialog showed the fallback.
        const blanks = await bp.$$eval('#brandForm [data-wkey]',
          (els) => els.filter((e) => !e.placeholder || e.placeholder.length < 3).map((e) => e.dataset.wkey));
        eq(blanks.length, 0, `boxes with nothing shown in them: ${blanks.join(', ')}`);

        const idx = await bp.$eval('#brandForm [name=copy_leadButton]',
          (el) => +el.closest('[data-wpane]').dataset.wpane);
        await bp.click(`#brandForm [data-wstep="${idx}"]`);
        await bp.waitForSelector(`#brandForm [data-wpane="${idx}"].on`);
        await bp.fill('#brandForm [name=copy_leadButton]', 'Send me the offer');
        await bp.evaluate(() => { document.getElementById('appMsg').textContent = ''; });
        await bp.click('#saveBrand');
        await bp.waitForFunction(() => document.getElementById('appMsg').textContent.includes('Branding saved'),
          null, { timeout: 10000 });

        const [{ branding: after }] = await sql('select branding from tenants where id = $1', [tenantId]);
        eq((after.copy || {}).leadButton, 'Send me the offer', 'the line that was changed');
        // Only the touched line may be sent. Every other box posting its own
        // value would freeze today's fallbacks onto the dealer for good --
        // and a dealer who already has wording would have it overwritten
        // with whatever the boxes happened to be showing.
        const was = (before && before.copy) || {};
        const now = after.copy || {};
        const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])]
          .filter((k) => was[k] !== now[k]).sort();
        eq(changed.join(','), 'leadButton', 'boxes she never touched were saved too');
        return `wizard in branding (${steps} steps), one line changed, ${Object.keys(now).length} stored`;
      } finally {
        if (tenantId) {
          await sql('update tenants set branding = $2 where id = $1',
            [tenantId, before === null ? null : JSON.stringify(before)]);
        }
        await bp.close();
      }
    });

    await check('Joseph can edit any lead, and the edit saves', async () => {
      const ep = await newPage('admin');
      try {
        await signIn(ep, USERS.admin);
        await ep.click('[data-tab=leads]');
        await ep.waitForSelector('#tab-leads tr[data-search]');
        // Its OWN lead, not whichever row happens to be first. Editing a
        // shared fixture row broke three later checks that depend on its
        // contents -- the same mutate-and-don't-restore mistake as the
        // closed-company check, which is why that one uses try/finally.
        const marker = 'Edit Target Co ' + Date.now();
        await sql(`insert into rep_leads (company_name, contact_name, status, found_on)
                   values ($1, 'Target Contact', 'open', current_date)`, [marker]);
        await ep.reload();
        await ep.click('[data-tab=leads]');
        await ep.waitForFunction((m) => document.getElementById('tab-leads').textContent.includes(m),
          marker, { timeout: 10000 });
        const row = ep.locator('#tab-leads tr', { hasText: marker });
        eq(await row.locator('[data-editlead]').count(), 1, 'no Edit button on a lead row');
        await row.locator('[data-editlead]').click();
        await ep.waitForSelector('#editLeadForm');

        // The admin's form offers the rep selector; a rep's must not.
        eq(await ep.locator('#editLeadForm [name=brought_in_by_rep_id]').count(), 1,
          'the admin was not offered "Brought in by"');

        const stamp = 'Edited ' + Date.now();
        await ep.fill('#editLeadForm [name=notes]', stamp);
        await ep.fill('#editLeadForm [name=phone]', '717-555-0101');
        await ep.click('#saveLead');
        await ep.waitForFunction((t) => document.getElementById('tab-leads').textContent.includes(t),
          stamp, { timeout: 8000 });
        // And it is actually in the database, not only on screen.
        const [saved] = await sql(`select notes, phone from rep_leads where notes = $1`, [stamp]);
        assert(saved, 'the edit never reached the database');
        eq(saved.phone, '717-555-0101', 'the phone did not save');
        return 'edited a lead as admin; notes and phone persisted';
      } finally {
        await sql(`delete from rep_leads where company_name like 'Edit Target Co %'`);
        await ep.close();
      }
    });

    await check('The Companies tab shows which dealers have gone quiet, and the helper sees no billing state', async () => {
      const ap = await newPage('admin');
      try {
        await signIn(ap, USERS.admin);
        await ap.click('[data-tab=dealers]');
        await ap.waitForSelector('#tab-dealers tr[data-tenant]');
        const text = await ap.textContent('#tab-dealers');
        // Every company must say something about its activity -- silence is
        // what the old tab did, and a dealer who stopped referring months ago
        // looked exactly like one referring every week.
        assert(/No invites sent yet|No referrals yet|Last referral/.test(text),
          `no activity line anywhere on the tab: ${text.slice(0, 200)}`);
        assert(/invited/.test(text) || /No invites sent yet/.test(text), 'no invite figure shown');

        // The renewal date and the card state are billing, so they are the
        // admin's alone. A rep or the helper must see neither.
        const hp = await newPage('helper');
        try {
          await signIn(hp, USERS.helper);
          await hp.click('[data-tab=dealers]');
          await hp.waitForSelector('#tab-dealers tr[data-tenant]');
          const htext = await hp.textContent('#tab-dealers');
          assert(!/Renews /.test(htext), 'the helper can see a renewal date');
          assert(!/No card on file/.test(htext), 'the helper can see the card state');
          // But she keeps the activity, which is the useful half.
          assert(/No invites sent yet|No referrals yet|Last referral/.test(htext),
            'the helper lost the activity line too');
          assert(!/\$/.test(htext), `a dollar sign reached the helper: ${htext.match(/.{20}\$.{20}/)}`);
        } finally {
          await hp.close();
        }
        return 'activity shown to both; renewal date and card state admin-only';
      } finally {
        await ap.close();
      }
    });

    await check('A rejected save keeps the dialog, the typing, and shows why', async () => {
      // Every one of these handlers used to do flash(err.message) then
      // closeDialog(): the form vanished with everything in it, and the
      // reason was written into the page behind the modal backdrop where it
      // could not be read. The cost of a server-side rejection was retyping
      // the whole thing while not knowing what was wrong.
      const dp = await newPage('admin');
      try {
      await signIn(dp, USERS.admin);
      await dp.click('[data-tab=company]');
      await dp.waitForSelector('#addExpense');
      await dp.click('#addExpense');
      await dp.waitForSelector('#expForm');

      // An amount the server refuses: negative money.
      await dp.fill('#expForm [name=name]', 'A cost worth keeping');
      await dp.fill('#expForm [name=amount]', '-5');
      await dp.fill('#expForm [name=notes]', 'notes I do not want to retype');
      await dp.evaluate(() => {
        // The number input's own min=0 would block submission client-side, so
        // this clears that to exercise the SERVER's rejection, which is the
        // path that used to discard the form.
        document.querySelector('#expForm [name=amount]').removeAttribute('min');
      });
      await dp.click('#expForm button[type=submit]');
      await dp.waitForTimeout(600);

      assert(await dp.locator('#expForm').count() === 1, 'the dialog closed and took the form with it');
      eq(await dp.inputValue('#expForm [name=name]'), 'A cost worth keeping', 'the name was lost');
      eq(await dp.inputValue('#expForm [name=notes]'), 'notes I do not want to retype', 'the notes were lost');
      const shown = await dp.locator('#dlg [data-dlg-msg]').count();
      eq(shown, 1, 'no reason was shown inside the dialog');
      const msg = (await dp.textContent('#dlg [data-dlg-msg]')).trim();
      assert(msg.length > 0, 'the in-dialog message is empty');

      await dp.click('#cancelDlg');
      return `dialog stayed open, both fields kept, reason shown: "${msg.slice(0, 48)}"`;
      } finally {
        await dp.close();
      }
    });

    await check('Search hides rows at phone width, not only on desktop', async () => {
      // tbody tr{display:block} in the phone media query is an author rule,
      // so it beat the browser's [hidden]{display:none}. Search set
      // tr.hidden and every row stayed on screen while the counter claimed
      // "3 of 412". Desktop was fine, which is why nobody caught it.
      const phone = await newPage('admin');
      try {
        await phone.setViewportSize({ width: 390, height: 844 });
        await signIn(phone, USERS.admin);
        await phone.click('[data-tab=leads]');
        await phone.waitForSelector('#tab-leads tr[data-search]');
        // Won leads are hidden by default; reveal them so there are several
        // rows to filter. One row cannot prove a filter did anything.
        await revealWonLeads(phone);
        const visible = () => phone.$$eval('#tab-leads tbody tr[data-search]', (rows) =>
          rows.filter((r) => r.offsetParent !== null || r.offsetHeight > 0).length);
        const before = await visible();
        assert(before > 1, `need several rows to test filtering, saw ${before}`);

        // Wait for the filter to settle, not a fixed sleep: the tab refetches
        // and redraws when opened, and I had this exact race in another check
        // ten minutes ago. A sleep here passes or fails on machine speed.
        await phone.fill('#tab-leads .searchbox', 'zzzznothingmatchesthis');
        await phone.waitForFunction(() => {
          const rows = Array.from(document.querySelectorAll('#tab-leads tbody tr[data-search]'));
          return rows.length > 0 && rows.every((r) => r.offsetParent === null && r.offsetHeight === 0);
        }, { timeout: 5000 }).catch(() => {});
        eq(await visible(), 0, 'rows stayed on screen at 390px while the search matched nothing');

        await phone.fill('#tab-leads .searchbox', '');
        await phone.waitForFunction((n) => {
          const rows = Array.from(document.querySelectorAll('#tab-leads tbody tr[data-search]'));
          return rows.filter((r) => r.offsetParent !== null || r.offsetHeight > 0).length === n;
        }, before, { timeout: 5000 }).catch(() => {});
        eq(await visible(), before, 'clearing the box did not bring the rows back');
        return `${before} rows at 390px, all hidden by a non-matching search and all back after clearing`;
      } finally {
        await phone.close();
      }
    });

    await check('An in-house company gets the same Pricing screen as everyone else', async () => {
      // It used to get none, because it is never charged. That left the one
      // screen a company is managed from unreachable for the three in-house
      // ones -- including the longest invited list on the platform -- to
      // protect a number that could not be charged anyway. Same screen for
      // everyone now, saying plainly that the amounts are display-only here.
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      try {
        await signIn(p, USERS.admin);
        await p.click('[data-tab=dealers]');
        const row = p.locator(`tr[data-tenant="${tenants['good-steward-structures'].id}"]`);
        await row.locator('[data-price]').waitFor({ timeout: 10000 });
        await row.locator('[data-price]').click();
        await p.waitForSelector('#dlg [name=invite_followup_months]', { timeout: 10000 });

        const shape = await p.evaluate(() => ({
          heading: document.querySelector('#dlg h3').textContent,
          prices: document.querySelectorAll('#dlg [name^="price_"]').length,
          fulfilment: document.querySelectorAll('#dlg [name="reward_fulfillment"]').length,
          cardCost: document.querySelectorAll('#dlg [name="charge_card_cost"]').length,
          followup: document.querySelectorAll('#dlg [name="invite_followup_months"]').length,
          note: (document.querySelector('#dlg p.muted') || {}).textContent || '',
        }));
        assert(/^What .* pays$/.test(shape.heading), `heading: ${shape.heading}`);
        assert(shape.prices > 0, 'no price boxes on an in-house company');
        eq(shape.fulfilment, 1, 'no gift-card fulfilment control');
        // Deliberately gone: who pays for the cards follows who sends them.
        eq(shape.cardCost, 0, 'the card-cost checkbox is back');
        eq(shape.followup, 1, 'the follow-up control is missing');
        // The screen has to say the amounts cannot be charged here, or a
        // zero on it reads as a price rather than as the truth.
        assert(/nothing is ever charged to this company/.test(shape.note), `note: ${shape.note}`);

        await p.selectOption('#dlg [name="invite_followup_months"]', '6');
        await p.click('#savePricing');
        await p.waitForSelector('#dlg', { state: 'hidden', timeout: 10000 }).catch(() => {});
        await p.waitForTimeout(300);
        const [t] = await sql('select invite_followup_months from tenants where id = $1',
          [tenants['good-steward-structures'].id]);
        eq(t.invite_followup_months, 6, 'the interval saved');
        return `in-house row opens the ordinary Pricing screen, marked display-only; interval saved as ${t.invite_followup_months} months`;
      } finally {
        await sql('update tenants set invite_followup_months = null where id = $1',
          [tenants['good-steward-structures'].id]).catch(() => {});
        await ctx.close();
      }
    });

    await check('The Logins dialog fits the dialog holding it, checkboxes and all', async () => {
      // Third time this shape of bug has turned up: a table whose global
      // 640px minimum is wider than the box it sits in, so the sticky button
      // column lands on top of the column beside it. Here that column is the
      // checkbox saying who gets the gift-card email, which would be covered
      // by Resend and Remove with nothing to show anything was wrong.
      // Its own context: by this point in the suite the shared page has been
      // closed, and reusing it fails with "target page has been closed"
      // rather than anything to do with the layout.
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      try {
      await signIn(p, USERS.admin);
      await p.click('[data-tab=dealers]');
      await p.waitForSelector('#tab-dealers [data-logins]');
      await p.click('#tab-dealers [data-logins]');
      await p.waitForSelector('#dlg [data-alert]', { timeout: 10000 });
      const m = await p.evaluate(() => {
        const wrap = document.querySelector('#dlg .tablewrap');
        const table = wrap.querySelector('table');
        const box = wrap.getBoundingClientRect();
        const ticks = [...document.querySelectorAll('#dlg [data-alert]')].map((el) => {
          const r = el.getBoundingClientRect();
          // What is actually painted at the checkbox's own centre. If the
          // sticky column is over it, this is not the checkbox.
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { width: Math.round(r.width), covered: hit !== el && !el.contains(hit) };
        });
        return {
          over: Math.round(table.getBoundingClientRect().width - wrap.clientWidth),
          dialog: Math.round(document.getElementById('dlg').getBoundingClientRect().width),
          wrap: Math.round(box.width),
          ticks,
        };
      });
      assert(m.ticks.length > 0, 'no checkboxes in the dialog to test');
      assert(m.over <= 1, `table is ${m.over}px wider than the ${m.wrap}px dialog body`);
      for (const t of m.ticks) {
        assert(t.width > 0, 'a checkbox has no width');
        assert(!t.covered, 'a checkbox is painted over by the buttons beside it');
      }
      return `${m.ticks.length} checkboxes, all clickable; table fits the ${m.dialog}px dialog with ${m.over}px to spare`;
      } finally {
        await ctx.close();
      }
    });

    await check('Every table fits inside its card at every width above the card breakpoint', async () => {
      // The leads table was 1061px of content inside a 1046px card. Nothing
      // errored: the sticky action column simply sat on top of the Status
      // column, so the heading and the open/won pills were cut off at the
      // right edge. A measurement, not an eyeball -- and it reports the
      // column widths when it fails, so the next person sees the cause.
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      try {
        await signIn(p, USERS.admin);
        const worst = [];
        // Leads and Companies are the two Joseph reads across; both are meant
        // to fit. Reps is not: nine columns, two of them long headings, and it
        // genuinely cannot fit 861px. That one is meant to scroll sideways
        // under its sticky button column, and the check above -- "At a narrow
        // window the Resend login button is still reachable" -- is what proves
        // the sticky column holds up when it does.
        for (const tab of ['leads', 'dealers']) {
          await p.click(`[data-tab=${tab}]`);
          await p.waitForSelector(`#tab-${tab} table`);
          // Won leads carry the extra "Won by" column, which is the widest
          // the leads table ever gets. Measuring it hidden tests the easy case.
          if (tab === 'leads') await revealWonLeads(p);
          // 861 is one pixel above the card breakpoint: below it the rows are
          // cards and there is no table to overflow.
          for (const width of [861, 900, 980, 1024, 1200]) {
            await p.setViewportSize({ width, height: 900 });
            await p.waitForFunction(() => true);
            await p.waitForTimeout(80);
            const m = await p.evaluate((sel) => {
              const wrap = document.querySelector(sel);
              if (!wrap) return null;
              const table = wrap.querySelector('table');
              const ths = [...wrap.querySelectorAll('thead th')];
              return {
                wrap: wrap.clientWidth,
                table: Math.round(table.getBoundingClientRect().width),
                cols: ths.map((th) => `${(th.textContent || '(actions)').trim() || '(actions)'} ${Math.round(th.getBoundingClientRect().width)}px`),
              };
            }, `#tab-${tab} .tablewrap`);
            if (!m) continue;
            const over = m.table - m.wrap;
            worst.push(`${tab}@${width}: ${over}`);
            assert(over <= 1,
              `${tab} at ${width}px: table is ${m.table}px inside a ${m.wrap}px card (${over}px over). Columns: ${m.cols.join(', ')}`);
          }
        }
        return `no overflow on leads or dealers at 861/900/980/1024/1200px (${worst.length} measurements)`;
      } finally {
        await ctx.close();
      }
    });

    await check('A lead row keeps its buttons in a block, not a single column', async () => {
      // Making the table fit squeezed the action column to 160px, which put
      // Edit, Mark won, Lost and More nearly one per line and made every row
      // 118px tall -- four leads on a screen. The column now asks for 176px,
      // which is Edit + Mark won on one line and Lost + More on the next.
      // The seeded leads are short -- "Dealer A", no notes -- which leaves the
      // table slack to hand the action column, and it came out 264px wide
      // whether the fix was there or not. This check passed without the fix
      // until I reinstated the bug and watched it stay green. What squeezed
      // the column on Joseph's page was real content: a long company name, a
      // real email, a line of notes. So this makes a row like that first.
      const marker = 'Mill Craft Barns and Outdoor Structures ' + Date.now();
      await sql(`insert into rep_leads (company_name, contact_name, phone, email, website, notes, status, found_on)
                 values ($1, 'Jonathan Hostetler', '(717) 555-0188',
                         'jonathan@millcraftbarnsandstructures.com',
                         'millcraftbarnsandstructures.com',
                         'Called twice, asked for pricing on the 12x24 with a dormer', 'open', current_date)`,
                [marker]);
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      try {
        await signIn(p, USERS.admin);
        await p.click('[data-tab=leads]');
        await p.waitForFunction((m) => document.getElementById('tab-leads').textContent.includes(m),
          marker, { timeout: 10000 });
        const shape = await p.evaluate(() => {
          const rows = [...document.querySelectorAll('#tab-leads tbody tr[data-search]')].filter((r) => !r.hidden);
          let worst = { lines: 0, count: 0, width: 0, labels: '' };
          for (const r of rows) {
            const td = r.lastElementChild;
            const btns = [...td.querySelectorAll('button')];
            if (btns.length < 2) continue;
            // Count lines by vertical overlap, not by bucketing the tops. The
            // secondary buttons carry a border and stand two pixels taller
            // than the primary one, so bucketing reported one line too many
            // and failed a layout that was fine.
            const rects = btns.map((b) => b.getBoundingClientRect()).sort((a, b) => a.top - b.top);
            let lines = 1;
            let cur = rects[0];
            for (const r of rects.slice(1)) {
              if (r.top >= cur.bottom - 2) { lines++; cur = r; }
            }
            if (lines > worst.lines) {
              worst = { lines, count: btns.length, width: Math.round(td.getBoundingClientRect().width),
                        labels: btns.map((b) => b.textContent).join('/'),
                        // What the buttons actually measure here, so a failure
                        // says how much room they need instead of leaving the
                        // next person to guess at the number again.
                        sizes: btns.map((b) => b.textContent + ' ' + Math.round(b.getBoundingClientRect().width) + 'px').join(', '),
                        pad: getComputedStyle(td).paddingLeft + '+' + getComputedStyle(td).paddingRight };
            }
          }
          return worst;
        });
        assert(shape.count >= 3, `need a row with several buttons to test this, worst had ${shape.count}`);
        assert(shape.lines <= 2,
          `${shape.count} buttons fell onto ${shape.lines} lines in a ${shape.width}px column (padding ${shape.pad}). Buttons: ${shape.sizes}`);
        // State the precondition rather than trusting it: if the column is
        // roomy the two-line result proves nothing, which is exactly how this
        // check first passed against the bug it was written for.
        assert(shape.width <= 200,
          `the action column came out ${shape.width}px wide, so nothing was competing for the space — this proves nothing`);
        return `worst row: ${shape.count} buttons (${shape.labels}) on ${shape.lines} line(s) in a ${shape.width}px column`;
      } finally {
        await ctx.close();
        await sql('delete from rep_leads where company_name = $1', [marker]).catch(() => {});
      }
    });

    await check('As cards, every field carries its own column heading', async () => {
      // At 700px the rows become cards and the headings are gone, so a cell
      // without a data-label is a value with nothing saying what it is:
      // "not yet" on its own, or two identical rep dropdowns with nothing
      // telling Closed by from Onboarded by.
      const ctx = await browser.newContext({ viewport: { width: 700, height: 1000 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      try {
        await signIn(p, USERS.admin);
        const seen = [];
        for (const [tab, want] of [['leads', ['Contact', 'Brought in by', 'Found', 'Status']],
                                   ['dealers', ['Activated', 'Closed by', 'Onboarded by']]]) {
          await p.click(`[data-tab=${tab}]`);
          await p.waitForSelector(`#tab-${tab} tbody tr`);
          if (tab === 'leads') await revealWonLeads(p);
          await p.waitForTimeout(120);
          const labels = await p.$$eval(`#tab-${tab} tbody tr[data-search] td[data-label]`,
            (tds) => [...new Set(tds.map((t) => t.getAttribute('data-label')))]);
          for (const w of want) {
            assert(labels.includes(w), `${tab}: no cell labelled "${w}" — saw ${labels.join(', ') || '(none)'}`);
          }
          // Every cell between the name and the buttons needs one. The first
          // cell is the heading of the card and the last holds the buttons.
          const unlabelled = await p.$$eval(`#tab-${tab} tbody tr[data-search]`, (rows) => {
            const out = [];
            for (const r of rows) {
              if (r.hidden || r.offsetHeight === 0) continue;
              const tds = [...r.children];
              tds.slice(1, -1).forEach((td, i) => {
                if (td.offsetHeight === 0) return;           // .nomob, or an empty cell
                if (!td.hasAttribute('data-label')) out.push(`cell ${i + 2}: ${td.textContent.trim().slice(0, 30)}`);
              });
            }
            return [...new Set(out)];
          });
          eq(unlabelled.length, 0, `${tab}: unlabelled card fields — ${unlabelled.join(' | ')}`);
          // The heading is ::before content, which is on the screen but is not
          // the accessible name of the control sitting next to it. A screen
          // reader reads two unnamed rep dropdowns without these.
          const unnamed = await p.$$eval(`#tab-${tab} tbody tr[data-search] select, #tab-${tab} tbody tr[data-search] input`,
            (els) => els.filter((e) => !e.getAttribute('aria-label') && !e.labels?.length)
                        .map((e) => e.tagName.toLowerCase() + '[' + (e.getAttribute('data-field') || e.type) + ']'));
          eq([...new Set(unnamed)].length, 0, `${tab}: controls with no accessible name — ${[...new Set(unnamed)].join(', ')}`);
          seen.push(`${tab}: ${labels.join(', ')}`);
        }
        return seen.join(' — ');
      } finally {
        await ctx.close();
      }
    });

    // ------------------------------------------------------------------
    // Whose leads. One agency dropping thousands of rows into a single list
    // is the thing these filters exist for: without them the Leads tab is a
    // pile nobody can divide, and a rep's own pipeline cannot be looked at.
    section('Leads: filtering by rep and by stage');
    {
      const [filterRep] = await sql(`insert into reps (name, email, active) values ('Filter Rep','filter@x.test', true) returning id`);
      const [otherRep] = await sql(`insert into reps (name, email, active) values ('Other Rep','other@x.test', true) returning id`);
      await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, status)
         values ('Filterco Alpha', $1, 'open'), ('Filterco Beta', $1, 'open'),
                ('Filterco Lost Co', $1, 'lost'),
                ('Otherco Gamma', $2, 'open'),
                ('Nobodyco Delta', null, 'open')`,
        [filterRep.id, otherRep.id]
      );

      let fp;
      const rowNames = async () => fp.evaluate(() =>
        [...document.querySelectorAll('#tab-leads tbody tr')]
          .map((r) => (r.querySelector('td b') || {}).textContent || '')
          .filter(Boolean));

      await check('The Leads tab offers a "whose leads" picker, with a count beside every rep', async () => {
        fp = await newPage('filters');
        await signIn(fp, USERS.admin);
        await fp.click('[data-tab=leads]');
        await fp.waitForSelector('#leadRepFilter', { timeout: 10000 });
        const opts = await fp.$$eval('#leadRepFilter option', (o) => o.map((x) => x.textContent.trim()));
        assert(opts.some((t) => /^Filter Rep \(3\)$/.test(t)), `no "Filter Rep (3)" in ${JSON.stringify(opts)}`);
        assert(opts.some((t) => /^Other Rep \(1\)$/.test(t)), `no "Other Rep (1)" in ${JSON.stringify(opts)}`);
        assert(opts.some((t) => /^Nobody yet \(\d+\)$/.test(t)), `no unassigned entry in ${JSON.stringify(opts)}`);
        return opts.filter((t) => /\(\d+\)/.test(t)).slice(0, 4).join(' · ');
      });

      await check('Picking a rep shows that rep’s leads and nobody else’s', async () => {
        await fp.selectOption('#leadRepFilter', filterRep.id);
        await fp.waitForFunction(() =>
          [...document.querySelectorAll('#tab-leads tbody tr')].length > 0 &&
          ![...document.querySelectorAll('#tab-leads tbody tr')].some((r) => /Otherco|Nobodyco/.test(r.textContent)),
          { timeout: 10000 });
        const names = await rowNames();
        assert(names.includes('Filterco Alpha') && names.includes('Filterco Beta'), `missing Filter Rep's leads: ${names}`);
        assert(!names.some((n) => /Otherco|Nobodyco/.test(n)), `another rep's leads leaked through: ${names}`);
        return `${names.length} rows, all Filter Rep's`;
      });

      await check('The rep counts stay whole while one rep is selected', async () => {
        const opts = await fp.$$eval('#leadRepFilter option', (o) => o.map((x) => x.textContent.trim()));
        assert(opts.some((t) => /^Other Rep \(1\)$/.test(t)),
          `selecting one rep collapsed everyone else's count: ${JSON.stringify(opts)}`);
        return 'Other Rep still reads (1)';
      });

      // Read the STATUS PILL, never the row's text: every open row carries a
      // "Lost" button and a "Mark won" button, so matching the row text finds
      // both words on rows that are neither.
      const rowStatuses = async () => fp.evaluate(() =>
        [...document.querySelectorAll('#tab-leads tbody tr')]
          .map((r) => (r.querySelector('.pill') || {}).textContent || '')
          .filter(Boolean));

      await check('Stage narrows to Lost, and the Won stage actually shows won rows', async () => {
        await fp.selectOption('#leadStatusFilter', 'lost');
        await fp.waitForFunction(() => {
          const s = [...document.querySelectorAll('#tab-leads tbody tr .pill')].map((p) => p.textContent.trim());
          return s.length > 0 && s.every((x) => x === 'lost');
        }, { timeout: 10000 });
        const lost = await rowNames();
        assert(lost.includes('Filterco Lost Co') && lost.length === 1, `lost filter gave ${lost}`);

        // Won is the one that used to come back empty: the database returned
        // the right rows and the page then hid every one behind the "show won
        // leads" toggle.
        await fp.selectOption('#leadRepFilter', '');
        await fp.selectOption('#leadStatusFilter', 'won');
        await fp.waitForFunction(() => {
          const s = [...document.querySelectorAll('#tab-leads tbody tr .pill')].map((p) => p.textContent.trim());
          return s.length > 0 && s.every((x) => x === 'won');
        }, { timeout: 10000 });
        const won = await rowStatuses();
        assert(won.length > 0, 'the Won stage showed no rows at all');
        assert(won.every((x) => x === 'won'), `the Won stage showed ${won}`);
        return `lost: ${lost[0]} · won: ${won.length} row(s), all won`;
      });

      await check('Clear filters puts everybody’s leads back', async () => {
        await fp.click('#leadClearFilters');
        await fp.waitForFunction(() =>
          [...document.querySelectorAll('#tab-leads tbody tr')].some((r) => /Otherco Gamma/.test(r.textContent)),
          { timeout: 10000 });
        eq(await fp.$eval('#leadRepFilter', (e) => e.value), '', 'the rep picker did not reset');
        eq(await fp.$eval('#leadStatusFilter', (e) => e.value), '', 'the stage picker did not reset');
        return 'both pickers back to their defaults, every rep’s leads on screen';
      });

      await check('A rep gets no "whose leads" picker — they only ever see their own', async () => {
        const ap = await newPage('rep-filters');
        await signIn(ap, { email: 'alice@x.test' });
        await ap.click('[data-tab=leads]');
        await ap.waitForSelector('#leadStatusFilter', { timeout: 10000 });
        eq(await ap.locator('#leadRepFilter').count(), 0, 'a rep was shown a rep picker');
        await ap.context().close();
        return 'stage filter only';
      });

      await check('The dashboard wears the 50. brand, not the old beige', async () => {
        const seen = await fp.evaluate(() => {
          const v = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
          const btn = document.querySelector('#tab-leads .btn:not(.secondary)');
          return {
            primary: v('--primary'), accent: v('--accent'), bg: v('--bg'),
            btnBg: btn ? getComputedStyle(btn).backgroundColor : '',
            headFont: getComputedStyle(document.querySelector('#tab-leads h2')).fontFamily,
          };
        });
        eq(seen.primary, '#0C1E48', 'primary is not the brand navy');
        eq(seen.accent, '#E8A828', 'accent is not the brand gold');
        eq(seen.bg, '#F8F8F8', 'the page background is not the brand paper');
        eq(seen.btnBg, 'rgb(232, 168, 40)', 'the primary button is not gold');
        assert(/Inter/.test(seen.headFont) && !/Fraunces/.test(seen.headFont), `headings still on ${seen.headFont}`);
        return `navy ${seen.primary} · gold ${seen.accent} · buttons gold · headings Inter`;
      });

      await fp.context().close();
    }

    await check('Phone width: the Reps page does not scroll sideways', async () => {
      const ctx = await browser.newContext({ viewport: { width: 400, height: 800 } });
      const p = await ctx.newPage();
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      await signIn(p, USERS.admin);
      for (const tab of ['leads', 'reps', 'dealers', 'money']) {
        await p.click(`[data-tab=${tab}]`);
        await p.waitForTimeout(400);
        const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert(over <= 1, `${tab}: page is ${over}px wider than the screen`);
      }
      await ctx.close();
    });
  } finally {
    await browser.close().catch(() => {});
    apiChild.kill();
    authServer.close(); pageServer.close(); mailServer.close();
    await db.end().catch(() => {});
    try { await require('../../src/db').pool.end(); } catch (e) { /* pool already closed */ }
    const a = new Client({ connectionString: PG_ADMIN_URL });
    await a.connect(); await a.query(`drop database if exists ${DB} with (force)`); await a.end();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
