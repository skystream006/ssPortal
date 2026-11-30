import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createOperations, loadOperations, validateOperations } from '../server/operations.mjs';
import { authenticatedServer } from './helpers.mjs';
import { buildApp as buildAcademy } from '../../portal_apps/ssAcademy/server/app.mjs';
import { createStore } from '../../portal_apps/ssAcademy/server/store.mjs';

const job = { id: 'fixture-maintenance', url: 'http://fixture/internal/operations/maintenance', hour: 3, minute: 0 };
const logger = { info() {}, error() {} };

for (const start of [
  new Date(2026, 0, 12, 2, 59, 59, 999), new Date(2026, 0, 12, 3),
  new Date(2026, 2, 7, 3), new Date(2026, 9, 31, 3),
]) {
  test(`portal operations run at the next local 3am, repeat daily, and stop on close (${start.toISOString()})`, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const directory = await mkdtemp(join(tmpdir(), 'ssportal-operations-'));
    const keyPath = join(directory, 'operations.key');
    const runs = [];
    const requests = [];
    const scheduler = createOperations({
      operations: [job], keyPath, logger,
      fetchImpl: async (url, options) => {
        runs.push(new Date());
        requests.push({ url, options });
        return new Response(null, { status: 204 });
      },
    });
    try {
      await scheduler.start();
      const next = new Date(start);
      next.setHours(3, 0, 0, 0);
      if (next <= start) next.setDate(next.getDate() + 1);
      context.mock.timers.tick(next.getTime() - start.getTime() - 1);
      assert.equal(runs.length, 0);
      context.mock.timers.tick(1);
      await setImmediate();
      assert.deepEqual(runs, [next]);
      assert.equal(requests[0].url, job.url);
      assert.equal(requests[0].options.method, 'POST');
      assert.equal(requests[0].options.redirect, 'error');
      assert.equal(requests[0].options.headers['x-ssportal-operation-key'], (await readFile(keyPath)).toString('hex'));
      const tomorrow = new Date(next);
      tomorrow.setDate(tomorrow.getDate() + 1);
      context.mock.timers.tick(tomorrow.getTime() - next.getTime());
      await setImmediate();
      await setImmediate();
      assert.deepEqual(runs, [next, tomorrow]);
      await scheduler.close();
      context.mock.timers.tick(2 * 24 * 60 * 60 * 1000);
      assert.equal(runs.length, 2);
    } finally { await scheduler.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test('one failing operation does not block other apps or future daily runs', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 12, 2, 59, 59, 999) });
  const directory = await mkdtemp(join(tmpdir(), 'ssportal-operation-errors-'));
  const calls = [];
  const errors = [];
  let failed = false;
  const scheduler = createOperations({
    operations: [job, { ...job, id: 'other-app', url: 'http://other/internal/operations/maintenance' }],
    keyPath: join(directory, 'operations.key'),
    logger: { info() {}, error: (...args) => errors.push(args) },
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === job.url && !failed) { failed = true; return new Response(null, { status: 503 }); }
      return new Response(null, { status: 204 });
    },
  });
  try {
    await scheduler.start();
    context.mock.timers.tick(1);
    await setImmediate();
    assert.equal(calls.length, 2);
    assert.equal(errors.length, 1);
    assert.equal(errors[0][0].operation, job.id);
    assert.match(errors[0][0].err.message, /HTTP 503/);
    context.mock.timers.tick(24 * 60 * 60 * 1000);
    await setImmediate();
    assert.equal(calls.length, 4);
    assert.equal(errors.length, 1);
  } finally { await scheduler.close(); await rm(directory, { recursive: true, force: true }); }
});

test('shutdown cancels an in-flight operation without scheduling another run', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 12, 2, 59, 59, 999) });
  const directory = await mkdtemp(join(tmpdir(), 'ssportal-operation-close-'));
  let calls = 0;
  let signal;
  const scheduler = createOperations({
    operations: [job], keyPath: join(directory, 'operations.key'), logger,
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      calls++;
      signal = options.signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  try {
    await scheduler.start();
    context.mock.timers.tick(1);
    assert.equal(calls, 1);
    await scheduler.close();
    assert.equal(signal.aborted, true);
    context.mock.timers.tick(24 * 60 * 60 * 1000);
    assert.equal(calls, 1);
  } finally { await scheduler.close(); await rm(directory, { recursive: true, force: true }); }
});

test('operation configuration and existing key files fail explicitly on invalid input', async () => {
  for (const operations of [null, [job, job], [{ ...job, hour: 24 }], [{ ...job, minute: -1 }],
    [{ ...job, url: 'file:///private' }], [{ ...job, url: 'http://user:password@app/' }]]) {
    assert.throws(() => validateOperations(operations));
  }
  assert.equal((await loadOperations(new URL('../config/operations.json', import.meta.url)))[0].id, 'ssacademy-retention');
  const directory = await mkdtemp(join(tmpdir(), 'ssportal-operation-key-'));
  const keyPath = join(directory, 'operations.key');
  const scheduler = createOperations({ operations: [job], keyPath, logger });
  try {
    await writeFile(keyPath, 'invalid');
    await assert.rejects(scheduler.start(), /exactly 32 bytes/);
    assert.equal(await readFile(keyPath, 'utf8'), 'invalid');
  } finally { await scheduler.close(); await rm(directory, { recursive: true, force: true }); }
});

test('the portal dispatches daily retention to ssAcademy without app traffic and preserves its latest record', async (context) => {
  const start = new Date(2026, 0, 12, 2, 59, 59, 999);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start.getTime() - 7 * 24 * 60 * 60 * 1000 });
  const directory = await mkdtemp(join(tmpdir(), 'ssportal-academy-operation-'));
  const operationKeyPath = join(directory, 'operations.key');
  const path = join(directory, 'academy.sqlite');
  const store = createStore({ path });
  const payload = (whole) => ({
    source: 'Tablet',
    data: { format: 'ssAcademy-collections', version: 1, rewards: { LOLLIPOP: { whole, fragments: 0 } }, pokemons: ['PIKACHU'] },
  });
  const older = store.importData('owner', payload(2)).import;
  context.mock.timers.tick(1);
  const latest = store.importData('owner', payload(3)).import;
  context.mock.timers.setTime(start.getTime());
  const academy = await buildAcademy({ store, staticDir: false, operationKeyPath });
  let resolveDispatch;
  const dispatched = new Promise((resolve) => { resolveDispatch = resolve; });
  const { server } = await authenticatedServer({
    apps: [], staticDir: false, operationKeyPath,
    operations: [{ ...job, url: 'http://ssacademy:3100/ssacademy/internal/operations/retention' }],
    operationFetchImpl: async (url, options) => {
      const response = await academy.inject({ method: options.method, url: new URL(url).pathname, headers: options.headers });
      resolveDispatch(response.statusCode);
      return new Response(null, { status: response.statusCode });
    },
  });
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    await server.ready();
    assert.equal(database.prepare('SELECT count(*) AS count FROM imports').get().count, 2);
    context.mock.timers.tick(1);
    assert.equal(await dispatched, 204);
    assert.deepEqual(database.prepare('SELECT id FROM imports').all().map((row) => row.id), [latest.id]);
    assert.equal(database.prepare('SELECT count(*) AS count FROM reward_balances WHERE import_id = ?').get(older.id).count, 0);
    assert.equal(store.getImport('owner', latest.id).id, latest.id);
  } finally {
    database.close();
    await server.close();
    await academy.close();
    await rm(directory, { recursive: true, force: true });
  }
});
