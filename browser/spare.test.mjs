import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpare } from './spare.mjs';

function fixture() {
  let clock = 0, made = 0;
  const alive = new Set(), timers = new Map();
  const original = { isConnected: () => true };
  const open = async (engine, width, height) => {
    const id = ++made;
    alive.add(id);
    return { id, engine, width, height, context: { close: async () => alive.delete(id) }, page: { isClosed: () => !alive.has(id) } };
  };
  const spare = createSpare({ open, schedule: (run, delay) => { const token = {}; timers.set(token, { run, at: clock + delay }); return token; }, unschedule: token => timers.delete(token) });
  const advance = async ms => {
    clock += ms;
    for (const [token, { run, at }] of timers) if (at <= clock) { timers.delete(token); run(); }
    await new Promise(setImmediate);
  };
  return { spare, original, alive, advance };
}

test('an unused blank expires at 30 seconds and cannot be adopted', async () => {
  const { spare, original, alive, advance } = fixture();
  spare.park(original, 1280, 800);
  await advance(29999);
  assert.deepEqual([...alive], [1]);
  await advance(1);
  assert.equal(alive.size, 0);
  const next = await spare.take(original, 1280, 800);
  assert.equal(next.id, 2);
  await next.context.close();
});

test('a taken page is never returned twice or closed by the spare timer', async () => {
  const { spare, original, alive, advance } = fixture();
  spare.park(original, 1280, 800);
  const one = await spare.take(original, 1280, 800);
  const two = await spare.take(original, 1280, 800);
  assert.equal(one.id, 1);
  assert.equal(two.id, 2);
  await advance(30000);
  assert.deepEqual([...alive], [1, 2]);
  await Promise.all([one.context.close(), two.context.close()]);
});

test('a replacement, incompatible browser or shutdown disposes unused contexts', async () => {
  const { spare, original, alive, advance } = fixture();
  spare.park(original, 1280, 800);
  spare.park(original, 1280, 800);
  await advance(1);
  assert.equal(alive.size, 1);
  const other = { isConnected: () => true };
  const taken = await spare.take(other, 1280, 800);
  assert.equal(taken.engine, other);
  await taken.context.close();
  spare.park(other, 1280, 800);
  await spare.clear();
  assert.equal(alive.size, 0);
  await advance(30000);
  assert.equal(alive.size, 0);
});


test('clear waits for disposal already started by an expiration', async () => {
  let atExpiry, finishOpen, finishClose;
  const opened = new Promise(resolve => { finishOpen = resolve; });
  const closed = new Promise(resolve => { finishClose = resolve; });
  const engine = { isConnected: () => true };
  const cache = createSpare({ open: () => opened, schedule: run => { atExpiry = run; return {}; }, unschedule() {} });
  cache.park(engine, 1280, 800);
  await new Promise(setImmediate);
  atExpiry();
  let cleared = false;
  const shutdown = cache.clear().then(() => { cleared = true; });
  await new Promise(setImmediate);
  assert.equal(cleared, false);
  finishOpen({ context: { close: () => closed }, page: { isClosed: () => false } });
  await new Promise(setImmediate);
  assert.equal(cleared, false);
  finishClose();
  await shutdown;
  assert.equal(cleared, true);
  await assert.rejects(cache.take(engine, 1280, 800), /shutting down/);
});


test('a crashed parked page is closed before it can be used', async () => {
  let made = 0;
  let disposed = false;
  const engine = { isConnected: () => true };
  const cache = createSpare({ open: async () => ({ id: ++made, crashed: made === 1, context: { close: async () => { disposed = true; } }, page: { isClosed: () => false } }) });
  cache.park(engine, 1280, 800);
  const next = await cache.take(engine, 1280, 800);
  assert.equal(next.id, 2);
  assert.equal(disposed, true);
  await cache.clear();
});
