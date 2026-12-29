const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { serveRenderer, until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow, ACTIVE_TERMINAL, closeWorkspace, createWorkspace, lists, openView, openWorkspaceMenu, openWorkspaces, run, runUntilShown, screen, settled, storedConfig, storedWorkspace, tabs } = require('./terminal-agent-ui.cjs');

// The sidebar's own tab for the view the files plugin draws.
const fileTab = (page) => page.getByRole('tab', { name: '文件', exact: true });

test('local terminal, reconnect and relaunch', { timeout: 180000 }, () => withHome('wangcai-workspaces', lists, async ({ home, env, open }) => {
  let desktop;
  let page;
  let close;
  const launch = async () => {
    ({ desktop, page, close } = await open());
    assert.equal(await page.title(), '旺财');
    assert.equal(await desktop.evaluate(({ app }) => app.getName()), '旺财');
  };
  await launch();
  await createWorkspace(page);
  await tabs(page).filter({ hasText: '~' }).waitFor();
  await runUntilShown(page, "printf 'WORKSPACE_%s\\n' success", 'WORKSPACE_success');
  await run(page, "printf 'X%.0s' {1..400}; echo");
  // Each row as drawn: what it says, and how far its last column runs past the row.
  let drawnRows;
  await until(async () => (drawnRows = await page.evaluate((selector) => [...document.querySelectorAll(`${selector} .xterm-rows > div`)].map((row) => ({
    text: row.textContent,
    overhang: (row.lastElementChild?.getBoundingClientRect().right ?? 0) - row.getBoundingClientRect().right,
  })), ACTIVE_TERMINAL)).some((row) => row.text.length > 20 && /^X+$/.test(row.text)));
  const overhang = Math.max(...drawnRows.map((row) => row.overhang));
  assert.ok(overhang <= 0.5, `terminal rows clip their last column by ${overhang.toFixed(2)}px`);
  const terminalShape = await page.evaluate((selector) => {
    const surface = document.querySelector(`${selector} .terminal-surface`);
    const grid = surface.querySelector('.xterm-screen');
    // The cell as drawn: a run of characters over the width it takes.
    const run = [...grid.querySelectorAll('.xterm-rows > div > span')].find((span) => span.textContent.length > 1);
    return {
      bar: getComputedStyle(surface.querySelector('.terminal-scrollbar')).width,
      overlap: grid.offsetWidth - surface.querySelector('.xterm-viewport').clientWidth,
      // What the grid leaves of the surface in all: a fit that held a strip back for a scrollbar would leave more than a
      // cell, however the grid is placed in what is left.
      spare: surface.getBoundingClientRect().width - grid.getBoundingClientRect().width,
      cell: run.getBoundingClientRect().width / run.textContent.length,
    };
  }, ACTIVE_TERMINAL);
  assert.equal(terminalShape.bar, '10px', 'the terminal scrollbar is 10px wide');
  assert.ok(terminalShape.overlap <= 0, `the terminal grid runs ${terminalShape.overlap}px under the viewport scrollbar`);
  assert.ok(terminalShape.spare < terminalShape.cell, `the grid leaves ${terminalShape.spare}px of a ${terminalShape.cell}px cell: the scrollbar takes no space of its own`);
  // The caret box xterm places at the cursor, pushed past the pane's right edge with text in it.
  const caretShift = await page.evaluate((selector) => {
    const surface = document.querySelector(`${selector} .terminal-surface`);
    const textarea = surface.querySelector('.xterm-helper-textarea');
    const before = surface.getBoundingClientRect().left;
    textarea.blur();
    textarea.style.left = `${surface.clientWidth - 20}px`;
    textarea.style.width = '200px';
    textarea.value = 'x'.repeat(40);
    textarea.focus();
    // Read while the caret is still out there: putting it back is what makes the browser clamp the scroll.
    const moved = before - surface.getBoundingClientRect().left;
    const scrolled = document.querySelector('.desktop-main').scrollLeft;
    const surfaceScroll = surface.scrollLeft;
    textarea.value = '';
    textarea.style.left = '';
    textarea.style.width = '';
    return { moved, scrolled, surfaceScroll };
  }, ACTIVE_TERMINAL);
  assert.equal(caretShift.scrolled, 0, `the page scrolled ${caretShift.scrolled}px to show the caret`);
  assert.equal(caretShift.surfaceScroll, 0, `the terminal scrolled ${caretShift.surfaceScroll}px under its own edge`);
  assert.equal(caretShift.moved, 0, `the terminal moved ${caretShift.moved.toFixed(2)}px left`);
  const workspaces = await openWorkspaces(page);
  assert.equal(workspaces.length, 1);
  assert.equal(await tabs(page).count(), 1);
  await createWorkspace(page);
  await tabs(page).nth(1).waitFor();
  await tabs(page).nth(0).click();
  await until(async () => (await screen(page)).includes('WORKSPACE_success'));
  await closeWorkspace(tabs(page).nth(1));
  await settled(page, ['~']);
  await until(async () => (await screen(page)).includes('WORKSPACE_success'));
  // What the plugin keeps of its own is the workspaces it holds, not the machines init.ts names.
  const config = storedConfig(home);
  assert.deepEqual(Object.keys(config), ['workspaces']);
  assert.equal(config.workspaces[0].sessionId, workspaces[0].sessionId);
  await openView(page, '文件');
  await fileTab(page).waitFor();
  await page.getByRole('tab', { name: '终端', exact: true }).waitFor();
  const storedTabs = JSON.parse(readFileSync(join(home, '.local/share/wangcai/data/core/tabs.json'), 'utf8'));
  assert.deepEqual(storedTabs, [
    { plugin: 'files', id: 'directory' },
    { plugin: 'terminal', id: 'terminal' },
  ]);
  await page.screenshot({ path: 'tests/dist/screenshots/workspaces.png' });
  await close();
  await launch();
  await tabs(page).filter({ hasText: '~' }).waitFor();
  await until(async () => (await screen(page)).includes('WORKSPACE_success'));
  assert.equal((await openWorkspaces(page))[0].sessionId, workspaces[0].sessionId);
  // Every registered plugin has a permanent tab, so the window that launches draws it again for the workspace.
  await fileTab(page).waitFor();
  await closeWorkspace(tabs(page).filter({ hasText: '~' }));
  await settled(page, []);
  assert.deepEqual(await openWorkspaces(page), []);
  await close();
  const stopRenderer = await serveRenderer(env);
  await launch();
  await settled(page, []);
  await stopRenderer();
}));

test('workspaces can be dragged into a new order', { timeout: 180000 }, () => withHome('wangcai-workspace-order', lists, async ({ home, open }) => {
  for (const name of ['alpha', 'beta', 'gamma']) mkdirSync(join(home, name));
  let { page, close } = await open();
  await createWorkspace(page);
  await settled(page, ['~']);
  await run(page, 'cd alpha');
  await settled(page, ['alpha']);
  await createWorkspace(page);
  await settled(page, ['alpha', '~']);
  await run(page, 'cd beta');
  await settled(page, ['alpha', 'beta']);
  await createWorkspace(page);
  await settled(page, ['alpha', 'beta', '~']);
  await run(page, 'cd gamma');
  await settled(page, ['alpha', 'beta', 'gamma']);
  // A row is found by the name it shows, which is its workspace's, and the list drops it on a line between entries,
  // so it stands where the line it was dropped on is.
  const row = (name) => tabs(page).filter({ hasText: name });
  const lineBeside = async (name, step) => {
    const at = await row(name).evaluate((element, step) => [...element.parentElement.children].indexOf(element) + step, step);
    return page.locator(`.workspaces > :nth-child(${at + 1})`);
  };
  const onLine = { x: 40, y: 0 };
  await row('beta').dragTo(await lineBeside('alpha', -1), { targetPosition: onLine });
  await settled(page, ['beta', 'alpha', 'gamma']);
  // Dropping a row on the line below another one puts it after that row.
  await row('gamma').dragTo(await lineBeside('beta', 1), { targetPosition: onLine });
  await settled(page, ['beta', 'gamma', 'alpha']);
  await close();
  ({ page, close } = await open());
  await settled(page, ['beta', 'gamma', 'alpha']);
}));

test('workspace-create after places the new workspace right after the named one', { timeout: 180000 }, () => withWindow('wangcai-workspace-after', lists, async ({ page, errors }) => {
  await createWorkspace(page);
  await createWorkspace(page);
  await tabs(page).nth(1).waitFor();
  const [first, second] = await openWorkspaces(page);
  const created = await page.evaluate((after) => window.wangcai.call('request', 'terminal-agent', 'workspace-create', { key: 'local', after }), first.id);
  await until(async () => (await openWorkspaces(page)).length === 3);
  const order = (await openWorkspaces(page)).map((workspace) => workspace.id);
  assert.deepEqual(order, [first.id, created.id, second.id]);
  await tabs(page).nth(2).waitFor();
  await until(async () => {
    const ids = await tabs(page).evaluateAll((nodes) => nodes.map((node) => node.dataset.workspace));
    return JSON.stringify(ids) === JSON.stringify([first.id, created.id, second.id]);
  });
  assert.deepEqual(errors, []);
}));

test('a workspace whose terminal is gone opens again where it was', { timeout: 180000 }, () => withWindow('wangcai-workspace-cwd', lists, async ({ home, page }) => {
  const directory = join(home, 'alpha');
  mkdirSync(directory);
  await createWorkspace(page);

  await run(page, 'cd alpha');
  // The directory is polled from the shell, so this waits for the poll rather than the cd.
  await until(() => storedWorkspace(home).cwd === directory);

  // The shell the workspace had exits, so the next terminal it opens is a replacement.
  await run(page, 'exit');
  await page.getByRole('button', { name: '重新打开' }).click();

  await runUntilShown(page, 'pwd', directory);
}));

test('Enter reopens an exited terminal without a click', { timeout: 180000 }, () => withWindow('wangcai-enter-reopen', lists, async ({ home, page }) => {
  await createWorkspace(page);
  const previous = storedWorkspace(home).sessionId;
  await run(page, 'exit');
  const reopen = page.getByRole('button', { name: '重新打开' });
  await reopen.waitFor();
  // The keys are still in the exited pane; Enter there must reopen it, not need the mouse.
  await page.keyboard.press('Enter');
  await reopen.waitFor({ state: 'hidden' });
  await until(() => storedWorkspace(home).sessionId !== previous);
  await runUntilShown(page, "printf 'REOPENED_%s\\n' ok", 'REOPENED_ok');
}));

test('a flooding workspace can be left, resumed and interrupted', { timeout: 60000 }, () => withWindow('wangcai-flood', lists, async ({ home, page, errors }) => {
  await createWorkspace(page);
  await runUntilShown(page, "printf 'FIRST_%s\\n' ready", 'FIRST_ready');
  await createWorkspace(page);
  await tabs(page).nth(1).and(page.locator('.selected')).waitFor();
  // Bound the producer even if Ctrl+C fails. Only an uninterrupted run writes the marker.
  await run(page, 'yes FLOODROW | head -c 33554432 && touch finished');
  await page.locator(`${ACTIVE_TERMINAL} .xterm-rows > div`).filter({ hasText: /^FLOODROW\s*$/ }).first().waitFor();
  await tabs(page).first().click();
  await until(async () => (await screen(page)).includes('FIRST_ready'));
  await tabs(page).nth(1).click();
  await tabs(page).nth(1).and(page.locator('.selected')).waitFor();
  await page.keyboard.press('Control+c');
  await run(page, "touch resumed; printf 'RESUMED_%s\\n' ok");
  await until(() => existsSync(join(home, 'resumed')), { timeout: 5000 });
  assert.equal(existsSync(join(home, 'finished')), false);
  await until(async () => (await screen(page)).includes('RESUMED_ok'), { timeout: 15000 });
  assert.deepEqual(errors, []);
}));

test('a paste larger than the node input limit arrives whole', { timeout: 180000 }, () => withWindow('wangcai-big-paste', lists, async ({ page }) => {
  await createWorkspace(page);
  await run(page, "stty raw; head -c 70000 | wc -c | awk '{print \"BYTES:\" $1}'");
  // Let stty put the tty in raw mode before the oversized bytes arrive.
  await page.waitForTimeout(300);
  // 70 000 bytes is over the node's 64 KiB input chunk, so it must go out in pieces and still arrive whole. Raw mode
  // reads them as a stream the way a shell's line editor does; head exits once it has them all.
  await page.evaluate((selector) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'x'.repeat(70000));
    const target = document.querySelector(`${selector} .xterm-helper-textarea`);
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, ACTIVE_TERMINAL);
  await until(async () => (await screen(page)).includes('BYTES:70000'));
}));

test('what is typed as a workspace opens reaches its own terminal', { timeout: 180000 }, () => withWindow('wangcai-workspace-typing', lists, async ({ page, errors }) => {
  await createWorkspace(page);
  await runUntilShown(page, 'echo first', 'first');
  await openWorkspaceMenu(page);
  await page.locator('#workspace-row-menu').getByRole('menuitem', { name: '新建 本机', exact: true }).click();
  // The new pane takes the keys before its snapshot arrives, which is when a person starts typing into it.
  await until(() => page.evaluate(() => {
    const panes = [...document.querySelectorAll('.terminal-pane')];
    return panes.length === 2 && document.activeElement?.closest('.terminal-pane') === panes[1];
  }));
  await page.keyboard.type('echo second', { delay: 120 });
  await page.keyboard.press('Enter');
  await until(async () => (await screen(page)).includes('echo second'));
  const drawn = await page.evaluate(() => [...document.querySelectorAll('.terminal-pane')].map((pane) => pane.querySelector('.xterm-rows')?.textContent ?? ''));
  assert.ok(!drawn[0].includes('second'), 'the workspace that left took none of the keys');
  assert.deepEqual(errors, []);
}));
