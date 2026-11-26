import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PageTurns } from '../dist/page-turns.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const REFUSED = () => 'refused';

/** A call that logs its start and end, and ends when told to. */
function call(log, name) {
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  return {
    run: async () => { log.push(`${name}+`); await ended; log.push(`${name}-`); return name; },
    end: () => end(),
  };
}

test('a batch sent while another runs is refused at once — not run after it, on whatever the page has become', async () => {
  const turns = new PageTurns();
  const log = [];
  const a = call(log, 'A');
  const b = call(log, 'B');
  const first = turns.batch(a.run, REFUSED);
  await tick();
  assert.equal(turns.busy, true);
  assert.equal(await turns.batch(b.run, REFUSED), 'refused');
  a.end();
  assert.equal(await first, 'A');
  assert.deepEqual(log, ['A+', 'A-']);
  // sent again once the first has ended, it runs
  assert.equal(turns.busy, false);
  const again = turns.batch(b.run, REFUSED);
  b.end();
  assert.equal(await again, 'B');
});

test('a single call sent while a batch runs is refused at once — not run later', async () => {
  const turns = new PageTurns();
  const log = [];
  const a = call(log, 'A');
  const one = call(log, 'one');
  const batch = turns.batch(a.run, REFUSED);
  await tick();
  assert.equal(await turns.single(one.run, REFUSED), 'refused');
  a.end();
  await batch;
  assert.deepEqual(log, ['A+', 'A-']);
  const ran = turns.single(one.run, REFUSED);
  one.end();
  assert.equal(await ran, 'one');
});

test('a batch sent while a single call acts on the page is refused; single calls run side by side', async () => {
  const turns = new PageTurns();
  const log = [];
  const wait = call(log, 'wait');
  const click = call(log, 'click');
  const a = call(log, 'A');
  const done = [turns.single(wait.run, REFUSED), turns.single(click.run, REFUSED)];
  await tick();
  assert.deepEqual(log, ['wait+', 'click+']);
  assert.equal(await turns.batch(a.run, REFUSED), 'refused');
  click.end();
  await tick();
  // one of them still runs
  assert.equal(await turns.batch(a.run, REFUSED), 'refused');
  wait.end();
  await Promise.all(done);
  const batch = turns.batch(a.run, REFUSED);
  a.end();
  assert.equal(await batch, 'A');
});

test('a batch or a call that fails gives the page up all the same', async () => {
  const turns = new PageTurns();
  await assert.rejects(turns.batch(async () => { throw new Error('step failed'); }, REFUSED), /step failed/);
  await assert.rejects(turns.single(async () => { throw new Error('click failed'); }, REFUSED), /click failed/);
  assert.equal(await turns.batch(async () => 'next batch', REFUSED), 'next batch');
  assert.equal(await turns.single(async () => 'next call', REFUSED), 'next call');
});
