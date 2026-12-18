const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourceText = fs.readFileSync(path.join(__dirname, '../Modules/audioEngine.js'), 'utf8');

function createHarness() {
    const buffers = [];
    const context = {
        console,
        document: {
            createElement: () => ({ type: '', textContent: '' }),
            head: { appendChild() {} },
            querySelectorAll: () => [],
            querySelector: () => null,
            getElementById: () => null,
            addEventListener() {}
        },
        navigator: {},
        location: { protocol: 'http:' },
        state: {
            audioContext: {
                sampleRate: 44100,
                createBuffer(channels, length, sampleRate) {
                    const data = Array.from({ length: channels }, () => new Float32Array(length));
                    const buf = {
                        numberOfChannels: channels, length, sampleRate,
                        getChannelData: ch => data[ch]
                    };
                    buffers.push(buf);
                    return buf;
                }
            }
        },
        Log: { debug() {}, warn() {}, info() {}, error() {} },
        window: {},
        setTimeout: () => 1,
        clearTimeout() {},
        setInterval: () => 1,
        clearInterval() {},
        requestAnimationFrame: () => 1
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(sourceText + '\nObject.assign(globalThis, { AudioEngine });', context, { filename: 'audioEngine.js' });
    return { context, buffers };
}

test('createSimpleReverbIR guards NaN or missing duration/sampleRate instead of throwing', () => {
    const { context } = createHarness();
    const AE = context.AudioEngine;

    const up = AE.createSimpleReverbIR(undefined, 1.8, 44100);
    assert.equal(up.sampleRate, 44100);
    assert.equal(up.length, 44100);
    const ch = up.getChannelData(0);
    assert.ok(ch.every(Number.isFinite), 'IR samples must stay finite');

    const nan = AE.createSimpleReverbIR(NaN, NaN, NaN);
    assert.equal(nan.sampleRate, 44100, 'bad sampleRate falls back to the context rate');
    assert.equal(nan.length, 44100, 'bad duration falls back to a 1-second IR');

    const zero = AE.createSimpleReverbIR(0, 1, 44100);
    assert.equal(zero.length, 4410, 'existing 100ms minimum is preserved');

    const huge = AE.createSimpleReverbIR(1e6, 1, 8000);
    assert.equal(huge.length, 30 * 8000, 'runaway durations are capped');
});
