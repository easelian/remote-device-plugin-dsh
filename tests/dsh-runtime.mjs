// Run with the Desktop Electron binary in Node mode. All MCP responses are local fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as bundle from '../index.js';

const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve;
const load = (file) => import(pathToFileURL(file).href);
const { Context } = await load(resolve('@deepseek-ai/cordis'));
const { ToolsService } = await load(resolve('@deepseek-ai/dsh-tools'));
const { NativeToolRegistry, ToolExecutionPipeline, executeToolBatch } = await load(
  join(dirname(resolve('@deepseek-ai/dsh-tools')), 'pipeline.js'),
);
const { createMcpToolDefinition } = await load(resolve('@deepseek-ai/dsh-mcp-client'));

async function waitFor(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) {
      return;
    }
    await delay(10);
  }
  assert.fail('Timed out waiting for the DSH registry');
}

const ctx = new Context();
ctx.provide('systemPrompt', { tools: () => {} });
const service = ctx.plugin(ToolsService);
await waitFor(() => ctx.tools?.registered);
const root = ctx.tools.setRoot(new NativeToolRegistry());
const pipeline = new ToolExecutionPipeline(ctx, ctx.tools);
const prefix = 'mcp__remote-device-hub__';
const read = 'read_file';
const dir = 'list_directory';
const write = 'write_file';
const events = [];
let live = 0;
let peak = 0;
let cancelBatch;
const inFlight = new Map();
const highWater = new Map();
const disposers = [];
function register(rawName) {
  const tool = createMcpToolDefinition(ctx, {
    name: prefix + rawName,
    rawName,
    description: 'Local fixture',
    inputSchema: { type: 'object' },
    async call({ path, device_id: device }) {
      const count = (inFlight.get(device) ?? 0) + 1;
      inFlight.set(device, count);
      highWater.set(device, Math.max(count, highWater.get(device) ?? 0));
      events.push('start:' + path);
      peak = Math.max(peak, ++live);
      if (live === 8 && cancelBatch) {
        queueMicrotask(() => cancelBatch.abort());
      }
      await delay(path === '0' ? 30 : 5);
      events.push('end:' + path);
      live--;
      inFlight.set(device, inFlight.get(device) - 1);
      return { content: [{ type: 'text', text: path }], isError: path === 'fail' };
    },
  });
  disposers.push(ctx.tools.register(tool));
  return tool;
}
const first = register(read);
register(write);
const plugin = ctx.plugin(bundle, {});
await waitFor(() => first.isConcurrencySafe);
register(dir);
await waitFor(() => ctx.tools.get(prefix + dir).isConcurrencySafe);
async function batch(tools, limit = 8, signal = AbortSignal.timeout(3000)) {
  peak = 0;
  events.length = 0;
  highWater.clear();
  const calls = tools.map(([tool, path, device = 'alpha'], i) => ({
    type: 'toolCall',
    id: String(i),
    name: prefix + tool,
    arguments: JSON.stringify({ device_id: device, root: 'work', path }),
  }));
  const out = await executeToolBatch({ calls, signal, maxParallelToolCalls: limit }, pipeline);
  assert.deepEqual(
    out.results.map((r) => r.callId),
    calls.map((c) => c.id),
  );
  return out.results.map((r) => r.result);
}

try {
  const result = await batch([
    [read, '0'],
    [dir, '1'],
    [write, '2'],
    [read, '3'],
    [dir, '4'],
  ]);
  assert.deepEqual(
    result.map((r) => r.content[0].text),
    ['0', '1', '2', '3', '4'],
  );
  assert.equal(peak, 2);
  assert(events.indexOf('end:1') < events.indexOf('end:0'));
  assert(events.indexOf('end:0') < events.indexOf('start:2'));
  assert(events.indexOf('end:2') < events.indexOf('start:3'));
  assert(events.indexOf('end:2') < events.indexOf('start:4'));

  const many = Array.from({ length: 10 }, (_, i) => [i % 2 ? dir : read, String(i)]);
  const failures = await batch([[dir, 'fail'], ...many]);
  assert.equal(peak, 8);
  assert.equal(failures[0].isError, true);
  assert(failures.slice(1).every((r) => !r.isError));
  assert.equal(events.length, 22);
  await batch(many, 2);
  assert.equal(peak, 2);

  const oneDevice = Array.from({ length: 16 }, (_, i) => [dir, String(i)]);
  await batch(oneDevice, 24);
  assert.equal(peak, 8);
  const spread = Array.from({ length: 24 }, (_, i) => [
    i % 2 ? read : dir,
    String(i),
    ['a', 'b', 'c'][Math.floor(i / 8)],
  ]);
  const mixed = await batch(spread, 24);
  assert(mixed.every((r) => !r.isError));
  assert.equal(peak, 16);
  assert.deepEqual([...highWater.values()], [8, 8, 8]);
  await batch(spread, 10);
  assert.equal(peak, 10);
  assert([...highWater.values()].every((v) => v <= 8));
  const skew = Array.from({ length: 16 }, (_, i) => [dir, String(i), i < 12 ? 'a' : 'b']);
  await batch(skew, 16);
  assert.equal(peak, 12);
  assert.deepEqual([...highWater.values()], [8, 4]);
  assert(events.indexOf('start:12') < events.indexOf('start:8'));

  cancelBatch = new AbortController();
  await batch(oneDevice, 16, cancelBatch.signal);
  assert(cancelBatch.signal.aborted);
  assert.equal(events.filter((e) => e.startsWith('start:')).length, 8);
  await waitFor(() => live === 0);

  await plugin.dispose();
  assert.equal(first.isConcurrencySafe, undefined);
  await batch(many.slice(0, 3));
  assert.equal(peak, 1);
  console.log(
    'PASS: ordered results, write barriers, 16 global and 8 per device, skewed queues, isolated failure, lower host cap, queued cancellation, unload',
  );
} finally {
  for (const dispose of disposers.reverse()) {
    dispose();
  }
  root();
  await service.dispose();
}
