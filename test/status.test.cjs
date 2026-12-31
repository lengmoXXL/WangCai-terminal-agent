const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow, ACTIVE_TERMINAL, createWorkspace, lists, run, screen, tabs } = require('./terminal-agent-ui.cjs');

// Core paints what this plugin reports on the workspace's row, so the state is the row's own attribute.
const row = (page, at) => tabs(page).nth(at);
const stateOf = (page, at) => row(page, at).getAttribute('data-state');
const inState = (page, state) => tabs(page).and(page.locator(`[data-state="${state}"]`)).first();
// Input typed into a pane only reaches its shell once that pane is the one in front.
const firstPaneInFront = (page) => until(() => page.evaluate((selector) => document.querySelector(selector) === document.querySelectorAll('.terminal-pane')[0], ACTIVE_TERMINAL));
const osc = (pairs) => `printf '\\033]7501;${pairs}\\007'`;

test('a finish is the row it is drawn on, and looking at it is what clears it', { timeout: 180000 }, () => withWindow('wangcai-check', lists, async ({ page }) => {
  await createWorkspace(page);
  await createWorkspace(page);
  // The first workspace finishes while the second one is in front.
  await row(page, 0).click();
  await firstPaneInFront(page);
  await run(page, `sleep 1 && ${osc('state=done:app=codex')} &`);
  await row(page, 1).click();
  await inState(page, 'finished').waitFor();
  // The row is the finish.
  await inState(page, 'finished').click();
  assert.equal(await tabs(page).evaluateAll((rows) => rows.findIndex((element) => element.classList.contains('selected'))), 0, 'the row clicked came in front');
  assert.equal(await stateOf(page, 0), 'idle', 'the finished row is idle again');
  // A finish reported while the workspace is in front is already seen, so it stays idle.
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  await run(page, osc('state=done:app=codex'));
  await until(async () => (await stateOf(page, 0)) === 'idle');
  await page.waitForTimeout(300);
  assert.equal(await stateOf(page, 0), 'idle', 'a watched workspace draws no finish');
}));

test('a workspace leaves the agent settings and the old report directory alone', { timeout: 180000 }, () => withWindow('wangcai-agents', lists, async ({ home, page }) => {
  // Agent settings directories: a session that wrote into either would leave it here.
  mkdirSync(join(home, '.pi/agent/extensions'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  await createWorkspace(page);
  assert.deepEqual(readdirSync(join(home, '.pi/agent/extensions')), [], 'nothing is installed for pi');
  assert.deepEqual(readdirSync(join(home, '.codex')), [], 'nothing is installed for codex');
  assert.equal(existsSync(join(home, '.local/share/wangcai/agent-state')), false, 'no report directory is made');
}));

test('a terminal program reports working, blocked, error and done through OSC 7501', { timeout: 180000 }, () => withWindow('wangcai-osc7501', lists, async ({ page }) => {
  await createWorkspace(page);
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  // A reported state stays until another report, not a timer.
  await page.waitForTimeout(2300);
  assert.equal(await stateOf(page, 0), 'working', 'the reported working state lasts past the old quiet');
  await run(page, osc('state=error:app=codex'));
  await inState(page, 'error').waitFor();
  assert.match(await row(page, 0).getAttribute('aria-label'), /出错/, 'the row names the error state');
  assert.equal((await row(page, 0).locator('.state').textContent())?.trim(), '✗', 'the error state draws its mark');
  await run(page, osc('state=blocked:kind=permission:app=codex'));
  await inState(page, 'blocked').waitFor();
  assert.match(await row(page, 0).getAttribute('aria-label'), /等待确认/, 'the row names the blocked state');
  assert.equal((await row(page, 0).locator('.state').textContent())?.trim(), '!', 'the blocked state draws its mark');
  // An unknown state is ignored and leaves the last reported state alone.
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  await run(page, osc('state=mystery:app=codex'));
  await page.waitForTimeout(300);
  assert.equal(await stateOf(page, 0), 'working');
  // A finish behind the front row is drawn as finished and survives child clear and root idle.
  await createWorkspace(page);
  await row(page, 0).click();
  await firstPaneInFront(page);
  await run(page, `sleep 1 && ${osc('state=done:app=codex')} && sleep 0.3 && ${osc('state=clear:id=ses_child')} && ${osc('state=idle:app=opencode')} &`);
  await row(page, 1).click();
  await inState(page, 'finished').waitFor();
  await page.waitForTimeout(600);
  assert.equal(await stateOf(page, 0), 'finished', 'child clear and trailing idle keep the finish');
}));

test('the terminal answers the OSC 7501 probe and clear resets the row', { timeout: 180000 }, () => withWindow('wangcai-osc7501-probe', lists, async ({ page }) => {
  await createWorkspace(page);
  const reply = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
  // The reply goes to the program's input, so the line discipline must hand bytes over before a newline.
  await run(page, `stty -icanon -echo min 1 time 0; printf '\\033]7501;?\\007'; head -c ${Buffer.byteLength(reply)} | od -An -tx1; stty icanon echo`);
  await until(async () => (await screen(page)).replace(/\s+/g, ' ').includes('1b 5d 37 35 30 31 3b 3f'));
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  await run(page, osc('state=clear'));
  await until(async () => (await stateOf(page, 0)) === 'idle');
  // Terminal output alone no longer changes the row.
  await run(page, 'while :; do echo TICK; sleep 0.1; done');
  await until(async () => (await screen(page)).includes('TICK'));
  await page.waitForTimeout(1500);
  assert.equal(await stateOf(page, 0), 'idle', 'terminal output alone does not make the row working');
  await page.keyboard.press('Control+C');
}));

const shell = (marker) => `printf '\\033]133;${marker}\\007'`;

test('shell integration markers report status, with OSC 7501 taking priority', { timeout: 180000 }, () => withWindow('wangcai-osc133', lists, async ({ home, page }) => {
  await createWorkspace(page);
  await run(page, shell('C'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  await run(page, shell('D;1'));
  await until(async () => (await stateOf(page, 0)) === 'error');
  assert.match(await row(page, 0).getAttribute('aria-label'), /出错/, 'a failed command is drawn as error');
  // A prompt after D does not erase the command result.
  await run(page, shell('A'));
  await page.waitForTimeout(300);
  assert.equal(await stateOf(page, 0), 'error', 'a prompt keeps the shell error');
  await run(page, shell('C'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  // OSC 7501 outranks shell markers while it has a report.
  await run(page, osc('state=blocked:kind=permission:app=codex'));
  await until(async () => (await stateOf(page, 0)) === 'blocked');
  await run(page, shell('D;0'));
  await run(page, shell('A'));
  await run(page, shell('C'));
  await page.waitForTimeout(300);
  assert.equal(await stateOf(page, 0), 'blocked', 'shell markers do not override OSC 7501');
  // Clearing OSC 7501 hands control back to shell markers.
  await run(page, osc('state=clear'));
  await until(async () => (await stateOf(page, 0)) === 'idle');
  await run(page, shell('C'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  // A later OSC 7501 report takes priority again, so its clear still applies.
  await run(page, osc('state=blocked:kind=permission:app=codex'));
  await until(async () => (await stateOf(page, 0)) === 'blocked');
  await run(page, osc('state=clear'));
  await until(async () => (await stateOf(page, 0)) === 'idle');
  await run(page, shell('C'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  // A finish reported by the shell shows on the background row.
  const signal = join(home, 'finish-shell');
  await run(page, `(while [ ! -e '${signal}' ]; do sleep 0.05; done; ${shell('D;0')}) &`);
  await createWorkspace(page);
  writeFileSync(signal, '');
  await until(async () => (await stateOf(page, 0)) === 'finished');
  assert.match(await row(page, 0).getAttribute('aria-label'), /已完成/, 'the row names the shell finish');
}));

test('OSC 7501 aggregates root and child records', { timeout: 180000 }, () => withWindow('wangcai-osc7501-aggregate', lists, async ({ home, page }) => {
  await createWorkspace(page);
  await run(page, osc('state=idle:app=opencode'));
  await run(page, osc('state=working:id=ses_a:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  await run(page, osc('state=working:id=ses_b:app=opencode'));
  await run(page, osc('state=done:id=ses_a:app=opencode'));
  await page.waitForTimeout(300);
  assert.equal(await stateOf(page, 0), 'working', 'one working child keeps the workspace working');
  await run(page, osc('state=error:id=ses_b:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'error');
  await run(page, osc('state=working:id=ses_b:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  // A child clear removes that subtree only; another record still drives the row.
  await run(page, osc('state=blocked:id=ses_parent:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'blocked');
  await run(page, osc('state=clear:id=ses_parent'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  // All records finished behind the front row show finished.
  const signal = join(home, 'finish-children');
  await run(page, `(while [ ! -e '${signal}' ]; do sleep 0.05; done; ${osc('state=done:id=ses_b:app=opencode')}) &`);
  await createWorkspace(page);
  writeFileSync(signal, '');
  await until(async () => (await stateOf(page, 0)) === 'finished');
  // A root clear removes every child record and resets the row to idle.
  await row(page, 0).click();
  await until(async () => (await stateOf(page, 0)) === 'idle');
  await run(page, osc('state=working:id=ses_c:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  await run(page, osc('state=clear'));
  await until(async () => (await stateOf(page, 0)) === 'idle');
}));

test('OSC 7501 status survives reopening the app while the terminal keeps running', { timeout: 180000 }, () => withHome('wangcai-osc7501-reopen', lists, async ({ open }) => {
  let { page, close } = await open();
  await createWorkspace(page);
  await run(page, osc('state=idle:app=opencode'));
  await run(page, osc('state=working:id=ses_sub:app=opencode'));
  await until(async () => (await stateOf(page, 0)) === 'working');
  await close();
  ({ page, close } = await open());
  await until(async () => (await stateOf(page, 0)) === 'working');
  await close();
}));
