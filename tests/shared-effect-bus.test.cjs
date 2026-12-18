// Shared preset-keyed effect buses: identical presets share one processor,
// different presets get separate buses, per-track mix/volume stay independent,
// only the last enabled linear effect is shared, and cleanup/export suspend
// sharing so tails stay complete.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sharedSource = fs.readFileSync(path.join(__dirname, '../Modules/sharedEffects.js'), 'utf8');
const loopSource = fs.readFileSync(path.join(__dirname, '../Modules/loopTracks.js'), 'utf8');

function param(initial = 1) {
    let value = initial;
    return {
        get value() { return value; },
        set value(v) { value = v; },
        setValueAtTime(v) { value = v; },
        setTargetAtTime(v) { value = v; },
        linearRampToValueAtTime(v) { value = v; },
        exponentialRampToValueAtTime(v) { value = v; },
        cancelScheduledValues() {},
    };
}

let serial = 0;
function node(kind, extra = {}) {
    return Object.assign({
        kind,
        name: `${kind}#${++serial}`,
        connections: [],
        connect(target) { this.connections.push(target); return target; },
        disconnect(target) {
            if (target) this.connections = this.connections.filter(x => x !== target);
            else this.connections.length = 0;
        },
    }, extra);
}

function createHarness() {
    serial = 0;
    const destroyed = [];
    const masterMixer = node('masterMixer');
    const ctx = {
        currentTime: 10,
        sampleRate: 48000,
        state: 'running',
        masterMixer,
        createGain: () => node('gain', { gain: param(1), pan: param(0) }),
        createConvolver: () => node('convolver', { buffer: null }),
        createBiquadFilter: () => node('filter', { frequency: param(0), Q: param(0), type: '' }),
        createDelay: max => node('delay', { delayTime: param(0), maxValue: max }),
        createOscillator: () => node('oscillator', { frequency: param(0), type: '', start() {}, stop() {} }),
        createStereoPanner: () => node('panner', { pan: param(0) }),
        createWaveShaper: () => node('shaper', { curve: null, oversample: '' }),
        createAnalyser: () => node('analyser', { fftSize: 0, smoothingTimeConstant: 0, getFloatTimeDomainData() {} }),
        createChannelMerger: () => node('merger'),
        createBufferSource: () => node('source', {
            buffer: null, loop: false, loopStart: 0, loopEnd: 0,
            playbackRate: param(1), start() {}, stop() {},
        }),
        createMediaStreamDestination: () => node('mediaStreamDestination', { stream: {} }),
    };

    const context = {
        console,
        AudioBuffer: class AudioBuffer {},
        AudioBufferSourceNode: class AudioBufferSourceNode {},
        OscillatorNode: class OscillatorNode {},
        AudioWorkletNode: class AudioWorkletNode {},
        ScriptProcessorNode: class ScriptProcessorNode {},
        effects: {
            reverb: { room: 'studio', duration: 1.2, decay: 1.8, damp: 20000, predelay: 0, mix: 0.15, volume: 1 },
            machineReverb: { decay: 4, feedback: 0.4, warp: 0.2, mix: 0.4, lowCut: 100, highCut: 8000 },
            delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
            distortion: { amount: 40, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 },
        },
        AudioEngine: {
            get currentTime() { return ctx.currentTime; },
            connectToMaster(n) { n.connect(masterMixer); },
            scheduledFade(nodeOrParam, target) {
                const p = nodeOrParam && (nodeOrParam.gain || nodeOrParam.pan || nodeOrParam);
                if (p && typeof p === 'object') p.value = target;
            },
            createSimpleReverbIR: (duration, decay, sampleRate) => ({ duration, decay, sampleRate }),
        },
        EffectManager: { applyMixInFade() {} },
        document: {
            createElement: () => ({ type: '', textContent: '', setAttribute() {} }),
            head: { appendChild() {} },
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
        },
        state: {
            audioContext: ctx,
            masterMixer,
            loops: [], samplers: [], customEffects: {}, fxPresets: {}, globalPresets: {},
            syncEnabled: false, bpm: 120, masterStartTime: 0,
            sharedEffectBuses: true,
            soloState: { active: false },
        },
        setTimeout,
        clearTimeout,
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(sharedSource + '\n' + loopSource +
        '\nObject.assign(globalThis, { SharedEffectBus, AudioGraph });', context,
        { filename: 'shared-effect-bus-harness.js' });
    // Observe destruction of shared processor nodes.
    const originalDestroy = context.SharedEffectBus;
    originalDestroy.SHAREABLE && (originalDestroy._testDestroyed = destroyed);
    return { context, ctx, masterMixer, SharedEffectBus: context.SharedEffectBus, AudioGraph: context.AudioGraph, state: context.state, destroyed };
}

function makeLoop(context, overrides = {}) {
    const params = {
        reverb: { room: 'studio', duration: 1.2, decay: 1.8, damp: 12000, predelay: 0.02, mix: 0.3, volume: 1 },
        machineReverb: { decay: 2, feedback: 0.3, warp: 0.2, highCut: 8000, lowCut: 100, mix: 0.4 },
        delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
        distortion: { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 },
    };
    const loop = Object.assign({
        id: 0, index: 0, signalChain: 'B', params,
        effects: { reverb: false, machineReverb: false, delay: false, distortion: false },
        volume: 1, pan: 5, wetDestination: null,
        duration: 2, startDelay: 0, playbackRate: 1, effectivePlaybackRate: 1, effectiveVolume: 1,
        audioBuffer: { duration: 2 },
    }, overrides);
    // Deep-merge knob overrides without losing the other defaults.
    if (overrides.params) {
        loop.params = {
            reverb: Object.assign({}, params.reverb, overrides.params.reverb),
            machineReverb: Object.assign({}, params.machineReverb, overrides.params.machineReverb),
            delay: Object.assign({}, params.delay, overrides.params.delay),
            distortion: Object.assign({}, params.distortion, overrides.params.distortion),
        };
    }
    return loop;
}

function build(context, AudioGraph, overrides) {
    const loop = makeLoop(context, overrides);
    const graph = new AudioGraph(loop, 0);
    graph.immediate = true;
    assert.equal(graph.build(), true);
    return { loop, graph };
}

test('loops with the same preset share one wet processor and keep per-track gains', () => {
    const h = createHarness();
    const a = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'B', effects: { reverb: true },
        params: { reverb: { mix: 0.1, volume: 0.5 } },
    });
    const b = build(h.context, h.AudioGraph, {
        id: 1, signalChain: 'B', effects: { reverb: true },
        params: { reverb: { mix: 0.8, volume: 2 } },
    });

    assert.equal(h.SharedEffectBus.buses.size, 1, 'same preset => one shared reverb');
    const entry = [...h.SharedEffectBus.buses.values()][0];
    assert.equal(entry.refs, 2);
    assert.equal(a.graph.nodes.effects.reverb, undefined, 'no private reverb built');
    assert.equal(b.graph.nodes.effects.reverb, undefined);
    assert.ok(a.graph._sharedEffect && b.graph._sharedEffect);
    assert.equal(a.graph._sharedEffect.input, entry.input);
    assert.equal(b.graph._sharedEffect.input, entry.input);
    assert.ok(entry.output.connections.includes(h.masterMixer), 'shared wet lands on the master');

    // Wet-only shared processor; dry path stays per track.
    const nodes = entry.nodes;
    assert.equal(nodes[1].gain.value, 0, 'shared reverb dry gain forced to 0');
    assert.equal(nodes[2].gain.value, 1, 'shared reverb wet gain forced to 1');
    assert.equal(nodes[3].gain.value, 1, 'shared reverb output volume forced to 1');

    assert.ok(Math.abs(a.graph._sharedEffect.dryGain.gain.value - 0.9 * 0.5) < 1e-9);
    assert.ok(Math.abs(a.graph._sharedEffect.sendGain.gain.value - 0.1 * 0.5) < 1e-9);
    assert.ok(Math.abs(b.graph._sharedEffect.dryGain.gain.value - 0.2 * 2) < 1e-9);
    assert.ok(Math.abs(b.graph._sharedEffect.sendGain.gain.value - 0.8 * 2) < 1e-9);
});

test('different presets get separate buses and updates stay per track', () => {
    const h = createHarness();
    const a = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'B', effects: { reverb: true },
        params: { reverb: { duration: 1.2, mix: 0.2 } },
    });
    const b = build(h.context, h.AudioGraph, {
        id: 1, signalChain: 'B', effects: { reverb: true },
        params: { reverb: { duration: 3.0, mix: 0.4 } },
    });
    assert.equal(h.SharedEffectBus.buses.size, 2, 'different DSP settings cannot share');

    a.loop.params.reverb.mix = 0.6;
    assert.equal(a.graph.updateSharedEffectGains(10, 25), true);
    assert.ok(Math.abs(a.graph._sharedEffect.dryGain.gain.value - 0.4) < 1e-9);
    assert.ok(Math.abs(a.graph._sharedEffect.sendGain.gain.value - 0.6) < 1e-9);
    assert.ok(Math.abs(b.graph._sharedEffect.dryGain.gain.value - 0.6) < 1e-9,
        'the other track keeps its own mix');
});

test('only the last enabled effect is shared; earlier effects stay private', () => {
    const h = createHarness();
    const { graph } = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'BD',
        effects: { reverb: true, delay: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 1);
    const entry = [...h.SharedEffectBus.buses.values()][0];
    assert.equal(entry.effectName, 'delay', 'the last enabled effect is the shared one');
    assert.ok(graph.nodes.effects.reverb, 'earlier reverb remains a private chain node');
    assert.equal(graph.nodes.effects.delay, undefined);
});

test('nonlinear/per-voice effects are never shared', () => {
    const h = createHarness();
    const { graph } = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'T', effects: { distortion: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 0);
    assert.equal(graph._sharedEffect, null);
    assert.ok(graph.nodes.effects.distortion, 'distortion stays a private node');
});

test('machineReverb and delay share by preset key and ignore mix/volume', () => {
    const h = createHarness();
    const m1 = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'V', effects: { machineReverb: true },
        params: { machineReverb: { mix: 0.2 } },
    });
    const m2 = build(h.context, h.AudioGraph, {
        id: 1, signalChain: 'V', effects: { machineReverb: true },
        params: { machineReverb: { mix: 0.7 } },
    });
    assert.equal(h.SharedEffectBus.buses.size, 1, 'machineReverb mix does not split the bus');
    assert.equal([...h.SharedEffectBus.buses.values()][0].effectName, 'machineReverb');
    assert.ok(!m1.graph.nodes.effects.machineReverb && !m2.graph.nodes.effects.machineReverb);

    const d1 = build(h.context, h.AudioGraph, {
        id: 2, signalChain: 'D', effects: { delay: true },
        params: { delay: { mix: 0.2 } },
    });
    const d2 = build(h.context, h.AudioGraph, {
        id: 3, signalChain: 'D', effects: { delay: true },
        params: { delay: { mix: 0.9 } },
    });
    assert.equal(h.SharedEffectBus.buses.size, 2, 'delay gets its own preset-keyed bus');
    assert.equal([...h.SharedEffectBus.buses.values()][1].effectName, 'delay');
    assert.ok(!d1.graph.nodes.effects.delay && !d2.graph.nodes.effects.delay);

    // A synced delay's resolved time changes with BPM, so the key must change.
    const synced = { delay: { sync: true, time: 1 } };
    const key120 = h.SharedEffectBus.shareKey('delay', synced.delay, h.ctx);
    h.state.bpm = 90;
    const key90 = h.SharedEffectBus.shareKey('delay', synced.delay, h.ctx);
    assert.notEqual(key120, key90, 'synced delay key tracks BPM');
    h.state.bpm = 120;
    assert.equal(h.SharedEffectBus.shareKey('delay', synced.delay, h.ctx), key120);
});

test('cleanup releases the last reference and destroys the shared processor', () => {
    const h = createHarness();
    const a = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'V', effects: { machineReverb: true },
    });
    const b = build(h.context, h.AudioGraph, {
        id: 1, signalChain: 'V', effects: { machineReverb: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 1);
    const entry = [...h.SharedEffectBus.buses.values()][0];

    a.graph.cleanup();
    assert.equal(entry.refs, 1);
    assert.equal(h.SharedEffectBus.buses.size, 1, 'second track still uses the bus');
    assert.equal(a.graph._sharedEffect, null);

    b.graph.cleanup();
    assert.equal(h.SharedEffectBus.buses.size, 0, 'bus released with the last track');
    assert.equal(b.graph._sharedEffect, null);
    assert.ok(!entry.output.connections.includes(h.masterMixer), 'bus output disconnected from master');
});

test('suspending sharing builds private effects for exports and reset drops buses', () => {
    const h = createHarness();
    h.SharedEffectBus.setSuspended(true);
    const { graph } = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'B', effects: { reverb: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 0);
    assert.equal(graph._sharedEffect, null);
    assert.ok(graph.nodes.effects.reverb, 'export graph gets a complete private reverb');
    h.SharedEffectBus.setSuspended(false);

    const shared = build(h.context, h.AudioGraph, {
        id: 1, signalChain: 'B', effects: { reverb: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 1);
    h.SharedEffectBus.reset();
    assert.equal(h.SharedEffectBus.buses.size, 0);
    shared.graph.cleanup();
});

test('state.sharedEffectBuses=false opts out of loop sharing', () => {
    const h = createHarness();
    h.state.sharedEffectBuses = false;
    const { graph } = build(h.context, h.AudioGraph, {
        id: 0, signalChain: 'D', effects: { delay: true },
    });
    assert.equal(h.SharedEffectBus.buses.size, 0);
    assert.equal(graph._sharedEffect, null);
    assert.ok(graph.nodes.effects.delay);
});

test('a shared-bus handle only releases its reference once', () => {
    const h = createHarness();
    const make = () => h.SharedEffectBus.acquire({
        effectName: 'reverb',
        params: { room: 'studio' },
        context: h.ctx,
        create: (input) => {
            const output = h.ctx.createGain();
            input.connect(output);
            return { output, nodes: [output], dry: h.ctx.createGain(), wet: h.ctx.createGain() };
        },
        connect: (output) => output.connect(h.masterMixer),
    });
    const a = make();
    const b = make();
    const entry = [...h.SharedEffectBus.buses.values()][0];
    assert.equal(entry.refs, 2);
    h.SharedEffectBus.release(a);
    assert.equal(entry.refs, 1);
    h.SharedEffectBus.release(a); // double release must not drop b's reference
    assert.equal(entry.refs, 1);
    assert.equal(h.SharedEffectBus.buses.size, 1);
    h.SharedEffectBus.release(b);
    assert.equal(h.SharedEffectBus.buses.size, 0);
});
