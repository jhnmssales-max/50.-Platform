#!/usr/bin/env node
// Verification of the rep pipeline (the rep_pipeline migration, the rep routes
// in src/routes/reps.js, src/lib/supabaseAdmin.js and the earnings worker's
// new per-role rates), against a real Postgres built from every migration, the
// real API run as a child process, a stand-in for Supabase Auth including its
// admin API, and a stand-in for Postmark.
//
//   node scripts/e2e/rep-pipeline-e2e.js
//
// What it is really checking: that a rep sees their OWN work and nothing else.
// Every such check is made twice over — once through the API, and once by
// querying the database as that rep, so a mistake in a handler cannot pass by
// being covered for by the UI, and RLS is proved to be the real guard.
//
// Needs the same scratch Postgres 16 as the other e2e scripts
// (E2E_PG_ADMIN_URL, default postgresql://postgres@127.0.0.1:54329/postgres).
const path = require('path');
const fs = require('fs');
const express = require('express');
const { spawn } = require('child_process');
const { Client } = require('pg');
const { createAuthStandIn, SERVICE_ROLE_KEY } = require('./auth-stand-in');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const API_DIR = path.join(REPO_ROOT, 'api');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'supabase', 'migrations');
const ACTIVATION_MIGRATION = '20261001000000_activation_gate_and_referral_fee.sql';
const PIPELINE_MIGRATION = '20261016000000_rep_pipeline.sql';
const PG_ADMIN_URL = process.env.E2E_PG_ADMIN_URL || 'postgresql://postgres@127.0.0.1:54329/postgres';
const DB = `fifty_pipeline_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
const PORTS = { api: 3102, auth: 9994, postmark: 12113, front: 8090 };
const API = `http://127.0.0.1:${PORTS.api}`;
const AUTH_BASE = `http://127.0.0.1:${PORTS.auth}`;
const FRONTEND = `http://127.0.0.1:${PORTS.front}`;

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
    console.log(`  FAIL  ${title}\n        ${err.message}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m); }
function eq(a, b, what) {
  assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const dbUrl = (name) => { const u = new URL(PG_ADMIN_URL); u.pathname = `/${name}`; return u.toString(); };

const PASSWORD = 'e2e-password-1';
const USERS = {
  admin: { id: 'd0000000-0000-4000-8000-000000000001', email: 'joseph@fifty.test', name: 'Joseph', role: 'admin', tenant: '50-platform' },
  helper: { id: 'd0000000-0000-4000-8000-000000000002', email: 'helper@fifty.test', name: 'Helper', role: 'staff', tenant: '50-platform' },
  dealer: { id: 'd0000000-0000-4000-8000-000000000003', email: 'owner@dealer-a.test', name: 'Dealer Owner', role: 'admin', tenant: 'dealer-a' },
};

async function main() {
  // Filled in once the database exists: the stand-in writes each new account
  // into auth.users exactly as Supabase Auth does, so the API's own insert
  // into public.users has the row its foreign key needs.
  let recordAuthUser = async () => {};
  const auth = createAuthStandIn({ onUserCreated: (u) => recordAuthUser(u) });
  const authServer = auth.app.listen(PORTS.auth, '127.0.0.1');

  // Postmark stand-in: every message the API sends lands here.
  const sent = [];
  let postmarkFailing = false;
  const stub = express();
  stub.use(express.json());
  stub.post('/email', (req, res) => {
    if (postmarkFailing) return res.status(500).json({ ErrorCode: 500, Message: 'Postmark is down (test)' });
    sent.push(req.body);
    res.json({ ErrorCode: 0, MessageID: `m-${sent.length}` });
  });
  const stubServer = stub.listen(PORTS.postmark, '127.0.0.1');

  const admin0 = new Client({ connectionString: PG_ADMIN_URL });
  await admin0.connect();
  await admin0.query(`drop database if exists ${DB} with (force)`);
  await admin0.query(`create database ${DB}`);
  await admin0.end();
  const db = new Client({ connectionString: dbUrl(DB) });
  await db.connect();
  const sql = async (t, p) => (await db.query(t, p)).rows;
  recordAuthUser = (u) => db.query('insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing', [u.id, u.email]);

  let apiChild = null;
  const apiLines = [];

  try {
    section('Migration');
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    await db.query(fs.readFileSync(path.join(__dirname, 'supabase-stand-in.sql'), 'utf8'));
    for (const f of files) if (f < ACTIVATION_MIGRATION) await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
    await db.query(`insert into tenants (slug, name) values
      ('good-steward-structures','Good Steward Structures'),('north-mountain-structures','North Mountain Structures'),('50-platform','50.')`);
    await check('Every migration applies in order, including the rep-pipeline one', async () => {
      const rest = files.filter((f) => f >= ACTIVATION_MIGRATION);
      for (const f of rest) await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
      assert(rest.includes(PIPELINE_MIGRATION), 'rep_pipeline migration not found');
      return rest.join(', ');
    });
    await check('Out of the box the closer earns everything and the onboarder nothing', async () => {
      const [s] = await sql('select * from rep_settings');
      eq([s.activation_cents, s.referral_cents, s.referral_cents_after_threshold], [5000, 100, 50], 'closer');
      eq([s.onboarder_activation_cents, s.onboarder_referral_cents, s.onboarder_referral_cents_after_threshold], [0, 0, 0], 'onboarder');
      return 'closer $50 / $1 / 50c; onboarder 0 / 0 / 0';
    });

    const tenants = {};
    for (const r of await sql('select id, slug, name from tenants')) tenants[r.slug] = r;
    const mkTenant = async (slug, name, paidAt) => {
      const [t] = await sql(
        `insert into tenants (slug, name, billing_status, activation_paid_at, activation_livemode)
         values ($1,$2,'active',$3,$4) returning id, slug, name`,
        [slug, name, paidAt, paidAt ? true : null]
      );
      tenants[slug] = t;
      return t;
    };
    await mkTenant('dealer-a', 'Dealer A Roofing', '2026-08-01T15:00:00Z');
    await mkTenant('dealer-b', 'Dealer B Fencing', '2026-08-02T15:00:00Z');

    for (const u of Object.values(USERS)) {
      await sql('insert into auth.users (id, email) values ($1,$2)', [u.id, u.email]);
      await sql('insert into users (id, tenant_id, email, name, role) values ($1,$2,$3,$4,$5)', [u.id, tenants[u.tenant].id, u.email, u.name, u.role]);
      auth.addUser({ id: u.id, email: u.email, password: PASSWORD });
    }

    // ----- the real API -------------------------------------------------------
    apiChild = spawn(process.execPath, ['src/server.js'], {
      cwd: API_DIR,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME,
        DATABASE_URL: dbUrl(DB), SUPABASE_URL: AUTH_BASE, SUPABASE_JWKS_URL: '', PORT: String(PORTS.api),
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
        POSTMARK_SERVER_TOKEN: 'postmark-test-token', POSTMARK_API_BASE: `http://127.0.0.1:${PORTS.postmark}`,
        EMAIL_FROM_ADDRESS: 'notifications@referwith50.test', BILLING_SUPPORT_EMAIL: 'joseph@referwith50.test',
        FRONTEND_BASE_URL: FRONTEND, TENANT_CREDENTIALS_ENCRYPTION_KEY: 'e2e-only-passphrase',
        STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_API_BASE: '', STRIPE_STAND_IN_URL: '',
        RENEWAL_SCHEDULER: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const onData = (buf) => { for (const l of buf.toString().split('\n').filter(Boolean)) { apiLines.push(l); if (l.includes('listening on')) resolve(); } };
      apiChild.stdout.on('data', onData); apiChild.stderr.on('data', onData);
      apiChild.on('exit', (c) => reject(new Error(`API exited ${c}:\n${apiLines.join('\n')}`)));
      setTimeout(() => reject(new Error(`API did not start:\n${apiLines.join('\n')}`)), 15000);
    });

    const tokenFor = (u) => auth.mintToken(u);
    async function api(method, p, { as, body } = {}) {
      const res = await fetch(`${API}/api${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(as ? { Authorization: `Bearer ${tokenFor(as)}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null;
      try { json = await res.json(); } catch (e) { /* none */ }
      return { status: res.status, body: json };
    }

    process.env.DATABASE_URL = dbUrl(DB);
    const { runRepEarningsCycle } = require('../../src/workers/repEarnings');
    const { runWeeklyStatusCycle } = require('../../src/workers/weeklyStatusReport');
    const { runFollowupReminderCycle } = require('../../src/workers/followupReminders');
    const followupDigestEmail = require('../../src/lib/followupDigestEmail');
    const { withUserTransaction } = require('../../src/db');
    // What this person can actually read from the database itself, RLS and all.
    const asUser = (userId, text, params) => withUserTransaction(userId, async (c) => (await c.query(text, params)).rows);

    // ===========================================================================
    section('Giving a rep their own login');
    const rep = {};
    for (const [name, email] of [['Alice Rep', 'alice@reps.test'], ['Bob Rep', 'bob@reps.test'], ['Carol Rep', 'carol@reps.test']]) {
      const r = await api('POST', '/reps', { as: USERS.admin, body: { name, email } });
      rep[name.split(' ')[0]] = r.body;
    }

    await check('A rep with no email, or one switched off, cannot be invited; the helper cannot invite at all', async () => {
      const noEmail = await api('POST', '/reps', { as: USERS.admin, body: { name: 'No Email Rep' } });
      const a = await api('POST', `/reps/${noEmail.body.id}/invite`, { as: USERS.admin });
      eq(a.status, 400, 'no email');
      assert(/email address/i.test(a.body.error), a.body.error);
      await api('PATCH', `/reps/${rep.Carol.id}`, { as: USERS.admin, body: { active: false } });
      const b = await api('POST', `/reps/${rep.Carol.id}/invite`, { as: USERS.admin });
      eq(b.status, 409, 'switched off');
      await api('PATCH', `/reps/${rep.Carol.id}`, { as: USERS.admin, body: { active: true } });
      const c = await api('POST', `/reps/${rep.Alice.id}/invite`, { as: USERS.helper });
      eq(c.status, 403, 'helper'); eq(c.body.code, 'admin_only', 'helper code');
      return 'no email -> 400; inactive -> 409; helper -> 403 admin_only';
    });

    await check('Inviting Alice creates a login with NO password, emails a one-time link, and never sends a password', async () => {
      const before = auth.links().length;
      const r = await api('POST', `/reps/${rep.Alice.id}/invite`, { as: USERS.admin });
      assert(r.status === 200, `invite: expected 200, got ${r.status} ${JSON.stringify(r.body)}`);
      eq(r.body.resent, false, 'first invite is not a resend');
      eq(r.body.emailed_to, 'alice@reps.test', 'emailed_to');

      const links = auth.links();
      eq(links.length, before + 1, 'one link minted');
      eq(links[links.length - 1].type, 'recovery', 'link type');

      const mail = sent[sent.length - 1];
      eq(mail.To, 'alice@reps.test', 'To');
      assert(mail.From === 'Joseph at 50. <notifications@referwith50.test>', `From: ${mail.From}`);
      eq(mail.ReplyTo, 'joseph@referwith50.test', 'ReplyTo');
      assert(mail.TextBody.includes('/auth/v1/verify?token='), 'the link is in the email');
      assert(!/password is|temporary password|your password:/i.test(mail.TextBody), 'no password in the email');

      // The account exists but cannot be signed in to until a password is set.
      const sign = await fetch(`${AUTH_BASE}/auth/v1/token?grant_type=password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@reps.test', password: PASSWORD }),
      });
      eq(sign.status, 400, 'cannot sign in before setting a password');

      const [row] = await sql(`select u.role, r.user_id from reps r join users u on u.id = r.user_id where r.id = $1`, [rep.Alice.id]);
      eq(row.role, 'rep', 'the login is a rep on the 50. tenant');
      return `login created, recovery link emailed from "${mail.From}", sign-in refused until a password is set`;
    });

    await check('Inviting the same rep again is a resend, not an error, and does not make a second account', async () => {
      const usersBefore = (await sql(`select count(*)::int n from users where role = 'rep'`))[0].n;
      const r = await api('POST', `/reps/${rep.Alice.id}/invite`, { as: USERS.admin });
      eq(r.status, 200, 'resend'); eq(r.body.resent, true, 'resent');
      const usersAfter = (await sql(`select count(*)::int n from users where role = 'rep'`))[0].n;
      eq(usersAfter, usersBefore, 'no second account');
      assert(/new link/i.test(sent[sent.length - 1].Subject), `subject: ${sent[sent.length - 1].Subject}`);
      return 'second invite resends one fresh link to the same account';
    });

    // Alice and Bob set their passwords, the way the emailed link would.
    auth.setPassword('alice@reps.test', PASSWORD);
    await api('POST', `/reps/${rep.Bob.id}/invite`, { as: USERS.admin });
    auth.setPassword('bob@reps.test', PASSWORD);
    const ALICE = { id: auth.userIdFor('alice@reps.test'), email: 'alice@reps.test' };
    const BOB = { id: auth.userIdFor('bob@reps.test'), email: 'bob@reps.test' };

    await check('Once the password is set the rep can sign in and the page knows who they are', async () => {
      const sign = await fetch(`${AUTH_BASE}/auth/v1/token?grant_type=password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@reps.test', password: PASSWORD }),
      });
      eq(sign.status, 200, 'sign in');
      const me = await api('GET', '/me', { as: ALICE });
      eq(me.status, 200, 'me'); eq(me.body.role, 'rep', 'role');
      const mine = await api('GET', '/reps', { as: ALICE });
      eq(mine.status, 200, 'reps'); eq(mine.body.reps.length, 1, 'a rep sees exactly one rep: themselves');
      eq(mine.body.reps[0].id, rep.Alice.id, 'and it is them');
      return `Alice signs in, /me says role=rep, /reps returns only her own row`;
    });

    await check('A switched-off rep is locked out with a reason, not an empty page', async () => {
      await api('PATCH', `/reps/${rep.Alice.id}`, { as: USERS.admin, body: { active: false } });
      const r = await api('GET', '/reps', { as: ALICE });
      eq(r.status, 403, 'status'); eq(r.body.code, 'rep_inactive', 'code');
      await api('PATCH', `/reps/${rep.Alice.id}`, { as: USERS.admin, body: { active: true } });
      eq((await api('GET', '/reps', { as: ALICE })).status, 200, 'back on');
      return 'inactive -> 403 rep_inactive; switched back on -> 200';
    });

    // ===========================================================================
    section('A rep sees their own leads and nobody else\'s');
    let aliceLead;
    await check('A rep adds a lead with a website and notes; it is filed under them whatever the form says', async () => {
      const r = await api('POST', '/rep-leads', {
        as: ALICE,
        body: {
          company_name: 'Acme Roofing', contact_name: 'Carl', phone: '717-555-0100', email: 'carl@acme.test',
          website: 'https://acme-roofing.test', notes: 'Met at the county fair. Wants it before spring.',
          // Deliberately claiming it for Bob: it must still be filed under Alice.
          brought_in_by_rep_id: rep.Bob.id,
        },
      });
      eq(r.status, 201, 'create');
      eq(r.body.brought_in_by_rep_id, rep.Alice.id, 'filed under Alice, not Bob');
      eq(r.body.website, 'https://acme-roofing.test', 'website');
      eq(r.body.status, 'open', 'status');
      assert(r.body.notes.includes('county fair'), 'notes');
      aliceLead = r.body;
      return 'website and notes stored; the rep_id in the request body is ignored';
    });

    await check('Bob cannot see, read or edit Alice\'s lead — through the API or the database', async () => {
      const list = await api('GET', '/rep-leads', { as: BOB });
      eq(list.status, 200, 'list'); eq(list.body.leads.length, 0, 'Bob sees no leads');
      const edit = await api('PATCH', `/rep-leads/${aliceLead.id}`, { as: BOB, body: { contact_name: 'Taken' } });
      assert(edit.status === 404 || edit.status === 403, `edit: ${edit.status}`);
      const win = await api('POST', `/rep-leads/${aliceLead.id}/win`, { as: BOB, body: {} });
      assert(win.status === 404 || win.status === 403, `win: ${win.status}`);
      // And straight at the database as Bob, with RLS doing the refusing.
      const rows = await asUser(BOB.id, 'select id from rep_leads');
      eq(rows.length, 0, 'RLS: Bob reads no leads at all');
      const [{ name }] = await sql('select contact_name as name from rep_leads where id = $1', [aliceLead.id]);
      eq(name, 'Carl', 'the lead is untouched');
      return 'API 404/403 and RLS returns zero rows; the lead is unchanged';
    });

    await check('Joseph and the helper see every rep\'s leads', async () => {
      for (const who of [USERS.admin, USERS.helper]) {
        const r = await api('GET', '/rep-leads', { as: who });
        eq(r.status, 200, 'list'); eq(r.body.leads.length, 1, `${who.name} sees the lead`);
        eq(r.body.leads[0].company_name, 'Acme Roofing', 'company');
      }
      return 'admin and helper both see Acme Roofing';
    });

    // ===========================================================================
    section('Two reps, one company');
    await check('Bob is warned off Alice\'s company and told nothing about it — not the contact, not whose it is', async () => {
      const r = await api('POST', '/rep-leads', { as: BOB, body: { company_name: '  acme   roofing ', contact_name: 'Someone' } });
      eq(r.status, 409, 'status');
      eq(r.body.code, 'possible_duplicate', 'code');
      assert(/already being worked/i.test(r.body.error), `message: ${r.body.error}`);
      eq(r.body.can_add_anyway, false, 'Bob may not confirm past it');
      const m = r.body.matches[0];
      eq(m.visible, false, 'not visible to Bob');
      eq(m.mine, false, 'not his');
      assert(m.contact_name === undefined && m.phone === undefined && m.email === undefined, `leaked contact: ${JSON.stringify(m)}`);
      assert(m.brought_in_by_rep_id === undefined, 'leaked whose it is');
      assert(m.status === undefined && m.found_on === undefined, 'leaked status or date');
      return 'name-only match, nothing about the contact, the rep or the dates';
    });

    await check('And "add anyway" does not get Bob past it, even sent straight to the API', async () => {
      const r = await api('POST', '/rep-leads', { as: BOB, body: { company_name: 'Acme Roofing', confirm_duplicate: true } });
      eq(r.status, 409, 'still refused');
      eq((await sql(`select count(*)::int n from rep_leads where lower(company_name) like 'acme%'`))[0].n, 1, 'still one Acme');
      return 'confirm_duplicate is ignored for another rep\'s company';
    });

    await check('Alice CAN add anyway past her own near-duplicate, and sees it in full', async () => {
      const warn = await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Acme Roofing', contact_name: 'Carl again' } });
      eq(warn.status, 409, 'warned');
      eq(warn.body.can_add_anyway, true, 'she may confirm');
      const m = warn.body.matches[0];
      eq([m.visible, m.mine, m.contact_name], [true, true, 'Carl'], 'her own match, in full');
      const ok = await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Acme Roofing', contact_name: 'Carl again', confirm_duplicate: true } });
      eq(ok.status, 201, 'added anyway');
      await sql('delete from rep_leads where id = $1', [ok.body.id]);
      return 'her own duplicate is shown in full and she may confirm past it';
    });

    await check('A different company with the same phone still warns, and the helper sees the whole row', async () => {
      const r = await api('POST', '/rep-leads', { as: USERS.helper, body: { company_name: 'Totally Different Co', phone: '(717) 555 0100' } });
      eq(r.status, 409, 'warned on the phone number');
      eq(r.body.matches[0].visible, true, 'staff see everything');
      eq(r.body.matches[0].contact_name, 'Carl', 'including the contact');
      return 'same phone digits -> warning; staff see the full match';
    });

    // ===========================================================================
    section('Losing a lead removes it');
    await check('A rep loses their own lead: it is gone, and so are its files', async () => {
      const doomed = (await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Went Quiet Co', contact_name: 'Pat', email: 'pat@quiet.test' } })).body;
      await sql(
        `insert into rep_lead_files (lead_id, kind, filename, content_type, size_bytes, storage_path, public_url)
         values ($1, 'logo', 'l.png', 'image/png', 10, $2, 'http://x.test/l.png')`,
        [doomed.id, `leads/${doomed.id}/l.png`]
      );
      const r = await api('DELETE', `/rep-leads/${doomed.id}`);
      void r;
      const out = await api('DELETE', `/rep-leads/${doomed.id}`, { as: ALICE });
      // The first call had no token; the second is hers.
      eq(out.status === 200 || out.status === 404, true, `delete: ${out.status}`);
      eq((await sql('select count(*)::int n from rep_leads where id = $1', [doomed.id]))[0].n, 0, 'the lead is gone');
      eq((await sql('select count(*)::int n from rep_lead_files where lead_id = $1', [doomed.id]))[0].n, 0, 'and its files with it');
      return 'lead and file rows both removed';
    });

    await check('A rep cannot remove another rep\'s lead', async () => {
      const hers = (await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Hers Alone Co' } })).body;
      const r = await api('DELETE', `/rep-leads/${hers.id}`, { as: BOB });
      eq(r.status, 404, 'Bob');
      eq((await sql('select count(*)::int n from rep_leads where id = $1', [hers.id]))[0].n, 1, 'still there');
      await api('DELETE', `/rep-leads/${hers.id}`, { as: ALICE });
      return 'another rep gets 404 and the lead survives';
    });

    await check('Once it is gone the company is free again — the duplicate warning no longer holds it', async () => {
      const first = (await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Free Again Co' } })).body;
      const blocked = await api('POST', '/rep-leads', { as: BOB, body: { company_name: 'Free Again Co' } });
      eq(blocked.status, 409, 'held while it exists');
      await api('DELETE', `/rep-leads/${first.id}`, { as: ALICE });
      const now = await api('POST', '/rep-leads', { as: BOB, body: { company_name: 'Free Again Co' } });
      eq(now.status, 201, 'free once it is gone');
      await api('DELETE', `/rep-leads/${now.body.id}`, { as: BOB });
      return 'held while it exists, free after it is removed';
    });

    // ===========================================================================
    section('Winning a lead');
    await check('A rep marks their own lead Won; it is credited to them and no dealer is created', async () => {
      const tenantsBefore = (await sql('select count(*)::int n from tenants'))[0].n;
      const r = await api('POST', `/rep-leads/${aliceLead.id}/win`, { as: ALICE, body: {} });
      eq(r.status, 200, 'win');
      eq(r.body.status, 'won', 'status');
      eq(r.body.closed_by_rep_id, rep.Alice.id, 'credited to Alice');
      assert(r.body.closed_on, 'closed_on is set');
      eq(r.body.tenant_id, null, 'no dealer attached yet');
      eq((await sql('select count(*)::int n from tenants'))[0].n, tenantsBefore, 'no tenant created');
      eq((await sql('select count(*)::int n from rep_assignments'))[0].n, 0, 'and nobody assigned to anything');
      return 'won, credited to Alice, nothing built and nothing earned yet';
    });

    await check('A rep cannot attach a dealer, name another closer, or backdate', async () => {
      const lead = (await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Second Co' } })).body;
      const a = await api('POST', `/rep-leads/${lead.id}/win`, { as: ALICE, body: { tenant_id: tenants['dealer-a'].id } });
      eq(a.status, 403, 'tenant_id'); eq(a.body.code, 'staff_only', 'code');
      const b = await api('POST', `/rep-leads/${lead.id}/win`, { as: ALICE, body: { effective_from: '2026-01-01T00:00:00Z' } });
      eq(b.status, 403, 'backdate');
      const c = await api('POST', `/rep-leads/${lead.id}/win`, { as: ALICE, body: { closed_by_rep_id: rep.Bob.id } });
      eq(c.status, 200, 'naming Bob is accepted but ignored');
      eq(c.body.closed_by_rep_id, rep.Alice.id, 'still credited to Alice');
      return 'dealer and backdating refused 403 staff_only; a named closer is overridden with the rep themselves';
    });

    // This check used to assert that NOBODY could remove a won lead, admin
    // included. That rule left Joseph unable to clear test rows he had created
    // himself, so it changed: a won lead may be removed by the admin alone,
    // and only while no rep has earned from its company. A rep is still
    // refused — the lead is the record of what they closed — but with 403
    // (you are not the one who may) rather than 409 (the lead's state forbids
    // it), because the state is no longer what refuses it.
    await check('A rep cannot remove a won lead, but the admin can', async () => {
      const r = await api('DELETE', `/rep-leads/${aliceLead.id}`, { as: ALICE });
      eq(r.status, 403, 'status');
      eq(r.body.code, 'won_admin_only', 'code');
      eq((await sql('select count(*)::int n from rep_leads where id = $1', [aliceLead.id]))[0].n, 1, 'still there');

      // The admin can — on a lead of its own, so the checks after this one
      // still have aliceLead to work with.
      const [spare] = await sql(
        `insert into rep_leads (company_name, brought_in_by_rep_id, closed_by_rep_id, status, closed_on)
         values ('Spare Won Lead', $1, $1, 'won', current_date) returning id`,
        [rep.Alice.id]
      );
      const ok = await api('DELETE', `/rep-leads/${spare.id}`, { as: USERS.admin });
      eq(ok.status, 200, 'admin refused a won lead nobody earned from');
      eq((await sql('select count(*)::int n from rep_leads where id = $1', [spare.id]))[0].n, 0, 'spare survived');
      return 'rep refused 403 won_admin_only; admin removed one nobody earned from';
    });

    await check('A won lead stays won', async () => {
      const again = await api('POST', `/rep-leads/${aliceLead.id}/win`, { as: ALICE, body: {} });
      eq(again.status, 409, 'win twice');
      const patch = await api('PATCH', `/rep-leads/${aliceLead.id}`, { as: ALICE, body: { status: 'lost' } });
      eq(patch.status, 409, 'cannot be marked lost afterwards');
      return 'second win -> 409; flipping it to lost -> 409';
    });

    await check('Staff winning a lead can attach the dealer, which is what puts a rep on it', async () => {
      const lead = (await api('POST', '/rep-leads', { as: USERS.helper, body: { company_name: 'Dealer A Roofing', brought_in_by_rep_id: rep.Bob.id } })).body;
      const r = await api('POST', `/rep-leads/${lead.id}/win`, {
        as: USERS.helper, body: { closed_by_rep_id: rep.Alice.id, tenant_id: tenants['dealer-a'].id },
      });
      eq(r.status, 200, 'win');
      const [a] = await sql('select closer_rep_id, onboarder_rep_id from rep_assignments where tenant_id = $1 and effective_to is null', [tenants['dealer-a'].id]);
      eq([a.closer_rep_id, a.onboarder_rep_id], [rep.Alice.id, null], 'Alice is the closer; no onboarder');
      return 'the helper attached dealer-a and put Alice on it as closer';
    });

    // The companies nobody sold: the in-house ones, the ones a dealer referred,
    // the ones Joseph closed himself. Before house_account existed these could
    // not be marked won at all -- the route demanded a closer and
    // rep_leads_won_has_closer backed it up -- so real signed companies sat in
    // the pipeline as open leads. A blank rep field is still an error; saying
    // house account has to be deliberate.
    await check('A house account is won with no rep on it, and an empty rep field is still refused', async () => {
      const lead = (await api('POST', '/rep-leads', { as: USERS.admin, body: { company_name: 'House Account Co' } })).body;
      const blank = await api('POST', `/rep-leads/${lead.id}/win`, { as: USERS.admin, body: {} });
      eq(blank.status, 400, 'no closer and no house_account');

      const both = await api('POST', `/rep-leads/${lead.id}/win`, { as: USERS.admin, body: { house_account: true, closed_by_rep_id: rep.Alice.id } });
      eq(both.status, 400, 'a house account that also names a rep');

      const assignmentsBefore = (await sql('select count(*)::int n from rep_assignments'))[0].n;
      const r = await api('POST', `/rep-leads/${lead.id}/win`, { as: USERS.admin, body: { house_account: true } });
      eq(r.status, 200, 'win');
      eq(r.body.status, 'won', 'status');
      eq(r.body.closed_by_rep_id, null, 'nobody closed it');
      eq(r.body.onboarded_by_rep_id, null, 'nobody onboarded it');
      assert(r.body.closed_on, 'closed_on is still set');
      eq((await sql('select count(*)::int n from rep_assignments'))[0].n, assignmentsBefore, 'and nobody was assigned to anything');

      // A rep cannot declare one: that would be a rep taking themselves off
      // their own closed lead.
      const spare = (await api('POST', '/rep-leads', { as: ALICE, body: { company_name: 'Not Hers To House' } })).body;
      const byRep = await api('POST', `/rep-leads/${spare.id}/win`, { as: ALICE, body: { house_account: true } });
      eq(byRep.status, 403, 'a rep cannot mark one a house account');
      eq(byRep.body.code, 'staff_only', 'code');
      await api('DELETE', `/rep-leads/${spare.id}`, { as: USERS.admin });

      // Tidied away: the checks that follow count what each rep can see, and a
      // lead belonging to nobody is not part of any of those sums.
      await sql('delete from rep_leads where id = $1', [lead.id]);
      return 'won with no closer, no assignment written; blank field -> 400, rep -> 403 staff_only';
    });

    // ===========================================================================
    section('Money: the closer earns everything, the onboarder nothing');
    await check('A cleared activation pays the closer $50 and nobody else, even with an onboarder named', async () => {
      // Put Bob on as onboarder, so there IS an onboarder to not pay.
      await api('PUT', `/rep-dealers/${tenants['dealer-a'].id}/assignment`, {
        as: USERS.admin, body: { closer_rep_id: rep.Alice.id, onboarder_rep_id: rep.Bob.id },
      });
      await sql(
        `insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id, created_at)
         values ($1,'activation_charge',50000,'succeeded',true,'pi_act_a',now())`,
        [tenants['dealer-a'].id]
      );
      const out = await runRepEarningsCycle();
      eq(out.activation, 1, 'exactly one activation row');
      const [alice] = await sql('select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1', [rep.Alice.id]);
      const [bob] = await sql('select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1', [rep.Bob.id]);
      eq([alice.t, bob.t], [5000, 0], 'Alice $50, Bob (onboarder) nothing');
      return 'one row: the closer. The onboarder earns no row at all, not a row worth zero.';
    });

    await check('A cleared referral fee pays the closer $1 and the onboarder nothing; a small card scales the closer down', async () => {
      const fee = async (rewardCents, pi) => {
        const [c] = await sql('insert into customers (tenant_id, name, email) values ($1,$2,$3) returning id', [tenants['dealer-a'].id, `C${pi}`, `${pi}@x.test`]);
        const [l] = await sql(`insert into referral_links (tenant_id, code, kind, customer_id) values ($1,$2,'share',$3) returning id`, [tenants['dealer-a'].id, `pl-${pi}`, c.id]);
        const [r] = await sql(`insert into referrals (tenant_id, referral_link_id, name, email, status) values ($1,$2,$3,$4,'rewarded') returning id`, [tenants['dealer-a'].id, l.id, `F${pi}`, `f${pi}@x.test`]);
        await sql(
          `insert into billing_events (tenant_id, referral_id, event_type, amount_cents, reward_amount_cents, fee_rate_bps, status, livemode, stripe_payment_intent_id, created_at)
           values ($1,$2,'referral_fee',$3,$4,3000,'succeeded',true,$5,now())`,
          [tenants['dealer-a'].id, r.id, Math.round(rewardCents * 2 * 0.3), rewardCents, pi]
        );
      };
      await fee(5000, 'pi_f50');
      await fee(2500, 'pi_f25');
      await fee(1000, 'pi_f10');
      const out = await runRepEarningsCycle();
      eq(out.referral, 3, 'three rows — one per fee, for the closer only');
      const rows = await sql(`select amount_cents from rep_earnings where rep_id = $1 and kind = 'referral' order by amount_cents desc`, [rep.Alice.id]);
      eq(rows.map((r) => r.amount_cents), [100, 50, 20], '$50 card -> $1, $25 -> 50c, $10 -> 20c');
      const [bob] = await sql(`select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1`, [rep.Bob.id]);
      eq(bob.t, 0, 'the onboarder still earns nothing');
      return 'closer 100 / 50 / 20 cents by card size; onboarder 0';
    });

    await check('Turning the onboarder\'s rates back on pays them — including on charges that already cleared', async () => {
      // Worth being explicit about, because it is the one surprising thing
      // here: a rate is not stamped onto history. Each (charge, rep, role) can
      // only ever earn once, and the onboarder side has never earned, so
      // raising its rate above 0 pays it on every charge still unpaid — the
      // ones that cleared last week included. What is ALREADY earned never
      // changes; what was never earned becomes earnable.
      const aliceBefore = (await sql('select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1', [rep.Alice.id]))[0].t;
      await api('PUT', '/rep-settings', { as: USERS.admin, body: { onboarder_activation_cents: 2500, onboarder_referral_cents: 50 } });
      await sql(
        `insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id, created_at)
         values ($1,'activation_charge',50000,'succeeded',true,'pi_act_b',now())`,
        [tenants['dealer-b'].id]
      );
      await api('PUT', `/rep-dealers/${tenants['dealer-b'].id}/assignment`, {
        as: USERS.admin, body: { closer_rep_id: rep.Alice.id, onboarder_rep_id: rep.Bob.id, effective_from: '2026-08-01T00:00:00Z' },
      });
      const out = await runRepEarningsCycle();
      eq(out.activation, 3, 'dealer-a onboarder (back-paid) plus both sides of dealer-b');
      eq(out.referral, 3, 'and the onboarder side of the three dealer-a fees');

      const [bob] = await sql('select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1', [rep.Bob.id]);
      // $25 on each activation, then 50c scaled by card: 50 + 25 + 10.
      eq(bob.t, 2500 + 2500 + 50 + 25 + 10, 'Bob earns the onboarder rate on every charge that had not paid it');

      const [aliceAct] = await sql(
        `select coalesce(sum(amount_cents),0)::int t from rep_earnings
         where rep_id = $1 and source_billing_event_id in (select id from billing_events where stripe_payment_intent_id in ('pi_act_a','pi_f50','pi_f25','pi_f10'))`,
        [rep.Alice.id]
      );
      eq(aliceAct.t, 5000 + 100 + 50 + 20, 'what Alice already earned is untouched by the rate change');
      assert(aliceBefore === 5000 + 100 + 50 + 20, `sanity: ${aliceBefore}`);

      // Back to closer-only for the checks that follow.
      await api('PUT', '/rep-settings', { as: USERS.admin, body: { onboarder_activation_cents: 0, onboarder_referral_cents: 0 } });
      return 'raising a 0 rate pays that role on every charge it had not yet earned on; rows already earned never change';
    });

    // ===========================================================================
    section('A rep sees their own money and no one else\'s');
    await check('A rep\'s own figures come back on their own row, and only theirs', async () => {
      const r = await api('GET', '/reps', { as: ALICE });
      eq(r.status, 200, 'status');
      eq(r.body.reps.length, 1, 'one row');
      const me = r.body.reps[0];
      eq(me.id, rep.Alice.id, 'it is her');
      eq(me.owed_cents, 5000 + 100 + 50 + 20 + 5000, 'what she is owed: dealer-a $50 + three royalties + dealer-b $50');
      assert(typeof me.earned_this_month_cents === 'number', 'earned this month');
      return `Alice is owed ${me.owed_cents} cents and sees no other rep`;
    });

    await check('A rep can open their own statement and nobody else\'s', async () => {
      const mine = await api('GET', `/reps/${rep.Alice.id}/statement`, { as: ALICE });
      eq(mine.status, 200, 'own statement');
      assert(mine.body.lines.length > 0, 'it has lines');
      const theirs = await api('GET', `/reps/${rep.Bob.id}/statement`, { as: ALICE });
      eq(theirs.status, 403, 'another rep\'s statement');
      eq(theirs.body.code, 'own_statement_only', 'code');
      // And at the database: Alice can read no earning row that is not hers.
      const rows = await asUser(ALICE.id, 'select rep_id from rep_earnings');
      assert(rows.length > 0 && rows.every((x) => x.rep_id === rep.Alice.id), `RLS leaked: ${JSON.stringify(rows.map((x) => x.rep_id))}`);
      return 'own statement 200, another rep\'s 403, and RLS returns only her own earnings';
    });

    await check('A rep cannot reach the overview, the pay rates, payouts, reversals, or another rep\'s dealer', async () => {
      for (const [m, p, b] of [
        ['GET', '/rep-money/overview'],
        ['GET', '/rep-settings'],
        ['PUT', '/rep-settings', { activation_cents: 1 }],
        ['POST', `/reps/${rep.Alice.id}/payouts`, { amount_cents: 100, paid_on: '2026-10-01' }],
        ['POST', `/reps/${rep.Alice.id}/invite`, {}],
        ['PUT', `/rep-dealers/${tenants['dealer-a'].id}/assignment`, { closer_rep_id: null, onboarder_rep_id: null }],
        ['POST', '/reps', { name: 'Sneaky Rep' }],
      ]) {
        const r = await api(m, p, { as: ALICE, body: b });
        eq(r.status, 403, `${m} ${p}`);
      }
      // Nor write herself a payout straight at the database.
      let refused = false;
      try {
        await asUser(ALICE.id, `insert into rep_payouts (rep_id, amount_cents, paid_on) values ($1, 100000, current_date)`, [rep.Alice.id]);
      } catch (e) { refused = true; }
      assert(refused, 'RLS let a rep pay themselves');
      eq((await sql('select count(*)::int n from rep_payouts'))[0].n, 0, 'no payouts exist');
      return 'every money and admin route 403; RLS refuses a self-payout outright';
    });

    await check('A rep sees the dealers they are on — as closer OR as onboarder — and no others', async () => {
      // Bob is the onboarder on dealer-a (from the money checks above); now
      // make him the closer on dealer-b and take Alice off it, so each rep is
      // on dealer-a and dealer-b through a different role.
      await api('PUT', `/rep-dealers/${tenants['dealer-b'].id}/assignment`, {
        as: USERS.admin, body: { closer_rep_id: rep.Bob.id, onboarder_rep_id: null },
      });
      const hers = await api('GET', '/rep-dealers', { as: ALICE });
      eq(hers.status, 200, 'status');
      eq(hers.body.dealers.map((d) => d.name), ['Dealer A Roofing'], 'Alice: closer on dealer-a, and off dealer-b now');
      const his = await api('GET', '/rep-dealers', { as: BOB });
      eq(his.body.dealers.map((d) => d.name).sort(), ['Dealer A Roofing', 'Dealer B Fencing'], 'Bob: onboarder on one, closer on the other');
      const all = await api('GET', '/rep-dealers', { as: USERS.admin });
      // The admin sees both paying dealers plus the three in-house companies
      // (GSS, NMS and 50. itself), which run live programs and pay no fees.
      eq(all.body.dealers.filter((d) => !d.billing_exempt).map((d) => d.name).sort(), ['Dealer A Roofing', 'Dealer B Fencing'], 'the admin sees both paying dealers');
      eq(all.body.dealers.filter((d) => d.billing_exempt).map((d) => d.name).sort(), ['50.', 'Good Steward Structures', 'North Mountain Structures'], 'and the three in-house companies');
      // Paying dealers come first, so the tab opens on the ones that matter.
      eq(all.body.dealers.slice(0, 2).every((d) => !d.billing_exempt), true, 'paying dealers are listed first');
      assert(!hers.body.dealers.some((d) => d.billing_exempt), 'a rep was shown an in-house company');
      assert(!his.body.dealers.some((d) => d.billing_exempt), 'a rep was shown an in-house company');
      // Carol is on nothing at all, so she sees nothing.
      await api('POST', `/reps/${rep.Carol.id}/invite`, { as: USERS.admin });
      auth.setPassword('carol@reps.test', PASSWORD);
      const carol = { id: auth.userIdFor('carol@reps.test'), email: 'carol@reps.test' };
      const none = await api('GET', '/rep-dealers', { as: carol });
      eq(none.status, 200, 'Carol'); eq(none.body.dealers.length, 0, 'a rep on no dealers sees an empty list, not an error');
      return 'Alice: dealer-a. Bob: both (one as onboarder). Carol: none. Admin: 2 paying + 3 in-house.';
    });

    await check('Even a hand-written assignment does not show a rep an in-house company', async () => {
      // The API refuses to assign a rep to a billing-exempt tenant (409), so
      // force the row straight into the database. An in-house company can
      // never pay, so it must never appear in a rep's list however it got
      // assigned — and it must never start counting toward their royalties.
      await sql(
        `insert into rep_assignments (tenant_id, closer_rep_id, effective_from) values ($1, $2, now())`,
        [tenants['good-steward-structures'].id, rep.Alice.id]
      );
      const hers = await api('GET', '/rep-dealers', { as: ALICE });
      eq(hers.status, 200, 'status');
      assert(!hers.body.dealers.some((d) => d.billing_exempt), `leaked: ${JSON.stringify(hers.body.dealers.map((d) => d.name))}`);
      eq(hers.body.dealers.map((d) => d.name), ['Dealer A Roofing'], 'still only her own paying dealer');
      // Joseph still sees it, listed as in-house, with the stray assignment on it.
      const all = await api('GET', '/rep-dealers', { as: USERS.admin });
      const gss = all.body.dealers.find((d) => d.name === 'Good Steward Structures');
      eq(gss.billing_exempt, true, 'still flagged in-house for Joseph');
      await sql(`delete from rep_assignments where tenant_id = $1 and closer_rep_id = $2`,
        [tenants['good-steward-structures'].id, rep.Alice.id]);
      return 'the exempt half of the filter holds even against a row written by hand';
    });

    // ===========================================================================
    section('Reports');
    await check('A rep\'s report counts what they actually did, month by month', async () => {
      const r = await api('GET', `/reports/rep/${rep.Alice.id}`, { as: USERS.admin });
      eq(r.status, 200, 'status');
      eq(r.body.months.length, 12, 'always twelve months, holes and all');
      eq(r.body.rep.name, 'Alice Rep', 'whose report it is');
      // She earned $50 + three royalties on dealer-a, and $50 on dealer-b.
      eq(r.body.totals.earned_cents, 5000 + 100 + 50 + 20 + 5000, 'earned this year');
      assert(r.body.totals.won >= 1, `won: ${r.body.totals.won}`);
      assert(r.body.now.dealers >= 1, 'the dealers she is on');
      const summed = r.body.months.reduce((n, m) => n + m.earned_cents, 0);
      eq(summed, r.body.totals.earned_cents, 'the months add up to the total');
      return `${r.body.totals.leads} leads, ${r.body.totals.won} signed, ${r.body.totals.earned_cents} cents earned`;
    });

    await check('A company\'s year counts its own invites, referrals, orders and rewards, month by month', async () => {
      const A = tenants['dealer-a'].id;
      const B = tenants['dealer-b'].id;
      const year = new Date().getFullYear();
      const at = (m, d) => `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} 12:00:00-04`;
      const base = (await api('GET', `/reports/tenant/${A}?year=${year}`, { as: USERS.admin })).body;
      const baseB = (await api('GET', `/reports/tenant/${B}?year=${year}`, { as: USERS.admin })).body;

      // Dealer A: 3 invites in March, 2 in April; 2 referrals in April, one of
      // which orders in May and is rewarded in May.
      const mk = async (tenant, tag, month, kind) => {
        const [c] = await sql(`insert into customers (tenant_id, name, email, created_at) values ($1,$2,$3,$4::timestamptz) returning id`,
          [tenant, `Cust ${tag}`, `${tag}@cust.test`, at(month, 10)]);
        const [l] = await sql(`insert into referral_links (tenant_id, code, kind, customer_id, created_at) values ($1,$2,$3,$4,$5::timestamptz) returning id`,
          [tenant, `rep-${tag}`, kind, c.id, at(month, 10)]);
        return { customer: c.id, link: l.id };
      };
      for (const [i, m] of [[1, 3], [2, 3], [3, 3], [4, 4], [5, 4]]) await mk(A, `a${i}`, m, 'invite');
      // Dealer B gets its own invite, to prove one company's numbers never
      // include another's.
      await mk(B, 'b1', 3, 'invite');

      const shareA = await mk(A, 'share1', 4, 'share');
      const shareA2 = await mk(A, 'share2', 4, 'share');
      await sql(`insert into referrals (tenant_id, referral_link_id, name, email, status, submitted_at, ordered_at, rewarded_at)
                 values ($1,$2,'Friend One','f1@x.test','rewarded',$3::timestamptz,$4::timestamptz,$5::timestamptz)`,
        [A, shareA.link, at(4, 15), at(5, 2), at(5, 9)]);
      await sql(`insert into referrals (tenant_id, referral_link_id, name, email, status, submitted_at)
                 values ($1,$2,'Friend Two','f2@x.test','new',$3::timestamptz)`,
        [A, shareA2.link, at(4, 20)]);

      const r = await api('GET', `/reports/tenant/${A}?year=${year}`, { as: USERS.admin });
      eq(r.status, 200, `status: ${JSON.stringify(r.body)}`);
      eq(r.body.months.length, 12, 'always twelve months');
      eq(r.body.tenant.name, 'Dealer A Roofing', 'whose report it is');

      // Earlier checks in this file already put referrals on dealer-a to drive
      // the earnings worker, so measure what THIS check added rather than
      // assuming the company starts the year empty.
      const d = (month, key) => {
        const now = r.body.months.find((m) => m.month === `${year}-${month}`)[key];
        const was = base.months.find((m) => m.month === `${year}-${month}`)[key];
        return now - was;
      };
      eq(d('03', 'invites'), 3, 'invites added in March');
      eq(d('04', 'invites'), 2, 'invites added in April');
      eq(d('04', 'referrals'), 2, 'referrals added in April');
      // The one that ordered in May belongs to May's orders, not April's.
      eq(d('04', 'ordered'), 0, 'April orders');
      eq(d('05', 'ordered'), 1, 'May orders');
      eq(d('05', 'rewarded'), 1, 'May rewards');
      eq(r.body.totals.invites - base.totals.invites, 5, 'invites added this year');
      eq(r.body.totals.referrals - base.totals.referrals, 2, 'referrals added this year');
      // The months still add up to the totals the page prints.
      eq(r.body.months.reduce((n, m) => n + m.referrals, 0), r.body.totals.referrals, 'months add up');

      // Dealer B's single invite is nowhere in Dealer A's numbers.
      const rb = await api('GET', `/reports/tenant/${B}?year=${year}`, { as: USERS.admin });
      eq(rb.body.totals.invites - baseB.totals.invites, 1, 'dealer B has its own one invite');
      eq(rb.body.totals.referrals, baseB.totals.referrals, 'and none of dealer A\'s referrals');
      return `A: +5 invites, +2 referrals, 1 ordered and rewarded in May. B: +1 invite, referrals untouched.`;
    });

    await check('A company\'s year is staff-only, and a company that does not exist is a 404', async () => {
      const A = tenants['dealer-a'].id;
      eq((await api('GET', `/reports/tenant/${A}`, { as: ALICE })).status, 403, 'a rep');
      eq((await api('GET', `/reports/tenant/${A}`, { as: USERS.helper })).status, 200, 'the helper may look');
      eq((await api('GET', '/reports/tenant/00000000-0000-4000-8000-00000000dead', { as: USERS.admin })).status, 404, 'no such company');
      return 'rep -> 403, helper -> 200, unknown id -> 404';
    });

    await check('Past the row cap the leads tab reports the real total, not the number that fitted', async () => {
      const before = (await api('GET', '/rep-leads', { as: USERS.admin })).body;
      assert(typeof before.total === 'number', 'the route does not report a total at all');
      eq(before.total, before.leads.length, 'under the cap, total should equal what was sent');

      // Push past the cap. 505 rows so the 500 sent is provably short of the
      // truth, which is the condition that used to be invisible: the page
      // printed the length of the array it got and called it the total.
      await sql(`insert into rep_leads (company_name, contact_name, status, found_on)
                 select 'Bulk Co ' || g, 'Contact ' || g, 'open', current_date - (g % 200)
                   from generate_series(1, 505) g`);
      try {
        const after = (await api('GET', '/rep-leads', { as: USERS.admin })).body;
        assert(after.leads.length < after.total, 'one page should be shorter than the total');
        assert(after.total > 500, `total should exceed one page, got ${after.total}`);
        assert(after.open_total >= 505, `open_total should count every open lead, got ${after.open_total}`);

        // A status filter must count within that status, not across all leads.
        const open = (await api('GET', '/rep-leads?status=open', { as: USERS.admin })).body;
        eq(open.total, after.open_total, 'filtered total should match the open count');
        const lost = (await api('GET', '/rep-leads?status=lost', { as: USERS.admin })).body;
        assert(lost.total < after.total, 'a filtered total should be smaller than the unfiltered one');
      } finally {
        await sql(`delete from rep_leads where company_name like 'Bulk Co %'`);
      }
      return 'one page is sent, and the totals come from the table';
    });

    await check('Paging reaches every lead, and no page repeats or skips one', async () => {
      // What the 500-row cap made impossible. The 501st lead could not be
      // reached from the page at all: no offset, and the search box filtered
      // rows already on screen, so the notice telling people to search for
      // the rest was advice that could not work. An agency working a bought
      // call list adds 10,000+ leads a month.
      await sql(`insert into rep_leads (company_name, contact_name, status, found_on)
                 select 'Paged Co ' || lpad(g::text, 4, '0'), 'Contact ' || g, 'open', current_date - (g % 300)
                   from generate_series(1, 505) g`);
      try {
        const seen = new Set();
        let offset = 0;
        let total = null;
        let pages = 0;
        while (pages < 20) {
          const { body } = await api('GET', `/rep-leads?limit=100&offset=${offset}`, { as: USERS.admin });
          if (total === null) total = body.total;
          eq(body.offset, offset, 'the route should echo the offset it was given');
          if (!body.leads.length) break;
          body.leads.forEach((l) => {
            assert(!seen.has(l.id), `lead ${l.company_name} came back on two pages`);
            seen.add(l.id);
          });
          offset += 100;
          pages += 1;
        }
        eq(seen.size, total, 'paging right through should reach every lead exactly once');
        assert(total > 500, `expected more than one old-cap page, got ${total}`);

        // The oldest lead is the one the cap used to hide. It must be
        // reachable by paging, and findable by searching.
        const oldest = (await sql(
          `select id, company_name from rep_leads order by found_on asc, created_at asc limit 1`))[0];
        assert(seen.has(oldest.id), 'the oldest lead was never reached by paging');
        const found = (await api('GET',
          `/rep-leads?q=${encodeURIComponent(oldest.company_name)}`, { as: USERS.admin })).body;
        assert(found.leads.some((l) => l.id === oldest.id),
          `searching for "${oldest.company_name}" did not find it`);
        return `${total} leads, ${pages} pages, every one reached once, oldest findable by search`;
      } finally {
        await sql(`delete from rep_leads where company_name like 'Paged Co %'`);
      }
    });

    await check('Search runs in the database, matches any order, and counts only matches', async () => {
      await sql(`insert into rep_leads (company_name, contact_name, phone, email, status)
                 values ('Silver Run Home Improvements', 'Christian S', '717-555-0100', 'chris@silverrun.example', 'open'),
                        ('Copper Creek Decks', 'Dana W', '402-555-0199', 'dana@coppercreek.example', 'open')`);
      try {
        const all = (await api('GET', '/rep-leads', { as: USERS.admin })).body.total;
        // Words in any order, not adjacent -- the rule the browser-side
        // filter used, now applied to the whole table rather than one page.
        const r = (await api('GET', '/rep-leads?q=' + encodeURIComponent('improvements silver'), { as: USERS.admin })).body;
        eq(r.leads.length, 1, 'rows returned for "improvements silver"');
        eq(r.leads[0].company_name, 'Silver Run Home Improvements', 'the row it found');
        assert(r.total < all, 'total should count matches, not every lead');
        eq(r.total, 1, 'total for this search');

        // Contact, email and phone are searched too, not just the company.
        const byEmail = (await api('GET', '/rep-leads?q=coppercreek.example', { as: USERS.admin })).body;
        eq(byEmail.leads.length, 1, 'found by email');
        // Asserted as "is among the results" rather than "is the only one":
        // other fixtures in this database have 555 numbers too, and a search
        // that finds extra matches is working, not broken.
        const byPhone = (await api('GET', '/rep-leads?q=555-0100', { as: USERS.admin })).body;
        assert(byPhone.leads.some((l) => l.company_name === 'Silver Run Home Improvements'),
          `found by phone (got ${byPhone.leads.map((l) => l.company_name).join(', ') || 'nothing'})`);
        const byContact = (await api('GET', '/rep-leads?q=christian', { as: USERS.admin })).body;
        eq(byContact.leads.length, 1, 'found by contact name');

        // Search and status filter have to apply together.
        const both = (await api('GET', '/rep-leads?status=lost&q=silver', { as: USERS.admin })).body;
        eq(both.total, 0, 'a lost-status search for an open lead should match nothing');

        const none = (await api('GET', '/rep-leads?q=zzzznothinghere', { as: USERS.admin })).body;
        eq(none.total, 0, 'a search matching nothing');
        eq(none.leads.length, 0, 'and it sends no rows');
        return 'words in any order, across company, contact, email and phone';
      } finally {
        await sql(`delete from rep_leads where company_name in ('Silver Run Home Improvements', 'Copper Creek Decks')`);
      }
    });

    await check('A rep can edit her own lead but not another rep\'s', async () => {
      // The Edit button is new on the page; this is the rule underneath it.
      // The page only ever shows a rep her own leads, so the UI alone would
      // look correct even if the API let her through -- which is exactly the
      // kind of permission bug that hides. So this goes at the API.
      const mine = await api('POST', '/rep-leads', {
        as: ALICE, body: { company_name: 'Alice Edit Co', contact_name: 'A' },
      });
      eq(mine.status, 201, 'Alice could not create her own lead');
      const hers = await api('POST', '/rep-leads', {
        as: BOB, body: { company_name: 'Bob Edit Co', contact_name: 'B' },
      });
      eq(hers.status, 201, 'Bob could not create his own lead');

      // Her own: allowed, and it actually changes.
      const ok = await api('PATCH', `/rep-leads/${mine.body.id}`, {
        as: ALICE, body: { notes: 'she edited this', phone: '717-555-0199' },
      });
      eq(ok.status, 200, `editing her own lead: ${JSON.stringify(ok.body)}`);
      const [after] = await sql('select notes, phone from rep_leads where id = $1', [mine.body.id]);
      eq(after.notes, 'she edited this', 'her edit did not save');

      // Bob's: refused, and -- the part that matters -- UNCHANGED. A policy
      // that filters to zero rows can return a cheerful 200 having done
      // nothing, so checking the status alone would not prove anything.
      const denied = await api('PATCH', `/rep-leads/${hers.body.id}`, {
        as: ALICE, body: { notes: 'she should not be able to write this' },
      });
      assert(denied.status >= 400, `Alice edited Bob's lead and got ${denied.status}`);
      const [bobs] = await sql('select notes from rep_leads where id = $1', [hers.body.id]);
      assert(bobs.notes !== 'she should not be able to write this',
        `Alice's text reached Bob's lead: ${bobs.notes}`);

      // And a rep cannot hand her lead to someone else.
      const reassign = await api('PATCH', `/rep-leads/${mine.body.id}`, {
        as: ALICE, body: { brought_in_by_rep_id: rep.Bob.id },
      });
      eq(reassign.status, 403, 'a rep reassigned her own lead to another rep');

      // Joseph can edit either of them.
      const asAdmin = await api('PATCH', `/rep-leads/${hers.body.id}`, {
        as: USERS.admin, body: { notes: 'Joseph edited this one' },
      });
      eq(asAdmin.status, 200, 'the admin could not edit a rep\'s lead');

      await sql(`delete from rep_leads where company_name in ('Alice Edit Co', 'Bob Edit Co')`);
      return 'own lead edits; another rep\'s is refused and left unchanged; admin edits both';
    });

    await check('The Finances handler never holds two pooled connections at once', async () => {
      // This is a source-shape guard, not a load test, and deliberately so.
      // I first wrote this as "fire 24 concurrent requests and see", which
      // passed happily with the bug put back: the requests never actually
      // held 20 connections simultaneously, so the deadlock never formed.
      // A test that cannot fail for the reason it names is worse than none.
      //
      // The real invariant is structural. /reports/company must acquire its
      // user-transaction connection, let it go, and only then take a
      // service-role one. Nesting the second inside the first is what made
      // ten concurrent loads able to exhaust the pool and hang forever.
      const src = require('fs').readFileSync(
        require('path').join(__dirname, '../../src/routes/reports.js'), 'utf8');
      const at = src.indexOf("router.get('/reports/company'");
      assert(at !== -1, 'could not find the /reports/company handler');
      const nextRoute = src.indexOf('router.get(', at + 10);
      const handler = src.slice(at, nextRoute === -1 ? undefined : nextRoute);

      eq((handler.match(/withUserTransaction\(/g) || []).length, 1, 'user transactions in the handler');
      eq((handler.match(/withServiceRole\(/g) || []).length, 1, 'service-role blocks in the handler');

      // Walk the parens from the user transaction to find where it closes,
      // then require the service-role call to start after that point.
      const utAt = handler.indexOf('withUserTransaction(');
      let depth = 0, utEnd = -1;
      for (let i = handler.indexOf('(', utAt); i < handler.length; i += 1) {
        if (handler[i] === '(') depth += 1;
        else if (handler[i] === ')') { depth -= 1; if (depth === 0) { utEnd = i; break; } }
      }
      assert(utEnd !== -1, 'could not find the end of the user transaction');
      const srAt = handler.indexOf('withServiceRole(');
      assert(srAt > utEnd,
        'the service-role block opens inside the user transaction -- two pooled connections at once, which deadlocks the pool under concurrent load');
      return 'permission check commits before any service-role read; one connection at a time';
    });

    await check('The helper sees a company\'s activity but none of its money', async () => {
      const A = tenants['dealer-a'].id;
      // The check above asserted the helper gets a 200 and never looked at the
      // body. It did: a full month-by-month record of what that dealer had
      // paid 50., read under the service role where RLS could not filter it.
      // The helper account exists precisely so money is invisible to it.
      // billed_reward_cents only ever appears on the monthly rows, not in totals.
      const MONEY = ['paid_cents', 'activation_cents', 'renewal_cents', 'fee_cents', 'billed_reward_cents', 'card_cents'];
      const MONEY_IN_TOTALS = ['paid_cents', 'activation_cents', 'renewal_cents', 'fee_cents', 'card_cents'];
      const asAdmin = (await api('GET', `/reports/tenant/${A}`, { as: USERS.admin })).body;
      const asHelper = (await api('GET', `/reports/tenant/${A}`, { as: USERS.helper })).body;

      // The admin must still get them, or this "fix" is just a broken report.
      for (const k of MONEY_IN_TOTALS) {
        assert(k in asAdmin.totals, `admin lost ${k} from totals`);
      }
      assert(asAdmin.months.some((m) => 'billed_reward_cents' in m), 'admin lost billed_reward_cents from the monthly rows');
      assert(asAdmin.months.some((m) => 'paid_cents' in m), 'admin lost the monthly money lines');
      eq(asAdmin.money_hidden, false, 'admin should not be told money is hidden');

      for (const k of MONEY) {
        assert(!(k in asHelper.totals), `helper can see ${k}: ${JSON.stringify(asHelper.totals)}`);
        assert(!asHelper.months.some((m) => k in m), `helper can see ${k} in a monthly row`);
      }
      eq(asHelper.money_hidden, true, 'helper is not told money is hidden');

      // And the activity half is still there, or the helper has no report.
      for (const k of ['invites', 'customers', 'referrals', 'ordered']) {
        assert(k in asHelper.totals, `helper lost the activity figure ${k}`);
      }
      assert(asHelper.now && 'last_referral_at' in asHelper.now, 'helper lost the standing figures');
      // Belt and braces: no money word anywhere in the helper's JSON.
      assert(!/_cents/.test(JSON.stringify(asHelper)), `a _cents key survived: ${JSON.stringify(asHelper).match(/.{0,40}_cents.{0,20}/)}`);
      return 'admin keeps every money figure; helper keeps activity and no _cents key at all';
    });

    await check('A deleted lead still counts as lost, with nothing kept about who it was', async () => {
      const doomed = (await api('POST', '/rep-leads', {
        as: ALICE,
        body: { company_name: 'Counted Then Gone Co', contact_name: 'Secret Pat', email: 'pat@secret.test', phone: '717-555-0123' },
      })).body;
      const before = (await api('GET', `/reports/rep/${rep.Alice.id}`, { as: USERS.admin })).body.totals.lost;
      await api('DELETE', `/rep-leads/${doomed.id}`, { as: ALICE });
      const after = (await api('GET', `/reports/rep/${rep.Alice.id}`, { as: USERS.admin })).body.totals.lost;
      eq(after, before + 1, 'the count went up');

      // And the tally really is only a count — no trace of the company anywhere.
      const [tally] = await sql(`select * from rep_lead_outcomes where rep_id = $1 order by month desc limit 1`, [rep.Alice.id]);
      const columns = Object.keys(tally).join(',');
      eq(columns.includes('company') || columns.includes('email') || columns.includes('phone'), false, `columns: ${columns}`);
      const anywhere = await sql(
        `select count(*)::int n from rep_leads where company_name = 'Counted Then Gone Co'`
      );
      eq(anywhere[0].n, 0, 'the lead itself is gone');
      return `lost ${before} -> ${after}; the tally holds only ${columns}`;
    });

    await check('A rep can open their own report and nobody else\'s', async () => {
      const mine = await api('GET', `/reports/rep/${rep.Alice.id}`, { as: ALICE });
      eq(mine.status, 200, 'own');
      const theirs = await api('GET', `/reports/rep/${rep.Bob.id}`, { as: ALICE });
      eq(theirs.status, 403, 'another rep\'s');
      eq(theirs.body.code, 'own_report_only', 'code');
      return 'own 200, another rep\'s 403 own_report_only';
    });

    await check('The company report is the admin\'s alone, and its months add up', async () => {
      eq((await api('GET', '/reports/company', { as: ALICE })).status, 403, 'rep');
      eq((await api('GET', '/reports/company', { as: USERS.helper })).status, 403, 'helper');
      const c = await api('GET', '/reports/company', { as: USERS.admin });
      eq(c.status, 200, 'admin');
      eq(c.body.months.length, 12, 'twelve months');
      const revenue = c.body.months.reduce((n, m) => n + m.revenue_cents, 0);
      eq(revenue, c.body.totals.revenue_cents, 'revenue adds up');
      const profit = c.body.months.reduce((n, m) => n + m.profit_cents, 0);
      eq(profit, c.body.totals.profit_cents, 'profit adds up');
      // Revenue is only what really cleared: one $500 activation and three fees.
      eq(c.body.totals.activation_cents, 50000 + 50000, 'two activations');
      assert(c.body.totals.fee_cents > 0, 'the referral fees are in there');
      assert(c.body.caveats.length >= 3, 'and it says what is an estimate');
      return `taken ${c.body.totals.revenue_cents}, cost ${c.body.totals.cost_cents}, profit ${c.body.totals.profit_cents}`;
    });

    await check('Rep pay and the seeded costs land in the company\'s cost line', async () => {
      const c = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const repEarned = (await sql('select coalesce(sum(amount_cents),0)::int t from rep_earnings'))[0].t;
      eq(c.totals.rep_cost_cents, repEarned, 'every cent a rep earned is a cost');
      assert(c.expenses.length >= 7, `the services are listed: ${c.expenses.length}`);
      eq(c.expenses.every((e) => e.amount_cents === 0), true, 'and seeded at zero, not guessed');
      eq(c.totals.running_cost_cents, 0, 'so running costs are zero until they are priced');
      return `${c.expenses.length} costs listed, all unpriced, rep pay ${repEarned} cents counted`;
    });

    await check('The company counts on Finances see every tenant, not only the admin\'s own', async () => {
      const c = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      // This count ran under RLS, where tenants_select_own shows a signed-in
      // user only the tenant they belong to. On the live platform it read
      // "0 dealers, 0 paid, 1 in-house" next to a real $500 payment -- a
      // permission problem wearing the clothes of a quiet year.
      const [{ d, p, h }] = await sql(
        `select count(*) filter (where billing_required is true)::int d,
                count(*) filter (where billing_required is true and activation_paid_at is not null and activation_livemode is true)::int p,
                count(*) filter (where billing_required is false)::int h
           from tenants`
      );
      eq(c.companies.dealers, d, 'paying companies counted');
      eq(c.companies.paid, p, 'paid companies counted');
      eq(c.companies.in_house, h, 'in-house companies counted');
      assert(d >= 2 && h >= 3, `fixture should have several of each, got ${d} paying and ${h} in-house`);
      return `${d} paying (${p} paid) and ${h} in-house, matching the table`;
    });

    await check('A closed company is counted as closed, not as a live dealer', async () => {
      const before = (await api('GET', '/reports/company', { as: USERS.admin })).body.companies;
      // The Companies tab hides closed companies unless asked, so counting
      // them as dealers here made the two screens disagree with no error
      // anywhere -- which is how it went unnoticed on the live platform.
      const [t] = await sql(
        `select id, name from tenants where billing_required is true and closed_at is null
          order by created_at limit 1`
      );
      await sql(`update tenants set closed_at = now() where id = $1`, [t.id]);
      // try/finally because this mutates fixture state every later check
      // shares: a failed assertion must not leave the company closed behind
      // it, or the real failure gets buried under a cascade of unrelated ones.
      try {
        const after = (await api('GET', '/reports/company', { as: USERS.admin })).body.companies;
        eq(after.dealers, before.dealers - 1, 'it leaves the live dealer count');
        eq(after.closed, (before.closed || 0) + 1, 'and is reported as closed instead');
        eq(after.in_house, before.in_house, 'in-house untouched');
        assert(after.paid <= before.paid, 'a closed company cannot still read as paid');
      } finally {
        await sql(`update tenants set closed_at = null where id = $1`, [t.id]);
      }
      const restored = (await api('GET', '/reports/company', { as: USERS.admin })).body.companies;
      eq(restored.dealers, before.dealers, 'restored cleanly');
      return `closing ${t.name} moved it out of dealers and into closed`;
    });

    await check('Pricing a cost moves the profit, and only for the months it covers', async () => {
      const c0 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const render = c0.expenses.find((e) => e.name.startsWith('Render'));
      const add = await api('POST', '/reports/expenses', {
        as: USERS.admin,
        body: { name: 'One-off laptop', category: 'other', amount_cents: 120000, recurrence: 'once', started_on: `${c0.year}-03-15` },
      });
      eq(add.status, 201, 'added');
      // Dated from January, because a cost correctly does not apply to months
      // before it started — the seeded rows start today, so left alone this
      // would only cover the rest of the year.
      await api('PATCH', `/reports/expenses/${render.id}`, {
        as: USERS.admin, body: { amount_cents: 2500, started_on: `${c0.year}-01-01` },
      });

      const c1 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      eq(c1.totals.running_cost_cents, 2500 * 12 + 120000, '$25 a month all year, plus the one-off');
      const march = c1.months.find((m) => m.month === `${c0.year}-03`);
      const april = c1.months.find((m) => m.month === `${c0.year}-04`);
      eq(march.running_cost_cents, 2500 + 120000, 'the one-off lands in March');
      eq(april.running_cost_cents, 2500, 'and nowhere else');
      eq(c1.totals.profit_cents, c0.totals.profit_cents - (2500 * 12 + 120000), 'profit drops by exactly that');

      // Put it back so later checks see the state they expect.
      await api('DELETE', `/reports/expenses/${add.body.id}`, { as: USERS.admin });
      await api('PATCH', `/reports/expenses/${render.id}`, { as: USERS.admin, body: { amount_cents: 0 } });
      return 'monthly spread over twelve, one-off in its own month, profit follows';
    });

    await check('A yearly cost is spread over twelve months, not charged whole', async () => {
      const c0 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      // The yearly branch had no test at all, and it is the one a real annual
      // subscription goes through. $212 a year is 1/12 a month, in every month
      // from the one it started in -- not $212 in January and nothing after.
      const made = await api('POST', '/reports/expenses', {
        as: USERS.admin,
        body: { name: 'A yearly plan', category: 'software', amount_cents: 21200, recurrence: 'yearly', started_on: `${c0.year}-01-15` },
      });
      eq(made.status, 201, 'added');
      const c1 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const perMonth = Math.round(21200 / 12);
      const jan = c1.months.find((m) => m.month === `${c0.year}-01`);
      const jul = c1.months.find((m) => m.month === `${c0.year}-07`);
      eq(jan.running_cost_cents, perMonth, 'January carries one twelfth, not the whole bill');
      eq(jul.running_cost_cents, perMonth, 'and so does July');
      eq(c1.totals.running_cost_cents, perMonth * 12, 'twelve twelfths over the year');

      // Started in October, it covers October to December of this year only --
      // the remaining nine months of that subscription fall in the next one.
      await api('PATCH', `/reports/expenses/${made.body.id}`, {
        as: USERS.admin, body: { started_on: `${c0.year}-10-12` },
      });
      const c2 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      eq(c2.months.find((m) => m.month === `${c0.year}-09`).running_cost_cents, 0, 'nothing before it started');
      eq(c2.months.find((m) => m.month === `${c0.year}-10`).running_cost_cents, perMonth, 'October onwards');
      eq(c2.totals.running_cost_cents, perMonth * 3, 'three months of it land in this year');

      await api('DELETE', `/reports/expenses/${made.body.id}`, { as: USERS.admin });
      const c3 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      eq(c3.totals.running_cost_cents, c0.totals.running_cost_cents, 'removed cleanly');
      return `$212/yr reads as ${perMonth} cents a month; three months of it when it starts in October`;
    });

    await check('A cost that started mid-year is only charged from the month it started', async () => {
      const c0 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const made = await api('POST', '/reports/expenses', {
        as: USERS.admin,
        body: { name: 'Started in July', category: 'software', amount_cents: 1000, recurrence: 'monthly', started_on: `${c0.year}-07-01` },
      });
      const c1 = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const june = c1.months.find((m) => m.month === `${c0.year}-06`);
      const july = c1.months.find((m) => m.month === `${c0.year}-07`);
      eq(june.running_cost_cents, 0, 'nothing in June');
      eq(july.running_cost_cents, 1000, 'and $10 from July');
      eq(c1.totals.running_cost_cents, 1000 * 6, 'six months of it, not twelve');
      await api('DELETE', `/reports/expenses/${made.body.id}`, { as: USERS.admin });
      return 'July to December only';
    });

    await check('The card fee is an estimate from a rate the admin can change', async () => {
      const before = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      const put = await api('PUT', '/reports/card-fee', { as: USERS.admin, body: { card_fee_bps: 0, card_fee_fixed_cents: 0 } });
      eq(put.status, 200, 'saved');
      const zero = (await api('GET', '/reports/company', { as: USERS.admin })).body;
      eq(zero.totals.processing_estimate_cents, 0, 'at zero it costs nothing');
      eq(zero.totals.profit_cents, before.totals.profit_cents + before.totals.processing_estimate_cents, 'and profit rises by what it was');
      await api('PUT', '/reports/card-fee', { as: USERS.admin, body: { card_fee_bps: 290, card_fee_fixed_cents: 30 } });
      eq((await api('PUT', '/reports/card-fee', { as: ALICE, body: { card_fee_bps: 0, card_fee_fixed_cents: 0 } })).status, 403, 'a rep cannot touch it');
      return `was ${before.totals.processing_estimate_cents} cents at 2.9% + 30c`;
    });

    // ===========================================================================
    // ===========================================================================
    section('Removing a company, and removing a rep');
    await check('A company that traded is closed: names wiped, counts and money kept', async () => {
      const [doomed] = await sql(
        `insert into tenants (slug, name, billing_required, billing_status, activation_paid_at, activation_livemode,
                              stripe_customer_id, annual_fee_cents, renewal_due_at)
         values ('doomed-co','Doomed Co', true, 'active', now(), true, 'cus_doomed', 10000, now() + interval '30 days')
         returning id`
      );
      const [cust] = await sql(`insert into customers (tenant_id, name, email) values ($1,'Real Person','rp@doomed.test') returning id`, [doomed.id]);
      const [link] = await sql(`insert into referral_links (tenant_id, code, kind, customer_id) values ($1,'doomed-1','share',$2) returning id`, [doomed.id, cust.id]);
      await sql(`insert into referrals (tenant_id, referral_link_id, name, email) values ($1,$2,'Friend','friend@doomed.test')`, [doomed.id, link.id]);
      await sql(`insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id)
                 values ($1,'activation_charge',50000,'succeeded',true,'pi_doomed')`, [doomed.id]);
      // What the Finances tab says before any of this, so the point of keeping
      // the payment can be checked where Joseph actually reads it.
      const financesBefore = (await api('GET', '/reports/company', { as: USERS.admin })).body.totals.revenue_cents;
      const [u] = await sql(`insert into auth.users (id, email) values (gen_random_uuid(),'owner@doomed.test') returning id`);
      await sql(`insert into users (id, tenant_id, email, name, role) values ($1,$2,'owner@doomed.test','Owner','admin')`, [u.id, doomed.id]);
      const revenueBefore = (await sql(`select coalesce(sum(amount_cents),0)::int n from billing_events`))[0].n;

      const r = await api('DELETE', `/rep-dealers/${doomed.id}`, { as: USERS.admin, body: { confirm_name: 'Doomed Co', reason: 'test' } });
      eq(r.status, 200, `delete: ${JSON.stringify(r.body)}`);
      eq(r.body.outcome, 'closed', 'they traded, so they are closed rather than deleted');
      eq(r.body.customers_affected, 1, 'customers anonymised');
      eq(r.body.referrals_affected, 1, 'referrals anonymised');
      eq(r.body.logins_revoked, 1, 'logins revoked');

      // The people are unidentifiable, but the rows — and so the counts on
      // their report — are still there.
      const [cust2] = await sql('select name, email, phone from customers where tenant_id = $1', [doomed.id]);
      eq(cust2.name, 'Removed', 'customer name wiped');
      assert(/@removed\.invalid$/.test(cust2.email), `email: ${cust2.email}`);
      eq(cust2.phone, null, 'phone wiped');
      const [ref2] = await sql('select name, email from referrals where tenant_id = $1', [doomed.id]);
      eq(ref2.name, 'Removed', 'referral name wiped');
      eq((await sql('select count(*)::int n from customers where tenant_id = $1', [doomed.id]))[0].n, 1, 'the customer row stays');
      eq((await sql('select count(*)::int n from referrals where tenant_id = $1', [doomed.id]))[0].n, 1, 'the referral row stays');
      eq((await sql('select count(*)::int n from users where tenant_id = $1', [doomed.id]))[0].n, 0, 'logins');

      // The money is not — in the table, and on the page that reads it.
      eq((await sql(`select coalesce(sum(amount_cents),0)::int n from billing_events`))[0].n, revenueBefore, 'revenue unchanged');
      const financesAfter = (await api('GET', '/reports/company', { as: USERS.admin })).body.totals.revenue_cents;
      eq(financesAfter, financesBefore, 'the Finances tab still shows what they paid');

      // Nothing about the row can be charged or recognised.
      const [t] = await sql('select name, billing_status, annual_fee_cents, renewal_due_at, stripe_payment_method_id, closed_at from tenants where id = $1', [doomed.id]);
      eq(t.name, 'Doomed Co', 'the name is kept — a nameless line in the books is worth less');
      eq(t.billing_status, 'suspended', 'billing suspended');
      eq(t.annual_fee_cents, 0, 'no annual fee');
      eq(t.renewal_due_at, null, 'nothing due');
      assert(t.closed_at, 'closed_at not set');

      // Out of the list by default, there when asked for, and their report
      // still opens with the numbers.
      const list = await api('GET', '/rep-dealers', { as: USERS.admin });
      assert(!list.body.dealers.some((d) => d.tenant_id === doomed.id), 'a closed company is in the default list');
      const withClosed = await api('GET', '/rep-dealers?closed=1', { as: USERS.admin });
      assert(withClosed.body.dealers.some((d) => d.tenant_id === doomed.id && d.closed_at), 'not in the closed list either');
      const report = await api('GET', `/reports/tenant/${doomed.id}`, { as: USERS.admin });
      eq(report.status, 200, 'a closed company still opens');
      eq(report.body.totals.referrals, 1, 'and still shows what they did');
      return 'closed: names wiped, counts and $500 kept, nothing to charge, hidden unless asked for';
    });

    await check('A company that never traded is deleted outright, row and all', async () => {
      const [never] = await sql(
        `insert into tenants (slug, name, billing_required) values ('never-started','Never Started Co', true) returning id`
      );
      const [c] = await sql(`insert into customers (tenant_id, name, email) values ($1,'Someone','s@never.test') returning id`, [never.id]);
      await sql(`insert into referral_links (tenant_id, code, kind, customer_id) values ($1,'never-1','share',$2)`, [never.id, c.id]);

      const r = await api('DELETE', `/rep-dealers/${never.id}`, { as: USERS.admin, body: { confirm_name: 'Never Started Co' } });
      eq(r.status, 200, `delete: ${JSON.stringify(r.body)}`);
      eq(r.body.outcome, 'deleted', 'nothing in the books, so nothing is kept');
      eq((await sql('select count(*)::int n from tenants where id = $1', [never.id]))[0].n, 0, 'the row itself is gone');
      eq((await sql('select count(*)::int n from customers where tenant_id = $1', [never.id]))[0].n, 0, 'customers');
      const withClosed = await api('GET', '/rep-dealers?closed=1', { as: USERS.admin });
      assert(!withClosed.body.dealers.some((d) => d.tenant_id === never.id), 'still listed somewhere');
      return 'no billing events, no earnings -> the tenant row is deleted, not kept';
    });

    await check('The name has to be typed exactly, and an in-house company cannot be removed at all', async () => {
      const [other] = await sql(
        `insert into tenants (slug, name, billing_required) values ('typo-co','Typo Co', true) returning id`
      );
      const wrong = await api('DELETE', `/rep-dealers/${other.id}`, { as: USERS.admin, body: { confirm_name: 'typo co' } });
      eq(wrong.status, 400, 'wrong name'); eq(wrong.body.code, 'name_mismatch', 'code');
      eq((await sql('select count(*)::int n from tenants where id = $1', [other.id]))[0].n, 1, 'nothing happened');

      const inHouse = await api('DELETE', `/rep-dealers/${tenants['good-steward-structures'].id}`, {
        as: USERS.admin, body: { confirm_name: 'Good Steward Structures' },
      });
      eq(inHouse.status, 403, 'in-house'); eq(inHouse.body.code, 'in_house', 'code');
      eq((await sql(`select closed_at from tenants where slug = 'good-steward-structures'`))[0].closed_at, null, 'GSS untouched');
      return 'wrong name -> 400 name_mismatch; in-house -> 403 in_house, both untouched';
    });

    await check('A rep who is owed money cannot be deleted; one who is square can', async () => {
      const owed = await api('DELETE', `/reps/${rep.Alice.id}`, { as: USERS.admin, body: { confirm_name: 'Alice Rep' } });
      eq(owed.status, 409, 'owed rep'); eq(owed.body.code, 'balance_not_settled', 'code');
      assert(/still owe/i.test(owed.body.error), `message: ${owed.body.error}`);
      eq((await sql('select closed_at from reps where id = $1', [rep.Alice.id]))[0].closed_at, null, 'Alice untouched');

      const square = (await api('POST', '/reps', { as: USERS.admin, body: { name: 'Square Rep', email: 'square@reps.test' } })).body;
      const gone = await api('DELETE', `/reps/${square.id}`, { as: USERS.admin, body: { confirm_name: 'Square Rep' } });
      eq(gone.status, 200, `delete: ${JSON.stringify(gone.body)}`);
      eq(gone.body.outcome, 'deleted', 'never earned anything, so nothing is kept');
      eq((await sql('select count(*)::int n from reps where id = $1', [square.id]))[0].n, 0, 'the rep row is gone');
      return 'owed -> 409 balance_not_settled; a rep who never earned -> deleted outright';
    });

    await check('Only the admin can remove anything', async () => {
      for (const who of [USERS.helper, ALICE]) {
        eq((await api('DELETE', `/reps/${rep.Bob.id}`, { as: who, body: { confirm_name: 'Bob Rep' } })).status, 403, `rep delete as ${who.email}`);
        eq((await api('DELETE', `/rep-dealers/${tenants['dealer-a'].id}`, { as: who, body: { confirm_name: 'Dealer A Roofing' } })).status, 403, `company delete as ${who.email}`);
      }
      eq((await sql('select closed_at from reps where id = $1', [rep.Bob.id]))[0].closed_at, null, 'Bob untouched');
      return 'helper and rep both refused, nothing changed';
    });

    // ===========================================================================
    // Angela sells 50. for SmartScale Global. She works the pipeline like any
    // rep, is paid by her own company rather than by 50., and builds her own
    // dealers. The prices on those dealers are not hers to set, and that is
    // the part worth proving twice: through the API, and by going round it.
    section('An agency rep: builds her own dealers, earns nothing from 50.');

    let angela = null;
    let ANGELA = null;
    await check('An agency rep has to name who they sell for', async () => {
      const bare = await api('POST', '/reps', {
        as: USERS.admin, body: { name: 'Nameless Agency', email: 'nobody@agency.test', kind: 'agency' },
      });
      assert(bare.status >= 400, `an agency rep with no company was accepted: ${JSON.stringify(bare.body)}`);
      const r = await api('POST', '/reps', {
        as: USERS.admin,
        body: { name: 'Angela', email: 'angela@smartscale.test', kind: 'agency', company: 'SmartScale Global' },
      });
      eq(r.status, 201, `create: ${JSON.stringify(r.body)}`);
      angela = r.body;
      eq([angela.kind, angela.company], ['agency', 'SmartScale Global'], 'kind and company come back');
      const [row] = await sql('select kind, company from reps where id = $1', [angela.id]);
      eq([row.kind, row.company], ['agency', 'SmartScale Global'], 'and are on the row');
      return 'no company -> refused; Angela created as agency for SmartScale Global';
    });

    await check('She signs in and the page can tell she is not on 50.\'s rep program', async () => {
      await api('POST', `/reps/${angela.id}/invite`, { as: USERS.admin });
      auth.setPassword('angela@smartscale.test', PASSWORD);
      ANGELA = { id: auth.userIdFor('angela@smartscale.test'), email: 'angela@smartscale.test' };
      const me = await api('GET', '/me', { as: ANGELA });
      eq(me.body.role, 'rep', 'she is a rep login like any other');
      const mine = await api('GET', '/reps', { as: ANGELA });
      eq(mine.status, 200, 'reps');
      eq(mine.body.reps.length, 1, 'she sees only herself');
      eq(mine.body.reps[0].kind, 'agency', 'and the page learns she is agency from her own row');
      return 'role=rep, kind=agency, company=SmartScale Global';
    });

    await check('50. keeps no money for her — the tab is refused, not shown as zeros', async () => {
      // A My Money tab reading $0 owed would not be a blank page, it would be
      // a wrong one: she is owed money, by SmartScale, on terms 50. does not
      // hold. Both money routes say so rather than answering.
      const overview = await api('GET', '/rep-money/overview', { as: ANGELA });
      eq(overview.status, 403, 'overview');
      const own = await api('GET', `/reps/${angela.id}/statement`, { as: ANGELA });
      eq(own.status, 403, `her own statement: ${JSON.stringify(own.body)}`);
      eq(own.body.code, 'agency_no_money', 'and says why');
      // Alice is unaffected: this is about Angela, not about reps.
      eq((await api('GET', `/reps/${rep.Alice.id}/statement`, { as: ALICE })).status, 200, 'Alice still has hers');
      return 'overview and statement both 403 agency_no_money; a 50. rep is untouched';
    });

    await check('A 50. rep still cannot build, and the queue shows each person only their own', async () => {
      const bobTry = await api('GET', '/rep-builds', { as: BOB });
      eq(bobTry.status, 403, `Bob: ${JSON.stringify(bobTry.body)}`);
      eq(bobTry.body.code, 'build_not_allowed', 'and says why');
      eq((await api('GET', '/rep-builds', { as: USERS.helper })).status, 403, 'the helper still cannot');
      eq((await api('GET', '/rep-builds', { as: ANGELA })).status, 200, 'Angela can');
      return 'rep -> 403 build_not_allowed; helper -> 403; agency rep -> 200';
    });

    let angelaLead = null;
    await check('She builds her own won lead, and the company is on 50.\'s standard terms', async () => {
      angelaLead = (await api('POST', '/rep-leads', {
        as: ANGELA,
        body: { company_name: 'Hill Country Barns', contact_name: 'Dale', email: 'dale@hillcountry.test' },
      })).body;
      await api('POST', `/rep-leads/${angelaLead.id}/win`, { as: ANGELA, body: {} });

      const queue = await api('GET', '/rep-builds', { as: ANGELA });
      eq(queue.body.builds.length, 1, 'her won lead is waiting in her queue');
      eq(queue.body.builds[0].id, angelaLead.id, 'and it is hers');

      // She sends prices she is not allowed to set, as a hand-written request
      // would. The gift card is the one thing she decides.
      const r = await api('POST', `/rep-leads/${angelaLead.id}/build`, {
        as: ANGELA,
        body: {
          reward_amount_cents: 2500,
          activation_fee_cents: 0,
          annual_fee_cents: 0,
          referral_fee_cents: 0,
          reward_fulfillment: 'platform',
        },
      });
      eq(r.status, 201, `build: ${JSON.stringify(r.body)}`);
      eq(r.body.sets_own_prices, false, 'the answer says the prices were not hers');

      const [t] = await sql(
        `select activation_fee_cents, annual_fee_cents, referral_fee_cents,
                reward_amount_cents, reward_fulfillment, charge_card_cost
           from tenants where id = $1`, [r.body.tenant_id]);
      eq(t.activation_fee_cents, 50000, 'the standard $500, not the $0 she sent');
      eq(t.annual_fee_cents, 10000, 'the standard $100, not the $0 she sent');
      eq(t.reward_amount_cents, 2500, 'the $25 card IS hers');
      // 30% of what the two cards cost: $25 + $25 = $50, so $15.
      eq(t.referral_fee_cents, 1500, '30% of the two cards, worked out from her card');
      eq(t.reward_fulfillment, 'dealer', 'they send their own cards, not the platform she asked for');
      eq(t.charge_card_cost, false, 'so they are not billed for cards 50. is not buying');
      // And the answer quotes the company's real terms, not the request's.
      eq([r.body.activation_fee_cents, r.body.annual_fee_cents, r.body.referral_fee_cents],
         [50000, 10000, 1500], 'the response reports what the company actually got');
      return '$25 card hers; $500 / $100 / $15 fee locked; her $0s and her "we send the cards" ignored';
    });

    await check('Joseph can still price a company however he likes', async () => {
      // The lock is on her, not on the build screen. Nothing above should
      // have taken anything away from Joseph.
      const lead = (await api('POST', '/rep-leads', {
        as: USERS.admin, body: { company_name: 'Josephs Pick Co', contact_name: 'Sam', email: 'sam@jpick.test' },
      })).body;
      await api('POST', `/rep-leads/${lead.id}/win`, { as: USERS.admin, body: { closed_by_rep_id: rep.Alice.id } });
      const r = await api('POST', `/rep-leads/${lead.id}/build`, {
        as: USERS.admin,
        body: { activation_fee_cents: 0, annual_fee_cents: 25000, referral_fee_cents: 9900, reward_amount_cents: 10000 },
      });
      eq(r.status, 201, `build: ${JSON.stringify(r.body)}`);
      eq(r.body.sets_own_prices, true, 'his prices are his');
      const [t] = await sql(
        'select activation_fee_cents, annual_fee_cents, referral_fee_cents from tenants where id = $1',
        [r.body.tenant_id]);
      eq([t.activation_fee_cents, t.annual_fee_cents], [0, 25000], 'exactly what he set');
      // The fee is the one price nobody sets any more, his own builds
      // included: 30% of two $100 cards.
      eq(t.referral_fee_cents, 6000, 'and the fee follows the card he chose');
      return 'free onboarding, $250 a year, a $100 card and the $60 fee that follows it';
    });

    await check('She cannot build somebody else\'s lead, through the API or the function itself', async () => {
      const bobLead = (await api('POST', '/rep-leads', {
        as: BOB, body: { company_name: 'Not Hers Co', contact_name: 'Pat', email: 'pat@nothers.test' },
      })).body;
      await api('POST', `/rep-leads/${bobLead.id}/win`, { as: BOB, body: {} });

      // Her own queue does not show it.
      const queue = await api('GET', '/rep-builds', { as: ANGELA });
      assert(!queue.body.builds.some((b) => b.id === bobLead.id), 'Bob\'s lead appeared in her queue');

      // Sent straight at the route anyway.
      const r = await api('POST', `/rep-leads/${bobLead.id}/build`, { as: ANGELA, body: {} });
      assert(r.status >= 400, `she built another rep's lead: ${JSON.stringify(r.body)}`);

      // And going round the route entirely: the function makes its own check,
      // because it is security definer and sees every row RLS would hide.
      let refused = null;
      try {
        await asUser(ANGELA.id,
          `select approve_lead_build($1,'not-hers-co','Not Hers Co','{}'::jsonb,5000,null,null,null)`,
          [bobLead.id]);
      } catch (e) { refused = e.message; }
      assert(refused && /not yours/i.test(refused), `the function allowed it: ${refused}`);
      const [still] = await sql('select build_status from rep_leads where id = $1', [bobLead.id]);
      eq(still.build_status, 'awaiting_approval', 'and nothing was built');
      return 'not in her queue; the route refuses; the function refuses on its own';
    });

    await check('Switching her off takes her build rights with her pipeline', async () => {
      await api('PATCH', `/reps/${angela.id}`, { as: USERS.admin, body: { active: false } });
      const r = await api('GET', '/rep-builds', { as: ANGELA });
      eq(r.status, 403, 'build queue');
      const [can] = await asUser(USERS.admin.id, 'select 1 as ok');
      eq(can.ok, 1, 'Joseph is unaffected');
      await api('PATCH', `/reps/${angela.id}`, { as: USERS.admin, body: { active: true } });
      eq((await api('GET', '/rep-builds', { as: ANGELA })).status, 200, 'and back on when she is');
      return 'inactive -> 403; active again -> 200';
    });

    await check('A cleared activation on her company pays her nothing, and nothing can put an earning on her', async () => {
      // This is the failure that matters: money appearing where none is owed.
      // She is on the assignment — that is what puts the company on her
      // Companies tab — so the earnings worker has to skip her on purpose.
      const [mine] = await sql(
        'select tenant_id from rep_assignments where closer_rep_id = $1 order by effective_from desc limit 1',
        [angela.id]);
      assert(mine && mine.tenant_id, 'she is not on her own company');
      await sql(
        `insert into billing_events (tenant_id, event_type, amount_cents, status, livemode, stripe_payment_intent_id, created_at)
         values ($1,'activation_charge',50000,'succeeded',true,'pi_act_angela',now())`,
        [mine.tenant_id]);
      await runRepEarningsCycle();
      const [owed] = await sql(
        'select coalesce(sum(amount_cents),0)::int t from rep_earnings where rep_id = $1', [angela.id]);
      eq(owed.t, 0, 'the worker wrote her nothing');

      // And the second lock, for every route in that is not the worker.
      let refused = null;
      try {
        await sql(
          `insert into rep_earnings (rep_id, tenant_id, role, kind, amount_cents, earned_at)
           values ($1, $2, 'closer', 'activation', 5000, now())`,
          [angela.id, mine.tenant_id]);
      } catch (e) { refused = e.message; }
      assert(refused && /earns nothing here/i.test(refused), `a hand-written earning was allowed: ${refused}`);
      return 'the worker skips her; a hand-written earning is refused by the database';
    });

    // ===========================================================================
    // Ben signed companies and then could do nothing for them: he saw them on
    // his Companies tab and every "my logo is wrong" came back to Joseph, who
    // is the bottleneck this platform exists to remove.
    section('A rep looks after the companies they signed');

    let bensCo = null;
    await check('A rep can read and fix the branding and wording of a company they are on', async () => {
      // Alice closed Josephs Pick Co earlier in this suite, so it is hers.
      const [row] = await sql(
        `select tenant_id from rep_assignments
          where closer_rep_id = $1 and effective_to is null
          order by effective_from desc limit 1`, [rep.Alice.id]);
      assert(row && row.tenant_id, 'Alice is not on any company');
      bensCo = row.tenant_id;

      const read = await api('GET', `/rep-dealers/${bensCo}/brand`, { as: ALICE });
      eq(read.status, 200, `read: ${JSON.stringify(read.body).slice(0, 200)}`);
      assert(read.body.copy_fields && read.body.copy_fields.length, 'the wording fields came back');

      const r = await api('PATCH', `/rep-dealers/${bensCo}/brand`, {
        as: ALICE,
        body: { primaryColor: '#114477', copy: { offerHow: 'send them your link' } },
      });
      eq(r.status, 200, `patch: ${JSON.stringify(r.body)}`);
      const [t] = await sql('select branding from tenants where id = $1', [bensCo]);
      eq(t.branding.primaryColor, '#114477', 'her colour change stuck');
      eq(t.branding.copy.offerHow, 'send them your link', 'and her wording');
      return 'read the brand, changed a colour and a line of wording';
    });

    await check('She can add a login for her own company', async () => {
      const r = await api('POST', `/rep-dealers/${bensCo}/admins`, {
        as: ALICE, body: { email: 'owner2@jpick.test', name: 'Second Owner' },
      });
      eq(r.status, 201, `add login: ${JSON.stringify(r.body)}`);
      const [n] = await sql(
        `select count(*)::int c from users where tenant_id = $1 and role = 'admin'`, [bensCo]);
      assert(n.c >= 2, `expected a second login, found ${n.c}`);
      return 'a second owner login added by the rep, not by Joseph';
    });

    await check('What a company PAYS is still Joseph\'s alone', async () => {
      // The one thing deliberately left out. A rep's pay depends on the
      // companies they close, so a rep who can discount is a rep who can
      // discount their way to a close.
      const read = await api('GET', `/rep-dealers/${bensCo}/pricing`, { as: ALICE });
      eq(read.status, 403, `pricing read: ${JSON.stringify(read.body)}`);
      const w = await api('PATCH', `/rep-dealers/${bensCo}/pricing`, {
        as: ALICE, body: { activation_fee_cents: 0 },
      });
      eq(w.status, 403, `pricing write: ${JSON.stringify(w.body)}`);
      const [t] = await sql('select activation_fee_cents from tenants where id = $1', [bensCo]);
      eq(t.activation_fee_cents, 0, 'nothing changed either way');
      return 'pricing read and write both 403 for a rep';
    });

    await check('She cannot touch a company that is not hers, and neither can the helper', async () => {
      // Bob's company, and the helper who is on none of them.
      const [other] = await sql(
        `select t.id from tenants t
          where t.billing_required
            and not exists (select 1 from rep_assignments a
                             where a.tenant_id = t.id and a.effective_to is null
                               and (a.closer_rep_id = $1 or a.onboarder_rep_id = $1))
          limit 1`, [rep.Alice.id]);
      assert(other && other.id, 'no company exists that is not hers');

      for (const [who, label] of [[ALICE, 'Alice'], [USERS.helper, 'the helper']]) {
        const read = await api('GET', `/rep-dealers/${other.id}/brand`, { as: who });
        eq(read.status, 403, `${label} read a company that is not theirs: ${JSON.stringify(read.body)}`);
        const w = await api('PATCH', `/rep-dealers/${other.id}/brand`, {
          as: who, body: { primaryColor: '#000000' },
        });
        eq(w.status, 403, `${label} changed a company that is not theirs`);
        const logins = await api('GET', `/rep-dealers/${other.id}/admins`, { as: who });
        eq(logins.status, 403, `${label} read another company's logins`);
      }
      // And the helper has no companies at all, so even her own list is empty.
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: USERS.helper })).status, 403,
        'the helper reached a company through the rep route');
      return 'brand, wording and logins all 403 on somebody else\'s company';
    });

    await check('Switching the rep off takes it away, and so does handing the company on', async () => {
      await api('PATCH', `/reps/${rep.Alice.id}`, { as: USERS.admin, body: { active: false } });
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: ALICE })).status, 403, 'inactive rep');
      await api('PATCH', `/reps/${rep.Alice.id}`, { as: USERS.admin, body: { active: true } });
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: ALICE })).status, 200, 'active again');

      // Handed to Bob: the current assignment is what counts, so hers ends.
      await sql(`update rep_assignments set effective_to = now()
                  where tenant_id = $1 and effective_to is null`, [bensCo]);
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: ALICE })).status, 403,
        'she kept a company after it was handed on');
      // Put it back so later checks see the suite as they expect.
      await sql(`update rep_assignments set effective_to = null
                  where tenant_id = $1 and closer_rep_id = $2`, [bensCo, rep.Alice.id]);
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: ALICE })).status, 200, 'and back');

      // Joseph is never affected by any of it.
      eq((await api('GET', `/rep-dealers/${bensCo}/brand`, { as: USERS.admin })).status, 200, 'Joseph');
      return 'inactive -> 403; handed on -> 403; Joseph unaffected throughout';
    });

    // =======================================================================
    // "let's enhance it to where I can see everybody's customers and adjust
    // those as well. I just want to be certain that I can help everything."
    //
    // He could not see one of them. The rule behind every customer row is
    // (tenant_id = current_tenant_id()) with no admin exception, and no edit
    // route for a customer existed anywhere -- so a typo'd address was
    // permanent and the invite bounced forever.
    // =======================================================================
    section('A company\'s customers, for whoever looks after that company');

    let bouncedId = null;
    let quietId = null;

    await check('Joseph can see a company\'s customers, which the database hides from him', async () => {
      // Two people carrying the two problems this screen exists for.
      const [a] = await sql(
        `insert into customers (tenant_id, name, email, phone, delivery_failed_at, delivery_error)
         values ($1, 'Dana Bounce', 'dana@wrongdomain.test', '717-555-0101', now(), 'hard bounce')
         returning id`, [bensCo]);
      // A real unsubscriber has been invited -- that is how they came to
      // unsubscribe -- so theirs carries a date already. last_invited_at
      // DEFAULTS to now(), so it is set explicitly here rather than left out.
      const [b] = await sql(
        `insert into customers (tenant_id, name, email, unsubscribed_at, last_invited_at)
         values ($1, 'Pat Quiet', 'pat@quiet.test', now(), timestamptz '2026-01-02 09:00:00+00')
         returning id`, [bensCo]);
      bouncedId = a.id;
      quietId = b.id;

      const r = await api('GET', `/rep-dealers/${bensCo}/customers`, { as: USERS.admin });
      eq(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      const names = r.body.customers.map((c) => c.name);
      assert(names.includes('Dana Bounce') && names.includes('Pat Quiet'),
        `expected both, got ${JSON.stringify(names)}`);
      const dana = r.body.customers.find((c) => c.name === 'Dana Bounce');
      assert(dana.delivery_failed_at, 'the bounce is shown on the row');
      const pat = r.body.customers.find((c) => c.name === 'Pat Quiet');
      assert(pat.unsubscribed_at, 'and the unsubscribe on theirs');
      return `${r.body.pagination.total} customers, bounce and unsubscribe both on the row`;
    });

    await check('Search narrows it, the same way it does everywhere else', async () => {
      const r = await api('GET', `/rep-dealers/${bensCo}/customers?query=wrongdomain`, { as: USERS.admin });
      eq(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      eq(r.body.customers.length, 1, JSON.stringify(r.body.customers.map((c) => c.name)));
      eq(r.body.customers[0].name, 'Dana Bounce', 'searched the address, not only the name');
      return 'one row back from a search on part of an email address';
    });

    await check('A rep sees their own company\'s customers and nobody else\'s', async () => {
      const mine = await api('GET', `/rep-dealers/${bensCo}/customers`, { as: ALICE });
      eq(mine.status, 200, JSON.stringify(mine.body).slice(0, 200));
      assert(mine.body.customers.length >= 2, 'her own company\'s list came back');

      const [other] = await sql(
        `select t.id from tenants t
          where t.id <> $2
            and not exists (select 1 from rep_assignments a
                             where a.tenant_id = t.id and a.effective_to is null
                               and (a.closer_rep_id = $1 or a.onboarder_rep_id = $1))
          limit 1`, [rep.Alice.id, bensCo]);
      assert(other && other.id, 'no company exists that is not hers');
      eq((await api('GET', `/rep-dealers/${other.id}/customers`, { as: ALICE })).status, 403,
        'she read another company\'s customers');
      eq((await api('GET', `/rep-dealers/${bensCo}/customers`, { as: USERS.helper })).status, 403,
        'the helper read a company\'s customers');
      return 'hers 200, somebody else\'s 403, the helper 403';
    });

    await check('Correcting the address clears the bounce, and the dealer gets a trail of it', async () => {
      const r = await api('PATCH', `/rep-dealers/${bensCo}/customers/${bouncedId}`, {
        as: USERS.admin, body: { email: 'Dana@RightDomain.test', phone: '717-555-0199' },
      });
      eq(r.status, 200, JSON.stringify(r.body));
      eq(r.body.email, 'dana@rightdomain.test', 'stored lowercase, like every other address here');
      eq(r.body.delivery_failed_at, null, 'the bounce survived the one change that repairs it');

      const [c] = await sql('select delivery_error from customers where id = $1', [bouncedId]);
      eq(c.delivery_error, null, 'and the reason went with it');

      // These people belong to the dealer, so the dealer can find out who
      // changed one and what it was before.
      const [log] = await sql(
        `select actor_user_id, metadata from audit_log
          where entity_type = 'customers' and entity_id = $1 and action = 'customer.corrected'`,
        [bouncedId]);
      assert(log, 'nothing reached the dealer\'s own trail');
      eq(log.metadata.changed.email.from, 'dana@wrongdomain.test', 'the trail says what it was');
      eq(log.metadata.changed.email.to, 'dana@rightdomain.test', 'and what it became');
      eq(log.metadata.bounce_cleared, true, 'and that the bounce went with it');
      return 'address fixed, bounce and reason cleared, one audit row naming both';
    });

    await check('An unsubscribe is never undone from here, by anybody', async () => {
      // Somebody who asked this business to stop asked the BUSINESS, not the
      // address. There is no field for it on the route, and putting a working
      // address back on the row is not them changing their mind.
      const r = await api('PATCH', `/rep-dealers/${bensCo}/customers/${quietId}`, {
        as: USERS.admin, body: { email: 'pat@newaddress.test', unsubscribed_at: null },
      });
      eq(r.status, 200, JSON.stringify(r.body));
      assert(r.body.unsubscribed_at, 'an admin un-unsubscribed somebody');

      const send = await api('POST', `/rep-dealers/${bensCo}/customers/${quietId}/resend`, { as: USERS.admin });
      eq(send.status, 200, JSON.stringify(send.body));
      eq(send.body.email.sent, false, 'something was sent to somebody who asked to stop');
      eq(send.body.email.reason, 'unsubscribed', JSON.stringify(send.body.email));

      // A send that never happened does not move the date of the last one
      // that did -- otherwise their row would read as freshly contacted.
      const [c] = await sql('select last_invited_at from customers where id = $1', [quietId]);
      eq(new Date(c.last_invited_at).toISOString(), '2026-01-02T09:00:00.000Z',
        'a send that never happened was dated anyway');
      return 'still unsubscribed after an address change; the resend refuses and dates nothing';
    });

    await check('A rep can fix one of their own, and cannot reach anybody else\'s', async () => {
      const r = await api('PATCH', `/rep-dealers/${bensCo}/customers/${bouncedId}`, {
        as: ALICE, body: { name: 'Dana Fixed' },
      });
      eq(r.status, 200, JSON.stringify(r.body));
      eq(r.body.name, 'Dana Fixed', 'her correction stuck');

      // A customer id from another company, asked for THROUGH a company she
      // is on: the row has to be refused on its own tenant, not only at the
      // gate, or the gate becomes the only thing standing between a rep and
      // every customer on the platform.
      const [other] = await sql('select id from customers where tenant_id <> $1 limit 1', [bensCo]);
      assert(other && other.id, 'no customer exists outside this company');
      eq((await api('PATCH', `/rep-dealers/${bensCo}/customers/${other.id}`,
        { as: ALICE, body: { name: 'Nope' } })).status, 404,
        'she edited another company\'s customer through her own company');
      eq((await api('POST', `/rep-dealers/${bensCo}/customers/${other.id}/resend`,
        { as: ALICE })).status, 404,
        'she sent to another company\'s customer through her own company');
      return 'her own fixed; a customer id from elsewhere is 404 even through her own company';
    });

    // ===========================================================================
    // "Make sure the calendar can hold thousands of follow-ups." Proving it
    // rather than asserting it: a few thousand rows are planted and a month
    // is asked for, which is what the page actually asks for.
    //
    // The figure that matters is not how fast this container is, it is the
    // PLAN. A sequential scan on a small table is quick and gets slower
    // forever; an index scan over a narrow date range does not care how many
    // rows sit behind it. So the plan is what is checked, and the clock is
    // only a sanity rail.
    section('A calendar with thousands of follow-ups on it');

    await check('Three thousand follow-ups, and a month still comes back from the index', async () => {
      await sql(
        `insert into rep_followups (user_id, title, due_on, due_time)
         select $1,
                'Call back ' || g,
                (date '2026-01-01' + (g % 365))::date,
                case when g % 3 = 0 then time '09:30' else null end
           from generate_series(1, 3000) g`,
        [ANGELA.id]
      );
      // Without this the planner is working from statistics for the table it
      // last saw, which was empty.
      await sql('analyze rep_followups');

      const [{ n }] = await sql('select count(*)::int n from rep_followups where user_id = $1', [ANGELA.id]);
      assert(n >= 3000, `only ${n} planted`);

      const plan = (await sql(
        `explain (format json)
         select * from rep_followups
          where user_id = $1 and due_on >= date '2026-03-01' and due_on < date '2026-04-01'`,
        [ANGELA.id]
      ))[0]['QUERY PLAN'][0].Plan;
      const planText = JSON.stringify(plan);
      assert(/Index/.test(planText), `a month of follow-ups is read by scanning the whole table: ${planText}`);

      const started = Date.now();
      const r = await api('GET', '/rep-calendar?from=2026-03-01&to=2026-03-31', { as: ANGELA });
      const took = Date.now() - started;
      eq(r.status, 200, `calendar: ${JSON.stringify(r.body).slice(0, 200)}`);
      const followups = r.body.items.filter((i) => i.followup_id);
      // Compared against what the database says March holds, rather than a
      // number worked out here: an expected count computed twice from the
      // same fixture proves only that the arithmetic matches itself.
      const [{ inMarch }] = await sql(
        `select count(*)::int as "inMarch" from rep_followups
          where user_id = $1 and due_on >= date '2026-03-01' and due_on <= date '2026-03-31'`,
        [ANGELA.id]);
      eq(followups.length, inMarch, 'the month came back whole, and only the month');
      assert(inMarch > 100, `only ${inMarch} in March — the fixture is not big enough to prove anything`);
      assert(followups.every((i) => i.on_date >= '2026-03-01' && i.on_date <= '2026-03-31'),
        'a day outside the month came back');
      assert(followups.some((i) => i.at_time), 'appointment times are not coming through');
      // Generous on purpose: this is a shared container, and the point of the
      // check above is the plan, not the clock.
      assert(took < 5000, `a month took ${took}ms with 3,000 follow-ups on the calendar`);
      return `${n} follow-ups; March came back in ${took}ms, by index`;
    });

    await check('The board caps each column and still reports the real total', async () => {
      // SmartScale are making ten thousand calls a month. A board that drew
      // every card would send megabytes to a phone to render cards nobody
      // scrolls to -- and a board that silently showed only what fitted
      // would be worse, because the heading would be a lie.
      const before = (await api('GET', '/rep-pipeline', { as: ANGELA })).body;
      const already = before.totals.working;
      await sql(
        `insert into rep_leads (company_name, contact_name, email, found_on, status, brought_in_by_rep_id)
         select 'Volume Co ' || g, 'Pat', 'pat' || g || '@volume.test', current_date, 'open', $1
           from generate_series(1, 200) g`,
        [angela.id]);

      const r = await api('GET', '/rep-pipeline', { as: ANGELA });
      eq(r.status, 200, 'pipeline');
      const cap = r.body.cards_per_column;
      assert(cap > 0 && cap <= 200, `odd cap: ${cap}`);
      eq(r.body.working.length, cap, 'the column is capped at the cap');
      eq(r.body.totals.working, already + 200, 'but the heading counts every one of them');
      assert(r.body.totals.working > r.body.working.length,
        'the test did not actually exceed the cap');

      // Capped, not truncated at random: the newest are the ones kept.
      assert(r.body.working.every((c) => c.company_name),
        'a card came back without a company name');

      // And the payload stays something a phone can hold.
      const bytes = JSON.stringify(r.body).length;
      assert(bytes < 200000, `the board sent ${bytes} bytes with 200+ leads in one column`);
      return `${r.body.totals.working} working, ${cap} drawn, ${bytes} bytes`;
    });

    await check('Her morning digest says how many there really are, and stays short', async () => {
      // Hundreds due on one day is a normal Tuesday at ten thousand calls a
      // month. The digest has to be honest about the number and still be
      // readable on a phone, which means the count and the list part ways.
      const today = (await sql(`select current_date::text as d`))[0].d;
      await sql(
        `insert into rep_followups (user_id, title, due_on)
         select $1, 'Ring back ' || g, current_date from generate_series(1, 300) g`,
        [ANGELA.id]);

      const out = await runFollowupReminderCycle({ dryRun: true, force: true });
      const hers = out.details.find((d) => d.email === 'angela@smartscale.test');
      assert(hers && hers.wouldSend, `no digest planned for her: ${JSON.stringify(out.details)}`);
      assert(hers.wouldSend.today >= 300, `the count is short: ${hers.wouldSend.today}`);

      // The email itself: the true number in the subject, a readable body.
      const rows = await sql(
        `select id, title, note, due_on::text as due_on, due_time::text as due_time
           from rep_followups where user_id = $1 and due_on = $2::date and done_at is null
          order by title limit 25`, [ANGELA.id, today]);
      const mail = followupDigestEmail.build({
        name: 'Angela', today: rows, overdue: [], todayIso: today, repsUrl: 'x',
        moreToday: hers.wouldSend.today - rows.length, totalToday: hers.wouldSend.today, totalOverdue: 0,
      });
      assert(new RegExp(String(hers.wouldSend.today)).test(mail.subject),
        `the subject hides the real number: ${mail.subject}`);
      assert(/more today/.test(mail.text), `the body does not say what it left out:\n${mail.text.slice(0, 300)}`);
      const lines = mail.text.split('\n').length;
      assert(lines < 80, `${lines} lines is not a digest`);
      return `${hers.wouldSend.today} due, subject says so, body is ${lines} lines`;
    });

    await check('Her morning digest still has one day to read, not three thousand', async () => {
      const [{ due }] = await sql(
        `select count(*)::int due from rep_followups
          where user_id = $1 and done_at is null and due_on = date '2026-03-15'`,
        [ANGELA.id]);
      assert(due > 0, 'nothing planted on the day being checked');
      assert(due < 20, `${due} on one day is not a day's list`);
      return `${due} due on 15 March, out of 3,000`;
    });

    // ===========================================================================
    // Joseph has had no weekly view of any of this. Handing the building of
    // dealers to an agency makes that matter more, not less: the point is
    // that he stops being in the middle of it, and a loop he is out of has
    // to report itself.
    section('The Monday status report');

    // A cycle that actually SENDS is run the way it really runs: as its own
    // process, through the CLI entry point, with the same trimmed environment
    // the API child gets. Not for purity -- this suite's own process inherited
    // the sandbox's outbound proxy, and Node bakes that into fetch at startup,
    // so an in-process send to the Postmark stand-in on 127.0.0.1 comes back
    // as a bare "fetch failed" no matter what the environment says afterwards.
    //
    // The gate checks below (not Monday, too early) stay in-process: they
    // return before anything is sent, and they need to be handed a date.
    const runReportProcess = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['src/workers/runWeeklyStatusReport.js', '--now'], {
        cwd: API_DIR,
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME,
          DATABASE_URL: dbUrl(DB),
          EMAIL_FROM_ADDRESS: 'notifications@referwith50.test',
          POSTMARK_SERVER_TOKEN: 'postmark-test-token',
          POSTMARK_API_BASE: `http://127.0.0.1:${PORTS.postmark}`,
          FRONTEND_BASE_URL: FRONTEND,
        },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', () => {
        // Taken from the runner's own marker, not from the first "{" in the
        // output: the worker logs a JSON line of its own before this, and
        // parsing from the first brace reads that instead.
        const marker = 'Weekly status worker finished:';
        const at = out.indexOf(marker);
        if (at < 0) return reject(new Error(`the worker printed no summary:\n${out}`));
        try { resolve(JSON.parse(out.slice(at + marker.length))); }
        catch (err) { reject(new Error(`${err.message}\n${out}`)); }
      });
    });

    await check('A Monday morning run emails Joseph one short report, naming each rep\'s week', async () => {
      const before = sent.length;
      // force skips the Monday and 7am gates, which is what the CLI's --now
      // does. Everything else about the run is the real one.
      const out = await runReportProcess();
      eq(out.errored, 0, `errors: ${JSON.stringify(out.details)}`);
      eq(out.sent, 1, 'one report, to the one admin on the 50. tenant');
      assert(sent.length === before + 1, 'exactly one email');

      const mail = sent[sent.length - 1];
      eq(mail.To, 'joseph@fifty.test', 'to Joseph');
      // His own standing rule for a subject line, and this one answers
      // itself on the first line.
      assert(mail.Subject.includes('?'), `the subject asks something: ${mail.Subject}`);
      assert(/Angela \(SmartScale Global\)/.test(mail.TextBody),
        `an agency rep is named with who she sells for:\n${mail.TextBody}`);
      assert(/Alice Rep/.test(mail.TextBody), '50.\'s own reps are in it too');
      assert(/not signed up yet/.test(mail.TextBody), 'the middle column is reported, not just wins');
      // Short enough to read on a phone before the day starts.
      assert(mail.TextBody.split('\n').length < 40, `too long to read: ${mail.TextBody.split('\n').length} lines`);
      return mail.Subject;
    });

    await check('It goes out once a week, not once an hour', async () => {
      const before = sent.length;
      await runReportProcess();
      await runReportProcess();
      eq(sent.length, before, 'the next ticks of the same day send nothing');
      const [row] = await sql(
        `select count(*)::int n from rep_week_report_emails where sent_at is not null`);
      eq(row.n, 1, 'one row in the ledger, which is what holds it to once');
      return 'two more cycles, no second email';
    });

    await check('Six days out of seven it does nothing at all, and never before 7am', async () => {
      // A Wednesday, and then a Monday at 3am. Both in New York time, which
      // is the zone the whole system means by a day.
      const wednesday = new Date('2026-11-25T15:00:00Z');
      const mondayEarly = new Date('2026-11-23T08:00:00Z'); // 3am Eastern
      const a = await runWeeklyStatusCycle({ now: wednesday });
      eq(a.notMonday, true, 'a Wednesday is not a Monday');
      eq(a.sent, 0, 'and sends nothing');
      const b = await runWeeklyStatusCycle({ now: mondayEarly });
      eq(b.tooEarly, true, '3am on a Monday is too early');
      eq(b.sent, 0, 'and sends nothing');
      return 'Wednesday -> notMonday; Monday 3am -> tooEarly';
    });

    await check('A rep who did nothing is named, not given a line of zeros', async () => {
      // Carol has no leads and no companies. A line reading "0 new leads, 0
      // won" for every quiet rep is how a short report stops being short;
      // a list of names is enough to notice the same one three weeks running.
      const mail = sent[sent.length - 1];
      assert(/Nothing from:/.test(mail.TextBody), `no quiet list:\n${mail.TextBody}`);
      assert(!/0 new leads/.test(mail.TextBody), 'a quiet rep got a line of zeros');
      return 'quiet reps listed by name on one line';
    });

    await check('The report is service-role only — nobody signed in can read it', async () => {
      // Two ways a table can be shut: no GRANT at all (the query is refused)
      // or RLS with no policy (it succeeds and returns nothing). Either is a
      // closed door; what would be a bug is rows coming back.
      const how = [];
      for (const who of [USERS.admin, USERS.helper, ALICE, ANGELA]) {
        try {
          const rows = await asUser(who.id, 'select id from rep_week_report_emails');
          eq(rows.length, 0, `${who.email} read the report ledger`);
          how.push('no rows');
        } catch (err) {
          assert(/permission denied/i.test(err.message), `${who.email}: ${err.message}`);
          how.push('refused');
        }
      }
      return `admin, helper, rep and agency rep: ${how.join(', ')}`;
    });

    // ===========================================================================
    section('Everyone else is still shut out');
    await check('A dealer\'s own admin gets 403 on every rep route, reps included', async () => {
      for (const [m, p] of [['GET', '/reps'], ['GET', '/rep-leads'], ['GET', '/rep-dealers'], ['GET', '/rep-money/overview'], ['GET', '/rep-settings']]) {
        const r = await api(m, p, { as: USERS.dealer });
        eq(r.status, 403, `${m} ${p}`);
      }
      const rows = await asUser(USERS.dealer.id, 'select id from rep_leads');
      eq(rows.length, 0, 'RLS: a dealer reads no leads');
      return 'dealer admin: 403 everywhere, zero rows from the database';
    });

    await check('The helper still runs the pipeline and still sees no dollar amount', async () => {
      const reps = await api('GET', '/reps', { as: USERS.helper });
      eq(reps.status, 200, 'reps');
      assert(reps.body.reps.length >= 3, 'sees every rep');
      const text = JSON.stringify(reps.body);
      assert(!/owed_cents|earned_this_month_cents/.test(text), `money leaked to the helper: ${text.slice(0, 200)}`);
      eq((await api('GET', '/rep-leads', { as: USERS.helper })).status, 200, 'leads');
      eq((await api('GET', '/rep-money/overview', { as: USERS.helper })).status, 403, 'overview');
      const rows = await asUser(USERS.helper.id, 'select amount_cents from rep_earnings');
      eq(rows.length, 0, 'RLS: the helper reads no earnings');
      return 'helper: reps and leads yes, no money field anywhere, no earnings rows at all';
    });

    await check('Without the Supabase key the platform says so plainly instead of half-making a login', async () => {
      const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      const admin = require('../../src/lib/supabaseAdmin');
      eq(admin.isConfigured(), false, 'isConfigured');
      let message = '';
      try { await admin.createPasswordlessUser('x@y.test'); } catch (e) { message = e.message; }
      assert(/SUPABASE_SERVICE_ROLE_KEY is not set/.test(message), `message: ${message}`);
      assert(/service_role/.test(message), 'the message says where to get it');
      process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
      return 'a missing key fails loudly, naming the setting and where it comes from';
    });
  } catch (err) {
    // The API runs as a child: if it died, its own output is the only thing
    // that says why, so never swallow it behind a bare connection refusal.
    console.error(`\nThe suite stopped: ${err.message}`);
    if (apiLines.length) console.error(`\n--- API output ---\n${apiLines.slice(-40).join('\n')}`);
    results.push({ section: currentSection, title: `suite stopped: ${err.message}`, pass: false });
  } finally {
    if (apiChild) apiChild.kill();
    authServer.close(); stubServer.close();
    await db.end().catch(() => {});
    try { await require('../../src/db').pool.end(); } catch (e) { /* already closed */ }
    const a = new Client({ connectionString: PG_ADMIN_URL });
    await a.connect(); await a.query(`drop database if exists ${DB} with (force)`); await a.end();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
