
// =============================================
// MODULE: EFFECTS (EQ)
// =============================================
// Worklet processor source: injected as a <script type="text/worklet-script">
// element so the worklet loader (audioEngine.js) can collect it from the DOM.
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
class EQProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'lcFreq', defaultValue: 20, minValue: 10, maxValue: 22000 },
            { name: 'lsFreq', defaultValue: 100, minValue: 10, maxValue: 22000 },
            { name: 'lsGain', defaultValue: 0, minValue: -24, maxValue: 24 },
            
            { name: 'p1Freq', defaultValue: 1000, minValue: 10, maxValue: 22000 },
            { name: 'p1Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p1Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },
            
            { name: 'p2Freq', defaultValue: 500, minValue: 10, maxValue: 22000 },
            { name: 'p2Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p2Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },

            { name: 'p3Freq', defaultValue: 1000, minValue: 10, maxValue: 22000 },
            { name: 'p3Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p3Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },

            { name: 'p4Freq', defaultValue: 2000, minValue: 10, maxValue: 22000 },
            { name: 'p4Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p4Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },

            { name: 'p5Freq', defaultValue: 4000, minValue: 10, maxValue: 22000 },
            { name: 'p5Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p5Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },

            { name: 'p6Freq', defaultValue: 8000, minValue: 10, maxValue: 22000 },
            { name: 'p6Gain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'p6Q', defaultValue: 0.707, minValue: 0.1, maxValue: 10 },
            
            { name: 'hsFreq', defaultValue: 5000, minValue: 10, maxValue: 22000 },
            { name: 'hsGain', defaultValue: 0, minValue: -24, maxValue: 24 },
            { name: 'hcFreq', defaultValue: 20000, minValue: 10, maxValue: 22000 },
        ];
    }

    constructor() {
        super();
        // 2 Channels x 10 Bands
        this.bands = [[], []];
        for(let c=0; c<2; c++) {
            for(let b=0; b<10; b++) this.bands[c].push(new SVF());
        }
        this.sr = getWorkletSampleRate();
        this.constPI_SR = Math.PI / this.sr;
        // Reusable per-block buffers (no allocation on the audio thread)
        this.coBuf = new Float64Array(8);
        this.bandFreq = new Float64Array(10);
        this.bandGain = new Float64Array(10);
        this.bandQ = new Float64Array(10);
        this.bandType = ['hp','ls','peak','peak','peak','peak','peak','peak','hs','lp'];
        this.bpPrev = new Uint8Array(10);
        this.activeBands = [];
    }

    calcCoeffs(type, freq, gainDb, q) {
        const A = Math.pow(10, gainDb / 40);
        // Above Nyquist, tan(pi*f/sr) turns negative and the SVF poles leave
        // the unit circle (NaN/Inf output). Keep every band just below Nyquist.
        const sr = (this.sr > 0) ? this.sr : 48000;
        const piSr = (this.sr > 0) ? this.constPI_SR : Math.PI / 48000;
        const safeFreq = Number.isFinite(freq) ? freq : 1000;
        const nyquistLimited = Math.max(10, Math.min(safeFreq, sr * 0.49));
        const w = piSr * nyquistLimited;
        const cosW = Math.cos(w);
        const sinW = Math.sin(w);
        
        let g = sinW / cosW; // tan(w)
        let k = 0; 
        
        if (g > 1000) g = 1000; 

        let m0=0, m1=0, m2=0;

        // Coefficients calc based on type
        if (type === 'hp') { // High Pass (Low Cut)
            k = 1/q;
            m0 = 1; m1 = -k; m2 = -1;
        } else if (type === 'ls') { // Low Shelf
            g /= Math.sqrt(A);
            k = 1/q;
            m0 = 1; m1 = k*(A-1); m2 = A*A - 1;
        } else if (type === 'peak') { // Peak
            k = 1 / (q*A);
            m0 = 1; m1 = k*(A*A - 1); m2 = 0;
        } else if (type === 'hs') { // High Shelf
            g *= Math.sqrt(A);
            k = 1/q;
            m0 = A*A; m1 = k*(1-A)*A; m2 = 1 - A*A;
        } else if (type === 'lp') { // Low Pass (High Cut)
            k = 1/q;
            m0 = 0; m1 = 0; m2 = 1;
        }

        const a1 = 1 / (1 + g * (g + k));
        const a2 = g * a1;
        const a3 = g * a2;
        const co = this.coBuf;
        co[0]=g; co[1]=k; co[2]=a1; co[3]=a2; co[4]=a3; co[5]=m0; co[6]=m1; co[7]=m2;
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        const output = outputs[0];
        if (!output || output.length === 0 || !output[0]) return true;
        
        this.sr = getWorkletSampleRate();
        // Pre-calc constant for this block
        this.constPI_SR = Math.PI / this.sr;

        const p = parameters;
        const f = this.bandFreq, gn = this.bandGain, qq = this.bandQ;
        f[0]=p.lcFreq[0]; gn[0]=0; qq[0]=0.707;
        f[1]=p.lsFreq[0]; gn[1]=p.lsGain[0]; qq[1]=0.707;
        f[2]=p.p1Freq[0]; gn[2]=p.p1Gain[0]; qq[2]=p.p1Q[0];
        f[3]=p.p2Freq[0]; gn[3]=p.p2Gain[0]; qq[3]=p.p2Q[0];
        f[4]=p.p3Freq[0]; gn[4]=p.p3Gain[0]; qq[4]=p.p3Q[0];
        f[5]=p.p4Freq[0]; gn[5]=p.p4Gain[0]; qq[5]=p.p4Q[0];
        f[6]=p.p5Freq[0]; gn[6]=p.p5Gain[0]; qq[6]=p.p5Q[0];
        f[7]=p.p6Freq[0]; gn[7]=p.p6Gain[0]; qq[7]=p.p6Q[0];
        f[8]=p.hsFreq[0]; gn[8]=p.hsGain[0]; qq[8]=0.707;
        f[9]=p.hcFreq[0]; gn[9]=0; qq[9]=0.707;

        // Never let a band reach or cross Nyquist. At 22.05/32 kHz the default
        // 20 kHz high-cut is above Nyquist and used to drive the SVF unstable.
        const maxFreq = Math.max(10, this.sr * 0.49);
        for (let b = 0; b < 10; b++) {
            const value = f[b];
            f[b] = Number.isFinite(value) ? Math.max(10, Math.min(maxFreq, value)) : 1000;
        }

        // Coefficients are identical across channels: compute once per block.
        // Shelf/peak bands at 0 dB are unity -> bypass them entirely.
        const act = this.activeBands;
        act.length = 0;
        for (let b = 0; b < 10; b++) {
            const type = this.bandType[b];
            const bypass = (type === 'ls' || type === 'peak' || type === 'hs') && Math.abs(gn[b]) < 0.01;
            if (bypass) {
                if (!this.bpPrev[b]) {
                    // Entering bypass: flush filter state so re-enabling is click-free
                    for (let c = 0; c < this.bands.length; c++) {
                        this.bands[c][b].ic1eq = 0;
                        this.bands[c][b].ic2eq = 0;
                    }
                }
                this.bpPrev[b] = 1;
                continue;
            }
            this.bpPrev[b] = 0;
            this.calcCoeffs(type, f[b], gn[b], qq[b]);
            const co = this.coBuf;
            for (let c = 0; c < this.bands.length; c++) {
                this.bands[c][b].setCoeffs(co[0], co[1], co[2], co[3], co[4], co[5], co[6], co[7]);
            }
            act.push(b);
        }
        const numChannels = output.length;

        for(let c=0; c < numChannels; c++) {
            // Initialize bands if channel count increased dynamically
            while(this.bands.length <= c) {
                const newCh = [];
                for(let b=0; b<10; b++) newCh.push(new SVF());
                this.bands.push(newCh);
                for (let j = 0; j < act.length; j++) {
                    const b = act[j];
                    this.calcCoeffs(this.bandType[b], f[b], gn[b], qq[b]);
                    const co = this.coBuf;
                    newCh[b].setCoeffs(co[0], co[1], co[2], co[3], co[4], co[5], co[6], co[7]);
                }
            }

            // Handle empty input (tail processing)
            const inData = (input && input[c]) ? input[c] : null;
            const outData = output[c];
            
            for (let i = 0; i < outData.length; i++) {
                let s = inData ? inData[i] : 0;
                // Chain only the active (non-unity) filters
                for(let j=0; j<act.length; j++) s = this.bands[c][act[j]].process(s);
                outData[i] = s;
            }
        }
        return true;
    }
}
registerProcessor('eq-processor', EQProcessor);
`;
    document.head.appendChild(el);
})();

// =============================================
// MODULE: EFFECTS (DUSK REVERB)
// =============================================
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
/**
 * Hilbert Transform / Frequency Shifter Helper
 * Implements a phase-difference network for Single Sideband Modulation (SSB)
 * Based on Saike's "cheapest_freq_shifter" logic.
 */
class FreqShifter {
    constructor(sampleRate) {
        this.sr = sampleRate;
        // Quadrature oscillator state (replaces per-sample sin/cos)
        this.cosPh = 1.0;
        this.sinPh = 0.0;
        this.normCounter = 0;
        // 4-stage All-pass filter state for 90-degree phase shift approx
        // Coefficients optimized for audio range
        this.xState = new Float32Array(4).fill(0);
        this.yState = new Float32Array(4).fill(0);
        // Coefficients for the phase splitter (Olli Niemitalo / Bernie Hutchins)
        this.aCoeffs = [0.6923878, 0.9360654332, 0.986629569, 0.998237]; 
        this.bCoeffs = [0.402192116, 0.827124933, 0.96777146, 0.9941675];
    }

    process(input, frequency) {
        // 1. Hilbert Transform (Phase Splitting)
        // We run two parallel all-pass chains. The output difference is ~90 degrees.
        let real = input;
        let imag = input;

        // Chain A (Real)
        for (let i = 0; i < 4; i++) {
             let c = this.aCoeffs[i];
             let y = c * real + this.xState[i];
             this.xState[i] = real - c * y;
             if (Math.abs(this.xState[i]) < 1e-9) this.xState[i] = 0; // Denormal fix
             real = y;
        }
        // Chain B (Imaginary)
        for (let i = 0; i < 4; i++) {
             let c = this.bCoeffs[i];
             let y = c * imag + this.yState[i];
             this.yState[i] = imag - c * y;
             if (Math.abs(this.yState[i]) < 1e-9) this.yState[i] = 0; // Denormal fix
             imag = y;
        }

        // 2. Heterodyning (Modulation)
        // Quadrature oscillator: rotate (cosPh, sinPh) by dt per sample.
        // Uses small-angle approximation for cos(dt) and sin(dt) — accurate
        // to <0.1% for frequencies up to ~2kHz at 44.1kHz (well above the
        // haunt parameter's 880Hz max). Avoids sin()/cos() entirely.
        const dt = (frequency * 2 * Math.PI) / this.sr;
        // Small-angle rotation with cubic terms: at the 880 Hz maximum the
        // first-order version detuned the sideband by ~0.3%; the extra term is
        // effectively free and keeps the shift centered.
        const dt2 = dt * dt;
        const cosDt = 1 - dt2 * 0.5 + dt2 * dt2 / 24;
        const sinDt = dt - dt * dt2 / 6;
        const newCos = this.cosPh * cosDt - this.sinPh * sinDt;
        const newSin = this.sinPh * cosDt + this.cosPh * sinDt;
        this.cosPh = newCos;
        this.sinPh = newSin;
        
        // Periodic normalization to prevent amplitude drift (every 256 samples)
        if (++this.normCounter >= 256) {
            this.normCounter = 0;
            const amp = this.cosPh * this.cosPh + this.sinPh * this.sinPh;
            if (amp > 0) {
                const norm = 1 / Math.sqrt(amp);
                this.cosPh *= norm;
                this.sinPh *= norm;
            }
        }
        
        // Single Sideband Modulation (Down/Up shift)
        // Output = Real * cos - Imag * sin
        return (real * this.cosPh) - (imag * this.sinPh);
    }
}

class DuskProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'verbTime', defaultValue: 1500, minValue: 10, maxValue: 5000 },
            { name: 'grainMix', defaultValue: 0.2, minValue: 0, maxValue: 1 },
            { name: 'verbMix', defaultValue: 0.4, minValue: 0, maxValue: 1 },
            { name: 'shimmer', defaultValue: 0.0, minValue: 0, maxValue: 1 },
            { name: 'haunt', defaultValue: 0.0, minValue: 0, maxValue: 880 },
            { name: 'grainSize', defaultValue: 0.5, minValue: 0.01, maxValue: 1 },
        ];
    }
    constructor() {
        super();
        const sr = getWorkletSampleRate();
        this.bufferSize = sr;
        this.wrap = (i, n) => ((i % n) + n) % n;       
        this.delays = [
            new Float32Array(this.bufferSize), new Float32Array(this.bufferSize),
            new Float32Array(this.bufferSize), new Float32Array(this.bufferSize)
        ];
        const scale = sr / 48000; // Reference tuning sample rate
        this.delayTimes = [1109, 1453, 1777, 2213].map(t => Math.floor(t * scale));
        this.writePtr = 0; // shared by all 4 lines (always advance together)
        this.grainBuffer = new Float32Array(sr * 3);
        this.grainWrite = 0;
        this.grains = [];
        for(let i=0; i<8; i++) {
            this.grains.push({ active: false, pos: 0, speed: 1, life: 0, maxLife: 0 });
        }
        // Precomputed Hanning window for grain shaping (avoids per-sample cos())
        this.winLUT = new Float32Array(1024);
        for (let i = 0; i < 1024; i++) {
            this.winLUT[i] = 0.5 * (1 - Math.cos(2 * Math.PI * (i / 1023)));
        }
        
        // Initialize Frequency Shifters (Stereo)
        this.shifters = [new FreqShifter(sr), new FreqShifter(sr)];
    }
    // Linear Interpolation helper for smooth granular/delay reading
    read(buf, pos) {
        const len = buf.length;
        let idx = Math.floor(pos);
        const frac = pos - idx;
        
        // Optimized wrapping for performance (assuming pos is generally bounded)
        if (idx >= len) idx -= len;
        if (idx < 0) idx += len;
        // Fallback for out-of-bounds safety
        if (idx >= len || idx < 0) idx = ((idx % len) + len) % len;

        const s1 = buf[idx];
        const idx2 = (idx + 1 < len) ? idx + 1 : 0;
        const s2 = buf[idx2];
        return s1 + frac * (s2 - s1);
    }
    process(inputs, outputs, parameters) {
        const output = outputs[0];
        if (!output || !output[0]) return true;

        const outputL = output[0];
        const outputR = (output.length > 1) ? output[1] : null;
        const blockSize = outputL.length;
        
        // Allow processing tails when input is silent/disconnected
        // Use safe access with fallback to 0 per sample to avoid buffer size mismatch
        const input = inputs[0];
        const hasInput = (input && input.length > 0);
        const inL = hasInput ? input[0] : null;
        const inR = (hasInput && input.length > 1 && input[1]) ? input[1] : inL;

        const verbMix = parameters.verbMix[0];
        const grainMix = parameters.grainMix[0];

        // Fast path: effect fully dry -> pure passthrough, no DSP at all
        if (verbMix < 0.001 && grainMix < 0.001) {
            for (let i = 0; i < blockSize; i++) {
                const l = inL ? (inL[i] || 0) : 0;
                outputL[i] = l;
                if (outputR) outputR[i] = (inR ? (inR[i] || 0) : l);
            }
            return true;
        }

        const verbTime = parameters.verbTime[0];
        const shimmerAmt = parameters.shimmer[0];
        const hauntParam = parameters.haunt;
        const isHauntAutomated = hauntParam.length > 1;
        const baseHauntFreq = hauntParam[0];

        const grainSize = parameters.grainSize[0];
        
        // Normalize spawn chance by sample rate (ref: 44.1kHz) to maintain density across devices.
        const spawnChance = (0.0005 * (44100 / getWorkletSampleRate())) / (grainSize + 0.1);

        const sr = getWorkletSampleRate(); 
        // The delay lines are sized in samples for the device rate, so the
        // average delay must scale too or the decay time changes per device.
        const avgDelay = 1500 * (sr / 48000); 
        const feedback = Math.pow(0.001, avgDelay / (verbTime * (sr * 0.001))); 
        const shim = shimmerAmt * 0.12;
        const doGrains = grainMix > 0.001;

        // Block-level grain spawning (one decision per block, not 8 randoms per sample)
        if (doGrains) {
            let budget = spawnChance * blockSize;
            while (budget > 0) {
                if (budget >= 1 || Math.random() < budget) {
                    for (let g = 0; g < this.grains.length; g++) {
                        const grain = this.grains[g];
                        if (!grain.active) {
                            grain.active = true;
                            const offset = Math.floor(100 + Math.random() * (this.grainBuffer.length * 0.8 * grainSize));
                            grain.pos = this.wrap(this.grainWrite - offset, this.grainBuffer.length);
                            grain.maxLife = 2000 + Math.random() * 4000 * grainSize;
                            grain.life = grain.maxLife;
                            grain.speed = 0.5 + Math.random();
                            break;
                        }
                    }
                }
                budget -= 1;
            }
        }

        const win = this.winLUT;
        const WLAST = win.length - 1;
        const gbLen = this.grainBuffer.length;
        
        for (let i = 0; i < blockSize; i++) {
            // Safe input mixing
            let sampleL = inL ? (inL[i] || 0) : 0;
            let sampleR = inR ? (inR[i] || 0) : 0;
            let inMono = (sampleL + sampleR) * 0.5;
            // FTZ: Prevent denormals entering the grain buffer
            if (Math.abs(inMono) < 1e-9) inMono = 0;
            
            let grainOut = 0;
            if (doGrains) {
                for(let g=0; g<this.grains.length; g++) {
                    const grain = this.grains[g];
                    if(!grain.active) continue;
                    // High-quality interpolated read + Hanning window via LUT
                    const s = this.read(this.grainBuffer, grain.pos);
                    grainOut += s * win[((grain.life / grain.maxLife) * WLAST) | 0];
                    grain.pos += grain.speed;
                    if (grain.pos >= gbLen) grain.pos -= gbLen;
                    if (--grain.life <= 0) grain.active = false;
                }
                this.grainBuffer[this.grainWrite] = inMono;
                if (++this.grainWrite >= gbLen) this.grainWrite = 0;
            }
            let drySignal = inMono;
            let wetSignal = drySignal + (grainOut * grainMix);
            
            // "Haunt" Logic: Frequency Shifter (Bode)
            // Applying to wet signal before entering feedback loop for ghostly tails
            let leftInput = wetSignal * 0.5;
            let rightInput = wetSignal * 0.5;

            const hFreq = isHauntAutomated ? hauntParam[i] : baseHauntFreq;
            if (hFreq > 1.0) {
                leftInput = this.shifters[0].process(leftInput, hFreq);
                rightInput = this.shifters[1].process(rightInput, hFreq);
            }

            const w = this.writePtr;
            // Fixed delay times (Haunt is spectral, not temporal)
            let rp = w - this.delayTimes[0]; if (rp < 0) rp += this.bufferSize;
            const dO0 = this.read(this.delays[0], rp);
            rp = w - this.delayTimes[1]; if (rp < 0) rp += this.bufferSize;
            const dO1 = this.read(this.delays[1], rp);
            rp = w - this.delayTimes[2]; if (rp < 0) rp += this.bufferSize;
            const dO2 = this.read(this.delays[2], rp);
            rp = w - this.delayTimes[3]; if (rp < 0) rp += this.bufferSize;
            const dO3 = this.read(this.delays[3], rp);

            let s0 = dO0 + dO1 + dO2 + dO3;
            let s1 = -dO0 + dO1 - dO2 + dO3;
            let s2 = -dO0 - dO1 + dO2 + dO3;
            let s3 = dO0 - dO1 - dO2 + dO3;
            
            // Shimmer/Diffusion: Inject cross-feedback based on shimmer amount
            // Fast tanh approximation: Pade[3,3] — accurate to <0.1% for |x|<2,
            // naturally saturates to ±1. Avoids 4× Math.tanh() per sample.
            let t0 = leftInput + (s0 * feedback * 0.5) + (s3 * shim);
            let t1 = rightInput + (s1 * feedback * 0.5) + (s2 * shim);
            let t2 = leftInput + (s2 * feedback * 0.5) - (s1 * shim);
            let t3 = rightInput + (s3 * feedback * 0.5) - (s0 * shim);
            let d0, d1, d2, d3;
            // Inline fast tanh: x*(27+x²)/(27+9x²)
            let x2;
            x2 = t0*t0; d0 = t0 * (27 + x2) / (27 + 9*x2);
            x2 = t1*t1; d1 = t1 * (27 + x2) / (27 + 9*x2);
            x2 = t2*t2; d2 = t2 * (27 + x2) / (27 + 9*x2);
            x2 = t3*t3; d3 = t3 * (27 + x2) / (27 + 9*x2);

            // Flush denormals and NaN to prevent feedback corruption
            this.delays[0][w] = (isNaN(d0) || Math.abs(d0) < 1e-9) ? 0 : d0;
            this.delays[1][w] = (isNaN(d1) || Math.abs(d1) < 1e-9) ? 0 : d1;
            this.delays[2][w] = (isNaN(d2) || Math.abs(d2) < 1e-9) ? 0 : d2;
            this.delays[3][w] = (isNaN(d3) || Math.abs(d3) < 1e-9) ? 0 : d3;
            
            this.writePtr = (w + 1 >= this.bufferSize) ? 0 : w + 1;
            let verbL = dO0 + dO2;
            let verbR = dO1 + dO3;
            outputL[i] = drySignal * (1-verbMix) + verbL * verbMix;
            if(outputR) {
                outputR[i] = drySignal * (1-verbMix) + verbR * verbMix;
            }
        }
        return true;
    }
}
registerProcessor('dusk-processor', DuskProcessor);
`;
    document.head.appendChild(el);
})();

// =============================================
// MODULE: EFFECTS (ARP DELAY)
// =============================================
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
/**
 * Arp Delay Processor
 * A feedback delay with a pitch-shifting internal loop (Arpeggiator).
 */
class ArpDelayProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'time', defaultValue: 0.4, minValue: 0.01, maxValue: 4.0 },
            { name: 'feedback', defaultValue: 0.18, minValue: 0, maxValue: 0.98 },
            { name: 'mix', defaultValue: 0.5, minValue: 0, maxValue: 1 },
            { name: 'stay', defaultValue: 0, minValue: 0, maxValue: 1 }, // 1 = hold current note
            { name: 'scale', defaultValue: 2, minValue: 0, maxValue: 19 },
            { name: 'sync', defaultValue: 0, minValue: 0, maxValue: 1 },
            { name: 'bpm', defaultValue: 120, minValue: 30, maxValue: 300 },
            { name: 'amplitude', defaultValue: 1.0, minValue: 0, maxValue: 2.0 },
            { name: 'range', defaultValue: 1.0, minValue: 0.25, maxValue: 3.0 },
            { name: 'humanize', defaultValue: 0.35, minValue: 0, maxValue: 1 },
        ];
    }
    constructor() {
        super();
        const sr = getWorkletSampleRate();
        this.sr = sr;
        this.bufferSize = Math.floor(sr * 4); // Dynamic 4s buffer
        this.buffer = [new Float32Array(this.bufferSize), new Float32Array(this.bufferSize)]; // Stereo
        this.wPtr = 0;
        this.gPhase = 0; // Grain phase 0..1
        this.arpClock = 0;
        this.currentSemi = 0;
        this.seq = new Float32Array(16); // 16 step memory
        this.seqIdx = 0;
        this.arpStep = 0;
        this.arpDir = 1;
        // Expanded scales
        this.drift = 0; // Internal drift counter
        this.drift2 = 0; // Second wow oscillator at an incommensurate rate (never repeats -> organic)
        this.driftRand = 0; // Smoothed humanized pitch wander
        this.driftRandTarget = 0;
        this.panLFO = 0; // Stereo movement
        this.wobble = 0; // Secondary LFO for organic texture
        // Musical expression state
        this.gRateTarget = 0; // Pitch-glide target (smooths note steps)
        this.env = 0; // Per-step pluck envelope (shapes each echo like a played note)
        this.envTarget = 0;
        this.envAttack = 0;
        this.scales = [
            [0, 12, 24], [0, 4, 7, 12], [0, 3, 7, 12], [0, 7, 12], [0, 2, 4, 7, 9],
            [0, 3, 5, 7, 10], [0, 2, 4, 6, 8, 10], [0, 3, 6, 9], [0, 4, 7, 11], [0, 3, 7, 10],
            [0, 1, 5, 7, 8], [0, 1, 4, 5, 7, 8, 11], [0, 2, 3, 5, 7, 8, 10], [0, 2, 4, 5, 7, 9, 11],
            [-12, 0, 12], [0, 5, 12], [0, 7], [0, 4, 7, 10], [0, 3, 6, 10], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        ];
        // Lowpass state for feedback dampening
        this.lpState = [0, 0];
        // Sample-rate-independent one-pole damping. The old fixed 0.28
        // coefficient was ~2 kHz at 48 kHz, so repeats turned to mud quickly.
        this.lpCoef = Math.max(0.05, Math.min(0.92, 1 - Math.exp(-2 * Math.PI * 5000 / sr)));
        // Highpass state (DC offset removal / mud cleaner)
        this.hpState = [{in:0, out:0}, {in:0, out:0}];
        // Pre-allocate subdivisions to avoid GC in process loop
        this.subdivs = [0.166, 0.25, 0.333, 0.5, 0.666, 0.75, 1.0, 1.333, 1.5, 2.0];
        // Optimization: Cache grain rate
        this.gRate = 0;
        // Peak level last written into the delay buffer (idle fast-path gate)
        this.tailEnv = 1;
        // ~90 ms grains at every sample rate (the old fixed 4096 samples got
        // shorter and grainier on high-rate devices).
        this.grainSize = Math.max(512, Math.floor(sr * 0.09));
        // Precomputed Hanning window LUT (avoids per-sample cos() in grain read)
        this.hannLUT = new Float32Array(2048);
        for (let i = 0; i < this.hannLUT.length; i++) {
            this.hannLUT[i] = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * (i / (this.hannLUT.length - 1))));
        }
        // Quadrature oscillators for slow LFOs (avoids per-sample sin() calls)
        // drift, drift2, wobble, panLFO — all <1Hz, so small-angle rotation is exact.
        this.qDrift   = { c: 1, s: 0, norm: 0 };
        this.qDrift2  = { c: 1, s: 0, norm: 0 };
        this.qWobble  = { c: 1, s: 0, norm: 0 };
        this.qPan     = { c: 1, s: 0, norm: 0 };
    }
    /**
     * Catmull-Rom read for pitch-shifted grains. Linear interpolation leaves a
     * glassy, grainy edge on transients; cubic keeps the echo's top end and
     * vocal/instrument timbre intact.
     */
    readGrain(buf, pos) {
        const len = buf.length;
        let p = pos;
        if (p >= len) p -= len;
        if (p < 0) p += len;
        const i = p | 0;
        const frac = p - i;
        const i0 = i > 0 ? i - 1 : len - 1;
        const i2 = i + 1 < len ? i + 1 : 0;
        const i3 = i + 2 < len ? i + 2 : 1;
        const a = buf[i0], b = buf[i], c = buf[i2], d = buf[i3];
        return b + 0.5 * frac * (c - a + frac * (2 * a - 5 * b + 4 * c - d + frac * (3 * (b - c) + d - a)));
    }
    process(inputs, outputs, parameters) {
        const input = inputs[0];
        const output = outputs[0];
        // Allow processing without input for feedback tails
        if (!output || !output[0]) return true;

        // Idle fast path: no feedback tail AND silent input -> nothing to do
        if (this.tailEnv < 1e-5) {
            let inPeak = 0;
            const in0 = input && input[0];
            if (in0) {
                for (let i = 0; i < in0.length; i++) {
                    const a = Math.abs(in0[i]);
                    if (a > inPeak) { inPeak = a; if (inPeak >= 1e-5) break; }
                }
            }
            if (inPeak < 1e-5) {
                for (let ch = 0; ch < output.length; ch++) if (output[ch]) output[ch].fill(0);
                return true;
            }
        }
        this.sr = getWorkletSampleRate();
        
        const time = parameters.time[0];
        const fb = parameters.feedback[0];
        const stay = parameters.stay[0] > 0.5;
        const scaleIdx = Math.floor(Math.max(0, Math.min(19, parameters.scale[0])));
        const sync = parameters.sync[0] > 0.5;
        const bpm = parameters.bpm[0];
        const amp = parameters.amplitude[0];
        const range = parameters.range[0];
        const mix = parameters.mix[0];
        const humanize = parameters.humanize[0];
        const grainSize = this.grainSize;
        const numCh = Math.min(output.length, this.buffer.length);
        
        let delayTime = time;
        if(sync) {
            let subdivision = this.subdivs[0];
            let closest = Math.abs(time - subdivision);
            for (let i = 1; i < this.subdivs.length; i++) {
                const distance = Math.abs(time - this.subdivs[i]);
                if (distance < closest) {
                    subdivision = this.subdivs[i];
                    closest = distance;
                }
            }
            delayTime = subdivision * (60 / bpm);
        }
        
        const delaySamps = Math.min(this.bufferSize - 1, Math.max(32, Math.floor(delayTime * this.sr)));
        const blockSize = output[0].length; // Use output length as reference
        
        // Organic Drift Parameters
        // Combine slow drift with faster wobble (tape age simulation)
        // Normalize speeds for Sample Rate independence (ref: 44100Hz)
        const srScale = 44100 / this.sr;
        const driftSpeed = 0.0001 * srScale;
        const drift2Speed = driftSpeed * 1.61803398875;
        const driftDepth = 5.0;
        const wobbleSpeed = 0.0007 * srScale;
        const panSpeed = 0.0005 * srScale;
        
        // Precompute rotation coefficients for quadrature oscillators (per block)
        const dCosDt = 1 - driftSpeed * driftSpeed * 0.5;
        const dSinDt = driftSpeed;
        const d2CosDt = 1 - drift2Speed * drift2Speed * 0.5;
        const d2SinDt = drift2Speed;
        const wCosDt = 1 - wobbleSpeed * wobbleSpeed * 0.5;
        const wSinDt = wobbleSpeed;
        const pCosDt = 1 - panSpeed * panSpeed * 0.5;
        const pSinDt = panSpeed;

        // --- Musical expression coefficients (per block) ---
        // Pluck envelope: each echo decays like a played note instead of staying flat/robotic
        const pluckDecaySamps = Math.max(64, delaySamps * 0.5);
        const envDecay = Math.exp(-1 / pluckDecaySamps);
        const sustainFloor = 0.38;
        const envAttackSamps = Math.max(32, Math.min(Math.floor(this.sr * 0.012), Math.floor(delaySamps * 0.08)));
        const envAttackCoef = 1 - Math.exp(-4 / envAttackSamps);
        const glideSeconds = 0.008 + humanize * 0.016;
        const glideCoef = 1 - Math.exp(-1 / (this.sr * glideSeconds));
        const wanderCoef = 1 - Math.exp(-1 / (this.sr * 0.15));
        
        // Process sample-by-sample for correct rate and smooth envelope
        let wrPeak = 0;
        let writePos = this.wPtr;
        const qD = this.qDrift, qD2 = this.qDrift2, qW = this.qWobble, qP = this.qPan;
        const win = this.hannLUT;
        const WLAST = win.length - 1;
        for (let i = 0; i < blockSize; i++) {
            // Rotate quadrature oscillators (replaces sin(phaseAccum) per sample)
            let tmpC;
            tmpC = qD.c * dCosDt - qD.s * dSinDt;  qD.s = qD.s * dCosDt + qD.c * dSinDt;  qD.c = tmpC;
            tmpC = qD2.c * d2CosDt - qD2.s * d2SinDt; qD2.s = qD2.s * d2CosDt + qD2.c * d2SinDt; qD2.c = tmpC;
            tmpC = qW.c * wCosDt - qW.s * wSinDt;  qW.s = qW.s * wCosDt + qW.c * wSinDt;  qW.c = tmpC;
            tmpC = qP.c * pCosDt - qP.s * pSinDt;  qP.s = qP.s * pCosDt + qP.c * pSinDt;  qP.c = tmpC;
            // Normalize oscillators every 512 samples to prevent amplitude drift
            if ((i & 511) === 0) {
                let a;
                a = qD.c*qD.c + qD.s*qD.s;  if(a>0){const n=1/Math.sqrt(a); qD.c*=n; qD.s*=n;}
                a = qD2.c*qD2.c + qD2.s*qD2.s; if(a>0){const n=1/Math.sqrt(a); qD2.c*=n; qD2.s*=n;}
                a = qW.c*qW.c + qW.s*qW.s;  if(a>0){const n=1/Math.sqrt(a); qW.c*=n; qW.s*=n;}
                a = qP.c*qP.c + qP.s*qP.s;  if(a>0){const n=1/Math.sqrt(a); qP.c*=n; qP.s*=n;}
            }
            this.driftRand += (this.driftRandTarget - this.driftRand) * wanderCoef; // Smooth humanized wander
            // 1. Clock Logic
            this.arpClock++;
            if(this.arpClock >= delaySamps) {
                this.arpClock = 0;
                const scale = this.scales[scaleIdx] || this.scales[0];
                if (!stay) {
                    // Range Logic: 
                    // <= 1.0: Constrain to subset of scale (Amplitude width)
                    // > 1.0: Expand to octaves
                    if (range <= 1.0) {
                        // Minimum 3 notes or full scale if smaller
                        const limit = Math.max(3, Math.floor(scale.length * range));
                        const safeLimit = Math.min(scale.length, limit);
                        this.currentSemi = scale[this.arpStep % safeLimit];
                        
                        this.arpStep += this.arpDir;
                        if (this.arpStep >= safeLimit) { this.arpStep = Math.max(0, safeLimit - 2); this.arpDir = -1; }
                        else if (this.arpStep < 0) { this.arpStep = Math.min(1, safeLimit - 1); this.arpDir = 1; }
                    } else {
                        // Octave span
                        const safeLimit = scale.length;
                        const maxSteps = safeLimit * Math.ceil(range);
                        const base = scale[this.arpStep % safeLimit];
                        const oct = Math.floor(this.arpStep / safeLimit) % Math.ceil(range);
                        this.currentSemi = base + (oct * 12);
                        
                        this.arpStep += this.arpDir;
                        if (this.arpStep >= maxSteps) { this.arpStep = Math.max(0, maxSteps - 2); this.arpDir = -1; }
                        else if (this.arpStep < 0) { this.arpStep = Math.min(1, maxSteps - 1); this.arpDir = 1; }
                    }
                    this.seq[this.seqIdx] = this.currentSemi;
                } else {
                    this.currentSemi = this.seq[this.seqIdx];
                }
                this.seqIdx = (this.seqIdx + 1) % 16;

                // --- Musical expression on note change ---
                const detune = (Math.random() - 0.5) * humanize * 0.08;
                const pitchRatio = Math.pow(2, (this.currentSemi + detune) / 12);
                this.gRateTarget = (1.0 - pitchRatio) / grainSize;

                const accent = (this.seqIdx % 2 === 0) ? 1.0 : (1.0 - 0.10 * humanize);
                this.envTarget = accent * (1.0 - humanize * 0.16 * Math.random());
                this.envAttack = envAttackSamps;

                this.driftRandTarget = (Math.random() - 0.5) * humanize * 2.5;
            }

            // Stereo Panning LFO for grain (quadrature oscillator output)
            const pan = qP.s; // -1 to 1

            // Smooth pitch glide toward the target note (removes robotic stepping)
            this.gRate += (this.gRateTarget - this.gRate) * glideCoef;

            // Pluck envelope: decay toward sustain floor so each echo has a note-like shape
            if (this.envAttack > 0) {
                this.env += (this.envTarget - this.env) * envAttackCoef;
                this.envAttack--;
            } else {
                this.env *= envDecay;
            }
            const stepGain = sustainFloor + this.env;

            // 2. Grain Logic (Tighter size + Hanning Window via LUT)
            this.gPhase += this.gRate;
            if(this.gPhase >= 1.0) this.gPhase -= 1.0;
            if(this.gPhase < 0.0) this.gPhase += 1.0;

            const wIndex = this.gPhase * WLAST;
            const wi0 = wIndex | 0;
            const wi1 = wi0 < WLAST ? wi0 + 1 : WLAST;
            const w1 = win[wi0] + (win[wi1] - win[wi0]) * (wIndex - wi0);
            const w2 = 1.0 - w1;

            const offset1 = this.gPhase * grainSize;
            const offset2 = ((this.gPhase + 0.5) % 1.0) * grainSize;

            // 3. Audio Processing

            // Organic Offset: evolving two-oscillator wow + humanized wander + flutter
            // Using quadrature oscillator .s outputs instead of Math.sin()
            const baseDrift = (qD.s * 0.62 + qD2.s * 0.38) * driftDepth * 0.8 + this.driftRand;
            const flutter = qW.s * 2.0;

            for (let ch = 0; ch < numCh; ch++) {
                // Safety: Prevent crash if host output channels > internal state
                if (ch >= this.lpState.length) break;
                // Stereo unlinking: Invert drift for Left/Right to widen image.
                // The right side also runs slightly less wow, so the pair does not
                // collapse into a single mono-modulated echo.
                const stereoMod = (ch === 0) ? 1 : -1;
                const totalDrift = baseDrift * (ch === 0 ? 1.0 : 0.84) + (flutter * 0.5 * stereoMod);
                
                const rPtrBase = (writePos - delaySamps + grainSize * 0.5 + totalDrift + this.bufferSize) % this.bufferSize;

                // Handle mono input for stereo output (duplicate left channel if right missing)
                const srcCh = (input && input.length === 1) ? 0 : ch;
                const inSample = (input && input[srcCh] && input[srcCh][i]) ? input[srcCh][i] : 0;
                const buf = this.buffer[ch];
                
                // Stereo Spread: Offset read heads slightly per channel, modulated by LFO
                const stereoOffset = ((ch === 0) ? -8 : 8) + (pan * 10);
                const r1Pos = (rPtrBase - offset1 + stereoOffset + this.bufferSize) % this.bufferSize;
                const r2Pos = (rPtrBase - offset2 + stereoOffset + this.bufferSize) % this.bufferSize;
                const grain1 = this.readGrain(buf, r1Pos);
                const grain2 = this.readGrain(buf, r2Pos);
                
                // Pluck-shaped, humanized arp voice
                const wet = ((grain1 * w1) + (grain2 * w2)) * amp * stepGain;
                
                // --- Organic Feedback Loop ---
                // Bounded Padé tanh approximation. The raw Pade[3,3] is only
                // accurate/stable for |x| < ~3; clamping the drive prevents a
                // hot echo from growing instead of saturating.
                let wx = wet * 0.9;
                if (wx > 3) wx = 3; else if (wx < -3) wx = -3;
                const wx2 = wx * wx;
                let fbSignal = wx * (27 + wx2) / (0.9 * (27 + 9 * wx2));
                
                // Highpass (DC blocker)
                const hpIn = fbSignal;
                const hpOut = 0.995 * (this.hpState[ch].out + hpIn - this.hpState[ch].in);
                this.hpState[ch].in = hpIn;
                this.hpState[ch].out = hpOut;
                if (Math.abs(hpOut) < 1e-9) this.hpState[ch].out = 0; // Flush denormal
                fbSignal = hpOut;

                // Lowpass (tape smoothing, ~5 kHz regardless of device rate)
                this.lpState[ch] += (fbSignal - this.lpState[ch]) * this.lpCoef;
                if (Math.abs(this.lpState[ch]) < 1e-9) this.lpState[ch] = 0; // Flush denormal
                fbSignal = this.lpState[ch];
                
                // Write back with feedback (Strict FTZ on buffer write)
                let outSample = inSample + (fbSignal * fb);
                if (Math.abs(outSample) < 1e-9 || isNaN(outSample)) outSample = 0;
                buf[writePos] = outSample;
                const ab = Math.abs(outSample);
                if (ab > wrPeak) wrPeak = ab;
                
                output[ch][i] = inSample * (1-mix) + wet * mix;
            }
            if (++writePos >= this.bufferSize) writePos = 0;
        }
        this.tailEnv = Math.max(wrPeak, this.tailEnv * 0.9);
        this.wPtr = writePos;
        return true;
    }
}
registerProcessor('arp-delay-processor', ArpDelayProcessor);
`;
    document.head.appendChild(el);
})();

// =============================================
// MODULE: EFFECTS (GRISTLEIZER)
// =============================================
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
/**
 * Gristleizer Processor (Griz)
 * LFO-controlled filter/tremolo with industrial grinding distortion.
 */
class GristleizerProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'lfoFreq', defaultValue: 4.0, minValue: 0.1, maxValue: 100.0 },
            { name: 'lfoWave', defaultValue: 1, minValue: 0, maxValue: 3 }, // 0:Tri, 1:Saw, 2:Ramp, 3:Square
            { name: 'depth', defaultValue: 0.8, minValue: 0, maxValue: 1 },
            { name: 'bias', defaultValue: 0.5, minValue: 0, maxValue: 1 },
            { name: 'drive', defaultValue: 10.0, minValue: 1.0, maxValue: 50.0 },
            { name: 'mode', defaultValue: 0, minValue: 0, maxValue: 2 }, // 0:VCA, 1:VCF(LP), 2:VCF(BP)
            { name: 'makeupGain', defaultValue: 1.0, minValue: 0.0, maxValue: 24.0 },
            { name: 'slewLimit', defaultValue: 0.0, minValue: 0.0, maxValue: 1.0 }
        ];
    }
    constructor() {
        super();
        this.phase = 0;
        this.currentMod = 0;
        this.filterState = [];
        // Precompute the Chamberlin SVF coefficient curve f = 2*sin(pi*fc/sr)
        // over the full modulation range. This removes a Math.sin() from every
        // sample; linear interpolation between 1024 points is inaudible.
        const sr = getWorkletSampleRate();
        this.fTable = new Float32Array(1025);
        for (let i = 0; i <= 1024; i++) {
            const mod = i / 1024;
            const cutoff = 100 + mod * 7900;
            this.fTable[i] = Math.min(1.99, 2.0 * Math.sin(cutoff * Math.PI / sr));
        }
    }
    process(inputs, outputs, parameters) {
        const input = inputs[0];
        const output = outputs[0];
        if (!output || !output[0]) return true;

        const sr = getWorkletSampleRate();
        const numChannels = output.length;
        const blockSize = output[0].length;
        
        const p = parameters;
        const isLfoFreqAuto = p.lfoFreq.length > 1;
        const isLfoWaveAuto = p.lfoWave.length > 1;
        const isDepthAuto = p.depth.length > 1;
        const isBiasAuto = p.bias.length > 1;
        const isDriveAuto = p.drive.length > 1;
        const isModeAuto = p.mode.length > 1;
        const isMakeupGainAuto = p.makeupGain.length > 1;
        const isSlewLimitAuto = p.slewLimit.length > 1;

        const baseLfoFreq = p.lfoFreq[0];
        const baseLfoWave = Math.floor(p.lfoWave[0]);
        const baseDepth = p.depth[0];
        const baseBias = p.bias[0];
        const baseDrive = p.drive[0];
        const baseMode = Math.floor(p.mode[0]);
        const baseMakeupGain = p.makeupGain[0];
        const baseSlewLimit = p.slewLimit[0];

        const fTable = this.fTable;

        for (let i = 0; i < blockSize; i++) {
            const lfoFreq = isLfoFreqAuto ? p.lfoFreq[i] : baseLfoFreq;
            const lfoWave = isLfoWaveAuto ? Math.floor(p.lfoWave[i]) : baseLfoWave;
            const depth = isDepthAuto ? p.depth[i] : baseDepth;
            const bias = isBiasAuto ? p.bias[i] : baseBias;
            const drive = isDriveAuto ? p.drive[i] : baseDrive;
            const mode = isModeAuto ? Math.floor(p.mode[i]) : baseMode;
            const makeupGain = isMakeupGainAuto ? p.makeupGain[i] : baseMakeupGain;
            const slewLimit = isSlewLimitAuto ? p.slewLimit[i] : baseSlewLimit;

            this.phase += lfoFreq / sr;
            if (this.phase > 1.0) this.phase -= 1.0;

            let lfo = 0;
            switch (lfoWave) {
                case 0: lfo = 2.0 * Math.abs(2.0 * this.phase - 1.0) - 1.0; break;
                case 1: lfo = 1.0 - 2.0 * this.phase; break;
                case 2: lfo = 2.0 * this.phase - 1.0; break;
                case 3: lfo = this.phase < 0.5 ? 1.0 : -1.0; break;
            }

            let targetMod = bias + (lfo * depth * 0.5);
            if (targetMod < 0) targetMod = 0;
            if (targetMod > 1) targetMod = 1;

            const alpha = 1.0 - (slewLimit * 0.999);
            this.currentMod += (targetMod - this.currentMod) * alpha;
            const mod = this.currentMod;

            const q = 2.0 + (drive * 0.1); 
            const fi = mod * 1024;
            const f0 = fi | 0;
            const f1 = f0 < 1024 ? f0 + 1 : 1024;
            const f = fTable[f0] + (fTable[f1] - fTable[f0]) * (fi - f0);

            for (let ch = 0; ch < numChannels; ch++) {
                if (this.filterState.length <= ch) this.filterState.push({ lp: 0, bp: 0 });
                
                const inSample = (input && input[ch] && input[ch][i] !== undefined) ? input[ch][i] : 0;
                // Fast tanh approximation: Pade[3,3]
                const tx = inSample * drive;
                const tx2 = tx * tx;
                let distorted = tx * (27 + tx2) / (27 + 9 * tx2);
                let outSample = 0;

                if (mode === 0) {
                    outSample = distorted * mod;
                } else {
                    const state = this.filterState[ch];
                    const hp = distorted - state.lp - (1.0 / q) * state.bp;
                    state.bp += f * hp;
                    state.lp += f * state.bp;

                    if (Math.abs(state.lp) < 1e-9 || isNaN(state.lp)) state.lp = 0;
                    if (Math.abs(state.bp) < 1e-9 || isNaN(state.bp)) state.bp = 0;

                    outSample = (mode === 1) ? state.lp : state.bp;
                }
                output[ch][i] = outSample * makeupGain;
            }
        }
        return true;
    }
}
registerProcessor('gristleizer-processor', GristleizerProcessor);
`;
    document.head.appendChild(el);
})();

// =============================================
// MODULE: EFFECTS (HARMONY)
// =============================================
(function () {
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
/*
 * Real-time vocal harmonizer.
 *
 * Pitch tracking : NSDF autocorrelation over a decimated copy of the input,
 *                  accumulated in small slices across render quanta so no
 *                  single block ever spikes.
 * Pitch shifting : pitch-synchronous overlap-add. Source grains are centered
 *                  on nearby pitch marks and read at native waveform rate,
 *                  then placed at target-pitch spacing to retain the vocal
 *                  spectral envelope across harmony intervals.
 * Harmony        : the detected note is snapped to the selected scale and each
 *                  voice moves by a scale degree. Ratios are derived from the
 *                  *quantized* note, which is what keeps the singer's vibrato
 *                  alive in every voice instead of flattening it out.
 */
const HARMONY_SCALES = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    [0, 2, 4, 5, 7, 9, 11],
    [0, 2, 3, 5, 7, 8, 10]
];

class HarmonyProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'mix', defaultValue: 0.5, minValue: 0, maxValue: 1 },
            { name: 'volume', defaultValue: 1.0, minValue: 0, maxValue: 2 },
            { name: 'voices', defaultValue: 2, minValue: 1, maxValue: 4 },
            { name: 'mode', defaultValue: 1, minValue: 0, maxValue: 2 },
            { name: 'key', defaultValue: 0, minValue: 0, maxValue: 11 },
            { name: 'h1', defaultValue: 2, minValue: -12, maxValue: 12 },
            { name: 'h2', defaultValue: 4, minValue: -12, maxValue: 12 },
            { name: 'h3', defaultValue: -3, minValue: -12, maxValue: 12 },
            { name: 'h4', defaultValue: 6, minValue: -12, maxValue: 12 },
            { name: 'humanize', defaultValue: 0.5, minValue: 0, maxValue: 1 }
        ];
    }

    constructor() {
        super();
        const sr = getWorkletSampleRate();
        this.sr = sr;

        this.WRAP_AT = 0x30000000;
        this.WRAP_BY = 0x2FFFC000;   // multiple of RING, keeps masking continuous

        this.RING = 16384;
        this.MASK = this.RING - 1;
        this.ring = new Float32Array(this.RING);
        this.markRing = new Float32Array(this.RING);
        this.markLP1 = 0;
        this.markLP2 = 0;
        this.wAbs = this.RING;       // monotonic write index, keeps every read positive
        // The look-ahead holds a complete analysis frame and overlapping grains,
        // keeping the dry tap aligned with the native-rate PSOLA voice layer.
        this.baseDelay = Math.round(0.065 * sr);
        this.ratio = new Float64Array(4).fill(1);
        this.ratioTarget = new Float64Array(4).fill(1);
        this.humRatio = new Float64Array(4).fill(1);
        this.humWalk = new Float64Array(4);
        this.stagger = new Float64Array(4);
        this.panL = new Float64Array(4).fill(0.7071);
        this.panR = new Float64Array(4).fill(0.7071);
        this.vGain = new Float64Array(4).fill(0.7071);
        this.degrees = new Int32Array(4);
        this.GRAINS = 6;
        this.grainOut = new Float64Array(24).fill(-1e12);
        this.grainSrc = new Float64Array(24);
        this.grainHalf = new Float64Array(24);
        this.grainHead = new Int32Array(4);
        this.grainReady = new Uint8Array(4);
        this.nextGrainOut = new Float64Array(4);
        this.nextGrainSrc = new Float64Array(4);
        this.voiceFilter = [new SVF(), new SVF(), new SVF(), new SVF()];
        this.filterCutoff = new Float64Array(4);
        this.humTarget = new Float64Array(4);
        this.humNext = new Float64Array(4);
        this.hann = new Float32Array(1025);
        for (let i = 0; i <= 1024; i++) this.hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 1024);

        this.dsr = sr * 0.5;
        this.TAU_MIN = Math.max(4, Math.round(this.dsr / 900));
        this.TAU_MAX = Math.round(this.dsr / 65);
        this.TAU_N = this.TAU_MAX - this.TAU_MIN + 1;
        this.MJ = 512;               // j-samples summed per analysis
        this.JSTEP = 32;             // j-samples per render quantum
        this.WIN = this.TAU_MAX + this.MJ;
        this.DETD = 2048;
        this.DETMASK = this.DETD - 1;
        this.detRing = new Float32Array(this.DETD);
        this.detW = 0;
        this.win = new Float32Array(this.WIN);
        this.aNum = new Float64Array(this.TAU_N);
        this.aE2 = new Float64Array(this.TAU_N);
        this.nsdf = new Float64Array(this.TAU_N);
        this.anBusy = false;
        this.anJ = 0;
        this.anE1 = 0;

        this.lpState = 0;
        this.detailState = 0;
        this.level = 0;
        this.levelActive = false;
        this.rmsSum = 0;
        this.rmsCount = 0;
        this.peakVal = 0;

        this.period = 0;
        this.smoothPeriod = 0;
        this.lastGoodPeriod = 0;
        this.suspPeriod = 0;
        this.voiced = false;
        this.voiceConfidence = 0;
        this.gateEnv = 0;
        this.snappedMidi = 60;
        this.scaleDeg = 0;
        this.scaleOct = 0;
        this.hasStableScale = false;
        this.pendingMidi = 0;
        this.pendingDeg = 0;
        this.pendingOct = 0;
        this.pendingScaleFrames = 0;

        this.modeIdx = 1;
        this.keyIdx = 0;
        this.nvCount = 2;
        this.humAmount = 0.5;
        this.needResnap = false;

        this.envAttack = 1 - Math.exp(-1 / (0.030 * sr));
        this.envRelease = 1 - Math.exp(-1 / (0.145 * sr));
        this.glideCoef = 1 - Math.exp(-1 / (0.032 * sr));
        this.time = 0;
        this.frame = 0;

        // updateControl only re-lays-out when the voice count *changes*, so the
        // default count has to be seeded here or every voice stays centre-panned.
        this.layoutVoices();
        for (let v = 0; v < 4; v++) this.setVoiceFilter(v, 1);
        this.resetGrains();
    }

    resetGrains() {
        this.grainReady.fill(0);
    }

    readAt(absPos) {
        const i = Math.floor(absPos);
        const f = absPos - i;
        const y0 = this.ring[(i - 1) & this.MASK];
        const y1 = this.ring[i & this.MASK];
        const y2 = this.ring[(i + 1) & this.MASK];
        const y3 = this.ring[(i + 2) & this.MASK];
        const a0 = y3 - y2 - y0 + y1;
        const a1 = y0 - y1 - a0;
        const a2 = y2 - y0;
        return ((a0 * f + a1) * f + a2) * f + y1;
    }

    findPitchMark(estimate, period, initial) {
        const span = initial ? 0.48 : 0.20;
        const radius = Math.min(144, Math.max(12, Math.round(period * span)));
        const ring = this.markRing, mask = this.MASK;
        let best = estimate, bestDistance = Infinity, bestSlope = -Infinity;
        let prev = ring[(Math.floor(estimate - radius - 1)) & mask];
        for (let offset = -radius; offset <= radius; offset++) {
            const pos = estimate + offset;
            const sample = ring[(Math.floor(pos)) & mask];
            if (prev <= 0 && sample > 0) {
                const distance = Math.abs(offset);
                const slope = sample - prev;
                if (distance < bestDistance || (distance === bestDistance && slope > bestSlope)) {
                    best = pos;
                    bestDistance = distance;
                    bestSlope = slope;
                }
            }
            prev = sample;
        }
        return best;
    }

    schedulePSOLA(v, w, ratio) {
        const period = Math.max(32, Math.min(this.sr / 60, this.smoothPeriod || this.lastGoodPeriod || this.sr / 180));
        const half = Math.max(32, Math.round(period * 0.96));
        let initial = !this.grainReady[v];
        if (initial) {
            this.grainReady[v] = 1;
            this.nextGrainOut[v] = w + half;
            this.nextGrainSrc[v] = this.nextGrainOut[v] - this.baseDelay;
        }
        let guard = 0;
        while (w >= this.nextGrainOut[v] - half && guard++ < 3) {
            const mark = this.findPitchMark(this.nextGrainSrc[v], period, initial);
            initial = false;
            const slot = v * this.GRAINS + this.grainHead[v];
            this.grainOut[slot] = this.nextGrainOut[v];
            this.grainSrc[slot] = mark;
            this.grainHalf[slot] = half;
            this.grainHead[v] = (this.grainHead[v] + 1) % this.GRAINS;
            this.nextGrainOut[v] += period / Math.max(0.5, Math.min(2, ratio));
            this.nextGrainSrc[v] = mark + period;
            const wanted = this.nextGrainOut[v] - this.baseDelay;
            const error = this.nextGrainSrc[v] - wanted;
            if (error > period * 0.5) this.nextGrainSrc[v] -= period * Math.ceil((error - period * 0.5) / period);
            else if (error < -period * 0.5) this.nextGrainSrc[v] += period * Math.ceil((-period * 0.5 - error) / period);
        }
    }

    renderPSOLA(v, w, ratio) {
        this.schedulePSOLA(v, w, ratio);
        let sum = 0, weight = 0;
        const base = v * this.GRAINS;
        for (let i = 0; i < this.GRAINS; i++) {
            const slot = base + i;
            const half = this.grainHalf[slot];
            const age = w - this.grainOut[slot];
            if (!(half > 0) || age < -half || age > half) continue;
            let index = Math.round((age + half) * 512 / half);
            if (index < 0) index = 0;
            else if (index > 1024) index = 1024;
            const gain = this.hann[index];
            sum += this.readAt(this.grainSrc[slot] + age) * gain;
            weight += gain;
        }
        if (weight < 1e-5) return 0;
        return sum / weight;
    }

    setVoiceFilter(v, ratio) {
        const cutoff = ratio > 1.15
            ? Math.max(4500, Math.min(this.sr * 0.45, 15500 / ratio))
            : this.sr * 0.45;
        if (Math.abs(cutoff - this.filterCutoff[v]) < 80) return;
        const g = Math.tan(Math.PI * cutoff / this.sr);
        const k = Math.SQRT2;
        const a1 = 1 / (1 + g * (g + k));
        const a2 = g * a1;
        const a3 = g * a2;
        this.voiceFilter[v].setCoeffs(g, k, a1, a2, a3, 0, 0, 1);
        this.filterCutoff[v] = cutoff;
    }

    layoutVoices() {
        const nv = this.nvCount;
        const spread = 0.8;
        for (let v = 0; v < 4; v++) {
            let pan = 0;
            if (nv > 1 && v < nv) pan = -spread + 2 * spread * v / (nv - 1);
            const a = (pan + 1) * Math.PI * 0.25;
            this.panL[v] = Math.cos(a);
            this.panR[v] = Math.sin(a);
        }
    }

    updateControl(mode, key, voices, humanize, h1, h2, h3, h4) {
        const mi = Math.max(0, Math.min(2, Math.round(mode)));
        const ki = Math.max(0, Math.min(11, Math.round(key)));
        const nv = Math.max(1, Math.min(4, Math.round(voices)));
        let dirty = false;
        if (mi !== this.modeIdx) { this.modeIdx = mi; dirty = true; }
        if (ki !== this.keyIdx) { this.keyIdx = ki; dirty = true; }
        if (nv !== this.nvCount) { this.nvCount = nv; this.layoutVoices(); dirty = true; }
        const d0 = Math.round(h1), d1 = Math.round(h2), d2 = Math.round(h3), d3 = Math.round(h4);
        if (d0 !== this.degrees[0] || d1 !== this.degrees[1] || d2 !== this.degrees[2] || d3 !== this.degrees[3]) {
            this.degrees[0] = d0; this.degrees[1] = d1; this.degrees[2] = d2; this.degrees[3] = d3;
            dirty = true;
        }
        this.humAmount = humanize;
        if (dirty) this.needResnap = true;
    }

    // Slow per-voice drift: the micro-detune and timing scatter that stop four
    // pitch-shifted copies of one waveform from collapsing into an organ stop.
    updateSlow() {
        const hum = this.humAmount;
        const limit = this.nvCount === 1 ? 2.5 : 6;
        const centre = (this.nvCount - 1) * 0.5;
        for (let v = 0; v < 4; v++) {
            if (this.time >= this.humNext[v]) {
                this.humTarget[v] = (Math.random() * 2 - 1) * limit * hum;
                this.humNext[v] = this.time + 0.150 + Math.random() * 0.150;
            }
            this.humWalk[v] += (this.humTarget[v] - this.humWalk[v]) * 0.035;
            this.humRatio[v] = Math.pow(2, this.humWalk[v] / 1200);
            this.stagger[v] = (v - centre) * 0.00055 * this.sr * hum;
        }
    }

    runDetector() {
        if (this.anBusy) {
            const jEnd = Math.min(this.anJ + this.JSTEP, this.MJ);
            const win = this.win, TMIN = this.TAU_MIN, TN = this.TAU_N;
            const aNum = this.aNum, aE2 = this.aE2;
            let e1 = this.anE1;
            for (let j = this.anJ; j < jEnd; j++) {
                const xj = win[j];
                e1 += xj * xj;
                for (let t = 0; t < TN; t++) {
                    const xv = win[j + TMIN + t];
                    aNum[t] += xj * xv;
                    aE2[t] += xv * xv;
                }
            }
            this.anE1 = e1;
            this.anJ = jEnd;
            if (this.anJ >= this.MJ) {
                this.anBusy = false;
                this.finishDetection();
            }
            return;
        }
        if (this.detW < this.WIN || !this.levelActive) return;
        const WIN = this.WIN, DETMASK = this.DETMASK, detRing = this.detRing;
        const start = this.detW - WIN;
        for (let k = 0; k < WIN; k++) this.win[k] = detRing[(start + k) & DETMASK];
        this.aNum.fill(0);
        this.aE2.fill(0);
        this.anE1 = 0;
        this.anJ = 0;
        this.anBusy = true;
    }

    finishDetection() {
        const TN = this.TAU_N;
        const nsdf = this.nsdf, aNum = this.aNum, aE2 = this.aE2;
        const e1 = this.anE1;
        let gmax = 0;
        for (let t = 0; t < TN; t++) {
            const d = e1 + aE2[t];
            const v = d > 1e-10 ? (2 * aNum[t]) / d : 0;
            nsdf[t] = v;
            if (v > gmax) gmax = v;
        }
        const rms = this.rmsCount > 0 ? Math.sqrt(this.rmsSum / this.rmsCount) : 0;
        this.rmsSum = 0;
        this.rmsCount = 0;
        this.peakVal = gmax;

        const threshold = this.voiced ? 0.42 : 0.54;
        if (!(gmax > threshold && rms > 0.003 && this.level > 0.0007)) {
            this.voiceConfidence *= 0.58;
            this.voiced = this.voiceConfidence > 0.04;
            this.suspPeriod = 0;
            return;
        }

        // On acquisition, periodic voices can yield equally high NSDF peaks at
        // several multiples of the true period. Keep the shortest credible peak;
        // once tracking, continuity takes precedence over this tie-break.
        const thresh = Math.max(threshold, gmax * 0.62);
        let bestT = -1, bestScore = -Infinity, bestPeak = -Infinity, bestPeriod = Infinity;
        for (let t = 1; t < TN - 1; t++) {
            if (nsdf[t] < thresh || nsdf[t] < nsdf[t - 1] || nsdf[t] <= nsdf[t + 1]) continue;
            const candidate = (t + this.TAU_MIN) * 2;
            if (this.period <= 0) {
                if (nsdf[t] > bestPeak + 0.025 ||
                    (nsdf[t] >= bestPeak - 0.025 && candidate < bestPeriod)) {
                    bestPeak = nsdf[t];
                    bestPeriod = candidate;
                    bestT = t;
                }
                continue;
            }
            const score = nsdf[t] - 0.14 * Math.min(2, Math.abs(Math.log2(candidate / this.period)));
            if (score > bestScore) { bestScore = score; bestT = t; }
        }
        if (bestT < 0) {
            let bv = -1;
            for (let t = 0; t < TN; t++) {
                if (nsdf[t] > bv) { bv = nsdf[t]; bestT = t; }
            }
        }
        if (bestT <= 0 || bestT >= TN - 1) {
            this.voiceConfidence *= 0.58;
            this.voiced = this.voiceConfidence > 0.04;
            this.suspPeriod = 0;
            return;
        }

        const a = nsdf[bestT - 1], b = nsdf[bestT], c = nsdf[bestT + 1];
        const den = a - 2 * b + c;
        let frac = den !== 0 ? 0.5 * (a - c) / den : 0;
        if (frac > 1) frac = 1;
        else if (frac < -1) frac = -1;
        const cand = (bestT + this.TAU_MIN + frac) * (this.sr / this.dsr);
        this.voiceConfidence = Math.max((gmax - 0.38) / 0.55, this.voiceConfidence * 0.80);
        if (this.voiceConfidence > 1) this.voiceConfidence = 1;
        this.voiced = true;

        if (this.period <= 0) {
            this.period = cand;
            this.updateHarmony();
            return;
        }
        const r = cand / this.period;
        if (r < 1.45 && r > 0.69) {
            this.suspPeriod = 0;
            this.period = Math.max(this.period * 0.7, Math.min(this.period * 1.4, cand));
            this.updateHarmony();
        } else if (this.suspPeriod > 0 && Math.abs(cand / this.suspPeriod - 1) < 0.09) {
            // Two agreeing frames outrank one slew limit, so a real octave leap lands.
            this.suspPeriod = 0;
            this.period = cand;
            this.updateHarmony();
        } else {
            this.suspPeriod = cand;
        }
    }

    updateHarmony() {
        const f0 = this.sr / this.period;
        const n = Math.round(69 + 12 * Math.log2(f0 / 440));
        const scale = HARMONY_SCALES[this.modeIdx];
        const L = scale.length;
        const key = this.keyIdx;
        const base = key + 12 * Math.floor((n - key) / 12);
        const off = n - base;

        let bestIdx = 0, bestDist = 99;
        for (let d = 0; d < L; d++) {
            for (let o = -1; o <= 1; o++) {
                const dist = Math.abs(scale[d] + 12 * o - off);
                if (dist < bestDist) { bestDist = dist; bestIdx = d + o * L; }
            }
        }
        const oct = Math.floor(bestIdx / L);
        const deg = bestIdx - oct * L;
        const candidateMidi = base + scale[deg] + 12 * oct;
        if (!this.hasStableScale) {
            this.snappedMidi = candidateMidi;
            this.scaleDeg = deg;
            this.scaleOct = oct;
            this.hasStableScale = true;
        } else if (candidateMidi !== this.snappedMidi) {
            if (candidateMidi === this.pendingMidi) this.pendingScaleFrames++;
            else {
                this.pendingMidi = candidateMidi;
                this.pendingDeg = deg;
                this.pendingOct = oct;
                this.pendingScaleFrames = 1;
            }
            const largeMove = Math.abs(candidateMidi - this.snappedMidi) >= 2 && this.voiceConfidence > 0.72;
            if (largeMove || this.pendingScaleFrames >= 3) {
                this.snappedMidi = candidateMidi;
                this.scaleDeg = this.pendingDeg;
                this.scaleOct = this.pendingOct;
                this.pendingScaleFrames = 0;
            }
        } else {
            this.pendingScaleFrames = 0;
        }

        for (let v = 0; v < 4; v++) {
            const idx = this.scaleDeg + this.degrees[v];
            const pc = ((idx % L) + L) % L;
            const io = (idx - pc) / L;
            let delta = (scale[pc] - scale[this.scaleDeg]) + 12 * (io - this.scaleOct);
            // Wider intervals lose the close-stack character and needlessly
            // exaggerate source-vowel differences.
            if (delta > 12) delta = 12;
            else if (delta < -12) delta = -12;
            this.ratioTarget[v] = Math.pow(2, delta / 12);
            this.setVoiceFilter(v, this.ratioTarget[v]);
        }

        this.lastGoodPeriod = this.period;
        if (this.smoothPeriod <= 0) this.smoothPeriod = this.period;
        this.smoothPeriod += (this.period - this.smoothPeriod) * 0.35;
    }

    process(inputs, outputs, parameters) {
        this.sr = getWorkletSampleRate();
        const output = outputs[0];
        if (!output || !output[0]) return true;
        const input = inputs[0];
        const hasInput = !!(input && input.length > 0 && input[0]);
        const inL = hasInput ? input[0] : null;
        const inR = (hasInput && input.length > 1 && input[1]) ? input[1] : null;
        const n = output[0].length;
        const outL = output[0];
        const outR = output.length > 1 ? output[1] : null;
        const sr = this.sr;

        const mixArr = parameters.mix;
        const volArr = parameters.volume;
        const mixAuto = !!(mixArr && mixArr.length > 1);
        const volAuto = !!(volArr && volArr.length > 1);
        let mix = mixArr ? mixArr[0] : 0.5;
        let vol = volArr ? volArr[0] : 1.0;

        this.updateControl(
            parameters.mode ? parameters.mode[0] : 1,
            parameters.key ? parameters.key[0] : 0,
            parameters.voices ? parameters.voices[0] : 2,
            parameters.humanize ? parameters.humanize[0] : 0.5,
            parameters.h1 ? parameters.h1[0] : 2,
            parameters.h2 ? parameters.h2[0] : 4,
            parameters.h3 ? parameters.h3[0] : -3,
            parameters.h4 ? parameters.h4[0] : 6
        );
        if (this.needResnap && this.period > 0) {
            this.updateHarmony();
            this.needResnap = false;
        }

        this.time += n / sr;
        this.frame++;
        if ((this.frame & 3) === 0) this.updateSlow();

        const gT = 1 / Math.sqrt(this.nvCount);
        for (let v = 0; v < 4; v++) {
            const t = (v < this.nvCount) ? gT : 0;
            this.vGain[v] += (t - this.vGain[v]) * 0.2;
        }

        if (this.wAbs > this.WRAP_AT) this.wAbs -= this.WRAP_BY;

        const MASK = this.MASK, ring = this.ring;
        const detRing = this.detRing, DETMASK = this.DETMASK;
        const glide = this.glideCoef, atk = this.envAttack, rel = this.envRelease;
        const nv = this.nvCount;

        for (let i = 0; i < n; i++) {
            let m = inL ? inL[i] : 0;
            if (inR) m = 0.5 * (m + inR[i]);
            const w = this.wAbs;
            ring[w & MASK] = m;
            this.markLP1 += 0.16 * (m - this.markLP1);
            this.markLP2 += 0.16 * (this.markLP1 - this.markLP2);
            this.markRing[w & MASK] = this.markLP2;

            this.lpState += 0.22 * (m - this.lpState);
            if ((w & 1) === 0) {
                detRing[this.detW & DETMASK] = this.lpState;
                this.detW++;
            }
            const am = m < 0 ? -m : m;
            this.level += (am - this.level) * 0.0008;
            this.rmsSum += m * m;
            this.rmsCount++;

            if (mixAuto) mix = mixArr[i];
            if (volAuto) vol = volArr[i];

            const gTarget = this.voiceConfidence;
            this.gateEnv += (gTarget - this.gateEnv) * (gTarget > this.gateEnv ? atk : rel);
            const gate = this.gateEnv;

            const dry = this.readAt(w - this.baseDelay);
            const dryG = Math.cos(mix * Math.PI * 0.5);
            const wetG = Math.sin(mix * Math.PI * 0.5);
            const wetScale = vol * wetG;
            this.detailState += 0.14 * (dry - this.detailState);
            const consonant = (dry - this.detailState) * (1 - gate) * 0.13;

            let wetL = 0, wetR = 0;
            if (wetScale > 1e-4 && this.period > 8) {
                for (let v = 0; v < 4; v++) {
                    const target = this.ratioTarget[v] * this.humRatio[v];
                    this.ratio[v] += (target - this.ratio[v]) * glide;
                }
                for (let v = 0; v < nv; v++) {
                    const vg = this.vGain[v];
                    if (vg < 0.0005) continue;
                    const R = this.ratio[v];
                    const shifted = this.renderPSOLA(v, w, R);
                    const g = this.voiceFilter[v].process(shifted) * vg * gate;
                    wetL += g * this.panL[v];
                    wetR += g * this.panR[v];
                }
                wetL += consonant;
                wetR += consonant;
            }

            if (outR) {
                outL[i] = dry * dryG + wetL * wetScale;
                outR[i] = dry * dryG + wetR * wetScale;
            } else {
                outL[i] = dry * dryG + (wetL + wetR) * 0.7071 * wetScale;
            }
            this.wAbs = w + 1;
        }

        this.levelActive = this.level > 0.0006;
        if (!this.levelActive) this.rmsSum = this.rmsCount = 0;
        this.runDetector();
        return true;
    }
}
registerProcessor('harmony-processor', HarmonyProcessor);
`;
    document.head.appendChild(el);
})();

// =============================================
// MODULE: EFFECTS (effects.js)
// =============================================

// Global effects parameters (defaults)
const effects = {
    reverb: {
        mix: 0.15,
        volume: 1.0,
        room: 'studio',
        impulseBuffer: null,
        duration: 1.2,
        decay: 1.8,
        damp: 20000,
        predelay: 0
    },
    delay: {
        time: 0.375,
        repetitions: 4,
        damp: 3000,
        mix: 0.4,
        sync: false,
        panSpeed: 0,
        panDepth: 0.8
    },
    distortion: {
        amount: 40,
        shape: 0.5,
        tone: 4000,
        volume: 0.8,
        mix: 1.0
    },
    fuzz: { gain: 45, bias: 0, tone: 3000, volume: 0.5, mix: 1.0 },
    overdrive: { drive: 8, tone: 6000, volume: 0.9, mix: 1.0 },
    machineReverb: {
        decay: 4,
        feedback: 0.4,
        warp: 0.2,
        mix: 0.4,
        lowCut: 100,
        highCut: 8000
    },
    compressor: { 
       threshold: -16, 
       ratio: 4.0, 
       knee: 10, 
       attack: 0.01, 
       release: 0.15,
       gain: 2.0, 
       mix: 1.0 
    },
    arpDelay: {
        time: 0.4,
        repetitions: 2,
        mix: 0.5,
        stay: 0,
        scale: 2,
        sync: 0,
        amplitude: 1.0,
        range: 1.0,
        humanize: 0.35,
        panSpeed: 0,
        panDepth: 0.8
    },
    dusk: {
        time: 1500,
        grainMix: 0.2,
        verbMix: 0.4,
        shimmer: 0.0,
        haunt: 0,
        grainSize: 0.5,
        panSpeed: 0,
        panDepth: 0.8
    },
    // h1..h4 are scale degrees in the selected mode, so the same number means a
    // third in major/minor and a semitone in chromatic.
    harmony: {
        mix: 0.5,
        volume: 1.0,
        voices: 2,
        mode: 1,
        key: 0,
        h1: 2,
        h2: 4,
        h3: -3,
        h4: 6,
        humanize: 0.5
    },
    griz: {
        rate: 4.0,
        wave: 1,
        depth: 0.8,
        bias: 0.5,
        vcfMode: 0,
        drive: 10,
        makeup: 1.0,
        slewLimit: 0,
        mix: 1.0
    },
    zigZ: { rate: 4, depth: 0.7, phase: 0.0 },
    eq: {
        lcFreq: 20,
        lsFreq: 100, lsGain: 0,
        p1Freq: 1000, p1Gain: 0, p1Q: 0.707,
        p2Freq: 500, p2Gain: 0, p2Q: 0.707,
        p3Freq: 1000, p3Gain: 0, p3Q: 0.707,
        p4Freq: 2000, p4Gain: 0, p4Q: 0.707,
        p5Freq: 4000, p5Gain: 0, p5Q: 0.707,
        p6Freq: 8000, p6Gain: 0, p6Q: 0.707,
        hsFreq: 5000, hsGain: 0,
        hcFreq: 20000
    }
};

// Immutable copy of factory defaults for reset functionality
const FACTORY_EFFECTS = JSON.parse(JSON.stringify(effects));

const DEFAULT_FX_PRESETS = {
    // --- Vocal Chains ---
    'Vocal Air': 'CQATFODBVKZG',
    'Vocal Crunch': 'CQOTFADBVKZG',
    'Vocal Space': 'KCQATFODBVGZ',
    // --- Guitar Chains ---
    'Guitar Clean': 'CQATFODBVKZG',
    'Guitar Crunch': 'OCQATFDBVKZG',
    'Guitar Lead': 'OCQDATFBVKZG',
    'Shoegaze': 'FDBKQCATVOZG',
    'Metal Lead': 'OTDQCAFBVKZG',
    // --- Bass Chains ---
    'Bass Heavy': 'CQOATFDBVKZG',
    'Bass Fuzz': 'FCQOATDBVKZG',
    // --- Delay/Echo Chains ---
    'Dub Echo': 'DQCATFBVKZG',
    'Slapback': 'DCQATFOBVKZG',
    'Arp Cascade': 'AKDQCTFOBVGZ',
    // --- Ambient/Drone Chains ---
    'Ethereal': 'KBAQCTFODVZG',
    'Drone Void': 'KVDQCATFOBZG',
    'Drone Grit': 'FTVQCAODBKZG',
    'Deep Space': 'KVDBQCATFOZG',
    // --- Lo-Fi Chains ---
    'Lo-Fi Tape': 'ZGCQDATFOVBK',
    'Lo-Fi Vinyl': 'GZVQCATFODBK',
    'Tape Sludge': 'FOCQATDBVKZG',
    // --- Experimental Chains ---
    'Exp Granular': 'AKZQCTFODBVG',
    'Glitch Storm': 'ZAFQCTODBVGK',
    'Broken Radio': 'QTCAFODBVKZG',
    // --- Utility Chains ---
    'Width': 'ZKQCATFODBVG',
    'Crystal Pluck': 'ACQKFTODBVZG',
    'Techno Kick': 'TQCAFODBVKZG',
    'Master Glue': 'QCG'
};

// Effect colors for UI
const effectColors = {
    reverb: 'lightblue',
    machineReverb: 'cyan',
    delay: 'green',
    distortion: 'yellow',
    fuzz: 'orange',
    overdrive: 'red',
    compressor: 'lightgreen',
    arpDelay: '#e0f',
    dusk: 'SlateBlue',
    harmony: '#F5F5DC',
    griz: 'gray',
    zigZ: '#ff00ff',
    reverse: 'white', 
    eq: '#4fd'
};

// --- FACTORY GLOBAL PRESETS ---
const DEFAULT_GLOBAL_PRESETS = {
    "Init / Clean": {
        chain: "QCATFODBVKZG",
        active: { eq: false, compressor: false, reverb: false, dusk: false, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: JSON.parse(JSON.stringify(effects))
    },
    "Voice (Lead)": {
        chain: "CQBATFODVKZG",
        active: { eq: true, compressor: true, reverb: true, dusk: false, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            eq: { ...effects.eq, lcFreq: 90, lsFreq: 200, lsGain: 1.0, p1Freq: 1200, p1Gain: -3.0, p1Q: 1.5, hsFreq: 8000, hsGain: 3.0, hcFreq: 16000 },
            compressor: { ...effects.compressor, threshold: -18, ratio: 3.5, attack: 0.008, release: 0.12, gain: 3.5 },
            reverb: { ...effects.reverb, room: 'medium', mix: 0.22, damp: 6000, predelay: 0.02 }
        }
    },
    "Drums (Punch)": {
        chain: "CTQAFODBVKZG",
        active: { eq: true, compressor: true, reverb: true, distortion: true, dusk: false, delay: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            eq: { ...effects.eq, lcFreq: 25, lsFreq: 60, lsGain: 4.0, p1Freq: 350, p1Gain: -4.0, p1Q: 1.2, hsFreq: 8000, hsGain: 2.5, hcFreq: 18000 },
            compressor: { ...effects.compressor, threshold: -20, ratio: 6.0, attack: 0.025, release: 0.08, gain: 4.5 },
            distortion: { ...effects.distortion, amount: 8, tone: 6000, mix: 0.15 },
            reverb: { ...effects.reverb, room: 'medium', mix: 0.12, damp: 5000, predelay: 0.01 }
        }
    },
    "Bass (Solid)": {
        chain: "CQATFODBVKZG",
        active: { eq: true, compressor: true, overdrive: true, dusk: false, delay: false, distortion: false, fuzz: false, reverb: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -16, ratio: 8.0, attack: 0.015, release: 0.18, gain: 3.5 },
            eq: { ...effects.eq, lcFreq: 35, lsFreq: 80, lsGain: 4.0, p1Freq: 250, p1Gain: -3.0, p2Freq: 1500, p2Gain: 2.0, hsFreq: 5000, hsGain: 0 },
            overdrive: { ...effects.overdrive, drive: 18, tone: 2500, mix: 0.35 }
        }
    },
    "Guitar (Acoustic)": {
        chain: "CQKATFODBVZG",
        active: { eq: true, compressor: true, reverb: true, dusk: true, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -18, ratio: 3.5, attack: 0.015, release: 0.25, gain: 3.0 },
            eq: { ...effects.eq, lcFreq: 70, p1Freq: 350, p1Gain: -2.5, p1Q: 0.8, hsFreq: 4000, hsGain: 2.5, hcFreq: 14000 },
            dusk: { ...effects.dusk, shimmer: 0.15, verbMix: 0.25, grainMix: 0.02, time: 1800, haunt: 10 },
            reverb: { ...effects.reverb, room: 'medium', mix: 0.18, damp: 6000, predelay: 0.02 }
        }
    },
    "Guitar (Rock)": {
        chain: "OCQATFDBVKZG",
        active: { eq: true, overdrive: true, compressor: true, reverb: true, dusk: false, delay: false, distortion: false, fuzz: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -16, ratio: 3.5, attack: 0.01, release: 0.12, gain: 2.5 },
            overdrive: { ...effects.overdrive, drive: 28, tone: 4500, mix: 1.0 },
            eq: { ...effects.eq, lcFreq: 90, p1Freq: 800, p1Gain: 2.5, p1Q: 0.8, hsFreq: 3500, hsGain: 2.5, hcFreq: 14000 },
            reverb: { ...effects.reverb, room: 'medium', mix: 0.18, damp: 5000, predelay: 0.015 }
        }
    },
    "Guitar (Psychedelic)": {
        chain: "ZDAQCTFOBVKG",
        active: { eq: true, delay: true, reverb: true, zigZ: true, compressor: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, dusk: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            zigZ: { rate: 1.5, depth: 0.8, phase: 0.0 },
            delay: { ...effects.delay, time: 0.45, repetitions: 8, mix: 0.45, panSpeed: 0.3, panDepth: 0.6, damp: 4000 },
            reverb: { ...effects.reverb, room: 'large', mix: 0.4, damp: 4000, predelay: 0.03, duration: 3.0 }
        }
    },
    "Guitar (Noise)": {
        chain: "FTVQCAODBKZG",
        active: { eq: true, distortion: true, machineReverb: true, fuzz: true, dusk: false, compressor: false, reverb: false, overdrive: false, delay: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            fuzz: { ...effects.fuzz, gain: 42, bias: 0.25, tone: 2200, mix: 1.0 },
            distortion: { ...effects.distortion, amount: 55, tone: 7000, mix: 0.45 },
            machineReverb: { ...effects.machineReverb, decay: 5.0, warp: 0.75, mix: 0.55, feedback: 0.6 },
            eq: { ...effects.eq, lcFreq: 120, p1Freq: 1500, p1Gain: 3.0, hcFreq: 9000 }
        }
    },
    "Style: Dub": {
        chain: "DQCATFOBVKZG",
        active: { eq: true, delay: true, compressor: true, reverb: true, dusk: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, ratio: 4.0, threshold: -14, attack: 0.01, release: 0.35, gain: 2.5 },
            eq: { ...effects.eq, lcFreq: 25, lsFreq: 80, lsGain: 6.0, p1Freq: 500, p1Gain: -2.0, hsFreq: 3500, hsGain: -3.0, hcFreq: 4000 },
            delay: { ...effects.delay, time: 0.5, repetitions: 10, damp: 600, mix: 0.55, panSpeed: 0.15, panDepth: 0.8 },
            reverb: { ...effects.reverb, room: 'large', mix: 0.35, damp: 3000, predelay: 0.04, duration: 3.0 }
        }
    },
    "Style: Noise Rock": {
        chain: "TFQCAODBVKZG",
        active: { eq: true, fuzz: true, delay: true, compressor: true, reverb: false, distortion: false, overdrive: false, machineReverb: false, dusk: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -16, ratio: 5.0, attack: 0.005, release: 0.08, gain: 3.5 },
            distortion: { ...effects.distortion, amount: 35, tone: 6000, mix: 0.9 },
            fuzz: { ...effects.fuzz, gain: 42, bias: 0.15, tone: 2200, mix: 1.0 },
            eq: { ...effects.eq, lcFreq: 90, p1Freq: 1000, p1Gain: 5.0, p1Q: 1.2, hsFreq: 4000, hsGain: 3.0, hcFreq: 10000 },
            delay: { ...effects.delay, time: 0.08, repetitions: 1, mix: 0.2, damp: 4000 }
        }
    },
    "Lo-Fi Tape": {
        chain: "ZGCQDATFOVBK",
        active: { eq: true, zigZ: true, griz: true, compressor: true, delay: true, overdrive: true, dusk: false, reverb: false, distortion: false, fuzz: false, machineReverb: false, arpDelay: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            eq: { ...effects.eq, lcFreq: 180, lsFreq: 400, lsGain: -2, p1Freq: 400, p1Gain: -2, hsFreq: 5000, hsGain: -5, hcFreq: 8000 },
            zigZ: { rate: 0.08, depth: 0.12, phase: 0 },
            griz: { ...effects.griz, mix: 0.15, grainSize: 0.05, density: 0.3, spread: 0.2 },
            compressor: { ...effects.compressor, threshold: -18, ratio: 3.5, attack: 0.06, release: 0.35, gain: 2.5 },
            overdrive: { ...effects.overdrive, drive: 10, tone: 3500, mix: 0.35 },
            delay: { ...effects.delay, time: 0.07, repetitions: 1, mix: 0.2, panSpeed: 0, damp: 3000 }
        }
    },
    "Ambient Wash": {
        chain: "QKVDG",
        active: { eq: true, dusk: true, machineReverb: true, delay: true, reverb: false, distortion: false, fuzz: false, overdrive: false, arpDelay: false, zigZ: false, compressor: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            dusk: { ...effects.dusk, shimmer: 0.75, verbMix: 0.55, grainMix: 0.12, time: 3500, haunt: 25 },
            machineReverb: { ...effects.machineReverb, decay: 9.0, mix: 0.45, warp: 0.5, feedback: 0.7 },
            delay: { ...effects.delay, time: 0.65, repetitions: 7, mix: 0.35, panSpeed: 0.15, panDepth: 0.5, damp: 5000 },
            eq: { ...effects.eq, lcFreq: 50, lsFreq: 120, lsGain: 1.0, hsFreq: 8000, hsGain: -2.0, hcFreq: 10000 }
        }
    },
    "Ambient Pad": {
        chain: "KQBVDG",
        active: { dusk: true, eq: true, compressor: true, reverb: true, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            dusk: { ...effects.dusk, shimmer: 0.6, verbMix: 0.5, grainMix: 0.15, time: 2500, haunt: 30 },
            compressor: { ...effects.compressor, threshold: -14, ratio: 2.0, attack: 0.08, release: 0.5, gain: 2.0 },
            reverb: { ...effects.reverb, room: 'cathedral', mix: 0.45, damp: 4000, predelay: 0.05 },
            eq: { ...effects.eq, lcFreq: 50, lsFreq: 120, lsGain: 1, p1Freq: 800, p1Gain: -1, hsFreq: 10000, hsGain: 2, hcFreq: 16000 }
        }
    },
    "Electronic Pulse": {
        chain: "CQDATFVBKZG",
        active: { compressor: true, eq: true, delay: true, arpDelay: true, distortion: false, fuzz: false, overdrive: false, reverb: true, dusk: false, machineReverb: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -18, ratio: 4.0, attack: 0.005, release: 0.1, gain: 3.0 },
            eq: { ...effects.eq, lcFreq: 40, lsFreq: 100, lsGain: 2, p1Freq: 2000, p1Gain: -2, hsFreq: 8000, hsGain: 3, hcFreq: 18000 },
            delay: { ...effects.delay, time: 0.3, repetitions: 4, damp: 4000, mix: 0.35, panSpeed: 0.5, panDepth: 0.7 },
            arpDelay: { ...effects.arpDelay, time: 0.25, repetitions: 5, mix: 0.4, scale: 1, sync: 0, humanize: 0.2 },
            reverb: { ...effects.reverb, room: 'hall', mix: 0.3, damp: 6000, predelay: 0.03 }
        }
    },
    "Cinematic Score": {
        chain: "CQKBDG",
        active: { compressor: true, eq: true, dusk: true, reverb: true, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -16, ratio: 2.5, attack: 0.05, release: 0.3, gain: 2.0 },
            eq: { ...effects.eq, lcFreq: 35, lsFreq: 100, lsGain: 2, p1Freq: 600, p1Gain: -1.5, p1Q: 0.7, hsFreq: 10000, hsGain: 2.5, hcFreq: 18000 },
            dusk: { ...effects.dusk, shimmer: 0.3, verbMix: 0.4, grainMix: 0.05, time: 2000, haunt: 20 },
            reverb: { ...effects.reverb, room: 'hall', mix: 0.4, damp: 5000, predelay: 0.04, duration: 2.5 }
        }
    },
    "Drone (Deep Space)": {
        chain: "KVQCATFODBZG",
        active: { dusk: true, machineReverb: true, eq: true, reverb: false, delay: false, distortion: false, fuzz: false, overdrive: false, arpDelay: false, zigZ: false, compressor: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            dusk: { ...effects.dusk, time: 5000, grainMix: 0.25, verbMix: 0.55, shimmer: 0.35, haunt: 50 },
            machineReverb: { ...effects.machineReverb, decay: 10.0, mix: 0.5, warp: 0.7, feedback: 0.8 },
            eq: { ...effects.eq, lcFreq: 35, lsFreq: 80, lsGain: 2.0, hsFreq: 4000, hsGain: -4.0, hcFreq: 8000 }
        }
    },
    "Exp (Glitch Texture)": {
        chain: "ZAFQCTODBVG",
        active: { zigZ: true, arpDelay: true, fuzz: true, eq: true, compressor: true, reverb: false, delay: false, distortion: false, overdrive: false, machineReverb: false, dusk: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            zigZ: { rate: 14.0, depth: 0.9, phase: 0.0 },
            arpDelay: { ...effects.arpDelay, time: 0.04, repetitions: 8, mix: 0.75, scale: 19, sync: 0, humanize: 0.15 },
            fuzz: { ...effects.fuzz, gain: 48, bias: 0.4, tone: 7000, mix: 0.55 },
            compressor: { ...effects.compressor, threshold: -22, ratio: 5.0, attack: 0.002, release: 0.08, gain: 3.0 },
            eq: { ...effects.eq, lcFreq: 80, p1Freq: 2000, p1Gain: 4.0, p1Q: 1.5, hcFreq: 12000 }
        }
    },
    "Style: Experimental": {
        chain: "AKZQCTFODBVG",
        active: { arpDelay: true, dusk: true, zigZ: true, eq: true, distortion: false, machineReverb: false, compressor: false, reverb: false, fuzz: false, overdrive: false, delay: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            arpDelay: { ...effects.arpDelay, time: 0.12, mix: 0.55, scale: 19, stay: 0, humanize: 0.1 },
            dusk: { ...effects.dusk, haunt: 120, grainMix: 0.5, verbMix: 0.35, time: 600, shimmer: 0.2 },
            zigZ: { rate: 6.0, depth: 0.85, phase: 0.0 },
            eq: { ...effects.eq, lcFreq: 60, p1Freq: 1500, p1Gain: 3.0, p1Q: 1.0, hcFreq: 10000 }
        }
    },
    "Style: Rock": {
        chain: "OCQATFDBVKZG",
        active: { overdrive: true, compressor: true, eq: true, reverb: true, dusk: false, delay: false, distortion: false, fuzz: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            compressor: { ...effects.compressor, threshold: -16, ratio: 4.5, attack: 0.008, release: 0.1, gain: 3.0 },
            overdrive: { ...effects.overdrive, drive: 20, tone: 4000, mix: 1.0 },
            eq: { ...effects.eq, lcFreq: 80, lsFreq: 100, lsGain: 2.5, p1Freq: 800, p1Gain: 2.0, hsFreq: 5000, hsGain: 2.5, hcFreq: 14000 },
            reverb: { ...effects.reverb, room: 'medium', mix: 0.2, damp: 5000, predelay: 0.015 }
        }
    },
    "Master (Glue)": {
        chain: "QCG",
        active: { eq: true, compressor: true, reverb: false, dusk: false, delay: false, distortion: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            eq: { ...effects.eq, lcFreq: 25, lsFreq: 80, lsGain: 1.5, p1Freq: 500, p1Gain: -1.0, p1Q: 0.7, hsFreq: 12000, hsGain: 1.5, hcFreq: 18000 },
            compressor: { ...effects.compressor, threshold: -12, ratio: 2.0, attack: 0.03, release: 0.35, gain: 1.5, mix: 0.8 }
        }
    },
    "Voice (Radio)": {
        chain: "CQTAFODBVKZG",
        active: { eq: true, compressor: true, distortion: true, delay: true, reverb: false, dusk: false, fuzz: false, overdrive: false, machineReverb: false, arpDelay: false, zigZ: false, griz: false, harmony: false },
        params: {
            ...JSON.parse(JSON.stringify(effects)),
            eq: { ...effects.eq, lcFreq: 350, hcFreq: 3500, p1Freq: 1500, p1Gain: 5.0, p1Q: 1.8, hsFreq: 2000, hsGain: -3.0 },
            compressor: { ...effects.compressor, threshold: -22, ratio: 8.0, attack: 0.005, release: 0.08, gain: 5.0 },
            distortion: { ...effects.distortion, amount: 50, tone: 4000, mix: 0.25 },
            delay: { ...effects.delay, time: 0.08, repetitions: 2, mix: 0.15, damp: 3000 }
        }
    }
};

// --- MIDI CC to Effect Parameter Mapping ---
// Fallback defaults for dynamic MIDI Learn mappings
const DEFAULT_MIDI_CC_MAP = {
    // Reverb
    70: { type: 'effect', e: 'reverb', p: 'mix', min: 0, max: 1 },
    71: { type: 'effect', e: 'reverb', p: 'volume', min: 0.1, max: 3 },
    // Machine Reverb
    72: { type: 'effect', e: 'machineReverb', p: 'decay', min: 0.1, max: 10 },
    73: { type: 'effect', e: 'machineReverb', p: 'feedback', min: 0, max: 0.99 },
    75: { type: 'effect', e: 'machineReverb', p: 'mix', min: 0, max: 1 },
    // Delay
    76: { type: 'effect', e: 'delay', p: 'time', min: 0.01, max: 2 },
    77: { type: 'effect', e: 'delay', p: 'repetitions', min: 0, max: 10 },
    78: { type: 'effect', e: 'delay', p: 'damp', min: 200, max: 20000 },
    79: { type: 'effect', e: 'delay', p: 'mix', min: 0, max: 1 },
    // Distortion
    80: { type: 'effect', e: 'distortion', p: 'amount', min: 0, max: 100 },
    82: { type: 'effect', e: 'distortion', p: 'tone', min: 200, max: 20000 },
    83: { type: 'effect', e: 'distortion', p: 'volume', min: 0, max: 1.5 },
    84: { type: 'effect', e: 'distortion', p: 'mix', min: 0, max: 1 },
    // Fuzz
    25: { type: 'effect', e: 'fuzz', p: 'bias', min: -0.5, max: 0.5 },
    85: { type: 'effect', e: 'fuzz', p: 'gain', min: 1, max: 50 },
    86: { type: 'effect', e: 'fuzz', p: 'tone', min: 100, max: 10000 },
    87: { type: 'effect', e: 'fuzz', p: 'volume', min: 0, max: 1.5 },
    88: { type: 'effect', e: 'fuzz', p: 'mix', min: 0, max: 1 },
    // Overdrive
    89: { type: 'effect', e: 'overdrive', p: 'drive', min: 0, max: 50 },
    90: { type: 'effect', e: 'overdrive', p: 'tone', min: 100, max: 10000 },
    91: { type: 'effect', e: 'overdrive', p: 'volume', min: 0, max: 1.5 },
    92: { type: 'effect', e: 'overdrive', p: 'mix', min: 0, max: 1 },
    // Compressor
    118: { type: 'effect', e: 'compressor', p: 'threshold', min: -100, max: 0 },
    119: { type: 'effect', e: 'compressor', p: 'ratio', min: 1, max: 20 },
    120: { type: 'effect', e: 'compressor', p: 'knee', min: 0, max: 40 },
    121: { type: 'effect', e: 'compressor', p: 'attack', min: 0, max: 1 },
    122: { type: 'effect', e: 'compressor', p: 'release', min: 0.01, max: 1 },
    123: { type: 'effect', e: 'compressor', p: 'mix', min: 0, max: 1 },
    // Dusk
    124: { type: 'effect', e: 'dusk', p: 'time', min: 10, max: 5000 },
    125: { type: 'effect', e: 'dusk', p: 'grainMix', min: 0, max: 1 },
    126: { type: 'effect', e: 'dusk', p: 'verbMix', min: 0, max: 1 },
    127: { type: 'effect', e: 'dusk', p: 'shimmer', min: 0, max: 1 },
    // Griz (Gristleizer)
    102: { type: 'effect', e: 'griz', p: 'rate', min: 0.1, max: 20 },
    103: { type: 'effect', e: 'griz', p: 'depth', min: 0, max: 1 },
    104: { type: 'effect', e: 'griz', p: 'drive', min: 1, max: 50 },
    106: { type: 'effect', e: 'griz', p: 'makeup', min: 0, max: 4 },
    105: { type: 'effect', e: 'griz', p: 'mix', min: 0, max: 1 },
    // EQ (Mapping main controls)
    60: { type: 'effect', e: 'eq', p: 'lcFreq', min: 20, max: 500 },
    61: { type: 'effect', e: 'eq', p: 'lsFreq', min: 40, max: 1000 },
    62: { type: 'effect', e: 'eq', p: 'lsGain', min: -24, max: 24 },
    63: { type: 'effect', e: 'eq', p: 'p1Freq', min: 60, max: 2000 },
    64: { type: 'effect', e: 'eq', p: 'p1Gain', min: -24, max: 24 },
    65: { type: 'effect', e: 'eq', p: 'p1Q', min: 0.1, max: 10 },
    66: { type: 'effect', e: 'eq', p: 'hsFreq', min: 4000, max: 20000 },
    67: { type: 'effect', e: 'eq', p: 'hsGain', min: -24, max: 24 },
    68: { type: 'effect', e: 'eq', p: 'hcFreq', min: 8000, max: 22000 }
};

const COMPRESSOR_PRESETS = {
    'default': { threshold: -16, ratio: 4, knee: 10, attack: 0.01, release: 0.15, gain: 2.0, mix: 1.0 },
    'modern': { threshold: -20, ratio: 4, knee: 15, attack: 0.005, release: 0.1, gain: 3.0, mix: 1.0 },
    'drums': { threshold: -24, ratio: 6, knee: 5, attack: 0.015, release: 0.1, gain: 4.0, mix: 1.0 },
    'guitar': { threshold: -18, ratio: 3, knee: 20, attack: 0.02, release: 0.2, gain: 2.5, mix: 1.0 },
    'vocals': { threshold: -18, ratio: 2.5, knee: 10, attack: 0.01, release: 0.2, gain: 3.0, mix: 1.0 },
    'soft': { threshold: -12, ratio: 1.5, knee: 30, attack: 0.05, release: 0.5, gain: 1.5, mix: 1.0 },
    'hard': { threshold: -30, ratio: 12, knee: 0, attack: 0.002, release: 0.05, gain: 6.0, mix: 1.0 },
    'sustain': { threshold: -32, ratio: 8, knee: 5, attack: 0.005, release: 0.8, gain: 5.0, mix: 1.0 },
    'parallel-crush': { threshold: -30, ratio: 10, knee: 0, attack: 0.005, release: 0.1, gain: 8.0, mix: 1.0 },
    'gentle-glide': { threshold: -10, ratio: 1.5, knee: 30, attack: 0.1, release: 0.6, gain: 1.0, mix: 0.8 },
    'snap': { threshold: -20, ratio: 6, knee: 3, attack: 0.03, release: 0.15, gain: 3.0, mix: 1.0 }
};

const DELAY_PRESETS = {
    'default': { time: 0.375, repetitions: 4, damp: 3000, mix: 0.4, panSpeed: 0, panDepth: 0.8, sync: false },
    'slapback': { time: 0.11, repetitions: 1, damp: 6000, mix: 0.30, panSpeed: 0, panDepth: 0.8, sync: false },
    'dotted8th': { time: 0.45, repetitions: 5, damp: 2500, mix: 0.45, panSpeed: 0, panDepth: 0.8, sync: false },
    'dub': { time: 0.6, repetitions: 8, damp: 600, mix: 0.6, panSpeed: 0.1, panDepth: 0.8, sync: false },
    'infinite': { time: 0.25, repetitions: 10, damp: 18000, mix: 0.65, panSpeed: 0, panDepth: 0.8, sync: false },
    'ping-pong': { time: 0.4, repetitions: 6, damp: 4000, mix: 0.5, panSpeed: 1.5, panDepth: 0.9, sync: false },
    'short-ambience': { time: 0.08, repetitions: 3, damp: 1500, mix: 0.25, panSpeed: 0, panDepth: 0.8, sync: false },
    'tape-echo': { time: 0.35, repetitions: 5, damp: 1800, mix: 0.4, panSpeed: 0.2, panDepth: 0.6, sync: false },
    'rhythmic': { time: 0.25, repetitions: 4, damp: 3500, mix: 0.35, panSpeed: 0.5, panDepth: 0.7, sync: false }
};

const DISTORTION_PRESETS = {
    'default': { amount: 35, shape: 0.5, tone: 5000, volume: 0.8, mix: 1.0 },
    'tube-warmth': { amount: 20, shape: 0.5, tone: 3000, volume: 0.9, mix: 0.8 },
    'analog-edge': { amount: 50, shape: 0.5, tone: 6000, volume: 0.75, mix: 1.0 },
    'console-slam': { amount: 80, shape: 0.5, tone: 12000, volume: 0.6, mix: 1.0 },
    'bit-crush': { amount: 60, shape: 0.8, tone: 4000, volume: 0.7, mix: 0.9 },
    'tape-saturate': { amount: 15, shape: 0.3, tone: 5500, volume: 0.95, mix: 0.7 }
};

const FUZZ_PRESETS = {
    'Vintage Fuzz': { gain: 25, tone: 5000, volume: 0.5, mix: 1.0, bias: 0.0 },
    'Big Muff': { gain: 45, tone: 800, volume: 0.8, mix: 1.0, bias: 0.0 },
    'Velcro Sputter': { gain: 50, tone: 5000, volume: 0.9, mix: 1.0, bias: 0.4 },
    'Drone Fuzz': { gain: 50, tone: 400, volume: 0.8, mix: 1.0, bias: -0.3 },
    'Fuzz Face': { gain: 35, tone: 3000, volume: 0.7, mix: 0.9, bias: 0.1 }
};

const OVERDRIVE_PRESETS = {
    'Clean Boost': { drive: 3, tone: 8000, volume: 1.0, mix: 1.0 },
    'American Sparkle': { drive: 6, tone: 7000, volume: 1.0, mix: 1.0 },
    'British Crunch': { drive: 15, tone: 4000, volume: 0.9, mix: 1.0 },
    'Thick Overdrive': { drive: 25, tone: 1000, volume: 0.9, mix: 1.0 },
    'Blues Breaker': { drive: 10, tone: 3500, volume: 0.95, mix: 1.0 },
    'Lead Boost': { drive: 20, tone: 5000, volume: 0.85, mix: 1.0 }
};

const MACHINE_PRESETS = {
    'default': { decay: 2.5, feedback: 0.3, warp: 0.5, mix: 0.5, highCut: 8000, lowCut: 100 },
    'industrial': { decay: 1.0, feedback: 0.8, warp: 0.9, mix: 0.6, highCut: 8000, lowCut: 100 },
    'ethereal': { decay: 6.0, feedback: 0.4, warp: 0.1, mix: 0.7, highCut: 8000, lowCut: 100 },
    'metallic': { decay: 0.5, feedback: 0.9, warp: 0.7, mix: 0.5, highCut: 8000, lowCut: 100 },
    'drone-verb': { decay: 8.0, feedback: 0.6, warp: 0.2, mix: 0.8, highCut: 8000, lowCut: 100 },
    'shimmer-machine': { decay: 5.0, feedback: 0.5, warp: 0.05, mix: 0.65, highCut: 12000, lowCut: 200 },
    'lo-fi spring': { decay: 1.8, feedback: 0.6, warp: 0.8, mix: 0.55, highCut: 5000, lowCut: 300 }
};

const ARPDELAY_PRESETS = {
    'maj-chord': { time: 0.4, repetitions: 6, mix: 0.5, stay: 0, scale: 1, sync: 0, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0, panDepth: 0.8 },
    'min-chord': { time: 0.4, repetitions: 6, mix: 0.5, stay: 0, scale: 2, sync: 0, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0, panDepth: 0.8 },
    'angel-oct': { time: 0.3, repetitions: 5, mix: 0.6, stay: 0, scale: 0, sync: 0, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0, panDepth: 0.8 },
    'frozen': { time: 0.5, repetitions: 9, mix: 0.5, stay: 1, scale: 1, sync: 0, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0, panDepth: 0.8 },
    'swirling': { time: 0.4, repetitions: 8, mix: 0.5, stay: 0, scale: 4, sync: 1, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0.8, panDepth: 0.8 },
    'sync-trip': { time: 0.33, repetitions: 7, mix: 0.5, stay: 0, scale: 4, sync: 1, amplitude: 1.0, range: 1, humanize: 0.35, panSpeed: 0, panDepth: 0.8 },
    'pentatonic-rise': { time: 0.35, repetitions: 5, mix: 0.55, stay: 0, scale: 3, sync: 0, amplitude: 1.0, range: 1, humanize: 0.3, panSpeed: 0.3, panDepth: 0.7 },
    'chromatic-descent': { time: 0.25, repetitions: 8, mix: 0.45, stay: 0, scale: 5, sync: 0, amplitude: 1.0, range: 2, humanize: 0.4, panSpeed: 0, panDepth: 0.8 }
};

const REVERB_PRESETS = {
    'small': { room: 'small', volume: 1.0, mix: 0.2, damp: 12000, predelay: 0 },
    'studio': { room: 'studio', volume: 1.0, mix: 0.25, damp: 9000, predelay: 0.01 },
    'medium': { room: 'medium', volume: 1.0, mix: 0.35, damp: 8000, predelay: 0.015 },
    'large': { room: 'large', volume: 1.0, mix: 0.45, damp: 6000, predelay: 0.03 },
    'hall': { room: 'hall', volume: 1.0, mix: 0.5, damp: 5500, predelay: 0.04 },
    'plate': { room: 'plate', volume: 1.0, mix: 0.4, damp: 13000, predelay: 0.005 },
    'bright-plate': { room: 'plate', volume: 1.1, mix: 0.45, damp: 18000, predelay: 0.008, duration: 2.0 },
    'spring': { room: 'spring', volume: 1.0, mix: 0.3, damp: 7000, predelay: 0 },
    'cathedral': { room: 'cathedral', volume: 1.2, mix: 0.6, damp: 4500, predelay: 0.06 },
    'washed-out': { room: 'large', volume: 0.9, mix: 1.0, damp: 3500, predelay: 0.02 },
    'tight-drum': { room: 'small', volume: 1.0, mix: 0.15, damp: 10000, predelay: 0.005, duration: 0.4 },
    'ambient-cloud': { room: 'cathedral', volume: 1.1, mix: 0.8, damp: 3000, predelay: 0.08, duration: 4.5, decay: 2.4 },
    'dark-cave': { room: 'hall', volume: 1.15, mix: 0.7, damp: 1500, predelay: 0.07, duration: 3.5, decay: 2.8 },
    'dub-space': { room: 'hall', volume: 1.0, mix: 0.55, damp: 2500, predelay: 0.09, duration: 2.8 },
    'vocal-room': { room: 'medium', volume: 1.0, mix: 0.2, damp: 10000, predelay: 0.02, duration: 0.8 },
    'garage': { room: 'large', volume: 1.0, mix: 0.35, damp: 4000, predelay: 0.03, duration: 1.5 },
    'shimmer-hall': { room: 'cathedral', volume: 1.3, mix: 0.65, damp: 8000, predelay: 0.05, duration: 3.5, decay: 2.0 }
};

const DUSK_PRESETS = {
    'default': { time: 1500, grainMix: 0.2, verbMix: 0.4, shimmer: 0.0, haunt: 0, grainSize: 0.5, panSpeed: 0, panDepth: 0.8 },
    'shimmer-pad': { time: 1400, grainMix: 0.0, verbMix: 0.7, shimmer: 0.7, haunt: 0, grainSize: 0.5, panSpeed: 0, panDepth: 0.8 },
    'ghost-choir': { time: 980, grainMix: 0.3, verbMix: 0.5, shimmer: 0.0, haunt: 413, grainSize: 0.8, panSpeed: 0, panDepth: 0.8 },
    'horror-drone': { time: 2500, grainMix: 0.0, verbMix: 0.5, shimmer: 0.0, haunt: 200, grainSize: 0.9, panSpeed: 0.1, panDepth: 0.8 },
    'glitch-verb': { time: 537, grainMix: 0.8, verbMix: 0.4, shimmer: 0.3, haunt: 60, grainSize: 0.1, panSpeed: 0, panDepth: 0.8 },
    'deep-space': { time: 4000, grainMix: 0.1, verbMix: 0.6, shimmer: 0.1, haunt: 50, grainSize: 0.9, panSpeed: 0, panDepth: 0.8 },
    'eerie-whisper': { time: 700, grainMix: 0.15, verbMix: 0.55, shimmer: 0.4, haunt: 300, grainSize: 0.6, panSpeed: 0.05, panDepth: 0.8 },
    'frozen-texture': { time: 3500, grainMix: 0.05, verbMix: 0.65, shimmer: 0.2, haunt: 80, grainSize: 0.95, panSpeed: 0.02, panDepth: 0.6 }
};

const ZIGZ_PRESETS = {
    'default': { rate: 4, depth: 0.7, phase: 0.0 },
    'slow-pan': { rate: 0.5, depth: 0.8, phase: 0.0 },
    'fast-chop': { rate: 0.25, depth: 1.0, phase: 0.0 },
    'offset-mid': { rate: 2.0, depth: 1.0, phase: 0.5 },
    'subtle-sway': { rate: 8.0, depth: 0.3, phase: 0.0 },
    'tremolo-pulse': { rate: 6.0, depth: 0.9, phase: 0.0 },
    'wide-drift': { rate: 0.2, depth: 0.6, phase: 0.25 }
};

const GRIZ_PRESETS = {
    'default': { rate: 4.0, wave: 1, depth: 0.8, bias: 0.5, drive: 10.0, vcfMode: 0, makeup: 1.0, slewLimit: 0, mix: 1.0 },
    'slow-grind': { rate: 0.5, wave: 3, depth: 1.0, bias: 0.2, drive: 30.0, vcfMode: 1, makeup: 1.0, slewLimit: 0, mix: 1.0 },
    'fast-chop': { rate: 12.0, wave: 3, depth: 1.0, bias: 0.5, drive: 5.0, vcfMode: 0, makeup: 1.0, slewLimit: 0, mix: 1.0 },
    'bandpass-sweep': { rate: 2.0, wave: 0, depth: 0.9, bias: 0.5, drive: 20.0, vcfMode: 2, makeup: 1.0, slewLimit: 0, mix: 0.8 },
    'stutter': { rate: 8.0, wave: 3, depth: 1.0, bias: 0.8, drive: 15.0, vcfMode: 0, makeup: 1.0, slewLimit: 0, mix: 1.0 },
    'vinyl-crackle': { rate: 16.0, wave: 1, depth: 0.4, bias: 0.3, drive: 8.0, vcfMode: 1, makeup: 1.2, slewLimit: 5, mix: 0.7 }
};

// mode: 0 = chromatic (degrees are semitones), 1 = major, 2 = natural minor.
// HARMONY (H) — DISABLED from chain legend & hidden from users since v0.76.02.
// Output sounds metallic and artificial; pitch-shift voices lack proper formant preservation.
// TODO: Rework with formant-correct pitch-shift and better pitch-tracking before re-enabling.
const HARMONY_PRESETS = {
    'default': { voices: 2, mode: 1, key: 0, h1: 2, h2: 4, h3: -3, h4: 6, humanize: 0.5, mix: 0.5, volume: 1.0 },
    'beach-boys': { voices: 3, mode: 1, key: 0, h1: 4, h2: 7, h3: -3, h4: 6, humanize: 0.65, mix: 0.5, volume: 1.0 },
    'gospel-stack': { voices: 4, mode: 1, key: 0, h1: 3, h2: 5, h3: 7, h4: -5, humanize: 0.75, mix: 0.55, volume: 1.0 },
    'barbershop': { voices: 3, mode: 0, key: 0, h1: 4, h2: 7, h3: -5, h4: 7, humanize: 0.5, mix: 0.5, volume: 1.0 },
    'sweet-thirds': { voices: 1, mode: 1, key: 0, h1: 4, h2: 4, h3: -3, h4: 6, humanize: 0.4, mix: 0.45, volume: 1.0 },
    'octave-up': { voices: 1, mode: 0, key: 0, h1: 12, h2: 4, h3: -3, h4: 6, humanize: 0.3, mix: 0.5, volume: 1.0 },
    'octaves': { voices: 2, mode: 0, key: 0, h1: 12, h2: -12, h3: -3, h4: 6, humanize: 0.35, mix: 0.5, volume: 1.0 },
    'angel-choir': { voices: 4, mode: 1, key: 0, h1: 3, h2: 5, h3: 7, h4: 10, humanize: 0.9, mix: 0.65, volume: 1.0 },
    'dark-minor': { voices: 3, mode: 2, key: 0, h1: 3, h2: 5, h3: -3, h4: 7, humanize: 0.5, mix: 0.5, volume: 1.0 },
    'dissonant': { voices: 2, mode: 0, key: 0, h1: 1, h2: 6, h3: -3, h4: 6, humanize: 0.25, mix: 0.5, volume: 1.0 },
    'evil': { voices: 3, mode: 0, key: 0, h1: 6, h2: 1, h3: -6, h4: 6, humanize: 0.3, mix: 0.55, volume: 1.0 },
    'demonic': { voices: 4, mode: 0, key: 0, h1: -1, h2: 6, h3: 11, h4: -12, humanize: 0.45, mix: 0.6, volume: 0.9 },
    'tone-cluster': { voices: 3, mode: 0, key: 0, h1: 1, h2: 2, h3: -1, h4: 6, humanize: 0.2, mix: 0.5, volume: 1.0 },
    'tritone': { voices: 1, mode: 0, key: 0, h1: 6, h2: 4, h3: -3, h4: 6, humanize: 0.2, mix: 0.5, volume: 1.0 },
    'open-fifths': { voices: 2, mode: 0, key: 0, h1: 7, h2: -5, h3: -3, h4: 6, humanize: 0.4, mix: 0.5, volume: 1.0 },
    'power-chord': { voices: 2, mode: 0, key: 0, h1: 7, h2: 12, h3: -3, h4: 6, humanize: 0.3, mix: 0.55, volume: 1.0 }
};

const EQ_PRESETS = {
    'Drums': { lcFreq: 30, lsFreq: 80, lsGain: 3, p1Freq: 400, p1Gain: -4, p1Q: 1.0, hsFreq: 8000, hsGain: 3, hcFreq: 18000 },
    'Low End Clean': { lcFreq: 40, lsFreq: 120, lsGain: -2, p1Freq: 300, p1Gain: -4, p1Q: 0.7, hsFreq: 5000, hsGain: 0, hcFreq: 22000 },
    'Vocal Presence': { lcFreq: 100, lsFreq: 200, lsGain: -2, p1Freq: 3000, p1Gain: 3, p1Q: 0.7, hsFreq: 10000, hsGain: 2, hcFreq: 20000 },
    'De-Ess & Clean': { lcFreq: 90, lsFreq: 200, lsGain: 0, p1Freq: 1000, p1Gain: -4, p1Q: 2.0, hsFreq: 5000, hsGain: 0, hcFreq: 20000 },
    'Guitar': { lcFreq: 80, lsFreq: 150, lsGain: 0, p1Freq: 2500, p1Gain: 3, p1Q: 0.7, hsFreq: 6000, hsGain: 0, hcFreq: 12000 },
    'Master Air': { lcFreq: 30, lsFreq: 100, lsGain: 0, p1Freq: 1000, p1Gain: 0, p1Q: 0.7, hsFreq: 12000, hsGain: 3, hcFreq: 22000 },
    'Bass': { lcFreq: 30, lsFreq: 80, lsGain: 4, p1Freq: 300, p1Gain: -3, p1Q: 1.0, hsFreq: 2000, hsGain: 0, hcFreq: 5000 },
    'Radio': { lcFreq: 300, lsFreq: 400, lsGain: -12, p1Freq: 1500, p1Gain: 8, p1Q: 2.0, hsFreq: 4000, hsGain: -12, hcFreq: 5000 },
    'Synth Pad': { lcFreq: 50, lsFreq: 120, lsGain: 1, p1Freq: 800, p1Gain: -2, p1Q: 0.7, hsFreq: 8000, hsGain: 2, hcFreq: 16000 },
    'Telephone': { lcFreq: 400, lsFreq: 500, lsGain: -6, p1Freq: 2000, p1Gain: 4, p1Q: 1.5, hsFreq: 3000, hsGain: -8, hcFreq: 4000 }
};

// Mastering-only presets for the MASTER bus (gentle, full-mix curves).
const MASTER_EQ_PRESETS = {
    'Flat':        { lcFreq: 20, lsFreq: 100, lsGain: 0,   p1Freq: 1000, p1Gain: 0,  p1Q: 0.7, hsFreq: 10000, hsGain: 0,   hcFreq: 22000 },
    'Air / Smile': { lcFreq: 30, lsFreq: 100, lsGain: 1,   p1Freq: 800,  p1Gain: -1, p1Q: 0.7, hsFreq: 12000, hsGain: 2.5, hcFreq: 22000 },
    'Warm':        { lcFreq: 30, lsFreq: 120, lsGain: 2.5, p1Freq: 400,  p1Gain: 1,  p1Q: 0.7, hsFreq: 8000,  hsGain: -1,  hcFreq: 18000 },
    'Punch':       { lcFreq: 25, lsFreq: 90,  lsGain: 2,   p1Freq: 120,  p1Gain: 1.5,p1Q: 1.0, hsFreq: 6000,  hsGain: 1,   hcFreq: 20000 },
    'Clarity':     { lcFreq: 40, lsFreq: 150, lsGain: -1,  p1Freq: 2500, p1Gain: 1.5,p1Q: 0.8, hsFreq: 9000,  hsGain: 1.5, hcFreq: 20000 },
    'Vintage':     { lcFreq: 60, lsFreq: 150, lsGain: 1,   p1Freq: 800,  p1Gain: -1, p1Q: 0.7, hsFreq: 6000,  hsGain: -2,  hcFreq: 12000 },
    'Loudness':    { lcFreq: 30, lsFreq: 80,  lsGain: 3,   p1Freq: 1000, p1Gain: 0,  p1Q: 0.7, hsFreq: 10000, hsGain: 3,   hcFreq: 22000 }
};

const MASTER_COMP_PRESETS = {
    'Transparent':  { threshold: -12, ratio: 1.5, knee: 20, attack: 0.03,  release: 0.2,  gain: 1.0 },
    'Glue':         { threshold: -14, ratio: 2,   knee: 15, attack: 0.03,  release: 0.15, gain: 1.5 },
    'Gentle Bus':   { threshold: -16, ratio: 2.5, knee: 12, attack: 0.02,  release: 0.18, gain: 1.5 },
    'Punchy':       { threshold: -18, ratio: 3,   knee: 8,  attack: 0.03,  release: 0.25, gain: 2.0 },
    'Dense':        { threshold: -20, ratio: 4,   knee: 6,  attack: 0.01,  release: 0.15, gain: 2.5 },
    'Safety Limit': { threshold: -8,  ratio: 8,   knee: 0,  attack: 0.002, release: 0.1,  gain: 1.5 }
};

const UI_CONFIG = {
    'B': { key: 'reverb', title: 'CONV. REVERB (B)', color: 'lightblue', presets: 'REVERB_PRESETS',
        controls: [
            { l: 'Vol', p: 'volume', min: 0.1, max: 3, step: 0.01 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 },
            { l: 'Dur', p: 'duration', min: 0.1, max: 5.0, step: 0.1, def: 1.2 },
            { l: 'Decay', p: 'decay', min: 0.1, max: 5.0, step: 0.1, def: 1.8 },
            { l: 'Damp', p: 'damp', min: 500, max: 20000, step: 100, def: 20000 },
            { l: 'PreDly', p: 'predelay', min: 0, max: 0.25, step: 0.005, def: 0 }
        ]
    },
    'D': { key: 'delay', title: 'DELAY (D)', color: 'green', presets: 'DELAY_PRESETS',
        extraHtml: (p) => `<div style="margin:5px 0"><label><input type="checkbox" ${p.sync?'checked':''} onchange="EffectManager.update('delay', 'sync', this.checked?true:false); EffectManager.renderEffectsPanel();"> Sync to Tempo</label></div>`,
        controls: [
            { l: 'Time', p: 'time', min: 0.01, max: 16.0, step: 0.01, def: 0.375 },
            { l: 'Reps', p: 'repetitions', min: 0, max: 10, step: 1 },
            { l: 'Damp', p: 'damp', min: 200, max: 20000, step: 100 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 },
            { l: 'Pan Spd', p: 'panSpeed', min: 0, max: 5, step: 0.1, def: 0 },
            { l: 'Pan Dpt', p: 'panDepth', min: 0, max: 1, step: 0.1, def: 0.8 }
        ]
    },
    'T': { key: 'distortion', title: 'DISTORTION (T)', color: 'yellow', presets: 'DISTORTION_PRESETS',
        controls: [
            { l: 'Amount', p: 'amount', min: 0, max: 100, step: 1, def: 40 },
            { l: 'Shape', p: 'shape', min: 0, max: 1, step: 0.01, def: 0.5 },
            { l: 'Tone', p: 'tone', min: 200, max: 20000, step: 100 },
            { l: 'Vol', p: 'volume', min: 0, max: 1.5, step: 0.01, def: 0.8 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'F': { key: 'fuzz', title: 'FUZZ (F)', color: 'orange', presets: 'FUZZ_PRESETS',
        controls: [
            { l: 'Gain', p: 'gain', min: 1, max: 50, step: 1 },
            { l: 'Bias', p: 'bias', min: -0.5, max: 0.5, step: 0.01, def: 0 },
            { l: 'Tone', p: 'tone', min: 100, max: 10000, step: 10, def: 3000 },
            { l: 'Vol', p: 'volume', min: 0, max: 1.5, step: 0.01, def: 0.5 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'O': { key: 'overdrive', title: 'OVERDRIVE (O)', color: 'red', presets: 'OVERDRIVE_PRESETS',
        controls: [
            { l: 'Drive', p: 'drive', min: 0, max: 50, step: 1 },
            { l: 'Tone', p: 'tone', min: 100, max: 10000, step: 10, def: 6000 },
            { l: 'Vol', p: 'volume', min: 0, max: 1.5, step: 0.01, def: 0.9 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'V': { key: 'machineReverb', title: 'MACH REVERB (V)', color: 'cyan', presets: 'MACHINE_PRESETS',
        controls: [
            { l: 'Decay', p: 'decay', min: 0.1, max: 10, step: 0.1 },
            { l: 'Hi Cut', p: 'highCut', min: 1000, max: 20000, step: 100, def: 8000 },
            { l: 'Lo Cut', p: 'lowCut', min: 20, max: 2000, step: 10, def: 100 },
            { l: 'Feedback', p: 'feedback', min: 0, max: 0.99, step: 0.01 },
            { l: 'Warp', p: 'warp', min: 0, max: 1, step: 0.01, def: 0.2 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'K': { key: 'dusk', title: 'DUSK (K)', color: 'SlateBlue', presets: 'DUSK_PRESETS',
        controls: [
            { l: 'Time', p: 'time', min: 10, max: 5000, step: 10 },
            { l: 'G.Mix', p: 'grainMix', min: 0, max: 1, step: 0.01 },
            { l: 'G.Size', p: 'grainSize', min: 0.01, max: 1, step: 0.01 },
            { l: 'Haunt', p: 'haunt', min: 0, max: 880, step: 1 },
            { l: 'Shim', p: 'shimmer', min: 0, max: 1, step: 0.01 },
            { l: 'V.Mix', p: 'verbMix', min: 0, max: 1, step: 0.01 },
            { l: 'Pan Spd', p: 'panSpeed', min: 0, max: 5, step: 0.1, def: 0 },
            { l: 'Pan Dpt', p: 'panDepth', min: 0, max: 1, step: 0.1, def: 0.8 }
        ]
    },
    // DISABLED v0.76.02 — Metallic sound quality, not production-ready. Hidden from chain legend.
    // Re-enable when formant-preserving pitch-shift is implemented.
    'H': { key: 'harmony', title: 'HARMONY (H)', color: '#F5F5DC', presets: 'HARMONY_PRESETS',
        extraHtml: (p) => {
            const modes = ['Chromatic', 'Major', 'Minor'];
            const notes = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
            const sel = (list, cur, label, fn) => {
                const c = (cur === undefined) ? 0 : Math.round(cur);
                return `<div class="preset-row"><label>${label}:</label>
                    <select onchange="${fn}" style="flex:1;" aria-label="Harmony ${label}">
                    ${list.map((n, i) => `<option value="${i}" ${c === i ? 'selected' : ''}>${n}</option>`).join('')}
                    </select></div>`;
            };
            return sel(modes, p.mode, 'Scale', "EffectManager.update('harmony','mode',parseInt(this.value))")
                 + sel(notes, p.key, 'Key', "EffectManager.update('harmony','key',parseInt(this.value))");
        },
        controls: [
            { l: 'Voices', p: 'voices', min: 1, max: 4, step: 1 },
            { l: 'Voice 1', p: 'h1', min: -12, max: 12, step: 1 },
            { l: 'Voice 2', p: 'h2', min: -12, max: 12, step: 1 },
            { l: 'Voice 3', p: 'h3', min: -12, max: 12, step: 1 },
            { l: 'Voice 4', p: 'h4', min: -12, max: 12, step: 1 },
            { l: 'Humanize', p: 'humanize', min: 0, max: 1, step: 0.01 },
            { l: 'Vol', p: 'volume', min: 0, max: 2, step: 0.01 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'G': { key: 'griz', title: 'GRISTLEIZER (G)', color: 'gray', presets: 'GRIZ_PRESETS',
        controls: [
            { l: 'Rate', p: 'rate', min: 0.1, max: 20, step: 0.1 },
            { l: 'Wave', p: 'wave', min: 0, max: 3, step: 1 },
            { l: 'Depth', p: 'depth', min: 0, max: 1, step: 0.01 },
            { l: 'Bias', p: 'bias', min: 0, max: 1, step: 0.01 },
            { l: 'Drive', p: 'drive', min: 1, max: 50, step: 0.1 },
            { l: 'Mode', p: 'vcfMode', min: 0, max: 2, step: 1 },
            { l: 'Makeup', p: 'makeup', min: 0, max: 4, step: 0.1, def: 1.0 },
            { l: 'Slew', p: 'slewLimit', min: 0, max: 1, step: 0.01, def: 0 },
            { l: 'Mix', p: 'mix', min: 0, max: 1, step: 0.01 }
        ]
    },
    'Z': { key: 'zigZ', title: 'zigZ PAN (Z)', color: '#ff00ff', presets: 'ZIGZ_PRESETS',
        controls: [
            { l: 'Rate (Beats)', p: 'rate', min: 0.05, max: 32, step: 0.05 },
            { l: 'Depth', p: 'depth', min: 0, max: 1, step: 0.01 },
            { l: 'Phase', p: 'phase', min: 0, max: 1, step: 0.01 }
        ]
    }
};

// --- Module Export Bridge (Monolithic Compatibility) ---
window.EffectsModule = {
    effects, FACTORY_EFFECTS, DEFAULT_FX_PRESETS, effectColors,
    DEFAULT_GLOBAL_PRESETS, DEFAULT_MIDI_CC_MAP, COMPRESSOR_PRESETS,
    DELAY_PRESETS, DISTORTION_PRESETS, FUZZ_PRESETS, OVERDRIVE_PRESETS,
    MACHINE_PRESETS, ARPDELAY_PRESETS, REVERB_PRESETS, DUSK_PRESETS,
    ZIGZ_PRESETS, GRIZ_PRESETS, HARMONY_PRESETS, EQ_PRESETS, MASTER_EQ_PRESETS, MASTER_COMP_PRESETS, UI_CONFIG
};

// =============================================
// MODULE: TIME SIGNATURES, SCALES & METRONOME (scales.js)
// =============================================
const ARPDELAY_SCALES = [
    "Octaves", "Major", "Minor", "PentMaj", "PentMin", "WholeTone", "Diminish", "Octatonic", "Aeolian",
    "Ionian", "Maj7", "Min7", "4ths/5ths", "SuperOct", "FifthsUp", "Chrom", "Micro1", "Micro2", "Wide", "Tritones"
];

const DRONE_SCALES = [
    [0, 12, 24], [0, 4, 7, 12], [0, 3, 7, 12], [0, 7, 12], [0, 2, 4, 7, 9],
    [0, 3, 5, 7, 10], [0, 2, 4, 6, 8, 10], [0, 3, 6, 9], [0, 4, 7, 11], [0, 3, 7, 10],
    [0, 1, 5, 7, 8], [0, 1, 4, 5, 7, 8, 11], [0, 2, 3, 5, 7, 8, 10], [0, 2, 4, 5, 7, 9, 11],
    [-12, 0, 12], [0, 5, 12], [0, 7], [0, 4, 7, 10], [0, 3, 6, 10], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
];

// Experimental scales for the drone note generators. Intervals (`i`) are
// semitones from the root (C2 = MIDI 36); fractional values play microtones.
// `a4` retunes the A4 concert pitch reference; `rootHz` pins the C2 root to an
// exact frequency (sacred drone tunings like 111Hz / 121Hz). The tuning is
// part of the scale name so it is visible in the dropdown.
const EXPERIMENTAL_DRONE_SCALES = [
    // --- Holy: pure consonance, just intonation, sacred tunings ---
    { g: 'Holy', n: 'Just Maj 432Hz',            i: [0, 2.04, 3.86, 4.98, 7.02, 8.84, 10.88], a4: 432 }, // 5-limit just major
    { g: 'Holy', n: 'Sacred Penta 528Hz',        i: [0, 2, 4, 7, 9], a4: 528 },   // Solfeggio "love" reference
    { g: 'Holy', n: 'Halo Lydian 444Hz',         i: [0, 2, 4, 6, 7, 9, 11], a4: 444 },
    { g: 'Holy', n: 'Sacred Drone 111Hz',        i: [0, 7, 12], rootHz: 111 },    // root C2 locked at 111Hz
    { g: 'Holy', n: 'Overtone Rite 111Hz',       i: [0, 2.04, 3.86, 5.51, 7.02, 8.41, 9.69, 10.88], rootHz: 111 }, // harmonics 8-16
    // --- Devilish: tritones, darkness ---
    { g: 'Devilish', n: 'Devil Locrian 666Hz',   i: [0, 1, 3, 5, 6, 8, 10], a4: 666 },
    { g: 'Devilish', n: 'Diabolus Tritone 432Hz',i: [0, 1, 6, 7, 11], a4: 432 },
    { g: 'Devilish', n: 'Black Augmented 666Hz', i: [0, 3, 4, 7, 8, 11], a4: 666 },
    { g: 'Devilish', n: 'Unholy Dim 666Hz',      i: [0, 2, 3, 5, 6, 8, 9, 11], a4: 666 },
    // --- Dissonant: clusters, wolf intervals, beating ---
    { g: 'Dissonant', n: 'Wolf Fifth 436Hz',     i: [0, 7, 12], a4: 436 },       // beats against 440 drones
    { g: 'Dissonant', n: 'Beat Drive 444Hz',     i: [0, 7, 12], a4: 444 },       // ~4Hz beating vs 440
    { g: 'Dissonant', n: 'Cluster Storm 440Hz',  i: [0, 1, 2, 6, 7, 8], a4: 440 },
    { g: 'Dissonant', n: 'Detuned Chrom 466Hz',  i: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], a4: 466 },
    // --- Microtonal: quarter tones & non-12 equal temperaments ---
    { g: 'Microtonal', n: 'Rast Quarter 440Hz',  i: [0, 2, 3.5, 5, 7, 9, 10.5], a4: 440 },    // 24-EDO Arabic Rast
    { g: 'Microtonal', n: 'Hijaz Quarter 432Hz', i: [0, 1, 3.5, 5, 7, 8, 11], a4: 432 },
    { g: 'Microtonal', n: 'Quarter Chrom 440Hz', i: Array.from({ length: 24 }, (_, k) => k * 0.5), a4: 440 }, // all 24 quarter tones
    { g: 'Microtonal', n: 'Bohlen-Pierce 121Hz', i: [0, 1.46, 2.93, 4.39, 5.85, 7.32, 8.78, 10.24, 11.71], rootHz: 121 }, // tritave temperament
    { g: 'Microtonal', n: '19-TET Ghost 432Hz',  i: [0, 1.26, 2.53, 3.79, 5.05, 6.32, 7.58, 8.84, 10.11, 11.37], a4: 432 }
];

// Parallel metadata for the drone scale dropdown (index-aligned with DRONE_SCALES).
const DRONE_SCALE_NAMES = [...ARPDELAY_SCALES];
const DRONE_SCALE_TUNING = new Array(ARPDELAY_SCALES.length).fill(null);
const DRONE_SCALE_GROUPS = new Array(ARPDELAY_SCALES.length).fill('Standard');
EXPERIMENTAL_DRONE_SCALES.forEach(s => {
    DRONE_SCALES.push(s.i);
    DRONE_SCALE_NAMES.push(s.n);
    DRONE_SCALE_TUNING.push(s.a4 ? { a4: s.a4 } : { rootHz: s.rootHz });
    DRONE_SCALE_GROUPS.push(s.g);
});

// --- Module Export Bridge ---
window.ScalesModule = { ARPDELAY_SCALES, DRONE_SCALES, DRONE_SCALE_NAMES, DRONE_SCALE_TUNING, DRONE_SCALE_GROUPS, EXPERIMENTAL_DRONE_SCALES };

// =============================================
// MODULE: DRONE SYNTH (droneSynth.js)
// =============================================
const DRONE_PRESETS = {
    'Init': { volume: 0.25, detune: 5, unison: 0.3, subMix: 0.5, noiseMix: 0.0, cutoff: 1200, res: 5, envMod: 500, attack: 0.05, decay: 0.2, sustain: 0.8, release: 0.5, punch: 0, fmAmt: 0, lfoRate: 1.0, lfoDepth: 0, glide: 0.1, filterType: 'lowpass', osc1Type: 'triangle', osc2Type: 'sawtooth' },
    'Cold Bass': { volume: 0.5, detune: 8, unison: 0.15, subMix: 0.9, noiseMix: 0.0, cutoff: 280, res: 6, envMod: 400, attack: 0.01, decay: 0.2, sustain: 0.8, release: 0.2, punch: 100, fmAmt: 0, lfoRate: 0.2, lfoDepth: 20, glide: 0.05, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'square' },
    'Goth Pad': { volume: 0.3, detune: 22, unison: 0.6, subMix: 0.35, noiseMix: 0.03, cutoff: 700, res: 3, envMod: 80, attack: 1.5, decay: 1.2, sustain: 1.0, release: 3.0, lfoRate: 0.15, lfoDepth: 180, glide: 0.8, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'triangle' },
    'Dark Kick': { volume: 0.95, detune: 0, unison: 0, subMix: 0.8, noiseMix: 0.02, cutoff: 80, res: 1, envMod: 4000, attack: 0.001, decay: 0.3, sustain: 0.0, release: 0.2, punch: 250, fmAmt: 0, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'lowpass', osc1Type: 'sine', osc2Type: 'sine' },
    'Syn Tom': { volume: 0.85, detune: 3, unison: 0, subMix: 0.7, noiseMix: 0.02, cutoff: 120, res: 2, envMod: 600, attack: 0.001, decay: 0.4, sustain: 0.0, release: 0.4, punch: 400, fmAmt: 20, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'lowpass', osc1Type: 'sine', osc2Type: 'triangle' },
    'Indus Cymbal': { volume: 0.7, detune: 50, unison: 0.2, subMix: 0.0, noiseMix: 0.6, cutoff: 4000, res: 2, envMod: 0, attack: 0.001, decay: 1.0, sustain: 0.2, release: 1.5, punch: 0, fmAmt: 4500, lfoRate: 12, lfoDepth: 500, glide: 0.0, filterType: 'highpass', osc1Type: 'square', osc2Type: 'sawtooth', noiseType: 'white' },
    'Metal Crash': { volume: 0.6, detune: 45, unison: 0.25, subMix: 0.0, noiseMix: 0.8, cutoff: 2500, res: 8, envMod: 2000, attack: 0.01, decay: 1.0, sustain: 0.1, release: 2.0, punch: 100, fmAmt: 3000, lfoRate: 8, lfoDepth: 0, glide: 0.0, filterType: 'highpass', osc1Type: 'square', osc2Type: 'square', noiseType: 'white' },
    'Noise Hat': { volume: 0.6, detune: 0, unison: 0, subMix: 0.0, noiseMix: 0.9, cutoff: 6000, res: 1, envMod: -2000, attack: 0.001, decay: 0.1, sustain: 0.0, release: 0.08, punch: 0, fmAmt: 1000, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'highpass', osc1Type: 'sine', osc2Type: 'sine', noiseType: 'white' },
    'Witch Lead': { volume: 0.35, detune: 35, unison: 0.55, subMix: 0.5, noiseMix: 0.08, cutoff: 2400, res: 14, envMod: -400, attack: 0.04, decay: 0.25, sustain: 0.65, release: 0.5, lfoRate: 5.0, lfoDepth: 120, glide: 0.15, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'sawtooth' },
    'Doppelganger': { volume: 0.3, detune: 18, unison: 0.5, subMix: 0.45, noiseMix: 0.25, cutoff: 550, res: 10, envMod: 500, attack: 1.0, decay: 0.6, sustain: 0.8, release: 3.0, lfoRate: 0.08, lfoDepth: 250, glide: 0.6, filterType: 'lowpass', osc1Type: 'square', osc2Type: 'square' },
    'Anxiety': { volume: 0.25, detune: 50, unison: 0.35, subMix: 0.0, noiseMix: 0.15, cutoff: 3000, res: 20, envMod: 0, attack: 0.02, decay: 0.15, sustain: 0.4, release: 0.25, lfoRate: 18.0, lfoDepth: 600, glide: 0.0, filterType: 'notch', osc1Type: 'sawtooth', osc2Type: 'sawtooth' },
    'Acid Rain': { volume: 0.35, detune: 10, unison: 0.2, subMix: 0.35, noiseMix: 0.0, cutoff: 900, res: 24, envMod: 1800, attack: 0.01, decay: 0.15, sustain: 0.5, release: 0.15, lfoRate: 7.0, lfoDepth: 500, glide: 0.12, filterType: 'lowpass', osc1Type: 'square', osc2Type: 'sawtooth' },
    'Summit Drone': { volume: 0.6, detune: 15, unison: 0.5, subMix: 0.9, noiseMix: 0.05, cutoff: 400, res: 2, envMod: 0, drive: 80, attack: 2.0, decay: 1.0, sustain: 1.0, release: 4.0, lfoRate: 0.1, lfoDepth: 20, glide: 0.1, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'square', rate: 1 },
    'Data Stream': { volume: 0.4, detune: 0, unison: 0.1, subMix: 0.0, noiseMix: 0.9, cutoff: 12000, res: 5, envMod: 0, attack: 0.001, decay: 0.1, sustain: 0.0, release: 0.05, punch: 0, fmAmt: 2000, lfoRate: 0, lfoDepth: 0, glide: 0, filterType: 'highpass', osc1Type: 'sine', osc2Type: 'sine' },
    'Cinematic': { volume: 0.35, detune: 8, unison: 0.5, subMix: 0.45, noiseMix: 0.02, cutoff: 750, res: 4, envMod: 250, attack: 0.5, decay: 1.0, sustain: 0.9, release: 2.0, lfoRate: 2.0, lfoDepth: 80, glide: 0.3, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'sawtooth' },
    'Deep Space': { volume: 0.3, detune: 12, unison: 0.4, subMix: 0.6, noiseMix: 0.08, cutoff: 350, res: 6, envMod: 100, attack: 2.5, decay: 1.5, sustain: 1.0, release: 5.0, lfoRate: 0.05, lfoDepth: 100, glide: 0.5, filterType: 'lowpass', osc1Type: 'sawtooth', osc2Type: 'triangle' },
    'Broken Circuit': { volume: 0.4, detune: 50, unison: 0.25, subMix: 0.0, noiseMix: 0.25, cutoff: 1400, res: 22, envMod: -1000, attack: 0.01, decay: 0.15, sustain: 0.4, release: 0.15, punch: 0, fmAmt: 1000, lfoRate: 45, lfoDepth: 1800, glide: 0.0, filterType: 'bandpass', osc1Type: 'square', osc2Type: 'triangle' },
    'Industrial Snare': { volume: 0.85, detune: 0, unison: 0, subMix: 0.3, noiseMix: 0.85, cutoff: 700, res: 1, envMod: 3500, drive: 100, attack: 0.001, decay: 0.2, sustain: 0.0, release: 0.25, punch: 600, fmAmt: 800, lfoRate: 0, lfoDepth: 0, filterType: 'lowpass', osc1Type: 'sine', osc2Type: 'sine', noiseType: 'white' },
    'Happy Pluck': { volume: 0.4, detune: 3, unison: 0.15, subMix: 0.1, noiseMix: 0.0, cutoff: 1500, res: 4, envMod: 2000, attack: 0.01, decay: 0.2, sustain: 0.0, release: 0.3, punch: 20, fmAmt: 0, lfoRate: 1.0, lfoDepth: 0, glide: 0.0, filterType: 'lowpass', osc1Type: 'triangle', osc2Type: 'sine' },
    'Happy Kick': { volume: 0.9, detune: 0, unison: 0, subMix: 0.8, noiseMix: 0.0, cutoff: 100, res: 1, envMod: 5000, attack: 0.001, decay: 0.2, sustain: 0.0, release: 0.2, punch: 300, fmAmt: 0, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'lowpass', osc1Type: 'sine', osc2Type: 'sine' },
    'Happy Snare': { volume: 0.8, detune: 0, unison: 0, subMix: 0.2, noiseMix: 0.8, cutoff: 2000, res: 2, envMod: 1000, attack: 0.001, decay: 0.2, sustain: 0.0, release: 0.2, punch: 100, fmAmt: 200, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'highpass', osc1Type: 'triangle', osc2Type: 'sine', noiseType: 'white' },
    'Happy Hihat': { volume: 0.6, detune: 0, unison: 0, subMix: 0.0, noiseMix: 0.9, cutoff: 6000, res: 1, envMod: -1000, attack: 0.001, decay: 0.1, sustain: 0.0, release: 0.05, punch: 0, fmAmt: 0, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'highpass', osc1Type: 'sine', osc2Type: 'sine', noiseType: 'white' },
    'Happy Tom': { volume: 0.8, detune: 5, unison: 0, subMix: 0.6, noiseMix: 0.0, cutoff: 300, res: 2, envMod: 800, attack: 0.001, decay: 0.3, sustain: 0.0, release: 0.4, punch: 150, fmAmt: 50, lfoRate: 0, lfoDepth: 0, glide: 0.0, filterType: 'lowpass', osc1Type: 'sine', osc2Type: 'triangle' }
};

// --- Module Export Bridge ---
window.DroneSynthModule = { DRONE_PRESETS };



// =============================================
// MODULE 7: EFFECT MANAGER
// =============================================

class EffectManager {
    static activeTab = 'input-bus'; // 'input-bus', 'drone-id', 'song-master', or loop index (0-9)
    static isBatchUpdating = false; // Flag to prevent UI thrashing during presets

    // --- PRESET DEFINITIONS ---
    static COMPRESSOR_PRESETS = COMPRESSOR_PRESETS;
    static DELAY_PRESETS = DELAY_PRESETS;
    static DISTORTION_PRESETS = DISTORTION_PRESETS;
    static FUZZ_PRESETS = FUZZ_PRESETS;
    static OVERDRIVE_PRESETS = OVERDRIVE_PRESETS;
    static MACHINE_PRESETS = MACHINE_PRESETS;
    static ARPDELAY_PRESETS = ARPDELAY_PRESETS;
    static REVERB_PRESETS = REVERB_PRESETS;
    static DUSK_PRESETS = DUSK_PRESETS;
    static ZIGZ_PRESETS = ZIGZ_PRESETS;
    static GRIZ_PRESETS = GRIZ_PRESETS;
    static HARMONY_PRESETS = HARMONY_PRESETS;
    static EQ_PRESETS = EQ_PRESETS;
    static MASTER_EQ_PRESETS = MASTER_EQ_PRESETS;
    static MASTER_COMP_PRESETS = MASTER_COMP_PRESETS;

    // Configuration for Standard UI Modules
    static UI_CONFIG = UI_CONFIG;
    
    // Shared Scale Definitions
    static ARPDELAY_SCALES = ARPDELAY_SCALES;

    /**
     * Initializes the effect manager, e.g., creates first reverb impulse.
     */
    static initialize() {
        if (!state.globalPresets) state.globalPresets = JSON.parse(JSON.stringify(DEFAULT_GLOBAL_PRESETS));
        this.refreshPresetDropdowns();
        this.setActiveTab('input-bus');
        this.updateChainVisual(document.getElementById('effectSignalChain').value);
        this.renderChainLegend();
        
        // Ensure state.customEffects is init
        if (!state.customEffects) state.customEffects = {};
        
        // Generate initial reverb buffer for Global/Default
        this.regenerateReverb('global'); 
        this.isBatchUpdating = false;

        // Create a style for custom modules dynamic coloring
         if (!document.getElementById('custom-fx-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="custom-fx-styles"></style>');
     }
     
    static getFxMixTimeMs() {
        const val = state.fxMixTime || '2s';
        if (val.endsWith('s')) {
            return parseFloat(val) * 1000;
        } else if (val.endsWith('t')) {
            const beats = parseFloat(val);
            const bpm = state.bpm || 120;
            return (60 / bpm) * beats * 1000;
        }
        return 0;
    }

    static updateFxMixTimeUI() {
        document.querySelectorAll('.mixin-link').forEach(el => {
            el.textContent = `mixin time: ${state.fxMixTime || '2s'}`;
        });
    }

    static getEffectCrossfadeTargets(nodes, effectName) {
        if (!nodes) return null;
        // Consolidated chain worklet: the stage fades itself inside process().
        if (nodes[0] && nodes[0]._chainStageIndex &&
            Object.prototype.hasOwnProperty.call(nodes[0]._chainStageIndex, effectName)) {
            return { type: 'chain', node: nodes[0], stage: nodes[0]._chainStageIndex[effectName] };
        }
        switch(effectName) {
            case 'reverb': return nodes[1] && nodes[2] ? { type: 'drywet', dry: nodes[1].gain, wet: nodes[2].gain } : null;
            case 'machineReverb': return nodes[4] && nodes[5] ? { type: 'drywet', dry: nodes[4].gain, wet: nodes[5].gain } : null;
            case 'delay': return nodes[3] && nodes[4] ? { type: 'drywet', dry: nodes[3].gain, wet: nodes[4].gain } : null;
            case 'distortion': return nodes[4] && nodes[5] ? { type: 'drywet', dry: nodes[4].gain, wet: nodes[5].gain } : null;
            case 'fuzz': return nodes[4] && nodes[5] ? { type: 'drywet', dry: nodes[4].gain, wet: nodes[5].gain } : null;
            case 'overdrive': return nodes[3] && nodes[4] ? { type: 'drywet', dry: nodes[3].gain, wet: nodes[4].gain } : null;
            case 'compressor': return nodes[2] && nodes[3] ? { type: 'drywet', dry: nodes[2].gain, wet: nodes[3].gain } : null;
            case 'arpDelay': return nodes[0] ? { type: 'param', param: nodes[0].parameters.get('mix') } : null;
            case 'harmony': return nodes[0] ? { type: 'param', param: nodes[0].parameters.get('mix') } : null;
            case 'dusk': return nodes[0] ? { type: 'dusk', verb: nodes[0].parameters.get('verbMix'), grain: nodes[0].parameters.get('grainMix') } : null;
            case 'griz': return nodes[1] && nodes[2] ? { type: 'drywet', dry: nodes[1].gain, wet: nodes[2].gain } : null;
            case 'zigZ': return nodes[2] ? { type: 'param', param: nodes[2].gain } : null;
        }
        return null;
    }

    static applyMixInFade(nodes, effectName, mixTimeMs, paramsSrc) {
        const targets = this.getEffectCrossfadeTargets(nodes, effectName);
        if (!targets) return;
        const now = AudioEngine.currentTime;
        const p = (paramsSrc && paramsSrc[effectName]) || {};
        
        try {
            if (targets.type === 'drywet') {
                const targetMix = p.mix !== undefined ? p.mix : 0.5;
                targets.dry.cancelScheduledValues(now); targets.dry.value = 1.0;
                targets.wet.cancelScheduledValues(now); targets.wet.value = 0.0;
                AudioEngine.scheduledFade(targets.dry, 1.0 - targetMix, now, mixTimeMs);
                AudioEngine.scheduledFade(targets.wet, targetMix, now, mixTimeMs);
            } else if (targets.type === 'param') {
                let targetVal = 1.0;
                if (effectName === 'arpDelay' || effectName === 'harmony') targetVal = p.mix !== undefined ? p.mix : 0.5;
                else if (effectName === 'zigZ') targetVal = p.depth !== undefined ? p.depth : 0.7;
                targets.param.cancelScheduledValues(now); targets.param.value = 0.0;
                AudioEngine.scheduledFade(targets.param, targetVal, now, mixTimeMs);
            } else if (targets.type === 'dusk') {
                targets.verb.cancelScheduledValues(now); targets.verb.value = 0.0;
                targets.grain.cancelScheduledValues(now); targets.grain.value = 0.0;
                AudioEngine.scheduledFade(targets.verb, p.verbMix !== undefined ? p.verbMix : 0.4, now, mixTimeMs);
                AudioEngine.scheduledFade(targets.grain, p.grainMix !== undefined ? p.grainMix : 0.2, now, mixTimeMs);
            }
        } catch(e) {}
    }

    static _getSharedEffectForToggle(obj, type) {
        if (type === 'drone') {
            return (typeof DroneSynth !== 'undefined' && typeof DroneSynth._getSharedEffect === 'function')
                ? DroneSynth._getSharedEffect(obj) : null;
        }
        if (type === 'loop' && obj && obj.graph) {
            return obj.graph._sharedEffect || null;
        }
        return null;
    }

    static handleEffectToggleFade(obj, type, effectName) {
        const mixTimeMs = this.getFxMixTimeMs();
        const effectsState = (type === 'input') ? obj.masterEffectsState : (type === 'drone' ? obj.fxState : obj.effects);
        
        if (effectsState[effectName]) {
            // Turning OFF
            const sharedFx = this._getSharedEffectForToggle(obj, type);
            if (sharedFx && sharedFx.effectName === effectName) {
                // Shared effect nodes are not in the chain's node list; fade the
                // per-track dry/send pair instead of cutting the bus abruptly.
                if (mixTimeMs > 20) {
                    const now = AudioEngine.currentTime;
                    AudioEngine.scheduledFade(sharedFx.dryGain, 1.0, now, mixTimeMs);
                    AudioEngine.scheduledFade(sharedFx.sendGain, 0.0, now, mixTimeMs);
                    effectsState[effectName] = false;
                    this.updateUI(obj, type);
                    const rebuildKey = '_rebuildTimeout_' + effectName;
                    if (obj[rebuildKey]) clearTimeout(obj[rebuildKey]);
                    obj[rebuildKey] = setTimeout(() => {
                        obj[rebuildKey] = null;
                        this.triggerRebuild(obj, type);
                    }, mixTimeMs + 50);
                    return;
                }
            }
            let nodes = null;
            if (type === 'input' && obj.masterChain) nodes = obj.masterChain.nodes[effectName];
            else if (type === 'drone' && obj.fxChain) nodes = obj.fxChain.nodes[effectName];
            else if (type === 'loop' && obj.graph) nodes = obj.graph.nodes.effects[effectName];

            if (mixTimeMs > 20 && nodes) {
                const targets = this.getEffectCrossfadeTargets(nodes, effectName);
                if (targets) {
                    const now = AudioEngine.currentTime;
                    try {
                        if (targets.type === 'drywet') { targets.dry.cancelScheduledValues(now); targets.wet.cancelScheduledValues(now); AudioEngine.scheduledFade(targets.dry, 1.0, now, mixTimeMs); AudioEngine.scheduledFade(targets.wet, 0.0, now, mixTimeMs); }
                        else if (targets.type === 'dusk') { targets.verb.cancelScheduledValues(now); targets.grain.cancelScheduledValues(now); AudioEngine.scheduledFade(targets.verb, 0.0, now, mixTimeMs); AudioEngine.scheduledFade(targets.grain, 0.0, now, mixTimeMs); }
                        else if (targets.type === 'param') { targets.param.cancelScheduledValues(now); AudioEngine.scheduledFade(targets.param, 0.0, now, mixTimeMs); }
                        else if (targets.type === 'chain') { try { targets.node.port.postMessage({ type: 'fade', stage: targets.stage, ms: mixTimeMs }); } catch(e) {} }
                    } catch(e) {}
                    
                    effectsState[effectName] = false;
                    this.updateUI(obj, type);

                    // Cancel any pending rebuild to avoid collision with rapid toggles
                    const rebuildKey = '_rebuildTimeout_' + effectName;
                    if (obj[rebuildKey]) clearTimeout(obj[rebuildKey]);
                    obj[rebuildKey] = setTimeout(() => {
                        obj[rebuildKey] = null;
                        this.triggerRebuild(obj, type);
                    }, mixTimeMs + 50);
                    return;
                }
            }
            effectsState[effectName] = false;
            this.triggerRebuild(obj, type);
        } else {
            // Turning ON — cancel any pending OFF rebuild to avoid stale double-rebuild
            const rebuildKey = '_rebuildTimeout_' + effectName;
            if (obj[rebuildKey]) { clearTimeout(obj[rebuildKey]); obj[rebuildKey] = null; }
            effectsState[effectName] = true;
            this.triggerRebuild(obj, type, effectName, mixTimeMs);
        }
        this.updateUI(obj, type);
    }

    static triggerRebuild(obj, type, fadeInEffectName = null, mixTimeMs = 0) {
        if (type === 'input') {
            obj.rebuildMasterChain(fadeInEffectName, mixTimeMs);
        } else if (type === 'drone') {
            DroneSynth.rebuildFxChain(obj.id, fadeInEffectName, mixTimeMs);
        } else if (type === 'loop') {
            if (obj.state === 'playing' && obj.graph) {
                obj.graph.rebuild(fadeInEffectName, mixTimeMs);
            }
        }
    }
    
    static updateUI(obj, type) {
        if (type === 'input') InputManager.renderUI();
        else if (type === 'drone') DroneSynth.renderFxToggles(obj.id);
        else if (type === 'loop') UIManager.updateLoop(obj.id);
    }

    static setActiveTab(tab) {
        this.activeTab = tab;
        
        // Sync Drone Focus for MIDI
        if (typeof tab === 'string' && tab.startsWith('drone-')) {
             const id = parseInt(tab.split('-')[1]);
             if (window.DroneSynth) DroneSynth.lastFocusedId = id;
        }

        UIManager.renderEffectsTabs();
        this.renderEffectsPanel();
        
        // Update Chain Editor UI to match active selection
        let chain = "";
        if (tab === 'input-bus') chain = InputManager.masterSignalChain;
        else if (typeof tab === 'string' && tab.startsWith('drone-')) {
             const id = parseInt(tab.split('-')[1]);
             if (DroneSynth.instances[id]) chain = DroneSynth.instances[id].signalChain;
        }
        else if (state.loops[tab]) chain = state.loops[tab].signalChain;
        
        const el = document.getElementById('effectSignalChain');
        if (el) el.value = chain;
        this.updateChainVisual(chain);
    }

    /**
     * Syncs the chain editor text input and visual display to the active tab's current chain.
     * Call this after any code path that changes a chain outside of setGlobalSignalChain.
     */
    static syncEditorDisplay() {
        let chain = "";
        if (this.activeTab === 'input-bus') chain = InputManager.masterSignalChain;
        else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            if (DroneSynth.instances[id]) chain = DroneSynth.instances[id].signalChain;
        } else if (state.loops[this.activeTab]) chain = state.loops[this.activeTab].signalChain;

        const el = document.getElementById('effectSignalChain');
        if (el) el.value = chain;
        this.updateChainVisual(chain);
    }

    static setGlobalSignalChain(chain, isPreset = false) {
        if (!chain) return;

        if (isPreset) {
            const newChain = state.fxPresets[chain];
            if (!newChain) return;
            chain = newChain;
        }

        const validChars = "BVDTFOCKQAZGH";
        const customChars = Object.values(state.customEffects).map(e=>e.code).join('');
        // Deduplicate chain to prevent resource leaks/control desync
        const cleanChain = [...new Set(chain.toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');

        if (cleanChain.length > 0) {
            const el = document.getElementById('effectSignalChain');
            if (el) el.value = cleanChain;
            this.updateChainVisual(cleanChain);

            if (this.activeTab === 'input-bus') {
                InputManager.masterSignalChain = cleanChain;
                InputManager.rebuildMasterChain();
                InputManager.renderUI(); // Sync mixer chain input text
            } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
                const id = parseInt(this.activeTab.split('-')[1]);
                const synth = DroneSynth.instances[id];
                if (synth) {
                    synth.signalChain = cleanChain;
                    DroneSynth.rebuildFxChain(id);
                    DroneSynth.renderFxToggles(id);
                    // Update Drone Module UI
                    const dInput = document.getElementById(`droneSignalChainInput_${id}`);
                    if (dInput) dInput.value = cleanChain;
                    // Reset drone preset dropdown since chain no longer matches a stored preset
                    const dSel = document.getElementById(`droneFxPresetSelect_${id}`);
                    if (dSel) dSel.value = '';
                    if (window.UIManager && UIManager.updateLiveDrone) UIManager.updateLiveDrone(id);
                }
            } else if (state.loops[this.activeTab]) {
                state.loops[this.activeTab].setSignalChain(cleanChain);
            }
        }
    }

    // Render the list of available effect codes
    static renderChainLegend() {
        const el = document.getElementById('fxChainLegend');
        if (!el) return;
        
        const nativeMap = [
             {c:'Q', n:'EQ',   k:'eq'},
             {c:'C', n:'Comp', k:'compressor'},
             // {c:'H', n:'Harm', k:'harmony'},  // DISABLED v0.76.02 — metallic/artificial output, needs formant-aware pitch-shift rework before re-enabling
             {c:'T', n:'Dist', k:'distortion'},
             {c:'F', n:'Fuzz', k:'fuzz'},
             {c:'O', n:'Odrv', k:'overdrive'},
             {c:'D', n:'Delay',k:'delay'},
             {c:'B', n:'RevB', k:'reverb'},
             {c:'V', n:'Mach', k:'machineReverb'},
             {c:'K', n:'Dusk', k:'dusk'},
             {c:'A', n:'Arp',  k:'arpDelay'},
             {c:'Z', n:'zigZ', k:'zigZ'},
             {c:'G', n:'Griz', k:'griz'},
        ];
        const fragment = document.createDocumentFragment();
        const appendEntry = (code, name, color) => {
            const entry = document.createElement('span');
            entry.style.color = color;
            const key = document.createElement('b');
            key.textContent = code;
            entry.append(key, document.createTextNode(`:${name}`));
            fragment.appendChild(entry);
        };
        
        nativeMap.forEach(fx => appendEntry(fx.c, fx.n, effectColors[fx.k] || '#888'));
        Object.values(state.customEffects).forEach(fx => {
            appendEntry(fx.code, String(fx.name || '').slice(0, 5), fx.color || '#fff');
        });
        
        el.replaceChildren(fragment);
    }

    // --- CUSTOM EFFECTS HANDLING ---

    static async loadCustomEffect(input) {
        if(!input.files || input.files.length === 0) return;
        
        for (let i = 0; i < input.files.length; i++) {
            const file = input.files[i];
            try {
                const text = await file.text();
                const data = JSON.parse(text);
                
                if (data.type === 'ascii_looper_bundle' || data.type === 'ascii_looper_fx_bundle') {
                    await this.loadBundle(data);
                } else if (data.name && data.code && data.processorName) {
                    await this.registerCustomEffect(data);
                } else {
                    throw new Error("Unrecognized .afx format");
                }
            } catch(e) {
                Log.error('FXChain', `Failed to load ${file.name}:`, e);
            }
        }
        input.value = ''; // Reset
    }

    static async loadBundle(data) {
        if (data.customEffects) {
            for (const [name, fx] of Object.entries(data.customEffects)) {
                await this.registerCustomEffect(fx, true);
            }
        }
        if (data.fxChainPresets) {
            // Validate: only accept string-to-string entries (same guard as importPresets)
            const valid = Object.fromEntries(Object.entries(data.fxChainPresets).filter(([name, chain]) =>
                typeof name === 'string' && name.trim() && typeof chain === 'string' && chain.trim()
            ));
            state.fxPresets = { ...state.fxPresets, ...valid };
        }
        if (data.globalPresets) {
            const valid = Object.fromEntries(Object.entries(data.globalPresets).filter(([name, preset]) =>
                typeof name === 'string' && name.trim() &&
                preset && typeof preset === 'object' && !Array.isArray(preset) &&
                typeof preset.chain === 'string' &&
                preset.active && typeof preset.active === 'object' && !Array.isArray(preset.active) &&
                preset.params && typeof preset.params === 'object' && !Array.isArray(preset.params)
            ));
            state.globalPresets = { ...state.globalPresets, ...valid };
        }
        if (data.effectPresets) {
            for (const [fxName, presets] of Object.entries(data.effectPresets)) {
                const targetName = fxName === 'machineReverb' ? 'MACHINE_PRESETS' : fxName.toUpperCase() + '_PRESETS';
                if (this[targetName] && presets && typeof presets === 'object' && !Array.isArray(presets)) {
                    this[targetName] = { ...this[targetName], ...presets };
                }
            }
        }
        this.refreshPresetDropdowns();
        UIManager.renderLoops();
        this.renderChainLegend();
        alert("Bundle loaded successfully!");
    }

    static exportBundle() {
        const modal = document.createElement('div');
        modal.id = 'exportBundleModal';
        modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:9999; display:flex; justify-content:center; align-items:center;';

        let html = `<div style="background:#111; border:1px solid #0ff; padding:20px; width:400px; max-height:80vh; overflow-y:auto; color:#0f0; font-family:monospace;">
            <h3 style="margin-top:0; color:#0ff;">Export .AFX Bundle</h3>
            <div style="margin-bottom:15px; color:#ccc;">Select individual items to include:</div>
        `;

        html += `<div style="display:flex; gap:15px;"><div style="flex:1;">`;
        
        if (Object.keys(state.customEffects).length > 0) {
            html += `<div style="margin-bottom:5px; border-bottom:1px dashed #444; color:#0ff;"><b>Custom Effects:</b></div>`;
            for (const fx in state.customEffects) {
                html += `<label style="display:block; margin-bottom:5px; cursor:pointer;"><input type="checkbox" class="exp-fx-cb" value="${fx}" checked> [${state.customEffects[fx].code}] ${fx}</label>`;
            }
        } else {
            html += `<div style="color:#888; margin-bottom:10px; font-style:italic;">No custom effects to export.</div>`;
        }

        html += `</div><div style="flex:1;">`;
        
        html += `<div style="margin-bottom:5px; border-bottom:1px dashed #444; color:#0ff;"><b>FX Chain Presets:</b></div>`;
        if (Object.keys(state.fxPresets).length > 0) {
            for (const pr in state.fxPresets) {
                html += `<label style="display:block; margin-bottom:5px; cursor:pointer; font-size:10px;"><input type="checkbox" class="exp-fxchain-cb" value="${pr}" checked> ${pr}</label>`;
            }
        } else {
            html += `<div style="color:#888; margin-bottom:10px; font-style:italic;">None available.</div>`;
        }

        html += `<div style="margin-bottom:5px; margin-top:10px; border-bottom:1px dashed #444; color:#0ff;"><b>Global Presets:</b></div>`;
        if (Object.keys(state.globalPresets).length > 0) {
            for (const pr in state.globalPresets) {
                html += `<label style="display:block; margin-bottom:5px; cursor:pointer; font-size:10px;"><input type="checkbox" class="exp-global-cb" value="${pr}" checked> ${pr}</label>`;
            }
        } else {
            html += `<div style="color:#888; margin-bottom:10px; font-style:italic;">None available.</div>`;
        }
        html += `</div></div>`;

        html += `<div style="margin-top:15px; border-top:1px dashed #444; padding-top:10px;">
            <label style="display:block; margin-bottom:5px; cursor:pointer;"><input type="checkbox" id="exp-cb-modules" checked> Include Factory Module UI Presets</label>
        </div>`;

        html += `
            <div style="margin-top:20px; display:flex; gap:10px; justify-content:space-between;">
                <button class="std-btn btn-red" onclick="document.body.removeChild(this.closest('#exportBundleModal'))" style="flex:1;">CANCEL</button>
                <button class="std-btn btn-green" id="btnConfirmExportBundle" style="flex:1;">EXPORT .AFX</button>
            </div>
        </div>`;

        modal.innerHTML = html;
        document.body.appendChild(modal);

        document.getElementById('btnConfirmExportBundle').onclick = () => {
            const selectedFx = {};
            document.querySelectorAll('.exp-fx-cb:checked').forEach(cb => {
                selectedFx[cb.value] = state.customEffects[cb.value];
            });

            const selectedFxChains = {};
            document.querySelectorAll('.exp-fxchain-cb:checked').forEach(cb => {
                selectedFxChains[cb.value] = state.fxPresets[cb.value];
            });

            const selectedGlobals = {};
            document.querySelectorAll('.exp-global-cb:checked').forEach(cb => {
                selectedGlobals[cb.value] = state.globalPresets[cb.value];
            });

        const incModules = document.getElementById('exp-cb-modules').checked;

        const scriptEls = document.querySelectorAll('script[type="text/worklet-script"]');
        let nativeCode = "";
        scriptEls.forEach(el => nativeCode += el.textContent + '\n');
        const bundle = {
            type: "ascii_looper_bundle",
            version: VERSION,
            nativeWorkletCode: nativeCode,
            customEffects: selectedFx,
            fxChainPresets: selectedFxChains,
            globalPresets: selectedGlobals,
            effectPresets: incModules ? {
                compressor: this.COMPRESSOR_PRESETS,
                delay: this.DELAY_PRESETS,
                distortion: this.DISTORTION_PRESETS,
                fuzz: this.FUZZ_PRESETS,
                overdrive: this.OVERDRIVE_PRESETS,
                machineReverb: this.MACHINE_PRESETS,
                arpDelay: this.ARPDELAY_PRESETS,
                harmony: this.HARMONY_PRESETS,
                reverb: this.REVERB_PRESETS,
                dusk: this.DUSK_PRESETS,
                griz: this.GRIZ_PRESETS,
                zigZ: this.ZIGZ_PRESETS,
                eq: this.EQ_PRESETS
            } : {}
        };

        const data = JSON.stringify(bundle, null, 2);
            const blob = new Blob([data], { type: 'application/json' });
            const bundleName = `ascii_looper_bundle_${Date.now()}.afx`;
            if (typeof ProjectManager !== 'undefined' && ProjectManager.saveBlobToExport) {
                ProjectManager.saveBlobToExport(blob, bundleName);
            } else {
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = bundleName;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 100);
            }
            
            document.body.removeChild(modal);
        };
    }

    static async registerCustomEffect(fxData, skipPrompt = false) {
        // 1. Validation
        if (!fxData.name || !fxData.code || !fxData.processorName || !fxData.workletCode) {
            throw new Error("Invalid .afx file format");
        }
        if (!Object.prototype.hasOwnProperty.call(state.customEffects, fxData.name) && fxData.name in FACTORY_EFFECTS) {
            throw new Error(`Effect name '${fxData.name}' is reserved.`);
        }
        // Validate before addModule: registration in the worklet realm cannot be
        // undone, so a bad parameter list must not poison a later retry.
        if (fxData.parameters == null) fxData.parameters = [];
        if (!Array.isArray(fxData.parameters)) throw new Error('Invalid effect parameters');
        const defaultParams = {};
        for (const p of fxData.parameters) {
            if (!p || typeof p.name !== 'string' || !p.name || p.name in defaultParams) {
                throw new Error('Invalid or duplicate effect parameter');
            }
            defaultParams[p.name] = p.defaultValue;
        }

        // Check existing name
        if (state.customEffects[fxData.name] && !skipPrompt) {
             if (!confirm(`Custom effect '${fxData.name}' already exists. Overwrite?`)) return;
        }

        // 2. Code Conflict Resolution
        const otherEffects = Object.values(state.customEffects).filter(e => e.name !== fxData.name);
        const existingCodes = "QCTFODBVKAZGH" + otherEffects.map(e => e.code).join('');
        let code = fxData.code.toUpperCase().charAt(0);

        if (existingCodes.includes(code)) {
            if (!skipPrompt) {
                let newCode = prompt(`Effect code '${code}' is already in use. Please enter a new single letter for ${fxData.name}:`);
                if (!newCode) return; // Cancelled
                newCode = newCode.toUpperCase().charAt(0);
                if (existingCodes.includes(newCode)) {
                    alert("Code still in use. Aborting.");
                    return;
                }
                code = newCode;
            } else {
                // Auto-assign first available letter to avoid duplicate codes from bundles
                const allCodes = existingCodes;
                const free = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split('').find(c => !allCodes.includes(c));
                if (!free) throw new Error("No free effect codes available");
                code = free;
            }
        }
        fxData.code = code;

        // 3. Load Worklet
        let url;
        try {
            if (window.location.protocol === 'file:') {
                url = 'data:application/javascript;base64,' + btoa(unescape(encodeURIComponent(fxData.workletCode)));
            } else {
                const blob = new Blob([fxData.workletCode], { type: 'application/javascript' });
                url = URL.createObjectURL(blob);
            }
            await state.audioContext.audioWorklet.addModule(url);
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        } catch(e) {
            console.error("Worklet load failed", e);
            // Revoke blob URL on failure to avoid memory leak
            if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
            // Don't register the effect if the worklet failed to load
            throw new Error(`Failed to load worklet for ${fxData.name}: ${e.message}`);
        }

        // 4. Initialize Params in Global State and Loops
        // Worklets with fixed coefficients legitimately ship without controls, but every
        // consumer iterates the list, so normalise it before the state mutation below.
        // Validate parameters BEFORE registering so a bad definition can't leave a
        // half-registered effect in state.

        // 5. Register — immediately after worklet success so subsequent bundle
        // iterations see the updated state and don't assign duplicate codes.
        state.customEffects[fxData.name] = fxData;

        // Add to global effects object definition
        effects[fxData.name] = { ...defaultParams };
        FACTORY_EFFECTS[fxData.name] = { ...defaultParams }; // Enable Double-Click Reset

        // Add to existing loops and inputs
        state.loops.forEach(l => {
            if (!l.params[fxData.name]) l.params[fxData.name] = { ...defaultParams };
            l.effects[fxData.name] = false; // Default off
        });
        if (!InputManager.masterParams[fxData.name]) InputManager.masterParams[fxData.name] = { ...defaultParams };
        InputManager.masterEffectsState[fxData.name] = false;

        // Add to DroneSynth instances
        if (window.DroneSynth && DroneSynth.instances) {
            DroneSynth.instances.forEach(inst => {
                if (!inst.fxParams[fxData.name]) inst.fxParams[fxData.name] = { ...defaultParams };
                if (inst.fxState[fxData.name] === undefined) inst.fxState[fxData.name] = false;
            });
        }

        // 6. UI Update
        UIManager.renderLoops();
        this.renderEffectsPanel();
        this.renderChainLegend();
        if(!skipPrompt) alert(`Effect ${fxData.name} (${fxData.code}) loaded!`);
    }

    // Scroll an element into view tight against the sticky master/tabs bar so
    // its header is visible with minimal dead space. Avoid adding extra global
    // scroll-padding (html now sets 0) — the per-element margin is enough.
    static reveal(el) {
        if (!el) return;
        const sticky = document.querySelector('.sticky-top');
        const off = (sticky && sticky.offsetHeight) ? sticky.offsetHeight + 2 : 2;
        el.style.scrollMarginTop = off + 'px';
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    static scrollToEffects() {
        this.reveal(document.getElementById('part3'));
    }

    static goToControl(tab, key) {
        const t = (typeof tab === 'string' && /^\d+$/.test(tab)) ? parseInt(tab) : tab;
        this.setActiveTab(t);
        setTimeout(() => {
            const el = document.getElementById(`fx-mod-${key}`);
            if (el) {
                this.reveal(el);
                el.style.transition = 'box-shadow 0.3s ease';
                el.style.boxShadow = '0 0 15px var(--term-green)';
                setTimeout(() => el.style.boxShadow = '2px 2px 0 var(--term-dim)', 800);
            } else {
                this.scrollToEffects();
            }
        }, 50);
    }

    static goToSource(tab) {
        const isLive = (UIManager.currentWorkspace === 'live');
        if (tab === 'input-bus') {
            const el = document.getElementById('mod-input');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else if (typeof tab === 'string' && tab.startsWith('drone-')) {
            const id = tab.split('-')[1];
            if (!isLive) UIManager.switchWorkspaceTab('drone');
            setTimeout(() => {
                const elId = isLive ? `live-drone-inst-${id}` : `drone-inst-${id}`;
                const el = document.getElementById(elId);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 10);
        } else {
            if (!isLive) UIManager.switchWorkspaceTab('loops');
            setTimeout(() => {
                const elId = isLive ? `live-loop-${tab}` : `loop-${tab}`;
                const el = document.getElementById(elId);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 10);
        }
    }

    /**
     * Finds which factory value a slider id should reset to. Slider ids are built as
     * `${effectKey}${Capitalized(param)}` by createSlider, so the effect key is read back off
     * the front — longest key first, otherwise 'arpDelayTime' would look like 'delay'.
     * Params that only exist as UI controls (fuzz bias) carry their default on the control.
     */
    static controlReset(idBase) {
        const keys = Object.keys(FACTORY_EFFECTS).sort((a, b) => b.length - a.length);
        for (const key of keys) {
            if (!idBase.startsWith(key)) continue;
            const suffix = idBase.slice(key.length).toLowerCase();
            if (!suffix) continue;

            const factory = FACTORY_EFFECTS[key];
            const param = Object.keys(factory).find(p => p.toLowerCase() === suffix);
            if (param) return { key, param, value: factory[param] };

            const conf = Object.values(this.UI_CONFIG).find(c => c.key === key);
            const ctl = conf && conf.controls.find(c => c.p.toLowerCase() === suffix);
            if (ctl && ctl.def !== undefined) return { key, param: ctl.p, value: ctl.def };
        }
        return null;
    }

    static resetControl(idBase) {
        const el = document.getElementById(idBase);
        if (!el) return;
        const target = this.controlReset(idBase);
        if (!target) return;

        // update() refuses to move the slider that has focus, and a double-click focuses it,
        // so the knob is positioned here before the value is pushed through the state.
        el.value = target.value;
        this.update(target.key, target.param, target.value);
    }

     /**
     * Master update method.
     */
    static update(effectType, param, value) {
        // Determine target params object
        if (this.activeTab === 'editor') return; // No live updates in editor view
        
        let activePresets = null;
        // Handle Song Master direct routing
        if (this.activeTab === 'song-master') {
            if (effectType === 'eq') AudioEngine.updateMasterEQ(param, value);
            if (effectType === 'compressor') AudioEngine.updateMasterComp(param, value);
            if (effectType === 'eq' && !this.isBatchUpdating) this.drawEQVisualizer();
            if (effectType === 'compressor' && !this.isBatchUpdating) this.drawCompressorCurve();
            const valEl = document.getElementById(`${effectType}${param.charAt(0).toUpperCase() + param.slice(1)}Val`);
            if (valEl) valEl.textContent = (typeof value === 'number') ? value.toFixed(2) : value;
            return;
        }

        let targetParams;
        if (this.activeTab === 'input-bus') {
             targetParams = InputManager.masterParams;
             activePresets = InputManager.activePresets;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             if (DroneSynth.instances[id]) {
                 targetParams = DroneSynth.instances[id].fxParams;
                 activePresets = DroneSynth.instances[id].activePresets;
             }
        } else if (typeof this.activeTab === 'number') {
             if (!state.loops[this.activeTab]) return; // Guard against deleted loop
             targetParams = state.loops[this.activeTab].params;
             activePresets = state.loops[this.activeTab].activePresets;
        } else {
            return;
        }
        
        // 1. Update State
        // Initialize effect params from defaults if missing (drones / old projects).
        if (!targetParams[effectType] && effects[effectType]) {
            targetParams[effectType] = JSON.parse(JSON.stringify(effects[effectType]));
        }
        const previousValue = targetParams[effectType] ? targetParams[effectType][param] : undefined;
        if (targetParams[effectType]) {
            targetParams[effectType][param] = value;
        }

        // Delay time changes units with its tempo-sync switch: seconds when
        // free-running, beats when locked to the project tempo. A preset is a
        // complete stored parameter state, so applying it must not convert the
        // units: the batch writes sync and time verbatim.
        if (!this.isBatchUpdating) {
            if (effectType === 'delay' && param === 'sync' && targetParams.delay &&
                !!value !== !!previousValue) {
                this.convertDelaySyncTime(targetParams.delay, !!value, state.bpm);
            }
            if (effectType === 'arpDelay' && param === 'sync' && targetParams.arpDelay &&
                !!value !== !!previousValue) {
                this.convertArpDelaySyncTime(targetParams.arpDelay, !!value, state.bpm);
            }
        }

        // Clear preset name if manual change detected (switches to Custom)
        if (activePresets && activePresets[effectType]) {
            activePresets[effectType] = ""; 
            const sel = document.getElementById(`sel_${effectType}`);
            if (sel) sel.value = "";
        }

        if (effectType === 'reverb') {
            if (param === 'room') this.updateReverbRoom(value);
            if ((param === 'duration' || param === 'decay') && !this.isBatchUpdating) this.regenerateReverb(this.activeTab);
        }
        
        if (effectType === 'eq' && !this.isBatchUpdating) this.drawEQVisualizer();
        if (effectType === 'compressor' && !this.isBatchUpdating) this.drawCompressorCurve();
        const valEl = document.getElementById(`${effectType}${param.charAt(0).toUpperCase() + param.slice(1)}Val`);
        if (valEl) valEl.textContent = (typeof value === 'number') ? value.toFixed(2) : value;
        // Sync slider position (crucial for Presets)
        const inputEl = document.getElementById(`${effectType}${param.charAt(0).toUpperCase() + param.slice(1)}`);
        if (inputEl && document.activeElement !== inputEl) inputEl.value = value;

        // 3. Update Audio Nodes
        const now = AudioEngine.currentTime;
        
        if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            const synth = DroneSynth.instances[id];
            if (synth) {
                // A shared effect lives outside this drone's node list. Mix and
                // volume fold into the local dry/send gains; anything that
                // changes the share key rebuilds so it joins another bus or
                // starts a new one (with a short crossfade).
                const shared = typeof DroneSynth._getSharedEffect === 'function'
                    ? DroneSynth._getSharedEffect(synth) : (synth._sharedReverb || null);
                if (shared && shared.effectName === effectType) {
                    const gainParam = param === 'mix' || (effectType === 'reverb' && param === 'volume');
                    if (gainParam) {
                        DroneSynth._updateSharedEffectGains(synth, now, 25);
                    } else {
                        DroneSynth.rebuildFxChain(id, effectType, 30);
                    }
                    return;
                }
                const mockLoop = { graph: {
                    nodes: { effects: synth.fxChain.nodes },
                    _getChainStage: (name) => (typeof DroneSynth._getChainStage === 'function')
                        ? DroneSynth._getChainStage(synth, name) : null,
                    // Drones have no AudioGraph either: borrow the builder that owns the
                    // helper updateLoopNode needs to splice a missing auto-pan stage.
                    _addAutoPanToWet: (wet, output, rate, depth, arr) =>
                        DroneSynth.helperGraph?._addAutoPanToWet(wet, output, rate, depth, arr)
                }, params: synth.fxParams };
                this.updateLoopNode(mockLoop, effectType, param, value, now);
            }
        } else if (typeof this.activeTab === 'number') {
            const loop = state.loops[this.activeTab];
            if (loop.state === 'playing' && loop.graph) {
                 const shared = loop.graph._sharedEffect;
                 if (shared && shared.effectName === effectType) {
                     // Same split as drones: per-track mix/volume stay local,
                     // everything else changes the bus key and rebuilds.
                     const gainParam = param === 'mix' || (effectType === 'reverb' && param === 'volume');
                     if (gainParam) {
                         loop.graph.updateSharedEffectGains(now, 25);
                     } else {
                         loop.graph.rebuild(effectType, 30);
                     }
                     return;
                 }
                 this.updateLoopNode(loop, effectType, param, value, now);
            }
        }
        
        // Update input bus after all others
        if (this.activeTab === 'input-bus') {
            InputManager.updateMasterNode(effectType, param, value, now);
        }
    }

    static smoothSetParam(audioParam, val, now, tc = 0.05) {
        if (!audioParam) return;
        try {
            audioParam.cancelScheduledValues(now);
            try { audioParam.setValueAtTime(audioParam.value, now); } catch(e){}
            audioParam.setTargetAtTime(val, now, tc);
        } catch(e) {}
    }

    static setDiscreteParam(audioParam, val, now) {
        if (!audioParam) return;
        try {
            audioParam.cancelScheduledValues(now);
            audioParam.setValueAtTime(val, now);
        } catch(e) {}
    }

    /**
     * Delay `time` is stored in seconds while sync is off and in beats while
     * sync is on. Convert on toggle so the slider and the audible delay agree.
     */
    static convertDelaySyncTime(params, syncOn, bpm = state.bpm) {
        if (!params) return;
        const beat = 60 / Math.max(10, bpm || 120);
        const current = Number.isFinite(params.time) ? params.time : 0.375;
        if (syncOn) {
            params.time = Math.max(1, Math.min(8, current / beat));
        } else {
            params.time = Math.max(0.01, Math.min(16, current * beat));
        }
        params.sync = !!syncOn;
    }

    /** Arp Delay uses the same seconds/beats unit switch as Delay. */
    static convertArpDelaySyncTime(params, syncOn, bpm = state.bpm) {
        if (!params) return;
        const beat = 60 / Math.max(10, bpm || 120);
        const current = Number.isFinite(params.time) ? params.time : 0.4;
        if (syncOn) {
            params.time = Math.max(0.166, Math.min(2, current / beat));
        } else {
            params.time = Math.max(0.01, Math.min(4, current * beat));
        }
        params.sync = syncOn ? 1 : 0;
    }

    /**
     * Applies a knob move to a consolidated chain-worklet stage. The worklet
     * owns the DSP state, so updates go over its port instead of reaching
     * into native nodes; drive curves are regenerated here and copied in.
     */
    static updateChainStage(loop, stage, effectType, param, value, now) {
        const node = stage && stage.node;
        if (!node || !node.port) return;
        const post = (msg) => { try { node.port.postMessage(msg); } catch (e) {} };
        const paramMsg = (name, v) => post({ type: 'param', stage: stage.index, param: name, value: v });
        const tableMsg = (table) => post({ type: 'table', stage: stage.index, table });

        if (effectType === 'delay') {
            const p = (loop.params && loop.params.delay) || effects.delay || {};
            if (param === 'time' || param === 'sync' || p.sync) {
                let t = p.time ?? effects.delay.time;
                if (p.sync) t = (p.time ?? effects.delay.time) * (60.0 / (state.bpm || 120));
                paramMsg('time', Math.max(0, Math.min(16, t)));
            }
            if (param === 'repetitions') paramMsg('feedback', value / 11.1);
            else if (param === 'damp') paramMsg('damp', value);
            else if (param === 'mix') paramMsg('mix', value);
            else if (param === 'panSpeed' || param === 'panDepth') {
                // The consolidated stage has no auto-pan LFO. Rebuild so the
                // native panner stage exists for the armed rate (the rebuild
                // sees panSpeed > 0 and keeps the delay native).
                try { if (loop.graph && typeof loop.graph.rebuild === 'function') loop.graph.rebuild(effectType, 30); } catch (e) {}
            }
            return;
        }
        if (effectType === 'distortion') {
            const p = (loop.params && loop.params.distortion) || {};
            if (param === 'amount') tableMsg(AudioGraph.makeDistortionCurve(value, p.shape ?? 0.5));
            else if (param === 'shape') tableMsg(AudioGraph.makeDistortionCurve(p.amount ?? 40, value));
            else if (param === 'tone') paramMsg('tone', value);
            else if (param === 'volume') paramMsg('volume', value);
            else if (param === 'mix') paramMsg('mix', value);
            return;
        }
        if (effectType === 'fuzz') {
            if (param === 'gain') paramMsg('preGain', value);
            else if (param === 'bias') tableMsg(AudioGraph.makeFuzzCurve(value));
            else if (param === 'tone') paramMsg('tone', value);
            else if (param === 'volume') paramMsg('volume', value);
            else if (param === 'mix') paramMsg('mix', value);
            return;
        }
        if (effectType === 'overdrive') {
            if (param === 'drive') tableMsg(AudioGraph.makeOverdriveCurve(value));
            else if (param === 'tone') paramMsg('tone', value);
            else if (param === 'volume') paramMsg('volume', value);
            else if (param === 'mix') paramMsg('mix', value);
        }
    }

    static updateLoopNode(loop, effectType, param, value, now) {
        if (!loop || !loop.graph || !loop.graph.nodes || !loop.graph.nodes.effects) return;

        // Consolidated effects live inside a chain worklet: route the change to
        // its stage instead of looking for native node arrays.
        const chainStage = (typeof loop.graph._getChainStage === 'function')
            ? loop.graph._getChainStage(effectType) : null;
        if (chainStage) {
            this.updateChainStage(loop, chainStage, effectType, param, value, now);
            return;
        }
        
        if (effectType === 'machineReverb') {
             // Smart update for filters/feedback to avoid glitchy rebuilds
             const nodes = loop.graph.nodes.effects[effectType];
             if (nodes && nodes[0]) {
                 if (param === 'decay') {
                     const ir = AudioEngine.createSimpleReverbIR(value, 1.0, state.audioContext.sampleRate);
                     nodes[0].buffer = ir;
                      const mp = loop.params && loop.params.machineReverb;
                      if (mp) mp.impulseBuffer = ir;
                 }
                 else if (param === 'warp' && nodes[9]) {
                     this.smoothSetParam(nodes[9].gain, value * 0.01, now);
                      // Keep the delay offset above zero: the LFO swings by the
                      // same amount around this centre, and negative delay time
                      // is clamped by the host (audible modulation flattening).
                      if (nodes[7]) this.smoothSetParam(nodes[7].delayTime, 0.005 + value * 0.01, now);
                 }
                 else if (nodes[2] && nodes[3]) {
                     if (param === 'highCut') this.smoothSetParam(nodes[2].frequency, value, now);
                     else if (param === 'lowCut') this.smoothSetParam(nodes[3].frequency, value, now);
                     else if (param === 'feedback') this.smoothSetParam(nodes[1].gain, Math.min(0.95, value), now);
                     else if (param === 'mix') { this.smoothSetParam(nodes[4].gain, 1-value, now); this.smoothSetParam(nodes[5].gain, value, now); }
                 }
             }
             return;
        }

        // Generic Handler for Custom Effects
        if (state.customEffects[effectType]) {
            const nodes = loop.graph.nodes.effects[effectType];
            if (nodes && nodes[0]) {
                const pNode = nodes[0].parameters.get(param);
                if (pNode) this.smoothSetParam(pNode, value, now);
            }
            return; 
        }
        
        const nodes = loop.graph.nodes.effects[effectType];
        if (!nodes) return;
        try {
            switch (effectType) {
                case 'arpDelay':
                    if (!nodes[0]) break;
                    if (param === 'repetitions') {
                        const fb = value / 11.1;
                        this.smoothSetParam(nodes[0].parameters.get('feedback'), fb, now);
                    } else {
                        const aP = { time:'time',mix:'mix',stay:'stay',scale:'scale', sync:'sync', amplitude:'amplitude', range:'range', humanize:'humanize' };
                        if (param === 'stay' || param === 'scale' || param === 'sync') {
                            if (aP[param]) this.setDiscreteParam(nodes[0].parameters.get(aP[param]), value, now);
                        } else if(aP[param]) {
                            this.smoothSetParam(nodes[0].parameters.get(aP[param]), value, now);
                        }
                        else if (param === 'panSpeed' || param === 'panDepth') {
                            if (nodes.length >= 4) { // Always [worklet, pan, lfo, gain]
                                if (param === 'panSpeed') this.smoothSetParam(nodes[2].frequency, value, now);
                                else if (param === 'panDepth') this.smoothSetParam(nodes[3].gain, value, now);
                            }
                        }
                    }
                    // Always update bpm to keep sync mode aligned with host tempo
                    this.smoothSetParam(nodes[0].parameters.get('bpm'), state.bpm, now);
                    break;
                case 'reverb':
                    if (param === 'mix') { this.smoothSetParam(nodes[1].gain, 1 - value, now); this.smoothSetParam(nodes[2].gain, value, now); }
                    else if (param === 'volume') { this.smoothSetParam(nodes[3].gain, value, now); }
                    else if (param === 'damp' && nodes[4]) { this.smoothSetParam(nodes[4].frequency, value, now); }
                    else if (param === 'predelay' && nodes[5]) { this.smoothSetParam(nodes[5].delayTime, value, now); }
                    break;
                case 'delay': {
                    const p = (loop.params && loop.params.delay) || effects.delay;
                    if (!p) break;
                    // A synced delay must track BPM even when another parameter
                    // changes, but that must not short-circuit the parameter's own
                    // update below.
                    if (param === 'time' || param === 'sync' || p.sync) {
                        let t = p.time ?? effects.delay.time;
                        if (p.sync) t = (p.time ?? effects.delay.time) * (60.0 / state.bpm);
                        const maxT = nodes[0].delayTime.maxValue || 16;
                        this.smoothSetParam(nodes[0].delayTime, Math.max(0, Math.min(maxT, t)), now);
                    }
                    if (param === 'repetitions') { this.smoothSetParam(nodes[1].gain, value / 11.1, now); }
                    else if (param === 'damp') { this.smoothSetParam(nodes[2].frequency, value, now); }
                    else if (param === 'mix') { this.smoothSetParam(nodes[3].gain, 1 - value, now); this.smoothSetParam(nodes[4].gain, value, now); }
                    else if (param === 'panSpeed' || param === 'panDepth') {
                        // _createDelay always appends [panner, lfo, lfoGain] to its six core nodes.
                        if (nodes.length < 9 && typeof loop.graph?._addAutoPanToWet === 'function') {
                            const dp = (loop.params && loop.params.delay) || {};
                            const wet = nodes[4], output = nodes[5];
                            const rate = param === 'panSpeed' ? value : (dp.panSpeed ?? 0);
                            const depth = param === 'panDepth' ? value : (dp.panDepth ?? 0);
                            loop.graph._addAutoPanToWet(wet, output, rate, depth, nodes);
                        }
                        if (nodes.length >= 9) {
                            if (param === 'panSpeed') this.smoothSetParam(nodes[7].frequency, value, now);
                            else this.smoothSetParam(nodes[8].gain, value, now);
                        }
                    }
                    break;
                }
                case 'distortion':
                    if (param === 'amount') { nodes[1].curve = AudioGraph.makeDistortionCurve(value, loop.params.distortion?.shape ?? 0.5); }
                    else if (param === 'shape') { nodes[1].curve = AudioGraph.makeDistortionCurve(loop.params.distortion?.amount ?? 40, value); }
                    else if (param === 'tone') { this.smoothSetParam(nodes[2].frequency, value, now); }
                    else if (param === 'volume') { this.smoothSetParam(nodes[3].gain, value, now); }
                    else if (param === 'mix') { this.smoothSetParam(nodes[4].gain, 1 - value, now); this.smoothSetParam(nodes[5].gain, value, now); }
                    break;
                case 'fuzz':
                    if (param === 'gain') { this.smoothSetParam(nodes[0].gain, value, now); }
                    else if (param === 'bias') { nodes[1].curve = AudioGraph.makeFuzzCurve(value); }
                    else if (param === 'tone') { this.smoothSetParam(nodes[2].frequency, value, now); }
                    else if (param === 'volume') { this.smoothSetParam(nodes[3].gain, value, now); }
                    else if (param === 'mix') { this.smoothSetParam(nodes[4].gain, 1 - value, now); this.smoothSetParam(nodes[5].gain, value, now); }
                    break;
                case 'overdrive':
                    if (param === 'drive') { nodes[0].curve = AudioGraph.makeOverdriveCurve(value); }
                    else if (param === 'tone') { this.smoothSetParam(nodes[1].frequency, value, now); }
                    else if (param === 'volume') { this.smoothSetParam(nodes[2].gain, value, now); }
                    else if (param === 'mix') { this.smoothSetParam(nodes[3].gain, 1 - value, now); this.smoothSetParam(nodes[4].gain, value, now); }
                    break;
                case 'compressor':
                   if (param === 'threshold') { this.smoothSetParam(nodes[0].threshold, value, now); }
                   else if (param === 'ratio') { this.smoothSetParam(nodes[0].ratio, value, now); }
                   else if (param === 'knee') { this.smoothSetParam(nodes[0].knee, value, now); }
                   else if (param === 'attack') { this.smoothSetParam(nodes[0].attack, value, now); }
                   else if (param === 'release') { this.smoothSetParam(nodes[0].release, value, now); }
                   else if (param === 'gain') { this.smoothSetParam(nodes[1].gain, value, now); }
                   else if (param === 'mix') { this.smoothSetParam(nodes[2].gain, 1 - value, now); this.smoothSetParam(nodes[3].gain, value, now); }
                   break;
                case 'dusk': {
                   const pMap = { 'time': 'verbTime', 'grainMix': 'grainMix', 'verbMix': 'verbMix', 'shimmer': 'shimmer', 'haunt': 'haunt', 'grainSize': 'grainSize' };
                   if(pMap[param] && nodes[0]) this.smoothSetParam(nodes[0].parameters.get(pMap[param]), value, now);
                   else if (param === 'panSpeed' || param === 'panDepth') {
                       // _createDusk parks the panner in the serial path: [worklet, panner, lfo, lfoGain].
                       if (nodes.length >= 4) {
                           if (param === 'panSpeed') this.smoothSetParam(nodes[2].frequency, value, now);
                           else this.smoothSetParam(nodes[3].gain, value, now);
                       }
                   }
                   break;
                }
                case 'eq':
                   if(nodes[0] && nodes[0].parameters && nodes[0].parameters.get(param)) this.smoothSetParam(nodes[0].parameters.get(param), value, now);
               break;
                case 'harmony':
                   if (nodes[0] && nodes[0].parameters) {
                       const hp = nodes[0].parameters.get(param);
                       if (hp) {
                           const discrete = param === 'voices' || param === 'mode' || param === 'key' ||
                               param === 'h1' || param === 'h2' || param === 'h3' || param === 'h4';
                           if (discrete) this.setDiscreteParam(hp, value, now);
                           else this.smoothSetParam(hp, value, now);
                       }
                   }
                   break;
            case 'griz':
                if (!nodes[0]) break;
                if (param === 'rate') this.smoothSetParam(nodes[0].parameters.get('lfoFreq'), value, now);
                else if (param === 'wave') this.setDiscreteParam(nodes[0].parameters.get('lfoWave'), value, now);
                else if (param === 'depth') this.smoothSetParam(nodes[0].parameters.get('depth'), value, now);
                else if (param === 'bias') this.smoothSetParam(nodes[0].parameters.get('bias'), value, now);
                else if (param === 'drive') this.smoothSetParam(nodes[0].parameters.get('drive'), value, now);
                else if (param === 'vcfMode') this.setDiscreteParam(nodes[0].parameters.get('mode'), value, now);
                else if (param === 'makeup') this.smoothSetParam(nodes[0].parameters.get('makeupGain'), value, now);
                else if (param === 'slewLimit') this.smoothSetParam(nodes[0].parameters.get('slewLimit'), value, now);
                else if (param === 'mix') { this.smoothSetParam(nodes[1].gain, 1 - value, now); this.smoothSetParam(nodes[2].gain, value, now); }
                break;
            case 'zigZ':
                   if (!nodes[1] || !nodes[2]) break;
                   if (param === 'rate') {
                       const secPerBeat = state.bpm > 0 ? 60 / state.bpm : 0.5;
                       const freq = value > 0 ? 1 / (value * secPerBeat) : 0;
                       this.smoothSetParam(nodes[1].frequency, freq, now);
                   } else if (param === 'depth') {
                       this.smoothSetParam(nodes[2].gain, value, now);
                   } else if (param === 'phase') {
                       // An OscillatorNode cannot change phase in place, so replace it with a
                       // fresh one. The phase offset is inaudible for an LFO (depth waveform
                       // position), so we simply restart at `now` rather than trying to start
                       // in the past (which would throw DOMException).
                       const lfoGain = nodes[2];
                       const freq = nodes[1].frequency.value;
                       const newLfo = state.audioContext.createOscillator();
                       newLfo.type = 'triangle';
                       newLfo.frequency.value = freq;
                       newLfo.connect(lfoGain);
                       newLfo.start(now);
                       const oldLfo = nodes[1];
                       try { oldLfo.disconnect(); oldLfo.stop(); } catch (e) {}
                       nodes[1] = newLfo;
                   }
                   break;
            }
        } catch (e) { console.error("Error updating loop node:", e); }
    }
    
    // Renders the Effect Controls for the Active Tab
    static renderEffectsPanel() {
        const container = document.getElementById('fx-controls-container');
        if (!container) return;

        container.innerHTML = '';

        // Get the active chain to know which effects to show
        let chain = "";
        let activePresets = null;
        let paramsSrc = null;
        
        if (this.activeTab === 'song-master') {
            container.innerHTML = '<div style="padding:10px; color:#666; font-size:11px; text-align:center;">[MASTER BUS SELECTED]<br>Use the Console/Mixer in "SONG MASTER" tab for global EQ & Dynamics.</div>';
            return;
        } else if (this.activeTab === 'input-bus') {
             chain = InputManager.masterSignalChain || "QCATFODBVKZG";
             paramsSrc = InputManager.masterParams;
             activePresets = InputManager.activePresets;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             const synth = DroneSynth.instances[id];
             if (synth) {
                 chain = synth.signalChain || "QCATFODBVKZG";
                 paramsSrc = synth.fxParams;
                 activePresets = synth.activePresets;
             } else {
                 // Fallback to avoid crash if synth not found
                 return;
             }
        } else {
             const loop = state.loops[this.activeTab];
             if (loop) {
                 chain = loop.signalChain || "QCATFODBVKZG";
                 paramsSrc = loop.params;
                 activePresets = loop.activePresets || {};
             } else return; // Safety check
        }

        // Helper to create slider
        const createSlider = (label, idBase, min, max, step, val, onInput) => {
            return `<div class="control-group">
                <label for="${idBase}" ondblclick="EffectManager.resetControl('${idBase}')" title="Double-click to Reset">${label} <span id="${idBase}Val">${val}</span></label>
                <input type="range" id="${idBase}" min="${min}" max="${max}" step="${step}" value="${val}" aria-label="${label}"
                oninput="${onInput}" ondblclick="EffectManager.resetControl('${idBase}')" >
            </div>`;
        };

        // Helper to create Module
        const createModule = (title, color, content, key) => {
             const div = document.createElement('div');
             div.className = "retro-module effect-module";
             div.id = `fx-mod-${key}`;
             div.style.setProperty('--fx-color', color);
             const backLink = `<span style="cursor:pointer; float:right; font-size:14px; font-weight:bold; border:1px solid rgba(0,0,0,0.3); padding:2px 8px; background:rgba(255,255,255,0.2);" onclick="EffectManager.goToSource('${this.activeTab}')" title="Scroll to Track">↑ UP</span>`;
             div.innerHTML = `<div class="effect-header">${title} ${backLink}</div><div class="effect-content">${content}</div>`;
             return div;
        };

        // Render modules based on chain char
        const rendered = new Set();
        
        const renderEffect = (char) => {
            if (rendered.has(char)) return;

            // Check Custom Effects
            for (const [name, fx] of Object.entries(state.customEffects)) {
                if (fx.code === char) {
                    const p = paramsSrc[name];
                    if (!p) continue;
                    let html = "";
                    fx.parameters.forEach(paramDef => {
                        const paramId = `${name}${paramDef.name.charAt(0).toUpperCase() + paramDef.name.slice(1)}`;
                        html += createSlider(paramDef.label || paramDef.name, paramId, 
                            paramDef.min, paramDef.max, paramDef.step, 
                            p[paramDef.name], 
                            `EffectManager.update('${name}', '${paramDef.name}', parseFloat(this.value))`);
                    });
                    container.appendChild(createModule(`${fx.name.toUpperCase()} (${fx.code})`, fx.color || '#fff', html, name));
                    rendered.add(char);
                    return;
                }
            }

            rendered.add(char);
            
            let html = "";
            let title = "";
            let color = "";
            
            // Helper for select value
            const getSel = (k) => activePresets[k] || "";

            // Try Standard Config first
            const conf = EffectManager.UI_CONFIG[char];
            if (conf) {
                const p = paramsSrc[conf.key] || effects[conf.key] || {};
                    html += `<div class="preset-row effect-preset-row"><label>Preset:</label>
                    <select class="effect-preset-select" onchange="EffectManager.applyGenericPreset('${conf.key}', this.value)" id="sel_${conf.key}" aria-label="${conf.title} Preset">
                        <option value="">-- Select --</option>
                        ${Object.keys(EffectManager[conf.presets]).map(k => `<option value="${k}" ${getSel(conf.key) === k ? 'selected' : ''}>${k}</option>`).join('')}
                    </select></div>`;
                
                if (conf.extraHtml) html += conf.extraHtml(p);

                // Special handling for Delay Sync logic to change slider params dynamicallly
                conf.controls.forEach(ctl => {
                    let min = ctl.min, max = ctl.max, step = ctl.step;
                    let label = ctl.l;
                    if (conf.key === 'delay' && ctl.p === 'time') {
                        if (p.sync) { label = 'Beats'; min = 1; max = 8; step = 1; }
                    }
                    
                    const val = (p[ctl.p] !== undefined) ? p[ctl.p] : (ctl.def || 0);
                    html += createSlider(label, conf.key + ctl.p.charAt(0).toUpperCase() + ctl.p.slice(1), min, max, step, val, 
                        `EffectManager.update('${conf.key}', '${ctl.p}', parseFloat(this.value))`);
                });

                container.appendChild(createModule(conf.title, conf.color, html, conf.key));
                return;
            }

            // Special Cases (Complex UIs)
            switch (char) {
                case 'A': { // Arp Delay
                    const p = paramsSrc.arpDelay || effects.arpDelay || {};
                    title = "ARP DELAY (A)"; color = "#e0f";
                    const currentScale = EffectManager.ARPDELAY_SCALES[Math.floor(p.scale)] || "Unknown";
                    
                    html += `<div class="preset-row effect-preset-row"><label>Preset:</label>
                    <select class="effect-preset-select" onchange="EffectManager.applyGenericPreset('arpDelay', this.value)" id="sel_arpDelay" aria-label="Arp Delay Preset">
                        <option value="">-- Select --</option>
                        ${Object.keys(EffectManager.ARPDELAY_PRESETS).map(k => `<option value="${k}" ${getSel('arpDelay') === k ? 'selected' : ''}>${k}</option>`).join('')}
                    </select></div>`;
                    html += `<div style="margin:5px 0"><label><input type="checkbox" ${p.sync?'checked':''} onchange="EffectManager.update('arpDelay', 'sync', this.checked?1:0); EffectManager.renderEffectsPanel();"> Sync to Tempo</label></div>`;
                    html += createSlider(p.sync ? 'Beats' : 'Time', 'arpDelayTime', p.sync ? 0.166 : 0.01, p.sync ? 2.0 : 4.0, p.sync ? 0.001 : 0.01, p.time, "EffectManager.update('arpDelay', 'time', parseFloat(this.value))");
                    html += createSlider('Reps', 'arpDelayRepetitions', 0, 10, 1, p.repetitions, "EffectManager.update('arpDelay', 'repetitions', parseFloat(this.value))");
                    html += createSlider('Mix', 'arpDelayMix', 0, 1, 0.01, p.mix, "EffectManager.update('arpDelay', 'mix', parseFloat(this.value))");
                    html += createSlider('Note Vol', 'arpDelayAmplitude', 0, 1.5, 0.01, p.amplitude !== undefined ? p.amplitude : 1.0, "EffectManager.update('arpDelay', 'amplitude', parseFloat(this.value))");
                    html += createSlider('Oct Range', 'arpDelayRange', 0.25, 3.0, 0.25, p.range !== undefined ? p.range : 1.0, "EffectManager.update('arpDelay', 'range', parseFloat(this.value))");
                    html += createSlider('Feel', 'arpDelayHumanize', 0, 1, 0.01, p.humanize !== undefined ? p.humanize : 0.35, "EffectManager.update('arpDelay', 'humanize', parseFloat(this.value))");
                    html += `<div class="control-group"><label>Scale: <span id="arpScaleDisp">${currentScale}</span></label>
                    <input type="range" id="arpDelayScale" min="0" max="${EffectManager.ARPDELAY_SCALES.length-1}" step="1" value="${p.scale}" aria-label="Arpeggiator Scale"
                    oninput="EffectManager.update('arpDelay', 'scale', parseFloat(this.value)); document.getElementById('arpScaleDisp').innerText = EffectManager.ARPDELAY_SCALES[Math.floor(this.value)]"></div>`;
                    html += `<div style="margin:5px 0"><label><input type="checkbox" ${p.stay?'checked':''} onchange="EffectManager.update('arpDelay', 'stay', this.checked?1:0)"> STAY (Hold)</label></div>`;
                    html += createSlider('Pan Spd', 'arpDelayPanSpeed', 0, 5, 0.1, p.panSpeed ?? 0, "EffectManager.update('arpDelay', 'panSpeed', parseFloat(this.value))");
                    html += createSlider('Pan Dpt', 'arpDelayPanDepth', 0, 1, 0.1, p.panDepth !== undefined ? p.panDepth : 0.8, "EffectManager.update('arpDelay', 'panDepth', parseFloat(this.value))");
                    container.appendChild(createModule(title, color, html, 'arpDelay'));
                    break;
                }
                case 'C': { // Compressor
                    const p = paramsSrc.compressor || effects.compressor || {};
                    title = "COMPRESSOR (C)";
                    color = "lightgreen";
                    html += `<div class="preset-row effect-preset-row"><label>Preset:</label>
                        <select class="effect-preset-select" onchange="EffectManager.applyCompressorPreset(this.value)" id="sel_compressor" aria-label="Compressor Preset">
                            <option value="">-- Select Preset --</option>
                            ${Object.keys(EffectManager.COMPRESSOR_PRESETS).map(k => `<option value="${k}" ${getSel('compressor') === k ? 'selected' : ''}>${k}</option>`).join('')}
                        </select></div>`;
                    html += `<div style="text-align:center"><canvas id="compCurveCanvas" width="320" height="120" style="background:#111; border:1px solid #444; margin-bottom:5px;"></canvas></div>`;
                    requestAnimationFrame(() => EffectManager.drawCompressorCurve());
                    html += createSlider('Thr', 'compressorThreshold', -100, 0, 1, p.threshold, "EffectManager.update('compressor', 'threshold', parseFloat(this.value))");
                    html += createSlider('Rat', 'compressorRatio', 1, 20, 0.1, p.ratio, "EffectManager.update('compressor', 'ratio', parseFloat(this.value))");
                    html += createSlider('Knee', 'compressorKnee', 0, 40, 1, p.knee, "EffectManager.update('compressor', 'knee', parseFloat(this.value))");
                    html += createSlider('Att', 'compressorAttack', 0, 1, 0.001, p.attack, "EffectManager.update('compressor', 'attack', parseFloat(this.value))");
                    html += createSlider('Rel', 'compressorRelease', 0.01, 1, 0.01, p.release, "EffectManager.update('compressor', 'release', parseFloat(this.value))");
                    html += createSlider('Gain', 'compressorGain', 0, 20, 0.1, p.gain, "EffectManager.update('compressor', 'gain', parseFloat(this.value))");
                    html += createSlider('Mix', 'compressorMix', 0, 1, 0.01, p.mix, "EffectManager.update('compressor', 'mix', parseFloat(this.value))");
                        container.appendChild(createModule(title, color, html, 'compressor'));
                    break;
                }
                case 'Q': { // EQ (10-Band)
                        const p = paramsSrc.eq || effects.eq || {};
                        title = "EQ (10-Band) (Q)"; color = "#4fd";
                        // Preset Dropdown
                        html += `<div class="effect-preset-row effect-preset-row-wide">
                        <select class="effect-preset-select" onchange="EffectManager.updateEQPreset(this.value)" id="sel_eq" aria-label="EQ Preset">
                            <option value="">Load Preset...</option>
                            ${Object.keys(EffectManager.EQ_PRESETS).map(k => `<option value="${k}" ${getSel('eq') === k ? 'selected' : ''}>${k}</option>`).join('')}
                        </select>
                        </div>`;
                        
                        html += `<canvas id="eqCanvas" class="eq-canvas" width="300" height="120"></canvas>`;
                        requestAnimationFrame(() => EffectManager.drawEQVisualizer());
                        
                        // Helper for compact band
                        const band = (lbl, id, type, min, max, v) => {
                            const cap = id.charAt(0).toUpperCase() + id.slice(1);
                            const step = type === 'F' ? 1 : (type === 'Q' ? 0.01 : 0.1);
                            return `<div style="display:flex; justify-content:space-between; align-items:center; font-size:9px; margin-bottom:20px;">
                            <span style="width:20px; color:#888;" id="eqLbl${id}">${lbl}</span>
                            <input type="range" id="eq${cap}" style="width:100%; margin:8px 4px;" min="${min}" max="${max}" step="${step}" value="${v}" aria-labelledby="eqLbl${id}"
                            oninput="EffectManager.update('eq', '${id}', parseFloat(this.value))"
                            ondblclick="EffectManager.resetControl('eq${cap}')">
                            <span style="width:25px; text-align:right;" id="eq${cap}Val">${v}</span>
                            </div>`;
                        };

                        html += `<div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px;">`;
                        
                        // COL 1: LOWS
                        html += `<div style="border:1px solid #222; padding:2px;">
                        <div style="text-align:center; color:#0f0; border-bottom:1px solid #222; margin-bottom:2px; font-weight:bold;">LOWS</div>
                        ${band('Cut', 'lcFreq', 'F', 20, 500, p.lcFreq)}
                        ${band('ShF', 'lsFreq', 'F', 40, 1000, p.lsFreq)}
                        ${band('ShG', 'lsGain', 'G', -24, 24, p.lsGain)}
                        <div style="border-top:1px dashed #444; margin:2px 0;"></div>
                        ${band('P1 F', 'p1Freq', 'F', 60, 4000, p.p1Freq)}
                        ${band('P1 G', 'p1Gain', 'G', -24, 24, p.p1Gain)}
                        ${band('P1 Q', 'p1Q', 'Q', 0.1, 10, p.p1Q)}
                        </div>`;

                        // COL 2: MIDS
                        html += `<div style="border:1px solid #222; padding:2px;">
                        <div style="text-align:center; color:#ff0; border-bottom:1px solid #222; margin-bottom:2px; font-weight:bold;">MIDS</div>
                        ${band('P2 F', 'p2Freq', 'F', 100, 4000, p.p2Freq)}
                        ${band('P2 G', 'p2Gain', 'G', -24, 24, p.p2Gain)}
                        ${band('P2 Q', 'p2Q', 'Q', 0.1, 10, p.p2Q)}
                        <div style="border-top:1px dashed #444; margin:2px 0;"></div>
                        ${band('P3 F', 'p3Freq', 'F', 200, 6000, p.p3Freq)}
                        ${band('P3 G', 'p3Gain', 'G', -24, 24, p.p3Gain)}
                        ${band('P3 Q', 'p3Q', 'Q', 0.1, 10, p.p3Q)}
                        <div style="border-top:1px dashed #444; margin:2px 0;"></div>
                        ${band('P4 F', 'p4Freq', 'F', 400, 8000, p.p4Freq)}
                        ${band('P4 G', 'p4Gain', 'G', -24, 24, p.p4Gain)}
                        ${band('P4 Q', 'p4Q', 'Q', 0.1, 10, p.p4Q)}
                        </div>`;

                        // COL 3: HIGHS
                        html += `<div style="border:1px solid #222; padding:2px;">
                        <div style="text-align:center; color:#0ff; border-bottom:1px solid #222; margin-bottom:2px; font-weight:bold;">HIGHS</div>
                        ${band('P5 F', 'p5Freq', 'F', 1000, 12000, p.p5Freq)}
                        ${band('P5 G', 'p5Gain', 'G', -24, 24, p.p5Gain)}
                        ${band('P5 Q', 'p5Q', 'Q', 0.1, 10, p.p5Q)}
                        <div style="border-top:1px dashed #444; margin:2px 0;"></div>
                        ${band('P6 F', 'p6Freq', 'F', 2000, 16000, p.p6Freq)}
                        ${band('P6 G', 'p6Gain', 'G', -24, 24, p.p6Gain)}
                        ${band('P6 Q', 'p6Q', 'Q', 0.1, 10, p.p6Q)}
                        <div style="border-top:1px dashed #444; margin:2px 0;"></div>
                        ${band('ShF', 'hsFreq', 'F', 1500, 20000, p.hsFreq)}
                        ${band('ShG', 'hsGain', 'G', -24, 24, p.hsGain)}
                        ${band('Cut', 'hcFreq', 'F', 3000, 22000, p.hcFreq)}
                        </div>`;

                        html += `</div>`;
                        container.appendChild(createModule(title, color, html, 'eq'));
                    break;
                }
            }
        };

        for(const char of chain) renderEffect(char);
    }
    
    static drawCompressorCurve() {
        const cvs = document.getElementById('compCurveCanvas');
        if(!cvs) return;
        
        // High DPI & Fallback Support
        const dpr = (window.devicePixelRatio && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
        const dw = 320;
        const dh = 120;
        if (cvs.width !== dw * dpr || cvs.height !== dh * dpr) {
            cvs.width = dw * dpr;
            cvs.height = dh * dpr;
            cvs.style.width = dw + 'px';
            cvs.style.height = dh + 'px';
        }

        const ctx = cvs.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0); // Reset transform to prevent compounding scale if width not reset
        ctx.scale(dpr, dpr);
        const w = dw, h = dh;
        ctx.clearRect(0,0,dw,dh);
        
        // Add Labels
        ctx.fillStyle = '#666'; ctx.font = '8px monospace';
        ctx.fillText('OUT', 2, 8);
        ctx.fillText('IN', w-12, h-2);

        let p;
        if (this.activeTab === 'input-bus') p = InputManager.masterParams.compressor;
        else if (this.activeTab === 'song-master') p = state.masterFx.comp;
        else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             if (DroneSynth.instances[id]) p = DroneSynth.instances[id].fxParams.compressor;
        }
        else if (typeof this.activeTab === 'number') p = state.loops[this.activeTab].params.compressor;
        if(!p) return;
        
        ctx.strokeStyle = '#333'; ctx.lineWidth = 1; ctx.beginPath();
        for(let db=-60; db<=0; db+=12) {
            let x = w + (db/60)*w; let y = -(db/60)*h;
            ctx.moveTo(x,0); ctx.lineTo(x,h); ctx.moveTo(0,y); ctx.lineTo(w,y);
        }
        ctx.stroke();
        
        ctx.strokeStyle = '#0f0'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(0, h);
        
        const T = p.threshold;
        const R = p.ratio;
        const K = p.knee;
        const W = K / 2;

        for(let i=0; i<=w; i++) {
            let dbIn = -60 + (i/w)*60;
            let dbOut = dbIn;
            
            if (K > 0 && dbIn >= T - W && dbIn <= T + W) {
                // Soft Knee: Quadratic interpolation
                dbOut = dbIn + ((1/R - 1) * Math.pow(dbIn - T + W, 2)) / (4 * W);
            } else if (dbIn > T + W) {
                // Above Knee: Linear compression
                dbOut = T + (dbIn - T) / R;
            }
            
            ctx.lineTo(i, h - ((dbOut+60)/60)*h);
        }
        ctx.stroke();
    }

    static drawEQVisualizer() {
        const cvs = document.getElementById('eqCanvas');
        // Skip update if canvas not visible or doesn't need redraw
        if (!cvs || cvs.offsetParent === null) return;
        
        if (!cvs) return;
        
        // High DPI Support
        const dpr = (window.devicePixelRatio && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
        const dw = 300;
        const dh = 120;
        
        if (cvs.width !== dw * dpr || cvs.height !== dh * dpr) {
            cvs.width = dw * dpr;
            cvs.height = dh * dpr;
            cvs.style.width = dw + 'px';
            cvs.style.height = dh + 'px';
        }

        const ctx = cvs.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0); // Reset transform to prevent compounding scale if width not reset
        ctx.scale(dpr, dpr);
        
        ctx.clearRect(0,0,dw,dh);
        
        let p;
        if (this.activeTab === 'input-bus') {
             p = InputManager.masterParams.eq;
        } else if (this.activeTab === 'song-master') {
             p = state.masterFx.eq;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             if (DroneSynth.instances[id]) p = DroneSynth.instances[id].fxParams.eq;
        } else {
             if (!state.loops[this.activeTab]) return;
             p = state.loops[this.activeTab].params.eq;
        }
        if(!p) return;
    
        const dbScale = dh/48; const y0 = dh/2; // +/- 24dB
        
        // Labels (Hz / dB)
        ctx.fillStyle = '#688'; ctx.font = '9px monospace';
        ctx.textAlign = 'left';
        ctx.fillText('+24dB', 2, 10);
        ctx.fillText('0dB', 2, y0-2);
        ctx.fillText('-24dB', 2, dh-2);
        ctx.fillText('20Hz', 35, dh-2);
        ctx.textAlign = 'right';
        ctx.fillText('20kHz', dw-2, dh-2);

        // Grid
        ctx.strokeStyle = '#242'; ctx.lineWidth = 1; ctx.beginPath();
        [100, 1000, 10000].forEach(f => {
            const x = (Math.log10(f/20) / Math.log10(22000/20)) * dw;
            ctx.moveTo(x,0); ctx.lineTo(x,dh);
        });
        ctx.moveTo(0,y0); ctx.lineTo(dw,y0); ctx.stroke();
        
        // Curve
        ctx.strokeStyle = '#0f0'; ctx.lineWidth = 2; ctx.beginPath();
        for(let x=0; x<dw; x+=2) {
            const f = 20 * Math.pow(22000/20, x/dw);
            let db = 0;
            db += this.calcBiquadResponse('hp', f, p.lcFreq, 0.707, 0);
            db += this.calcBiquadResponse('ls', f, p.lsFreq, 0.707, p.lsGain);
            for(let i=1; i<=6; i++) db += this.calcBiquadResponse('peak', f, p[`p${i}Freq`], p[`p${i}Q`], p[`p${i}Gain`]);
            db += this.calcBiquadResponse('hs', f, p.hsFreq, 0.707, p.hsGain);
            db += this.calcBiquadResponse('lp', f, p.hcFreq, 0.707, 0);
            
            const y = y0 - (db * dbScale);
            if(x===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
        }
        ctx.stroke();
    }

    static calcBiquadResponse(type, f, f0, q, gainDB) {
        const sr = (state.audioContext) ? state.audioContext.sampleRate : 44100;
        const w0 = 2*Math.PI*f0/sr; const w = 2*Math.PI*f/sr;
        const alpha = Math.sin(w0)/(2*Math.max(q, 0.001)); const A = Math.pow(10, gainDB/40);
        const cw0 = Math.cos(w0); let b0,b1,b2,a0,a1,a2;

        if(type==='hp'){ b0=(1+cw0)/2; b1=-(1+cw0); b2=(1+cw0)/2; a0=1+alpha; a1=-2*cw0; a2=1-alpha; }
        else if(type==='lp'){ b0=(1-cw0)/2; b1=1-cw0; b2=(1-cw0)/2; a0=1+alpha; a1=-2*cw0; a2=1-alpha; }
        else if(type==='peak'){ b0=1+alpha*A; b1=-2*cw0; b2=1-alpha*A; a0=1+alpha/A; a1=-2*cw0; a2=1-alpha/A; }
        else if(type==='ls'){ const S=Math.sqrt(A); b0=A*((A+1)-(A-1)*cw0+2*S*alpha); b1=2*A*((A-1)-(A+1)*cw0); b2=A*((A+1)-(A-1)*cw0-2*S*alpha); a0=(A+1)+(A-1)*cw0+2*S*alpha; a1=-2*((A-1)+(A+1)*cw0); a2=(A+1)+(A-1)*cw0-2*S*alpha; }
        else if(type==='hs'){ const S=Math.sqrt(A); b0=A*((A+1)+(A-1)*cw0+2*S*alpha); b1=-2*A*((A-1)+(A+1)*cw0); b2=A*((A+1)+(A-1)*cw0-2*S*alpha); a0=(A+1)-(A-1)*cw0+2*S*alpha; a1=2*((A-1)-(A+1)*cw0); a2=(A+1)-(A-1)*cw0-2*S*alpha; }
        
        const cw = Math.cos(w); const c2w = Math.cos(2*w);
        const sw = Math.sin(w); const s2w = Math.sin(2*w);
        const nRe = b0 + b1*cw + b2*c2w; const nIm = -b1*sw - b2*s2w;
        const dRe = a0 + a1*cw + a2*c2w; const dIm = -a1*sw - a2*s2w;
        const mag = (nRe*nRe + nIm*nIm)/(dRe*dRe + dIm*dIm);
        return 10 * Math.log10(mag || 1e-6);
    }

    // Update Visual Chain
    static updateChainVisual(val) {
        const el = document.getElementById('chainVisualDisplay');
        if (!el) return;

        const names = { 
            B:'revB', V:'reVm', D:'Dlay', T:'disTr', F:'Fuzz', 
            O:'Odrv', C:'Comp', H:'Harm', K:'dusK', Q:'eQ', A:'Arpd', Z:'zigZ', G:'Griz'
        };
        
        // Direct mapping to avoid fuzzy matching errors with abbreviations
        const colorMap = {
            'B': 'reverb', 'V': 'machineReverb', 'D': 'delay', 'T': 'distortion', 
            'F': 'fuzz', 'O': 'overdrive', 'C': 'compressor', 'H': 'harmony', 'K': 'dusk', 'Q': 'eq', 'A': 'arpDelay', 'Z': 'zigZ', 'G': 'griz'
        };
        const customEffects = Object.values(state.customEffects);
        const fragment = document.createDocumentFragment();
        const chars = val.toUpperCase().split('');

        chars.forEach((code, index) => {
            const customEffect = customEffects.find(fx => fx.code === code);
            const label = customEffect ? String(customEffect.name || '').slice(0, 4) : (names[code] || code);
            const colorKey = colorMap[code];
            const color = customEffect ? (customEffect.color || '#fff') : ((colorKey && effectColors[colorKey]) ? effectColors[colorKey] : '#888');
            const entry = document.createElement('span');
            entry.style.color = color;
            entry.textContent = label;
            fragment.appendChild(entry);

            if (index < chars.length - 1) fragment.appendChild(document.createTextNode(' > '));
        });

        el.replaceChildren(fragment);
    }
    
    // Save Preset
    static saveCurrentChainAsPreset() {
        const name = document.getElementById('presetNameInput').value.trim();
        const rawChain = document.getElementById('effectSignalChain').value;
        if(!name || !rawChain) return;

        // Validate and deduplicate the chain before saving (same rules as APPLY)
        const validChars = "BVDTFOCKQAZGH";
        const customChars = Object.values(state.customEffects || {}).map(e=>e.code).join('');
        const chain = [...new Set(rawChain.toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');
        if (!chain) return;

        state.fxPresets[name] = chain;
        UIManager.renderLoops(); // Refresh dropdowns
        this.refreshPresetDropdowns(); // Refresh editor/mic dropdowns
        alert(`Preset '${name}' saved!`);
    }

    // Refresh the preset dropdowns in Input and Editor modules
    static refreshPresetDropdowns() {
        const appendOption = (select, value, label, color) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            if (color) option.style.color = color;
            select.appendChild(option);
        };
        const populateSelect = (select, { placeholder, includeGlobal = true, includeChain = true }) => {
            if (!select) return;
            const current = select.value;
            select.replaceChildren();
            appendOption(select, '', placeholder);

            if (includeGlobal) {
                Object.keys(state.globalPresets || {}).sort().forEach(name => {
                    appendOption(select, `GLOBAL:${name}`, `[FULL] ${name}`, '#0f0');
                });
            }
            if (includeChain) {
                Object.keys(state.fxPresets || {}).sort().forEach(name => {
                    appendOption(select, name, `[CHAIN] ${name}`);
                });
            }

            select.value = current;
        };
        const populate = (id, options) => populateSelect(document.getElementById(id), options);

        populate('editorPresetSelect', {
            placeholder: 'Load chain preset...',
            includeGlobal: false,
            includeChain: true
        });
        populate('inputFxPresetSelect', { placeholder: '-- Custom --' });
        document.querySelectorAll('[id^="droneFxPresetSelect_"]').forEach(select => {
            populateSelect(select, { placeholder: '-- Custom --' });
        });

        // Global Preset Editor Populate
        const sourceSel = document.getElementById('presetSourceSelect');
        if (sourceSel) {
            const current = sourceSel.value;
            sourceSel.replaceChildren();
            appendOption(sourceSel, 'input', 'Input Bus');
            
            state.loops.forEach((loop, index) => {
                const name = loop.name ? ` (${loop.name})` : '';
                appendOption(sourceSel, index, `Loop ${index + 1}${name}`);
            });
            
            if (window.DroneSynth && DroneSynth.instances) {
                DroneSynth.instances.forEach(drone => {
                    const mappedKey = (drone.id < 10 && state.keyMapping.kbd[20 + drone.id]) ? state.keyMapping.kbd[20 + drone.id].toUpperCase() : (drone.id + 1);
                    const name = drone.name ? ` (${drone.name})` : '';
                    appendOption(sourceSel, `drone-${drone.id}`, `Drone ${mappedKey}${name}`);
                });
            }

            sourceSel.value = current;
        }

        const delSel = document.getElementById('editorDeleteSelect');
        if (delSel) {
            const current = delSel.value;
            delSel.replaceChildren();
            Object.keys(state.globalPresets || {}).sort().forEach(name => {
                appendOption(delSel, name, `[FULL] ${name}`);
            });
            if (current && Object.hasOwn(state.globalPresets || {}, current)) delSel.value = current;
            else if (delSel.options.length) delSel.selectedIndex = 0;
        }

        this.updateGlobalPresetLibraryInfo();
    }

    static updateGlobalPresetLibraryInfo() {
        const presets = state.globalPresets || {};
        const count = Object.keys(presets).length;
        const translate = key => typeof I18n !== 'undefined' ? I18n.t(key) : key;
        const countEl = document.getElementById('globalPresetCount');
        const summaryEl = document.getElementById('globalPresetSummary');
        const selectedName = document.getElementById('editorDeleteSelect')?.value;
        const preset = selectedName ? presets[selectedName] : null;

        if (countEl) countEl.textContent = `${count} ${translate('FULL_PRESETS')}`;
        if (!summaryEl) return;

        if (count === 0) {
            summaryEl.textContent = translate('GLOBAL_PRESET_LIBRARY_EMPTY');
            return;
        }

        if (!preset || typeof preset !== 'object') {
            summaryEl.textContent = translate('SELECT_PRESET_TO_VIEW');
            return;
        }

        const activeCount = Object.values(preset.active || {}).filter(Boolean).length;
        summaryEl.textContent = `${translate('PRESET_CHAIN')}: ${preset.chain || '—'} · ${activeCount} ${translate('ACTIVE_EFFECTS')}`;
    }

    // Load preset string into editor input
    static loadPresetToEditor(name) {
        if(!name || !state.fxPresets[name]) return;
        document.getElementById('effectSignalChain').value = state.fxPresets[name];
        document.getElementById('presetNameInput').value = name;
        this.updateChainVisual(state.fxPresets[name]);
    }

    // Apply preset directly to Mic/Input chain
    static applyPresetToMic(name) {
        if (!name) return;

        if (name.startsWith("GLOBAL:")) {
            const isDrone = (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone'));
            const target = isDrone ? this.activeTab : 'input';
            this.applyGlobalPreset(target, name);
            return;
        }

        if (!state.fxPresets[name]) return;

        // Validate the chain from the preset (guards against old/malformed presets)
        const validChars = "BVDTFOCKQAZGH";
        const customChars = Object.values(state.customEffects || {}).map(e => e.code).join('');
        const cleanChain = [...new Set(state.fxPresets[name].toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');
        if (!cleanChain) return;

        if (this.activeTab === 'input-bus') {
            InputManager.masterSignalChain = cleanChain;
            InputManager.rebuildMasterChain();
            InputManager.renderUI();
            this.renderEffectsPanel();
            this.syncEditorDisplay();
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            const synth = DroneSynth.instances[id];
            if (synth) {
                synth.signalChain = cleanChain;
                DroneSynth.rebuildFxChain(id);
                this.renderEffectsPanel();
                DroneSynth.renderFxToggles(id);

                const dSel = document.getElementById(`droneFxPresetSelect_${id}`);
                if (dSel) dSel.value = name;
                const dIn = document.getElementById(`droneSignalChainInput_${id}`);
                if (dIn) dIn.value = cleanChain;
                if (window.UIManager && UIManager.updateLiveDrone) UIManager.updateLiveDrone(id);
                this.syncEditorDisplay();
            }
        }
    }

    // Export Presets Only
    static savePresetsOnly() {
        const data = JSON.stringify(state.fxPresets, null, 2);
        const blob = new Blob([data], { type: 'application/json' });
        const name = `fx_chain_presets_${Date.now()}.acp`;
        if (typeof ProjectManager !== 'undefined' && ProjectManager.saveBlobToExport) {
            ProjectManager.saveBlobToExport(blob, name);
            return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 100);
    }

    // Import Presets Only
    static importPresets(input) {
        const file = input.files[0];
        if(!file) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const parsedPresets = JSON.parse(e.target.result);
                if (!parsedPresets || typeof parsedPresets !== 'object' || Array.isArray(parsedPresets)) throw new Error('Invalid preset library');

                // A chain preset is a name -> chain string. The neighbouring .agp library parses
                // fine here too but holds objects, which the mixer then tries to split and iterate.
                const newPresets = Object.fromEntries(Object.entries(parsedPresets).filter(([name, chain]) =>
                    typeof name === 'string' && name.trim() && typeof chain === 'string' && chain.trim()
                ));
                if (!Object.keys(newPresets).length) throw new Error('No valid chain presets');

                // Merge
                state.fxPresets = { ...state.fxPresets, ...newPresets };
                this.refreshPresetDropdowns();
                UIManager.renderLoops();
                alert("Presets loaded!");
            } catch(err) {
                alert("Invalid preset file");
            }
        };
        reader.readAsText(file);
        input.value = ''; // reset
	}
    
    // Export Global Presets (.agp)
    static saveGlobalPresetsToFile() {
        const presets = state.globalPresets || {};
        if (!Object.keys(presets).length) return alert("No global presets to export");

        const data = JSON.stringify(presets, null, 2);
        const blob = new Blob([data], { type: 'application/json' });
        const name = `global_presets_${Date.now()}.agp`;
        if (typeof ProjectManager !== 'undefined' && ProjectManager.saveBlobToExport) {
            ProjectManager.saveBlobToExport(blob, name);
            return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // Import Global Presets (.agp)
    static importGlobalPresetsFromFile(input) {
        const file = input.files[0];
        if(!file) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const parsedPresets = JSON.parse(e.target.result);
                if (!parsedPresets || typeof parsedPresets !== 'object' || Array.isArray(parsedPresets)) throw new Error('Invalid preset library');

                const validChars = "BVDTFOCKQAZGH";
                const customChars = Object.values(state.customEffects || {}).map(e => e.code).join('');
                const allValid = validChars + customChars;

                const newPresets = Object.fromEntries(Object.entries(parsedPresets).filter(([name, preset]) =>
                    typeof name === 'string' && name.trim() &&
                    preset && typeof preset === 'object' && !Array.isArray(preset) &&
                    typeof preset.chain === 'string' &&
                    preset.active && typeof preset.active === 'object' && !Array.isArray(preset.active) &&
                    preset.params && typeof preset.params === 'object' && !Array.isArray(preset.params)
                ).map(([name, preset]) => {
                    // Sanitize chain: filter invalid chars and deduplicate
                    const cleanChain = [...new Set(preset.chain.toUpperCase().split('').filter(c => allValid.includes(c)))].join('');
                    return [name, { ...preset, chain: cleanChain }];
                }));
                const importedNames = Object.keys(newPresets);
                if (!importedNames.length) throw new Error('No valid presets');

                const overwriteCount = importedNames.filter(name => Object.hasOwn(state.globalPresets || {}, name)).length;
                if (overwriteCount && !confirm(`Replace ${overwriteCount} existing global preset${overwriteCount === 1 ? '' : 's'}?`)) return;

                state.globalPresets = { ...(state.globalPresets || {}), ...newPresets };
                this.refreshPresetDropdowns();
                UIManager.renderLoops();
                alert(`${importedNames.length} global preset${importedNames.length === 1 ? '' : 's'} loaded!`);
            } catch(err) {
                alert("Invalid global preset file");
            }
        };
        reader.readAsText(file);
        input.value = '';
    }
    
    // Apply Preset to Loop
    // --- GLOBAL PRESET LOGIC ---

    static applyGlobalPreset(targetId, presetName) {
        const presetKey = presetName.replace("GLOBAL:", "");
        const preset = state.globalPresets[presetKey];
        const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
        if (!preset || typeof preset.chain !== 'string' || !isObject(preset.active) || !isObject(preset.params)) {
            alert("Invalid global preset");
            return;
        }

        // Validate the chain from the global preset
        const validChars = "BVDTFOCKQAZGH";
        const customChars = Object.values(state.customEffects || {}).map(e => e.code).join('');
        const newChain = [...new Set(preset.chain.toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');
        if (!newChain) return;

        // Deep copy params, merging with safe defaults to prevent legacy missing keys from breaking logic
        const newParams = JSON.parse(JSON.stringify(preset.params));
        const safeParams = JSON.parse(JSON.stringify(effects));
        for (const k in newParams) {
            if (safeParams[k]) Object.assign(safeParams[k], newParams[k]);
            else safeParams[k] = newParams[k];
        }

        const newActive = preset.active ? { ...preset.active } : {};

        if (targetId === 'input') {
            // Apply to Input Bus
            InputManager.masterParams = safeParams;
            InputManager.masterSignalChain = newChain;
            // Reset all effects to off, then apply active
            Object.keys(InputManager.masterEffectsState).forEach(k => InputManager.masterEffectsState[k] = false);
            Object.assign(InputManager.masterEffectsState, newActive);

            InputManager.rebuildMasterChain();
            // JSON.parse destroys AudioBuffer objects in preset params; regenerate the IR
            // so the reverb isn't silent after applying a global preset.
            this.regenerateReverb('input-bus');
            InputManager.renderUI();
        } else if (typeof targetId === 'string' && targetId.startsWith('drone-')) {
            // Apply to Drone
            const id = parseInt(targetId.split('-')[1]);
            const synth = DroneSynth.instances[id];
            if (synth) {
                synth.fxParams = safeParams;
                synth.signalChain = newChain;
                Object.keys(synth.fxState).forEach(k => synth.fxState[k] = false);
                Object.assign(synth.fxState, newActive);
                DroneSynth.rebuildFxChain(id);
                this.regenerateReverb('drone-' + id);
                DroneSynth.renderFxToggles(id);

                // Sync drone UI inputs
                const dIn = document.getElementById(`droneSignalChainInput_${id}`);
                if (dIn) dIn.value = newChain;
                const dSel = document.getElementById(`droneFxPresetSelect_${id}`);
                if (dSel) dSel.value = presetName;
                if (window.UIManager && UIManager.updateLiveDrone) UIManager.updateLiveDrone(id);
            }
        } else {
            // Apply to Loop
            const loop = state.loops[targetId];
            if (!loop) return;

            loop.params = safeParams;
            loop.signalChain = newChain;

            Object.keys(loop.effects).forEach(k => loop.effects[k] = false);
            Object.assign(loop.effects, newActive);

            if (!loop.name || loop.name.startsWith("Loop ")) loop.name = presetKey;

            if (loop.state === 'playing' && loop.graph) {
                loop.graph.rebuild();
                this.regenerateReverb(targetId);
            }
            UIManager.updateLoop(targetId);
        }

        if (this.activeTab === targetId || (this.activeTab === 'input-bus' && targetId === 'input')) {
            this.renderEffectsPanel();
            this.syncEditorDisplay();
        }
    }

    static saveGlobalPreset() {
        const nameInput = document.getElementById('newGlobalPresetName');
        const sourceSelect = document.getElementById('presetSourceSelect');
        if (!nameInput || !sourceSelect) return;
        const name = nameInput.value.trim();
        const source = sourceSelect.value;
        if (!name) return alert("Enter a preset name");
        if (state.globalPresets[name] && !confirm(`Replace global preset '${name}'?`)) return;

        let sourceParams, sourceChain, sourceActive;

        if (source === 'input') {
            sourceParams = InputManager.masterParams;
            sourceChain = InputManager.masterSignalChain;
            sourceActive = InputManager.masterEffectsState;
        } else if (source.startsWith('drone-')) {
            const id = parseInt(source.split('-')[1]);
            const synth = DroneSynth.instances[id];
            if (!synth) return alert("Source not available");
            sourceParams = synth.fxParams;
            sourceChain = synth.signalChain;
            sourceActive = synth.fxState;
        } else {
            const l = state.loops[parseInt(source)];
            if (!l) return alert("Source not available");
            sourceParams = l.params;
            sourceChain = l.signalChain;
            sourceActive = l.effects;
        }

        // Validate chain before saving
        const validChars = "BVDTFOCKQAZGH";
        const customChars = Object.values(state.customEffects || {}).map(e => e.code).join('');
        const cleanChain = [...new Set((sourceChain || '').toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');

        state.globalPresets[name] = {
            chain: cleanChain,
            active: JSON.parse(JSON.stringify(sourceActive)),
            params: JSON.parse(JSON.stringify(sourceParams))
        };

        this.refreshPresetDropdowns();
        const librarySelect = document.getElementById('editorDeleteSelect');
        if (librarySelect) librarySelect.value = name;
        this.updateGlobalPresetLibraryInfo();
        nameInput.value = '';
        UIManager.renderLoops();
        alert(`Global Preset '${name}' saved!`);
    }

    static deleteGlobalPreset() {
        const sel = document.getElementById('editorDeleteSelect');
        if (!sel || !sel.value) return;
        if (confirm(`Delete preset '${sel.value}'?`)) {
            delete state.globalPresets[sel.value];
            this.refreshPresetDropdowns();
            UIManager.renderLoops();
        }
    }

    // Apply Preset to Loop
    static applyPresetToLoop(loopId, presetName) {
        if (presetName.startsWith("GLOBAL:")) {
            this.applyGlobalPreset(loopId, presetName);
            return;
        }
        const chain = state.fxPresets[presetName];
        if (chain) {
            const validChars = "BVDTFOCKQAZGH";
            const customChars = Object.values(state.customEffects || {}).map(e => e.code).join('');
            const cleanChain = [...new Set(chain.toUpperCase().split('').filter(c => (validChars + customChars).includes(c)))].join('');
            if (cleanChain && state.loops[loopId]) state.loops[loopId].setSignalChain(cleanChain);
        }
        if (this.activeTab === loopId) {
            this.renderEffectsPanel();
            this.syncEditorDisplay();
        }
    }
    
    /**
     * Updates the live mic effect node.
     * Rebuilding the chain is the most robust way to handle this.
     */
    static updateMicNode(effectType, param, value, now) {
        if (this.activeTab === 'input-bus') {
             InputManager.rebuildMasterChain();
        }
    }

    /**
     * Applies a compressor preset and calculates makeup gain compensation.
     */
    static applyCompressorPreset(presetName) {
        const preset = this.COMPRESSOR_PRESETS[presetName];
        if (!preset) return;

        // Calculate Makeup Gain with Safety Limit
        let makeupDb = ((1 - (1 / preset.ratio)) * Math.abs(preset.threshold)) - 1.0;
        
        // LIMIT GAIN for 'hard' compression or extreme settings
        // 25dB is already huge (approx 17x voltage gain), safe upper bound.
        const MAX_GAIN_DB = 25.0; 
        if (makeupDb > MAX_GAIN_DB) {
             makeupDb = MAX_GAIN_DB;
        }
        
        const makeupGain = Math.pow(10, makeupDb / 20);

        this.isBatchUpdating = true;
        try {
        // Update parameters live
        this.update('compressor', 'threshold', preset.threshold);
        this.update('compressor', 'ratio', preset.ratio);
        this.update('compressor', 'knee', preset.knee);
        this.update('compressor', 'attack', preset.attack);
        this.update('compressor', 'release', preset.release);
        this.update('compressor', 'gain', makeupGain);
        this.update('compressor', 'mix', preset.mix ?? 1.0);
        } finally { this.isBatchUpdating = false; }
        
        // Save state
        if (this.activeTab === 'input-bus') {
            InputManager.activePresets['compressor'] = presetName;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            if (DroneSynth.instances[id]) DroneSynth.instances[id].activePresets['compressor'] = presetName;
        } else if (typeof this.activeTab === 'number') {
            if (state.loops[this.activeTab]) state.loops[this.activeTab].activePresets['compressor'] = presetName;
        }
        
        this.drawCompressorCurve();
        this.renderEffectsPanel(); 
    }

    /**
     * Applies generic presets for Delay, Dist, Fuzz, etc.
     */
    static applyGenericPreset(effectName, presetName) {
        let presets = null;
        if (effectName === 'delay') presets = this.DELAY_PRESETS;
        else if (effectName === 'distortion') presets = this.DISTORTION_PRESETS;
        else if (effectName === 'fuzz') presets = this.FUZZ_PRESETS;
        else if (effectName === 'overdrive') presets = this.OVERDRIVE_PRESETS;
        else if (effectName === 'machineReverb') presets = this.MACHINE_PRESETS;
        else if (effectName === 'reverb') presets = this.REVERB_PRESETS;
        else if (effectName === 'dusk') presets = this.DUSK_PRESETS;
        else if (effectName === 'arpDelay') presets = this.ARPDELAY_PRESETS;
        else if (effectName === 'griz') presets = this.GRIZ_PRESETS;
        else if (effectName === 'zigZ') presets = this.ZIGZ_PRESETS;
        else if (effectName === 'harmony') presets = this.HARMONY_PRESETS;

        if (!presets || !presets[presetName]) return;
        const p = presets[presetName];
        
        this.isBatchUpdating = true;
        try {
            for (const [key, val] of Object.entries(p)) {
                this.update(effectName, key, val);
            }
        } finally {
            this.isBatchUpdating = false;
        }

        // Reverb IR regeneration was deferred during the batch: do it once now
        if (effectName === 'reverb' && (p.room !== undefined || p.duration !== undefined || p.decay !== undefined)) {
            this.regenerateReverb(this.activeTab);
        }

        // Save preset state (After update loop to prevent clearing)
        if (this.activeTab === 'input-bus') {
            InputManager.activePresets[effectName] = presetName;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            if (DroneSynth.instances[id]) DroneSynth.instances[id].activePresets[effectName] = presetName;
        } else if (typeof this.activeTab === 'number') {
             if (state.loops[this.activeTab]) {
                 if(!state.loops[this.activeTab].activePresets) state.loops[this.activeTab].activePresets = {};
                 state.loops[this.activeTab].activePresets[effectName] = presetName;
             }
        }
        
        this.renderEffectsPanel();
    }

    /**
     * Handles changing the reverb impulse response.
     */
    static updateReverbRoom(room, force = false) {
        if (!state.audioContext) return; 
        
        // Determine correct parameters object based on active context
        let targetParams = effects.reverb; // Default global
        if (this.activeTab === 'input-bus') targetParams = InputManager.masterParams.reverb;
        else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             if (DroneSynth.instances[id]) targetParams = DroneSynth.instances[id].fxParams.reverb;
        }
        else if (typeof this.activeTab === 'number' && state.loops[this.activeTab]) targetParams = state.loops[this.activeTab].params.reverb;

        targetParams.room = room;

        let duration, decay;
        switch(room) {
            case 'small': duration = 0.5; decay = 0.8; break;
            case 'studio': duration = 1.2; decay = 1.8; break;
            case 'medium': duration = 1.0; decay = 1.0; break;
            case 'large': duration = 2.0; decay = 1.5; break;
            case 'cathedral': duration = 3.0; decay = 2.0; break;
            case 'spring': duration = 0.8; decay = 2.5; break;
            case 'plate': duration = 1.5; decay = 1.2; break;
            case 'hall': duration = 2.5; decay = 1.8; break;
            default: duration = 1.0; decay = 1.0;
        }

        // Update State
        targetParams.duration = duration;
        targetParams.decay = decay;

        // Update UI Sliders
        this.updateControlUI('reverb', 'duration', duration);
        this.updateControlUI('reverb', 'decay', decay);
        
        if (!this.isBatchUpdating) this.regenerateReverb(this.activeTab);
    }

    static regenerateReverb(targetId = 'global') {
        if (!state.audioContext) return;
        
        // 1. Determine Parameters Source
        let params;
        if (targetId === 'input-bus') params = InputManager.masterParams.reverb;
        else if (typeof targetId === 'string' && targetId.startsWith('drone-')) {
             const id = parseInt(targetId.split('-')[1]);
             if (DroneSynth.instances[id]) params = DroneSynth.instances[id].fxParams.reverb;
        }
        else if (typeof targetId === 'number' && state.loops[targetId]) params = state.loops[targetId].params.reverb;
        else params = effects.reverb; // Fallback to global defaults

        // 2. Generate Buffer
        let buf;
        try {
            buf = AudioEngine.createSimpleReverbIR(params.duration, params.decay, state.audioContext.sampleRate);
        } catch (e) {
            Log.warn('EffectManager', 'regenerateReverb IR generation failed:', e);
            return;
        }
        params.impulseBuffer = buf;

        // 3. Apply to Node
        if (targetId === 'input-bus') {
             // Optimization: Try to update existing node buffer directly to prevent audio dropouts
             // rebuildMasterChain() causes a fade-out/in which kills audio when dragging sliders
             const nodes = InputManager.masterChain.nodes.reverb;
             if (nodes && nodes[0]) {
                 nodes[0].buffer = buf;
             } else {
                 // Fallback only if node doesn't exist (e.g. effect was off)
                 InputManager.rebuildMasterChain();
             }
        } else if (typeof targetId === 'string' && targetId.startsWith('drone-')) {
             const id = parseInt(targetId.split('-')[1]);
             const synth = DroneSynth.instances[id];
             if (synth && synth.fxChain && synth.fxChain.nodes && synth.fxChain.nodes.reverb && synth.fxChain.nodes.reverb[0]) {
                 synth.fxChain.nodes.reverb[0].buffer = buf;
             } else {
                 DroneSynth.rebuildFxChain(id);
                 DroneSynth.renderFxToggles(id);
             }
        }
        else if (typeof targetId === 'number' && state.loops[targetId]) {
             const loop = state.loops[targetId];
             if (loop.graph && loop.graph.nodes.effects.reverb) {
                 loop.graph.nodes.effects.reverb[0].buffer = buf;
             }
        }
    }

    // --- UI Sync ---
    
    /**
     * Updates a single control's text and bar.
     */
    static updateControlUI(effectType, param, value) {
        let elName = `${effectType}${param.charAt(0).toUpperCase() + param.slice(1)}`;
        
        const valEl = document.getElementById(`${elName}Val`);
        const inputEl = document.getElementById(elName);
        
        // Use epsilon check for float comparisons to prevent slider jitter during automation/presets
        if (inputEl && Math.abs(parseFloat(inputEl.value) - value) > 0.0001) {
            inputEl.value = value;
        }
        if (valEl) {
            valEl.textContent = (typeof value === 'number') ? value.toFixed(2) : value;
        }
        
    }
    
    /**
     * Syncs all UI controls to match the 'effects' state object.
     */
    static updateAllControlsUI() {
        // Use current active tab parameters instead of global defaults
        let targetParams;
        if (this.activeTab === 'input-bus') targetParams = InputManager.masterParams;
        else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
             const id = parseInt(this.activeTab.split('-')[1]);
             if (DroneSynth.instances[id]) targetParams = DroneSynth.instances[id].fxParams;
        } else if (typeof this.activeTab === 'number' && state.loops[this.activeTab]) targetParams = state.loops[this.activeTab].params;
        else targetParams = effects; // Fallback
        
        if (!targetParams) return;

        for (const effectType in targetParams) {
            const pObj = targetParams[effectType];
            if (!pObj) continue;
            for (const param in pObj) {
                if (typeof pObj[param] !== 'number') continue;
                this.updateControlUI(effectType, param, pObj[param]);
            }
        }
    }
   
    // Handle EQ presets
    static updateEQPreset(name) {
        this.isBatchUpdating = true;
        try {
        // 1. Reset to Baseline (Flat)
        const defaults = {
            lcFreq: 20,
            lsFreq: 100, lsGain: 0,
            p1Freq: 1000, p1Gain: 0, p1Q: 0.707,
            p2Freq: 500, p2Gain: 0, p2Q: 0.707,
            p3Freq: 1000, p3Gain: 0, p3Q: 0.707,
            p4Freq: 2000, p4Gain: 0, p4Q: 0.707,
            p5Freq: 4000, p5Gain: 0, p5Q: 0.707,
            p6Freq: 8000, p6Gain: 0, p6Q: 0.707,
            hsFreq: 5000, hsGain: 0,
            hcFreq: 20000
        };
        for (const [key, val] of Object.entries(defaults)) {
            this.update('eq', key, val);
        }

        // 2. Apply Preset
        const p = EffectManager.EQ_PRESETS[name];
        if(p) {
            for (const [key, val] of Object.entries(p)) {
                this.update('eq', key, val);
            }
        }
        
        // Save state
        if (this.activeTab === 'input-bus') {
            InputManager.activePresets['eq'] = name;
        } else if (typeof this.activeTab === 'string' && this.activeTab.startsWith('drone-')) {
            const id = parseInt(this.activeTab.split('-')[1]);
            if (DroneSynth.instances[id]) DroneSynth.instances[id].activePresets['eq'] = name;
        } else if (typeof this.activeTab === 'number') {
            // Check if loop exists before assigning
            if (!state.loops[this.activeTab]) return;
            if(!state.loops[this.activeTab].activePresets) state.loops[this.activeTab].activePresets = {};
            state.loops[this.activeTab].activePresets['eq'] = name;
        }
        
        // Force UI select update if triggered programmatically
        const sel = document.getElementById('sel_eq');
        if (sel && sel.value !== name) sel.value = name;
        
        this.drawEQVisualizer();
        } finally {
            this.isBatchUpdating = false;
        }
    }
}
