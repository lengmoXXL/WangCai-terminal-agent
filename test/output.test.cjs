const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { Terminal } = require('@xterm/xterm');
const { terminalOutput } = require('../output.ts');

function setup(t) {
  const frames = new Map();
  let id = 0;
  global.requestAnimationFrame = callback => { frames.set(++id, callback); return id; };
  global.cancelAnimationFrame = key => frames.delete(key);
  const draw = () => {
    assert.equal(frames.size, 1);
    const [[key, callback]] = frames;
    frames.delete(key);
    callback();
  };
  const term = new Terminal();
  const writes = [];
  term.write = (data, parsed) => writes.push({ data, parsed });
  const output = terminalOutput(term);
  t.after(() => {
    output.dispose();
    term.dispose();
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
  });
  return { term, output, writes, frames, draw };
}

test('socket reads pause at 128 KiB until only 32 KiB are left unparsed', async t => {
  const { output, writes } = setup(t);
  const packet = new Uint8Array(8192);
  for (let i = 0; i < 15; i++) await output.feed(packet);
  let resumed = false;
  const pause = output.feed(packet).then(() => { resumed = true; });
  assert.deepEqual(writes.map(write => write.data.length), [32768, 32768, 32768, 32768]);
  writes[0].parsed();
  writes[1].parsed();
  await setImmediate();
  assert.equal(resumed, false);
  writes[2].parsed();
  await pause;
  assert.equal(resumed, true);
});

test('tiny packets yield to the next frame without splitting or decoding the stream', async t => {
  const { output, writes, draw } = setup(t);
  const input = Buffer.from('中文\x1b[32mout\x1b[0m\r\n'.repeat(10));
  let pulled = 0;
  const read = async () => {
    for (const byte of input) {
      pulled++;
      const pause = output.feed(Uint8Array.of(byte));
      if (pause) await pause;
    }
  };
  const done = read();
  assert.equal(pulled, 64);
  while (pulled < input.length) {
    draw();
    await setImmediate();
  }
  await done;
  draw();
  assert.deepEqual(Buffer.concat(writes.map(write => write.data)), input);
});

test('hitting both limits in one frame waits for xterm after the frame ends', async t => {
  const { output, writes, draw } = setup(t);
  const packet = new Uint8Array(2048);
  for (let i = 0; i < 63; i++) await output.feed(packet);
  let resumed = false;
  const pause = output.feed(packet).then(() => { resumed = true; });
  draw();
  assert.equal(writes.length, 4);
  writes[0].parsed();
  writes[1].parsed();
  await setImmediate();
  assert.equal(resumed, false);
  writes[2].parsed();
  await pause;
});

test('a single large OSC packet shares the write limit and backpressure with preceding output', async t => {
  const { output, writes, draw } = setup(t);
  const prefix = Buffer.from('before');
  output.feed(prefix);
  draw();
  const packet = Buffer.from('\x1b]999;' + 'x'.repeat(200000) + '\x07after');
  const pause = output.feed(packet);
  assert.equal(writes.reduce((size, write) => size + write.data.length, 0), 128 * 1024);
  for (const write of writes.slice(0, -1)) write.parsed();
  await pause;
  assert.ok(writes.every(write => write.data.length <= 32768));
  assert.deepEqual(Buffer.concat(writes.map(write => write.data)), Buffer.concat([prefix, packet]));
});

test('a snapshot drains previous writes, replaces pending packets and obeys the same watermarks', async t => {
  const { term, output, frames, writes, draw } = setup(t);
  output.feed(Uint8Array.of(1));
  draw();
  output.feed(Uint8Array.of(2));
  const snapshot = Buffer.alloc(180000, 42);
  let finished = false;
  const replay = output.replay(snapshot, 100, 30).then(() => { finished = true; });
  assert.equal(frames.size, 0);
  await setImmediate();
  assert.equal(term.cols, 80);
  writes[0].parsed();
  await setImmediate();
  assert.deepEqual([term.cols, term.rows], [100, 30]);
  assert.equal(writes.length, 5);
  for (const write of writes.slice(1, 4)) write.parsed();
  await setImmediate();
  assert.ok(writes.every(write => write.data.length <= 32768));
  assert.deepEqual(Buffer.concat(writes.slice(1).map(write => write.data)), snapshot);
  assert.equal(finished, false);
  for (const write of writes.slice(4)) write.parsed();
  await replay;
  assert.equal(finished, true);
});

test('disposing a pane releases a blocked reader without writing the rest of a snapshot', async t => {
  const { output, writes } = setup(t);
  const replay = output.replay(new Uint8Array(200000), 80, 24);
  await setImmediate();
  assert.equal(writes.length, 4);
  output.dispose();
  await replay;
  assert.equal(writes.length, 4);
});
