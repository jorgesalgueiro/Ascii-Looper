// =============================================
// SHARED EFFECT BUSES
// =============================================
// Preset-keyed shared processors for the linear effects that dominate render
// load: reverb, machineReverb and delay. A processor is keyed by effect type
// plus its DSP parameters (and sample rate). Tracks keep independent mix,
// volume, pan, mute and solo by feeding the bus through per-track dry/send
// gains, so the summed wet output is mathematically the same as giving every
// track its own instance. Nonlinear/per-voice effects are never shared.
//
// Only the last enabled effect in a chain may be shared (its wet output then
// lands directly on the master bus). Stems and wet exports suspend sharing so
// each bounce contains the complete effect tail.
class SharedEffectBus {
    static buses = new Map();
    static SHAREABLE = ['reverb', 'machineReverb', 'delay'];
    static suspended = false;

    static isShareable(effectName) {
        return this.SHAREABLE.indexOf(effectName) !== -1;
    }

    static isEnabled() {
        if (this.suspended) return false;
        if (typeof state !== 'undefined' && state) {
            if (state.sharedEffectBuses === false) return false;
            if (!state.audioContext) return false;
        }
        return true;
    }

    static setSuspended(suspended) {
        this.suspended = !!suspended;
    }

    static _number(value, fallback) {
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    }

    // Identifies a bus by the DSP settings that change its output. Per-track
    // mix/volume are excluded: they are applied on each track's dry/send gains.
    static shareKey(effectName, params, context) {
        const p = params || {};
        const ctx = context || (typeof state !== 'undefined' && state ? state.audioContext : null);
        const sampleRate = (ctx && Number(ctx.sampleRate)) || 0;
        const bpmRaw = (typeof state !== 'undefined' && state) ? Number(state.bpm) : 120;
        const bpm = Number.isFinite(bpmRaw) && bpmRaw > 0 ? bpmRaw : 120;

        if (effectName === 'reverb') {
            return [
                'reverb',
                sampleRate,
                p.room || '',
                Math.round(this._number(p.duration, 1.2) * 1000),
                Math.round(this._number(p.decay, 1.8) * 1000),
                Math.round(this._number(p.damp, 20000)),
                Math.round(this._number(p.predelay, 0) * 1000),
            ].join('|');
        }
        if (effectName === 'machineReverb') {
            return [
                'machineReverb',
                sampleRate,
                Math.round(this._number(p.decay, 4) * 1000),
                Math.round(this._number(p.feedback, 0.4) * 1000),
                Math.round(this._number(p.warp, 0.2) * 1000),
                Math.round(this._number(p.lowCut, 100)),
                Math.round(this._number(p.highCut, 8000)),
            ].join('|');
        }
        if (effectName === 'delay') {
            const time = this._number(p.time, 0.375);
            const seconds = p.sync ? time * (60 / Math.max(10, bpm)) : time;
            return [
                'delay',
                sampleRate,
                Math.round(seconds * 1e6),
                Math.round(this._number(p.repetitions, 4) * 1000),
                Math.round(this._number(p.damp, 3000)),
                Math.round(this._number(p.panSpeed, 0) * 1000),
                Math.round(this._number(p.panDepth, 0.8) * 1000),
            ].join('|');
        }
        return null;
    }

    // Per-track dry/wet gains equivalent to the effect's own dry/wet and
    // output volume. Matches the factory wiring:
    // reverb output gain = volume, machineReverb/delay = mix only.
    static gainsFor(effectName, params) {
        const p = params || {};
        const defaults = (typeof effects !== 'undefined' && effects && effects[effectName]) || {};
        const mix = Math.max(0, Math.min(1, this._number(p.mix, this._number(defaults.mix, 0.5))));
        let volume = 1;
        if (effectName === 'reverb') {
            volume = this._number(p.volume, this._number(defaults.volume, 1));
        } else if (p.volume !== undefined) {
            volume = this._number(p.volume, 1);
        }
        return { dry: (1 - mix) * volume, wet: mix * volume };
    }

    // Acquire a shared entry for { effectName, params, context, create, connect,
    // destroy }. `create(input)` must return the normal effect factory result
    // ({ output, nodes, dry, wet }); the bus forces it wet-only. `connect(output)`
    // routes the bus output to the master. Returns a handle, or null when sharing
    // is disabled/unavailable.
    static acquire(options) {
        if (!options || !this.isEnabled() || !this.isShareable(options.effectName)) return null;
        const ctx = options.context || (typeof state !== 'undefined' && state ? state.audioContext : null);
        if (!ctx || typeof options.create !== 'function') return null;
        const key = this.shareKey(options.effectName, options.params, ctx);
        if (!key) return null;

        let entry = this.buses.get(key);
        if (entry && entry.context !== ctx) {
            // Context was recreated; the old nodes cannot be reused.
            if (this.buses.get(key) === entry) this.buses.delete(key);
            try { if (entry.output) entry.output.disconnect(); } catch (e) {}
            try { if (entry.input) entry.input.disconnect(); } catch (e) {}
            if (typeof entry.destroy === 'function') { try { entry.destroy(entry); } catch (e) {} }
            entry = null;
        }

        if (!entry) {
            if (typeof ctx.createGain !== 'function') return null;
            const input = ctx.createGain();
            const built = options.create(input);
            if (!built || !built.output) return null;
            // Wet-only: callers supply their own dry path and per-track gains,
            // so the shared processor must not add a second summed dry signal.
            if (built.dry && built.dry.gain) {
                try { built.dry.gain.value = 0; } catch (e) {}
            }
            if (built.wet && built.wet.gain) {
                try { built.wet.gain.value = 1; } catch (e) {}
            }
            if (built.output.gain) {
                try { built.output.gain.value = 1; } catch (e) {}
            }
            entry = {
                key,
                effectName: options.effectName,
                context: ctx,
                input,
                output: built.output,
                nodes: built.nodes,
                refs: 0,
                destroy: typeof options.destroy === 'function' ? options.destroy : null,
            };
            try {
                if (typeof options.connect === 'function') options.connect(built.output);
                else if (typeof state !== 'undefined' && state && state.masterMixer && built.output.connect) {
                    built.output.connect(state.masterMixer);
                }
            } catch (e) {}
            this.buses.set(key, entry);
        }

        entry.refs += 1;
        return {
            key,
            effectName: options.effectName,
            entry,
            input: entry.input,
            output: entry.output,
        };
    }

    static release(handle) {
        if (!handle) return;
        // A handle must only release its reference once: releasing it twice
        // would decrement whichever bus now owns the same key.
        if (handle.released) return;
        handle.released = true;
        const entry = handle.entry || this.buses.get(handle.key);
        if (!entry) return;
        handle.entry = null;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs > 0) return;
        if (this.buses.get(entry.key) === entry) this.buses.delete(entry.key);
        try { if (entry.output) entry.output.disconnect(); } catch (e) {}
        try { if (entry.input) entry.input.disconnect(); } catch (e) {}
        if (typeof entry.destroy === 'function') {
            try { entry.destroy(entry); } catch (e) {}
        }
    }

    // Drop every bus. Called when the AudioContext is closed/recreated; no
    // handle can be released afterwards because its nodes belong to the old one.
    static reset() {
        const entries = Array.from(this.buses.values());
        this.buses.clear();
        for (const entry of entries) {
            try { if (entry.output) entry.output.disconnect(); } catch (e) {}
            try { if (entry.input) entry.input.disconnect(); } catch (e) {}
            if (typeof entry.destroy === 'function') {
                try { entry.destroy(entry); } catch (e) {}
            }
        }
    }
}
