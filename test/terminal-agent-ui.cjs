const { readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const testkit = require('@lengmoxxl/wangcai-testkit');
const { ACTIVE_TERMINAL, activeTerminal, run, until } = testkit;

const withHome = (prefix, plugins, body) => testkit.withHome(prefix, plugins, app => {
  // Core is already installed. Otherwise firstWindow() can pick the temporary upgrade window.
  const { version } = require(join(testkit.wangcaiApp(), 'desktop/package.json'));
  writeFileSync(join(app.home, '.local/share/wangcai/app-version'), version);
  return body(app);
});

const watchErrors = (page, errors) => {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
};

const withWindow = (prefix, plugins, body) => withHome(prefix, plugins, async ({ home, open }) => {
  const { page } = await open();
  const errors = [];
  watchErrors(page, errors);
  return body({ home, page, errors });
});

// The menu that makes a workspace is the space under the rows: the rows have to end above the list's bottom edge, so the
// click lands on the list rather than on a row.
const openWorkspaceMenu = async (page) => {
  const list = page.locator('.workspaces');
  const box = await list.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4, { button: 'right' });
};

/** Opens a view in the sidebar; the permanent tab is drawn once a workspace is in front. */
const openView = async (page, name) => {
  await page.getByRole('tablist', { name: '侧栏标签页' }).getByRole('tab', { name, exact: true }).click();
};

// The terminal's DOM rows supply the screen text for these cases.
const lists = { workspaces: [{ id: 'terminal-agent', config: { gpuAcceleration: false } }], tabs: ['files', 'terminal'] };

// A plugin checkout beside this one, which an init.ts written by a case points at.
const pluginDirectory = (id) => resolve(__dirname, `../../WangCai-${id}`);

// What the terminal in front draws.
const screen = (page) => page.evaluate((selector) => document.querySelector(`${selector} .xterm-rows`)?.textContent ?? '', ACTIVE_TERMINAL);

// The same, a row at a time.
const rows = (page) => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .xterm-rows > div`)].map((row) => row.textContent), ACTIVE_TERMINAL);

// The error cards the window's corner shows, which a healthy run leaves empty.
const errorCards = (page) => page.locator('.notification.error').count();

// The workspaces the agent holds now.
const openWorkspaces = (page) => page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).workspaces);

// What the plugin keeps in this home.
const storedConfig = (home) => JSON.parse(readFileSync(join(home, '.local/share/wangcai/data/terminal-agent/config.json'), 'utf8'));

// The workspace it keeps there.
const storedWorkspace = (home) => storedConfig(home).workspaces[0];

// The workspace rows, in the order the window draws them.
const tabs = (page) => page.getByRole('tablist', { name: '工作区', exact: true }).getByRole('tab');

// Closes a workspace through the row's own menu, the way a person does.
const closeWorkspace = async (tab) => {
  await tab.click({ button: 'right' });
  await tab.page().getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
};

// The name each workspace row shows.
const names = (page) => tabs(page).locator('.name');

// Waits until the workspace rows show these names, in this order.
const settled = (page, expected) => until(async () => (await names(page).allTextContents()).join() === expected.join());

// Types a line into the pane in front until the screen shows what it printed: a pane that just came to the front may
// not take the keys yet.
const runUntilShown = (page, line, text) => until(async () => (await screen(page)).includes(text), { act: () => run(page, line) });

/** Opens a local workspace, and waits for the shell its pane draws a moment after the workspace appears. */
const createWorkspace = async (page) => {
  await openWorkspaceMenu(page);
  await page.locator('#workspace-row-menu').getByRole('menuitem', { name: '新建 本机', exact: true }).click();
  await until(async () => /\S/.test(await screen(page)));
};

// Opens a local workspace and prints more than its screen holds, which is what gives the pane a scrollback. It waits
// for a row that says the last line and nothing else: the echo of the typed line holds that number as well, and the
// shell's line editor echoes what is typed whatever the tty's own echo is set to.
const scrolledBack = async (page) => {
  await createWorkspace(page);
  await run(page, 'seq 1 300');
  await until(async () => (await rows(page)).includes('300'));
};

module.exports = { withHome, withWindow, watchErrors, lists, pluginDirectory, openWorkspaceMenu, ACTIVE_TERMINAL, activeTerminal, run, createWorkspace, openView, screen, rows, errorCards, openWorkspaces, storedConfig, storedWorkspace, tabs, closeWorkspace, names, settled, runUntilShown, scrolledBack };
