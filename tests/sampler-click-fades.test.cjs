const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RATE = 44100;
const sourceText = fs.readFileSync(path.join(__dirname, '../Modules/loopTracks.js'), 'utf8');

function closeTo(actual, expected, message) {
    assert.ok(Math.abs(actual - expected) < 1e-6, `${message || 'expected close'}: got ${actual}, want ${expected}`);
}

function createHarness() {
    const sources = [];
    const gains = [];
    const fadeCalls = [];
    const elements = new Map();

    function param(value = 0) {
        return {
            value, events: [],
            cancelScheduledValues(time) { this.events.push(['cancel', time]); },
            setValueAtTime(v, time) { this.events.push(['set', v, time]); },
            linearRampToValueAtTime(v, time) { this.events.push(['linear', v, time]); }
        };
    }

    const context = {
        console: { ...console, warn() {}, error() {} },
        alert() {},
        confirm: () => true,
        document: {
            createElement: () => ({
                type: '', textContent: '', value: '', width: 0, height: 0, style: {},
                setAttribute() {}, appendChild() {}, getContext: () => null,
                querySelector: () => null, querySelectorAll: () => []
            }),
            querySelector: () => null, querySelectorAll: () => [],
            getElementById: id => elements.get(id) || null,
            addEventListener() {},
            head: { appendChild() {} }
        },
        effects: {},
        state: {
            samplers: [], loops: [], customEffects: {}, audioContext: null,
            bpm: 120, timeSig: { num: 4, den: 4 }, syncEnabled: true,
            masterStartTime: 0, isRecording: false
        },
        UIManager: { updateStatus() {} }
    };
    context.state.audioContext = {
        sampleRate: RATE, currentTime: 10,
        destination: { connect() {}, disconnect() {} },
        createBuffer: (channels, length, rate) => ({
            numberOfChannels: channels, length, sampleRate: rate,
            getChannelData: () => new Float32Array(length)
        }),
        createBufferSource() {
            const source = {
                buffer: null, loop: false, playbackRate: param(1), onended: null,
                startedAt: null, stops: [],
                connect() {}, disconnect() {},
                start(t) { this.startedAt = t; },
                stop(t) { this.stops.push(t); }
            };
            sources.push(source);
            return source;
        },
        createGain() {
            const gain = { gain: param(1), connect() {}, disconnect() {} };
            gains.push(gain);
            return gain;
        },
        createStereoPanner: () => ({ pan: param(0), connect() {}, disconnect() {} }),
        createAnalyser: () => ({ fftSize: 256, context: null, connect() {}, disconnect() {} })
    };
    context.window = context;
    context.AudioEngine = {
        get currentTime() { return context.state.audioContext.currentTime; },
        resume: async () => true,
        connectToMaster() {},
        scheduledFade(node, target, start, durationMs) {
            fadeCalls.push({ node, target, start, durationMs });
            if (!node || !node.gain) return;
            const p = node.gain;
            p.cancelScheduledValues(start);
            p.setValueAtTime(p.value, start);
            p.linearRampToValueAtTime(target, start + durationMs / 1000);
        }
    };
    context.setTimeout = () => 1;
    context.clearTimeout = () => {};
    context.setInterval = () => 1;
    context.clearInterval = () => {};

    const script = new vm.Script(sourceText + '\nObject.assign(globalThis, { SamplerTrack, SamplerManager });',
        { filename: 'loopTracks.js' });
    vm.createContext(context);
    script.runInContext(context);
    context.SamplerManager.updateTrackUI = () => {};
    const sampler = new context.SamplerTrack(0);
    sampler.buffer = { duration: 1 };
    context.state.samplers = [sampler];
    return { context, sampler, sources, gains, fadeCalls };
}

test('sampler start ramps gain in from silence instead of stepping to full volume', () => {
    const h = createHarness();
    h.sampler.play(12);
    const gain = h.gains[0];
    assert.deepEqual(gain.gain.events.slice(0, 2), [
        ['set', 0, 12],
        ['linear', 0.8, 12.01]
    ]);
});

test('scheduled sampler stop fades over the final 10ms and still stops on time', () => {
    const h = createHarness();
    h.sampler.play(10);
    h.context.state.audioContext.currentTime = 10.2;
    h.sampler.stop(12);
    const source = h.sources[0];
    const fade = h.fadeCalls.at(-1);
    assert.equal(fade.target, 0);
    closeTo(fade.start, 11.99, 'fade must end on the scheduled stop time');
    assert.equal(fade.durationMs, 10);
    assert.equal(source.stops.at(-1), 12, 'scheduled stop must remain grid-exact');
    assert.equal(h.sampler.state, 'stopping');
});

test('immediate sampler stop fades out and delays the cut by the fade tail', () => {
    const h = createHarness();
    h.sampler.play(10);
    h.context.state.audioContext.currentTime = 10.05;
    h.sampler.stop();
    const source = h.sources[0];
    const fade = h.fadeCalls.at(-1);
    assert.equal(fade.target, 0);
    assert.equal(fade.start, 10.05);
    assert.equal(fade.durationMs, 10);
    closeTo(source.stops.at(-1), 10.06, 'immediate stop keeps audio only for the fade tail');
    assert.equal(h.sampler.state, 'stopped');
});

test('retriggering a pad fades out the previous voice instead of hard-cutting it', () => {
    const h = createHarness();
    h.sampler.play(10);
    const oldSource = h.sources[0];
    const oldGain = h.gains[0];
    h.context.state.audioContext.currentTime = 10.5;
    h.sampler.play(11);
    const newGain = h.gains[1];
    const fade = h.fadeCalls.at(-1);
    assert.equal(fade.node, oldGain);
    assert.equal(fade.target, 0);
    closeTo(fade.start, 10.99, 'old voice fades in the final 10ms before replacement');
    assert.equal(oldSource.stops.at(-1), 11, 'old voice stops on the replacement time');
    assert.deepEqual(newGain.gain.events.slice(0, 2), [
        ['set', 0, 11],
        ['linear', 0.8, 11.01]
    ]);
    assert.equal(h.sources.length, 2);
});

test('an armed pad cancelled before it starts needs no fade and stops at the requested time', () => {
    const h = createHarness();
    h.sampler.play(12);
    const source = h.sources[0];
    const fadeCount = h.fadeCalls.length;
    h.sampler.stop(10.5);
    assert.equal(h.fadeCalls.length, fadeCount, 'a voice that never sounds must not spend a fade');
    assert.deepEqual(source.stops, [10.5]);
});

test('a second immediate stop does not extend the already scheduled fade tail', () => {
    const h = createHarness();
    h.sampler.play(10);
    h.context.state.audioContext.currentTime = 10.05;
    h.sampler.stop();
    const source = h.sources[0];
    h.context.state.audioContext.currentTime = 10.054;
    h.sampler.stop();
    assert.deepEqual(source.stops, [10.06], 'the earlier stop time must not be pushed out');
});

test('rescheduling a future stop earlier moves the fade and stop time earlier', () => {
    const h = createHarness();
    h.sampler.play(10);
    h.context.state.audioContext.currentTime = 10.1;
    h.sampler.stop(12);
    const source = h.sources[0];
    h.context.state.audioContext.currentTime = 10.2;
    h.sampler.stop(10.5);
    const fade = h.fadeCalls.at(-1);
    assert.equal(fade.start, 10.49);
    assert.equal(source.stops.at(-1), 10.5);
});
