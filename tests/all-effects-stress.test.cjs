// Worst-case graph: every loop track runs every effect at once. This exercises
// the shared buses, the consolidated chain worklets and the native factories
// together, then rebuilds and tears the whole graph down to prove nothing
// leaks or double-frees. The AudioContext is a fake that records node types.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sharedSource = fs.readFileSync(path.join(__dirname, '../Modules/sharedEffects.js'), 'utf8');
const loopSource = fs.readFileSync(path.join(__dirname, '../Modules/loopTracks.js'), 'utf8');
const droneSource = fs.readFileSync(path.join(__dirname, '../Modules/droneSynth.js'), 'utf8');

function param(initial = 0) {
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
function makeNode(kind, extra = {}) {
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

function effectDefaults() {
    return {
        eq: { lcFreq: 20, lsFreq: 100, lsGain: 0, p1Freq: 1000, p1Gain: 0, p1Q: 0.707,
            p2Freq: 500, p2Gain: 0, p2Q: 0.707, p3Freq: 1000, p3Gain: 0, p3Q: 0.707,
            p4Freq: 2000, p4Gain: 0, p4Q: 0.707, p5Freq: 4000, p5Gain: 0, p5Q: 0.707,
            p6Freq: 8000, p6Gain: 0, p6Q: 0.707, hsFreq: 5000, hsGain: 0, hcFreq: 20000 },
        compressor: { threshold: -16, ratio: 4, knee: 10, attack: 0.01, release: 0.15, gain: 2, mix: 1 },
        arpDelay: { time: 0.4, mix: 0.4, stay: 0, scale: 0, sync: false, amplitude: 1, range: 1,
            humanize: 0, repetitions: 2, panSpeed: 0, panDepth: 0.8 },
        distortion: { amount: 40, shape: 0.5, tone: 5000, volume: 0.8, mix: 1 },
        fuzz: { gain: 45, bias: 0, tone: 3000, volume: 0.5, mix: 1 },
        overdrive: { drive: 8, tone: 6000, volume: 0.9, mix: 1 },
        delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
        reverb: { room: 'studio', duration: 1.2, decay: 1.8, damp: 20000, predelay: 0, mix: 0.15, volume: 1 },
        machineReverb: { decay: 4, feedback: 0.4, warp: 0.2, lowCut: 100, highCut: 8000, mix: 0.4 },
        dusk: { time: 2, grainMix: 0.2, verbMix: 0.4, shimmer: 0.3, haunt: 0.2, grainSize: 0.1,
            panSpeed: 0, panDepth: 0.8 },
        harmony: { mix: 0.5, volume: 1, voices: 2, mode: 0, key: 0, h1: 0, h2: 4, h3: 7, h4: 12, humanize: 0 },
        zigZ: { rate: 1, depth: 0.7, phase: 0 },
        griz: { rate: 4, wave: 1, depth: 0.8, bias: 0.5, drive: 10, vcfMode: 0, makeup: 1, slewLimit: 0, mix: 1 },
    };
}

function createHarness() {
    serial = 0;
    const worklets = [];
    const allNodes = [];
    function track(n) { allNodes.push(n); return n; }
    class MockAudioWorkletNode {
        constructor(context, name, options) {
            Object.assign(this, makeNode('worklet'));
            this.processorName = name;
            this.processorOptions = options && options.processorOptions;
            this.parameterData = options && options.parameterData;
            this.parameters = { get: () => param(0) };
            this.messages = [];
            this.closed = 0;
            this.port = {
                postMessage: (msg) => this.messages.push(msg),
                close: () => { this.closed += 1; },
            };
            worklets.push(this);
            track(this);
        }
    }
    const masterMixer = makeNode('masterMixer');
    const ctx = {
        currentTime: 10,
        sampleRate: 48000,
        state: 'running',
        audioWorklet: {},
        createGain: () => track(makeNode('gain', { gain: param(1), pan: param(0) })),
        createStereoPanner: () => track(makeNode('panner', { pan: param(0) })),
        createChannelMerger: () => track(makeNode('merger')),
        createAnalyser: () => track(makeNode('analyser', { fftSize: 0, smoothingTimeConstant: 0, getFloatTimeDomainData() {} })),
        createBufferSource: () => track(makeNode('source', {
            buffer: null, loop: false, loopStart: 0, loopEnd: 0,
            playbackRate: param(1), start() {}, stop() {},
        })),
        createMediaStreamDestination: () => track(makeNode('mediaStreamDestination', { stream: {} })),
        createWaveShaper: () => track(makeNode('shaper', { curve: null, oversample: '' })),
        createBiquadFilter: () => track(makeNode('filter', { frequency: param(0), Q: param(0), type: '' })),
        createDelay: max => track(makeNode('delay', { delayTime: param(0), maxValue: max })),
        createOscillator: () => track(makeNode('oscillator', { frequency: param(0), type: '', start() {}, stop() {} })),
        createConvolver: () => track(makeNode('convolver', { buffer: null })),
        createDynamicsCompressor: () => track(makeNode('compressor', {
            threshold: param(-16), ratio: param(4), knee: param(10), attack: param(0.01), release: param(0.15),
        })),
    };
    const context = {
        console,
        AudioBuffer: class AudioBuffer {},
        AudioBufferSourceNode: class AudioBufferSourceNode {},
        OscillatorNode: class OscillatorNode {},
        AudioWorkletNode: MockAudioWorkletNode,
        ScriptProcessorNode: class ScriptProcessorNode {},
        effects: effectDefaults(),
        AudioEngine: {
            get currentTime() { return ctx.currentTime; },
            connectToMaster(n) { n.connect(masterMixer); },
            scheduledFade(nodeOrParam, target) {
                const p = nodeOrParam && (nodeOrParam.gain || nodeOrParam.pan || nodeOrParam);
                if (p && typeof p === 'object') p.value = target;
            },
            createSimpleReverbIR: (duration, decay, sampleRate) => ({ duration, decay, sampleRate }),
            getReversedBuffer: b => b,
            midiNoteToFrequency: note => 440 * 2 ** ((note - 69) / 12),
        },
        EffectManager: { activeTab: '', applyMixInFade() {} },
        Log: { debug() {}, warn() {}, error() {} },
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
            consolidatedEffectChains: true,
            soloState: { active: false },
        },
        setTimeout,
        clearTimeout,
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(sharedSource + '\n' + loopSource + '\n' + droneSource +
        '\nObject.assign(globalThis, { SharedEffectBus, AudioGraph, DroneSynth, SynthInstance, Loop });',
        context, { filename: 'all-effects-harness.js' });
    return { context, ctx, masterMixer, worklets, allNodes, SharedEffectBus: context.SharedEffectBus, AudioGraph: context.AudioGraph, state: context.state };
}

const ALL_EFFECTS = ['eq', 'compressor', 'arpDelay', 'distortion', 'fuzz', 'overdrive', 'delay',
    'reverb', 'machineReverb', 'dusk', 'harmony', 'zigZ', 'griz'];
const ALL_CHARS = 'QCATFODBVKZHG'.split('').filter((c, i, a) => a.indexOf(c) === i).join('');

function makeLoop(h, id, chain) {
    const params = effectDefaults();
    const effectsState = {};
    for (const name of ALL_EFFECTS) effectsState[name] = true;
    return {
        id, signalChain: chain, params, effects: effectsState,
        volume: 0.8, pan: 5, wetDestination: h.ctx.createMediaStreamDestination(),
        duration: 2, startDelay: 0, playbackRate: 1, effectivePlaybackRate: 1, effectiveVolume: 1,
        audioBuffer: { duration: 2 },
    };
}

test('every effect on every loop track builds, rebuilds and tears down cleanly', () => {
    const h = createHarness();
    assert.equal(ALL_CHARS.length, 13, 'the chain covers all thirteen effects');

    const loops = [];
    for (let i = 0; i < 10; i++) {
        // Half the tracks end on a shareable effect (shared delay), the rest
        // end on griz so the whole chain stays private.
        const chain = (i % 2 === 0) ? ALL_CHARS + 'D' : ALL_CHARS;
        const loop = makeLoop(h, i, chain);
        h.state.loops.push(loop);
        const graph = new h.AudioGraph(loop, 0);
        graph.immediate = true;
        assert.equal(graph.build(), true, `loop ${i} must build with every effect on`);
        loop.graph = graph;
        loops.push(loop);
    }

    // Every created param must hold a finite value (no NaN leak into the graph).
    for (const node of h.allNodes) {
        for (const key of ['gain', 'pan', 'frequency', 'Q', 'delayTime', 'playbackRate']) {
            if (node[key] && typeof node[key] === 'object' && 'value' in node[key]) {
                assert.ok(Number.isFinite(node[key].value), `${node.name}.${key} is ${node[key].value}`);
            }
        }
    }

    // Tracks ending in delay share one preset-keyed bus.
    assert.equal(h.SharedEffectBus.buses.size, 1);
    const bus = [...h.SharedEffectBus.buses.values()][0];
    assert.equal(bus.refs, 5);
    assert.equal(bus.effectName, 'delay');

    // The T,F,O,D run consolidates into one chain worklet per track.
    const chainWorklets = h.worklets.filter(w => w.processorName === 'chain-processor');
    assert.equal(chainWorklets.length, 10);
    for (const worklet of chainWorklets) {
        assert.ok(worklet.processorOptions.stages.length >= 3,
            'drive run consolidated: ' + worklet.processorOptions.stages.length);
    }

    // Every loop output reaches the master mixer.
    for (const loop of loops) {
        assert.ok(loop.graph.nodes.dryGain.connections.includes(h.masterMixer),
            `loop ${loop.id} dry path reaches the master`);
    }

    // Rebuild every track with the full graph running.
    for (const loop of loops) loop.graph.rebuild();

    // Tear everything down: no bus may survive, every worklet closes once.
    for (const loop of loops) loop.graph.cleanup();
    assert.equal(h.SharedEffectBus.buses.size, 0, 'all buses released');
    for (const worklet of h.worklets) {
        assert.equal(worklet.closed, 1, `${worklet.name} port closed exactly once`);
    }
});

test('every effect on every drone track builds and releases without leaks', () => {
    const h = createHarness();
    const drone = h.context.DroneSynth;
    // The real app's drones build their chains through an AudioGraph helper.
    drone.helperGraph = new h.AudioGraph(new h.context.Loop(-1));
    drone.bus = h.ctx.createGain();
    drone.instances = [];
    drone.voicePool = [];
    ['_sharedReverbs', '_sharedMachineReverbs', '_sharedDelays'].forEach(k => drone[k].clear());

    const synths = [];
    for (let i = 0; i < 10; i++) {
        const synth = new h.context.SynthInstance(i);
        synth.signalChain = ALL_CHARS + (i % 2 === 0 ? 'D' : '');
        synth.fxState = {};
        ALL_EFFECTS.forEach(name => { synth.fxState[name] = true; });
        synth.fxParams = effectDefaults();
        synth.fxInput = h.ctx.createGain();
        synth.wetDestination = h.ctx.createMediaStreamDestination();
        drone.instances.push(synth);
        synths.push(synth);
    }

    for (const synth of synths) drone.rebuildFxChain(synth.id);

    for (const synth of synths) {
        assert.equal(synth._chainWorklets.length, 1, `drone ${synth.id} consolidated its run`);
        assert.ok(synth._chainWorklets[0].stages.length >= 3);
    }
    assert.equal(drone._sharedDelays.size, 1, 'the five shareable endings share one delay bus');
    assert.equal([...drone._sharedDelays.values()][0].refs, 5);

    for (const synth of synths) {
        drone._releaseSharedEffect(synth);
        drone.helperGraph.destroyEffects(synth.fxChain.nodes);
        synth._chainWorklets = [];
    }
    assert.equal(drone._sharedDelays.size, 0, 'all drone delay buses released');
    for (const worklet of h.worklets) {
        assert.equal(worklet.closed, 1, `${worklet.name} port closed exactly once`);
    }
});
