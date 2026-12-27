const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { until, terminalShows } = require('@lengmoxxl/wangcai-testkit');
const { withHome, watchErrors, ACTIVE_TERMINAL, createWorkspace, lists, openWorkspaceMenu, openWorkspaces, rows, run, tabs } = require('./terminal-agent-ui.cjs');

// What the pty behind the pane in front is sized at, as its own shell reports it: rows, then columns. The answer
// carries a mark of its own and is waited for as the numbers it holds, since the line typed to ask for it is
// echoed with the mark in it before the answer is printed.
const ptySize = async (page) => {
  const mark = `SIZE_${randomUUID().slice(0, 8)}`;
  await run(page, `printf '${mark} %s\\n' "$(stty size)"`);
  await terminalShows(page, new RegExp(`${mark} \\d+ \\d+`));
  const row = (await rows(page)).findLast((text) => text.includes(mark));
  return row.slice(row.indexOf(mark) + mark.length).trim().split(' ').map(Number);
};

test('a terminal torn off into a window of its own is sized as the window that shows it, and again when that window closes', { timeout: 180000 }, () => withHome('wangcai-detach', lists, async ({ open }) => {
  const { desktop, page } = await open();
  await createWorkspace(page);
  // The main window is made a size the torn-off window, 980 by 720, is not, so the two never agree by accident.
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900));
  const [{ id }] = await openWorkspaces(page);
  const main = await ptySize(page);

  const [torn] = await Promise.all([
    desktop.waitForEvent('window'),
    page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), id),
  ]);
  await torn.locator(ACTIVE_TERMINAL).waitFor();
  const own = await ptySize(torn);
  assert.notDeepEqual(own, main, 'the torn-off window shows the terminal at its own size');

  await page.evaluate((workspaceId) => window.wangcai.call('window-close', { workspaceId }), id);
  await until(async () => desktop.windows().length === 1);
  // The workspace is in front again in the window it was torn from.
  await until(async () => await page.locator(ACTIVE_TERMINAL).count() === 1, { act: () => tabs(page).first().click() });
  const back = await ptySize(page);
  assert.deepEqual(back, main, 'the program is sized as the window that shows it again');
  assert.equal(back[0], (await rows(page)).length, 'and its rows are the rows the pane draws');
}));

test('a detached workspace keeps no terminal pane or connection in the main window', { timeout: 180000 }, () => withHome('wangcai-detach-unmount', lists, async ({ open }) => {
  const { desktop, page, close } = await open();
  const sockets = [];
  page.on('websocket', (socket) => {
    const entry = { closed: false };
    socket.on('close', () => { entry.closed = true; });
    sockets.push(entry);
  });
  try {
    await createWorkspace(page);
    await createWorkspace(page);
    await until(async () => (await openWorkspaces(page)).length === 2);
    await until(async () => (await page.locator('.terminal-pane').count()) === 2);
    await until(() => sockets.length === 2);
    const [first, second] = await openWorkspaces(page);
    assert.equal(await page.locator('.terminal-pane.active').count(), 1);
    const keptPane = await page.locator('.terminal-pane.active').elementHandle();

    // Detaching a workspace behind the front leaves the main window on the other workspace and closes its pane's socket.
    const detachedOpened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), first.id);
    const detached = await detachedOpened;
    await detached.locator(ACTIVE_TERMINAL).waitFor();
    await until(async () => (await page.locator('.terminal-pane').count()) === 1);
    await until(() => sockets.filter((socket) => socket.closed).length === 1);
    assert.equal(sockets.filter((socket) => !socket.closed).length, 1, 'only the detached workspace connection closes');
    assert.ok(await keptPane.evaluate((element) => element.isConnected), 'the remaining workspace pane is not recreated');
    assert.equal(await page.locator('.xterm').count(), 1, 'the detached workspace terminal is gone from the main window');
    assert.equal(await page.locator('.terminal-pane.active').count(), 1, 'the other workspace stays in front in the main window');

    await page.evaluate((workspaceId) => window.wangcai.call('window-close', { workspaceId }), first.id);
    await until(async () => desktop.windows().length === 1);
    await until(async () => (await page.locator('.terminal-pane').count()) === 2, { timeout: 15000 });

    // Detaching the workspace in front leaves only the background workspace mounted in the main window.
    const secondOpened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), second.id);
    const secondDetached = await secondOpened;
    await secondDetached.locator(ACTIVE_TERMINAL).waitFor();
    await until(async () => (await page.locator('.terminal-pane').count()) === 1);
    assert.equal(await page.locator('.terminal-pane.active').count(), 1, 'the main window falls back to the remaining workspace');
  } finally {
    // Teardown may race a window that already closed during the case.
    await close().catch(() => {});
  }
}));

test('reloading the main window leaves a detached workspace unmounted and unconnected', { timeout: 180000 }, () => withHome('wangcai-detach-reload', lists, async ({ open }) => {
  const { desktop, page, close } = await open();
  const sockets = [];
  page.on('websocket', () => sockets.push(1));
  try {
    await createWorkspace(page);
    const [{ id }] = await openWorkspaces(page);
    const opened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), id);
    const detached = await opened;
    await detached.locator(ACTIVE_TERMINAL).waitFor();
    await until(async () => (await page.locator('.terminal-pane').count()) === 0);

    sockets.length = 0;
    await page.reload();
    await page.locator('.workspaces').waitFor();
    await page.locator(`.workspace[data-workspace="${id}"][data-detached]`).waitFor();
    await page.locator('.terminal-area').waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.terminal-pane').count(), 0, 'the detached workspace terminal is not mounted after reload');
    assert.equal(sockets.length, 0, 'no terminal connection is opened after reload');

    await run(detached, "printf 'STILL_%s\\n' alive");
    await until(async () => (await rows(detached)).some((row) => row.includes('STILL_alive')));
  } finally {
    // Teardown may race a window that already closed during the case.
    await close().catch(() => {});
  }
}));

test('detaching a WebGL terminal releases its context in the main window', { timeout: 180000 }, (t) => withHome('wangcai-detach-webgl', { workspaces: ['terminal-agent'], tabs: [] }, async ({ open }) => {
  const { desktop, page, close } = await open();
  try {
    await page.locator('.workspaces').waitFor();
    if (!(await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const loss = gl?.getExtension('WEBGL_lose_context');
      loss?.loseContext();
      return Boolean(loss);
    }))) {
      t.skip('WebGL context loss is unavailable');
      return;
    }
    await openWorkspaceMenu(page);
    await page.getByRole('menuitem', { name: '新建 本机', exact: true }).click();
    const canvas = '.terminal-pane.active .xterm-screen > canvas:last-of-type';
    await page.locator(canvas).waitFor();
    const [{ id }] = await openWorkspaces(page);
    const context = await page.locator(canvas).evaluateHandle((element) => element.getContext('webgl2'));
    const opened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), id);
    const detached = await opened;
    await detached.locator(ACTIVE_TERMINAL).waitFor();
    await detached.locator(canvas).waitFor();
    await until(async () => (await page.locator('.terminal-pane').count()) === 0);
    await until(() => context.evaluate((gl) => gl.isContextLost()));
    assert.equal(await page.locator('.xterm').count(), 0);
  } finally {
    // Teardown may race a window that already closed during the case.
    await close().catch(() => {});
  }
}));

// Writes long enough to turn the row working, then goes quiet long enough to finish.
const lastingBurst = 'for i in 1 2 3 4 5 6 7; do echo TICK; sleep 0.3; done';

test('a torn-off workspace clears its finish when its window is focused and keeps both status views in sync', { timeout: 180000 }, () => withHome('wangcai-detach-status', lists, async ({ open }) => {
  const { desktop, page, close } = await open();
  const errors = [];
  watchErrors(page, errors);
  try {
    await createWorkspace(page);
    await createWorkspace(page);
    const [first, second] = await openWorkspaces(page);
    await until(async () => (await page.locator('.workspace.selected').getAttribute('data-workspace')) === second.id);

    // The detached workspace stays behind the focused main window, so its work finishes in the background.
    const detachedOpened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), first.id);
    const detached = await detachedOpened;
    watchErrors(detached, errors);
    await detached.locator(ACTIVE_TERMINAL).waitFor();
    await detached.locator('.desktop-titlebar .titlebar-workspace').waitFor();
    const rowState = () => page.locator(`.workspace[data-workspace="${first.id}"]`).getAttribute('data-state');
    const titleState = () => detached.locator('.desktop-titlebar .titlebar-workspace').getAttribute('data-state');
    // Keep the main window in front while the torn-off workspace works in the background.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until(async () => (await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).active)) === second.id);

    await run(detached, lastingBurst);
    await until(async () => (await titleState()) === 'working');
    await until(async () => (await titleState()) === 'finished');
    await until(async () => (await rowState()) === 'finished');

    // Focusing the detached window makes its workspace the one being watched, clearing the finish in both views.
    await detached.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until(async () => (await titleState()) === 'idle');
    await until(async () => (await rowState()) === 'idle');

    // Work while the window is focused is watched there, so its quiet raises no finish.
    await run(detached, lastingBurst);
    await until(async () => (await titleState()) === 'working');
    let finished = false;
    const quietBy = Date.now() + 5500;
    while (Date.now() < quietBy) {
      if ((await titleState()) === 'finished') { finished = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(finished, false, 'a focused detached workspace raises no finish');
    assert.equal(await rowState(), 'idle', 'the workspace sidebar keeps the focused status');
    assert.equal(await titleState(), 'idle', 'the detached title keeps the focused status');
    assert.deepEqual(errors, []);
  } finally {
    // Teardown may race a window that already closed during the case.
    await close().catch(() => {});
  }
}));
