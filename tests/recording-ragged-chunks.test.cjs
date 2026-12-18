const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourceText = fs.readFileSync(path.join(__dirname, '../Modules/loopTracks.js'), 'utf8');

function createHarness() {
    const context = {
        console: { ...console, warn() {}, error() {} },
        document: {
            createElement: () => ({
                type: '', textContent: '', style: {}, setAttribute() {}, appendChild() {},
                getContext: () => null, querySelector: () => null, querySelectorAll: () => []
            }),
            querySelector: () => null, querySelectorAll: () => [],
            getElementById: () => null, addEventListener() {},
            head: { appendChild() {} }
        },
        effects: {},
        state: {
            samplers: [], loops: [], customEffects: {}, audioContext: null,
            bpm: 120, timeSig: { num: 4, den: 4 }, syncEnabled: true,
            masterStartTime: 0, isRecording: false
        }
    };
    context.state.audioContext = {
        sampleRate: 44100, currentTime: 0,
        createBuffer(channels, length, rate) {
            const data = Array.from({ length: channels }, () => new Float32Array(length));
            return {
                numberOfChannels: channels, length, sampleRate: rate,
                getChannelData: ch => data[ch],
                data
            };
        }
    };
    context.window = context;
    context.AudioEngine = { currentTime: 0, scheduledFade() {}, cloneBuffer: b => b };
    context.setTimeout = () => 1;
    context.clearTimeout = () => {};
    context.setInterval = () => 1;
    context.clearInterval = () => {};
    vm.createContext(context);
    vm.runInContext(sourceText + '\nObject.assign(globalThis, { LoopManager });', context, { filename: 'loopTracks.js' });
    return context;
}

test('createBufferFromChunks keeps channels aligned when a chunk misses a channel', () => {
    const context = createHarness();
    const chunks = [
        [Float32Array.from([1, 1, 1, 1]), Float32Array.from([10, 10, 10, 10])],
        [Float32Array.from([2, 2, 2, 2]), null],
        [Float32Array.from([3, 3]), Float32Array.from([30, 30])]
    ];
    const buffer = context.LoopManager.createBufferFromChunks(chunks, 44100);
    assert.ok(buffer);
    assert.equal(buffer.numberOfChannels, 2);
    assert.equal(buffer.length, 10, 'frame count must cover every chunk span');
    assert.deepEqual([...buffer.getChannelData(0)], [1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
    assert.deepEqual([...buffer.getChannelData(1)],
        [10, 10, 10, 10, 0, 0, 0, 0, 30, 30],
        'missing channel data leaves silence in that chunk instead of shifting later chunks left');
});

test('createBufferFromChunks handles ragged channel counts and empty/missing chunks', () => {
    const context = createHarness();
    const chunks = [
        [Float32Array.from([1, 2])],
        null,
        [Float32Array.from([3, 4]), Float32Array.from([30, 40]), Float32Array.from([300, 400])]
    ];
    const buffer = context.LoopManager.createBufferFromChunks(chunks, 48000);
    assert.equal(buffer.numberOfChannels, 3);
    assert.equal(buffer.length, 4);
    assert.deepEqual([...buffer.getChannelData(0)], [1, 2, 3, 4]);
    assert.deepEqual([...buffer.getChannelData(1)], [0, 0, 30, 40]);
    assert.deepEqual([...buffer.getChannelData(2)], [0, 0, 300, 400]);

    assert.equal(context.LoopManager.createBufferFromChunks([], 44100), null);
    assert.equal(context.LoopManager.createBufferFromChunks([null, []], 44100), null);
});
