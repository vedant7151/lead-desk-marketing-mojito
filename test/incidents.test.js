import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startTestServer } from './helpers.js';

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
