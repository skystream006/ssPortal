import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FORMAT, MAX_WHOLE, validateExport } from '../server/exports.mjs';
import { createStore } from '../server/store.mjs';

export const sample = () => ({
  source: 'Learning tablet',
  data: { format: FORMAT, version: 1, rewards: { LOLLIPOP: { whole: 3, fragments: 2 }, TOYS_1: { whole: 1, fragments: 0 } }, pokemons: ['PIKACHU', 'BULBASAUR'] },
});

test('validates the upstream collections format and reward-balance limits', () => {
  const input = sample().data;
  assert.deepEqual(validateExport(input).pokemons, ['BULBASAUR', 'PIKACHU']);
  assert.equal(validateExport({ ...input, rewards: { LOLLIPOP: {} } }).rewards.LOLLIPOP.whole, 0);
  assert.equal(validateExport({ ...input, rewards: { LOLLIPOP: { whole: MAX_WHOLE, fragments: 2 } } }).rewards.LOLLIPOP.whole, MAX_WHOLE);
  assert.equal(validateExport({ ...input, pokemons: ['PIKACHU', 'PIKACHU'] }).pokemons.length, 1);
  for (const data of [null, [], {}, { ...input, format: 'other' }, { ...input, version: 2 }, { ...input, history: [] },
    { ...input, rewards: { UNKNOWN: { whole: 1, fragments: 0 } } }, { ...input, rewards: { LOLLIPOP: { whole: -1 } } },
    { ...input, rewards: { LOLLIPOP: { whole: MAX_WHOLE + 1 } } }, { ...input, rewards: { LOLLIPOP: { fragments: 3 } } },
    { ...input, rewards: { LOLLIPOP: { whole: '2' } } }, { ...input, rewards: { LOLLIPOP: { whole: null } } },
    { ...input, pokemons: ['<script>'] }, { ...input, pokemons: null }]) {
    assert.throws(() => validateExport(data), { statusCode: 400 });
  }
});

test('validates optional settings without accepting secrets or changing legacy exports', () => {
  const input = sample().data;
  assert.equal('settings' in validateExport(input), false);
  assert.deepEqual(validateExport({ ...input, settings: {} }).settings, {});
  const settings = { show_timer: true, text_size_percent: 120, disabled_rewards: ['TOYS_3', 'TOYS_1', 'TOYS_1'] };
  assert.deepEqual(validateExport({ ...input, settings }).settings, {
    disabled_rewards: ['TOYS_1', 'TOYS_3'], show_timer: true, text_size_percent: 120,
  });
  for (const settings of [null, [], { show_timer: 'true' }, { text_size_percent: 10000 },
    { disabled_rewards: ['INVALID_REWARD'] }, { admin_pin: '1234' }, { admin_pin_lock_enabled: false },
    { bearerToken: 'secret' }, { game_name: 'Local identity' }, { unknown_setting: true }]) {
    assert.throws(() => validateExport({ ...input, settings }), { statusCode: 400 });
  }
});

test('settings round-trip across restarts and collection edits preserve their snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-settings-'));
  const path = join(directory, 'academy.sqlite');
  let store = createStore({ path });
  try {
    const settings = { show_timer: true, text_size_percent: 120 };
    const payload = { ...sample(), data: { ...sample().data, settings } };
    const original = store.importData('owner-a', payload).import;
    assert.equal(store.importData('owner-a', { ...payload, data: { ...payload.data, settings: { text_size_percent: 120, show_timer: true } } }).duplicate, true);
    assert.notEqual(store.importData('owner-a', sample()).import.id, original.id);
    assert.notEqual(store.importData('owner-a', { ...payload, data: { ...payload.data, settings: {} } }).import.id, original.id);
    store.close();
    store = createStore({ path });
    assert.deepEqual(store.getImport('owner-a', original.id).settings, settings);
    const changed = sample().data;
    changed.rewards.LOLLIPOP.whole = 8;
    const edited = store.updateImport({ id: 'administrator', role: 'admin' }, original.id, { revision: 1, data: changed });
    assert.deepEqual(edited.settings, settings);
    const cleared = store.updateImport({ id: 'administrator', role: 'admin' }, original.id, { revision: 2, data: { ...changed, settings: {} } });
    assert.deepEqual(cleared.settings, {});
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM import_settings WHERE import_id = ?').get(original.id).count, 0);
      assert.equal(database.prepare('SELECT has_settings FROM imports WHERE id = ?').get(original.id).has_settings, 1);
    } finally { database.close(); }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('revision values persist across restarts and expire 30 days after replacement, not creation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-revisions-'));
  const path = join(directory, 'academy.sqlite');
  const retention = 30 * 24 * 60 * 60 * 1000;
  let timestamp = 1000;
  let store = createStore({ path, now: () => timestamp });
  const actor = { id: 'administrator', role: 'admin' };
  try {
    const original = store.importData('owner-a', sample()).import;
    timestamp += 2 * retention;
    const replacementTime = timestamp;
    const changed = { ...sample().data, rewards: { TOYS_2: { whole: 9, fragments: 0 } }, pokemons: ['MEGA_CHARIZARD_X'], settings: { show_timer: true } };
    const edited = store.updateImport(actor, original.id, { revision: 1, data: changed });
    timestamp++;
    const synced = store.importData('owner-a', { ...sample(), data: { ...changed, settings: {} } }, 'Owner', { sync: true }).import;
    timestamp++;
    store.importData('owner-a', { ...sample(), data: { ...changed, settings: {} } }, 'Owner', { sync: true });
    store.updateImport(actor, original.id, { revision: 3, data: { ...changed, settings: {} } });
    assert.throws(() => store.updateImport(actor, original.id, { revision: 1, data: changed }), { statusCode: 409 });
    store.close();
    store = createStore({ path, now: () => timestamp });
    const first = store.getRevision('owner-a', original.id, 1);
    assert.deepEqual(first.rewards, original.rewards);
    assert.deepEqual(first.animations, original.animations);
    assert.equal(first.sha256, original.sha256);
    assert.equal(first.updatedAt, null);
    assert.equal('settings' in first, false);
    const second = store.getRevision('owner-a', original.id, 2);
    assert.deepEqual(second.rewards, edited.rewards);
    assert.deepEqual(second.animations, edited.animations);
    assert.deepEqual(second.settings, { show_timer: true });
    assert.equal(second.updatedBy, actor.id);
    assert.equal(second.updatedAt, edited.updatedAt);
    assert.equal(second.whole, 9);
    assert.deepEqual(store.getRevision('owner-a', original.id, 3), synced);
    assert.deepEqual(store.listRevisions('owner-a', original.id).map((entry) => entry.revision), [3, 2, 1]);
    timestamp = replacementTime + retention;
    assert.equal(store.getRevision('owner-a', original.id, 1).revision, 1);
    timestamp++;
    assert.throws(() => store.getRevision('owner-a', original.id, 1), { statusCode: 404 });
    assert.equal(store.getRevision('owner-a', original.id, 2).revision, 2);
    timestamp++;
    assert.throws(() => store.getRevision('owner-a', original.id, 2), { statusCode: 404 });
    assert.deepEqual(store.listRevisions('owner-a', original.id).map((entry) => entry.revision), [3]);
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      for (const table of ['import_revisions', 'revision_rewards', 'revision_animations', 'revision_settings']) {
        assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
      }
    } finally { database.close(); }
    assert.deepEqual(store.getImport('owner-a', original.id).settings, {});
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('uncaptured legacy revisions stay unavailable while subsequent changes capture current values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-legacy-revisions-'));
  const path = join(directory, 'academy.sqlite');
  let store = createStore({ path });
  try {
    const original = store.importData('owner-a', sample()).import;
    const database = new DatabaseSync(path);
    try { database.prepare('UPDATE imports SET revision = 5 WHERE id = ?').run(original.id); }
    finally { database.close(); }
    store.close();
    store = createStore({ path });
    assert.deepEqual(store.listRevisions('owner-a', original.id).map((entry) => entry.revision), [5]);
    assert.throws(() => store.getRevision('owner-a', original.id, 4), { statusCode: 404 });
    const changed = { ...sample().data, settings: {} };
    store.updateImport({ id: 'administrator', role: 'admin' }, original.id, { revision: 5, data: changed });
    assert.deepEqual(store.getRevision('owner-a', original.id, 5).rewards, original.rewards);
    assert.deepEqual(store.listRevisions('owner-a', original.id).map((entry) => entry.revision), [6, 5]);
    store.deleteImport('owner-a', original.id);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      for (const table of ['import_revisions', 'revision_rewards', 'revision_animations', 'revision_settings']) {
        assert.equal(check.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
      }
    } finally { check.close(); }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('sync replaces the latest historical snapshot in place and persists across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-sync-'));
  const path = join(directory, 'academy.sqlite');
  let timestamp = 1000;
  let store = createStore({ path, now: () => ++timestamp });
  try {
    const historical = store.importData('owner-a', sample()).import;
    const newer = sample();
    newer.data.rewards.LOLLIPOP.whole = 8;
    const current = store.importData('owner-a', newer).import;
    store.close();
    store = createStore({ path, now: () => ++timestamp });
    const changed = sample();
    changed.data.settings = {};
    const result = store.importData('owner-a', changed, 'Learner', { sync: true });
    assert.equal(result.updated, true);
    assert.equal(result.import.id, current.id);
    assert.equal(result.import.importedAt, current.importedAt);
    assert.equal(result.import.importedSha256, current.importedSha256);
    assert.equal(result.import.revision, 2);
    assert.equal(result.import.updatedBy, 'owner-a');
    assert.equal(result.import.edits[0].previousSha256, current.sha256);
    assert.deepEqual(store.getImport('owner-a', historical.id), historical);
    assert.equal(store.listImports('owner-a').total, 2);
    store.close();
    store = createStore({ path, now: () => ++timestamp });
    assert.deepEqual(store.getImport('owner-a', current.id), result.import);
    assert.equal(store.importData('owner-a', changed, 'Learner', { sync: true }).duplicate, true);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('persists normalized rows rather than the export file and survives restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-'));
  const path = join(directory, 'academy.sqlite');
  let store = createStore({ path });
  try {
    const result = store.importData('owner-a', sample());
    assert.equal(result.duplicate, false);
    assert.equal(result.import.whole, 4);
    assert.equal(result.import.animationCount, 2);
    store.close();
    store = createStore({ path });
    const restored = store.getImport('owner-a', result.import.id);
    assert.deepEqual(restored.animations, ['BULBASAUR', 'PIKACHU']);
    assert.equal(restored.rewards.find((reward) => reward.id === 'LOLLIPOP').fragments, 2);
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM reward_balances').get().count, 2);
      assert.equal(database.prepare('SELECT count(*) AS count FROM collected_animations').get().count, 2);
      assert.equal(database.prepare("SELECT count(*) AS count FROM pragma_table_info('imports') WHERE name IN ('file', 'payload', 'raw_json')").get().count, 0);
    } finally { database.close(); }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('duplicate imports are idempotent regardless of reward and animation ordering', () => {
  const store = createStore();
  try {
    const first = store.importData('owner-a', sample());
    const reordered = sample();
    reordered.data.rewards = { TOYS_1: { whole: 1, fragments: 0 }, LOLLIPOP: { whole: 3, fragments: 2 } };
    reordered.data.pokemons.reverse();
    const second = store.importData('owner-a', reordered);
    assert.equal(second.duplicate, true);
    assert.equal(second.import.id, first.import.id);
    assert.equal(store.listImports('owner-a').total, 1);
    assert.equal(store.importData('owner-b', sample()).duplicate, false);
    assert.equal(store.importData('owner-a', { ...sample(), source: 'Second tablet' }).duplicate, false);
  } finally { store.close(); }
});

test('owners cannot read or delete other users data and failed validation changes nothing', () => {
  const store = createStore();
  try {
    const { import: record } = store.importData('owner-a', sample());
    assert.equal(store.listImports('owner-b').total, 0);
    assert.throws(() => store.getImport('owner-b', record.id), { statusCode: 404 });
    assert.throws(() => store.deleteImport('owner-b', record.id), { statusCode: 404 });
    assert.throws(() => store.importData('owner-a', { ...sample(), data: { ...sample().data, rewards: { LOLLIPOP: { whole: -1 } } } }));
    assert.equal(store.listImports('owner-a').total, 1);
    store.deleteImport('owner-a', record.id);
    assert.equal(store.listImports('owner-a').total, 0);
    assert.throws(() => store.getImport('owner-a', record.id), { statusCode: 404 });
  } finally { store.close(); }
});

test('search and pagination are bounded and do not interpret SQL wildcard input', () => {
  const store = createStore();
  try {
    store.importData('owner-a', sample());
    store.importData('owner-a', { ...sample(), source: 'Tablet 100%' });
    assert.equal(store.listImports('owner-a', { search: '%' }).total, 1);
    assert.equal(store.listImports('owner-a', { pageSize: 1 }).imports.length, 1);
    assert.equal(store.listImports('owner-a', { source: 'Learning tablet' }).total, 1);
    assert.equal(store.listImports('owner-a', { search: "' OR 1=1 --" }).total, 0);
    assert.throws(() => store.listImports('owner-a', { pageSize: 1000 }), { statusCode: 400 });
  } finally { store.close(); }
});

test('admin edits update normalized values and keep the original import identity', () => {
  const store = createStore();
  try {
    const original = store.importData('member', sample()).import;
    const changed = sample().data;
    changed.rewards.LOLLIPOP = { whole: 9, fragments: 1 };
    changed.pokemons = ['PIKACHU', 'MEGA_CHARIZARD_X'];
    const edited = store.updateImport({ id: 'administrator', role: 'admin' }, original.id, { revision: 1, data: changed });
    assert.equal(edited.ownerId, 'member');
    assert.equal(edited.revision, 2);
    assert.equal(edited.rewards.find((reward) => reward.id === 'LOLLIPOP').whole, 9);
    assert.deepEqual(edited.animations, ['MEGA_CHARIZARD_X', 'PIKACHU']);
    assert.equal(edited.importedSha256, original.sha256);
    assert.notEqual(edited.sha256, original.sha256);
    assert.equal(edited.updatedBy, 'administrator');
    assert.equal(edited.edits[0].revision, 2);
    assert.equal(store.listImports('administrator').total, 0);
    assert.equal(store.listImports('administrator', {}, true).total, 1);
    const duplicate = store.importData('member', sample());
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.import.revision, 2);
    assert.equal(duplicate.import.sha256, edited.sha256);
  } finally { store.close(); }
});

test('members, stale revisions, and invalid edit values cannot overwrite data', () => {
  const store = createStore();
  try {
    const record = store.importData('member', sample()).import;
    const actor = { id: 'administrator', role: 'admin' };
    const changed = sample().data;
    changed.rewards.LOLLIPOP.whole = 7;
    assert.throws(() => store.updateImport({ id: 'member', role: 'user' }, record.id, { revision: 1, data: changed }), { statusCode: 403 });
    assert.throws(() => store.updateImport(actor, record.id, { revision: 1, ownerId: 'administrator', data: changed }), { statusCode: 400 });
    store.updateImport(actor, record.id, { revision: 1, data: changed });
    assert.throws(() => store.updateImport(actor, record.id, { revision: 1, data: sample().data }), { statusCode: 409 });
    changed.rewards.LOLLIPOP.fragments = 3;
    assert.throws(() => store.updateImport(actor, record.id, { revision: 2, data: changed }), { statusCode: 400 });
    assert.equal(store.getImport('member', record.id).revision, 2);
    assert.equal(store.getImport('member', record.id).rewards.find((reward) => reward.id === 'LOLLIPOP').fragments, 2);
  } finally { store.close(); }
});

test('latest records survive 30-day cleanup while revision history expires', () => {
  let timestamp = 1_000;
  const store = createStore({ now: () => timestamp });
  const actor = { id: 'administrator', role: 'admin' };
  const retention = 30 * 24 * 60 * 60 * 1000;
  try {
    const original = store.importData('member', sample()).import;
    const changed = sample().data;
    changed.rewards.LOLLIPOP.whole = 7;
    const edited = store.updateImport(actor, original.id, { revision: 1, data: changed });
    timestamp += retention;
    assert.deepEqual(store.getImport('member', original.id), edited);
    assert.throws(() => store.updateImport(actor, original.id, { revision: 1, data: sample().data }), { statusCode: 409 });
    assert.deepEqual(store.updateImport(actor, original.id, { revision: 2, data: changed }), edited);
    assert.equal(store.importData('member', sample()).import.revision, 2);
    assert.deepEqual(store.importData('member', { ...sample(), data: changed }, 'Member', { sync: true }).import, edited);
    timestamp += 1;
    assert.deepEqual(store.getImport('member', original.id), { ...edited, edits: [] });
    assert.deepEqual(store.updateImport(actor, original.id, { revision: 2, data: changed }), { ...edited, edits: [] });
    const synced = store.importData('member', { ...sample(), data: changed }, 'Member', { sync: true });
    assert.equal(synced.duplicate, true);
    assert.equal(synced.import.id, original.id);
    assert.equal(synced.import.revision, 2);
    timestamp += retention + 1;
    const imported = store.importData('member', sample());
    assert.equal(imported.duplicate, true);
    assert.equal(imported.import.id, original.id);
    assert.equal(store.listImports('member').total, 1);
  } finally { store.close(); }
});

test('startup and listing remove expired older snapshots and child rows but keep each owners latest source records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-retention-'));
  const path = join(directory, 'academy.sqlite');
  let timestamp = 1_000;
  let store = createStore({ path, now: () => timestamp });
  const actor = { id: 'administrator', role: 'admin' };
  const retention = 30 * 24 * 60 * 60 * 1000;
  try {
    const payload = { ...sample(), data: { ...sample().data, settings: { show_timer: true } } };
    const first = store.importData('owner-a', payload).import;
    const second = store.importData('owner-b', payload).import;
    const separate = store.importData('owner-a', { ...payload, source: 'Other tablet' }).import;
    const changed = sample().data;
    changed.rewards.LOLLIPOP.whole = 8;
    store.updateImport(actor, first.id, { revision: 1, data: changed });
    timestamp += 1;
    const current = store.updateImport(actor, second.id, { revision: 1, data: changed });
    timestamp += 1;
    const newer = { ...payload, data: { ...payload.data, rewards: { LOLLIPOP: { whole: 9, fragments: 0 } } } };
    const latestA = store.importData('owner-a', newer).import;
    const latestB = store.importData('owner-b', newer).import;
    timestamp = 1_000 + 7 * 24 * 60 * 60 * 1000 + 1;
    store.pruneRecords();
    assert.equal(store.getImport('owner-a', first.id).id, first.id);
    assert.equal(store.getImport('owner-b', second.id).id, second.id);
    timestamp = 1_000 + retention;
    store.pruneRecords();
    assert.equal(store.getImport('owner-a', first.id).id, first.id);
    store.close();
    timestamp = 1_000 + retention + 1;
    store = createStore({ path, now: () => timestamp });
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(database.prepare('SELECT import_id FROM import_edits').all().map((row) => row.import_id), [second.id]);
      assert.equal(database.prepare('SELECT count(*) AS count FROM imports WHERE id = ?').get(first.id).count, 0);
      for (const table of ['reward_balances', 'collected_animations', 'import_settings', 'import_edits']) {
        assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table} WHERE import_id = ?`).get(first.id).count, 0);
      }
      assert.deepEqual(store.getImport('owner-b', second.id), current);
      timestamp += 1;
      assert.equal(store.listImports('owner-a').total, 2);
      assert.deepEqual(database.prepare('SELECT id FROM imports ORDER BY id').all().map((row) => row.id), [separate.id, latestA.id, latestB.id].sort());
      for (const table of ['reward_balances', 'collected_animations', 'import_settings', 'import_edits']) {
        assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table} WHERE import_id = ?`).get(second.id).count, 0);
      }
      assert.equal(store.listImports(actor.id, {}, true).total, 3);
      assert.throws(() => store.getImport('owner-b', second.id), { statusCode: 404 });
      timestamp += 30 * 24 * 60 * 60 * 1000;
      store.pruneRecords();
      assert.deepEqual(store.getImport('owner-a', latestA.id), latestA);
      assert.deepEqual(store.getImport('owner-b', latestB.id), latestB);
      assert.deepEqual(store.getImport('owner-a', separate.id), separate);
    } finally { database.close(); }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('changed edits and syncs preserve the latest record identity while older revision history expires', () => {
  let timestamp = 1_000;
  const store = createStore({ now: () => timestamp });
  const actor = { id: 'administrator', role: 'admin' };
  const retention = 30 * 24 * 60 * 60 * 1000;
  try {
    const original = store.importData('member', sample()).import;
    timestamp += retention;
    const changed = sample().data;
    changed.rewards.LOLLIPOP.whole = 7;
    const edited = store.updateImport(actor, original.id, { revision: 1, data: changed });
    timestamp += retention;
    assert.deepEqual(store.getImport('member', original.id), edited);
    const synced = store.importData('member', sample(), 'Member', { sync: true }).import;
    assert.equal(synced.id, original.id);
    assert.equal(synced.revision, 3);
    timestamp += 1;
    assert.deepEqual(store.getImport('member', original.id).edits.map((edit) => edit.revision), [3]);
    assert.throws(() => store.updateImport(actor, original.id, { revision: 2, data: changed }), { statusCode: 409 });
    timestamp += retention;
    assert.deepEqual(store.getImport('member', original.id), { ...synced, edits: [] });
  } finally { store.close(); }
});

test('cleanup uses the same latest-record tie breaker as device sync', () => {
  let timestamp = 1_000;
  const store = createStore({ now: () => timestamp });
  try {
    const records = [3, 4, 5].map((whole) => {
      const payload = sample();
      payload.data.rewards.LOLLIPOP.whole = whole;
      return store.importData('member', payload).import;
    });
    const latest = records.reduce((a, b) => a.id > b.id ? a : b);
    timestamp += 30 * 24 * 60 * 60 * 1000 + 1;
    store.pruneRecords();
    assert.deepEqual(store.listImports('member').imports.map((record) => record.id), [latest.id]);
    assert.equal(store.importData('member', sample(), 'Member', { sync: true }).import.id, latest.id);
  } finally { store.close(); }
});

test('a failed database write rolls back edited values, revisions, and edit metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssacademy-rollback-'));
  const path = join(directory, 'academy.sqlite');
  const store = createStore({ path });
  const database = new DatabaseSync(path);
  try {
    const original = store.importData('member', { ...sample(), data: { ...sample().data, settings: { show_timer: true } } }).import;
    database.exec("CREATE TRIGGER fail_animation BEFORE INSERT ON collected_animations BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    const changed = sample().data;
    changed.settings = { show_timer: false };
    changed.rewards.LOLLIPOP.whole = 9;
    assert.throws(() => store.updateImport({ id: 'administrator', role: 'admin' }, original.id, { revision: 1, data: changed }), /fixture failure/);
    assert.deepEqual(store.getImport('member', original.id), original);
    assert.throws(() => store.importData('member', { ...sample(), data: changed }, 'Member', { sync: true }), /fixture failure/);
    assert.deepEqual(store.getImport('member', original.id), original);
    assert.throws(() => store.importData('member', { ...sample(), source: 'Failed import' }), /fixture failure/);
    assert.equal(store.listImports('member').total, 1);
    for (const table of ['import_revisions', 'revision_rewards', 'revision_animations', 'revision_settings']) {
      assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
    }
  } finally { database.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});