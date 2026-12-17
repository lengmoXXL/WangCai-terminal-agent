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
