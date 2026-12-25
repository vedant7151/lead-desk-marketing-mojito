# Incidents

Summary of the six reported problems in Lead Desk, how each was diagnosed, the root cause, the fix applied, and the regression test backing it up.

All tests are in `test/incidents.test.js` and run with `npm test` (`node --test test/`). Each test was written and verified to fail before the corresponding fix and pass after it.

---

## 1. Late-night leads missing from the next morning's summary

**Report:** *"Leads that come in late at night are missing from the next morning's summary."*

**How I found it:**
Reviewed `server/lib/digest.js` alongside the production note in `README.md` (API runs on AWS Lambda in `ap-south-1`, where the scheduler triggers `POST /api/internal/digest` at 9:00 AM IST). Reproducing `digestWindow()` under `TZ=UTC` showed the window start shifted by 5.5 hours: `2026-03-10T00:00:00.000Z` (05:30 AM IST) instead of `2026-03-09T18:30:00.000Z` (00:00 AM IST).

**Root cause:**
In `server/lib/digest.js`, `start` was constructed without an explicit timezone offset:

```js
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

The comment assumed AWS Lambda in Mumbai uses IST as local time, whereas Lambda containers run in UTC by default (and any host outside IST has the same bug). Because `start` parsed as UTC midnight, leads arriving between 00:00:00 and 05:29:59.999 IST fell before `start` and were omitted from the digest.

**Fix (`b6c2f9f`):**
Parsed `start` with the explicit `+05:30` offset (`new Date(\`${ymd}T00:00:00.000+05:30\`)`) so the summary window always covers the full 24-hour IST day regardless of host OS timezone. (Refactored into a shared `istDayWindow(date)` helper in `987ed1a` so `/api/stats` uses the exact same IST boundary calculation.)

**Test:**
- `digest window covers full IST day even when server TZ is UTC` spawns Node with `TZ=UTC` and verifies `start` and `end` match `00:00:00.000+05:30` and `23:59:59.999+05:30`. Before fix: `start` was `2026-03-10T00:00:00.000Z` (fail). After fix: `2026-03-09T18:30:00.000Z` (pass).
- `digest includes leads from the full IST day and excludes neighbouring days` verifies `POST /api/internal/digest` includes after-midnight and late-night IST leads and excludes adjacent IST days.

---

## 2. "Leads today" counter drops back to zero in production

**Report:** *"The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."*

**How I found it:**
Checked `GET /api/stats` and `POST /api/leads` in `server/app.js` against the production notes describing multiple concurrent AWS Lambda instances that are frozen and shut down when idle.

**Root cause:**
The counter lived in process memory (`let leadsToday = 0; let counterDay = clock().toDateString();`) inside `createApp()`.
- On a developer's laptop, a single long-running Node process serves every request, so the variable looks correct.
- On AWS Lambda, cold starts initialize `leadsToday` back to `0`, and requests routed to different containers see different in-memory counts.
- `clock().toDateString()` also used the server's local timezone rather than IST.

**Fix (`987ed1a`):**
- Removed the in-memory `leadsToday` and `counterDay` variables from `server/app.js`.
- Exported `istDayWindow(date)` from `server/lib/digest.js` and updated `GET /api/stats` to query SQLite directly (`SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?`) for the current IST day.
- Passed `clock().toISOString()` as `created_at` on `POST /api/leads` so injected clocks match inserted timestamps and production continues storing ISO-8601 UTC strings.

**Test:**
- `leadsToday persists across API instances and reflects the current IST day` creates two separate `createApp()` instances sharing one database, seeds a lead from yesterday IST and today IST, posts a new lead to instance A, and checks `GET /api/stats` on instance B. Before fix: returned `0` instead of `2` (fail). After fix: returns `2` (pass).

---

## 3. Leads list takes several seconds to load

**Report:** *"The leads list takes several seconds to load now that we have a few hundred leads."*

**How I found it:**
Read `GET /api/leads` in `server/app.js` alongside the production note that each SQLite query is a ~10 ms network round trip.

**Root cause:**
Classic N+1 query pattern. After fetching the list of leads, the route looped over every lead and executed up to two additional queries per row:
- `SELECT name FROM users WHERE id = ?` (for `owner_name`)
- `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` (for `notes_count`)

With 400 leads, a single page load executed up to ~800 round trips (~8 seconds at 10 ms/query). There were also no indexes on `leads(created_at)` or `notes(lead_id)`.

**Fix (`b88938b`):**
- Replaced the per-row query loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) AS note_counts ON note_counts.lead_id = leads.id`.
- Added `server/migrations/005_query_indexes.sql` creating `idx_leads_created_at` on `leads(created_at)` and `idx_notes_lead_id` on `notes(lead_id)`.

**Test:**
- `GET /api/leads loads owner names and note counts without N+1 queries` seeds 100 leads (mix of assigned/unassigned and 0/1/2 notes), counts `db.prepare` calls during `GET /api/leads`, and verifies accurate `owner_name` and `notes_count` values. Before fix: `152` queries (fail). After fix: `2` queries — 1 for auth, 1 for the leads list (pass).

---

## 4. Sales manager can see Accounts team leads

**Report:** *"A sales manager says she can see leads that belong to the Accounts team."*

**How I found it:**
Inspected `server/lib/access.js` and then audited every route in `server/app.js` that reads or modifies a lead.

**Root cause:**
Two authorization gaps:
1. In `server/lib/access.js`, `leadScope()` grouped `manager` with `admin`:
   ```js
   if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };
   ```
   contrary to its documented rule (`manager - every lead in their team`).
2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` looked up leads solely by `id` without applying `leadScope(req.user)`, allowing direct cross-team reads and note creation by ID even after fixing the list endpoint.

**Fix (`ac9d47a`):**
- Split `manager` out in `server/lib/access.js` to return `{ where: 'leads.team = ?', params: [user.team] }`.
- Applied `leadScope(req.user)` in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when a lead is outside the caller's scope (avoiding leaking the existence of other teams' leads).

**Test:**
- `managers can only list, view, and comment on leads in their own team` verifies admin sees all teams, sales and accounts managers only see their own team's leads in `GET /api/leads`, direct `GET /api/leads/:id` and `POST /api/leads/:id/notes` against another team's lead return `404` (with no note inserted), and a sales manager can still open leads assigned to teammates in sales. Before fix: sales manager saw all 3 leads including Accounts (fail). After fix: pass.

---

## 5. Notes show up empty after the latest database migration

**Report:** *"After the latest database migration, the notes on every lead show up empty."*

**How I found it:**
Inspected `server/migrations/003_notes_content.sql`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`, and `server/seed.js`.

**Root cause:**
1. `server/migrations/003_notes_content.sql` added `content TEXT` (initially `NULL` for all existing rows) and then ran:
   ```sql
   UPDATE notes SET content = body WHERE content IS NOT NULL;
   ```
   Because the filter was inverted (`IS NOT NULL` instead of `IS NULL`), it matched zero rows, leaving `content` as `NULL` for every pre-migration note while `GET /api/leads/:id` selects `notes.content AS text`.
2. `server/seed.js` also inserted sample notes into `body` only, leaving `content` as `NULL` when seeding a fresh database after migrations ran.

Because `README.md` specifies that migrations `001`–`003` have already been applied in production, `003_notes_content.sql` was **not** edited.

**Fix (`2fb08dc`):**
- Added `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
- Updated `server/seed.js` to populate both `body` and `content` when inserting sample notes.

**Test:**
- `migration backfills notes.content from notes.body without overwriting existing content` replays the exact production migration sequence (`001`–`002`, insert note, `003`, insert newer note with distinct `content`, then run `migrate(db)`), and checks `GET /api/leads/:id`. Before fix: pre-migration note returned `null` (fail). After fix: returns `'Called client, send proposal'` and keeps the newer note's `'kept content'` untouched (pass).

---

## 6. Duplicate leads and duplicate thank-you emails

**Report:** *"Some people get our thank-you message twice, and their lead shows up twice in the list."*

**How I found it:**
Inspected `POST /api/leads` in `server/app.js`, `server/migrations/001_init.sql`, and `web/src/EnquiryForm.jsx` alongside the production note that mobile users on slow connections often tap Send more than once.

**Root cause:**
`EnquiryForm.jsx` already generated a `submission_id` UUID per submission, and `leads` already had a `submission_id` column, but:
1. There was no `UNIQUE` constraint or deduplication check on `leads.submission_id`.
2. `POST /api/leads` called `await mailer.send(...)` **before** inserting into SQLite. Even with a pre-insert `SELECT`, two concurrent requests would both pass the check during the async email send and both insert and email.
3. The Send button in `EnquiryForm.jsx` stayed enabled while a submission was in flight.

**Fix (`2a7f136`):**
- Added `server/migrations/006_unique_submission_id.sql` creating a partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` (allowing multiple `NULL` values for callers that omit `submission_id`).
- Updated `POST /api/leads` in `server/app.js` to normalize `submission_id` and **insert into SQLite before sending the email**. On a `UNIQUE constraint failed` error, the handler fetches the existing lead and returns `200 { id, duplicate: true }` without sending a second email. Also trimmed `email` passed to `mailer.send()` to match the stored address.
- Added `submitting` state in `web/src/EnquiryForm.jsx` to ignore repeat submits and disable the Send button while the request is in flight.

*Production note:* Before running migration `006` against an existing database that may already contain duplicate non-null `submission_id` rows, check for duplicates (`SELECT submission_id, COUNT(*) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id HAVING COUNT(*) > 1`) and reconcile them first so index creation succeeds.

**Test:**
- `duplicate submission_id requests (concurrent and sequential) create one lead and send one email` fires two concurrent `POST /api/leads` requests via `Promise.all` with the same `submission_id`, followed by a sequential retry, and then two requests with no `submission_id`. Before fix: `2` leads created for concurrent double-tap (fail). After fix: `1` lead and `1` email for both concurrent and sequential duplicates (returning `201` and `200` with the same `id`), and `2` additional leads created when `submission_id` is omitted (pass).
