// Consolidated chain worklets: a run of per-voice effects runs inside one
// process() call, parameters travel over the port, and the graph maps every
// effect in the run to the same node without double-freeing it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const files = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);

function loadWorkletScripts() {
    const scripts = [], noop = () => {};
    const context = {
        console,
        document: {
            readyState: 'loading',
            createElement: () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop }, setAttribute: noop }),
            head: { appendChild: s => scripts.push(s) },
            body: { style: {} },
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: noop,
        },
        localStorage: { getItem: () => null, setItem: noop },
        navigator: {},
        location: { protocol: 'http:' },
        requestAnimationFrame: noop,
        setTimeout: noop,
        setInterval: noop,
        addEventListener: noop,
    };
    context.window = context;
    vm.createContext(context);
    for (const file of files) {
        vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
    }
    return scripts;
}

function chainProcessorAt(sampleRate) {
    const processors = new Map();
    const worklet = vm.createContext({
        console,
        currentTime: 0,
        currentFrame: 0,
        sampleRate,
        AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {}, onmessage: null }; } },
        registerProcessor: (name, Processor) => processors.set(name, Processor),
    });
    for (const script of loadWorkletScripts()) {
        if (script.type === 'text/worklet-script') vm.runInContext(script.textContent, worklet);
    }
    const Processor = processors.get('chain-processor');
    assert.ok(Processor, 'chain-processor must register');
    return Processor;
}

function makeProcessor(Processor, stages) {
    const processor = new Processor({ processorOptions: { stages } });
    return processor;
}

function runBlock(processor, input = null, frames = 128) {
    const inputs = input ? [input.map(channel => {
        const data = new Float32Array(frames);
        data.set(channel.subarray(0, frames));
        return data;
    })] : [[]];
    const output = [new Float32Array(frames), new Float32Array(frames)];
    processor.process(inputs, [output], {});
    return output;
}

function identityTable() {
    const table = new Float32Array(4097);
    for (let i = 0; i < table.length; i++) table[i] = i * 2 / 4096 - 1;
    return table;
}

function constantTable(value) {
    const table = new Float32Array(4097);
    table.fill(value);
    return table;
}

test('drive stage passes mix=0 through untouched and shapes at mix=1', () => {
    const Processor = chainProcessorAt(48000);
    const bypass = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 0, table: constantTable(0.5) },
    ]);
    const input = [new Float32Array(128).fill(0.25)];
    const out = runBlock(bypass, input);
    for (let i = 0; i < 128; i++) assert.ok(Math.abs(out[0][i] - 0.25) < 1e-6, 'mix=0 must be dry');

    const shaped = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 1, table: constantTable(0.5) },
    ]);
    let last;
    for (let block = 0; block < 20; block++) last = runBlock(shaped, input);
    assert.ok(Math.abs(last[0][127] - 0.5) < 1e-3, 'mix=1 must reach the table value');
});

test('delay stage delays by the configured time and feeds back', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'delay', time: 480 / 48000, feedback: 0.5, damp: 20000, mix: 1 },
    ]);
    const impulse = [new Float32Array(128)];
    impulse[0][0] = 1;
    const collected = [];
    for (let block = 0; block < 20; block++) {
        const out = runBlock(processor, block === 0 ? impulse : null);
        collected.push(...out[0]);
    }
    const peak = collected.indexOf(Math.max(...collected));
    assert.equal(peak, 480, 'first echo lands one delay time later');
    assert.ok(Math.abs(collected[480] - 1) < 1e-4);
    assert.ok(collected[960] > 0.1, 'feedback repeats the echo');
    assert.ok(collected[1440] > 0.005, 'repeats continue');
});

test('a param message retimes the delay without a rebuild', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'delay', time: 480 / 48000, feedback: 0, damp: 20000, mix: 1 },
    ]);
    processor._onMessage({ type: 'param', stage: 0, param: 'time', value: 960 / 48000 });
    // The read offset glides to the new time (like delayTime automation);
    // let it settle before measuring.
    for (let block = 0; block < 24; block++) runBlock(processor, null);
    const impulse = [new Float32Array(128)];
    impulse[0][0] = 1;
    const collected = [];
    for (let block = 0; block < 12; block++) {
        const out = runBlock(processor, block === 0 ? impulse : null);
        collected.push(...out[0]);
    }
    const peak = collected.indexOf(Math.max(...collected));
    assert.equal(peak, 960);
});

test('stage order is preserved inside the worklet', () => {
    const Processor = chainProcessorAt(48000);
    const table = new Float32Array(4097);
    for (let i = 0; i < table.length; i++) {
        const x = i * 2 / 4096 - 1;
        table[i] = x >= 0.75 ? 1 : 0;
    }
    const drive = { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 1, table };
    const delay = { type: 'delay', time: 64 / 48000, feedback: 0.5, damp: 20000, mix: 1 };

    const collect = stages => {
        const processor = makeProcessor(Processor, stages);
        const impulse = [new Float32Array(128)];
        impulse[0][0] = 1;
        const out = [];
        for (let block = 0; block < 8; block++) {
            const r = runBlock(processor, block === 0 ? impulse : null);
            out.push(...r[0]);
        }
        return out;
    };

    const driveThenDelay = collect([drive, delay]);
    const delayThenDrive = collect([delay, drive]);
    const peak = (arr, from, to) => Math.max(...arr.slice(from, to));
    assert.ok(peak(driveThenDelay, 60, 100) > 0.2 && peak(delayThenDrive, 60, 100) > 0.2,
        'both orders pass the first echo');
    assert.ok(peak(driveThenDelay, 124, 164) > 0.1,
        'feedback echoes are not reshaped when drive comes first');
    assert.ok(peak(delayThenDrive, 124, 164) < 0.01,
        'drive after delay gates the quieter echo');
    assert.notDeepEqual(driveThenDelay.slice(120, 200), delayThenDrive.slice(120, 200));
});

test('a fade message blends the stage back to dry', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 1, table: constantTable(0.5) },
    ]);
    const input = [new Float32Array(128).fill(0.25)];
    for (let block = 0; block < 10; block++) runBlock(processor, input);
    processor._onMessage({ type: 'fade', stage: 0, ms: 20 });
    let last;
    for (let block = 0; block < 20; block++) last = runBlock(processor, input);
    assert.ok(Math.abs(last[0][127] - 0.25) < 1e-3, 'after the fade only the dry signal remains');
});

// ---------------------------------------------------------------------------
// Graph integration: a run of effects becomes one chain worklet.
// ---------------------------------------------------------------------------

const loopSource = fs.readFileSync(path.join(root, 'Modules/loopTracks.js'), 'utf8');
const sharedSource = fs.readFileSync(path.join(root, 'Modules/sharedEffects.js'), 'utf8');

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

function createGraphHarness() {
    serial = 0;
    const worklets = [];
    class MockAudioWorkletNode {
        constructor(context, name, options) {
            Object.assign(this, makeNode('worklet'));
            this.options = options;
            this.processorName = name;
            this.processorOptions = options && options.processorOptions;
            this.messages = [];
            this.closed = 0;
            this.port = {
                postMessage: (msg) => this.messages.push(msg),
                close: () => { this.closed += 1; },
            };
            worklets.push(this);
        }
    }
    const masterMixer = makeNode('masterMixer');
    const ctx = {
        currentTime: 10,
        sampleRate: 48000,
        state: 'running',
        audioWorklet: {},
        createGain: () => makeNode('gain', { gain: param(1), pan: param(0) }),
        createStereoPanner: () => makeNode('panner', { pan: param(0) }),
        createChannelMerger: () => makeNode('merger'),
        createAnalyser: () => makeNode('analyser', { fftSize: 0, smoothingTimeConstant: 0, getFloatTimeDomainData() {} }),
        createBufferSource: () => makeNode('source', {
            buffer: null, loop: false, loopStart: 0, loopEnd: 0,
            playbackRate: param(1), start() {}, stop() {},
        }),
        createMediaStreamDestination: () => makeNode('mediaStreamDestination', { stream: {} }),
        createWaveShaper: () => makeNode('shaper', { curve: null, oversample: '' }),
        createBiquadFilter: () => makeNode('filter', { frequency: param(0), Q: param(0), type: '' }),
        createDelay: max => makeNode('delay', { delayTime: param(0), maxValue: max }),
        createOscillator: () => makeNode('oscillator', { frequency: param(0), type: '', start() {}, stop() {} }),
        createConvolver: () => makeNode('convolver', { buffer: null }),
    };
    const context = {
        console,
        AudioBuffer: class AudioBuffer {},
        AudioBufferSourceNode: class AudioBufferSourceNode {},
        OscillatorNode: class OscillatorNode {},
        AudioWorkletNode: MockAudioWorkletNode,
        AudioWorkletProcessor: class AudioWorkletProcessor {},
        ScriptProcessorNode: class ScriptProcessorNode {},
        effects: {
            distortion: { amount: 40, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 },
            fuzz: { gain: 45, bias: 0, tone: 3000, volume: 0.5, mix: 1 },
            overdrive: { drive: 8, tone: 6000, volume: 0.9, mix: 1 },
            delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
        },
        AudioEngine: {
            get currentTime() { return ctx.currentTime; },
            connectToMaster(n) { n.connect(masterMixer); },
            scheduledFade(nodeOrParam, target) {
                const p = nodeOrParam && (nodeOrParam.gain || nodeOrParam.pan || nodeOrParam);
                if (p && typeof p === 'object') p.value = target;
            },
            createSimpleReverbIR: () => ({}),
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
            consolidatedEffectChains: true,
            soloState: { active: false },
        },
        setTimeout,
        clearTimeout,
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(sharedSource + '\n' + loopSource + '\nObject.assign(globalThis, { AudioGraph });', context,
        { filename: 'chain-worklet-harness.js' });
    return { context, ctx, worklets, AudioGraph: context.AudioGraph, state: context.state };
}

function buildLoop(context, AudioGraph, overrides = {}) {
    const loop = Object.assign({
        id: 0, signalChain: 'TF',
        params: {
            distortion: { amount: 30, shape: 0.5, tone: 4000, volume: 0.8, mix: 1 },
            fuzz: { gain: 20, bias: 0, tone: 3000, volume: 0.5, mix: 1 },
            overdrive: { drive: 8, tone: 6000, volume: 0.9, mix: 1 },
            delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0, panDepth: 0.8 },
        },
        effects: { distortion: true, fuzz: true },
        volume: 1, pan: 5, wetDestination: null,
        duration: 2, startDelay: 0, playbackRate: 1, effectivePlaybackRate: 1, effectiveVolume: 1,
        audioBuffer: { duration: 2 },
    }, overrides);
    const graph = new AudioGraph(loop, 0);
    graph.immediate = true;
    assert.equal(graph.build(), true);
    return { loop, graph };
}

test('a run of effects builds one chain worklet shared by their node entries', () => {
    const h = createGraphHarness();
    const { graph } = buildLoop(h.context, h.AudioGraph);

    assert.equal(h.worklets.length, 1, 'one worklet for the whole run');
    const worklet = h.worklets[0];
    assert.equal(worklet.processorName, 'chain-processor');
    assert.equal(worklet.options.outputChannelCount, undefined,
        'channel count must follow the input, not force stereo');
    assert.equal(worklet.processorOptions.stages.length, 2);
    assert.equal(worklet.processorOptions.stages[0].type, 'drive');
    assert.equal(worklet.processorOptions.stages[1].type, 'drive');
    assert.equal(graph.nodes.effects.distortion[0], worklet);
    assert.equal(graph.nodes.effects.fuzz[0], worklet);
    assert.equal(graph._getChainStage('distortion').index, 0);
    assert.equal(graph._getChainStage('fuzz').index, 1);

    graph.cleanup();
    assert.equal(worklet.closed, 1, 'the shared worklet port closes exactly once');
});

test('a single consolidatable effect keeps its native node cluster', () => {
    const h = createGraphHarness();
    const { graph } = buildLoop(h.context, h.AudioGraph, {
        signalChain: 'T', effects: { distortion: true },
    });
    assert.equal(h.worklets.length, 0);
    assert.equal(graph._getChainStage('distortion'), null);
    assert.ok(graph.nodes.effects.distortion.length > 1, 'native distortion cluster');
});

test('the shared last effect is not also consolidated', () => {
    const h = createGraphHarness();
    const { graph } = buildLoop(h.context, h.AudioGraph, {
        signalChain: 'TD', effects: { distortion: true, delay: true },
    });
    assert.equal(h.worklets.length, 0, 'delay is shared last, distortion is alone');
    assert.ok(graph._sharedEffect && graph._sharedEffect.effectName === 'delay');
});

test('delay with auto-pan armed stays native', () => {
    const h = createGraphHarness();
    const { graph } = buildLoop(h.context, h.AudioGraph, {
        signalChain: 'DF',
        effects: { delay: true, fuzz: true },
        params: {
            fuzz: { gain: 20, bias: 0, tone: 3000, volume: 0.5, mix: 1 },
            delay: { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, sync: false, panSpeed: 0.5, panDepth: 0.8 },
        },
    });
    assert.equal(h.worklets.length, 0);
    assert.ok(graph.nodes.effects.delay.length >= 6, 'native delay cluster with panner');
});

test('a fading-in effect is not folded into a consolidated run', () => {
    const h = createGraphHarness();
    const { graph } = buildLoop(h.context, h.AudioGraph);
    assert.equal(h.worklets.length, 1, 'initial build consolidates the run');
    graph.rebuild('distortion', 30);
    assert.equal(h.worklets.length, 1, 'the fade-in rebuild keeps native nodes');
});

test('the tone filter is a 12 dB/oct lowpass like the native biquad', () => {
    const Processor = chainProcessorAt(48000);
    const runTone = (tone) => {
        const processor = makeProcessor(Processor, [
            { type: 'drive', preGain: 1, tone, volume: 1, mix: 1, table: identityTable() },
        ]);
        let sum = 0;
        const blocks = 40;
        for (let block = 0; block < blocks; block++) {
            const data = new Float32Array(128);
            for (let i = 0; i < 128; i++) {
                data[i] = Math.sin(2 * Math.PI * 10000 * ((block * 128 + i) / 48000));
            }
            const out = runBlock(processor, [data]);
            if (block >= 20) for (let i = 0; i < 128; i++) sum += out[0][i] * out[0][i];
        }
        return Math.sqrt(sum / (20 * 128));
    };
    const lowTone = runTone(500);
    const highTone = runTone(20000);
    assert.ok(highTone > lowTone * 4, 'a 500 Hz tone must strongly attenuate 10 kHz');
    assert.ok(highTone > 0.2, 'a 20 kHz tone keeps most of a 10 kHz sine');
});

test('the drive mix law blends dry and shaped signal exactly', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 0.5, table: constantTable(0.5) },
    ]);
    const input = [new Float32Array(128).fill(0.25)];
    let last;
    for (let block = 0; block < 20; block++) last = runBlock(processor, input);
    // dry 0.25, wet 0.5 -> 0.375 once the filter has settled.
    assert.ok(Math.abs(last[0][127] - 0.375) < 1e-3);
});

test('extreme parameters and long noisy runs stay finite', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'drive', preGain: 45, tone: 0.0001, volume: 4, mix: 1, table: constantTable(0.9) },
        { type: 'delay', time: 0.01, feedback: 0.95, damp: 1e9, mix: 1 },
        { type: 'drive', preGain: 1, tone: 24000, volume: 1, mix: 1, table: identityTable() },
    ]);
    const output = [new Float32Array(128)];
    for (let block = 0; block < 400; block++) {
        const data = new Float32Array(128);
        for (let i = 0; i < 128; i++) {
            const n = block * 128 + i;
            data[i] = Math.sin(n * 0.13) * 0.7 + Math.sin(n * 0.017) * 0.3;
        }
        const out = runBlock(processor, [data]);
        for (let i = 0; i < 128; i++) {
            assert.ok(Number.isFinite(out[0][i]), `non-finite at block ${block} sample ${i}`);
            assert.ok(Math.abs(out[0][i]) < 100, `runaway at block ${block}`);
        }
    }
});

test('filter coefficients are recomputed only when a parameter changes', () => {
    const Processor = chainProcessorAt(48000);
    const processor = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 4000, volume: 1, mix: 1, table: identityTable() },
    ]);
    const input = [new Float32Array(128).fill(0.1)];
    runBlock(processor, input);
    assert.equal(processor.stages[0].dirty, false, 'first block computes the coefficients');
    processor._onMessage({ type: 'param', stage: 0, param: 'tone', value: 8000 });
    assert.equal(processor.stages[0].dirty, true);
    runBlock(processor, input);
    assert.equal(processor.stages[0].dirty, false, 'next block recomputes once');
});

test('oversampling stays transparent for DC and in-band tones', () => {
    const Processor = chainProcessorAt(48000);

    // DC: the polyphase pair must reconstruct exactly.
    const dc = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 1, table: identityTable() },
    ]);
    let last;
    for (let block = 0; block < 40; block++) last = runBlock(dc, [new Float32Array(128).fill(0.3)]);
    assert.ok(Math.abs(last[0][127] - 0.3) < 1e-3, `DC recovered, got ${last[0][127]}`);

    // 1 kHz sine: in-band gain stays ~1 within 2 %.
    const tone = makeProcessor(Processor, [
        { type: 'drive', preGain: 1, tone: 20000, volume: 1, mix: 1, table: identityTable() },
    ]);
    let sum = 0, count = 0;
    for (let block = 0; block < 120; block++) {
        const data = new Float32Array(128);
        for (let i = 0; i < 128; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * ((block * 128 + i) / 48000));
        const out = runBlock(tone, [data]);
        if (block >= 100) {
            for (let i = 0; i < 128; i++) { sum += out[0][i] * out[0][i]; count++; }
        }
    }
    const rms = Math.sqrt(sum / count);
    const expected = 0.5 / Math.SQRT2;
    assert.ok(Math.abs(rms - expected) / expected < 0.02, `in-band RMS ${rms} vs ${expected}`);
});

test('randomized stage configurations never produce non-finite output', () => {
    const Processor = chainProcessorAt(48000);
    let seed = 1234567;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let config = 0; config < 40; config++) {
        const stages = [];
        const count = 1 + (config % 3);
        for (let s = 0; s < count; s++) {
            if (rnd() < 0.5) {
                const table = new Float32Array(4097);
                const k = 0.5 + rnd() * 50;
                for (let i = 0; i < table.length; i++) {
                    const x = i * 2 / 4096 - 1;
                    table[i] = Math.tanh(k * x) * (rnd() < 0.2 ? 1.5 : 1);
                }
                stages.push({
                    type: 'drive',
                    preGain: 0.1 + rnd() * 60,
                    tone: 10 + rnd() * 30000,
                    volume: rnd() * 4,
                    mix: rnd(),
                    table,
                });
            } else {
                stages.push({
                    type: 'delay',
                    time: rnd() * 0.05,
                    feedback: 0.9,
                    damp: 10 + rnd() * 30000,
                    mix: rnd(),
                });
            }
        }
        const processor = makeProcessor(Processor, stages);
        for (let block = 0; block < 60; block++) {
            const data = new Float32Array(128);
            for (let i = 0; i < 128; i++) {
                data[i] = Math.sin((block * 128 + i) * (0.01 + rnd() * 0.5)) * (rnd() < 0.01 ? 4 : 1);
            }
            const out = runBlock(processor, [data]);
            for (let i = 0; i < 128; i++) {
                assert.ok(Number.isFinite(out[0][i]), `config ${config} block ${block} sample ${i}`);
            }
            if (block % 7 === 0) {
                processor._onMessage({
                    type: 'param', stage: 0,
                    param: stages[0].type === 'drive' ? 'tone' : 'time',
                    value: rnd() * (stages[0].type === 'drive' ? 30000 : 0.05),
                });
            }
        }
    }
});
