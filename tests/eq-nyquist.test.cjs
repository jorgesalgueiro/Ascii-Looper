// The EQ's SVF uses tan(pi * f / sr). Above Nyquist that term changes sign and
// the filter poles leave the unit circle, producing NaN/Inf audio. This was
// reproducible at 22.05 kHz and 32 kHz because the default high-cut is 20 kHz.
const test = require('node:test');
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

function eqProcessorAt(sampleRate) {
    const processors = new Map();
    const worklet = vm.createContext({
        console,
        currentTime: 0,
        currentFrame: 0,
        sampleRate,
        AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } },
        registerProcessor: (name, Processor) => processors.set(name, Processor),
    });
    for (const script of loadWorkletScripts()) {
        if (script.type === 'text/worklet-script') vm.runInContext(script.textContent, worklet);
    }
    const Processor = processors.get('eq-processor');
    assert.ok(Processor, 'eq-processor must register');
    return Processor;
}

function run(Processor, overrides = {}, blocks = 4) {
    const processor = new Processor({ processorOptions: {} });
    const parameters = Object.fromEntries(
        (Processor.parameterDescriptors || []).map(p => [
            p.name,
            new Float32Array([Object.prototype.hasOwnProperty.call(overrides, p.name) ? overrides[p.name] : p.defaultValue ?? 0]),
        ])
    );
    for (let block = 0; block < blocks; block++) {
        const input = [new Float32Array(128), new Float32Array(128)];
        for (let i = 0; i < 128; i++) {
            const value = Math.sin((block * 128 + i) * 0.07) * 0.5;
            input[0][i] = value;
            input[1][i] = value;
        }
        const output = [new Float32Array(128), new Float32Array(128)];
        processor.process([input], [output], parameters);
        for (const channel of output) {
            assert.ok(channel.every(Number.isFinite), `non-finite EQ output at ${block}`);
        }
    }
    return processor;
}

for (const sampleRate of [22050, 32000]) {
    test(`EQ stays finite with the default 20 kHz high-cut at ${sampleRate} Hz`, () => {
        const Processor = eqProcessorAt(sampleRate);
        const processor = run(Processor);
        const limit = sampleRate * 0.49;
        assert.ok(processor.bandFreq[9] <= limit + 1e-6, `high-cut ${processor.bandFreq[9]} must be below Nyquist`);
        assert.ok(processor.bandFreq[8] <= limit + 1e-6, `high-shelf ${processor.bandFreq[8]} must be below Nyquist`);
    });
}

test('every EQ band is clamped below Nyquist at 22.05 kHz', () => {
    const Processor = eqProcessorAt(22050);
    const processor = run(Processor, {
        p1Freq: 22000, p1Gain: 24,
        p2Freq: 22000, p2Gain: 24,
        p3Freq: 22000, p3Gain: 24,
        p4Freq: 22000, p4Gain: 24,
        p5Freq: 22000, p5Gain: 24,
        p6Freq: 22000, p6Gain: 24,
        hsFreq: 22000, hsGain: 24,
        hcFreq: 22000,
    });
    const limit = 22050 * 0.49;
    for (let band = 0; band < 10; band++) {
        assert.ok(processor.bandFreq[band] <= limit + 1e-6, `band ${band} is ${processor.bandFreq[band]}`);
        assert.ok(processor.bandFreq[band] >= 10);
    }
});

test('normal sample rates keep a 20 kHz high-cut unchanged', () => {
    const Processor = eqProcessorAt(48000);
    const processor = run(Processor);
    assert.ok(Math.abs(processor.bandFreq[9] - 20000) < 1e-6);
});
