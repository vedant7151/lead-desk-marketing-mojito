-- Support fast sorting/date-range scans on leads and grouping/lookups on notes.
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at);
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
