const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow, ACTIVE_TERMINAL, createWorkspace, lists, run, screen, tabs } = require('./terminal-agent-ui.cjs');

// Core paints what this plugin reports on the workspace's row, so the state is the row's own attribute.
const row = (page, at) => tabs(page).nth(at);
const stateOf = (page, at) => row(page, at).getAttribute('data-state');
const inState = (page, state) => tabs(page).and(page.locator(`[data-state="${state}"]`)).first();
// Input typed into a pane only reaches its shell once that pane is the one in front.
const firstPaneInFront = (page) => until(() => page.evaluate((selector) => document.querySelector(selector) === document.querySelectorAll('.terminal-pane')[0], ACTIVE_TERMINAL));
// At least quietDelay in main.ts.
const quiet = 2000;
// One row's turn through that quiet: it answers false the moment a finish is drawn, and true when a quiet passes.
const noFinish = async (page, at) => {
  let previous;
  let since = Date.now();
  while (Date.now() - since < quiet + 500) {
    const state = await stateOf(page, at);
    if (state === 'finished') return false;
    if (state !== previous || state === 'working') {
      previous = state;
      since = Date.now();
    }
    await page.waitForTimeout(300);
  }
  return true;
};

// Under sustainedDelay in main.ts.
const beforeWorking = 600;
// Writes for two seconds: long enough to turn the row working, then quiet enough after it to finish.
const lastingBurst = 'for i in 1 2 3 4 5 6 7; do echo TICK; sleep 0.3; done';

test('a row needs a second of reports to be working, and a quiet behind them to finish', { timeout: 180000 }, () => withWindow('wangcai-status', lists, async ({ page }) => {
  await createWorkspace(page);
  // The shell's prompt is the whole burst.
  await page.waitForTimeout(beforeWorking);
  assert.equal(await stateOf(page, 0), 'idle', 'the row is not working');
  assert.ok(await noFinish(page, 0), 'the row raises no finish');
  // A command that keeps writing keeps the row working.
  await run(page, 'while :; do echo TICK; sleep 0.1; done');
  await inState(page, 'working').waitFor();
  // A quiet in the workspace in front draws nothing: whoever watches it needs no telling.
  await page.keyboard.press('Control+C');
  await inState(page, 'idle').waitFor();
  await createWorkspace(page);
  assert.ok(await noFinish(page, 1), 'a quiet seen in front is no finish later');
  // The one behind finishes while nobody watches it, so that is where the finish belongs.
  await row(page, 0).click();
  await firstPaneInFront(page);
  await run(page, lastingBurst);
  await row(page, 1).click();
  await inState(page, 'working').waitFor();
  await inState(page, 'finished').waitFor();
  assert.match(await row(page, 0).getAttribute('aria-label'), /已完成/, 'the row names the state it draws');
}));

test('a finish is the row it is drawn on, and looking at it is what clears it', { timeout: 180000 }, () => withWindow('wangcai-check', lists, async ({ page }) => {
  await createWorkspace(page);
  await createWorkspace(page);
  // The first workspace finishes while the second one is in front.
  await row(page, 0).click();
  await firstPaneInFront(page);
  await run(page, lastingBurst);
  await row(page, 1).click();
  await inState(page, 'finished').waitFor();
  // The row is the finish.
  await inState(page, 'finished').click();
  assert.equal(await tabs(page).evaluateAll((rows) => rows.findIndex((element) => element.classList.contains('selected'))), 0, 'the row clicked came in front');
  assert.equal(await stateOf(page, 0), 'idle', 'the finished row is idle again');
  // Looked at, the workspace reports nothing further: what a finish waits for has already been seen.
  assert.ok(await noFinish(page, 0), 'a workspace in front raises no finish');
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

const osc = (pairs) => `printf '\\033]7501;${pairs}\\007'`;

test('a terminal program reports working, blocked and done through OSC 7501', { timeout: 180000 }, () => withWindow('wangcai-osc7501', lists, async ({ page }) => {
  await createWorkspace(page);
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  // A program's report owns the row: output fallback must not turn it into a finish after the quiet.
  await page.waitForTimeout(quiet + 300);
  assert.equal(await stateOf(page, 0), 'working', 'the reported working state outlasts the output quiet');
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

test('the terminal answers the OSC 7501 probe and clear returns a row to output sensing', { timeout: 180000 }, () => withWindow('wangcai-osc7501-probe', lists, async ({ page }) => {
  await createWorkspace(page);
  const reply = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
  // The reply goes to the program's input, so the line discipline must hand bytes over before a newline.
  await run(page, `stty -icanon -echo min 1 time 0; printf '\\033]7501;?\\007'; head -c ${Buffer.byteLength(reply)} | od -An -tx1; stty icanon echo`);
  await until(async () => (await screen(page)).replace(/\s+/g, ' ').includes('1b 5d 37 35 30 31 3b 3f'));
  await run(page, osc('state=working:app=codex'));
  await inState(page, 'working').waitFor();
  await page.waitForTimeout(quiet + 300);
  assert.equal(await stateOf(page, 0), 'working');
  await run(page, osc('state=clear'));
  await inState(page, 'idle').waitFor();
  // With the report cleared, the terminal's output burst owns the row again.
  await run(page, 'while :; do echo TICK; sleep 0.1; done');
  await inState(page, 'working').waitFor();
  await page.keyboard.press('Control+C');
  await inState(page, 'idle').waitFor();
}));
