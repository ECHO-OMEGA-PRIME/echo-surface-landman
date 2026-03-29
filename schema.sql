-- echo-surface-landman schema v1.0.0
-- Surface Rights: ROW, Easements, Chain of Title for Transmission Lines
-- Run: npx wrangler d1 execute echo-surface-landman --remote --file=schema.sql

-- ═══════════════════════════════════════════════════════════
-- CLIENTS — companies hiring landman services (e.g. Encore Electric)
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  contact_name TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  industry TEXT DEFAULT 'electric_utility',
  address TEXT,
  city TEXT,
  state TEXT DEFAULT 'TX',
  zip TEXT,
  notes TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ═══════════════════════════════════════════════════════════
-- PROJECTS — transmission line corridors, pipeline routes, etc.
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  name TEXT NOT NULL,
  description TEXT,
  project_type TEXT DEFAULT 'transmission_line',
  corridor_length_miles REAL,
  corridor_width_ft REAL,
  county TEXT,
  state TEXT DEFAULT 'TX',
  start_point TEXT,
  end_point TEXT,
  voltage_kv REAL,
  budget REAL,
  spent REAL DEFAULT 0,
  deadline TEXT,
  status TEXT DEFAULT 'planning',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_client ON projects(client_id);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);

-- ═══════════════════════════════════════════════════════════
-- TRACTS — individual parcels along the corridor
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS tracts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  tract_number TEXT NOT NULL,
  legal_description TEXT,
  county TEXT,
  state TEXT DEFAULT 'TX',
  acreage REAL,
  affected_acreage REAL,
  survey_name TEXT,
  abstract_number TEXT,
  block TEXT,
  section TEXT,
  subdivision TEXT,
  parcel_id TEXT,
  latitude REAL,
  longitude REAL,
  zoning TEXT,
  land_use TEXT,
  appraised_value REAL,
  status TEXT DEFAULT 'identified',
  priority INTEGER DEFAULT 5,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tracts_project ON tracts(project_id);
CREATE INDEX IF NOT EXISTS idx_tracts_status ON tracts(status);
CREATE INDEX IF NOT EXISTS idx_tracts_county ON tracts(county);

-- ═══════════════════════════════════════════════════════════
-- LANDOWNERS — current surface owners
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS landowners (
  id TEXT PRIMARY KEY,
  first_name TEXT,
  last_name TEXT,
  company_name TEXT,
  entity_type TEXT DEFAULT 'individual',
  email TEXT,
  phone TEXT,
  phone2 TEXT,
  address TEXT,
  city TEXT,
  state TEXT,
  zip TEXT,
  preferred_contact TEXT DEFAULT 'phone',
  do_not_contact INTEGER DEFAULT 0,
  disposition TEXT DEFAULT 'not_contacted',
  sentiment TEXT DEFAULT 'unknown',
  last_contacted_at TEXT,
  total_interactions INTEGER DEFAULT 0,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_landowners_disposition ON landowners(disposition);
CREATE INDEX IF NOT EXISTS idx_landowners_phone ON landowners(phone);
CREATE INDEX IF NOT EXISTS idx_landowners_name ON landowners(last_name, first_name);

-- ═══════════════════════════════════════════════════════════
-- TRACT_OWNERS — many-to-many: which landowners own which tracts
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS tract_owners (
  id TEXT PRIMARY KEY,
  tract_id TEXT NOT NULL REFERENCES tracts(id),
  landowner_id TEXT NOT NULL REFERENCES landowners(id),
  ownership_type TEXT DEFAULT 'fee_simple',
  ownership_pct REAL DEFAULT 100.0,
  acquisition_date TEXT,
  deed_reference TEXT,
  is_current INTEGER DEFAULT 1,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tract_owners_tract ON tract_owners(tract_id);
CREATE INDEX IF NOT EXISTS idx_tract_owners_landowner ON tract_owners(landowner_id);

-- ═══════════════════════════════════════════════════════════
-- CHAIN_OF_TITLE — historical ownership records per tract
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS chain_of_title (
  id TEXT PRIMARY KEY,
  tract_id TEXT NOT NULL REFERENCES tracts(id),
  event_order INTEGER NOT NULL,
  event_date TEXT,
  doc_type TEXT NOT NULL,
  instrument_number TEXT,
  book TEXT,
  page TEXT,
  grantor TEXT NOT NULL,
  grantee TEXT NOT NULL,
  legal_description TEXT,
  consideration TEXT,
  interest_conveyed TEXT,
  encumbrances TEXT,
  exceptions TEXT,
  recording_date TEXT,
  county TEXT,
  verified INTEGER DEFAULT 0,
  gap_detected INTEGER DEFAULT 0,
  gap_notes TEXT,
  source TEXT,
  source_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chain_tract ON chain_of_title(tract_id);
CREATE INDEX IF NOT EXISTS idx_chain_order ON chain_of_title(tract_id, event_order);
CREATE INDEX IF NOT EXISTS idx_chain_grantor ON chain_of_title(grantor);
CREATE INDEX IF NOT EXISTS idx_chain_grantee ON chain_of_title(grantee);

-- ═══════════════════════════════════════════════════════════
-- ROW_AGREEMENTS — Right of Way acquisitions
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS row_agreements (
  id TEXT PRIMARY KEY,
  tract_id TEXT NOT NULL REFERENCES tracts(id),
  landowner_id TEXT NOT NULL REFERENCES landowners(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  row_type TEXT DEFAULT 'permanent',
  width_ft REAL,
  length_ft REAL,
  area_acres REAL,
  offer_amount REAL,
  counter_amount REAL,
  final_amount REAL,
  per_acre_rate REAL,
  annual_payment REAL,
  payment_type TEXT DEFAULT 'lump_sum',
  term_years INTEGER,
  expiration_date TEXT,
  status TEXT DEFAULT 'draft',
  offer_date TEXT,
  response_date TEXT,
  execution_date TEXT,
  recording_info TEXT,
  special_conditions TEXT,
  damages_crop REAL DEFAULT 0,
  damages_fence REAL DEFAULT 0,
  damages_other REAL DEFAULT 0,
  damages_total REAL DEFAULT 0,
  legal_description TEXT,
  document_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_row_tract ON row_agreements(tract_id);
CREATE INDEX IF NOT EXISTS idx_row_landowner ON row_agreements(landowner_id);
CREATE INDEX IF NOT EXISTS idx_row_project ON row_agreements(project_id);
CREATE INDEX IF NOT EXISTS idx_row_status ON row_agreements(status);

-- ═══════════════════════════════════════════════════════════
-- EASEMENTS — utility easements, temporary construction, etc.
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS easements (
  id TEXT PRIMARY KEY,
  tract_id TEXT NOT NULL REFERENCES tracts(id),
  landowner_id TEXT NOT NULL REFERENCES landowners(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  easement_type TEXT DEFAULT 'utility',
  purpose TEXT,
  width_ft REAL,
  length_ft REAL,
  area_acres REAL,
  is_permanent INTEGER DEFAULT 1,
  term_years INTEGER,
  start_date TEXT,
  expiration_date TEXT,
  compensation REAL,
  annual_rent REAL,
  restrictions TEXT,
  permitted_uses TEXT,
  legal_description TEXT,
  recording_info TEXT,
  book TEXT,
  page TEXT,
  status TEXT DEFAULT 'draft',
  execution_date TEXT,
  document_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_easements_tract ON easements(tract_id);
CREATE INDEX IF NOT EXISTS idx_easements_project ON easements(project_id);
CREATE INDEX IF NOT EXISTS idx_easements_type ON easements(easement_type);
CREATE INDEX IF NOT EXISTS idx_easements_status ON easements(status);

-- ═══════════════════════════════════════════════════════════
-- FIELD_LANDMEN — the people doing the field work
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS field_landmen (
  id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  company TEXT,
  license_number TEXT,
  license_state TEXT,
  specialization TEXT DEFAULT 'surface',
  hourly_rate REAL,
  day_rate REAL,
  status TEXT DEFAULT 'active',
  region TEXT,
  availability TEXT DEFAULT 'available',
  total_tracts_completed INTEGER DEFAULT 0,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_landmen_status ON field_landmen(status);

-- ═══════════════════════════════════════════════════════════
-- APPOINTMENTS — meetings between landmen and landowners
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  tract_id TEXT REFERENCES tracts(id),
  landowner_id TEXT NOT NULL REFERENCES landowners(id),
  landman_id TEXT REFERENCES field_landmen(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  appointment_type TEXT DEFAULT 'initial_contact',
  scheduled_date TEXT NOT NULL,
  scheduled_time TEXT,
  duration_minutes INTEGER DEFAULT 60,
  location TEXT,
  location_type TEXT DEFAULT 'landowner_property',
  status TEXT DEFAULT 'scheduled',
  outcome TEXT,
  landowner_sentiment TEXT,
  offer_presented INTEGER DEFAULT 0,
  offer_amount REAL,
  counter_received INTEGER DEFAULT 0,
  counter_amount REAL,
  follow_up_needed INTEGER DEFAULT 0,
  follow_up_date TEXT,
  follow_up_notes TEXT,
  recording_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_appt_landowner ON appointments(landowner_id);
CREATE INDEX IF NOT EXISTS idx_appt_landman ON appointments(landman_id);
CREATE INDEX IF NOT EXISTS idx_appt_project ON appointments(project_id);
CREATE INDEX IF NOT EXISTS idx_appt_date ON appointments(scheduled_date);
CREATE INDEX IF NOT EXISTS idx_appt_status ON appointments(status);

-- ═══════════════════════════════════════════════════════════
-- CALL_LOG — AI and manual outbound calls to landowners
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS call_log (
  id TEXT PRIMARY KEY,
  landowner_id TEXT NOT NULL REFERENCES landowners(id),
  project_id TEXT REFERENCES projects(id),
  tract_id TEXT REFERENCES tracts(id),
  call_type TEXT DEFAULT 'outbound',
  caller TEXT DEFAULT 'ai_agent',
  phone_dialed TEXT,
  started_at TEXT,
  ended_at TEXT,
  duration_seconds INTEGER,
  status TEXT DEFAULT 'completed',
  outcome TEXT,
  disposition TEXT,
  sentiment TEXT,
  appointment_set INTEGER DEFAULT 0,
  appointment_id TEXT REFERENCES appointments(id),
  transcript TEXT,
  recording_url TEXT,
  ai_summary TEXT,
  follow_up_action TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_calls_landowner ON call_log(landowner_id);
CREATE INDEX IF NOT EXISTS idx_calls_project ON call_log(project_id);
CREATE INDEX IF NOT EXISTS idx_calls_date ON call_log(created_at);
CREATE INDEX IF NOT EXISTS idx_calls_outcome ON call_log(outcome);

-- ═══════════════════════════════════════════════════════════
-- DOCUMENTS — generated ROW agreements, offer letters, etc.
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  tract_id TEXT REFERENCES tracts(id),
  landowner_id TEXT REFERENCES landowners(id),
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT,
  template_used TEXT,
  status TEXT DEFAULT 'draft',
  version INTEGER DEFAULT 1,
  generated_by TEXT DEFAULT 'ai',
  reviewed_by TEXT,
  approved_at TEXT,
  sent_at TEXT,
  signed_at TEXT,
  document_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_docs_project ON documents(project_id);
CREATE INDEX IF NOT EXISTS idx_docs_type ON documents(doc_type);

-- ═══════════════════════════════════════════════════════════
-- TITLE_ISSUES — gaps, defects, clouds on title
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS title_issues (
  id TEXT PRIMARY KEY,
  tract_id TEXT NOT NULL REFERENCES tracts(id),
  chain_entry_id TEXT REFERENCES chain_of_title(id),
  issue_type TEXT NOT NULL,
  severity TEXT DEFAULT 'medium',
  description TEXT NOT NULL,
  affected_period TEXT,
  affected_parties TEXT,
  resolution TEXT,
  resolution_date TEXT,
  curative_action TEXT,
  status TEXT DEFAULT 'open',
  assigned_to TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_issues_tract ON title_issues(tract_id);
CREATE INDEX IF NOT EXISTS idx_issues_status ON title_issues(status);
CREATE INDEX IF NOT EXISTS idx_issues_severity ON title_issues(severity);

-- ═══════════════════════════════════════════════════════════
-- ACTIVITY LOG
-- ═══════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  details TEXT,
  user_id TEXT,
  ip TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);
CREATE INDEX IF NOT EXISTS idx_activity_entity ON activity_log(entity_type, entity_id);
