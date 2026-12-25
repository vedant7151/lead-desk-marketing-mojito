-- Enforce idempotency on non-null submission_id values across concurrent requests and instances.
-- Partial index allows multiple NULL values for clients that do not send a submission_id.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
