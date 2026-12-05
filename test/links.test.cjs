const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { Terminal } = require('@xterm/xterm');
const { until, withHome } = require('@lengmoxxl/wangcai-testkit');
const { ACTIVE_TERMINAL, createWorkspace, lists, run, runUntilShown } = require('./terminal-agent-ui.cjs');

const cell = (chars) => ({ getChars: () => chars, getWidth: () => 1 });

// A terminal holding one printed line, cut into the rows a terminal of so many columns shows. Enough
// of xterm's buffer for a link provider, and a resize that cuts the line again — the rows of the
// scrollback are what a resize rewraps, and a link has to follow them.
function lineBuffer(text, cols) {
  const lines = [];
  const cut = (width) => {
    lines.length = 0;
    for (let at = 0; at < text.length; at += width) lines.push({ text: text.slice(at, at + width), wrapped: at > 0, cells: [...text.slice(at, at + width)].map(cell) });
  };
  cut(cols);
  const term = {
    cols,
    options: {},
    providers: [],
    buffer: {
      active: {
        getLine: (at) => lines[at] && {
          isWrapped: lines[at].wrapped,
          length: lines[at].cells.length,
          translateToString: (trim) => (trim ? lines[at].text.trimEnd() : lines[at].text),
          getCell: (x, into) => Object.assign(into, lines[at].cells[x]),
        },
        getNullCell: () => cell(' '),
      },
    },
    registerLinkProvider(provider) { this.providers.push(provider); return { dispose() {} }; },
  };
  return {
    term,
    links: (row) => new Promise((resolve) => term.providers.at(-1).provideLinks(row, (found) => resolve(found ?? []))),
    resize: (width) => { cut(width); term.cols = width; },
  };
}

test('a wrapped path is one line to the links, and a rewrap while a look is out is read off the rows it has now', async () => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const path = '/home/user/projects/deep/inside/tree/file.ts';
  const printed = `open ${path}:12 here`;
  const link = `${path}:12`;

  const wrapped = lineBuffer(printed, 24);
  let looks = 0;
  const clicks = [];
  const handle = registerFileLinks(wrapped.term, {
    resolve: async (paths) => { looks++; return Object.fromEntries(paths.map((one) => [one, one])); },
    activate: (one) => clicks.push(one),
  });
  for (const row of [1, 2, 3]) {
    const found = await wrapped.links(row);
    assert.deepEqual(found.map((one) => one.text), [link], `row ${row} of the wrapped path is a link`);
  }
  assert.equal(looks, 1, 'the wrapped line is looked at once, however many rows it covers');
  // The click opens the path once it holds Command: on its own it opens nothing.
  const [first] = await wrapped.links(2);
  first.activate({ metaKey: false });
  assert.deepEqual(clicks, []);
  first.activate({ metaKey: true });
  assert.deepEqual(clicks, [path]);

  assert.deepEqual(first.decorations, { underline: false, pointerCursor: false }, 'a link waits for Command');
  first.hover();
  handle.setCommand(true);
  assert.deepEqual(first.decorations, { underline: false, pointerCursor: true }, 'the key turns the pointer to a hand over the link');
  assert.deepEqual((await wrapped.links(2))[0].decorations, { underline: false, pointerCursor: true }, 'and a line read while it is held');
  handle.setCommand(false);
  assert.deepEqual(first.decorations, { underline: false, pointerCursor: false }, 'releasing it hides the link again');

  // The look is answered a resize late, which is what a slow machine makes of the same line.
  const second = lineBuffer(printed, 24);
  let release;
  registerFileLinks(second.term, { resolve: () => new Promise((resolve) => { release = resolve; }), activate: () => {} });
  const answered = second.links(2);
  second.resize(16);
  release({ [path]: path });
  const found = await answered;
  const at = printed.indexOf(link);
  // Where a character of the printed line lands once the rows are cut at 16 columns.
  const cellOf = (character) => ({ x: (character % 16) + 1, y: Math.floor(character / 16) + 1 });
  assert.deepEqual(found.map((one) => one.text), [link], 'the line is still a link once the rows have been cut again');
  assert.deepEqual(found[0].range, { start: cellOf(at), end: cellOf(at + link.length - 1) }, 'the link covers the rows the path has now');
});

test('a path is linked where it is printed, past empty cells and an earlier look-alike', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: async (paths) => Object.fromEntries(paths.filter((one) => one === 'src/main.ts').map((one) => [one, one])),
    activate: (...location) => clicks.push(location),
  });

  // `key:` keeps the first one from being a path, and the cursor move leaves eleven empty cells before the second.
  await new Promise((resolve) => term.write(`key:src/main.ts ab\x1b[30Gsrc/main.ts`, resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const found = await links(1);
  assert.deepEqual(found.map((one) => [one.text, one.range]), [['src/main.ts', { start: { x: 30, y: 1 }, end: { x: 40, y: 1 } }]]);
  found[0].activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/main.ts', undefined, undefined]]);
});

test('Codex hard wraps keep the full path and location clickable on each row', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 48, rows: 15, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const first = '/Users/lzy/Projects/WangCai-terminal-';
  const relative = 'file-links/links.ts';
  const second = `agent/${relative}`;
  const path = first + second;
  const segment = 'a'.repeat(46);
  const end = `${'a'.repeat(28)}/实现.ts`;
  const long = `packages/${segment}${segment}${end}`;
  const existing = new Set([path, long, second, relative]);
  const clicks = [];
  registerFileLinks(term, {
    resolve: async (paths) => Object.fromEntries(paths.filter((one) => existing.has(one)).map((one) => [one, one])),
    activate: (...location) => clicks.push(location),
  });

  // Codex 0.172.0 at 48 columns, including indentation left by cursor movement.
  await new Promise((resolve) => term.write([
    `\x1b[?1049h•\x1b[3G测试路径 ${first}`,
    `\x1b[3G${second}:153 以及句尾。`,
    '',
    '  packages/',
    `  ${segment}`,
    `  ${segment}`,
    `  ${end}:12345`,
    '',
    '  /missing/',
    `  ${relative}`,
    '  /another/',
    '',
    `  ${relative}`,
  ].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  for (const { location, range } of [
    { location: [path, 153, undefined], range: { start: { x: 12, y: 1 }, end: { x: 31, y: 2 } } },
    { location: [long, 12345, undefined], range: { start: { x: 3, y: 4 }, end: { x: 44, y: 7 } } },
  ]) {
    for (let row = range.start.y; row <= range.end.y; row++) {
      assert.equal(term.buffer.active.getLine(row - 1).isWrapped, false);
      const [link] = await links(row);
      assert.equal(link?.text, location.slice(0, 2).join(':'));
      assert.deepEqual(link.range, range);
      link.activate({ metaKey: false });
      link.activate({ metaKey: true });
      assert.deepEqual(clicks.splice(0), [location]);
    }
  }
  assert.deepEqual(await links(9), []);
  assert.equal((await links(10))[0].text, relative);
  assert.deepEqual(await links(11), []);
  assert.equal((await links(13))[0].text, relative);
});

test('a path a label row splits at the margin is joined back from its indented continuation', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const first = 'skills/code-style/tests/results/20261203-072515';
  const second = 'skills/product-style/tests/results/20261203-072515';
  // The margin cuts the path's last two characters onto the indented continuation row.
  const labelRow = `result: ${first.slice(0, -2)}`;
  const contRow = `   ${first.slice(-2)} ${second}`;
  const term = new Terminal({ cols: labelRow.length, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const existing = new Set([first, second]);
  registerFileLinks(term, {
    resolve: async (paths) => Object.fromEntries(paths.filter((one) => existing.has(one)).map((one) => [one, one])),
    activate: () => {},
  });
  await new Promise((resolve) => term.write([labelRow, contRow].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const texts = (await links(1)).map((one) => one.text);
  assert.ok(texts.includes(first), `the split path is joined back whole: ${JSON.stringify(texts)}`);
  assert.ok((await links(2)).some((one) => one.text === first), 'the continuation row carries the joined path too');
});

test('paths a listing splits across columns are joined back per column', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const existing = new Set(['src/foo/bar.ts', 'lib/bar/index.ts']);
  const clicks = [];
  registerFileLinks(term, {
    resolve: async (paths) => Object.fromEntries(paths.filter((one) => existing.has(one)).map((one) => [one, one])),
    activate: (...location) => clicks.push(location),
  });
  await new Promise((resolve) => term.write(['src/foo/ba   lib/bar/in', 'r.ts         dex.ts'].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  for (const row of [1, 2]) {
    const found = await links(row);
    assert.deepEqual(found.map((one) => one.text).sort(), ['lib/bar/index.ts', 'src/foo/bar.ts'], `row ${row} carries both columns`);
  }
  const found = await links(1);
  const left = found.find((one) => one.text === 'src/foo/bar.ts');
  const right = found.find((one) => one.text === 'lib/bar/index.ts');
  assert.deepEqual(left.range, { start: { x: 1, y: 1 }, end: { x: 4, y: 2 } }, 'the left column links its own cells');
  assert.deepEqual(right.range, { start: { x: 14, y: 1 }, end: { x: 19, y: 2 } }, 'the right column links its own cells');
  left.activate({ metaKey: true });
  right.activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/foo/bar.ts', undefined, undefined], ['lib/bar/index.ts', undefined, undefined]]);
});

test('the deepest reading of a wrapped path wins over a shorter one that also exists', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const existing = new Set(['src/foo', 'src/foo/bar.ts']);
  registerFileLinks(term, {
    resolve: async (paths) => Object.fromEntries(paths.filter((one) => existing.has(one)).map((one) => [one, one])),
    activate: () => {},
  });
  await new Promise((resolve) => term.write(['src/foo', '/bar.ts'].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  assert.deepEqual((await links(1)).map((one) => one.text), ['src/foo/bar.ts'], 'the longer reading is the link, not the directory');
  assert.deepEqual((await links(2)).map((one) => one.text), ['src/foo/bar.ts']);
});

test('an OSC 8 link opens its address in a browser on Command, and its path in its file', async () => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const { term } = lineBuffer('', 24);
  const opened = [];
  const clicks = [];
  registerFileLinks(term, {
    resolve: async () => ({}),
    activate: (path) => clicks.push(path),
    openAddress: (uri) => opened.push(uri),
  });
  const handler = term.options.linkHandler;
  handler.activate({ metaKey: false }, 'https://example.com/a');
  assert.deepEqual(opened, [], 'a click on its own opens nothing');
  handler.activate({ metaKey: true }, 'https://example.com/a');
  assert.deepEqual(opened, ['https://example.com/a'], 'the app is handed the address');
  handler.activate({ metaKey: true }, '/home/user/main.rs:3');
  assert.deepEqual(clicks, ['/home/user/main.rs'], 'a path handed over this way opens its file');
  handler.activate({ metaKey: true }, 'javascript:alert(1)');
  assert.deepEqual(opened, ['https://example.com/a'], 'a target that is neither the web nor a file opens nothing');
});

// What the terminal shows: every row, and the part of it a hover left a link on.
const drawn = (page) => page.evaluate((selector) => {
  const rows = [...document.querySelectorAll(`${selector} .xterm-rows > div`)];
  const links = rows.map((row) => [...row.querySelectorAll('span')].filter((span) => span.style.textDecoration === 'underline').map((span) => span.textContent).join(''));
  // A file link draws a wavy decoration instead of an underline: read the text it covers back onto its row.
  const cellHeight = document.querySelector(`${selector} .xterm-screen`).clientHeight / rows.length;
  for (const mark of document.querySelectorAll(`${selector} .file-link-wavy`)) {
    const row = Math.round(parseFloat(mark.style.top) / cellHeight);
    if (row >= 0 && row < rows.length) links[row] += mark.dataset.text;
  }
  return { rows: rows.map((row) => row.textContent), links };
}, ACTIVE_TERMINAL);

// Which rows carry a link now.
const linked = async (page) => (await drawn(page)).links.map((text, row) => (text ? row : -1)).filter((row) => row >= 0);

// Every row of a block, top to bottom.
const covers = ({ first, last }) => Array.from({ length: last - first + 1 }, (_, at) => first + at);

// The rows a printed line covers, which are the rows that say it between them.
const printedBlock = async (page, text) => {
  const { rows } = await drawn(page);
  const last = rows.findLastIndex((row) => row.includes(text.slice(-16)));
  assert.notEqual(last, -1, `no row holds the end of ${text}: ${JSON.stringify(rows)}`);
  let first = last;
  while (first > 0 && rows[first - 1] && text.includes(rows[first - 1])) first--;
  assert.equal(rows.slice(first, last + 1).join(''), text, `the rows of ${text} do not say it together`);
  return { first, last };
};

// The point one character of a row sits at, which is where a pointer goes to touch that cell.
const point = (page, row, at) => page.evaluate(([selector, row, at]) => {
  const element = document.querySelectorAll(`${selector} .xterm-rows > div`)[row];
  let skip = at;
  for (const span of element.querySelectorAll('span')) {
    if (skip >= span.firstChild.length) { skip -= span.firstChild.length; continue; }
    const range = document.createRange();
    range.setStart(span.firstChild, skip);
    range.setEnd(span.firstChild, skip + 1);
    const rect = range.getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2];
  }
  throw new Error(`row ${row} is shorter than ${at + 1} characters`);
}, [ACTIVE_TERMINAL, row, at]);

// Puts the pointer on one character of a row, after leaving the terminal so the line is read again. A link does not
// always mark the screen, so this waits the look out rather than for a mark to appear.
const hover = async (page, row, at) => {
  const [x, y] = await point(page, row, at);
  await page.mouse.move(0, 0);
  await page.mouse.move(x, y);
  await page.waitForTimeout(500);
};

// Waits until every one of these rows shows a link, hovering what `act` names on each round.
const revealed = (page, rows, act) => until(async () => {
  const { links } = await drawn(page);
  return rows.every((at) => links[at]);
}, { act });

test('a path the terminal wrapped is one link on every row it covers, and the wrap follows a resize', { timeout: 180000 }, () => withHome('wangcai-links', lists, async ({ home, open }) => {
  const { desktop, page } = await open();
  // A path no terminal is wide enough to hold on one row.
  const directory = join(home, ...Array.from({ length: 8 }, (_, at) => `directory-named-${at}-for-wrapping`));
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'linked-file.ts');
  writeFileSync(path, '');
  await createWorkspace(page);
  // The echo of a typed line would sit in the buffer beside the path, so it is printed with echo off.
  await run(page, 'stty -echo');
  await runUntilShown(page, `clear; printf '%s\\n' '${path}'`, 'linked-file.ts');

  const wrapped = await printedBlock(page, path);
  assert.ok(wrapped.last > wrapped.first, 'the printed path wraps');
  // The pointer finds the path as a link on every row the wrap put it on.
  for (const row of covers(wrapped)) await hover(page, row, 1);
  assert.deepEqual(await linked(page), [], 'the path stays text while Command is not held');
  await page.keyboard.down('Meta');
  await revealed(page, covers(wrapped));
  assert.deepEqual(await linked(page), covers(wrapped), 'Command reveals the link on every row of the path');
  assert.equal((await drawn(page)).links.join(''), path, 'the link is the whole path');

  // A resize rewraps the buffer: the link has to cover the rows the path has now, not the old ones.
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(560, 800));
  await until(async () => (await drawn(page)).rows.filter((row) => row && path.includes(row)).length !== covers(wrapped).length);
  const rewrapped = await printedBlock(page, path);
  assert.notEqual(covers(rewrapped).length, covers(wrapped).length, 'the resize changes how the path wraps');
  await revealed(page, covers(rewrapped), async () => {
    for (const row of covers(rewrapped)) await hover(page, row, 1);
  });
  assert.deepEqual(await linked(page), covers(rewrapped), 'the resize links the rows the path wraps now');
  assert.equal((await drawn(page)).links.join(''), path, 'after the resize the link is the path and nothing else');
  await page.keyboard.up('Meta');
}));

test('the wavy line a file link draws skips the blank cells of an indented continuation', { timeout: 180000 }, () => withHome('wangcai-links-wavy', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'skills/code-style/tests/results/20261203-072515';
  mkdirSync(join(home, path), { recursive: true });
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await run(page, `cd '${home}'`);
  // The path splits after a slash: a label row, then the rest on a row indented three spaces.
  await runUntilShown(page, `clear; printf '%s\\n' 'result: skills/code-style/tests/results/' '   20261203-072515'`, '20261203-072515');
  const marks = () => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .file-link-wavy`)]
    .map((one) => ({ text: one.dataset.text, x: Number(one.dataset.x), top: parseFloat(one.style.top) }))
    .sort((a, b) => a.top - b.top), ACTIVE_TERMINAL);
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length === 2, { act: () => hover(page, 0, 15) });
  const wavy = await marks();
  assert.equal(wavy.map((one) => one.text).join(''), path, 'the wavy covers the path and nothing else');
  assert.equal(wavy[1].x, 3, 'the continuation wavy starts after the indent, not over its blank cells');
  await page.keyboard.up('Meta');
}));

test('the wavy line underlines only the path, not the borders of a wrapped table cell', { timeout: 180000 }, () => withHome('wangcai-links-table', lists, async ({ home, open }) => {
  const { page } = await open();
  const directory = join(home, ...Array.from({ length: 12 }, (_, at) => `directory-named-${at}-for-wrapping`));
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'linked-file.ts');
  writeFileSync(path, '');
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await runUntilShown(page, `clear; printf '%s\\n' '| abs | ${path} |'`, 'linked-file.ts');
  const marks = () => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .file-link-wavy`)].map((one) => one.dataset.text), ACTIVE_TERMINAL);
  const rows = (await drawn(page)).rows;
  const first = rows.findIndex((row) => row.includes('directory-named-0'));
  const last = rows.findIndex((row) => row.includes('linked-file.ts'));
  assert.ok(first >= 0 && last > first, 'the bordered path wraps');
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length > 0, { act: async () => { await hover(page, first, 10); await hover(page, last, 1); } });
  const texts = await marks();
  assert.equal(texts.join(''), path, 'the wavy covers the path and nothing else');
  await page.keyboard.up('Meta');
}));

test('the wavy line shows on the alternate screen, where a full-screen program such as the Codex TUI draws', { timeout: 180000 }, () => withHome('wangcai-links-alt', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'skills/code-style/tests/results/20261203-072515';
  mkdirSync(join(home, path), { recursive: true });
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await run(page, `cd '${home}'`);
  // \033[?1049h puts the terminal on the alternate screen, where the path is all the screen holds.
  await runUntilShown(page, `clear; printf '\\033[?1049h%s\\n' '${path}'`, '20261203-072515');
  const marks = () => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .file-link-wavy`)]
    .map((one) => ({ text: one.dataset.text, display: getComputedStyle(one).display })), ACTIVE_TERMINAL);
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length > 0, { act: () => hover(page, 0, 15) });
  const wavy = await marks();
  assert.equal(wavy.map((one) => one.text).join(''), path, 'the wavy covers the path and nothing else');
  assert.ok(wavy.every((one) => one.display === 'block'), `xterm hides its decorations on the alternate screen: ${JSON.stringify(wavy)}`);
  await page.keyboard.up('Meta');
}));

test('a printed web address is a link on every row it covers, and the app opens it', { timeout: 180000 }, () => withHome('wangcai-links-address', lists, async ({ open }) => {
  const { desktop, page } = await open();
  // An address longer than any terminal is wide, so it prints across a wrap.
  const address = `https://example.com/${'a-very-long-address-segment/'.repeat(7)}page.html`;
  // The window hands a link to the system browser: the test takes that call instead.
  await desktop.evaluate(({ shell }) => { shell.openExternal = async (url) => { globalThis.opened = url; }; });
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await runUntilShown(page, `clear; printf '%s\\n' '${address}'`, address.slice(-12));

  const wrapped = await printedBlock(page, address);
  assert.ok(wrapped.last > wrapped.first, 'the printed address wraps');

  // The pointer finds the address as a link on every row the wrap put it on.
  for (const row of covers(wrapped)) await hover(page, row, 1);
  await revealed(page, covers(wrapped));
  assert.deepEqual(await linked(page), covers(wrapped), 'the address is one link on every row it covers');
  assert.equal((await drawn(page)).links.join(''), address, 'the link is the whole address');

  // The click that holds Command is what opens the address.
  const [x, y] = await point(page, wrapped.first, 1);
  await page.keyboard.down('Meta');
  await page.mouse.click(x, y);
  let opened;
  await until(async () => (opened = await desktop.evaluate(() => globalThis.opened)) !== undefined);
  assert.equal(opened, address, 'the app is handed the address');

  await page.keyboard.up('Meta');
  await desktop.evaluate(() => { globalThis.opened = undefined; });
  await page.mouse.click(x, y);
  // The click reaches the app either way; what this gives it is the time to have taken it and opened nothing, which is
  // the only way a refusal can show.
  await page.waitForTimeout(500);
  assert.equal(await desktop.evaluate(() => globalThis.opened), undefined, 'a click that holds no Command opens nothing');
}));
