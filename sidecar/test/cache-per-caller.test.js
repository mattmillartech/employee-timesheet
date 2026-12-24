// Run: npm test   (Node's own test runner, no Google calls, invented data only)
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import {
  listEmployees,
  listWeekStarts,
  readSlots,
  readSlotsInWeek,
  updateEmployee,
  upsertSlots,
} from '../lib/sheetsClient.js';

const TAB = 'sample-person';
const CONFIG = [
  ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
  [TAB, 'Sample Person', 'TRUE', '', '0'],
];
const HOURS = [
  ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
  ['2026-01-05', 'Mon', 'work', '09:00', '17:00', '8', ''],
];
const realFetch = globalThis.fetch;
let sheet = 0;
let sheetId;
let calls;

beforeEach(() => {
  sheetId = `sheet-${++sheet}`; // the cache lives as long as the module
  calls = 0;
  globalThis.fetch = async (url, init) => {
    calls += 1;
    const token = init.headers.Authorization.replace('Bearer ', '');
    const ok = token.startsWith('allowed');
    let body = { error: { message: 'Request had invalid authentication credentials.' } };
    if (ok && url.includes('?fields=')) {
      body = { sheets: [{ properties: { sheetId: 1, title: TAB } }] };
    } else if (ok) {
      body = { values: url.includes('_Config') ? CONFIG : HOURS };
    }
    return { ok, status: ok ? 200 : 401, text: async () => JSON.stringify(body) };
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

const refused = (err) => err.status === 401;

test('a made-up token never gets the staff list a real caller just read', async () => {
  assert.equal((await listEmployees(sheetId, 'allowed-1')).length, 1);
  await assert.rejects(listEmployees(sheetId, 'made-up'), refused);
});

test('a made-up token never gets the hours a real caller just read', async () => {
  assert.equal((await readSlots(sheetId, TAB, 'allowed-1')).length, 1);
  await assert.rejects(readSlots(sheetId, TAB, 'made-up'), refused);
  await assert.rejects(readSlotsInWeek(sheetId, TAB, '2026-01-04', 'made-up'), refused);
  await assert.rejects(listWeekStarts(sheetId, TAB, 'made-up'), refused);
});

test('the same caller still gets the stored answer without asking Google again', async () => {
  await listEmployees(sheetId, 'allowed-1');
  await readSlots(sheetId, TAB, 'allowed-1');
  const before = calls;
  await listEmployees(sheetId, 'allowed-1');
  await readSlots(sheetId, TAB, 'allowed-1');
  assert.equal(calls, before);
});

test('one caller saving clears what is stored for every caller', async () => {
  await readSlots(sheetId, TAB, 'allowed-1');
  await listEmployees(sheetId, 'allowed-1');
  await upsertSlots(
    sheetId,
    TAB,
    [{ date: '2026-01-06', slotType: 'work', start: '09:00', end: '10:00', hours: 1 }],
    'allowed-2',
  );
  await updateEmployee(sheetId, TAB, { displayName: 'New Name' }, 'allowed-2');
  const before = calls;
  await readSlots(sheetId, TAB, 'allowed-1');
  await listEmployees(sheetId, 'allowed-1');
  assert.ok(calls >= before + 2);
});

test('a stored answer is not used after 30 seconds', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  await listEmployees(sheetId, 'allowed-1');
  mock.timers.tick(30_001);
  const before = calls;
  await listEmployees(sheetId, 'allowed-1');
  assert.equal(calls, before + 1);
});
