const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate } = require('node:timers/promises');
const { activate } = require('../main.cjs');

async function workspaceFixture(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dataDirectory = mkdtempSync(join(tmpdir(), 'wangcai-cwd-'));
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  const config = join(dataDirectory, 'config.json');
  const workspaces = [
    { id: 'front', machineId: 'local', sessionId: 'shell', cwd: '/one/project', name: 'project' },
    { id: 'back', machineId: 'local', sessionId: 'other', cwd: '/other', name: 'other' },
  ];
  writeFileSync(config, JSON.stringify({ workspaces }));
  const directories = new Map(workspaces.map(workspace => [workspace.sessionId, workspace.cwd]));
  const sessions = workspaces.map(workspace => ({ id: workspace.sessionId, exit_code: null }));
  const state = { status: 'connected', generation: 1, sessions };
  const listeners = new Set();
  const node = {
    state,
    onState(update) {
      listeners.add(update);
      update(state);
      return () => listeners.delete(update);
    },
    disconnect() {},
    pty: { list: async () => sessions, cwd: async id => directories.get(id), close: async () => {} },
    fs: { stat: async () => ({ isDirectory: true }) },
    subprocess: { exec: async () => ({ code: 0, stdout: Buffer.from('/home/user') }) },
  };
  const handlers = new Map();
  const events = [];
  const stop = await activate({
    host: { dataDirectory, config: { machines: [], images: { maxCount: 1 }, codex: { enabled: false } } },
    connect: async () => node,
    ui: { publish() {}, handle: (topic, handler) => { handlers.set(topic, handler); return () => handlers.delete(topic); } },
    global: {
      subscribe: () => () => {},
      publish: async (topic, value) => {
        if (topic === 'workspace:active') events.push([topic, value?.workspaceId]);
        if (topic === 'workspace:cwd') events.push([topic, value]);
      },
    },
    window: { subscribe: () => () => {}, publish: async () => {} },
    log: { info() {}, warn() {}, error() {}, file: () => ({ info() {}, warn() {}, error() {} }) },
    notify: { info() {}, warn() {}, error() {} },
  });
  t.after(stop);
  const select = (id = 'front') => handlers.get('workspace-select')({ id });
  await select();
  events.length = 0;
  return {
    directories, events, node, select, sessions,
    emit: () => { for (const update of listeners) update({ ...state }); },
    cwd: () => handlers.get('cwd')({ workspaceId: 'front' }),
    saved: () => JSON.parse(readFileSync(config, 'utf8')).workspaces,
    poll: async () => { t.mock.timers.tick(1000); await setImmediate(); },
  };
}

test('a machine reconnect announces the workspace in front again', async t => {
  const { emit, events, node } = await workspaceFixture(t);
  node.state.status = 'connecting';
  emit();
  await setImmediate();
  assert.deepEqual(events, []);

  node.state.status = 'connected';
  node.state.generation = 2;
  emit();
  await setImmediate();
  assert.deepEqual(events, [['workspace:active', 'front']]);

  emit();
  await setImmediate();
  assert.deepEqual(events, [['workspace:active', 'front']], 'the same generation is still deduplicated');
});

test('a live directory read between polls still receives a refresh after the shell changes back', async t => {
  const { cwd, directories, events, poll } = await workspaceFixture(t);
  directories.set('shell', '/two/project');
  assert.equal(await cwd(), '/two/project');
  directories.set('shell', '/one/project');
  assert.equal(await cwd(), '/one/project');
  await poll();
  assert.deepEqual(events, [['workspace:cwd', 'front']]);
  await poll();
  assert.deepEqual(events, [['workspace:cwd', 'front']], 'an unchanged directory needs no further refresh');
});

test('directory polling only notifies about the workspace in front', async t => {
  const { directories, events, poll, saved } = await workspaceFixture(t);
  directories.set('other', '/somewhere/else');
  await poll();
  assert.equal(saved()[1].cwd, '/somewhere/else');
  assert.deepEqual(events, []);

  directories.set('shell', '/two/project');
  await poll();
  directories.set('shell', '/two/new-name');
  await poll();
  assert.deepEqual(events, [['workspace:cwd', 'front'], ['workspace:active', 'front']]);
});

test('a live lookup can invalidate the announced workspace while another selection is pending', async t => {
  const { cwd, directories, events, node, poll, select, sessions } = await workspaceFixture(t);
  const directoryRead = Promise.withResolvers();
  const creating = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  node.pty.cwd = () => directoryRead.promise;
  node.pty.create = () => { creating.resolve(); return replacement.promise; };

  const reading = cwd();
  sessions[1].exit_code = 0;
  const selecting = select('back');
  await creating.promise;
  directoryRead.resolve('/two/project');
  assert.equal(await reading, '/two/project');
  assert.deepEqual(events, [], 'the editor still follows the last announced selection');

  node.pty.cwd = async id => directories.get(id);
  await select();
  const newSession = { id: 'new', exit_code: null };
  sessions.push(newSession);
  directories.set('new', '/other');
  replacement.resolve(newSession);
  await selecting;
  await poll();
  assert.deepEqual(events, [['workspace:cwd', 'front']]);
});

test('a directory returned as the terminal is replaced cannot be saved under the new session', async t => {
  const { node, poll, saved, select, sessions } = await workspaceFixture(t);
  const directoryRead = Promise.withResolvers();
  const creating = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  node.pty.cwd = id => id === 'shell' ? directoryRead.promise : Promise.resolve('/other');
  node.pty.create = () => { creating.resolve(); return replacement.promise; };

  await poll();
  sessions[0].exit_code = 0;
  const reopening = select();
  await creating.promise;
  const newSession = { id: 'new', exit_code: null };
  sessions.push(newSession);
  directoryRead.resolve('/stale');
  // Complete the replacement after the old read is queued for the poll and before it is applied.
  await Promise.resolve();
  await Promise.resolve();
  replacement.resolve(newSession);
  await reopening;
  await setImmediate();
  assert.equal(saved()[0].sessionId, 'new');
  assert.equal(saved()[0].cwd, '/one/project');
  assert.equal(saved()[0].name, 'project');
});

for (const connection of [{ status: 'connecting', generation: 1 }, { status: 'connected', generation: 2 }]) {
  test(`a directory sample cannot rename a terminal when its node is ${connection.status} in generation ${connection.generation}`, async t => {
    const { directories, node, poll, saved } = await workspaceFixture(t);
    const homeRead = Promise.withResolvers();
    node.subprocess.exec = () => homeRead.promise;
    directories.set('shell', '/observed-before-disconnect');
    await poll();
    Object.assign(node.state, connection);
    homeRead.reject(new Error('disconnected'));
    await setImmediate();
    assert.equal(saved()[0].cwd, '/observed-before-disconnect', 'the directory was observed while the terminal was still connected');
    assert.equal(saved()[0].name, 'project');
  });
}
