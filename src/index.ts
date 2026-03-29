/**
 * Echo Surface Landman — Surface Rights ROW/Easement/Chain of Title Worker
 *
 * Purpose: Manage surface rights acquisition for transmission lines, pipelines, etc.
 * Use case: Companies like Encore Electric hire 7 Arrows for surface ROW, easements,
 * and chain of title work on transmission line corridors.
 *
 * Features:
 * - Project/corridor management with tract parcels
 * - Chain of title builder with gap detection
 * - ROW agreement lifecycle (draft→offer→negotiate→execute→record)
 * - Easement management (permanent, temporary, prescriptive)
 * - Landowner contact management with AI outbound calling
 * - Appointment scheduling for field landmen
 * - AI document generation (ROW agreements, offer letters, easement docs)
 * - Engine Runtime integration for legal analysis (LM engines)
 * - Dashboard analytics (progress, cost, acquisition rate)
 *
 * v1.0.0 | 2026-03-29
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

type Bindings = {
  DB: D1Database;
  CACHE: KVNamespace;
  ECHO_API_KEY: string;
  SVC_ENGINE_RUNTIME: Fetcher;
  SVC_SHARED_BRAIN: Fetcher;
  SVC_BOOKING: Fetcher;
  SVC_CALENDAR: Fetcher;
  SVC_SPEAK_CLOUD: Fetcher;
  TWILIO_SID?: string;
  TWILIO_AUTH?: string;
  TWILIO_FROM?: string;
  ELEVENLABS_KEY?: string;
  ELEVENLABS_AGENT_ID?: string;
};

const app = new Hono<{ Bindings: Bindings }>();

// ═══════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════

function slog(level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) {
  const entry = { ts: new Date().toISOString(), level, msg, worker: 'echo-surface-landman', version: '1.0.0', ...data };
  if (level === 'error') console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}

function authOk(req: Request, env: Bindings): boolean {
  const key = req.headers.get('X-Echo-API-Key') || req.headers.get('Authorization')?.replace('Bearer ', '');
  return key === env.ECHO_API_KEY;
}

async function rateLimit(req: Request, env: Bindings, limit = 120, windowSec = 60): Promise<boolean> {
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `rl:${ip}:${Math.floor(Date.now() / (windowSec * 1000))}`;
  const current = parseInt((await env.CACHE.get(key)) || '0');
  if (current >= limit) return false;
  await env.CACHE.put(key, String(current + 1), { expirationTtl: windowSec * 2 });
  return true;
}

function sanitize(input: string | null | undefined, maxLen = 2000): string {
  if (!input) return '';
  return input.replace(/<[^>]*>/g, '').replace(/[<>"'&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' }[c] || c)).slice(0, maxLen).trim();
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'X-XSS-Protection': '1; mode=block',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  });
}

function uuid(): string { return crypto.randomUUID(); }

async function logActivity(db: D1Database, action: string, entityType: string, entityId: string, details: string, ip?: string | null) {
  try {
    await db.prepare('INSERT INTO activity_log (action, entity_type, entity_id, details, ip) VALUES (?, ?, ?, ?, ?)').bind(action, entityType, entityId, details, ip || '').run();
  } catch { /* non-critical */ }
}

// ═══════════════════════════════════════════════════════════════
// CORS
// ═══════════════════════════════════════════════════════════════

app.use('*', cors({
  origin: ['https://echo-ept.com', 'https://echo-op.com', 'https://echo-sdk-gateway.bmcii1976.workers.dev'],
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'X-Echo-API-Key', 'Authorization'],
  maxAge: 86400,
}));

// ═══════════════════════════════════════════════════════════════
// ROOT + HEALTH
// ═══════════════════════════════════════════════════════════════

app.get('/', (c) => json({
  worker: 'echo-surface-landman',
  version: '1.0.0',
  status: 'operational',
  description: 'Surface Rights ROW/Easement/Chain of Title Management',
  docs: 'https://echo-ept.com/surface-landman',
  features: ['chain_of_title', 'row_agreements', 'easements', 'ai_calling', 'appointments', 'document_generation', 'title_issues', 'analytics'],
}));

app.get('/health', async (c) => {
  const checks: Record<string, string> = { status: 'healthy', version: '1.0.0' };
  try {
    const r = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM projects').first<{ cnt: number }>();
    checks.d1 = 'connected';
    checks.projects = String(r?.cnt || 0);
  } catch {
    checks.d1 = 'error';
    checks.status = 'degraded';
  }
  return json(checks);
});

// ═══════════════════════════════════════════════════════════════
// AUTH MIDDLEWARE — protect write endpoints
// ═══════════════════════════════════════════════════════════════

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'GET') return next();
  if (!authOk(c.req.raw, c.env)) {
    slog('warn', 'Unauthorized request', { path: c.req.path, ip: c.req.header('CF-Connecting-IP') });
    return json({ error: 'unauthorized' }, 401);
  }
  if (!(await rateLimit(c.req.raw, c.env))) return json({ error: 'rate_limited' }, 429);
  return next();
});

// ═══════════════════════════════════════════════════════════════
// CLIENTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/clients', async (c) => {
  try {
    const { results } = await c.env.DB.prepare('SELECT * FROM clients ORDER BY name').all();
    return json({ clients: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List clients failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/clients/:id', async (c) => {
  try {
    const r = await c.env.DB.prepare('SELECT * FROM clients WHERE id = ?').bind(c.req.param('id')).first();
    if (!r) return json({ error: 'not_found' }, 404);
    return json(r);
  } catch (e) { slog('error', 'Get client failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/clients', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    const name = sanitize(b.name, 200);
    if (!name) return json({ error: 'name required' }, 400);
    await c.env.DB.prepare('INSERT INTO clients (id, name, contact_name, contact_email, contact_phone, industry, address, city, state, zip, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, name, sanitize(b.contact_name), sanitize(b.contact_email, 100), sanitize(b.contact_phone, 20), sanitize(b.industry, 50) || 'electric_utility', sanitize(b.address), sanitize(b.city), sanitize(b.state, 2) || 'TX', sanitize(b.zip, 10), sanitize(b.notes, 2000)).run();
    await logActivity(c.env.DB, 'create', 'client', id, `Created client: ${name}`, c.req.header('CF-Connecting-IP'));
    slog('info', 'Client created', { id, name });
    return json({ id, name }, 201);
  } catch (e) { slog('error', 'Create client failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/clients/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['name', 'contact_name', 'contact_email', 'contact_phone', 'industry', 'address', 'city', 'state', 'zip', 'notes', 'status'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(sanitize(String(b[k]))); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE clients SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update client failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// PROJECTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/projects', async (c) => {
  try {
    const clientId = c.req.query('client_id');
    const status = c.req.query('status');
    let q = 'SELECT p.*, c.name as client_name FROM projects p LEFT JOIN clients c ON p.client_id = c.id WHERE 1=1';
    const binds: unknown[] = [];
    if (clientId) { q += ' AND p.client_id = ?'; binds.push(clientId); }
    if (status) { q += ' AND p.status = ?'; binds.push(status); }
    q += ' ORDER BY p.created_at DESC';
    const stmt = c.env.DB.prepare(q);
    const { results } = binds.length ? await stmt.bind(...binds).all() : await stmt.all();
    return json({ projects: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List projects failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/projects/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const proj = await c.env.DB.prepare('SELECT p.*, c.name as client_name FROM projects p LEFT JOIN clients c ON p.client_id = c.id WHERE p.id = ?').bind(id).first();
    if (!proj) return json({ error: 'not_found' }, 404);
    const { results: tracts } = await c.env.DB.prepare('SELECT id, tract_number, county, acreage, affected_acreage, status, priority FROM tracts WHERE project_id = ? ORDER BY tract_number').bind(id).all();
    const stats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total_tracts,
      SUM(CASE WHEN status = 'acquired' THEN 1 ELSE 0 END) as acquired,
      SUM(CASE WHEN status = 'in_negotiation' THEN 1 ELSE 0 END) as negotiating,
      SUM(CASE WHEN status = 'refused' THEN 1 ELSE 0 END) as refused,
      SUM(CASE WHEN status = 'condemned' THEN 1 ELSE 0 END) as condemned,
      SUM(affected_acreage) as total_affected_acres
    FROM tracts WHERE project_id = ?`).bind(id).first();
    const rowStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total_rows,
      SUM(CASE WHEN status = 'executed' THEN 1 ELSE 0 END) as executed,
      SUM(final_amount) as total_cost
    FROM row_agreements WHERE project_id = ?`).bind(id).first();
    return json({ ...proj, tracts, stats, row_stats: rowStats });
  } catch (e) { slog('error', 'Get project failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/projects', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    const name = sanitize(b.name, 200);
    const clientId = sanitize(b.client_id, 36);
    if (!name || !clientId) return json({ error: 'name and client_id required' }, 400);
    await c.env.DB.prepare('INSERT INTO projects (id, client_id, name, description, project_type, corridor_length_miles, corridor_width_ft, county, state, start_point, end_point, voltage_kv, budget, deadline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, clientId, name, sanitize(b.description, 2000), sanitize(b.project_type, 50) || 'transmission_line', b.corridor_length_miles || null, b.corridor_width_ft || null, sanitize(b.county, 50), sanitize(b.state, 2) || 'TX', sanitize(b.start_point), sanitize(b.end_point), b.voltage_kv || null, b.budget || null, b.deadline || null).run();
    await logActivity(c.env.DB, 'create', 'project', id, `Created project: ${name}`, c.req.header('CF-Connecting-IP'));
    slog('info', 'Project created', { id, name, client_id: clientId });
    return json({ id, name }, 201);
  } catch (e) { slog('error', 'Create project failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/projects/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['name', 'description', 'project_type', 'corridor_length_miles', 'corridor_width_ft', 'county', 'state', 'start_point', 'end_point', 'voltage_kv', 'budget', 'spent', 'deadline', 'status'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update project failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// TRACTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/tracts', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    const status = c.req.query('status');
    const county = c.req.query('county');
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200);
    const offset = parseInt(c.req.query('offset') || '0');
    let q = 'SELECT * FROM tracts WHERE 1=1';
    const binds: unknown[] = [];
    if (projectId) { q += ' AND project_id = ?'; binds.push(projectId); }
    if (status) { q += ' AND status = ?'; binds.push(status); }
    if (county) { q += ' AND county = ?'; binds.push(county); }
    q += ' ORDER BY priority ASC, tract_number ASC LIMIT ? OFFSET ?';
    binds.push(limit, offset);
    const { results } = await c.env.DB.prepare(q).bind(...binds).all();
    return json({ tracts: results, count: results?.length || 0, limit, offset });
  } catch (e) { slog('error', 'List tracts failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/tracts/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const tract = await c.env.DB.prepare('SELECT * FROM tracts WHERE id = ?').bind(id).first();
    if (!tract) return json({ error: 'not_found' }, 404);
    const { results: chain } = await c.env.DB.prepare('SELECT * FROM chain_of_title WHERE tract_id = ? ORDER BY event_order').bind(id).all();
    const { results: owners } = await c.env.DB.prepare('SELECT to2.*, lo.first_name, lo.last_name, lo.company_name, lo.phone, lo.email, lo.disposition FROM tract_owners to2 JOIN landowners lo ON to2.landowner_id = lo.id WHERE to2.tract_id = ? AND to2.is_current = 1').bind(id).all();
    const { results: rows } = await c.env.DB.prepare('SELECT * FROM row_agreements WHERE tract_id = ? ORDER BY created_at DESC').bind(id).all();
    const { results: easements } = await c.env.DB.prepare('SELECT * FROM easements WHERE tract_id = ? ORDER BY created_at DESC').bind(id).all();
    const { results: issues } = await c.env.DB.prepare('SELECT * FROM title_issues WHERE tract_id = ? ORDER BY severity DESC').bind(id).all();
    const { results: appointments } = await c.env.DB.prepare('SELECT a.*, fl.first_name as landman_first, fl.last_name as landman_last FROM appointments a LEFT JOIN field_landmen fl ON a.landman_id = fl.id WHERE a.tract_id = ? ORDER BY a.scheduled_date DESC').bind(id).all();
    return json({ ...tract, chain_of_title: chain, current_owners: owners, row_agreements: rows, easements, title_issues: issues, appointments });
  } catch (e) { slog('error', 'Get tract failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/tracts', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    const projectId = sanitize(b.project_id, 36);
    const tractNumber = sanitize(b.tract_number, 50);
    if (!projectId || !tractNumber) return json({ error: 'project_id and tract_number required' }, 400);
    await c.env.DB.prepare('INSERT INTO tracts (id, project_id, tract_number, legal_description, county, state, acreage, affected_acreage, survey_name, abstract_number, block, section, subdivision, parcel_id, latitude, longitude, zoning, land_use, appraised_value, priority, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, projectId, tractNumber, sanitize(b.legal_description, 5000), sanitize(b.county, 50), sanitize(b.state, 2) || 'TX', b.acreage || null, b.affected_acreage || null, sanitize(b.survey_name), sanitize(b.abstract_number, 20), sanitize(b.block, 20), sanitize(b.section, 20), sanitize(b.subdivision), sanitize(b.parcel_id, 50), b.latitude || null, b.longitude || null, sanitize(b.zoning, 50), sanitize(b.land_use, 100), b.appraised_value || null, b.priority || 5, sanitize(b.notes, 2000)).run();
    await logActivity(c.env.DB, 'create', 'tract', id, `Tract ${tractNumber} added to project`, c.req.header('CF-Connecting-IP'));
    slog('info', 'Tract created', { id, tract_number: tractNumber, project_id: projectId });
    return json({ id, tract_number: tractNumber }, 201);
  } catch (e) { slog('error', 'Create tract failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/tracts/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['tract_number', 'legal_description', 'county', 'state', 'acreage', 'affected_acreage', 'survey_name', 'abstract_number', 'block', 'section', 'subdivision', 'parcel_id', 'latitude', 'longitude', 'zoning', 'land_use', 'appraised_value', 'status', 'priority', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE tracts SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update tract failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// LANDOWNERS
// ═══════════════════════════════════════════════════════════════

app.get('/api/landowners', async (c) => {
  try {
    const disposition = c.req.query('disposition');
    const search = c.req.query('search');
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200);
    const offset = parseInt(c.req.query('offset') || '0');
    let q = 'SELECT * FROM landowners WHERE 1=1';
    const binds: unknown[] = [];
    if (disposition) { q += ' AND disposition = ?'; binds.push(disposition); }
    if (search) { q += ' AND (first_name LIKE ? OR last_name LIKE ? OR company_name LIKE ? OR phone LIKE ?)'; const s = `%${search}%`; binds.push(s, s, s, s); }
    q += ' ORDER BY last_name, first_name LIMIT ? OFFSET ?';
    binds.push(limit, offset);
    const { results } = await c.env.DB.prepare(q).bind(...binds).all();
    return json({ landowners: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List landowners failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/landowners/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const lo = await c.env.DB.prepare('SELECT * FROM landowners WHERE id = ?').bind(id).first();
    if (!lo) return json({ error: 'not_found' }, 404);
    const { results: tracts } = await c.env.DB.prepare('SELECT to2.*, t.tract_number, t.county, t.acreage, t.status as tract_status, p.name as project_name FROM tract_owners to2 JOIN tracts t ON to2.tract_id = t.id JOIN projects p ON t.project_id = p.id WHERE to2.landowner_id = ?').bind(id).all();
    const { results: calls } = await c.env.DB.prepare('SELECT * FROM call_log WHERE landowner_id = ? ORDER BY created_at DESC LIMIT 20').bind(id).all();
    const { results: appts } = await c.env.DB.prepare('SELECT * FROM appointments WHERE landowner_id = ? ORDER BY scheduled_date DESC LIMIT 10').bind(id).all();
    return json({ ...lo, tracts, calls, appointments: appts });
  } catch (e) { slog('error', 'Get landowner failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/landowners', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.last_name && !b.company_name) return json({ error: 'last_name or company_name required' }, 400);
    await c.env.DB.prepare('INSERT INTO landowners (id, first_name, last_name, company_name, entity_type, email, phone, phone2, address, city, state, zip, preferred_contact, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.first_name, 100), sanitize(b.last_name, 100), sanitize(b.company_name, 200), sanitize(b.entity_type, 50) || 'individual', sanitize(b.email, 200), sanitize(b.phone, 20), sanitize(b.phone2, 20), sanitize(b.address), sanitize(b.city, 100), sanitize(b.state, 2), sanitize(b.zip, 10), sanitize(b.preferred_contact, 20) || 'phone', sanitize(b.notes, 2000)).run();
    slog('info', 'Landowner created', { id, name: `${b.first_name || ''} ${b.last_name || b.company_name}` });
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create landowner failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/landowners/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['first_name', 'last_name', 'company_name', 'entity_type', 'email', 'phone', 'phone2', 'address', 'city', 'state', 'zip', 'preferred_contact', 'do_not_contact', 'disposition', 'sentiment', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE landowners SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update landowner failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// TRACT OWNERS (link tracts ↔ landowners)
// ═══════════════════════════════════════════════════════════════

app.post('/api/tract-owners', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.tract_id || !b.landowner_id) return json({ error: 'tract_id and landowner_id required' }, 400);
    await c.env.DB.prepare('INSERT INTO tract_owners (id, tract_id, landowner_id, ownership_type, ownership_pct, acquisition_date, deed_reference, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.tract_id, 36), sanitize(b.landowner_id, 36), sanitize(b.ownership_type, 50) || 'fee_simple', b.ownership_pct || 100, b.acquisition_date || null, sanitize(b.deed_reference), sanitize(b.notes, 1000)).run();
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create tract owner failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/tract-owners', async (c) => {
  try {
    const tractId = c.req.query('tract_id');
    const landownerId = c.req.query('landowner_id');
    let q = 'SELECT to2.*, lo.first_name, lo.last_name, lo.company_name, lo.phone, t.tract_number FROM tract_owners to2 JOIN landowners lo ON to2.landowner_id = lo.id JOIN tracts t ON to2.tract_id = t.id WHERE 1=1';
    const binds: unknown[] = [];
    if (tractId) { q += ' AND to2.tract_id = ?'; binds.push(tractId); }
    if (landownerId) { q += ' AND to2.landowner_id = ?'; binds.push(landownerId); }
    q += ' ORDER BY to2.is_current DESC, to2.created_at DESC';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ tract_owners: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List tract owners failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// CHAIN OF TITLE
// ═══════════════════════════════════════════════════════════════

app.get('/api/chain-of-title', async (c) => {
  try {
    const tractId = c.req.query('tract_id');
    if (!tractId) return json({ error: 'tract_id required' }, 400);
    const { results } = await c.env.DB.prepare('SELECT * FROM chain_of_title WHERE tract_id = ? ORDER BY event_order ASC').bind(tractId).all();
    const { results: issues } = await c.env.DB.prepare('SELECT * FROM title_issues WHERE tract_id = ? AND status = ? ORDER BY severity DESC').bind(tractId, 'open').all();
    return json({ chain: results, count: results?.length || 0, open_issues: issues });
  } catch (e) { slog('error', 'Get chain failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/chain-of-title', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.tract_id || !b.grantor || !b.grantee || !b.doc_type) return json({ error: 'tract_id, grantor, grantee, doc_type required' }, 400);
    // Auto-calculate next event_order
    const last = await c.env.DB.prepare('SELECT MAX(event_order) as max_order FROM chain_of_title WHERE tract_id = ?').bind(b.tract_id).first<{ max_order: number | null }>();
    const eventOrder = b.event_order || ((last?.max_order || 0) + 1);
    await c.env.DB.prepare('INSERT INTO chain_of_title (id, tract_id, event_order, event_date, doc_type, instrument_number, book, page, grantor, grantee, legal_description, consideration, interest_conveyed, encumbrances, exceptions, recording_date, county, source, source_url, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.tract_id, 36), eventOrder, b.event_date || null, sanitize(b.doc_type, 100), sanitize(b.instrument_number, 100), sanitize(b.book, 20), sanitize(b.page, 20), sanitize(b.grantor, 500), sanitize(b.grantee, 500), sanitize(b.legal_description, 5000), sanitize(b.consideration, 200), sanitize(b.interest_conveyed, 500), sanitize(b.encumbrances, 2000), sanitize(b.exceptions, 2000), b.recording_date || null, sanitize(b.county, 50), sanitize(b.source, 200), sanitize(b.source_url, 500), sanitize(b.notes, 2000)).run();
    slog('info', 'Chain entry added', { id, tract_id: b.tract_id, order: eventOrder, doc_type: b.doc_type });
    return json({ id, event_order: eventOrder }, 201);
  } catch (e) { slog('error', 'Create chain entry failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/chain-of-title/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['event_order', 'event_date', 'doc_type', 'instrument_number', 'book', 'page', 'grantor', 'grantee', 'legal_description', 'consideration', 'interest_conveyed', 'encumbrances', 'exceptions', 'recording_date', 'county', 'verified', 'gap_detected', 'gap_notes', 'source', 'source_url', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    vals.push(id);
    await c.env.DB.prepare(`UPDATE chain_of_title SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update chain entry failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// AI-powered chain of title analysis via Engine Runtime
app.post('/api/chain-of-title/analyze', async (c) => {
  try {
    const { tract_id } = await c.req.json();
    if (!tract_id) return json({ error: 'tract_id required' }, 400);
    const tract = await c.env.DB.prepare('SELECT * FROM tracts WHERE id = ?').bind(tract_id).first();
    if (!tract) return json({ error: 'tract not found' }, 404);
    const { results: chain } = await c.env.DB.prepare('SELECT * FROM chain_of_title WHERE tract_id = ? ORDER BY event_order').bind(tract_id).all();
    if (!chain?.length) return json({ error: 'no chain entries to analyze' }, 400);

    const chainText = chain.map((e: any) => `${e.event_order}. [${e.event_date || 'undated'}] ${e.doc_type}: ${e.grantor} → ${e.grantee} | Inst: ${e.instrument_number || 'N/A'} | Interest: ${e.interest_conveyed || 'N/A'}`).join('\n');

    const engineResp = await c.env.SVC_ENGINE_RUNTIME.fetch('https://engine/query/reason', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `Analyze this surface rights chain of title for gaps, defects, clouds, and issues. Identify any breaks in the chain, missing conveyances, potential adverse claims, unresolved liens, or easement conflicts.\n\nTract: ${(tract as any).legal_description || (tract as any).tract_number}\nCounty: ${(tract as any).county}, ${(tract as any).state}\n\nChain of Title:\n${chainText}`,
        domain: 'LM',
        max_doctrines: 5,
      }),
    });
    const analysis = await engineResp.json() as any;

    // Auto-create title issues from analysis
    if (analysis?.conclusion && chain.length > 1) {
      // Check for gaps between consecutive entries
      for (let i = 1; i < chain.length; i++) {
        const prev = chain[i - 1] as any;
        const curr = chain[i] as any;
        if (prev.grantee !== curr.grantor) {
          const issueId = uuid();
          await c.env.DB.prepare('INSERT INTO title_issues (id, tract_id, issue_type, severity, description, affected_parties, status) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(issueId, tract_id, 'chain_gap', 'high', `Gap between entry ${prev.event_order} and ${curr.event_order}: "${prev.grantee}" ≠ "${curr.grantor}"`, `${prev.grantee}, ${curr.grantor}`, 'open').run();
        }
      }
    }

    slog('info', 'Chain analyzed', { tract_id, entries: chain.length });
    return json({ analysis: analysis?.conclusion || analysis, chain_length: chain.length, tract_id });
  } catch (e) { slog('error', 'Chain analysis failed', { error: String(e) }); return json({ error: 'analysis_failed' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// TITLE ISSUES
// ═══════════════════════════════════════════════════════════════

app.get('/api/title-issues', async (c) => {
  try {
    const tractId = c.req.query('tract_id');
    const status = c.req.query('status');
    const severity = c.req.query('severity');
    let q = 'SELECT ti.*, t.tract_number, p.name as project_name FROM title_issues ti JOIN tracts t ON ti.tract_id = t.id JOIN projects p ON t.project_id = p.id WHERE 1=1';
    const binds: unknown[] = [];
    if (tractId) { q += ' AND ti.tract_id = ?'; binds.push(tractId); }
    if (status) { q += ' AND ti.status = ?'; binds.push(status); }
    if (severity) { q += ' AND ti.severity = ?'; binds.push(severity); }
    q += ' ORDER BY CASE ti.severity WHEN \'critical\' THEN 1 WHEN \'high\' THEN 2 WHEN \'medium\' THEN 3 WHEN \'low\' THEN 4 END';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ issues: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List title issues failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/title-issues', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.tract_id || !b.issue_type || !b.description) return json({ error: 'tract_id, issue_type, description required' }, 400);
    await c.env.DB.prepare('INSERT INTO title_issues (id, tract_id, chain_entry_id, issue_type, severity, description, affected_period, affected_parties, curative_action, assigned_to, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.tract_id, 36), b.chain_entry_id || null, sanitize(b.issue_type, 50), sanitize(b.severity, 20) || 'medium', sanitize(b.description, 2000), sanitize(b.affected_period), sanitize(b.affected_parties), sanitize(b.curative_action, 2000), sanitize(b.assigned_to), sanitize(b.notes, 2000)).run();
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create title issue failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/title-issues/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['severity', 'description', 'resolution', 'resolution_date', 'curative_action', 'status', 'assigned_to', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE title_issues SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update title issue failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// ROW AGREEMENTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/row-agreements', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    const status = c.req.query('status');
    let q = 'SELECT ra.*, t.tract_number, lo.first_name, lo.last_name, lo.company_name FROM row_agreements ra JOIN tracts t ON ra.tract_id = t.id JOIN landowners lo ON ra.landowner_id = lo.id WHERE 1=1';
    const binds: unknown[] = [];
    if (projectId) { q += ' AND ra.project_id = ?'; binds.push(projectId); }
    if (status) { q += ' AND ra.status = ?'; binds.push(status); }
    q += ' ORDER BY ra.created_at DESC';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ row_agreements: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List ROW agreements failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/row-agreements', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.tract_id || !b.landowner_id || !b.project_id) return json({ error: 'tract_id, landowner_id, project_id required' }, 400);
    await c.env.DB.prepare('INSERT INTO row_agreements (id, tract_id, landowner_id, project_id, row_type, width_ft, length_ft, area_acres, offer_amount, per_acre_rate, annual_payment, payment_type, term_years, special_conditions, damages_crop, damages_fence, damages_other, damages_total, legal_description, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.tract_id, 36), sanitize(b.landowner_id, 36), sanitize(b.project_id, 36), sanitize(b.row_type, 50) || 'permanent', b.width_ft || null, b.length_ft || null, b.area_acres || null, b.offer_amount || null, b.per_acre_rate || null, b.annual_payment || null, sanitize(b.payment_type, 20) || 'lump_sum', b.term_years || null, sanitize(b.special_conditions, 2000), b.damages_crop || 0, b.damages_fence || 0, b.damages_other || 0, (b.damages_crop || 0) + (b.damages_fence || 0) + (b.damages_other || 0), sanitize(b.legal_description, 5000), sanitize(b.notes, 2000)).run();
    slog('info', 'ROW agreement created', { id, tract_id: b.tract_id });
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create ROW agreement failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/row-agreements/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['row_type', 'width_ft', 'length_ft', 'area_acres', 'offer_amount', 'counter_amount', 'final_amount', 'per_acre_rate', 'annual_payment', 'payment_type', 'term_years', 'expiration_date', 'status', 'offer_date', 'response_date', 'execution_date', 'recording_info', 'special_conditions', 'damages_crop', 'damages_fence', 'damages_other', 'damages_total', 'legal_description', 'document_url', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE row_agreements SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    // Update project spent when ROW is executed
    if (b.status === 'executed' && b.final_amount) {
      const row = await c.env.DB.prepare('SELECT project_id FROM row_agreements WHERE id = ?').bind(id).first<{ project_id: string }>();
      if (row) {
        await c.env.DB.prepare('UPDATE projects SET spent = (SELECT COALESCE(SUM(final_amount), 0) FROM row_agreements WHERE project_id = ? AND status = ?), updated_at = datetime(\'now\') WHERE id = ?').bind(row.project_id, 'executed', row.project_id).run();
      }
    }
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update ROW agreement failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// EASEMENTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/easements', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    const type = c.req.query('type');
    let q = 'SELECT e.*, t.tract_number, lo.first_name, lo.last_name FROM easements e JOIN tracts t ON e.tract_id = t.id JOIN landowners lo ON e.landowner_id = lo.id WHERE 1=1';
    const binds: unknown[] = [];
    if (projectId) { q += ' AND e.project_id = ?'; binds.push(projectId); }
    if (type) { q += ' AND e.easement_type = ?'; binds.push(type); }
    q += ' ORDER BY e.created_at DESC';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ easements: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List easements failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/easements', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.tract_id || !b.landowner_id || !b.project_id) return json({ error: 'tract_id, landowner_id, project_id required' }, 400);
    await c.env.DB.prepare('INSERT INTO easements (id, tract_id, landowner_id, project_id, easement_type, purpose, width_ft, length_ft, area_acres, is_permanent, term_years, start_date, compensation, annual_rent, restrictions, permitted_uses, legal_description, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.tract_id, 36), sanitize(b.landowner_id, 36), sanitize(b.project_id, 36), sanitize(b.easement_type, 50) || 'utility', sanitize(b.purpose, 500), b.width_ft || null, b.length_ft || null, b.area_acres || null, b.is_permanent !== undefined ? (b.is_permanent ? 1 : 0) : 1, b.term_years || null, b.start_date || null, b.compensation || null, b.annual_rent || null, sanitize(b.restrictions, 2000), sanitize(b.permitted_uses, 2000), sanitize(b.legal_description, 5000), sanitize(b.notes, 2000)).run();
    slog('info', 'Easement created', { id, type: b.easement_type, tract_id: b.tract_id });
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create easement failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/easements/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['easement_type', 'purpose', 'width_ft', 'length_ft', 'area_acres', 'is_permanent', 'term_years', 'start_date', 'expiration_date', 'compensation', 'annual_rent', 'restrictions', 'permitted_uses', 'legal_description', 'recording_info', 'book', 'page', 'status', 'execution_date', 'document_url', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE easements SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update easement failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// FIELD LANDMEN
// ═══════════════════════════════════════════════════════════════

app.get('/api/field-landmen', async (c) => {
  try {
    const status = c.req.query('status');
    let q = 'SELECT * FROM field_landmen WHERE 1=1';
    const binds: unknown[] = [];
    if (status) { q += ' AND status = ?'; binds.push(status); }
    q += ' ORDER BY last_name, first_name';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ field_landmen: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List field landmen failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/field-landmen', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.first_name || !b.last_name) return json({ error: 'first_name and last_name required' }, 400);
    await c.env.DB.prepare('INSERT INTO field_landmen (id, first_name, last_name, email, phone, company, license_number, license_state, specialization, hourly_rate, day_rate, region, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, sanitize(b.first_name, 100), sanitize(b.last_name, 100), sanitize(b.email, 200), sanitize(b.phone, 20), sanitize(b.company, 200), sanitize(b.license_number, 50), sanitize(b.license_state, 2), sanitize(b.specialization, 50) || 'surface', b.hourly_rate || null, b.day_rate || null, sanitize(b.region, 100), sanitize(b.notes, 2000)).run();
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create field landman failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/field-landmen/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['first_name', 'last_name', 'email', 'phone', 'company', 'license_number', 'license_state', 'specialization', 'hourly_rate', 'day_rate', 'status', 'region', 'availability', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE field_landmen SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update field landman failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// APPOINTMENTS
// ═══════════════════════════════════════════════════════════════

app.get('/api/appointments', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    const landmanId = c.req.query('landman_id');
    const landownerId = c.req.query('landowner_id');
    const status = c.req.query('status');
    const upcoming = c.req.query('upcoming');
    let q = `SELECT a.*, lo.first_name as owner_first, lo.last_name as owner_last, lo.phone as owner_phone, fl.first_name as landman_first, fl.last_name as landman_last, t.tract_number FROM appointments a JOIN landowners lo ON a.landowner_id = lo.id LEFT JOIN field_landmen fl ON a.landman_id = fl.id LEFT JOIN tracts t ON a.tract_id = t.id WHERE 1=1`;
    const binds: unknown[] = [];
    if (projectId) { q += ' AND a.project_id = ?'; binds.push(projectId); }
    if (landmanId) { q += ' AND a.landman_id = ?'; binds.push(landmanId); }
    if (landownerId) { q += ' AND a.landowner_id = ?'; binds.push(landownerId); }
    if (status) { q += ' AND a.status = ?'; binds.push(status); }
    if (upcoming) { q += ' AND a.scheduled_date >= date(\'now\') AND a.status = \'scheduled\''; }
    q += ' ORDER BY a.scheduled_date ASC, a.scheduled_time ASC';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ appointments: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List appointments failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.post('/api/appointments', async (c) => {
  try {
    const b = await c.req.json();
    const id = uuid();
    if (!b.landowner_id || !b.project_id || !b.scheduled_date) return json({ error: 'landowner_id, project_id, scheduled_date required' }, 400);
    await c.env.DB.prepare('INSERT INTO appointments (id, tract_id, landowner_id, landman_id, project_id, appointment_type, scheduled_date, scheduled_time, duration_minutes, location, location_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, b.tract_id || null, sanitize(b.landowner_id, 36), b.landman_id || null, sanitize(b.project_id, 36), sanitize(b.appointment_type, 50) || 'initial_contact', b.scheduled_date, b.scheduled_time || null, b.duration_minutes || 60, sanitize(b.location, 500), sanitize(b.location_type, 50) || 'landowner_property', sanitize(b.notes, 2000)).run();
    // Update landowner disposition
    await c.env.DB.prepare('UPDATE landowners SET disposition = ?, last_contacted_at = datetime(\'now\'), total_interactions = total_interactions + 1, updated_at = datetime(\'now\') WHERE id = ?').bind('appointment_set', b.landowner_id).run();
    slog('info', 'Appointment created', { id, landowner_id: b.landowner_id, date: b.scheduled_date });
    return json({ id }, 201);
  } catch (e) { slog('error', 'Create appointment failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.put('/api/appointments/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const fields: string[] = [];
    const vals: unknown[] = [];
    const allowed = ['landman_id', 'appointment_type', 'scheduled_date', 'scheduled_time', 'duration_minutes', 'location', 'location_type', 'status', 'outcome', 'landowner_sentiment', 'offer_presented', 'offer_amount', 'counter_received', 'counter_amount', 'follow_up_needed', 'follow_up_date', 'follow_up_notes', 'recording_url', 'notes'];
    for (const k of allowed) { if (b[k] !== undefined) { fields.push(`${k} = ?`); vals.push(typeof b[k] === 'string' ? sanitize(b[k]) : b[k]); } }
    if (!fields.length) return json({ error: 'no fields' }, 400);
    fields.push("updated_at = datetime('now')");
    vals.push(id);
    await c.env.DB.prepare(`UPDATE appointments SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ updated: true, id });
  } catch (e) { slog('error', 'Update appointment failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// AI OUTBOUND CALLING — Call landowners to set appointments
// ═══════════════════════════════════════════════════════════════

app.get('/api/call-log', async (c) => {
  try {
    const landownerId = c.req.query('landowner_id');
    const projectId = c.req.query('project_id');
    const outcome = c.req.query('outcome');
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200);
    let q = 'SELECT cl.*, lo.first_name, lo.last_name, lo.phone FROM call_log cl JOIN landowners lo ON cl.landowner_id = lo.id WHERE 1=1';
    const binds: unknown[] = [];
    if (landownerId) { q += ' AND cl.landowner_id = ?'; binds.push(landownerId); }
    if (projectId) { q += ' AND cl.project_id = ?'; binds.push(projectId); }
    if (outcome) { q += ' AND cl.outcome = ?'; binds.push(outcome); }
    q += ' ORDER BY cl.created_at DESC LIMIT ?';
    binds.push(limit);
    const { results } = await c.env.DB.prepare(q).bind(...binds).all();
    return json({ calls: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List calls failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// Initiate AI call to landowner
app.post('/api/call/initiate', async (c) => {
  try {
    const b = await c.req.json();
    if (!b.landowner_id || !b.project_id) return json({ error: 'landowner_id and project_id required' }, 400);

    const landowner = await c.env.DB.prepare('SELECT * FROM landowners WHERE id = ?').bind(b.landowner_id).first<any>();
    if (!landowner) return json({ error: 'landowner not found' }, 404);
    if (landowner.do_not_contact) return json({ error: 'landowner marked do_not_contact' }, 403);
    if (!landowner.phone) return json({ error: 'no phone number on file' }, 400);

    const project = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(b.project_id).first<any>();
    if (!project) return json({ error: 'project not found' }, 404);

    // Get tract info if provided
    let tractInfo = '';
    if (b.tract_id) {
      const tract = await c.env.DB.prepare('SELECT * FROM tracts WHERE id = ?').bind(b.tract_id).first<any>();
      if (tract) tractInfo = `Tract ${tract.tract_number}, ${tract.acreage || 'unknown'} acres in ${tract.county} County`;
    }

    // Build AI agent call script
    const script = `You are a professional land agent calling on behalf of ${project.name}. You are calling ${landowner.first_name || ''} ${landowner.last_name || landowner.company_name} regarding their property${tractInfo ? ` (${tractInfo})` : ''}.

Your goal is to:
1. Introduce yourself professionally
2. Explain that ${project.name} is developing a transmission line corridor in ${project.county || 'the'} area
3. Express interest in discussing a right-of-way or easement across their property
4. Emphasize this is a mutually beneficial arrangement with fair compensation
5. Schedule an in-person appointment with a field landman to discuss details
6. If they have questions about compensation, say a landman will bring specific terms
7. Be polite, professional, and respectful of their time and property rights
8. If they decline, thank them and note their preference

Available appointment times: weekdays 8am-5pm. The field landman can meet at their property or at a location of their choosing.`;

    // Log the call
    const callId = uuid();
    await c.env.DB.prepare('INSERT INTO call_log (id, landowner_id, project_id, tract_id, call_type, caller, phone_dialed, started_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'), ?)').bind(callId, b.landowner_id, b.project_id, b.tract_id || null, 'outbound', 'ai_agent', landowner.phone, 'initiated').run();

    // If ElevenLabs Conversational AI is configured, initiate the call
    let callResult: any = { call_id: callId, status: 'initiated', phone: landowner.phone };

    if (c.env.ELEVENLABS_KEY && c.env.ELEVENLABS_AGENT_ID) {
      try {
        const elResp = await fetch('https://api.elevenlabs.io/v1/convai/conversation/create-call', {
          method: 'POST',
          headers: { 'xi-api-key': c.env.ELEVENLABS_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            agent_id: c.env.ELEVENLABS_AGENT_ID,
            agent_overrides: { prompt: { prompt: script } },
            conversation_config_override: { tts: { voice_id: 'EXAVITQu4vr4xnSDxMaL' } },
            recipient_phone: landowner.phone,
            ...(c.env.TWILIO_FROM ? { caller_phone: c.env.TWILIO_FROM } : {}),
          }),
        });
        const elData = await elResp.json() as any;
        callResult.elevenlabs_call_id = elData?.call_id || elData?.conversation_id;
        callResult.status = 'calling';
        await c.env.DB.prepare('UPDATE call_log SET status = ? WHERE id = ?').bind('calling', callId).run();
      } catch (elErr) {
        slog('warn', 'ElevenLabs call failed, logged for manual follow-up', { error: String(elErr) });
        callResult.status = 'failed_ai';
        callResult.fallback = 'manual_call_needed';
      }
    } else if (c.env.TWILIO_SID && c.env.TWILIO_AUTH && c.env.TWILIO_FROM) {
      // Fallback: Twilio TTS call
      try {
        const twiml = `<Response><Say voice="Polly.Matthew">Hello, this is a representative calling on behalf of ${sanitize(project.name)}. We are reaching out regarding a potential right of way on your property for a transmission line project. We would love to schedule a time for one of our land agents to meet with you to discuss details and fair compensation. Please call us back at your earliest convenience. Thank you for your time.</Say></Response>`;
        const twilioResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.env.TWILIO_SID}/Calls.json`, {
          method: 'POST',
          headers: { 'Authorization': 'Basic ' + btoa(`${c.env.TWILIO_SID}:${c.env.TWILIO_AUTH}`), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ To: landowner.phone, From: c.env.TWILIO_FROM, Twiml: twiml }),
        });
        const twData = await twilioResp.json() as any;
        callResult.twilio_sid = twData?.sid;
        callResult.status = 'calling';
      } catch (twErr) {
        slog('warn', 'Twilio call failed', { error: String(twErr) });
        callResult.status = 'failed';
      }
    } else {
      callResult.status = 'queued_manual';
      callResult.message = 'No calling provider configured. Call queued for manual execution.';
    }

    // Update landowner contact tracking
    await c.env.DB.prepare('UPDATE landowners SET disposition = CASE WHEN disposition = \'not_contacted\' THEN \'contacted\' ELSE disposition END, last_contacted_at = datetime(\'now\'), total_interactions = total_interactions + 1, updated_at = datetime(\'now\') WHERE id = ?').bind(b.landowner_id).run();

    slog('info', 'Call initiated', { call_id: callId, landowner: `${landowner.first_name} ${landowner.last_name}`, status: callResult.status });
    return json(callResult, 201);
  } catch (e) { slog('error', 'Initiate call failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// Record call outcome
app.post('/api/call/complete', async (c) => {
  try {
    const b = await c.req.json();
    if (!b.call_id) return json({ error: 'call_id required' }, 400);
    await c.env.DB.prepare('UPDATE call_log SET ended_at = datetime(\'now\'), duration_seconds = ?, status = ?, outcome = ?, disposition = ?, sentiment = ?, appointment_set = ?, transcript = ?, recording_url = ?, ai_summary = ?, follow_up_action = ?, notes = ? WHERE id = ?').bind(b.duration_seconds || null, sanitize(b.status, 20) || 'completed', sanitize(b.outcome, 50), sanitize(b.disposition, 50), sanitize(b.sentiment, 20), b.appointment_set ? 1 : 0, sanitize(b.transcript, 10000), sanitize(b.recording_url, 500), sanitize(b.ai_summary, 2000), sanitize(b.follow_up_action, 500), sanitize(b.notes, 2000), b.call_id).run();

    // Update landowner sentiment
    if (b.sentiment) {
      const call = await c.env.DB.prepare('SELECT landowner_id FROM call_log WHERE id = ?').bind(b.call_id).first<{ landowner_id: string }>();
      if (call) {
        await c.env.DB.prepare('UPDATE landowners SET sentiment = ?, disposition = ?, updated_at = datetime(\'now\') WHERE id = ?').bind(b.sentiment, b.disposition || 'contacted', call.landowner_id).run();
      }
    }

    // Auto-create appointment if set during call
    if (b.appointment_set && b.appointment_date) {
      const call = await c.env.DB.prepare('SELECT landowner_id, project_id, tract_id FROM call_log WHERE id = ?').bind(b.call_id).first<any>();
      if (call) {
        const apptId = uuid();
        await c.env.DB.prepare('INSERT INTO appointments (id, tract_id, landowner_id, project_id, appointment_type, scheduled_date, scheduled_time, location, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(apptId, call.tract_id, call.landowner_id, call.project_id, 'initial_contact', b.appointment_date, b.appointment_time || null, sanitize(b.appointment_location, 500), 'Auto-created from AI call').run();
        await c.env.DB.prepare('UPDATE call_log SET appointment_id = ? WHERE id = ?').bind(apptId, b.call_id).run();
        await c.env.DB.prepare('UPDATE landowners SET disposition = ?, updated_at = datetime(\'now\') WHERE id = ?').bind('appointment_set', call.landowner_id).run();
      }
    }

    return json({ updated: true });
  } catch (e) { slog('error', 'Complete call failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// Batch call queue — get landowners to call
app.get('/api/call/queue', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    if (!projectId) return json({ error: 'project_id required' }, 400);
    const { results } = await c.env.DB.prepare(`
      SELECT lo.*, to2.tract_id, t.tract_number, t.county, t.acreage
      FROM landowners lo
      JOIN tract_owners to2 ON lo.id = to2.landowner_id AND to2.is_current = 1
      JOIN tracts t ON to2.tract_id = t.id
      WHERE t.project_id = ?
        AND lo.do_not_contact = 0
        AND lo.phone IS NOT NULL
        AND lo.disposition IN ('not_contacted', 'no_answer', 'callback_requested')
        AND t.status NOT IN ('acquired', 'condemned', 'withdrawn')
      ORDER BY t.priority ASC, lo.last_contacted_at ASC NULLS FIRST
      LIMIT 50
    `).bind(projectId).all();
    return json({ queue: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'Get call queue failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// AI DOCUMENT GENERATION
// ═══════════════════════════════════════════════════════════════

app.post('/api/documents/generate', async (c) => {
  try {
    const b = await c.req.json();
    if (!b.doc_type || !b.project_id) return json({ error: 'doc_type and project_id required' }, 400);

    const project = await c.env.DB.prepare('SELECT p.*, c.name as client_name FROM projects p LEFT JOIN clients c ON p.client_id = c.id WHERE p.id = ?').bind(b.project_id).first<any>();
    if (!project) return json({ error: 'project not found' }, 404);

    let context = `Project: ${project.name}\nClient: ${project.client_name}\nType: ${project.project_type}\nCounty: ${project.county}, ${project.state}`;

    if (b.tract_id) {
      const tract = await c.env.DB.prepare('SELECT * FROM tracts WHERE id = ?').bind(b.tract_id).first<any>();
      if (tract) context += `\nTract: ${tract.tract_number}\nLegal Description: ${tract.legal_description || 'N/A'}\nAcreage: ${tract.acreage || 'N/A'}\nAffected Acreage: ${tract.affected_acreage || 'N/A'}`;
    }

    if (b.landowner_id) {
      const lo = await c.env.DB.prepare('SELECT * FROM landowners WHERE id = ?').bind(b.landowner_id).first<any>();
      if (lo) context += `\nLandowner: ${lo.first_name || ''} ${lo.last_name || lo.company_name}\nAddress: ${lo.address || 'N/A'}, ${lo.city || ''}, ${lo.state || ''} ${lo.zip || ''}`;
    }

    if (b.row_id) {
      const row = await c.env.DB.prepare('SELECT * FROM row_agreements WHERE id = ?').bind(b.row_id).first<any>();
      if (row) context += `\nROW Type: ${row.row_type}\nWidth: ${row.width_ft}ft\nOffer: $${row.offer_amount}\nDamages: $${row.damages_total}`;
    }

    const docTypes: Record<string, string> = {
      offer_letter: 'Generate a professional offer letter for a right-of-way easement across the landowner\'s property for a transmission line. Include compensation details, property description, and next steps.',
      row_agreement: 'Generate a Right of Way Agreement for a utility transmission line easement. Include: parties, property description, easement dimensions, compensation terms, permitted uses, restrictions, indemnification, term/duration, recording provisions, and signature blocks.',
      easement_deed: 'Generate an Easement Deed granting a utility easement for transmission line construction, operation, and maintenance. Include: grantor/grantee, legal description, easement terms, permitted uses, access rights, restoration obligations, and recording information.',
      title_opinion: 'Generate a Title Opinion letter summarizing the chain of title findings, any defects or clouds on title, curative requirements, and overall opinion on marketability of the surface estate.',
      damage_assessment: 'Generate a Damage Assessment report detailing crop damage, fence damage, access impacts, and other surface damages from construction of a transmission line across the property. Include restoration plan.',
      contact_letter: 'Generate a professional initial contact letter to the landowner introducing the project and requesting a meeting to discuss a potential right-of-way easement.',
    };

    const prompt = docTypes[b.doc_type] || `Generate a ${b.doc_type} document for a surface rights/ROW transaction.`;

    const engineResp = await c.env.SVC_ENGINE_RUNTIME.fetch('https://engine/query/reason', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `${prompt}\n\nContext:\n${context}`, domain: 'LM', max_doctrines: 3 }),
    });
    const result = await engineResp.json() as any;

    const docId = uuid();
    const content = result?.conclusion || result?.answer || JSON.stringify(result);
    await c.env.DB.prepare('INSERT INTO documents (id, project_id, tract_id, landowner_id, doc_type, title, content, status, generated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(docId, b.project_id, b.tract_id || null, b.landowner_id || null, sanitize(b.doc_type, 50), `${b.doc_type.replace(/_/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase())} - ${project.name}`, content, 'draft', 'ai').run();

    slog('info', 'Document generated', { id: docId, type: b.doc_type, project: project.name });
    return json({ id: docId, doc_type: b.doc_type, content, status: 'draft' }, 201);
  } catch (e) { slog('error', 'Document generation failed', { error: String(e) }); return json({ error: 'generation_failed' }, 500); }
});

app.get('/api/documents', async (c) => {
  try {
    const projectId = c.req.query('project_id');
    const docType = c.req.query('doc_type');
    let q = 'SELECT id, project_id, tract_id, landowner_id, doc_type, title, status, version, generated_by, created_at, updated_at FROM documents WHERE 1=1';
    const binds: unknown[] = [];
    if (projectId) { q += ' AND project_id = ?'; binds.push(projectId); }
    if (docType) { q += ' AND doc_type = ?'; binds.push(docType); }
    q += ' ORDER BY created_at DESC';
    const { results } = binds.length ? await c.env.DB.prepare(q).bind(...binds).all() : await c.env.DB.prepare(q).all();
    return json({ documents: results, count: results?.length || 0 });
  } catch (e) { slog('error', 'List documents failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

app.get('/api/documents/:id', async (c) => {
  try {
    const r = await c.env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(c.req.param('id')).first();
    if (!r) return json({ error: 'not_found' }, 404);
    return json(r);
  } catch (e) { slog('error', 'Get document failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// DASHBOARD / ANALYTICS
// ═══════════════════════════════════════════════════════════════

app.get('/api/dashboard/:projectId', async (c) => {
  try {
    const pid = c.req.param('projectId');
    const project = await c.env.DB.prepare('SELECT p.*, c.name as client_name FROM projects p LEFT JOIN clients c ON p.client_id = c.id WHERE p.id = ?').bind(pid).first();
    if (!project) return json({ error: 'not_found' }, 404);

    const tractStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'identified' THEN 1 ELSE 0 END) as identified,
      SUM(CASE WHEN status = 'title_search' THEN 1 ELSE 0 END) as title_search,
      SUM(CASE WHEN status = 'contacting' THEN 1 ELSE 0 END) as contacting,
      SUM(CASE WHEN status = 'in_negotiation' THEN 1 ELSE 0 END) as negotiating,
      SUM(CASE WHEN status = 'acquired' THEN 1 ELSE 0 END) as acquired,
      SUM(CASE WHEN status = 'refused' THEN 1 ELSE 0 END) as refused,
      SUM(CASE WHEN status = 'condemned' THEN 1 ELSE 0 END) as condemned,
      SUM(acreage) as total_acreage,
      SUM(affected_acreage) as total_affected
    FROM tracts WHERE project_id = ?`).bind(pid).first();

    const rowStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'executed' THEN 1 ELSE 0 END) as executed,
      SUM(CASE WHEN status = 'offered' THEN 1 ELSE 0 END) as offered,
      SUM(CASE WHEN status = 'negotiating' THEN 1 ELSE 0 END) as negotiating,
      COALESCE(SUM(offer_amount), 0) as total_offered,
      COALESCE(SUM(final_amount), 0) as total_spent,
      COALESCE(AVG(final_amount), 0) as avg_cost,
      COALESCE(SUM(damages_total), 0) as total_damages
    FROM row_agreements WHERE project_id = ?`).bind(pid).first();

    const callStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total_calls,
      SUM(CASE WHEN outcome = 'appointment_set' THEN 1 ELSE 0 END) as appointments_from_calls,
      SUM(CASE WHEN outcome = 'interested' THEN 1 ELSE 0 END) as interested,
      SUM(CASE WHEN outcome = 'not_interested' THEN 1 ELSE 0 END) as not_interested,
      SUM(CASE WHEN outcome = 'no_answer' THEN 1 ELSE 0 END) as no_answer,
      SUM(CASE WHEN caller = 'ai_agent' THEN 1 ELSE 0 END) as ai_calls,
      AVG(duration_seconds) as avg_duration
    FROM call_log WHERE project_id = ?`).bind(pid).first();

    const apptStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'scheduled' THEN 1 ELSE 0 END) as scheduled,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
      SUM(CASE WHEN status = 'no_show' THEN 1 ELSE 0 END) as no_show
    FROM appointments WHERE project_id = ?`).bind(pid).first();

    const issueStats = await c.env.DB.prepare(`SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) as open_issues,
      SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) as critical,
      SUM(CASE WHEN severity = 'high' THEN 1 ELSE 0 END) as high
    FROM title_issues ti JOIN tracts t ON ti.tract_id = t.id WHERE t.project_id = ?`).bind(pid).first();

    const { results: recentActivity } = await c.env.DB.prepare('SELECT * FROM activity_log WHERE details LIKE ? ORDER BY created_at DESC LIMIT 20').bind(`%${pid}%`).all();

    return json({
      project,
      tracts: tractStats,
      row_agreements: rowStats,
      calls: callStats,
      appointments: apptStats,
      title_issues: issueStats,
      recent_activity: recentActivity,
      completion_pct: tractStats ? Math.round(((tractStats as any).acquired / Math.max((tractStats as any).total, 1)) * 100) : 0,
    });
  } catch (e) { slog('error', 'Dashboard failed', { error: String(e) }); return json({ error: 'internal_error' }, 500); }
});

// ═══════════════════════════════════════════════════════════════
// CRON — weekly digest + follow-up reminders
// ═══════════════════════════════════════════════════════════════

async function weeklyDigest(env: Bindings) {
  slog('info', 'Weekly digest cron started');
  try {
    // Find overdue follow-ups
    const { results: overdue } = await env.DB.prepare(`
      SELECT a.*, lo.first_name, lo.last_name, lo.phone, p.name as project_name
      FROM appointments a
      JOIN landowners lo ON a.landowner_id = lo.id
      JOIN projects p ON a.project_id = p.id
      WHERE a.follow_up_needed = 1
        AND a.follow_up_date <= date('now')
        AND a.status = 'completed'
    `).all();

    // Find stale tracts (no activity in 14 days)
    const { results: stale } = await env.DB.prepare(`
      SELECT t.*, p.name as project_name
      FROM tracts t
      JOIN projects p ON t.project_id = p.id
      WHERE t.status IN ('contacting', 'in_negotiation')
        AND t.updated_at < datetime('now', '-14 days')
    `).all();

    // Report to Shared Brain
    const summary = `SURFACE LANDMAN WEEKLY DIGEST: ${overdue?.length || 0} overdue follow-ups, ${stale?.length || 0} stale tracts needing attention.`;
    try {
      await env.SVC_SHARED_BRAIN.fetch('https://brain/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: 'echo-surface-landman', role: 'system', content: summary, importance: 6, tags: ['surface-landman', 'digest'] }),
      });
    } catch { /* non-critical */ }

    slog('info', 'Weekly digest complete', { overdue: overdue?.length, stale: stale?.length });
  } catch (e) { slog('error', 'Weekly digest failed', { error: String(e) }); }
}

// ═══════════════════════════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════════════════════════

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(weeklyDigest(env));
  },
};
