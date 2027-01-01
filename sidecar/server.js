// Stateless sidecar — no service account, no shared API key. Every /api/*
// request must carry `Authorization: Bearer <google oauth access token>` and
// the sheet to operate on comes from `?sheetId=` (or the `:tabName` path
// param for the per-tab endpoints). The sidecar is a thin proxy that adds:
//   - per-(sheetId, tabName) async-mutex so concurrent POSTs dedup-upsert
//     without racing
//   - zod-validated request body shape
//   - normalized error responses
//
// This makes the container itself carry zero maintainer-specific state —
// forkers can run the same image against any Google account; anyone cloning
// the repo cannot touch any specific account.

import express from 'express';
import { Mutex } from 'async-mutex';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  createEmployee,
  deleteSlots,
  listEmployees,
  listWeekStarts,
  readSlotsInWeek,
  renameEmployee,
  reorderEmployees,
  updateEmployee,
  upsertSlots,
} from './lib/sheetsClient.js';
import { CONFIG_TAB_NAME, TAB_NAME_RE } from '../shared/sheetsSchema.mjs';
import { HHMM_RE } from '../shared/timeUtils.mjs';

const app = express();
const PORT = Number(process.env.SIDECAR_PORT ?? 3001);

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
// Express 5 leaves `req.body` undefined when no JSON body was sent. Keep it an
// object, so the 400 answers go on naming what is missing.
app.use((req, _res, next) => {
  req.body ??= {};
  next();
});

// Minimal request log — method + path only, never bodies.
app.use((req, _res, next) => {
  console.log(`[sidecar] ${req.method} ${req.path}`);
  next();
});

// Health — no auth required.
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'employee-timesheet-sidecar',
    version: '0.2.0',
    auth: 'oauth-bearer',
    ts: new Date().toISOString(),
  });
});

// OAuth bearer middleware for all /api/* except /health.
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  const auth = req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) {
    return res.status(401).json({
      error: 'missing_bearer_token',
      message:
        'Pass a Google OAuth access token as `Authorization: Bearer <token>`. The token determines which Google account the sidecar acts as.',
    });
  }
  req.accessToken = match[1].trim();
  next();
});

// Per-(sheetId, tabName) reference-counted mutex map — prevents duplicate-append
// races when two callers mutate the same sheet+tab at the same time, and evicts
// idle mutex entries as soon as all queued callers finish.
export const mutexes = new Map();
export async function withMutex(key, fn) {
  let entry = mutexes.get(key);
  if (!entry) {
    entry = { mutex: new Mutex(), pending: 0 };
    mutexes.set(key, entry);
  }
  entry.pending += 1;
  try {
    return await entry.mutex.runExclusive(fn);
  } finally {
    entry.pending -= 1;
    if (entry.pending === 0 && mutexes.get(key) === entry) {
      mutexes.delete(key);
    }
  }
}

function requireSheetId(req, res) {
  const sheetId = String(req.query.sheetId ?? '').trim();
  if (!sheetId) {
    res.status(400).json({
      error: 'missing_sheet_id',
      message: 'Query parameter `sheetId` is required.',
    });
    return null;
  }
  return sheetId;
}

const SlotInput = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  slotType: z.enum(['work', 'break']),
  start: z.string().regex(HHMM_RE, 'start must be HH:MM (24h)'),
  end: z.string().regex(HHMM_RE, 'end must be HH:MM (24h)'),
  hours: z.number().finite(),
  notes: z.string().optional().default(''),
  day: z.string().optional(),
});
const SlotsArray = z.array(SlotInput).min(1).max(200);

// Delete keys are a strict subset of SlotInput — only the natural-key fields,
// no times-to-write / hours / notes. Same HH:MM regex as the upsert path so
// agents can't sneak in a malformed key that wouldn't match anything anyway.
const DeleteKey = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  slotType: z.enum(['work', 'break']),
  start: z.string().regex(HHMM_RE, 'start must be HH:MM (24h)'),
});
const DeleteKeysArray = z.array(DeleteKey).min(1).max(200);

// =====================
// Employee CRUD
// =====================

const EmployeeCreateInput = z.object({
  tabName: z
    .string()
    .regex(
      TAB_NAME_RE,
      'tabName must be lowercase a-z0-9 + hyphens, start with alnum, ≤ 63 chars',
    ),
  displayName: z.string().min(1, 'displayName is required').max(120),
  active: z.boolean().optional(),
  color: z.string().optional(),
  sortOrder: z.number().int().nonnegative().optional(),
});

const EmployeePatchInput = z
  .object({
    tabName: z
      .string()
      .regex(
        TAB_NAME_RE,
        'tabName must be lowercase a-z0-9 + hyphens, start with alnum, ≤ 63 chars',
      )
      .optional(),
    active: z.boolean().optional(),
    displayName: z.string().min(1).max(120).optional(),
    color: z.string().optional(),
    sortOrder: z.number().int().nonnegative().optional(),
  })
  .refine(
    (p) =>
      p.tabName !== undefined ||
      p.active !== undefined ||
      p.displayName !== undefined ||
      p.color !== undefined ||
      p.sortOrder !== undefined,
    { message: 'patch must include at least one of: tabName, active, displayName, color, sortOrder' },
  );

const ReorderInput = z.object({
  orderedTabNames: z.array(z.string().min(1)).min(1).max(200),
});

// GET /api/employees?sheetId=...
app.get('/api/employees', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  try {
    res.json(await listEmployees(sheetId, req.accessToken));
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/employees?sheetId=...
// Body: { tabName, displayName, active?, color?, sortOrder? }
// Creates the per-employee tab + appends a `_Config` row.
app.post('/api/employees', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  try {
    const parsed = EmployeeCreateInput.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const created = await withMutex(`${sheetId}:${CONFIG_TAB_NAME}`, () =>
      createEmployee(sheetId, parsed.data, req.accessToken),
    );
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/employees/:tabName?sheetId=...
// Body: { active?, displayName?, color?, sortOrder? }   (any subset)
// Soft-delete is `{ active: false }`.
app.patch('/api/employees/:tabName', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  const { tabName } = req.params;
  try {
    const parsed = EmployeePatchInput.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const patch = parsed.data;
    const updated = await withMutex(`${sheetId}:${CONFIG_TAB_NAME}`, async () => {
      if (patch.tabName && patch.tabName !== tabName) {
        // rename path — if displayName not supplied in this patch, renameEmployee preserves existing
        return renameEmployee(sheetId, tabName, patch.tabName, patch.displayName, req.accessToken, patch);
      }
      // fall back to regular update (displayName is also accepted here for non-rename edits)
      return updateEmployee(sheetId, tabName, patch, req.accessToken);
    });
    res.json(updated);
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/employees/order?sheetId=...
// Body: { orderedTabNames: ["jane-smith", "john-doe", ...] }
// Rewrites the `sortOrder` column to the supplied permutation. Tabs not
// in the array are left untouched.
app.put('/api/employees/order', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  try {
    const parsed = ReorderInput.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const result = await withMutex(`${sheetId}:${CONFIG_TAB_NAME}`, () =>
      reorderEmployees(sheetId, parsed.data.orderedTabNames, req.accessToken),
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/hours/:tabName?sheetId=...&weekStart=YYYY-MM-DD
app.get('/api/hours/:tabName', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  const weekStart = String(req.query.weekStart ?? '');
  if (!weekStart) {
    return res
      .status(400)
      .json({ error: 'missing_weekStart', message: 'weekStart=YYYY-MM-DD is required' });
  }
  try {
    const slots = await readSlotsInWeek(
      sheetId,
      req.params.tabName,
      weekStart,
      req.accessToken,
    );
    res.json(slots);
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/weeks/:tabName?sheetId=...
app.get('/api/weeks/:tabName', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  try {
    res.json(await listWeekStarts(sheetId, req.params.tabName, req.accessToken));
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/hours/:tabName?sheetId=...
app.post('/api/hours/:tabName', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  const { tabName } = req.params;
  try {
    const parsed = SlotsArray.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const result = await withMutex(`${sheetId}:${tabName}`, () =>
      upsertSlots(sheetId, tabName, parsed.data, req.accessToken),
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/hours/:tabName?sheetId=...
// Body: [{ date, slotType, start }, ...]   — natural keys, same as the
// dedup-on-upsert side. Returns { ok, deleted, missed }. Uses the same
// per-(sheet,tab) mutex as POST so a delete can't race an in-flight upsert.
app.delete('/api/hours/:tabName', async (req, res) => {
  const sheetId = requireSheetId(req, res);
  if (!sheetId) return;
  const { tabName } = req.params;
  try {
    const parsed = DeleteKeysArray.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid_body', issues: parsed.error.issues });
    }
    const result = await withMutex(`${sheetId}:${tabName}`, () =>
      deleteSlots(sheetId, tabName, parsed.data, req.accessToken),
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    sendError(res, err);
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'not_found' });
});

function sendError(res, err) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  const code = err?.code ?? err?.name ?? 'error';
  const upstream = err?.upstream?.error?.message ?? null;
  console.error('[sidecar] error:', err?.message ?? err, upstream ?? '');
  res.status(status).json({
    error: code,
    message: err?.message ?? 'internal error',
    ...(upstream ? { upstream } : {}),
  });
}

export { app };

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  app.listen(PORT, '127.0.0.1', (err) => {
    // Express 5 hands a failed listen (port taken) to this callback instead of
    // throwing. Throw, so supervisord sees the exit and starts it again.
    if (err) throw err;
    console.log(`[sidecar] listening on 127.0.0.1:${PORT} — OAuth bearer auth`);
  });
}
