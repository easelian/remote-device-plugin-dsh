import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Config, apply } from '../index.js';

const args = { device_id: 'alpha', root: 'work', path: '.', paths: ['a'] };
const signal = new AbortController().signal;

function harness(config = {}) {
  const entries = new Map();
  const events = new Map();
  const cleanup = [];
  const scope = {
    tools: {
      registered: (name) => entries.get(name),
      get: (name) => entries.get(name),
      setRoot() {},
      execute: () => assert.fail('discovery must not add another tool call'),
    },
    on: (name, fn) => events.set(name, fn),
    effect: (setup) => cleanup.push(setup()),
    get: () => undefined,
    inject([service], fn) {
      if (service === 'tools') {
        fn(scope);
      }
    },
  };
  const register = (raw, props = {}, server = config.serverName ?? 'remote-device-hub') => {
    const name = `mcp__${server}__${raw}`;
    const tool = { name, execute: async () => raw, ...props };
    entries.set(name, tool);
    events.get('tools/change')?.();
    return tool;
  };
  return {
    register,
    install: () => apply(scope, config),
    dispose: () => cleanup.reverse().forEach((fn) => fn()),
  };
}

test('discovery keeps the server schema and never dispatches a hidden detail query', async () => {
  const h = harness();
  h.register('device_info');
  const execute = async (input) => input;
  const register = (properties) => {
    const parameters = { type: 'object', properties };
    const list = h.register('list_devices', { parameters, execute, description: 'List' });
    return { list, parameters };
  };
  const legacy = register({});
  h.install();
  assert.equal(legacy.list.parameters, legacy.parameters);
  assert.deepEqual(legacy.list.parameters.properties, {});
  assert.equal(legacy.list.execute, execute);
  const current = register({});
  assert.equal(current.list.parameters, current.parameters);
  assert.deepEqual(current.list.parameters.properties, {});
  assert.equal(current.list.execute, execute);
  assert.deepEqual(await current.list.execute({}), {});
  h.dispose();
});

test('only independent device and filesystem reads in this namespace are parallel', () => {
  const h = harness({ serverName: 'lab', permissionMode: 'allow-all' });
  const before = h.register('device_info');
  h.install();
  assert.equal(before.isConcurrencySafe({ device_id: 'alpha' }), true);
  for (const raw of [
    'list_directory',
    'file_info',
    'read_file',
    'read_file_chunk',
    'read_multiple_files',
  ]) {
    const tool = h.register(raw);
    assert.equal(tool.isConcurrencySafe(args), true);
    for (const invalid of [null, [], {}, 'bad', { root: 'work' }, { device_id: 'alpha' }]) {
      assert.equal(tool.isConcurrencySafe(invalid), false);
    }
  }
  assert.equal(
    h.register('list_directory').isConcurrencySafe({ device_id: 'alpha', root: 'work' }),
    true,
  );
  assert.equal(h.register('read_multiple_files').isConcurrencySafe({ ...args, paths: [] }), false);
  for (const raw of [
    'read_process',
    'browser_read',
    'get_search_results',
    'list_calls',
    'start_search',
    'write_file',
    'make_directory',
    'future_read',
  ]) {
    assert.equal(h.register(raw).isConcurrencySafe, undefined);
  }
  assert.equal(h.register('read_file', {}, 'other').isConcurrencySafe, undefined);
  h.dispose();
});

test('configuration supports reverting to serial and keeps always-ask exclusive', () => {
  assert.equal(Config({}).maxParallelReads, 16);
  assert.equal(Config({}).maxParallelReadsPerDevice, 8);
  assert.equal(Config({ maxParallelReadsPerDevice: 1 }).maxParallelReadsPerDevice, 1);
  for (const n of [0, 1.5, 9]) {
    assert.throws(() => Config({ maxParallelReadsPerDevice: n }));
  }
  for (const n of [0, 1.5, 17]) {
    assert.throws(() => Config({ maxParallelReads: n }));
  }
  const h = harness({ maxParallelReads: 1 });
  h.install();
  assert.equal(h.register('list_directory').isConcurrencySafe, undefined);
  let mode = 'always-ask';
  const live = harness({ permissionMode: { get: () => mode } });
  live.install();
  const tool = live.register('read_file');
  assert.equal(tool.isConcurrencySafe(args), false);
  mode = 'read-only';
  assert.equal(tool.isConcurrencySafe(args), true);
  live.dispose();
});

test('shared slots bound mixed reads, preserve results, and release after errors', async () => {
  const h = harness();
  h.install();
  let peak = 0;
  let live = 0;
  const started = [];
  const execute = async ({ i }) => {
    started.push(i);
    peak = Math.max(peak, ++live);
    await tick();
    live--;
    if (i === 2) {
      throw Error('failed read');
    }
    return i;
  };
  const a = h.register('read_file', { execute });
  const b = h.register('file_info', { execute });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).execute({ ...args, i }, { signal })),
  );
  assert.equal(peak, 8);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(
    results.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.message)),
    [0, 1, 'failed read', 3, 4, 5, 6, 7, 8, 9],
  );
  h.dispose();
});

test('cancellation and unload discard queued reads without dispatch', async () => {
  const h = harness({ maxParallelReads: 2 });
  h.install();
  const held = Promise.withResolvers();
  const calls = [];
  const tool = h.register('list_directory', {
    execute: async ({ i }) => {
      calls.push(i);
      return held.promise;
    },
  });
  const call = (i, s = signal) => tool.execute({ ...args, i }, { signal: s });
  const controller = new AbortController();
  const running = [call(1), call(2)];
  const cancel = assert.rejects(call(3, controller.signal), { name: 'AbortError' });
  const unload = assert.rejects(call(4), { name: 'AbortError' });
  controller.abort();
  await cancel;
  h.dispose();
  await unload;
  held.resolve('done');
  assert.deepEqual(await Promise.all(running), ['done', 'done']);
  assert.deepEqual(calls, [1, 2]);
});

test('re-sync and unload restore only the definitions owned by this instance', () => {
  const h = harness();
  h.install();
  const execute = async () => 1;
  const first = h.register('read_file', { execute });
  const second = h.register('read_file', { execute });
  assert.equal(first.execute, execute);
  assert.equal(first.isConcurrencySafe, undefined);
  assert.notEqual(second.execute, execute);
  const existing = () => false;
  const other = h.register('file_info', { execute, isConcurrencySafe: existing });
  assert.equal(other.execute, execute);
  assert.equal(other.isConcurrencySafe, existing);
  h.dispose();
  assert.equal(second.execute, execute);
  assert.equal(second.isConcurrencySafe, undefined);
});

function blockedReads(config) {
  const h = harness(config);
  h.install();
  const starts = [];
  const holds = new Map();
  const execute = ({ path }) => {
    starts.push(path);
    const hold = Promise.withResolvers();
    holds.set(path, hold);
    return hold.promise;
  };
  const read = h.register('read_file', { execute });
  const info = h.register('file_info', { execute });
  const jobs = [];
  const submit = (device, n, s = signal) => {
    const path = device + n;
    const job = (n % 2 ? read : info).execute({ ...args, device_id: device, path }, { signal: s });
    jobs.push(job);
    return job;
  };
  const release = (path) => holds.get(path).resolve(path);
  const finish = async () => {
    const done = Promise.allSettled(jobs);
    for (let i = 0; i <= jobs.length; i++) {
      await tick();
      for (const path of holds.keys()) {
        release(path);
      }
    }
    h.dispose();
    return done;
  };
  return { starts, submit, release, finish };
}

test('the default pool bounds three devices and skips a saturated device FIFO', async () => {
  const q = blockedReads({});
  for (let i = 0; i < 12; i++) {
    q.submit('a', i);
  }
  for (let i = 0; i < 8; i++) {
    q.submit('b', i);
  }
  q.submit('c', 0);
  await tick();
  assert.deepEqual(q.starts, [
    'a0',
    'a1',
    'a2',
    'a3',
    'a4',
    'a5',
    'a6',
    'a7',
    'b0',
    'b1',
    'b2',
    'b3',
    'b4',
    'b5',
    'b6',
    'b7',
  ]);
  q.release('b2');
  await tick();
  assert.equal(q.starts[16], 'c0');
  q.release('a3');
  await tick();
  assert.equal(q.starts[17], 'a8');
  const results = await q.finish();
  assert(results.every((r) => r.status === 'fulfilled'));
  assert.deepEqual(q.starts.slice(18), ['a9', 'a10', 'a11']);
});

test('ready device queues rotate while preserving FIFO per device', async () => {
  const q = blockedReads({ maxParallelReads: 2, maxParallelReadsPerDevice: 2 });
  for (const name of ['a', 'b', 'c']) {
    for (let i = 0; i < 4; i++) {
      q.submit(name, i);
    }
  }
  await tick();
  assert.deepEqual(q.starts, ['a0', 'a1']);
  for (const path of ['a0', 'a1', 'a2', 'b0']) {
    q.release(path);
    await tick();
  }
  assert.deepEqual(q.starts, ['a0', 'a1', 'a2', 'b0', 'c0', 'a3']);
  await q.finish();
  for (const d of ['a', 'b', 'c']) {
    assert.deepEqual(
      q.starts.filter((key) => key.startsWith(d)),
      [0, 1, 2, 3].map((i) => d + i),
    );
  }
});

test('cancelling a queued call leaves the next read runnable and other devices independent', async () => {
  const q = blockedReads({ maxParallelReads: 4, maxParallelReadsPerDevice: 1 });
  const cancel = new AbortController();
  q.submit('a', 0);
  const cancelled = assert.rejects(q.submit('a', 1, cancel.signal), { name: 'AbortError' });
  q.submit('a', 2);
  q.submit('b', 0);
  cancel.abort();
  await cancelled;
  assert.deepEqual(q.starts, ['a0', 'b0']);
  q.release('a0');
  await tick();
  assert.deepEqual(q.starts, ['a0', 'b0', 'a2']);
  await q.finish();
});

test('an abort after reservation and a synchronous throw both return capacity', async () => {
  const h = harness({ maxParallelReads: 2, maxParallelReadsPerDevice: 1 });
  h.install();
  const calls = [];
  const tool = h.register('read_file', {
    execute({ path }) {
      calls.push(path);
      if (path === 'bad') {
        throw Error('failed');
      }
      return Promise.resolve(path);
    },
  });
  const call = (path, s = signal) => tool.execute({ ...args, path }, { signal: s });
  const c = new AbortController();
  const reserved = assert.rejects(call('reserved', c.signal), { name: 'AbortError' });
  const failed = assert.rejects(call('bad'), /failed/);
  const ok = call('ok');
  c.abort();
  await Promise.all([reserved, failed, ok]);
  assert.deepEqual(calls, ['bad', 'ok']);
  h.dispose();
});
