const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Harmony PSOLA overlaps grains with a Hann window indexed 0..1024. Using
// cos(pi * i / 1024) made a half-Hann that rose from 0 to 1 across the grain
// instead of 0 -> 1 -> 0, leaving a step discontinuity at every grain edge.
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

function harmonyProcessor(sampleRate = 48000) {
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
    const Processor = processors.get('harmony-processor');
    assert.ok(Processor, 'harmony-processor must register');
    return new Processor();
}

test('Harmony PSOLA grains use a full symmetric Hann window', () => {
    const p = harmonyProcessor();
    assert.equal(p.hann.length, 1025);
    assert.ok(Math.abs(p.hann[0]) < 1e-6, `window must start at zero (got ${p.hann[0]})`);
    assert.ok(Math.abs(p.hann[512] - 1) < 1e-6, `window peak must be 1 at centre (got ${p.hann[512]})`);
    assert.ok(Math.abs(p.hann[1024]) < 1e-6, `window must end at zero (got ${p.hann[1024]})`);
    assert.ok(Math.abs(p.hann[256] - 0.5) < 1e-6, `quarter point must be 0.5 (got ${p.hann[256]})`);
    for (let i = 0; i <= 1024; i++) {
        assert.ok(Math.abs(p.hann[i] - p.hann[1024 - i]) < 1e-6, `window must be symmetric at ${i}`);
    }
});
