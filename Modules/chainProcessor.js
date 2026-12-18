// =============================================
// MODULE: CONSOLIDATED CHAIN PROCESSOR
// =============================================
// One AudioWorklet node can host a whole run of per-voice effects instead of a
// handful of native nodes per effect (waveshaper + biquad + gains, delay +
// feedback + filter + panner + LFO...). Fewer graph edges and fewer AudioParam
// updates mean less per-block work for the render thread on every voice.
//
// The stage list is fixed when the node is created; live parameter changes and
// drive-curve updates arrive over the message port. Everything the processor
// touches per block is preallocated in the constructor: no allocation, no
// logging and no locks on the audio thread. The drive tables themselves are
// generated on the main thread by the existing AudioGraph curve functions and
// copied into a fixed buffer here.
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
class ChainProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.sr = getWorkletSampleRate();
        this.stages = [];
        // 2x oversampling around the drive nonlinearity: a 15-tap
        // Blackman-windowed sinc split into its polyphase branches. Shaping at
        // twice the rate pushes the harmonics that would fold back above
        // Nyquist into the filtered image band instead.
        this.osEvenUp = new Float32Array(8);
        this.osEvenDown = new Float32Array(8);
        this.osCenterUp = 0;
        this.osCenterDown = 0;
        this._designOversampling();
        const opts = (options && options.processorOptions) || {};
        const specs = opts.stages || [];
        for (let i = 0; i < specs.length; i++) {
            const stage = this._makeStage(specs[i]);
            if (stage) this.stages.push(stage);
        }
        this.port.onmessage = (event) => {
            try { this._onMessage(event.data); } catch (e) {}
        };
    }

    _designOversampling() {
        const N = 15;
        const c = (N - 1) / 2;
        const h = new Float64Array(N);
        let sum = 0;
        for (let k = 0; k < N; k++) {
            const d = k - c;
            const sinc = d === 0 ? 1 : Math.sin(Math.PI * d / 2) / (Math.PI * d / 2);
            const t = k / (N - 1);
            const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
            h[k] = sinc * w;
            sum += h[k];
        }
        for (let k = 0; k < N; k++) h[k] /= sum; // unity DC gain for decimation
        for (let j = 0; j < 8; j++) {
            this.osEvenDown[j] = h[2 * j];
            this.osEvenUp[j] = 2 * h[2 * j]; // interpolation needs gain 2
        }
        this.osCenterDown = h[7];
        this.osCenterUp = 2 * h[7];
    }

    _num(value, fallback) {
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    }

    _makeStage(spec) {
        if (!spec) return null;
        if (spec.type === 'drive') {
            const table = new Float32Array(4097);
            if (spec.table && spec.table.length === table.length) table.set(spec.table);
            return {
                type: 'drive',
                table,
                preGain: this._num(spec.preGain, 1),
                tone: this._num(spec.tone, 6000),
                volume: this._num(spec.volume, 1),
                mix: this._num(spec.mix, 1),
                filters: [{ x1: 0, x2: 0, y1: 0, y2: 0 }, { x1: 0, x2: 0, y1: 0, y2: 0 }],
                b0: 0, b1: 0, b2: 0, a1: 0, a2: 0,
                dirty: true,
                // Oversampling histories: input, decimation-even, decimation-odd.
                he: [new Float32Array(8), new Float32Array(8)],
                de: [new Float32Array(8), new Float32Array(8)],
                so: [new Float32Array(8), new Float32Array(8)],
                fade: 1,
                fadeStep: 0,
            };
        }
        if (spec.type === 'delay') {
            // 16 s covers 8 beats at 30 BPM, matching the native DelayNode max.
            const size = Math.ceil(this.sr * 16) + 4;
            const time = this._num(spec.time, 0.375);
            return {
                type: 'delay',
                lines: [new Float32Array(size), new Float32Array(size)],
                writes: [0, 0],
                size,
                time,
                feedback: this._num(spec.feedback, 0.36),
                damp: this._num(spec.damp, 3000),
                mix: this._num(spec.mix, 0.4),
                filters: [{ x1: 0, x2: 0, y1: 0, y2: 0 }, { x1: 0, x2: 0, y1: 0, y2: 0 }],
                b0: 0, b1: 0, b2: 0, a1: 0, a2: 0,
                dirty: true,
                // The read offset glides towards the knob value like the
                // native delayTime AudioParam, so a time change pitches
                // briefly instead of clicking.
                timeSamples: Math.max(1, Math.min(size - 2, time * this.sr)),
                fade: 1,
                fadeStep: 0,
            };
        }
        return null;
    }

    _onMessage(msg) {
        if (!msg) return;
        const stage = this.stages[msg.stage | 0];
        if (!stage) return;

        if (msg.type === 'fade') {
            const ms = Math.max(0, this._num(msg.ms, 0));
            const samples = ms * this.sr / 1000;
            stage.fadeStep = samples > 1 ? 1 / samples : 0;
            if (stage.fadeStep === 0) stage.fade = 0;
            return;
        }
        if (msg.type === 'fadeCancel') {
            stage.fade = 1;
            stage.fadeStep = 0;
            return;
        }
        if (msg.type === 'table') {
            if (stage.type === 'drive' && msg.table && msg.table.length === stage.table.length) {
                stage.table.set(msg.table);
            }
            return;
        }
        if (msg.type !== 'param') return;

        const value = Number(msg.value);
        if (!Number.isFinite(value)) return;

        if (stage.type === 'drive') {
            if (msg.param === 'preGain') stage.preGain = Math.max(0, value);
            else if (msg.param === 'tone') { stage.tone = value; stage.dirty = true; }
            else if (msg.param === 'volume') stage.volume = value;
            else if (msg.param === 'mix') stage.mix = Math.max(0, Math.min(1, value));
            return;
        }
        if (stage.type === 'delay') {
            if (msg.param === 'time') stage.time = Math.max(0, Math.min(16, value));
            else if (msg.param === 'feedback') stage.feedback = Math.max(0, Math.min(0.95, value));
            else if (msg.param === 'damp') { stage.damp = value; stage.dirty = true; }
            else if (msg.param === 'mix') stage.mix = Math.max(0, Math.min(1, value));
        }
    }

    // Per-block coefficient refresh: one trig pair per stage per block, never
    // per sample. Stage parameters only change between blocks.
    _updateLowpass(stage, freq, q) {
        const w0 = 2 * Math.PI * freq / this.sr;
        const cos = Math.cos(w0);
        const alpha = Math.sin(w0) / (2 * q);
        const a0 = 1 + alpha;
        stage.b0 = ((1 - cos) / 2) / a0;
        stage.b1 = (1 - cos) / a0;
        stage.b2 = stage.b0;
        stage.a1 = (-2 * cos) / a0;
        stage.a2 = (1 - alpha) / a0;
    }

    // 12 dB/oct lowpass (RBJ biquad), matching the native BiquadFilterNode the
    // consolidated stage replaces. State is per channel and fixed-size.
    _biquad(stage, c, x) {
        const f = stage.filters[c];
        if (!f) return x;
        const y = stage.b0 * x + stage.b1 * f.x1 + stage.b2 * f.x2 -
            stage.a1 * f.y1 - stage.a2 * f.y2;
        if (!Number.isFinite(y) || Math.abs(y) < 1e-15) {
            f.x1 = 0; f.x2 = 0; f.y1 = 0; f.y2 = 0;
            return 0;
        }
        f.x2 = f.x1; f.x1 = x;
        f.y2 = f.y1; f.y1 = y;
        return y;
    }

    _updateBlock() {
        const nyquist = this.sr * 0.49;
        for (let s = 0; s < this.stages.length; s++) {
            const stage = this.stages[s];
            if (stage.type === 'drive') {
                // Trig only when a knob actually moved, not every block.
                if (!stage.dirty) continue;
                stage.dirty = false;
                const f = Math.max(10, Math.min(nyquist, stage.tone));
                this._updateLowpass(stage, f, 1);
            } else if (stage.type === 'delay') {
                if (stage.dirty) {
                    stage.dirty = false;
                    const f = Math.max(10, Math.min(nyquist, stage.damp));
                    this._updateLowpass(stage, f, 1);
                }
                const target = Math.max(1, Math.min(stage.size - 2, stage.time * this.sr));
                const diff = target - stage.timeSamples;
                if (Math.abs(diff) < 0.5) stage.timeSamples = target;
                else stage.timeSamples += diff * 0.25;
            }
        }
    }

    _shape(stage, v) {
        if (!Number.isFinite(v)) v = 0;
        else if (v > 1) v = 1;
        else if (v < -1) v = -1;
        const idx = (v + 1) * 2048;
        const i0 = idx | 0;
        const frac = idx - i0;
        const table = stage.table;
        const next = i0 + 1 < table.length ? table[i0 + 1] : table[i0];
        return table[i0] + (next - table[i0]) * frac;
    }

    _driveSample(stage, c, x) {
        const dry = x;
        const he = stage.he[c];
        const de = stage.de[c];
        const so = stage.so[c];
        if (!he) return x;

        const v = x * stage.preGain;
        for (let j = 7; j > 0; j--) he[j] = he[j - 1];
        he[0] = v;

        // Interpolate to 2x: even phase from the sinc branch, odd phase is the
        // centre tap (the original sample, delayed).
        let even = 0;
        for (let j = 0; j < 8; j++) even += this.osEvenUp[j] * he[j];
        const odd = this.osCenterUp * he[3];

        // Shape at 2x, then decimate with the same filter at unity gain.
        for (let j = 7; j > 0; j--) de[j] = de[j - 1];
        de[0] = this._shape(stage, even);
        for (let j = 7; j > 0; j--) so[j] = so[j - 1];
        so[0] = this._shape(stage, odd);

        let y = this.osCenterDown * so[4];
        for (let j = 0; j < 8; j++) y += this.osEvenDown[j] * de[j];
        y = this._biquad(stage, c, y);

        const processed = dry * (1 - stage.mix) + y * stage.volume * stage.mix;
        return dry + (processed - dry) * stage.fade;
    }

    _delaySample(stage, c, x) {
        const line = stage.lines[c];
        if (!line) return x;
        const write = stage.writes[c];
        let read = write - stage.timeSamples;
        if (read < 0) read += stage.size;
        const i0 = read | 0;
        const frac = read - i0;
        const i1 = i0 + 1 >= stage.size ? 0 : i0 + 1;
        const delayed = line[i0] + (line[i1] - line[i0]) * frac;

        const filtered = this._biquad(stage, c, delayed);
        line[write] = x + filtered * stage.feedback;
        stage.writes[c] = write + 1 >= stage.size ? 0 : write + 1;

        const processed = x * (1 - stage.mix) + delayed * stage.mix;
        return x + (processed - x) * stage.fade;
    }

    process(inputs, outputs) {
        const output = outputs[0];
        if (!output || output.length === 0 || !output[0]) return true;
        const input = inputs[0];
        const frames = output[0].length;
        const channels = output.length;
        const stages = this.stages;

        this._updateBlock();

        for (let c = 0; c < channels; c++) {
            const inData = (input && input.length) ? (input[c] || (input.length === 1 ? input[0] : null)) : null;
            const outData = output[c];
            for (let i = 0; i < frames; i++) {
                let x = inData ? inData[i] : 0;
                if (!Number.isFinite(x)) x = 0;
                for (let s = 0; s < stages.length; s++) {
                    const stage = stages[s];
                    if (stage.type === 'drive') x = this._driveSample(stage, c, x);
                    else if (stage.type === 'delay') x = this._delaySample(stage, c, x);
                }
                outData[i] = x;
            }
        }

        // Advance the fade ramps once per block (all channels saw this block).
        for (let s = 0; s < stages.length; s++) {
            const stage = stages[s];
            if (stage.fadeStep > 0) {
                stage.fade -= stage.fadeStep * frames;
                if (stage.fade <= 0) { stage.fade = 0; stage.fadeStep = 0; }
            }
        }
        return true;
    }
}
registerProcessor('chain-processor', ChainProcessor);
`;
    document.head.appendChild(el);
})();
