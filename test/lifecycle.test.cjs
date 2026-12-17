const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { activate } = require('../main.cjs');

async function provider(test) {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'wangcai-terminal-agent-lifecycle-'));
  const configPath = join(dataDirectory, 'config.json');
  writeFileSync(configPath, JSON.stringify({ workspaces: [{ id: 'first', machineId: 'local' }] }));
  const handlers = new Map();
  const events = [];
  const watchers = new Set();
  const sessions = new Map();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let connected = 0;
  let disconnected = 0;
  let nextId = 0;
  const node = {
    state: { status: 'connected', sessions: [], generation: 1 },
    onState(callback) {
      watchers.add(callback);
      callback(this.state);
      return () => watchers.delete(callback);
    },
    disconnect: () => { disconnected++; },
    pty: {
      create: async () => {
        const id = String(++nextId);
        entered.resolve();
        await resume.promise;
        const session = { id, exit_code: null };
        sessions.set(id, session);
        return session;
      },
      list: async () => [...sessions.values()],
      close: async (id) => { sessions.delete(id); },
    },
  };
  const deactivate = await activate({
    host: { dataDirectory, config: { machines: [], images: { maxCount: 1 }, codex: { enabled: false } } },
    connect: async () => { connected++; return node; },
    ui: {
      handle: (name, handler) => { handlers.set(name, handler); return () => handlers.delete(name); },
      publish: (topic, value) => { events.push({ topic, value }); },
    },
    global: { subscribe: () => () => {}, publish: async () => {} },
    window: { subscribe: () => () => {}, publish: async () => {} },
    notify: { warn() {} },
  });
  test.after(async () => { await deactivate(); rmSync(dataDirectory, { recursive: true, force: true }); });
  return {
    call: (method, args) => handlers.get(method)(args),
    stored: () => JSON.parse(readFileSync(configPath, 'utf8')),
    connections: () => ({ connected, disconnected }),
    opening: entered.promise,
    resume: resume.resolve,
    deactivate,
    reconnect: () => { for (const callback of watchers) callback({ ...node.state, status: 'connecting' }); },
    sessions,
    events,
  };
}

test('selecting a workspace again while its shell is opening shares the pending shell', { timeout: 10000 }, async (test) => {
  const app = await provider(test);
  const first = app.call('workspace-select', { id: 'first' });
  await app.opening;
  const second = app.call('workspace-select', { id: 'first' });
  await new Promise((resolve) => setImmediate(resolve));
  app.resume();
  await Promise.all([first, second]);
  assert.deepEqual([...app.sessions.keys()], [app.stored().workspaces[0].sessionId]);
  assert.deepEqual(app.connections(), { connected: 1, disconnected: 0 });
});

test('closing a workspace while its shell is opening cleans up the late shell', { timeout: 10000 }, async (test) => {
  const app = await provider(test);
  const restoring = app.call('workspace-select', { id: 'first' });
  await app.opening;
  await app.call('workspace-close', { id: 'first' });
  app.resume();
  await restoring;
  assert.equal(app.sessions.size, 0);
  assert.deepEqual(app.stored().workspaces, []);
});

test('deactivating releases the connection and its listener while the shell stays available', async (test) => {
  const app = await provider(test);
  app.resume();
  await app.call('workspace-select', { id: 'first' });
  await app.deactivate();
  const reports = app.events.length;
  app.reconnect();
  assert.equal(app.events.length, reports);
  assert.deepEqual(app.connections(), { connected: 1, disconnected: 1 });
  assert.deepEqual([...app.sessions.keys()], [app.stored().workspaces[0].sessionId]);
});

test('deactivating during startup leaves no unclaimed shell and keeps the saved workspace intact', { timeout: 10000 }, async (test) => {
  const app = await provider(test);
  const original = app.stored();
  const restore = app.call('workspace-select', { id: 'first' });
  await app.opening;
  const stopped = app.deactivate();
  app.resume();
  await Promise.all([restore, stopped]);
  assert.deepEqual(app.stored(), original);
  assert.equal(app.sessions.size, 0);
  assert.deepEqual(app.connections(), { connected: 1, disconnected: 1 });
});
