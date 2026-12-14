const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Bug: the sync panel reads its numeric <input>s with parseInt/parseFloat and
// `||`, so a negative numerator, a cleared bar count or a zero time signature
// denominator flowed straight into state. `getLoopLength` then produced a
// negative or NaN grid, which breaks phase maths, quantized takes and the
// recording length. The tracker already refuses such values in song files.

const scalesFile = path.resolve(__dirname, '../Modules/scales.js');
const scalesScript = new vm.Script(
    fs.readFileSync(scalesFile, 'utf8') + '\nObject.assign(globalThis, { SyncManager, MetronomeScheduler });',
    { filename: scalesFile }
);

function element(properties = {}) {
    return {
        style: {}, dataset: {}, textContent: '', innerHTML: '',
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        setAttribute() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [],
        checked: false, value: '',
        addEventListener() {}, removeEventListener() {},
        ...properties
    };
}

function createHarness(overrides = {}) {
    const elements = new Map([
        ['syncLoops', element({ checked: true })],
        ['bpmInput', element({ value: '120' })],
        ['timeSigNum', element({ value: '4' })],
        ['timeSigDen', element({ value: '4' })],
        ['numBars', element({ value: '2' })],
        ['syncSource', element({ value: 'master' })],
        ['latencyCorrection', element({ value: '0' })],
        ['fxMixTimeSel', element({ value: '2s' })],
        ['dynamicSnapWindow', element({ value: '0.1' })],
        ['dynamicStartQuantize', element({ checked: true })],
        ['dynamicOptionsPanel', element()]
    ]);

    const audioContext = { currentTime: 10, state: 'running', baseLatency: 0.01, outputLatency: 0.02 };
    const state = {
        audioContext,
        syncEnabled: true,
        syncMode: 'static',
        dynamicSnapWindow: 0.1,
        dynamicStartQuantize: true,
        masterStartTime: 10,
        bpm: 120,
        timeSig: { num: 4, den: 4 },
        bars: 2,
        loopLength: 4,
        inputLatencyMs: 0,
        fxMixTime: '2s',
        countIn: { visual: false, audio: false },
        metronome: { enabled: false, volume: 0.5 },
        loops: [],
        inputs: [],
        samplers: [],
        ...overrides
    };

    const context = {
        console,
        state,
        AudioEngine: {
            get currentTime() { return audioContext.currentTime; },
            resume: async () => true,
            ensureMasterClock: () => true
        },
        EffectManager: { activeTab: -1, updateFxMixTimeUI() {} },
        InputManager: { masterChain: null, masterParams: {} },
        document: {
            head: element(), body: element(), activeElement: null,
            createElement: tag => element({ tagName: String(tag).toUpperCase() }),
            getElementById: id => elements.get(id) || null,
            querySelector: () => null,
            querySelectorAll: () => []
        },
        setTimeout, clearTimeout,
        requestAnimationFrame: () => 0,
        DebugManager: { enabled: false },
        Log: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} }
    };
    context.window = context;
    vm.createContext(context);
    scalesScript.runInContext(context);

    const set = (id, value) => {
        const el = elements.get(id);
        if (el) el.value = String(value);
    };

    return { SyncManager: context.SyncManager, state, elements, set };
}

test('negative time signature and bar values are clamped to a usable grid', () => {
    const { SyncManager, state, set } = createHarness();
    set('timeSigNum', -4);
    set('timeSigDen', 0);
    set('numBars', -2);
    SyncManager.updateSettings();

    assert.equal(state.timeSig.num, 1, 'a negative numerator becomes one beat per bar');
    assert.equal(state.timeSig.den, 1, 'a zero denominator becomes 1');
    assert.equal(state.bars, 1);
    assert.ok(Number.isFinite(state.loopLength) && state.loopLength > 0,
        `loop length must stay positive, got ${state.loopLength}`);
    assert.equal(state.loopLength, 0.5);
});

test('blank and unparsable numeric fields fall back to the defaults', () => {
    const { SyncManager, state, set } = createHarness();
    set('timeSigNum', '');
    set('timeSigDen', 'abc');
    set('numBars', '   ');
    set('latencyCorrection', '');
    SyncManager.updateSettings();

    assert.equal(state.timeSig.num, 4);
    assert.equal(state.timeSig.den, 4);
    assert.equal(state.bars, 2);
    assert.equal(state.inputLatencyMs, 0, 'a cleared latency field must not store NaN');
    assert.equal(state.loopLength, 4);
});

test('absurdly large values are capped instead of producing a giant grid', () => {
    const { SyncManager, state, set } = createHarness();
    set('timeSigNum', 999);
    set('timeSigDen', 1000);
    set('numBars', 100000);
    SyncManager.updateSettings();

    assert.equal(state.timeSig.num, 32);
    assert.equal(state.timeSig.den, 32);
    assert.equal(state.bars, 64);
    assert.equal(state.loopLength, 1024);
});

test('manual latency correction is held inside the supported range', () => {
    const { SyncManager, state, set } = createHarness();

    set('latencyCorrection', -9999);
    SyncManager.updateSettings();
    assert.equal(state.inputLatencyMs, -200);

    set('latencyCorrection', 9999);
    SyncManager.updateSettings();
    assert.equal(state.inputLatencyMs, 500);

    set('latencyCorrection', 12);
    SyncManager.updateSettings();
    assert.equal(state.inputLatencyMs, 12);
});

test('getLoopLength recovers from a NaN or negative stored grid', () => {
    const { SyncManager, state } = createHarness();
    state.bpm = 120;
    state.timeSig = { num: 4, den: 4 };
    state.bars = 2;

    for (const corrupt of [NaN, -2, Infinity, 0]) {
        state.loopLength = corrupt;
        const length = SyncManager.getLoopLength();
        assert.ok(Number.isFinite(length) && length > 0, `corrupt ${corrupt} produced ${length}`);
        assert.equal(length, 4);
    }

    // A corrupt grid state (not just loopLength) still yields a finite length.
    state.loopLength = NaN;
    state.bpm = NaN;
    state.timeSig = { num: -8, den: 0 };
    state.bars = -3;
    const length = SyncManager.getLoopLength();
    assert.ok(Number.isFinite(length) && length > 0, `fallback produced ${length}`);
    assert.equal(length, 0.5);
});
