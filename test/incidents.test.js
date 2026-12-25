import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startTestServer } from './helpers.js';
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
