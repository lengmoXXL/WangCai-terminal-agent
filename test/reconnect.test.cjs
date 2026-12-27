const { test } = require('node:test');
const assert = require('node:assert/strict');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow, activeTerminal, createWorkspace, lists, errorCards, run, screen } = require('./terminal-agent-ui.cjs');

test('a workspace terminal attaches again when the socket to the node drops', { timeout: 180000 }, () => withWindow('wangcai-terminal-agent-socket', lists, async ({ page }) => {
  // A slept laptop takes the pane's own socket with it while the machine itself stays connected, so the
  // test holds the sockets the pane opens and closes the one it is reading from.
  await page.evaluate(() => {
    const Native = window.WebSocketStream;
    window.__sockets = [];
    window.WebSocketStream = class extends Native {
      constructor(url) { super(url); window.__sockets.push(this); }
    };
  });
  await createWorkspace(page);
  // The first snapshot after reconnect will have a full scrollback to replay.
  await run(page, "printf '%060d\\n' {1..11000}; printf 'BEFORE_DROP_%s\\n' ok; sleep 30");
  await until(async () => (await screen(page)).includes('BEFORE_DROP_ok'));
  assert.equal(await page.evaluate(() => window.__sockets.length), 1, 'the pane reads from a socket of its own');
  const cue = activeTerminal(page).locator('.terminal-reconnecting');
  await page.evaluate(() => window.__sockets.at(-1).close());
  // The drop is told as a card in the window's corner, which clears itself once it has been read.
  await page.locator('.notification.error').first().waitFor();
  // The pane keeps its own small cue while it reconnects, so a stale screen is not mistaken for a live one.
  await cue.waitFor();
  assert.equal((await cue.textContent()).trim(), '正在重连…');
  await page.waitForFunction(() => !document.querySelector('.terminal-reconnecting'));
  // Drop the new socket while the snapshot is still replaying. Type as soon as the transport closes.
  await page.evaluate(async () => {
    const socket = window.__sockets.at(-1);
    socket.close();
    // The socket is being dropped on purpose; its close rejection carries no result.
    await socket.closed.catch(() => {});
  });
  await page.keyboard.press('Control+c');
  await page.keyboard.type("printf 'AFTER_DROP_%s\\n' ok");
  await page.keyboard.press('Enter');
  await until(async () => (await screen(page)).includes('AFTER_DROP_ok'), { timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__sockets.length), 3);
  await until(async () => (await errorCards(page)) === 0);

  // Hold the next outage past the card's own five seconds: every retry fails at once, so the backoff
  // walks on while the corner is empty. The cue must stay, and the drop must be told once, not per attempt.
  await page.evaluate(() => {
    window.__nativeSocket = window.WebSocketStream;
    // Core dedupes identical notifications for five seconds. Count the cards across retries and recovery.
    window.__cards = new Set();
    window.__cardWatch = new MutationObserver(() => {
      for (const card of document.querySelectorAll('.notification.error')) window.__cards.add(card);
    });
    window.__cardWatch.observe(document.body, { childList: true, subtree: true });
    window.WebSocketStream = class {
      constructor() {
        window.__sockets.push(this);
        this.opened = this.closed = Promise.reject(new Error('offline'));
      }
      close() {}
    };
  });
  await page.evaluate(() => window.__sockets.at(-1).close());
  await cue.waitFor();
  // The third retry (1s, 3s, 7s) lands after the first card expires.
  await page.waitForFunction(() => window.__sockets.length >= 6);
  assert.equal(await errorCards(page), 0, 'the corner card has left');
  assert.ok(await cue.isVisible(), 'the pane still shows it is reconnecting after the card has left');
  await run(page, "printf 'AFTER_RETRY_%s\\n' ok");
  await page.evaluate(() => { window.WebSocketStream = window.__nativeSocket; });
  await cue.waitFor({ state: 'hidden' });
  await until(async () => (await screen(page)).includes('AFTER_RETRY_ok'));
  assert.equal(await page.evaluate(() => {
    window.__cardWatch.disconnect();
    return window.__cards.size;
  }), 1, 'only the initial drop draws a card');
}));
