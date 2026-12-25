import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Problem 1: Daily digest must use IST regardless of server OS timezone (Lambda runs in UTC).
test('digest window covers full IST day even when server TZ is UTC', () => {
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date('2026-03-11T03:30:00.000Z')); // 2026-03-11 09:00 IST
    console.log(JSON.stringify({
      ymd: w.ymd,
      start: w.start.toISOString(),
      end: w.end.toISOString(),
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const w = JSON.parse(out.trim());
  assert.equal(w.ymd, '2026-03-10');
  assert.equal(w.start, '2026-03-09T18:30:00.000Z'); // 2026-03-10 00:00:00.000 IST
  assert.equal(w.end, '2026-03-10T18:29:59.999Z');   // 2026-03-10 23:59:59.999 IST
});

test('digest includes leads from the full IST day and excludes neighbouring days', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-03-11T03:30:00.000Z') }); // 9:00 AM IST
  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('Too Early', 'early@mail.example', 'Hi', 'sales', '2026-03-09T18:29:59.999Z');     // 2026-03-09 23:59:59.999 IST
  insert.run('After Midnight', 'am@mail.example', 'Hi', 'sales', '2026-03-09T19:00:00.000Z');   // 2026-03-10 00:30:00.000 IST
  insert.run('Late Night', 'pm@mail.example', 'Hi', 'sales', '2026-03-10T18:15:00.000Z');       // 2026-03-10 23:45:00.000 IST
  insert.run('Next Day', 'next@mail.example', 'Hi', 'sales', '2026-03-10T18:30:00.000Z');       // 2026-03-11 00:00:00.000 IST

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-03-10');
  assert.deepEqual(
    res.body.leads.map((l) => l.name),
    ['After Midnight', 'Late Night'],
  );
  await t.close();
});

// Problem 2: Leads today counter must come from the database (not process memory) and use IST day bounds.
test('leadsToday persists across API instances and reflects the current IST day', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = () => new Date('2026-03-11T03:30:00.000Z'); // 2026-03-11 09:00 IST

  // Seed one lead from yesterday IST (2026-03-10 23:45 IST) and one from today IST (2026-03-11 00:15 IST).
  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('Yesterday', 'y@mail.example', 'Hi', 'sales', '2026-03-10T18:15:00.000Z');
  insert.run('Early Today', 't@mail.example', 'Hi', 'sales', '2026-03-10T18:45:00.000Z');

  const appA = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: now });
  const appB = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: now });
  const serverA = await new Promise((r) => { const s = appA.listen(0, () => r(s)); });
  const serverB = await new Promise((r) => { const s = appB.listen(0, () => r(s)); });
  try {
    const baseA = `http://127.0.0.1:${serverA.address().port}`;
    const baseB = `http://127.0.0.1:${serverB.address().port}`;

    // Create a lead on instance A.
    const created = await fetch(`${baseA}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'New Lead', email: 'n@mail.example', message: 'Hello' }),
    });
    assert.equal(created.status, 201);

    // Instance B (simulating a cold start / different Lambda container) must see both today's leads.
    const statsB = await fetch(`${baseB}/api/stats`).then((r) => r.json());
    assert.equal(statsB.leadsToday, 2);
  } finally {
    await new Promise((r) => serverA.close(r));
    await new Promise((r) => serverB.close(r));
  }
});

// Problem 5: Notes created before migration 003 had content left NULL because of WHERE content IS NOT NULL.
test('migration backfills notes.content from notes.body without overwriting existing content', async () => {
  const db = openDb(':memory:');
  const migDir = join(ROOT, 'server', 'migrations');
  // Simulate production history: 001 & 002 ran, notes existed, then 003 ran.
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(join(migDir, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, '2026-03-01T00:00:00.000Z');
  }
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Priya', 'priya@mail.example', 'Need quote', 'sales',
    ).lastInsertRowid,
  );
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
    leadId, 1, 'Called client, send proposal',
  );
  db.exec(readFileSync(join(migDir, '003_notes_content.sql'), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
    '003_notes_content.sql', '2026-03-05T00:00:00.000Z',
  );
  // A newer note already has content populated and must not be overwritten.
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leadId, 1, 'old text', 'kept content',
  );

  // Run pending migrations (does NOT re-run 001..003).
  migrate(db);

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/api/leads/${leadId}`, { headers: { 'x-user-id': '1' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.notes.length, 2);
    assert.equal(body.notes[0].text, 'Called client, send proposal');
    assert.equal(body.notes[1].text, 'kept content');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// Problem 3: GET /api/leads must avoid N+1 queries (each query is a ~10ms network round trip in production).
test('GET /api/leads loads owner names and note counts without N+1 queries', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)',
  );
  for (let i = 0; i < 100; i++) {
    const owner = i % 2 === 0 ? 2 : null;
    const created = new Date(Date.UTC(2026, 2, 10, 0, i)).toISOString();
    const leadId = Number(insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', owner, created).lastInsertRowid);
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(leadId, 2, `Note ${n}`, `Note ${n}`);
    }
  }

  let queries = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    queries += 1;
    return origPrepare(sql);
  };

  try {
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 100);
    assert.equal(queries, 2, `expected 2 queries (auth + leads list), got ${queries}`);

    // Results are ordered newest-first: Lead 99 (unassigned, 0 notes), Lead 98 (owner User 2, 2 notes).
    const lead99 = res.body.find((l) => l.name === 'Lead 99');
    const lead98 = res.body.find((l) => l.name === 'Lead 98');
    assert.equal(lead99.owner_name, null);
    assert.equal(lead99.notes_count, 0);
    assert.equal(lead98.owner_name, 'User 2');
    assert.equal(lead98.notes_count, 2);
  } finally {
    t.db.prepare = origPrepare;
    await t.close();
  }
});

// Problem 4: Managers must only see/access leads in their own team (list, detail, and notes).
test('managers can only list, view, and comment on leads in their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'member', team: 'sales' });
  addUser(t.db, { id: 4, role: 'manager', team: 'accounts' });

  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const salesMemberLead = Number(insert.run('Sales Member Lead', 'sm@mail.example', 'Hi', 'sales', 3).lastInsertRowid);
  insert.run('Sales Unassigned', 'su@mail.example', 'Hi', 'sales', null);
  const accountsLead = Number(insert.run('Accounts Lead', 'a@mail.example', 'Billing', 'accounts', 4).lastInsertRowid);

  try {
    // Admin sees all 3.
    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.body.length, 3);

    // Sales manager sees both sales leads, never the accounts lead.
    const salesMgrList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesMgrList.status, 200);
    assert.deepEqual(
      salesMgrList.body.map((l) => l.name).sort(),
      ['Sales Member Lead', 'Sales Unassigned'],
    );

    // Accounts manager sees only the accounts lead.
    const accountsMgrList = await t.request('/api/leads', { userId: 4 });
    assert.deepEqual(accountsMgrList.body.map((l) => l.name), ['Accounts Lead']);

    // Direct access by ID to another team's lead must be denied (404).
    const detailDenied = await t.request(`/api/leads/${accountsLead}`, { userId: 2 });
    assert.equal(detailDenied.status, 404);

    const noteDenied = await t.request(`/api/leads/${accountsLead}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Should not be allowed' },
    });
    assert.equal(noteDenied.status, 404);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);

    // Sales manager can still view and note a sales lead assigned to a teammate.
    const detailAllowed = await t.request(`/api/leads/${salesMemberLead}`, { userId: 2 });
    assert.equal(detailAllowed.status, 200);
  } finally {
    await t.close();
  }
});

// Problem 6: Double-taps/retries with the same submission_id must not create duplicate leads or emails.
test('duplicate submission_id requests (concurrent and sequential) create one lead and send one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Ravi Kumar',
    email: 'ravi@mail.example',
    message: 'Interested in SEO',
    submission_id: 'sub-uuid-1234',
  };

  try {
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
    assert.equal(r1.body.id, r2.body.id);

    // A later retry with the same submission_id is also idempotent.
    const r3 = await t.request('/api/leads', { method: 'POST', body: payload });
    assert.equal(r3.status, 200);
    assert.equal(r3.body.id, r1.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    // Multiple requests without submission_id are still allowed (partial unique index).
    const noSid = { name: 'Other', email: 'other@mail.example', message: 'Hi' };
    const n1 = await t.request('/api/leads', { method: 'POST', body: noSid });
    const n2 = await t.request('/api/leads', { method: 'POST', body: noSid });
    assert.equal(n1.status, 201);
    assert.equal(n2.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 3);
  } finally {
    await t.close();
  }
});
