const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { Terminal } = require('@xterm/xterm');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, ACTIVE_TERMINAL, createWorkspace, lists, run, runUntilShown } = require('./terminal-agent-ui.cjs');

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

// What a machine answers about a path: the paths that exist, and a name some file or directory starts with.
const machine = (existing) => async (paths) => Object.fromEntries(paths
  .map((one) => [one, existing.has(one)
    ? { path: one, exists: true }
    : [...existing].some((held) => held.startsWith(one)) ? { path: one, exists: false } : undefined])
  .filter(([, answer]) => answer));

// The point one character of a printed line sits at, once the rows are cut at so many columns.
const cellOf = (character, cols) => ({ x: (character % cols) + 1, y: Math.floor(character / cols) + 1 });

// Answer every look a search makes, as each one asks for the next row of the path.
const settle = async (waits) => {
  for (let round = 0; round < 20; round++) {
    while (waits.length) waits.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

test('a path the rows below carry on is one link from the row it starts on, and a rewrap while a look is out drops it', async () => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const path = '/home/user/projects/deep/inside/tree/file.ts';
  const printed = `open ${path}:12 here`;
  const link = `${path}:12`;
  const at = printed.indexOf(link);

  const wrapped = lineBuffer(printed, 24);
  let looks = 0;
  const clicks = [];
  const handle = registerFileLinks(wrapped.term, {
    resolve: (paths) => { looks++; return machine(new Set([path]))(paths); },
    activate: (one) => clicks.push(one),
  });
  const found = await wrapped.links(1);
  assert.deepEqual(found.map((one) => one.text), [link]);
  assert.deepEqual(found[0].range, { start: cellOf(at, 24), end: cellOf(at + link.length - 1, 24) }, 'the link covers the rows the path has');
  assert.deepEqual(await wrapped.links(2), [], 'a row the path continues on is not a link of its own');
  assert.deepEqual(await wrapped.links(3), []);

  const before = looks;
  assert.deepEqual((await wrapped.links(1)).map((one) => one.text), [link]);
  assert.equal(looks, before, 'a row hovered again is answered from what was kept');

  // The click opens the path once it holds Command: on its own it opens nothing.
  const [first] = await wrapped.links(1);
  first.activate({ metaKey: false });
  assert.deepEqual(clicks, []);
  first.activate({ metaKey: true });
  assert.deepEqual(clicks, [path]);

  assert.deepEqual(first.decorations, { underline: false, pointerCursor: false }, 'a link waits for Command');
  first.hover();
  handle.setCommand(true);
  assert.deepEqual(first.decorations, { underline: false, pointerCursor: true }, 'the key turns the pointer to a hand over the link');
  assert.deepEqual((await wrapped.links(1))[0].decorations, { underline: false, pointerCursor: true }, 'and a line read while it is held');
  handle.setCommand(false);
  assert.deepEqual(first.decorations, { underline: false, pointerCursor: false }, 'releasing it hides the link again');

  // The look is answered a resize late, which is what a slow machine makes of the same line.
  const second = lineBuffer(printed, 24);
  const waits = [];
  registerFileLinks(second.term, {
    resolve: (paths) => new Promise((resolve) => { waits.push(() => resolve(machine(new Set([path]))(paths))); }),
    activate: () => {},
  });
  const late = second.links(1);
  second.resize(16);
  await settle(waits);
  assert.deepEqual(await late, [], 'an answer read off rows that are gone is not a link');
  const now = second.links(1);
  await settle(waits);
  assert.deepEqual((await now).map((one) => one.text), [link], 'and the rows it has now are read again');
  assert.deepEqual((await now)[0].range, { start: cellOf(at, 16), end: cellOf(at + link.length - 1, 16) });
});

test('a path is linked where it is printed, past empty cells and an earlier look-alike', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(['src/main.ts'])),
    activate: (...location) => clicks.push(location),
  });

  // `key:` makes the first one an address rather than a path, and the cursor move leaves eleven empty cells before the second.
  await new Promise((resolve) => term.write(`key:src/main.ts ab\x1b[30Gsrc/main.ts`, resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const found = await links(1);
  assert.deepEqual(found.map((one) => [one.text, one.range]), [['src/main.ts', { start: { x: 30, y: 1 }, end: { x: 40, y: 1 } }]]);
  found[0].activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/main.ts', undefined, undefined]]);
});

test('Codex hard wraps join back from the row a path starts on, and each row links what it holds itself', async (t) => {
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
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set([path, long, second, relative])),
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
  for (const { row, location, range } of [
    { row: 1, location: [path, 153, undefined], range: { start: { x: 12, y: 1 }, end: { x: 31, y: 2 } } },
    { row: 4, location: [long, 12345, undefined], range: { start: { x: 3, y: 4 }, end: { x: 44, y: 7 } } },
  ]) {
    assert.equal(term.buffer.active.getLine(row - 1).isWrapped, false);
    const [link] = await links(row);
    assert.equal(link?.text, location.slice(0, 2).join(':'));
    assert.deepEqual(link.range, range);
    link.activate({ metaKey: false });
    link.activate({ metaKey: true });
    assert.deepEqual(clicks.splice(0), [location]);
  }
  assert.deepEqual((await links(2)).map((one) => one.text), [`${second}:153`], 'the row that holds a path of its own links that');
  for (const row of [3, 5, 6, 7, 9, 11]) assert.deepEqual(await links(row), [], `row ${row} carries no path of its own`);
  assert.equal((await links(10))[0].text, relative);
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
  registerFileLinks(term, {
    resolve: machine(new Set([first, second])),
    activate: () => {},
  });
  await new Promise((resolve) => term.write([labelRow, contRow].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  assert.deepEqual((await links(1)).map((one) => one.text), [first], 'the split path is joined back whole');
  assert.deepEqual((await links(2)).map((one) => one.text), [second], 'the continuation row links the path it holds itself');
});

test('paths a listing splits across columns are joined back per column', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(['src/foo/bar.ts', 'lib/bar/index.ts'])),
    activate: (...location) => clicks.push(location),
  });
  await new Promise((resolve) => term.write(['src/foo/ba   lib/bar/in', 'r.ts         dex.ts'].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const found = await links(1);
  assert.deepEqual(found.map((one) => one.text).sort(), ['lib/bar/index.ts', 'src/foo/bar.ts'], 'the row both columns start on carries both');
  assert.deepEqual(await links(2), [], 'the row that carries the rest of them holds no path of its own');
  const left = found.find((one) => one.text === 'src/foo/bar.ts');
  const right = found.find((one) => one.text === 'lib/bar/index.ts');
  assert.deepEqual(left.range, { start: { x: 1, y: 1 }, end: { x: 4, y: 2 } }, 'the left column links its own cells');
  assert.deepEqual(right.range, { start: { x: 14, y: 1 }, end: { x: 19, y: 2 } }, 'the right column links its own cells');
  left.activate({ metaKey: true });
  right.activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/foo/bar.ts', undefined, undefined], ['lib/bar/index.ts', undefined, undefined]]);
});

test('every cell of a markdown table is a link from the row its path starts on', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const paths = [
    'packages/alpha/src/components/Button.tsx',
    'packages/beta/src/hooks/useThing.ts',
    'packages/gamma/src/components/Other.tsx',
    'packages/delta/src/hooks/useOther.ts',
  ];
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(paths)),
    activate: (...location) => clicks.push(location),
  });

  // Two rows of cells, each cell holding a path the column is too narrow for, so every cell takes two rows.
  const printedRow = (left, right) => `│ ${left.padEnd(23)} │ ${right.padEnd(21)} │`;
  await new Promise((resolve) => term.write([
    printedRow('packages/alpha/src/comp', 'packages/beta/src/hoo'),
    printedRow('onents/Button.tsx', 'ks/useThing.ts'),
    printedRow('packages/gamma/src/comp', 'packages/delta/src/ho'),
    printedRow('onents/Other.tsx', 'oks/useOther.ts'),
  ].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const first = await links(1);
  assert.deepEqual(first.map((one) => one.text), [paths[0], paths[1]], 'the first row of cells links both of its columns');
  assert.deepEqual(first[0].range, { start: { x: 3, y: 1 }, end: { x: 19, y: 2 } }, 'the left column links its own cells');
  assert.deepEqual(first[1].range, { start: { x: 29, y: 1 }, end: { x: 42, y: 2 } }, 'the right column links its own cells');
  assert.deepEqual(await links(2), [], 'the row that carries the rest of them holds no path of its own');
  const second = await links(3);
  assert.deepEqual(second.map((one) => one.text), [paths[2], paths[3]], 'the second row of cells links both of its columns');
  assert.deepEqual(second[0].range, { start: { x: 3, y: 3 }, end: { x: 18, y: 4 } });
  assert.deepEqual(second[1].range, { start: { x: 29, y: 3 }, end: { x: 43, y: 4 } });
  assert.deepEqual(await links(4), []);
  for (const link of [...first, ...second]) link.activate({ metaKey: true });
  assert.deepEqual(clicks, paths.map((path) => [path, undefined, undefined]), 'every cell opens the path it holds');
});

test('the deepest reading of a wrapped path wins over a shorter one that also exists', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  registerFileLinks(term, {
    resolve: machine(new Set(['src/foo', 'src/foo/bar.ts'])),
    activate: () => {},
  });
  await new Promise((resolve) => term.write(['src/foo', '/bar.ts'].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  assert.deepEqual((await links(1)).map((one) => one.text), ['src/foo/bar.ts'], 'the longer reading is the link, not the shorter one that also exists');
  assert.deepEqual(await links(2), [], 'and the row that carries the rest of it holds no path of its own');
});

test('a line suffix a wrap cuts in two is joined back to the path it follows', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(['src/main.ts'])),
    activate: (...location) => clicks.push(location),
  });
  // The row ends inside the suffix: the colon stays on the first row, the range and the full stop are on the second.
  await new Promise((resolve) => term.write(['src/main.ts:', '34-56.'].join('\r\n'), resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const [link] = await links(1);
  assert.equal(link?.text, 'src/main.ts:34-56.', 'the suffix is joined back as it is printed');
  assert.deepEqual(link.range, { start: { x: 1, y: 1 }, end: { x: 6, y: 2 } }, 'and the link covers both rows');
  link.activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/main.ts', 34, undefined]], 'the event carries the line the suffix starts at');
  assert.deepEqual(await links(2), [], 'the row that carries the rest of it holds no path of its own');
});

test('the punctuation printed after a path is not part of it', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 60, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(['src/main.ts', 'lib/bar.ts'])),
    activate: (...location) => clicks.push(location),
  });
  await new Promise((resolve) => term.write('see src/main.ts, and lib/bar.ts:34.\r\n', resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const found = await links(1);
  assert.deepEqual(found.map((one) => one.text), ['src/main.ts,', 'lib/bar.ts:34.'], 'the printed runs are the links');
  found[0].activate({ metaKey: true });
  found[1].activate({ metaKey: true });
  assert.deepEqual(clicks, [['src/main.ts', undefined, undefined], ['lib/bar.ts', 34, undefined]], 'and each opens the path without the punctuation');
});

test('a path the machine holds is a link, and a name that only starts one is not', async (t) => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => term.dispose());
  let provider;
  term.registerLinkProvider = (one) => { provider = one; return { dispose() {} }; };
  const clicks = [];
  registerFileLinks(term, {
    resolve: machine(new Set(['configs', 'src/main.ts'])),
    activate: (...location) => clicks.push(location),
  });
  // `conf` only starts `configs`: it is looked up so that a row below can complete it, and it is no link.
  await new Promise((resolve) => term.write('configs src/main.ts conf\r\n', resolve));
  const links = (row) => new Promise((resolve) => provider.provideLinks(row, resolve));
  const found = await links(1);
  assert.deepEqual(found.map((one) => one.text), ['configs', 'src/main.ts'], 'both paths the machine holds are links');
  found[0].activate({ metaKey: true });
  assert.deepEqual(clicks, [['configs', undefined, undefined]]);
});

test('an OSC 8 link hands any scheme URI over whole, and a path to its file', async () => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const { term } = lineBuffer('', 24);
  const clicks = [];
  registerFileLinks(term, {
    resolve: async () => ({}),
    activate: (target, line, column) => clicks.push([target, line, column]),
  });
  const handler = term.options.linkHandler;
  handler.activate({ metaKey: false }, 'https://example.com/a');
  assert.deepEqual(clicks, [], 'a click on its own opens nothing');
  handler.activate({ metaKey: true }, 'https://example.com/a');
  handler.activate({ metaKey: true }, 'custom+v1://anything/at-all');
  handler.activate({ metaKey: true }, '/home/user/main.rs:3');
  handler.activate({ metaKey: true }, 'javascript:alert(1)');
  assert.deepEqual(clicks, [
    ['https://example.com/a', undefined, undefined],
    ['custom+v1://anything/at-all', undefined, undefined],
    ['/home/user/main.rs', 3, undefined],
  ]);
});

test('scheme links printed as text become links of their own', async () => {
  const { registerFileLinks } = await import('../file-links/links.ts');
  const printed = 'run cgi://scripts/gen.sh?x=1 now, exec://git%20status; custom://view/a?tab=1 and x+y://q.';
  const wrapped = lineBuffer(printed, printed.length);
  const clicks = [];
  registerFileLinks(wrapped.term, {
    resolve: async () => ({}),
    activate: (...args) => clicks.push(args),
  });
  const found = await wrapped.links(1);
  assert.deepEqual(found.map((one) => one.text), [
    'cgi://scripts/gen.sh?x=1',
    'exec://git%20status;',
    'custom://view/a?tab=1',
    'x+y://q.',
  ]);
  for (const link of found) link.activate({ metaKey: true });
  assert.deepEqual(clicks, [
    ['cgi://scripts/gen.sh?x=1'],
    ['exec://git%20status'],
    ['custom://view/a?tab=1'],
    ['x+y://q'],
  ]);
  // A scheme with nothing after `://` is not a link, and punctuation after a link is not part of its target.
  const invalid = lineBuffer('exec:// cgi:// custom://x?y=1.', 60);
  const links = await (async () => {
    const calls = [];
    registerFileLinks(invalid.term, {
      resolve: async () => ({}),
      activate: (...args) => calls.push(args),
    });
    return { found: await invalid.links(1), calls };
  })();
  assert.deepEqual(links.found.map((one) => one.text), ['custom://x?y=1.']);
  links.found[0].activate({ metaKey: true });
  assert.deepEqual(links.calls, [['custom://x?y=1']]);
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
// always mark the screen, so this waits the look out rather than for a mark to appear. xterm asks for the links of a
// line only when the pointer comes to a cell it was not on, so the pointer goes by the neighbouring row on its way back.
const hover = async (page, row, at) => {
  const [x, y] = await point(page, row, at);
  const cellHeight = await page.evaluate((selector) => document.querySelector(`${selector} .xterm-screen`).clientHeight / document.querySelectorAll(`${selector} .xterm-rows > div`).length, ACTIVE_TERMINAL);
  await page.mouse.move(0, 0);
  await page.mouse.move(x, row > 0 ? y - cellHeight : y + cellHeight);
  await page.mouse.move(x, y);
  await page.waitForTimeout(500);
};

// Waits until every one of these rows shows a link, hovering what `act` names on each round.
const revealed = (page, rows, act) => until(async () => {
  const { links } = await drawn(page);
  return rows.every((at) => links[at]);
}, { act });

test('a path the terminal wrapped is one link from the row it starts on, and the wrap follows a resize', { timeout: 180000 }, () => withHome('wangcai-links', lists, async ({ home, open }) => {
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
  // The pointer finds the path as a link on the row it starts on, and on no row below it.
  await hover(page, wrapped.first, 1);
  assert.deepEqual(await linked(page), [], 'the path stays text while Command is not held');
  await page.keyboard.down('Meta');
  await revealed(page, covers(wrapped), () => hover(page, wrapped.first, 1));
  assert.deepEqual(await linked(page), covers(wrapped), 'Command reveals the one link across the rows the path covers');
  assert.equal((await drawn(page)).links.join(''), path, 'the link is the whole path');
  await hover(page, wrapped.last, 1);
  assert.deepEqual(await linked(page), [], 'a row the path continues on is not a link of its own');

  // A resize rewraps the buffer: the link has to cover the rows the path has now, not the old ones.
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(560, 800));
  await until(async () => (await drawn(page)).rows.filter((row) => row && path.includes(row)).length !== covers(wrapped).length);
  const rewrapped = await printedBlock(page, path);
  assert.notEqual(covers(rewrapped).length, covers(wrapped).length, 'the resize changes how the path wraps');
  await revealed(page, covers(rewrapped), () => hover(page, rewrapped.first, 1));
  assert.deepEqual(await linked(page), covers(rewrapped), 'the resize links the rows the path wraps now');
  assert.equal((await drawn(page)).links.join(''), path, 'after the resize the link is the path and nothing else');
  await page.keyboard.up('Meta');
}));

test('the wavy line a file link draws skips the blank cells of an indented continuation', { timeout: 180000 }, () => withHome('wangcai-links-wavy', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'skills/code-style/tests/results/20261203-072515';
  mkdirSync(join(home, 'skills/code-style/tests/results'), { recursive: true });
  writeFileSync(join(home, path), '');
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

test('the wavy line stops before the punctuation printed after a path', { timeout: 180000 }, () => withHome('wangcai-links-punctuation', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'skills/code-style/tests/results/20261203-072515';
  mkdirSync(join(home, 'skills/code-style/tests/results'), { recursive: true });
  writeFileSync(join(home, path), '');
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await run(page, `cd '${home}'`);
  await runUntilShown(page, `clear; printf '%s\\n' 'see ${path}, and ${path}.'`, '20261203-072515');
  const marks = () => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .file-link-wavy`)].map((one) => one.dataset.text), ACTIVE_TERMINAL);
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length === 1, { act: () => hover(page, 0, 8) });
  assert.deepEqual(await marks(), [path], 'the wavy covers the path and not the comma after it');
  // The link itself still covers the whole printed run, so the punctuation is a place a pointer can open it from.
  await hover(page, 0, path.length + 4);
  await until(async () => (await marks()).length === 1);
  assert.deepEqual(await marks(), [path], 'and the pointer on the comma finds the same link');
  await page.keyboard.up('Meta');
}));

test('the wavy line stops where the path does when a wrap cuts the line suffix in two', { timeout: 180000 }, () => withHome('wangcai-links-suffix', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'src/main.ts';
  mkdirSync(join(home, 'src'), { recursive: true });
  writeFileSync(join(home, path), '');
  await createWorkspace(page);
  await run(page, 'stty -echo');
  await run(page, `cd '${home}'`);
  // The pad leaves the path one column short of the edge, so its colon ends the row and the wrap puts the rest of the suffix on the next.
  await runUntilShown(page, `clear; printf '%*s' $(( $(tput cols) - ${path.length} - 1 )) ''; printf '%s\\n' '${path}:34-56'`, '34-56');
  const marks = () => page.evaluate((selector) => [...document.querySelectorAll(`${selector} .file-link-wavy`)].map((one) => one.dataset.text), ACTIVE_TERMINAL);
  const at = (await drawn(page)).rows[0].indexOf(path);
  assert.ok(at > 0, 'the path is printed after the pad that puts it at the row edge');
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length > 0, { act: () => hover(page, 0, at + 2) });
  assert.deepEqual(await marks(), [path], 'the wavy covers the path and not the rest of the suffix on the next row');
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
  // The row the line starts on and the one it ends on, wherever the terminal breaks it.
  const first = rows.findIndex((row) => row.includes('| abs |'));
  const last = rows.findLastIndex((row) => row.includes('|'));
  assert.ok(first >= 0 && last > first, 'the bordered path wraps');
  await page.keyboard.down('Meta');
  await until(async () => (await marks()).length > 0, { act: () => hover(page, first, 10) });
  const texts = await marks();
  assert.equal(texts.join(''), path, 'the wavy covers the path and nothing else');
  await page.keyboard.up('Meta');
}));

test('the wavy line shows on the alternate screen, where a full-screen program such as the Codex TUI draws', { timeout: 180000 }, () => withHome('wangcai-links-alt', lists, async ({ home, open }) => {
  const { page } = await open();
  const path = 'skills/code-style/tests/results/20261203-072515';
  mkdirSync(join(home, 'skills/code-style/tests/results'), { recursive: true });
  writeFileSync(join(home, path), '');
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
