// =============================================
// MODULE: RENDER BUDGET
// =============================================
// Adaptive voice/quality budget for the shared audio graph. The render thread
// only tells us it is overloaded indirectly: render load drifting towards
// 100 %, or underruns arriving faster than the graph can recover. Acting on a
// single sample would flap, so this controller:
//
//   - escalates only above HIGH, after it has stayed there for HOLD_HIGH_MS,
//   - de-escalates only below LOW, after HOLD_LOW_MS (hysteresis band between),
//   - restores full quality in one step once the load has really gone away,
//   - waits COOLDOWN_MS between escalations so a shedding step can take effect.
//
// Each level maps to a quality scale (1 = full). Consumers apply it to their
// own budgets; for the drone synth that is the per-synth voice cap and the
// global voice budget. Nothing here touches the audio thread: it is fed from
// the stats that already arrive on the main thread.

// Audio-thread deadline monitor for the browser build, where there is no
// render-load figure. It posts a message whenever process() arrives more than
// two quanta late - exactly what an audible dropout is - and RenderBudget
// treats repeated reports like an underrun burst.
(function () {
    if (typeof document === 'undefined' || !document.createElement) return;
    const el = document.createElement('script');
    el.type = 'text/worklet-script';
    el.textContent = `
class RenderMonitorProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.lastT = -1;
        this.lastReport = -1;
    }
    process() {
        const q = 128 / sampleRate;
        if (this.lastT >= 0) {
            const dt = currentTime - this.lastT;
            if (dt > q * 2.5 && (this.lastReport < 0 || currentTime - this.lastReport > 0.25)) {
                this.lastReport = currentTime;
                this.port.postMessage({ type: 'dropout', gapMs: (dt - q) * 1000 });
            }
        }
        this.lastT = currentTime;
        return true;
    }
}
registerProcessor('render-monitor-processor', RenderMonitorProcessor);
`;
    document.head.appendChild(el);
})();

class RenderBudget {
    static HIGH = 0.90;
    static LOW = 0.72;
    static HOLD_HIGH_MS = 2000;
    static HOLD_LOW_MS = 5000;
    static COOLDOWN_MS = 8000;
    // Level 0 keeps everything; later levels halve then quarter the budgets.
    static LEVELS = [1, 0.5, 0.25];

    static level = 0;
    static qualityScale = 1;
    static onLevelChange = null;

    static _aboveSince = null;
    static _belowSince = null;
    static _lastChangeAt = -Infinity;
    static _lastUnderruns = 0;
    static _underrunUntil = -Infinity;
    static _monitor = null;

    static reset() {
        this.level = 0;
        this.qualityScale = 1;
        this._aboveSince = null;
        this._belowSince = null;
        this._lastChangeAt = -Infinity;
        this._lastUnderruns = 0;
        this._underrunUntil = -Infinity;
    }

    static _now(now) {
        if (Number.isFinite(now)) return now;
        if (typeof performance !== 'undefined' && performance.now) return performance.now();
        return Date.now();
    }

    // Underruns are the early warning: a graph can show 64-78 % "render load"
    // and still miss deadlines in bursts. A burst keeps the controller in the
    // above-HIGH state for one hold window even if the load sample looks fine.
    static reportUnderruns(total, now) {
        const t = this._now(now);
        const value = Number(total);
        if (!Number.isFinite(value)) return;
        if (value < this._lastUnderruns) {
            // Counter restarted (bridge reconnect): re-baseline only.
            this._lastUnderruns = value;
            return;
        }
        const delta = value - this._lastUnderruns;
        this._lastUnderruns = value;
        if (delta > 10) this._underrunUntil = t + this.HOLD_HIGH_MS;
    }

    // A missed render deadline (dropout) is pressure even in the browser,
    // where no produced-frames figure exists.
    static reportDropout(gapMs, now) {
        const t = this._now(now);
        this._underrunUntil = t + this.HOLD_HIGH_MS;
    }

    // The native sink's keep-up ratio is NOT a utilization fraction: 1.0 means
    // it produced exactly real time (healthy), and below 1 the output ring is
    // draining. Feeding it to update() raw would read a perfect session as
    // overload, so map it explicitly: only a sustained slip below real time
    // counts as pressure.
    static KEEPUP_ALERT = 0.98;

    static reportKeepUp(ratio, now) {
        if (ratio === null || ratio === undefined) return this.level;
        const value = Number(ratio);
        if (!Number.isFinite(value)) return this.level;
        return this.update(value < this.KEEPUP_ALERT ? this.HIGH : this.LOW, now);
    }

    static attachMonitor(context, sourceNode) {
        if (!context || !sourceNode || typeof AudioWorkletNode === 'undefined') return null;
        this.detachMonitor();
        try {
            const node = new AudioWorkletNode(context, 'render-monitor-processor');
            sourceNode.connect(node);
            const mute = context.createGain();
            mute.gain.value = 0;
            node.connect(mute);
            const target = (typeof AudioEngine !== 'undefined' && AudioEngine.outputNode) || context.destination;
            if (target) mute.connect(target);
            node.port.onmessage = (event) => {
                const message = event && event.data;
                if (message && message.type === 'dropout') this.reportDropout(message.gapMs);
            };
            this._monitor = { node, mute, source: sourceNode };
            return this._monitor;
        } catch (e) {
            return null;
        }
    }

    static detachMonitor() {
        const monitor = this._monitor;
        if (!monitor) return;
        this._monitor = null;
        try { if (monitor.source) monitor.source.disconnect(monitor.node); } catch (e) {}
        try { if (monitor.node) monitor.node.disconnect(); } catch (e) {}
        try { if (monitor.mute) monitor.mute.disconnect(); } catch (e) {}
        try { if (monitor.node && monitor.node.port) monitor.node.port.onmessage = null; } catch (e) {}
    }

    static update(load, now) {
        const t = this._now(now);
        // A missing sample must not read as 0 % load: Number(null) is 0, which
        // would start the restore timer during a stats gap.
        if (load === null || load === undefined) return this.level;
        const value = Number(load);
        if (!Number.isFinite(value)) return this.level;
        const effective = (t < this._underrunUntil) ? Math.max(value, this.HIGH) : value;

        if (effective >= this.HIGH) {
            this._belowSince = null;
            if (this._aboveSince === null) this._aboveSince = t;
        } else if (effective <= this.LOW) {
            this._aboveSince = null;
            if (this._belowSince === null) this._belowSince = t;
        }
        // Between LOW and HIGH nothing starts or resets: a dip into the band
        // must not restart the hold timer (that is the hysteresis).

        if (this.level < this.LEVELS.length - 1 &&
            this._aboveSince !== null &&
            t - this._aboveSince >= this.HOLD_HIGH_MS &&
            t - this._lastChangeAt >= this.COOLDOWN_MS) {
            this._setLevel(this.level + 1, t);
        } else if (this.level > 0 &&
            this._belowSince !== null &&
            t - this._belowSince >= this.HOLD_LOW_MS) {
            // Full quality comes back at once: partial restoration would leave
            // the user stuck at half voices long after the load is gone.
            this._setLevel(0, t);
        }
        return this.level;
    }

    static _setLevel(level, now) {
        const next = Math.max(0, Math.min(this.LEVELS.length - 1, level));
        if (next === this.level) return;
        this.level = next;
        this.qualityScale = this.LEVELS[next];
        this._aboveSince = null;
        this._belowSince = null;
        this._lastChangeAt = now;
        if (typeof this.onLevelChange === 'function') {
            try { this.onLevelChange(next, this.qualityScale); } catch (e) {}
        }
    }
}
