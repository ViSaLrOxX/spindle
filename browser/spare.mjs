export function createSpare({ open, idleMs = 30000, schedule = setTimeout, unschedule = clearTimeout }) {
  let slot;
  let closed = false;
  const closing = new Set();

  function dispose(entry) {
    if (!entry) return;
    unschedule(entry.expiry);
    const pending = entry.value.then(blank => blank?.context.close()).catch(() => {}).finally(() => closing.delete(pending));
    closing.add(pending);
    return pending;
  }

  function park(engine, width, height) {
    if (closed || !engine.isConnected()) return;
    if (slot) void dispose(slot);
    const value = Promise.all(closing)
      .then(() => closed || !engine.isConnected() ? undefined : open(engine, width, height))
      .catch(() => undefined);
    const entry = { engine, width, height, value };
    entry.expiry = schedule(() => {
      if (slot !== entry) return;
      slot = undefined;
      void dispose(entry);
    }, idleMs);
    entry.expiry.unref?.();
    slot = entry;
  }

  async function take(engine, width, height) {
    const previous = slot;
    slot = undefined;
    if (previous?.engine === engine && previous.width === width && previous.height === height) {
      unschedule(previous.expiry);
      const blank = await previous.value;
      if (blank && !blank.crashed && !blank.page.isClosed()) return blank;
      await blank?.context.close().catch(() => {});
    } else if (previous) {
      await dispose(previous);
    }
    await Promise.all(closing);
    if (closed) throw new Error('renderer is shutting down');
    return open(engine, width, height);
  }

  async function clear() {
    closed = true;
    const entry = slot;
    slot = undefined;
    void dispose(entry);
    await Promise.all(closing);
  }

  return { park, take, clear };
}
