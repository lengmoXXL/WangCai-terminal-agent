const { test } = require('node:test');
const assert = require('node:assert/strict');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { activeTerminal, createWorkspace, lists, errorCards, runUntilShown } = require('./terminal-agent-ui.cjs');

test('a workspace terminal attaches again when the socket to the node drops', { timeout: 180000 }, () => withWindow('wangcai-terminal-agent-socket', lists, async ({ page }) => {
  // A slept laptop takes the pane's own socket with it while the machine itself stays connected, so the
  // test holds the sockets the pane opens and closes the one it is reading from.
  await page.evaluate(() => {
    const Native = window.WebSocket;
    window.__sockets = [];
    window.WebSocket = class extends Native {
      constructor(url) { super(url); window.__sockets.push(this); }
    };
  });
  await createWorkspace(page);
  await runUntilShown(page, "printf 'BEFORE_DROP_%s\\n' ok", 'BEFORE_DROP_ok');
  assert.equal(await page.evaluate(() => window.__sockets.length), 1, 'the pane reads from a socket of its own');
  const cue = activeTerminal(page).locator('.terminal-reconnecting');
  await page.evaluate(() => window.__sockets.at(-1).close());
  // The drop is told as a card in the window's corner, which clears itself once it has been read.
  await page.locator('.notification.error').first().waitFor();
  // The pane keeps its own small cue while it reconnects, so a stale screen is not mistaken for a live one.
  await cue.waitFor();
  assert.equal((await cue.textContent()).trim(), '正在重连…');
  await until(() => page.evaluate(() => window.__sockets.length === 2));
  await runUntilShown(page, "printf 'AFTER_DROP_%s\\n' ok", 'AFTER_DROP_ok');
  // The snapshot is the connection back: the cue leaves with it.
  await until(async () => (await cue.count()) === 0);
  await until(async () => (await errorCards(page)) === 0);

  // A second drop, held down past the card's own five seconds: every retry fails at once, so the backoff
  // walks on while the corner is empty. The cue must stay, and the drop must be told once, not per attempt.
  await page.evaluate(() => {
    window.__nativeSocket = window.WebSocket;
    // Each card the corner adds is counted once; Core dedupes identical cards within five seconds, so a
    // count above one means a retry told the drop again after the first card had left.
    window.__cards = 0;
    window.__cardWatch = setInterval(() => {
      for (const card of document.querySelectorAll('.notification.error:not([data-counted])')) {
        card.dataset.counted = '1';
        window.__cards += 1;
      }
    }, 200);
    window.WebSocket = class {
      static OPEN = 1;
      constructor() { window.__sockets.push(this); setTimeout(() => this.onclose?.(), 50); }
      send() {}
      close() {}
    };
  });
  await page.evaluate(() => window.__sockets.at(-1).close());
  await cue.waitFor();
  // Retries land around 1s, 3s and 7s; by 9s the first card has left and a per-attempt tell would have drawn another.
  await page.waitForTimeout(9000);
  assert.equal(await errorCards(page), 0, 'the corner card has left');
  assert.ok(await cue.isVisible(), 'the pane still shows it is reconnecting after the card has left');
  assert.equal(await page.evaluate(() => window.__cards), 1, 'the drop is told once, not per retry attempt');
  await page.evaluate(() => { window.WebSocket = window.__nativeSocket; clearInterval(window.__cardWatch); });
  await runUntilShown(page, "printf 'AFTER_RETRY_%s\\n' ok", 'AFTER_RETRY_ok');
  await until(async () => (await cue.count()) === 0);
  assert.equal(await page.evaluate(() => window.__cards), 1, 'the recovery tells no further card');
}));
