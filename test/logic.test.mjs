import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, decide, advice, DEFAULTS } from '../logic.js';

const NOW = Date.parse('2026-12-14T06:30:00Z');
const at = (min) => new Date(NOW + min * 60000).toISOString();

// walkM metres to the first stop, vehicle leaves in depMin, arrives at destination in arrMin.
function itin({ walkM = 520, depMin, arrMin, line = '5', mode = 'BUS', stop = 'Gärtnerstraße', cancelled = false, sched }) {
  return {
    startTime: at(depMin - 7),
    endTime: at(arrMin),
    legs: [
      { mode: 'WALK', distance: walkM, startTime: at(depMin - 7), duration: 420 },
      { mode, displayName: line, startTime: at(depMin), scheduledStartTime: at(sched ?? depMin), realTime: true, cancelled, from: { name: stop, lat: 53.585, lon: 9.969 } },
      { mode: 'WALK', distance: 200, startTime: at(arrMin - 3), duration: 180 },
    ],
  };
}
const status = (depMin, walkM = 520) => assess(itin({ walkM, depMin, arrMin: depMin + 20 }), NOW).status;

test('pace verdict follows time left for the 520 m walk (400 s at normal pace)', () => {
  assert.equal(status(15), 'wait'); // plenty of time
  assert.equal(status(7.5), 'go'); // 430 s after buffer: leave now
  assert.equal(status(6), 'hurry'); // 340 s: needs 1.53 m/s
  assert.equal(status(4.5), 'run'); // 250 s: needs 2.1 m/s
  assert.equal(status(2), 'gone'); // 100 s: needs 5.2 m/s
  assert.equal(status(-1), 'gone');
});

test('slack counts down to the moment I must leave', () => {
  const a = assess(itin({ depMin: 15, arrMin: 35 }), NOW);
  assert.equal(Math.round(a.slack), 15 * 60 - 20 - 400);
  assert.equal(advice(a, NOW, false).title, 'Leave in 8 min');
  assert.equal(advice(a, NOW, true).title, 'No rush — stroll');
});

test('standing at the stop needs no walking buffer', () => {
  assert.equal(status(0.5, 0), 'go');
});

test('GPS progress shrinks the remaining walk', () => {
  const it = itin({ depMin: 4.5, arrMin: 25 });
  assert.equal(assess(it, NOW, DEFAULTS, 1).status, 'run');
  assert.equal(assess(it, NOW, DEFAULTS, 0.5).status, 'go');
});

test('a relaxed ride beats a sprint that only saves a few minutes', () => {
  const plan = {
    itineraries: [
      itin({ depMin: 4.5, arrMin: 30, line: '5' }), // run
      itin({ depMin: 12, arrMin: 33, line: 'U3', mode: 'SUBWAY', stop: 'Hoheluftbrücke' }), // wait
    ],
  };
  const d = decide(plan, NOW);
  assert.equal(d.headline, 'transit');
  assert.equal(d.best.lines[0], 'U3');
  assert.equal(d.groups[1].best.status, 'run');
});

test('but running wins when it saves real time', () => {
  const plan = {
    itineraries: [
      itin({ depMin: 4.5, arrMin: 30, line: '5' }),
      itin({ depMin: 12, arrMin: 45, line: 'U3', mode: 'SUBWAY', stop: 'Hoheluftbrücke' }),
    ],
  };
  assert.equal(decide(plan, NOW).best.status, 'run');
  assert.equal(decide(plan, NOW, { ...DEFAULTS, willRun: false }).best.lines[0], 'U3');
});

test('same route is grouped, missed and cancelled rides are dropped', () => {
  const plan = {
    itineraries: [
      itin({ depMin: 1, arrMin: 21 }), // gone
      itin({ depMin: 9, arrMin: 29, cancelled: true }),
      itin({ depMin: 11, arrMin: 31, sched: 9 }),
      itin({ depMin: 21, arrMin: 41 }),
    ],
  };
  const d = decide(plan, NOW);
  assert.equal(d.groups.length, 1);
  assert.equal(d.best.delayMin, 2);
  assert.equal(d.groups[0].later.length, 1);
  assert.equal(d.missed, 1);
  assert.equal(d.cancelled.length, 1);
});

test('walking the whole way wins when it is about as fast', () => {
  const plan = {
    itineraries: [itin({ depMin: 12, arrMin: 24 })],
    direct: [{ duration: 1500, legs: [{ mode: 'WALK', distance: 1700 }] }], // 21.8 min at 1.3 m/s
  };
  assert.equal(decide(plan, NOW).headline, 'walk');
  plan.direct[0].legs[0].distance = 3000;
  assert.equal(decide(plan, NOW).headline, 'transit');
});
