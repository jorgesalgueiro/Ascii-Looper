// Adaptive render budget: escalate only after sustained pressure, keep the
// level inside the hysteresis band, restore full quality once the load is
// genuinely gone, and never flap on a single spike.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../Modules/renderBudget.js'), 'utf8');

function load(extra = {}) {
    const context = Object.assign({ console, performance: { now: () => 0 } }, extra);
    vm.createContext(context);
    vm.runInContext(source + '\nglobalThis.RenderBudget = RenderBudget;', context);
    const Budget = context.RenderBudget;
    Budget.reset();
    return Budget;
}

test('a brief spike does not escalate', () => {
    const Budget = load();
    Budget.update(0.95, 0);
    Budget.update(0.95, 1000);
    assert.equal(Budget.level, 0);
    Budget.update(0.40, 1500);
    Budget.update(0.40, 9000);
    assert.equal(Budget.level, 0);
});

test('sustained high load escalates after the hold window', () => {
    const Budget = load();
    const changes = [];
    Budget.onLevelChange = (level, scale) => changes.push([level, scale]);
    Budget.update(0.95, 0);
    Budget.update(0.95, 1999);
    assert.equal(Budget.level, 0);
    Budget.update(0.95, 2000);
    assert.equal(Budget.level, 1);
    assert.equal(Budget.qualityScale, 0.5);
    assert.deepEqual(changes, [[1, 0.5]]);
});

test('the hysteresis band neither escalates nor restores', () => {
    const Budget = load();
    Budget.update(0.95, 0);
    Budget.update(0.95, 2000);
    assert.equal(Budget.level, 1);
    // Between LOW and HIGH for a long time: keep the current level.
    for (let t = 3000; t <= 20000; t += 1000) Budget.update(0.80, t);
    assert.equal(Budget.level, 1, 'no restore above LOW');
});

test('escalation waits for the cooldown, then steps again', () => {
    const Budget = load();
    Budget.update(0.95, 0);
    Budget.update(0.95, 2000);
    assert.equal(Budget.level, 1);
    // Sustained high, but inside the cooldown window.
    Budget.update(0.95, 4000);
    assert.equal(Budget.level, 1);
    // After the cooldown plus a fresh hold window it steps again.
    Budget.update(0.95, 10001);
    assert.equal(Budget.level, 2);
    assert.equal(Budget.qualityScale, 0.25);
});

test('the level is capped at the last step', () => {
    const Budget = load();
    let t = 0;
    for (; t <= 60000; t += 500) Budget.update(0.99, t);
    assert.equal(Budget.level, Budget.LEVELS.length - 1);
});

test('sustained low load restores full quality in one step', () => {
    const Budget = load();
    const changes = [];
    Budget.onLevelChange = (level, scale) => changes.push([level, scale]);
    Budget.update(0.95, 0);
    Budget.update(0.95, 2000);
    assert.equal(Budget.level, 1);
    Budget.update(0.50, 3000);
    Budget.update(0.50, 7999);
    assert.equal(Budget.level, 1, 'must stay low for the whole hold');
    Budget.update(0.50, 8000);
    assert.equal(Budget.level, 0);
    assert.equal(Budget.qualityScale, 1);
    assert.deepEqual(changes, [[1, 0.5], [0, 1]]);
});

test('repeated underrun bursts count as pressure even at low render load', () => {
    const Budget = load();
    Budget.reportUnderruns(100, 0); // baseline
    Budget.reportUnderruns(150, 500); // 50 underruns in one poll
    Budget.update(0.30, 600); // treated as above HIGH
    Budget.reportUnderruns(180, 1500); // still bursting: extend the window
    Budget.update(0.30, 2600);
    assert.equal(Budget.level, 1);
});

test('a restarted underrun counter re-baselines instead of flapping', () => {
    const Budget = load();
    Budget.reportUnderruns(500, 0);
    Budget.reportUnderruns(5, 500); // bridge reconnect
    Budget.update(0.30, 600);
    Budget.update(0.30, 3000);
    assert.equal(Budget.level, 0);
});

test('non-finite load samples are ignored', () => {
    const Budget = load();
    Budget.update(0.95, 0);
    Budget.update(NaN, 1500);
    Budget.update(undefined, 1600);
    Budget.update(0.95, 2000);
    assert.equal(Budget.level, 1);
});

test('a dropout from the render monitor counts as pressure', () => {
    const Budget = load();
    Budget.reportDropout(12, 0);
    Budget.update(0.30, 600);
    Budget.reportDropout(12, 1000);
    Budget.update(0.30, 2600);
    assert.equal(Budget.level, 1);
});

test('the render monitor attaches to the master tap and detaches cleanly', () => {
    const created = [];
    class FakeWorklet {
        constructor(context, name) {
            this.name = name;
            this.port = { onmessage: null, postMessage() {} };
            created.push(this);
        }
        connect() {}
        disconnect() {}
    }
    const Budget = load({
        AudioWorkletNode: FakeWorklet,
        AudioEngine: { outputNode: null },
        document: {
            createElement: () => ({ style: {}, setAttribute() {} }),
            head: { appendChild() {} },
        },
    });
    const gains = [];
    const ctx = {
        destination: { connect() {}, disconnect() {} },
        createGain: () => {
            const g = { gain: { value: 1 }, connect() {}, disconnect() {} };
            gains.push(g);
            return g;
        },
    };
    let connectedTo = null;
    const source = { connect: (n) => { connectedTo = n; }, disconnect() {} };

    const monitor = Budget.attachMonitor(ctx, source);
    assert.ok(monitor);
    assert.equal(created.length, 1);
    assert.equal(created[0].name, 'render-monitor-processor');
    assert.equal(connectedTo, created[0], 'tapped from the master bus');
    assert.equal(gains[0].gain.value, 0, 'monitor output is muted');

    created[0].port.onmessage({ data: { type: 'dropout', gapMs: 12 } });
    assert.equal(Budget._underrunUntil, Budget.HOLD_HIGH_MS);

    Budget.detachMonitor();
    assert.equal(Budget._monitor, null);
    assert.equal(created[0].port.onmessage, null);
});

test('the native keep-up ratio only sheds quality when it slips below real time', () => {
    const Budget = load();
    // 1.0 is the healthy steady state (produced == consumed), not 100 % load.
    for (let t = 0; t <= 30000; t += 500) Budget.reportKeepUp(1.0, t);
    assert.equal(Budget.level, 0, 'a healthy native session must not shed quality');

    Budget.reportKeepUp(0.90, 30000);
    Budget.reportKeepUp(0.90, 32000);
    assert.equal(Budget.level, 1, 'a sustained slip below real time is pressure');

    Budget.reportKeepUp(1.0, 33000);
    Budget.reportKeepUp(1.0, 38000);
    assert.equal(Budget.level, 0, 'full quality returns once the ratio recovers');
});

test('a missing keep-up ratio is ignored', () => {
    const Budget = load();
    Budget.reportKeepUp(null, 0);
    Budget.reportKeepUp(undefined, 1000);
    Budget.reportKeepUp(NaN, 2000);
    assert.equal(Budget.level, 0);
});
