// The shared reverb bus exists because convolution is the most expensive
// per-drone effect. One wet processor handles every drone with the same IR and
// damping; each drone keeps its own dry/send pair, so per-drone mix, volume,
// mute and solo still work and the summed wet output is mathematically the
// same as summing each drone's private reverb.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../Modules/droneSynth.js'), 'utf8');

function param(value = 0) {
    return {
        value,
        setValueAtTime(v) { this.value = v; },
        cancelScheduledValues() {},
        linearRampToValueAtTime(v) { this.value = v; },
        exponentialRampToValueAtTime(v) { this.value = v; },
        setTargetAtTime(v) { this.value = v; },
    };
}

function gain() {
    return {
        gain: param(1),
        pan: param(0),
        connections: [],
        connect(target) { this.connections.push(target); return target; },
        disconnect(target) {
            if (target) this.connections = this.connections.filter(x => x !== target);
            else this.connections.length = 0;
        },
    };
}

function createHarness() {
    const shared = new Map();
    const audioContext = {
        currentTime: 10,
        sampleRate: 48000,
        state: 'running',
        createGain: () => gain(),
        createAnalyser: () => Object.assign(gain(), { fftSize: 256 }),
        createMediaStreamDestination: () => gain(),
        createBuffer: (channels, length) => ({ length, duration: length / 48000, getChannelData: () => new Float32Array(length) }),
        createBufferSource: () => Object.assign(gain(), { buffer: null, loop: false, start() {}, stop() {} }),
    };

    const helperGraph = {
        loop: { params: {} },
        _getEffectByChar: (char) => ({ Q: 'eq', B: 'reverb', V: 'machineReverb', D: 'delay', T: 'distortion', F: 'fuzz', O: 'overdrive' }[char] || null),
        _createReverb(input) {
            const convolver = gain();
            const dry = gain();
            const wet = gain();
            const output = gain();
            const damp = gain();
            const predelay = gain();
            input.connect(predelay);
            predelay.connect(convolver);
            input.connect(dry);
            convolver.connect(damp);
            damp.connect(wet);
            wet.connect(output);
            dry.connect(output);
            const nodes = [convolver, dry, wet, output, damp, predelay];
            shared.set(nodes, true);
            return { output, input: predelay, dry, wet, nodes };
        },
        _createEffectNode(name, input) {
            const output = gain();
            input.connect(output);
            return { output, nodes: [output] };
        },
        _isConsolidatable(name) {
            return ['distortion', 'fuzz', 'overdrive', 'delay'].indexOf(name) !== -1;
        },
        _createChainWorklet(input, names, target) {
            const node = gain();
            input.connect(node);
            node._chainStageIndex = {};
            const record = { node, stages: [] };
            names.forEach((name, index) => {
                node._chainStageIndex[name] = index;
                record.stages.push({ effectName: name, index, type: 'drive' });
                target.nodeMap[name] = [node];
            });
            target.records.push(record);
            return node;
        },
        detachEffects() {},
        destroyEffects(nodeMap) {
            Object.values(nodeMap || {}).forEach(group => {
                if (Array.isArray(group)) group.forEach(node => { try { node.disconnect(); } catch (e) {} });
            });
        },
    };

    const context = {
        console,
        state: {
            audioContext,
            bpm: 120,
            masterStartTime: 1e-9,
            syncEnabled: false,
            soloState: { active: false },
            inputs: [],
        },
        AudioEngine: {
            get currentTime() { return audioContext.currentTime; },
            scheduledFade() {},
            midiNoteToFrequency: note => 440 * 2 ** ((note - 69) / 12),
        },
        EffectManager: { activeTab: '', applyMixInFade() {} },
        Log: { debug() {}, warn() {}, error() {} },
        document: { getElementById: () => null, activeElement: null },
        effects: {
            reverb: { duration: 1.2, decay: 1.8, damp: 20000, predelay: 0, mix: 0.15, volume: 1 },
            machineReverb: { decay: 4, feedback: 0.4, warp: 0.2, mix: 0.4, lowCut: 100, highCut: 8000 },
            delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
        },
        setTimeout,
        clearTimeout,
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(source + '\nObject.assign(globalThis, { DroneSynth, SynthInstance });', context, { filename: path.join(__dirname, '../Modules/droneSynth.js') });
    const drone = context.DroneSynth;
    drone.helperGraph = helperGraph;
    drone.bus = audioContext.createGain();
    drone.instances = [];
    drone.voicePool = [];
    drone._sharedReverbs.clear();

    function addSynth(id, reverbParams = {}) {
        const synth = new context.SynthInstance(id);
        synth.signalChain = 'QB';
        synth.fxState.reverb = true;
        synth.fxParams.reverb = { duration: 1.2, decay: 1.8, damp: 20000, predelay: 0, mix: 0.15, volume: 1, ...reverbParams };
        if (!synth.fxInput) synth.fxInput = audioContext.createGain();
        drone.instances.push(synth);
        return synth;
    }

    return { context, drone, audioContext, helperGraph, addSynth };
}

test('drones with the same reverb settings share one wet processor', () => {
    const { drone, addSynth, context } = createHarness();
    const a = addSynth(0);
    const b = addSynth(1);

    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);

    assert.equal(drone._sharedReverbs.size, 1, 'one shared reverb for both drones');
    const [entry] = drone._sharedReverbs.values();
    assert.equal(entry.refs, 2);
    assert.ok(a._sharedReverb && b._sharedReverb);
    assert.equal(a._sharedReverb.input, entry.input);
    assert.equal(b._sharedReverb.input, entry.input);
    assert.equal(a.fxChain.nodes.reverb, undefined, 'no private reverb was built');
    assert.equal(b.fxChain.nodes.reverb, undefined);
    assert.ok(a.output.connections.includes(a._sharedReverb.sendGain), 'send is fed post-volume');
    assert.ok(entry.output.connections.includes(drone.bus), 'shared wet goes to the drone bus');
});

test('mix and volume stay per drone and can differ while sharing', () => {
    const { drone, addSynth } = createHarness();
    const a = addSynth(0, { mix: 0.1, volume: 0.5 });
    const b = addSynth(1, { mix: 0.8, volume: 2 });
    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);

    assert.equal(drone._sharedReverbs.size, 1);
    assert.ok(Math.abs(a._sharedReverb.dryGain.gain.value - 0.9 * 0.5) < 1e-9);
    assert.ok(Math.abs(a._sharedReverb.sendGain.gain.value - 0.1 * 0.5) < 1e-9);
    assert.ok(Math.abs(b._sharedReverb.dryGain.gain.value - 0.2 * 2) < 1e-9);
    assert.ok(Math.abs(b._sharedReverb.sendGain.gain.value - 0.8 * 2) < 1e-9);
});

test('changing the IR or damping splits the shared instance', () => {
    const { drone, addSynth } = createHarness();
    addSynth(0, { duration: 1.2, damp: 20000 });
    addSynth(1, { duration: 3.0, damp: 20000 });
    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);
    assert.equal(drone._sharedReverbs.size, 2, 'different reverb settings cannot share a convolver');
});

test('disabling the last reverb releases the shared instance', () => {
    const { drone, addSynth } = createHarness();
    const a = addSynth(0);
    const b = addSynth(1);
    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);
    assert.equal(drone._sharedReverbs.size, 1);

    a.fxState.reverb = false;
    drone.rebuildFxChain(0);
    assert.equal(drone._sharedReverbs.size, 1);
    assert.equal([...drone._sharedReverbs.values()][0].refs, 1);
    assert.equal(a._sharedReverb, null);

    b.fxState.reverb = false;
    drone.rebuildFxChain(1);
    assert.equal(drone._sharedReverbs.size, 0);
    assert.equal(b._sharedReverb, null);
});

test('rebuilding the same drone reuses the shared instance without leaking a reference', () => {
    const { drone, addSynth } = createHarness();
    addSynth(0);
    addSynth(1);
    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);
    drone.rebuildFxChain(0);
    assert.equal(drone._sharedReverbs.size, 1);
    assert.equal([...drone._sharedReverbs.values()][0].refs, 2);
});

test('drones share machineReverb and delay buses by preset while keeping per-track mix', () => {
    const { drone, addSynth, context } = createHarness();
    drone._sharedMachineReverbs.clear();
    drone._sharedDelays.clear();

    const addEffectSynth = (id, chain, fxName, fxState, params) => {
        const synth = addSynth(id);
        synth.signalChain = chain;
        synth.fxState.reverb = false;
        synth.fxState[fxName] = true;
        synth.fxParams[fxName] = Object.assign({}, context.effects[fxName], params || {});
        return synth;
    };

    const m1 = addEffectSynth(0, 'V', 'machineReverb', null, { mix: 0.2 });
    const m2 = addEffectSynth(1, 'V', 'machineReverb', null, { mix: 0.7 });
    drone.rebuildFxChain(0);
    drone.rebuildFxChain(1);
    assert.equal(drone._sharedMachineReverbs.size, 1, 'same machineReverb preset shares one bus');
    assert.ok(m1._sharedMachineReverb && m2._sharedMachineReverb);
    assert.equal(m1.fxChain.nodes.machineReverb, undefined);
    assert.ok(Math.abs(m1._sharedMachineReverb.dryGain.gain.value - 0.8) < 1e-9);
    assert.ok(Math.abs(m1._sharedMachineReverb.sendGain.gain.value - 0.2) < 1e-9);
    assert.ok(Math.abs(m2._sharedMachineReverb.dryGain.gain.value - 0.3) < 1e-9);
    assert.ok(Math.abs(m2._sharedMachineReverb.sendGain.gain.value - 0.7) < 1e-9);

    // Different feedback changes the bus key.
    m2.fxParams.machineReverb.feedback = 0.7;
    drone.rebuildFxChain(1);
    assert.equal(drone._sharedMachineReverbs.size, 2);

    // Delay behaves the same way; synced time keys by resolved BPM.
    const d1 = addEffectSynth(2, 'D', 'delay', null, { mix: 0.3, sync: true, time: 1 });
    const d2 = addEffectSynth(3, 'D', 'delay', null, { mix: 0.6, sync: true, time: 1 });
    drone.rebuildFxChain(2);
    drone.rebuildFxChain(3);
    assert.equal(drone._sharedDelays.size, 1, 'same synced delay shares one bus');
    assert.ok(d1._sharedDelay && d2._sharedDelay);
    assert.equal(d1.fxChain.nodes.delay, undefined);

    context.state.bpm = 90;
    d1.fxParams.delay.time = 1;
    drone.rebuildFxChain(2);
    assert.equal(drone._sharedDelays.size, 2, 'tempo change re-keys the synced delay');
    assert.ok(d1._sharedDelay && d1._sharedDelay.key !== d2._sharedDelay.key);
});

test('nonlinear drone effects stay private even when last', () => {
    const { drone, addSynth, context } = createHarness();
    const synth = addSynth(0);
    synth.signalChain = 'T';
    synth.fxState.reverb = false;
    synth.fxState.distortion = true;
    synth.fxParams.distortion = { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 };
    drone._sharedReverbs.clear();
    drone._sharedMachineReverbs.clear();
    drone._sharedDelays.clear();
    drone.rebuildFxChain(0);
    assert.equal(drone._getSharedEffect(synth), null);
    assert.ok(synth.fxChain.nodes.distortion, 'distortion remains a private chain node');
});

test('drones consolidate a run of per-voice effects into one chain worklet', () => {
    const { drone, addSynth } = createHarness();
    const synth = addSynth(0);
    synth.signalChain = 'TF';
    synth.fxState.reverb = false;
    synth.fxState.distortion = true;
    synth.fxState.fuzz = true;
    synth.fxParams.distortion = { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 };
    synth.fxParams.fuzz = { gain: 20, bias: 0, tone: 3000, volume: 0.5, mix: 1 };

    drone.rebuildFxChain(0);

    assert.equal(synth._chainWorklets.length, 1, 'one worklet for the run');
    assert.equal(synth._chainWorklets[0].stages.length, 2);
    assert.equal(synth.fxChain.nodes.distortion[0], synth.fxChain.nodes.fuzz[0],
        'both effects map to the same node');
});

test('a single drone effect keeps its native node cluster', () => {
    const { drone, addSynth } = createHarness();
    const synth = addSynth(0);
    synth.signalChain = 'T';
    synth.fxState.reverb = false;
    synth.fxState.distortion = true;
    synth.fxParams.distortion = { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 };

    drone.rebuildFxChain(0);

    assert.equal(synth._chainWorklets.length, 0);
});

test('the quality scale lowers the per-synth and total voice budgets', () => {
    const { drone } = createHarness();
    try {
        drone.qualityScale = 1;
        assert.equal(drone._voiceCap(), 16);
        assert.equal(drone._totalVoiceBudget(), 64);
        drone.setQualityScale(0.5);
        assert.equal(drone._voiceCap(), 8);
        assert.equal(drone._totalVoiceBudget(), 32);
        drone.setQualityScale(0.25);
        assert.equal(drone._voiceCap(), 4);
        drone.setQualityScale(1);
        assert.equal(drone._voiceCap(), 16);
    } finally {
        drone.qualityScale = 1;
    }
});

test('the total voice budget steals from the busiest drone first', () => {
    const { drone, addSynth } = createHarness();
    const originalBudget = drone.MAX_TOTAL_VOICES;
    const stolen = [];
    try {
        drone.MAX_TOTAL_VOICES = 4;
        drone.qualityScale = 1;
        const a = addSynth(0);
        const b = addSynth(1);
        a.voices = { v1: {}, v2: {}, v3: {} };
        b.voices = { v4: {} };
        drone.noteOff = (id, voiceId) => stolen.push([id, voiceId]);

        drone._enforceTotalVoices(1);

        assert.equal(drone._voiceCount(), 3, 'one voice stolen to make room');
        assert.equal(stolen.length, 1);
        assert.equal(stolen[0][0], 0, 'the busiest drone gives up the voice');
    } finally {
        drone.MAX_TOTAL_VOICES = originalBudget;
        drone.qualityScale = 1;
        delete drone.noteOff;
    }
});

test('a fading-in drone effect is not consolidated', () => {
    const { drone, addSynth } = createHarness();
    const synth = addSynth(0);
    synth.signalChain = 'TF';
    synth.fxState.reverb = false;
    synth.fxState.distortion = true;
    synth.fxState.fuzz = true;
    synth.fxParams.distortion = { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 };
    synth.fxParams.fuzz = { gain: 20, bias: 0, tone: 3000, volume: 0.5, mix: 1 };

    drone.rebuildFxChain(0, 'distortion', 30);

    assert.equal(synth._chainWorklets.length, 0, 'the run keeps native nodes while fading in');
});

test('lowering the quality scale trims a single overfull drone too', () => {
    const { drone, addSynth } = createHarness();
    try {
        drone.qualityScale = 1;
        drone.noteOff = () => {};
        const synth = addSynth(0);
        synth.voices = {};
        for (let i = 0; i < 16; i++) synth.voices['v' + i] = {};
        drone.setQualityScale(0.5);
        assert.equal(Object.keys(synth.voices).length, 8, 'per-synth cap applied immediately');
    } finally {
        drone.qualityScale = 1;
        delete drone.noteOff;
    }
});
