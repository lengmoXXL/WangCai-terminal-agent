const { test } = require('node:test');
const assert = require('node:assert/strict');

const machine = { id: 'local', name: '本机' };

function register(options = {}) {
  const handlers = new Map();
  const published = [];
  const node = {
    fs: {
      stat: async (path) => (options.files?.[path] ?? (options.missing?.includes(path) ? null : { isDirectory: false })),
      readDirectory: async () => [],
    },
  };
  const context = {
    ui: {
      handle(name, handler) {
        handlers.set(name, handler);
        return () => handlers.delete(name);
      },
    },
    window: {
      publish: async (topic, data) => { published.push({ topic, data }); },
    },
  };
  const { registerFilePaths } = require('../file-links/paths.ts');
  registerFilePaths(context, () => ({ machine, node, workspaceId: 'workspace' }), async () => '/home/user/project');
  return {
    click: (path, line, column) => handlers.get('click')({ sessionId: 'session', location: { path, line, column } }),
    published,
  };
}

async function nextClick(path, line, column, options) {
  const app = register(options);
  await app.click(path, line, column);
  assert.equal(app.published.length, 1);
  const [{ topic, data }] = app.published;
  assert.equal(topic, 'onclick');
  return data;
}

test('any scheme URI is published with its scheme as the type', async () => {
  for (const [uri, type] of [
    ['cgi://scripts/gen.sh?abc=def&x=1#ignored', 'cgi'],
    ['exec://git%20status', 'exec'],
    ['custom+v1://anything/at-all', 'custom+v1'],
    ['https://example.com/a?b=c', 'https'],
    ['file:///tmp/from.ts?line=2', 'file'],
  ]) {
    assert.deepEqual(await nextClick(uri), {
      type,
      uri,
      machine,
      workspaceId: 'workspace',
      cwd: '/home/user/project',
    });
  }
});

test('a path click is normalized to a file URI with its line and column', async () => {
  assert.deepEqual(await nextClick('src/my file.ts', 12, 3), {
    type: 'file',
    uri: 'file:///home/user/project/src/my%20file.ts?line=12&column=3',
    machine,
    workspaceId: 'workspace',
    cwd: '/home/user/project',
  });
});

test('a path that does not exist publishes no click', async () => {
  const app = register({ missing: ['/home/user/project/missing.ts'] });
  await app.click('missing.ts');
  assert.deepEqual(app.published, []);
});
