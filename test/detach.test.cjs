const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { until, withHome, terminalShows } = require('@lengmoxxl/wangcai-testkit');
const { ACTIVE_TERMINAL, createWorkspace, lists, openWorkspaces, rows, run, tabs } = require('./terminal-agent-ui.cjs');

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

// Writes long enough to turn the row working, then goes quiet long enough to finish.
const lastingBurst = 'for i in 1 2 3 4 5 6 7; do echo TICK; sleep 0.3; done';

test('a torn-off workspace clears its finish when its window is focused and keeps both status views in sync', { timeout: 180000 }, () => withHome('wangcai-detach-status', lists, async ({ open }) => {
  const { desktop, page, close } = await open();
  const errors = [];
  const watch = (target) => {
    target.on('pageerror', (error) => errors.push(error.message));
    target.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  };
  watch(page);
  try {
    await createWorkspace(page);
    await createWorkspace(page);
    const [first, second] = await openWorkspaces(page);
    await until(async () => (await page.locator('.workspace.selected').getAttribute('data-workspace')) === second.id);

    // The detached workspace stays behind the focused main window, so its work finishes in the background.
    const detachedOpened = desktop.waitForEvent('window');
    await page.evaluate((workspaceId) => window.wangcai.call('window-detach', { workspaceId, title: 'torn off' }), first.id);
    const detached = await detachedOpened;
    watch(detached);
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
    await close().catch(() => {});
  }
}));
