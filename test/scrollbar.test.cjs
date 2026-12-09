const { test } = require('node:test');
const assert = require('node:assert/strict');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { ACTIVE_TERMINAL, lists, rows, run, scrolledBack, screen } = require('./terminal-agent-ui.cjs');

test('the scrollbar stays out of the way until the terminal scrolls', { timeout: 180000 }, () => withWindow('wangcai-scrollbar', lists, async ({ page, errors }) => {
  await scrolledBack(page);
  const opacity = () => page.evaluate((selector) => Number(getComputedStyle(document.querySelector(`${selector} .terminal-scrollbar`)).opacity), ACTIVE_TERMINAL);
  // Printing that output scrolled the terminal, so the scrollbar is up until it rests.
  await until(async () => (await opacity()) === 0);
  // Nothing but scrolling shows it: not the pointer over the pane, where xterm would show its own.
  const pane = await page.locator(ACTIVE_TERMINAL).boundingBox();
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
  assert.equal(await opacity(), 0, 'the scrollbar is hidden while the pointer is over the pane');
  await page.keyboard.press('Shift+PageUp');
  await until(async () => (await opacity()) > 0);
  // The thumb is painted in a colour of its own, which the fade does not touch: how opaque that colour is.
  const painted = await page.evaluate((selector) => {
    const parts = getComputedStyle(document.querySelector(`${selector} .terminal-scrollbar-thumb`)).backgroundColor.match(/[\d.]+/g).map(Number);
    return parts.length === 4 ? parts[3] : 1;
  }, ACTIVE_TERMINAL);
  assert.ok(painted > 0 && painted < 1, `the thumb is painted at ${painted} alpha while the scrollbar shows`);
  await until(async () => (await opacity()) === 0);
  // A full-screen program leaving changes the buffer, which xterm reports as a scroll: nothing shows for that. Typing
  // into a terminal scrolled up brings it back to the bottom, which is a scroll the bar does show, so the program is
  // held on the alternate screen until that one has rested.
  await run(page, "printf '\\033[?1049h'; sleep 2; printf '\\033[?1049l'");
  await until(async () => (await opacity()) === 0);
  await until(async () => (await screen(page)).includes('300'));
  await page.waitForTimeout(300);
  assert.equal(await opacity(), 0, 'the scrollbar is hidden when the active buffer changes');
  assert.deepEqual(errors, []);
}));

test('the scrollbar takes the pointer: a wheel over it scrolls, its track pages and its thumb drags', { timeout: 180000 }, () => withWindow('wangcai-scrollbar-pointer', lists, async ({ page, errors }) => {
  await scrolledBack(page);
  const bar = page.locator(`${ACTIVE_TERMINAL} .terminal-scrollbar`);
  const thumb = page.locator(`${ACTIVE_TERMINAL} .terminal-scrollbar-thumb`);
  // The first row that holds one of the numbers seq printed: where the screen starts in the scrollback.
  const top = async () => (await rows(page)).map(Number).find(Number.isInteger);
  // The scrollbar is only there while the terminal scrolls, so it is put up as a scroll would for each press.
  const up = () => bar.evaluate((element) => element.classList.add('scrolling'));
  const down = () => bar.evaluate((element) => element.classList.remove('scrolling'));

  // A wheel over the scrollbar scrolls the terminal, which xterm would never see on its own. The track is touched
  // below its top, where the window's own sidebar toggle sits over the corner of the pane.
  await up();
  const track = await bar.boundingBox();
  const over = { x: track.x + track.width / 2, y: track.y + track.height * 0.4 };
  const wheeled = await top();
  await page.mouse.move(over.x, over.y);
  await page.mouse.wheel(0, -100);
  await until(async () => (await top()) < wheeled);
  await down();

  // A press on the track above the thumb pages toward it.
  await up();
  const paged = await top();
  await page.mouse.down();
  await page.mouse.up();
  await until(async () => (await top()) < paged - 20);
  await down();

  // The thumb, dragged to the foot of the track, takes the scrollback down with it.
  await up();
  const held = await thumb.boundingBox();
  await page.mouse.move(held.x + held.width / 2, held.y + held.height / 2);
  await page.mouse.down();
  await page.mouse.move(held.x + held.width / 2, track.y + track.height, { steps: 4 });
  await page.mouse.up();
  await until(async () => (await screen(page)).includes('300'));
  await down();
  assert.deepEqual(errors, []);
}));
