// Licensed under GPL 2.0 (https://www.gnu.org/licenses/old-licenses/gpl-2.0.html)
// Inspired by Freewheeling Looper (https://github.com/free-wheeling/freewheeling)
// Duskverb derived from JSFX duskverb by Joep Vanlier (https://github.com/JoepVanlier/JSFX)

// =============================================
// MODULE 1: CONSTANTS & GLOBALS
// =============================================

const VERSION = "v0.76.24"; // Version aligned with blueprint
let MAX_LOOPS = 10;
const SAMPLER_HOTKEYS = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ç']; // Specific to Sampler Tracks
const AUDIO_FORMATS= {
    LOOP: (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) ? 'audio/webm;codecs=opus' : 'audio/webm',
    MASTER: (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/wav')) ? 'audio/wav' : 'audio/webm;codecs=pcm',
};

// Global application state
const state = {
    // Core Audio
    audioContext: null,
    masterGain: null,
    masterMixer: null, // Node where all audio streams merge *before* masterGain
    
    // Shared preset-keyed effect buses for linear effects (reverb,
    // machineReverb, delay). Per-track mix/pan/volume stay independent.
    sharedEffectBuses: true,

    // Consolidate runs of per-voice effects into a single AudioWorklet
    // ('chain-processor') instead of one native node cluster per effect.
    consolidatedEffectChains: true,

    // --- Master Bus FX ---
    masterEQ: null,
    masterComp: null,
    masterCompGain: null,
    masterSoftClip: null,
    masterFx: {
        eq: {
            lcFreq: 30, lsFreq: 100, lsGain: 2.0,
            p1Freq: 300, p1Gain: -1.5, p1Q: 0.7,
            p2Freq: 500, p2Gain: 0, p2Q: 0.7,
            p3Freq: 1000, p3Gain: 0, p3Q: 0.7,
            p4Freq: 2000, p4Gain: 0, p4Q: 0.707,
            p5Freq: 4000, p5Gain: 0, p5Q: 0.707,
            p6Freq: 8000, p6Gain: 0, p6Q: 0.707,
            hsFreq: 10000, hsGain: 2.5, hcFreq: 20000
        },
        comp: {
            threshold: -12, ratio: 2.0, knee: 10, attack: 0.03, release: 0.25
        }
    },
        
        masterLimiter: null, // Safety limiter at the end of chain

   // --- VU Meters ---
   masterMeter: null,
   masterMeterData: null,
   masterPeak: {},
    masterMixVolume: 1.0,
    undoStack: [], // History stack for restoration
    redoStack: [], // History stack for redo
    
    // Sampler Tracks
    samplers: [],
    
    // Loop Management
    loops: [],
    globalOverdubMode: false, // Global Toggle state
    globalSubstituteMode: false, // Global Substitute state
    globalSusMode: false, // Global Sustain (Momentary) state
    playingSources: {},
    tapePhase: 0, // Global tape phase accumulator
    
    // Loop Recording
    isRecording: false,
    isOverdubbing: false, // To differentiate
    recordingLoopId: -1,
    isFinishingRecording: false, // LOCK: Prevent double-stop race conditions
    recordingStartOffset: 0, // For overdub alignment	
    recordingActualStartTime: 0, // For precision trimming
    loopRecorder: null,
    liveRecordAnalyser: null,
    liveRecordAnalyserData: null,
    loopRecordedChunks: [],
    
    // Master Recording
    masterRecording: false,
    masterRecordingStartTime: 0,
    masterDestination: null, // For Master Mix
    loopDestination: null,   // For Loop recording
    inputDestination: null,  // For Monitored Input
    masterRecorder: null,
    inputRecorder: null,
    masterChunks: [],
    inputChunks: [],
    masterMimeType: '',
    inputMimeType: '',

    // Sync & Timing
    syncEnabled: true,
    syncMode: 'dynamic',          // 'off' | 'static' | 'dynamic'
    dynamicSnapWindow: 0.1,      // seconds — how close to bar start to snap (default 100ms)
    dynamicStartQuantize: true,  // when true, playback starts at recorded time (not quantized)
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    bars: 2,
    autoPlayAfterRecord: true,
    autoRecordNext: false,
    countIn: { visual: false, audio: false }, // New Count-In State
    loopLength: 4.0,
    masterStartTime: 0,
    recordingTimeout: null, // For scheduled stops
    recordingStartTimeout: null, // For scheduled starts

    // Multi-Input Management
    inputs: [], // Array of InputChannel objects
    
    fxMixTime: '2s', // Global FX mixin time
    
    // --- FX PRESETS ---
    fxPresets: typeof DEFAULT_FX_PRESETS !== 'undefined' ? JSON.parse(JSON.stringify(DEFAULT_FX_PRESETS)) : {},

    // Full State Global Presets
    globalPresets: typeof DEFAULT_GLOBAL_PRESETS !== 'undefined' ? JSON.parse(JSON.stringify(DEFAULT_GLOBAL_PRESETS)) : {},

    // Custom Effects Registry
    customEffects: {},

    // Controllers
    gamepadIndex: null,
    lastButtonStates: [],
    soloState: { active: false, loopId: -1, previousStates: {} },
    
    keyMapping: {
        // 20 Loops (0-19), 10 Drones (20-29), 1 Global OD (30), 1 Global SUB (31), 1 Global SUS (32)
        kbd: [
            '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', // Loops 1-10
            null, null, null, null, null, null, null, null, null, null, // Loops 11-20 (Disabled/Unmapped)
            'q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', // Drones 1-10 (Top Row)
            '+', // Global OD (30)
            '-', // Global SUB (31)
            '*'  // Global SUS (32)
        ],
        // Create positions for 33 mappings (null-filled by default for new slots)
        midi: new Array(33).fill(null).map((_, i) => (i < 10 ? 36+i : (i===30 ? 46 : (i===31 ? 47 : (i===32 ? 48 : null))))),

        gamepad: new Array(32).fill(null).map((_, i) => {
            // Preserve original default mappings for 0-9, OD (30) and SUB (31)
            const defaults = {0:2, 1:12, 2:1, 3:15, 4:13, 5:0, 6:14, 7:3, 8:8, 9:9, 30:4, 31:5};
            return defaults[i] !== undefined ? defaults[i] : null;
        })
    },
    listeningForInput: { active: false, type: null, loopId: -1, element: null },

    midiAccess: null,
    midiInputs: [],
    inputPressTimers: {}, // For long press { 'kbd_1': { timer, loopId, longPressFired } }
    inputLatencyMs: 0, // Manual latency correction
    midiCCMap: null, // Will be initialized by KeyMapManager
    midiLearn: { active: false },

    // Metronome State
    metronome: {
        enabled: false,
        volume: 0.5,    
        isPlaying: false
    },
    
    // Tracker State
    tracker: {
        isPlaying: false,
        mode: 'song', // 'song' or 'pattern'
        currentPatternIdx: 0,
        currentRow: 0,
        playlist: [0], // Array of pattern IDs
        playlistIndex: 0,
        patterns: [    // Array of Pattern Objects
             // Pattern 0
            { rows: 16, data: {} }, // data: { "row_col": "ON" }
        ],
        nextRowTime: 0
    },
};


// --- UI & Input Hardening ---
window.addEventListener('wheel', (e) => {
    // Prevent accidental slider/number changes unless Shift is pressed
    if (!e.shiftKey && e.target.tagName === 'INPUT' && (e.target.type === 'range' || e.target.type === 'number')) {
        e.preventDefault();
        e.stopPropagation();
        e.target.blur();
    }
}, { passive: false, capture: true });

// Force uppercase on inputs related to FX chains to parse 'g' as 'G' correctly
window.addEventListener('input', (e) => {
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'text') {
        if (e.target.dataset.type === 'chain' || (e.target.id && e.target.id.toLowerCase().includes('chain'))) {
            const start = e.target.selectionStart;
            const end = e.target.selectionEnd;
            e.target.value = e.target.value.toUpperCase();
            try { e.target.setSelectionRange(start, end); } catch(err){}
        }
    }
}, { capture: true });

document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = `
        h1, h2, h3, h4, legend, .title, .vu-title, [data-i18n] {
            text-shadow: 1px 1px 0px rgba(0,0,0,0.95) !important;
            filter: none !important;
        }
    `;
    document.head.appendChild(style);

    // Populate the native host/device selects when running inside Tauri.
    // In the browser this hides the panel and changes nothing else.
    if (window.NativeAudio) {
        NativeAudio.populateUI().catch((error) => {
            console.warn('Native audio UI unavailable:', error);
        });
    }
});

// Dev-only: automatic start for clean latency measurements without devtools.
// `dev_flags` reads ASCII_LOOPER_AUTOSTART/HW_* from the environment; a normal
// run never sets them. The invoke is retried because Tauri's IPC may not be
// ready in the first DOMContentLoaded tick.
async function tryDevAutostart() {
    window.__autostartRan = 'started';
    for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
            const api = window.__TAURI__;
            if (!api || !api.core || typeof api.core.invoke !== 'function') {
                await new Promise((resolve) => setTimeout(resolve, 250));
                continue;
            }
            const flags = await api.core.invoke('dev_flags');
            window.__autostartRan = flags && flags.autostart ? 'enabled' : 'disabled';
            if (!flags || !flags.autostart) return;

            const output = document.getElementById('nativeOutputSelect');
            const input = document.getElementById('nativeInputSelect');
            const buffer = document.getElementById('nativeBufferSelect');
            const rate = document.getElementById('sampleRateSelect');
            const host = document.getElementById('nativeHostSelect');
            const set = (element, value) => {
                if (element && value !== undefined && value !== null) element.value = value;
            };
            if (flags.host && host && host.value !== flags.host) {
                host.value = flags.host;
                await NativeAudio.loadDevices();
            }
            for (let wait = 0; wait < 60; wait += 1) {
                const buffersReady = !flags.block || (buffer && buffer.options.length > 0);
                if (output && output.options.length > 0 && buffersReady) break;
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
            set(output, flags.output);
            set(input, flags.input === 'none' ? '' : flags.input);
            set(buffer, flags.block);
            set(rate, flags.rate);
            window.__autostartRan = `selected:${output ? output.value : 'none'}`;
            const button = document.getElementById('btn-start');
            if (button) button.click();
            if (flags.report) {
                // Dev-only capability report: WebKitGTK's SAB/AudioWorklet
                // support decides whether the native path can start at all.
                setTimeout(async () => {
                    try {
                        let headers = null;
                        try {
                            headers = await Promise.race([
                                fetch(new URL('index.html', location.href), { cache: 'no-store' })
                                    .then((response) => [...response.headers.entries()]),
                                new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000))
                            ]);
                        } catch (error) {
                            headers = String(error);
                        }
                        const capabilities = {
                            phase: 'after-start',
                            title: document.title,
                            headers,
                            isolated: (typeof crossOriginIsolated !== 'undefined') ? crossOriginIsolated : null,
                            sharedArrayBuffer: typeof SharedArrayBuffer,
                            audioWorklet: typeof AudioWorkletNode,
                            nativeAvailable: window.NativeAudio ? NativeAudio.available : null,
                            blockedReason: window.NativeAudio ? NativeAudio.blockedReason : null,
                            autostart: window.__autostartRan,
                            autostartError: window.__autostartError || null,
                            host: host ? host.value : null,
                            output: output ? output.value : null,
                            outputOptions: output ? [...output.options].map((option) => option.value) : [],
                            buffer: buffer ? buffer.value : null,
                            bufferOptions: buffer ? [...buffer.options].map((option) => option.value) : [],
                            nativeActive: window.NativeAudio ? NativeAudio.active : null,
                            nativeInfo: window.NativeAudio ? NativeAudio.info : null,
                            overlay: document.getElementById('startOverlay')
                                ? document.getElementById('startOverlay').style.display
                                : null,
                            startupError: document.getElementById('startupError')
                                ? document.getElementById('startupError').textContent
                                : null,
                            startupErrorVisible: document.getElementById('startupError')
                                ? document.getElementById('startupError').style.display
                                : null
                        };
                        window.__TAURI__.core.invoke('dev_report', { payload: capabilities });
                    } catch (_) {}
                }, 12000);
            }
            return;
        } catch (error) {
            window.__autostartError = String(error);
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }
}
// Only schedule inside the Tauri page. WebView2 serves
// http://tauri.localhost, while WebKitGTK uses the tauri:// scheme whose
// hostname is just "localhost"; the global is the reliable signal for both.
// The plain browser build and the test harness do not expose it.
if (typeof window !== 'undefined' &&
    ((window.__TAURI__ && window.__TAURI__.core) ||
     (typeof location !== 'undefined' && /tauri/i.test(location.hostname || '')))) {
    setTimeout(tryDevAutostart, 400);
}





// =============================================
// MODULE 8: KEY MAPPING MANAGER
// =============================================

class KeyMapManager {
    
    /**
     * Initializes the key mapping UI and event listeners.
     */
    static initialize() {
        try {
            const storedCC = localStorage.getItem('ascii_looper_midicc');
            state.midiCCMap = storedCC ? JSON.parse(storedCC) : JSON.parse(JSON.stringify(DEFAULT_MIDI_CC_MAP));
        } catch(e) {
            state.midiCCMap = JSON.parse(JSON.stringify(DEFAULT_MIDI_CC_MAP));
        }
        
        try {
            const storedMap = localStorage.getItem('ascii_looper_keymap');
            if (storedMap) {
                const parsedMap = JSON.parse(storedMap);
                
                // Helper to safely merge saved mappings with current defaults
                const mergeArr = (saved, def) => {
                    if (!saved || !Array.isArray(saved)) return def;
                    const res = [...def];
                    for(let i=0; i<saved.length; i++) {
                        if (saved[i] !== undefined) res[i] = saved[i];
                    }
                    return res;
                };

                state.keyMapping = { 
                    kbd: mergeArr(parsedMap.kbd, state.keyMapping.kbd).map(k => typeof k === 'string' ? k.toLowerCase() : k),
                    midi: mergeArr(parsedMap.midi, state.keyMapping.midi),
                    gamepad: mergeArr(parsedMap.gamepad, state.keyMapping.gamepad)
                };
            }
        } catch(e) { Log.debug('InputManager', 'Could not load keymap from localStorage:', e); }

        this.renderLayout();
        this.renderUI();
        this.updateManual();
        this.setupListeners();
    }

    /**
     * Creates the initial HTML structure for the mapping UI.
     */
    static renderLayout() {
        const container = document.getElementById('keyMappingUI');
        if (!container) return;
        
        // Create the tabbed interface structure
        container.innerHTML = `
            <div class="mapping-tabs">
                <button class="tab-btn active" data-tab="kbd">Keyboard</button>
                <button class="tab-btn" data-tab="midi">MIDI</button>
                <button class="tab-btn" data-tab="gamepad">Gamepad</button>
            </div>

            <div id="tab-kbd" class="tab-content active">
                <div class="mapping-scroll-container"><table class="mapping-table" style="width:100%;">${this.generateTableHTML('kbd')}</table></div>
            </div>
            <div id="tab-midi" class="tab-content">
                <div class="mapping-scroll-container"><table class="mapping-table" style="width:100%;">${this.generateTableHTML('midi')}</table></div>
            </div>
            <div id="tab-gamepad" class="tab-content">
                <div class="mapping-scroll-container"><table class="mapping-table" style="width:100%;">${this.generateTableHTML('gamepad')}</table></div>
            </div>

            <div class="mapping-status" id="mapping-status" style="margin-top:10px; min-height:15px;"></div>
            <div style="margin-top:10px; text-align:center;">
                <button id="saveMappingsBtn" style="width:100%;">Save Mappings</button>
            </div>
        `;
    }

    /** Helper to generate table rows for each tab */
    static generateTableHTML(type) {
        let html = '';
        const droneCount = window.DroneSynth ? DroneSynth.instances.length : 0;
        
        // 33 slots: 20 Loops, 10 Drones, 1 Global OD, 1 Global SUB, 1 Global SUS
        for (let i = 0; i < 33; i++) {
            let label;
            let hidden = false;

            if (i < 20) {
                label = `Loop ${i + 1}`; 
                if (i >= MAX_LOOPS) hidden = true; // Hide unallocated loops
            }
            else if (i < 30) {
                const droneHotkey = state.keyMapping.kbd[i] ? state.keyMapping.kbd[i].toUpperCase() : (i - 19);
                label = `Drone ${droneHotkey}`;
                if ((i - 20) >= droneCount) hidden = true; // Hide unallocated drones
            }
            else if (i === 30) label = `<span style="color:#f0f">Global OD</span>`;
            else if (i === 31) label = `<span style="color:#00cccc">Global SUB</span>`;
            else label = `<span style="color:#ff0">Global SUS</span>`;
            
            if (!hidden) {
            html += `
                <tr>
                    <td style="width:70px;" id="map-lbl-${type}-${i}">${label}</td>
                    <td><input type="text" id="map-${type}-${i}" class="map-input" readonly placeholder="Click to set..." aria-labelledby="map-lbl-${type}-${i}"></td>
                </tr>`;
            }
        }
        return html;
    }

    /**
     * Populates the input fields from the state.keyMapping object.
     */
    static renderUI() {
        for (const type of ['kbd', 'midi', 'gamepad']) {
            for (let i = 0; i < 33; i++) {
                const el = document.getElementById(`map-${type}-${i}`);
                if (el) {
                    el.value = state.keyMapping[type][i] != null ? String(state.keyMapping[type][i]) : '';
                }
            }
        }
    }

    /**
     * Sets up all event listeners for the mapping UI.
     */
    static setupListeners() {
        // Tab Buttons
        const tabBtns = document.querySelectorAll('.tab-btn');
        tabBtns.forEach(btn => {
            btn.onclick = (e) => this.switchTab(e.target.dataset.tab);
        });

        // Input Fields (Focus)
        for (const type of ['kbd', 'midi', 'gamepad']) {
            for (let i = 0; i < 33; i++) {
                const el = document.getElementById(`map-${type}-${i}`);
                if (el) {
                    el.onfocus = () => this.handleInputFocus(type, i, el);
                    el.onblur = () => this.handleInputBlur(el);
                }
            }
        }

        // Save Button
        const saveBtn = document.getElementById('saveMappingsBtn');
        if(saveBtn) saveBtn.onclick = () => this.saveMappings();
    }

    /** Switches the visible tab */
    static switchTab(tab) {
        // Hide all contents
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        // Deactivate all buttons
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        
        // Activate selected
        const targetContent = document.getElementById(`tab-${tab}`);
        const targetBtn = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
        
        if (targetContent) targetContent.classList.add('active');
        if (targetBtn) targetBtn.classList.add('active');
    }

    /** Handles when a user clicks on a mapping input */
    static handleInputFocus(type, loopId, element) {
        state.listeningForInput = { active: true, type, loopId, element };
        element.classList.add('listening');
        element.value = '...';
        this.setStatus(`Press key/button for Loop ${loopId + 1}...`);
    }

    /** Handles when a user clicks away from a mapping input */
    static handleInputBlur(element) {
        if (state.listeningForInput.element === element) {
            state.listeningForInput.active = false;
            state.listeningForInput.element = null;
            element.classList.remove('listening');
            this.setStatus('');
            // Restore old value if no new input was received
            if (element.value === '...') {
                const [, type, loopId] = element.id.split('-');
                element.value = state.keyMapping[type][loopId] != null ? String(state.keyMapping[type][loopId]) : '';
            }
        }
    }

    /**
     * Called by global event handlers (keyboard, MIDI, gamepad) when
     * a new input is detected.
     */
     static receiveInput(type, value) {
        if (!state.listeningForInput.active || state.listeningForInput.type !== type) return;

        const { element } = state.listeningForInput;
        element.value = value;
        
        // Force blur to end listening state and save visually
        element.blur();
        this.setStatus(`Mapped: ${value}`);
    }

    /** Saves the new mappings from the UI to the state */
    static saveMappings() {
        const newMappings = { kbd: [], midi: [], gamepad: [] };
        const validationErrors = [];

        for (const type of ['kbd', 'midi', 'gamepad']) {
            const inputs = [];
            for (let i = 0; i < 33; i++) {
                const el = document.getElementById(`map-${type}-${i}`);
                const val = el ? el.value : '';
                inputs.push(val);
            }

            // Check for duplicates within the same type (case-insensitive for keyboard)
            const nonEmpty = inputs.filter(v => v !== '');
            const checkArr = type === 'kbd' ? nonEmpty.map(v => v.toLowerCase()) : nonEmpty;
            const duplicates = checkArr.filter((item, index) => checkArr.indexOf(item) !== index);
            
            if (duplicates.length > 0) {
                validationErrors.push(`Duplicate ${type.toUpperCase()}: ${duplicates.join(', ')}`);
            }

            if (type === 'midi' || type === 'gamepad') {
                // Convert numeric strings to actual numbers or null
                newMappings[type] = inputs.map(v => (v === '' ? null : parseInt(v, 10)));
            } else {
                // Normalize keyboard bindings to lowercase
                newMappings[type] = inputs.map(v => v.toLowerCase());
            }
        }

        if (validationErrors.length > 0) {
            this.setStatus(validationErrors.join(' | '), true);
        } else {
            state.keyMapping = newMappings;
            try { localStorage.setItem('ascii_looper_keymap', JSON.stringify(newMappings)); } catch(e) {}
            this.setStatus('Settings Saved!', false);
            this.updateManual();
            setTimeout(() => this.setStatus(''), 2000);
        }
    }

    /** Sets the status message, optionally as an error */
    static setStatus(message, isError = false) {
        const statusEl = document.getElementById('mapping-status');
        if (statusEl) {
            statusEl.textContent = message;
            statusEl.style.color = isError ? '#f00' : '#0f0';
        }
    }

    /** Updates the User Manual "Global Hotkeys" list based on current bindings */
    static updateManual() {
        const ids = ['manual-hotkeys-list', 'manual-hotkeys-list-es', 'manual-hotkeys-list-pt'];
        const labels = {
            loops: ['Loops 1-10 (Rec/Play/Stop)', 'Loops 1-10 (Rec/Play/Stop)', 'Loops 1-10 (Rec/Play/Stop)'],
            drones: ['Toggle Drones 1-10', 'Activar Drones 1-10', 'Ativar Drones 1-10'],
            od: ['Toggle GLOBAL OVERDUB MODE', 'Modo GLOBAL OVERDUB', 'Modo GLOBAL OVERDUB'],
            sub: ['Toggle GLOBAL SUBSTITUTE MODE', 'Modo GLOBAL SUBSTITUTE', 'Modo GLOBAL SUBSTITUTE'],
            sus: ['Toggle GLOBAL SUS (Sustain) MODE', 'Modo GLOBAL SUS (Sustain)', 'Modo GLOBAL SUS (Sustain)'],
            unmapped: ['Unmapped', 'Sin asignar', 'Sem atribuição']
        };
        const map = state.keyMapping.kbd;

        ids.forEach((id, i) => {
            const list = document.getElementById(id);
            if (!list) return;
            let html = '';

            const g1 = map.slice(0, 10).filter(k => k).map(k => k.toUpperCase()).join('/');
            if (g1) html += `<li><strong>[${g1}]</strong>: ${labels.loops[i]}</li>`;

            const drones = map.slice(20, 30).filter(k => k).map(k => k.toUpperCase()).join('/');
            if (drones) html += `<li><strong>[${drones}]</strong>: ${labels.drones[i]}</li>`;

            const odKey = map[30] ? map[30].toUpperCase() : labels.unmapped[i];
            html += `<li><strong>[${odKey}]</strong>: ${labels.od[i]}</li>`;

            const subKey = map[31] ? map[31].toUpperCase() : labels.unmapped[i];
            html += `<li><strong>[${subKey}]</strong>: ${labels.sub[i]}</li>`;

            const susKey = map[32] ? map[32].toUpperCase() : labels.unmapped[i];
            html += `<li><strong>[${susKey}]</strong>: ${labels.sus[i]}</li>`;

            list.innerHTML = html;
        });
    }
}




// =============================================
// MODULE 9: APPLICATION & INITIALIZATION
// =============================================

class App {

    /**
     * Detects OS and disables incompatible driver buttons.
     */
    static async startApp(subsystem = 'default') {
        const btn = document.getElementById('btn-start');
        if(btn) { btn.disabled = true; btn.textContent = "INITIALIZING..."; }
        const overlay = document.getElementById('startOverlay');
        const errorBox = document.getElementById('startupError');
        const driverSelect = document.getElementById('driverSelection');
        const loadingText = document.getElementById('loadingText');
		const driverInfo = document.getElementById('driverInfo');

        // A previous failed attempt must not leave its message visible if this
        // retry succeeds.
        if (errorBox) {
            errorBox.style.display = 'none';
            errorBox.textContent = '';
        }

        // Init I18n
        const langSelect = document.getElementById('langSelect');
        const lang = langSelect ? langSelect.value : 'en';
        I18n.lang = lang;
        I18n.init();

        try {
            // Check for SoundTouch availability
            if (typeof window.SoundTouch === 'undefined') {
                // Fallback: Verify if we can find soundfont/lib at root if web link failed
                if (window.location.protocol !== 'file:') {
                    try {
                        // Vendored locally (the packaged CSP blocks the CDN).
                        // The version query defeats WebView2's subresource cache
                        // after an application update.
                        const module = await import(`./soundtouch.min.js?v=${encodeURIComponent(VERSION)}`);
                        window.SoundTouch = module.SoundTouch;
                        window.SimpleFilter = module.SimpleFilter;
                    } catch(e) {
                        Log.debug('AudioEngine', 'SoundTouchJS not loaded (bundled file missing). Time-stretch and pitch processing unavailable.');
                        if (driverInfo) {
                            driverInfo.innerHTML += "<br><span style='color:#ff0'>[WARN] Time-stretch and pitch processing unavailable. Sample editing still works.</span>";
                        }
                    }
                } else {
                    Log.debug('AudioEngine', 'Skipping SoundTouch local import due to file:// protocol restrictions.');
                    if (driverInfo) {
                        driverInfo.innerHTML += "<br><span style='color:#ff0'>[WARN] Time-stretch and pitch processing unavailable. Sample editing still works.</span>";
                    }
                }
            }

            // 1. Initialize Engine
            if (state.audioContext) await state.audioContext.close();
            
            const latHint = document.getElementById('latencySelect') ? document.getElementById('latencySelect').value : 'interactive';
            const sRate = Number(document.getElementById('sampleRateSelect')?.value);

            // Native path: start the Rust engine before creating the
            // AudioContext so the context can be created at the device rate.
            // Browser builds skip this entirely.
            let nativeRate = null;
            if (window.NativeAudio) {
                const nativeConfig = NativeAudio.getSelectedConfig();
                if (nativeConfig && nativeConfig.hostId) {
                    if (driverInfo) driverInfo.textContent = `Starting ${nativeConfig.hostId.toUpperCase()} audio engine…`;
                    if (window.DebugManager && DebugManager.enabled) {
                        DebugManager._push('native', `[native] requested: host=${nativeConfig.hostId} out=${nativeConfig.outputDeviceId || '-'} in=${nativeConfig.inputDeviceId || '-'} rate=${nativeConfig.sampleRate || 'auto'} block=${nativeConfig.blockFrames} input=${nativeConfig.inputEnabled}`);
                        DebugManager.snapshot('before native engine start');
                    }
                    try {
                        const info = await NativeAudio.start(nativeConfig);
                        nativeRate = info.sampleRate;
                        if (window.DebugManager && DebugManager.enabled) {
                            DebugManager._nativeInfo = info;
                            DebugManager._push('native', `[native] started: ${DebugManager._nativeInfoLine(info)}`);
                            DebugManager.snapshot('after native engine start');
                        }
                        if (driverInfo) {
                            const actualBlock = info.outputBufferFrames || info.blockFrames;
                            driverInfo.innerHTML =
                                `Native ${info.hostId.toUpperCase()}: ${info.outputDevice} · ${info.sampleRate} Hz · ` +
                                `block ${actualBlock}${info.bufferFallback ? ' (requested size rejected, using backend default)' : ''}` +
                                `<br><span style="color:#888">Input: ${info.inputDevice || 'disabled'} · bridge :${info.bridgePort}</span>`;
                        }
                    } catch (error) {
                        throw new Error(
                            `Native audio start failed: ${error && error.message ? error.message : error}\n\n` +
                            'Select "Browser (Web Audio)" as the host to start without the native engine.'
                        );
                    }
                } else if (NativeAudio.active) {
                    // The user switched back to the browser device: release the
                    // previous native engine before building a new context.
                    await NativeAudio.stop();
                }
            }

            const contextRate = nativeRate || (Number.isFinite(sRate) ? sRate : undefined);
            const audioInitialized = await AudioEngine.initialize({ latencyHint: latHint, sampleRate: contextRate });
            if (!audioInitialized) {
                throw new Error(`Audio Engine failed to initialize.`);
            }

            // Capture user gesture immediately to unlock audio, even if still silent
            // The context can already be running (autoplay flag / native build),
            // in which case the old conditional skipped resume() and left
            // masterStartTime at zero. Always call resume(): it is a no-op when
            // running, but initializes the shared transport clock.
            if (state.audioContext) {
                await AudioEngine.resume();
            }
            // Browser fallback for the adaptive budget: the render monitor
            // reports missed deadlines, which RenderBudget treats as pressure.
            // The native build already feeds real load and underrun stats, so
            // skip the extra node there.
            if (window.RenderBudget && typeof RenderBudget.attachMonitor === 'function' &&
                !(window.NativeAudio && NativeAudio.active)) {
                RenderBudget.attachMonitor(state.audioContext,
                    state.masterSoftClip || state.masterGain || state.masterMixer);
            }
            
            LoopManager.initialize();
            // InputManager must init first to setup Master Bus
            InputManager.initialize();
            EffectManager.initialize();
            MetronomeScheduler.init();
            SampleLab.init();
            TrackerManager.init();
            DroneSynth.init();
            SamplerManager.init();

            // Adaptive budget: under sustained render pressure (native load or
            // underrun bursts) the drone voice caps step down; full quality
            // returns once the load stays low. See Modules/renderBudget.js.
            if (window.RenderBudget) {
                RenderBudget.reset();
                RenderBudget.onLevelChange = (level, scale) => {
                    if (window.DroneSynth && typeof DroneSynth.setQualityScale === 'function') {
                        DroneSynth.setQualityScale(scale);
                    }
                };
                // A fresh context starts at full quality, not at the scale a
                // previous overloaded session left behind.
                if (window.DroneSynth && typeof DroneSynth.setQualityScale === 'function') {
                    DroneSynth.setQualityScale(1);
                }
            }

            MasterMixManager.init();

            let resumeAttempts = 0;
            const maxAttempts = 3;
            
            while (state.audioContext && state.audioContext.state === 'suspended' && resumeAttempts < maxAttempts) {
                try {
                    await state.audioContext.resume();
                    await new Promise(resolve => setTimeout(resolve, 100)); // Small delay for state change
                    
                    if (state.audioContext.state === 'running') break;
                } catch (e) {
                    Log.debug('AudioEngine', `Resume attempt ${resumeAttempts + 1} failed:`, e);
                }
                resumeAttempts++;             
            }

            // The context can flip to running after the last resume() check.
            // Initialize the master origin before any scheduler reads it.
            AudioEngine.ensureMasterClock();

            // Arm debug click detectors if verbose debug is on (no-op otherwise)
            if (window.DebugManager) DebugManager.attachClickDetectors();

            // Final check and user notification
            if (state.audioContext && state.audioContext.state === 'suspended') {
                console.warn('Audio context still suspended after initialization. User may need to interact with the page.');
                // Show a subtle notification to the user. The transport has no
                // `#status` node, so fall back to the project status line that
                // the top bar actually renders.
                const statusEl = document.getElementById('status') || document.getElementById('projectStatus');
                if (statusEl) {
                    const originalText = statusEl.textContent;
                    statusEl.textContent = '⚠️ Click anywhere to enable audio';
                    statusEl.style.color = '#ff0';
                    
                    // Add one-time click handler to resume audio
                    const resumeOnClick = async () => {
                        if (state.audioContext && state.audioContext.state === 'suspended') {
                            await state.audioContext.resume();
                            AudioEngine.ensureMasterClock();
                            statusEl.textContent = originalText;
                            statusEl.style.color = '';
                        }
                        document.removeEventListener('click', resumeOnClick);
                    };
                    document.addEventListener('click', resumeOnClick, { once: true });
                }
            }

            KeyMapManager.initialize();
            this.startGamepadPolling();
            this.setupEventListeners();      
            
            // Fade In Master Volume (Smooth Start)
            if (state.masterGain) {
                // The master mix fader survives restarts and project loads;
                // fading to a hard 1.0 would silently override it.
                const target = Number.isFinite(state.masterMixVolume) ? state.masterMixVolume : 1.0;
                state.masterGain.gain.setValueAtTime(0, state.audioContext.currentTime);
                AudioEngine.scheduledFade(state.masterGain, target, state.audioContext.currentTime, 500);
            }

            // Render UI elements
            UIManager.renderLoops();
            UIManager.updateStatus();
            SyncManager.updateSettings();

			this.startAnimationLoop();

            // Hide overlay and start
            if (overlay) overlay.style.display = 'none';

        } catch (error) {
            Log.error('App', 'Startup Error:', error);
            if (window.NativeAudio && NativeAudio.active) {
                // Await the release so an immediate retry cannot hit a still
                // loaded ASIO driver.
                try { await NativeAudio.stop(); } catch (_) {}
            }
            
            // Show error to user and allow retry
            if (loadingText) loadingText.style.display = 'none';
            if (driverSelect) driverSelect.style.display = 'grid';
            if (driverInfo) driverInfo.style.display = 'block';
            if (errorBox) {
                errorBox.style.display = 'block';
                errorBox.innerHTML = `FAILED to initialize:<br>${error.message}<br><br>Please check browser permissions.`;
            }
            // Allow retry
            if (btn) { btn.disabled = false; btn.textContent = "[ START ASCII LOOPER ]"; }
        }
    }

    /**
     * Stops audio and returns to the initial device setup overlay. Recorded
     * loops, samplers and project state stay in memory; the next START rebuilds
     * the graph on the newly selected host/device.
     */
    static async backToSetup() {
        const overlay = document.getElementById('startOverlay');
        if (!overlay || overlay.style.display !== 'none' || this._returningToSetup) return;

        const hasSession =
            (state.loops || []).some((loop) => loop.audioBuffer) ||
            (state.samplers || []).some((sampler) => sampler.buffer) ||
            state.isRecording || state.masterRecording;
        const message = hasSession
            ? 'Return to the audio setup screen?\n\nAudio stops. Recorded loops and samplers stay in memory and are restored when you press START. A recording in progress is finalized before stopping.'
            : 'Return to the audio setup screen?';
        try {
            if (typeof confirm === 'function' && !confirm(message)) return;
        } catch (_) {
            // No dialog available (tests); proceed.
        }

        this._returningToSetup = true;
        const btn = document.getElementById('btnBackToSetup');
        const btnText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'STOPPING...'; }

        try {
            try { if (window.SampleLab && SampleLab.stopPreview) SampleLab.stopPreview(); } catch (_) {}
            try { if (window.TrackerManager) TrackerManager.stop(); } catch (_) {}
            if (window.MetronomeScheduler && state.metronome && state.metronome.enabled) {
                try { await MetronomeScheduler.toggle(); } catch (_) {}
            }
            try { if (window.DroneSynth) DroneSynth.stopAll(); } catch (_) {}
            if (window.SamplerManager) {
                try {
                    state.samplers.forEach((sampler) => SamplerManager._stopSampler(sampler.id));
                } catch (_) {}
            }
            try { if (window.LoopManager) LoopManager.stopAll(); } catch (_) {}

            // Browser input streams keep the microphone open even after the
            // AudioContext is released. Stop them before teardown; the next
            // START re-acquires the selected device.
            if (window.InputManager) {
                try {
                    (state.inputs || []).forEach((input) => {
                        if (typeof InputManager.stopChannelDetect === 'function') {
                            InputManager.stopChannelDetect(input);
                        }
                        if (input.stream) {
                            try {
                                input.stream.getTracks().forEach((track) => track.stop());
                            } catch (_) {}
                        }
                        input.stream = null;
                        input.source = null;
                    });
                } catch (_) {}
            }

            if (state.masterRecording) {
                try { await App.toggleMasterRecording(); } catch (_) {}
            }
            if (window.LoopManager && state.isRecording) {
                // Finalize the take with the still-open AudioContext; closing it
                // first would make decodeAudioData fail and lose the recording.
                try {
                    await LoopManager.finalizeRecording();
                } catch (_) {}
            }
            if ((state.isRecording || state.isFinishingRecording) && state.loopRecorder) {
                // Timed out or the recorder was already gone: drop the node so
                // the old context can be closed cleanly.
                try {
                    state.loopRecorder.port.postMessage({ command: 'stop' });
                    state.loopRecorder.disconnect();
                } catch (_) {}
                state.loopRecorder = null;
            }
            if (state.recordingTimeout) { clearTimeout(state.recordingTimeout); state.recordingTimeout = null; }
            if (state.recordingStartTimeout) { clearTimeout(state.recordingStartTimeout); state.recordingStartTimeout = null; }
            (state.stemRecorders || []).forEach((recorder) => { try { recorder.stop(); } catch (_) {} });
            state.stemRecorders = [];
            state.isRecording = false;
            state.isOverdubbing = false;
            state.recordingLoopId = -1;
            state.isFinishingRecording = false;
            state.loopRecordedChunks = [];
            state.masterRecording = false;
            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);

            // Drop the idle dynamic pre-roll node before the context closes.
            if (window.LoopManager) {
                try { LoopManager.releaseDynamicPreBuffer(); } catch (_) {}
            }

            if (window.NativeAudio && NativeAudio.active) {
                try { await NativeAudio.stop(); } catch (error) {
                    Log.warn('App', 'Native engine stop failed:', error);
                }
            }
            if (state.audioContext) {
                try { await state.audioContext.close(); } catch (_) {}
            }

            // Drop every node that belonged to the closed context. The module
            // init functions rebuild them on the next START.
            state.audioContext = null;
            if (window.RenderBudget && typeof RenderBudget.detachMonitor === 'function') {
                RenderBudget.detachMonitor();
            }
            if (typeof SharedEffectBus !== 'undefined' && typeof SharedEffectBus.reset === 'function') {
                SharedEffectBus.reset();
                SharedEffectBus.setSuspended(false);
            }
            state.outputNode = null;
            state.masterGain = null;
            state.masterMixer = null;
            state.masterMeter = null;
            state.masterMeterData = null;
            state.masterEQ = null;
            state.masterComp = null;
            state.masterCompGain = null;
            state.masterLimiter = null;
            state.masterSoftClip = null;
            state.masterDestination = null;
            state.loopDestination = null;
            state.inputDestination = null;
            state.nativeKeepAlive = null;
            state.nativeKeepAliveGain = null;
            state.masterStartTime = 0;
            state.playingSources = {};

            if (window.InputManager) {
                InputManager.inputBus = null;
                InputManager.masterGain = null;
                InputManager.recordTap = null;
                InputManager.masterAnalyser = null;
                InputManager.helperGraph = null;
            }

            // Drop any loop graph's shared bus route before the context closes.
            if (typeof SharedEffectBus !== 'undefined' && typeof SharedEffectBus.setSuspended === 'function') SharedEffectBus.setSuspended(false);
            (state.loops || []).forEach((loop) => {
                loop.graph = null;
                loop.state = loop.audioBuffer ? 'stopped' : 'empty';
            });
            (state.samplers || []).forEach((sampler) => {
                sampler.source = null;
                sampler.gain = null;
                sampler.panNode = null;
                sampler.analyser = null;
                sampler.state = sampler.buffer ? 'stopped' : 'empty';
            });

            // Restore the overlay without changing the last selected devices.
            const errorBox = document.getElementById('startupError');
            if (errorBox) { errorBox.style.display = 'none'; errorBox.textContent = ''; }
            const loadingText = document.getElementById('loadingText');
            if (loadingText) loadingText.style.display = 'none';
            const driverSelection = document.getElementById('driverSelection');
            if (driverSelection) driverSelection.style.display = '';
            const driverInfo = document.getElementById('driverInfo');
            if (driverInfo) {
                driverInfo.style.display = 'block';
                driverInfo.textContent = 'Choose the audio host and device, then press START. Loaded loops and samplers are kept.';
            }
            const startBtn = document.getElementById('btn-start');
            if (startBtn) {
                startBtn.disabled = false;
                startBtn.textContent = '[ START ASCII LOOPER ]';
            }

            try {
                UIManager.renderLoops();
                UIManager.updateStatus();
                if (window.MasterMixManager) MasterMixManager.render();
            } catch (_) {}

            overlay.style.display = '';
            if (window.NativeAudio && NativeAudio._updateStatus) NativeAudio._updateStatus();
        } catch (error) {
            Log.error('App', 'Return to setup failed:', error);
        } finally {
            this._returningToSetup = false;
            if (btn) { btn.disabled = false; btn.textContent = btnText; }
        }
    }

    /**
     * Emergency Panic Button.
     * Hard stops all audio, cleans up graphs, and reboots the context.
     * Preserves data (AudioBuffers) to allow saving.
     */
    static async panic() {
        console.warn("!!! PANIC TRIGGERED - REBOOTING AUDIO !!!");
        
        // 1. Hard Cut (Suspend Hardware)
        if (state.audioContext) await state.audioContext.suspend();

        // 2. Force Cleanup (Bypass Fades)
        LoopManager.stopAll();
        state.loops.forEach(l => {
            if (l.graph && typeof l.graph.cleanup === 'function') { l.graph.cleanup(); l.graph = null; }
            else { l.graph = null; }
            // Reset state visually but keep buffer
            l.state = l.audioBuffer ? 'stopped' : 'empty';
        });

        if (window.DroneSynth) DroneSynth.stopAll();
        if (window.TrackerManager) TrackerManager.stop();
        if (state.masterRecording) await App.toggleMasterRecording();

        // Clean up any active loop recording
        if (state.isRecording && state.loopRecorder) {
            try {
                state.loopRecorder.port.postMessage({ command: 'stop' });
                state.loopRecorder.disconnect();
            } catch(e) {}
            state.loopRecorder = null;
        }
        if (state.recordingTimeout) { clearTimeout(state.recordingTimeout); state.recordingTimeout = null; }
        if (state.recordingStartTimeout) { clearTimeout(state.recordingStartTimeout); state.recordingStartTimeout = null; }
        // Clear long-press timers so they don't fire after the reset and corrupt loop state
        if (state.inputPressTimers) {
            Object.values(state.inputPressTimers).forEach(p => { try { clearTimeout(p.timer); } catch(_) {} });
            state.inputPressTimers = {};
        }
        state.recordingLoopId = -1;
        state.isFinishingRecording = false;
        state.loopRecordedChunks = [];

        // Force state reset
        state.isRecording = false;
        state.isOverdubbing = false;
        state.masterRecording = false;
            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);
        if (typeof SharedEffectBus !== 'undefined' && typeof SharedEffectBus.setSuspended === 'function') SharedEffectBus.setSuspended(false);
        (state.stemRecorders || []).forEach(r => { try { r.stop(); } catch(e) {} });
        state.stemRecorders = [];
        if (window.LoopManager) {
            try { LoopManager.releaseDynamicPreBuffer(); } catch (_) {}
        }

        // 3. Soft Reboot (Resume Hardware)
        if (state.panicTimeout) clearTimeout(state.panicTimeout);
        state.panicTimeout = setTimeout(async () => {
            state.panicTimeout = null;
            try {
                if (state.audioContext) await state.audioContext.resume();
                if (window.LoopManager) LoopManager.ensureDynamicPreBuffer();
                UIManager.renderLoops();
                UIManager.updateStatus();
            } catch (e) {
                Log.error('App', 'Panic recovery failed:', e);
            }
        }, 100);
    }

    /**
     * Requests MIDI access and sets up listeners.
     */
    static async requestMIDIAccess() {
        const midiStatus = document.getElementById('midiStatus');
        // Handle cases where startApp fails or user denies
        if (!midiStatus) {
            Log.debug('MIDI', 'requestMIDIAccess called, but midiStatus element not found.');
            return;
        }
        try {
            if (!navigator.requestMIDIAccess) {
                midiStatus.textContent = window.NativeAudio && NativeAudio.isNative
                    ? "Web MIDI unavailable — using native MIDI bridge"
                    : "Web MIDI not supported";
                if (window.NativeAudio) NativeAudio.initMidiFallback();
                return;
            }
            
            state.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
            this.bindMIDIInputs();
            // A device that appears later (hot-plug, late wake-up, USB drop) arrives as a
            // brand new MIDIInput object, so the handlers bound above cannot follow it.
            state.midiAccess.onstatechange = () => this.bindMIDIInputs();
            
        } catch (error) {
            console.warn("MIDI access denied:", error);
            midiStatus.textContent = 'MIDI access denied';
            if (window.NativeAudio) NativeAudio.initMidiFallback();
            // Do not re-throw, allow app to continue without MIDI
        }
    }

    /**
     * Attaches the message handler to every input the access object reports and
     * refreshes the status line. Safe to call repeatedly: onmidimessage is a
     * property, so rebinding a device that is already live cannot double-trigger it.
     */
    static bindMIDIInputs() {
        state.midiInputs = [];
        state.midiAccess.inputs.forEach(input => {
            state.midiInputs.push(input);
            input.onmidimessage = this.handleMIDIMessage.bind(this);
        });

        const midiStatus = document.getElementById('midiStatus');
        if (!midiStatus) return;
        // Chrome leaves an unplugged device in the map, just closed.
        const live = state.midiInputs.filter(input =>
            !input.connection || input.connection === 'open' || input.connection === 'connected');
        midiStatus.textContent = live.length > 0
            ? `Connected: ${live[live.length - 1].name}`
            : 'No MIDI devices found';
    }

    /**
     * Handles incoming MIDI messages.
     */
    static handleMIDIMessage(message) {
        // Prevent input before app start to avoid "Mic not available" errors
        const overlay = document.getElementById('startOverlay');
        if (overlay && overlay.style.display !== 'none') return;

        const [cmd, data1, data2] = message.data;

        // --- Handle MIDI Transport (Real-Time) ---
        if (cmd === 250 || cmd === 251) { // Start or Continue
            if (window.TrackerManager && !state.tracker.isPlaying) {
                TrackerManager.togglePlay();
            }
            return;
        } else if (cmd === 252) { // Stop
            LoopManager.stopAll();
            return;
        }

        // Check for mapping input first
        if (state.listeningForInput.active && state.listeningForInput.type === 'midi' && data2 > 0) {
            KeyMapManager.receiveInput('midi', data1);
            return; // Stop further processing
        }

        const cmdType = cmd & 0xF0;

        // --- Handle Note On ---
        if (cmdType === 144 && data2 > 0) { // Note On (144)
            const note = data1;
            const loopId = state.keyMapping.midi.indexOf(note);
            if (loopId === 30) {
                App.toggleGlobalOverdub();
            } else if (loopId === 31) {
                App.toggleGlobalSubstitute();
            } else if (loopId === 32) {
                App.toggleGlobalSus();
            } else if (loopId !== -1) {
                App.handleInputPress(loopId, 'midi_' + note);
            } else {
                // Pass unmapped notes to Synth
                if (DroneSynth && DroneSynth.handleMidi) DroneSynth.handleMidi(cmd, data1, data2);
            }
        } 
        // --- Handle Note Off ---
        else if (cmdType === 128 || (cmdType === 144 && data2 === 0)) { // Note Off (128 or 144 w/ vel 0)
            const note = data1;
            const loopId = state.keyMapping.midi.indexOf(note);
            if (loopId !== -1) {
                App.handleInputRelease(loopId, 'midi_' + note);
            } else {
                if (DroneSynth && DroneSynth.handleMidi) DroneSynth.handleMidi(cmd, data1, data2);
            }
        }
        // --- Handle Pitch Bend ---
        else if (cmdType === 224) { // Pitch Bend (224, 0xE0)
            const pitchBend = (data2 << 7) | data1; // 0 to 16383, center is 8192
            const normalizedBend = (pitchBend - 8192) / 8192; // -1.0 to 1.0
            if (DroneSynth && DroneSynth.handlePitchBend) DroneSynth.handlePitchBend(normalizedBend);
        }
        // --- Handle Program Change (Pattern Switching) ---
        else if (cmdType === 192) { // Program Change (192, or 0xC0)
            const patternIdx = data1; // 0-127
            if (window.TrackerManager && TrackerManager.selectPattern) {
                TrackerManager.selectPattern(patternIdx);
            }
        }
        // --- Handle Control Change (CC) ---
        else if (cmdType === 176) { // Control Change (176, or 0xB0)
            const ccNumber = data1;
            const ccValue = data2; // MIDI value 0-127
            
            if (state.midiLearn && state.midiLearn.active) {
                if (state.midiLearn.cancelTimeout) clearTimeout(state.midiLearn.cancelTimeout);
                state.midiCCMap[ccNumber] = {
                    type: state.midiLearn.type,
                    e: state.midiLearn.e,
                    p: state.midiLearn.p,
                    id: state.midiLearn.id,
                    min: state.midiLearn.min,
                    max: state.midiLearn.max
                };
                try { localStorage.setItem('ascii_looper_midicc', JSON.stringify(state.midiCCMap)); } catch(e){}
                
                if (state.midiLearn.element) state.midiLearn.element.style.outline = '';
                if (state.midiLearn.restoreLabel) state.midiLearn.restoreLabel();
                state.midiLearn.active = false;
                KeyMapManager.setStatus(`Learned CC ${ccNumber}!`);
                setTimeout(() => KeyMapManager.setStatus(''), 2000);
                return;
            }

            // Handle All Notes Off (CC 120 or 123)
            if ((data1 === 120 || data1 === 123) && window.DroneSynth) {
                DroneSynth.stopAll();
            }

            if (ccNumber === 1 && DroneSynth && DroneSynth.handleModWheel) {
                DroneSynth.handleModWheel(ccValue / 127.0);
            }
            
            const mapping = state.midiCCMap[ccNumber];
            
            if (mapping) {
                const normalizedValue = (ccValue / 127) * (mapping.max - mapping.min) + mapping.min;
                if (mapping.type === 'effect') EffectManager.update(mapping.e, mapping.p, normalizedValue);
                else if (mapping.type === 'loop_vol') UIManager.setLoopVolume(mapping.id, normalizedValue);
                else if (mapping.type === 'loop_pan') UIManager.setLoopPan(mapping.id, normalizedValue);
                else if (mapping.type === 'drone_param') DroneSynth.setParam(mapping.id, mapping.p, normalizedValue);
                else if (mapping.type === 'in_vol') InputManager.setVolume(mapping.id, normalizedValue);
                else if (mapping.type === 'master_vol') InputManager.setMasterVolume(normalizedValue);
                else if (mapping.type === 'master_eq') AudioEngine.updateMasterEQ(mapping.p, normalizedValue);
                else if (mapping.type === 'master_comp') AudioEngine.updateMasterComp(mapping.p, normalizedValue);
            }
        }
    }

    /**
     * Starts the gamepad polling loop.
     */
    static startGamepadPolling() {
        if (this._gamepadPollingRunning) return;
        this._gamepadPollingRunning = true;
        const gamepadStatus = document.getElementById('gamepadStatus');

        // Check for API support
        if (!navigator.getGamepads) {
            Log.debug('Gamepad', 'Gamepad API not supported');
            return;
        }

        const pollGamepads = () => {
            try {
                const gamepads = navigator.getGamepads();
                let gamepadFound = false;

                for (let i = 0; i < gamepads.length; i++) {
                    if (gamepads[i]) {
                        const gamepad = gamepads[i];
                        
                        // Safety: Validate gamepad object integrity
                        if (!gamepad || !gamepad.buttons || !Array.isArray(gamepad.buttons)) continue;

                        gamepadFound = true;
                        
                        if (state.gamepadIndex === null) {
                            state.gamepadIndex = i;
                            const buttonCount = gamepads[i].buttons ? gamepads[i].buttons.length : 0;
                            state.lastButtonStates = new Array(buttonCount).fill(false);
                        }

                        if (i === state.gamepadIndex) {
                            // Prevent input before app start
                            const overlay = document.getElementById('startOverlay');
                            if (overlay && overlay.style.display !== 'none') continue;

                            const name = gamepad.id.length > 30 ? gamepad.id.substring(0, 30) + '...' : gamepad.id;
                            if (gamepadStatus) {
                                gamepadStatus.textContent = `Connected: ${name}`;
                            }

                            // Ensure button states array matches current gamepad
                            if (state.lastButtonStates.length !== gamepad.buttons.length) {
                                state.lastButtonStates = new Array(gamepad.buttons.length).fill(false);
                            }

                            gamepad.buttons.forEach((button, index) => {
                                if (!button) return; // Safety check
                                const isPressed = button.pressed || button.value > 0.5;
                                if (isPressed && !state.lastButtonStates[index]) {
                                    // Check for mapping input
                                    if (state.listeningForInput.active && state.listeningForInput.type === 'gamepad') {
                                        KeyMapManager.receiveInput('gamepad', index);
                                    } else {
                                        // Handle Input Press
                                        const loopId = state.keyMapping.gamepad.indexOf(index);
                                        if (loopId === 30) {
                                            App.toggleGlobalOverdub();
                                        } else if (loopId === 31) {
                                            App.toggleGlobalSubstitute();
                                        } else if (loopId === 32) {
                                            App.toggleGlobalSus();
                                        }
                                        else if (loopId !== -1) {
                                            App.handleInputPress(loopId, 'gamepad_' + index);
                                        }
                                    }
                                }
                                // --- Handle Button Release ---
                                if (!isPressed && state.lastButtonStates[index]) {
                                    const loopId = state.keyMapping.gamepad.indexOf(index);
                                    if (loopId !== -1) {
                                        App.handleInputRelease(loopId, 'gamepad_' + index);
                                    }
                                }
                                state.lastButtonStates[index] = isPressed;
                            });
                        }
                    }
                }

                    if (!gamepadFound && state.gamepadIndex !== null) {
                        state.gamepadIndex = null;
                        state.lastButtonStates = [];
                        if (gamepadStatus) {
                            gamepadStatus.textContent = 'Disconnected';
                        }
                    } else if (gamepadFound && state.gamepadIndex !== null && !gamepads[state.gamepadIndex]) {
                        // A sleeping pad leaves a hole in its slot: drop the latch so the
                        // next frame picks up a pad that is actually reporting.
                        state.gamepadIndex = null;
                        state.lastButtonStates = [];
                    }
            } catch(e) {
                console.error("Gamepad poll error", e);
            }
            if (this._gamepadPollingRunning) {
                requestAnimationFrame(pollGamepads);
            } else {
                this._gamepadPollingRunning = false;
            }
        };
        pollGamepads();
    }

    /**
     * Stops the gamepad polling loop.
     */
    static stopGamepadPolling() {
        this._gamepadPollingRunning = false;
    }

    /**
     * Attaches all primary event listeners to UI elements.
     */
    static setupEventListeners() {
        if (this._listenersAttached) return; // Prevent duplicate listeners on re-init
        this._listenersAttached = true;
        
        // Keyboard
        document.addEventListener('keydown', this.handleKeyboardPress.bind(this));
        document.addEventListener('keyup', this.handleKeyboardRelease.bind(this));
        this.setupTouchSafety();

        // --- Buttons (Safe binding) ---
        const bindClick = (sel, fn) => { 
            document.querySelectorAll(sel).forEach(el => {
                el.removeAttribute('onclick');
                el.addEventListener('click', fn);
            });
        };
        bindClick('[onclick*="stopAll"]', () => LoopManager.stopAll());
        bindClick('[onclick*="clearAll"]', () => LoopManager.clearAll());
        bindClick('[onclick*="saveProject"]', (event) => ProjectManager.save(!!(event && event.shiftKey)));
        const saveProjectBtn = document.getElementById('btnSaveProj');
        if (saveProjectBtn) saveProjectBtn.title = 'Save project (Shift-click: Save As)';
        bindClick('[onclick*="toggleMasterRecording"]', () => App.toggleMasterRecording());
        bindClick('[onclick*="exportAllTracks"]', () => ProjectManager.exportAllTracks());
        bindClick('[onclick*="panic"]', () => App.panic());
        bindClick('[onclick*="globalUndo"]', () => {
            if (state.undoStack.length > 0) {
                 const loopId = state.undoStack[state.undoStack.length - 1];
                 if (state.loops[loopId]) state.loops[loopId].undo();
                 else state.undoStack.pop();
            }
        });
        bindClick('[onclick*="globalRedo"]', () => {
            if (state.redoStack.length > 0) {
                 const loopId = state.redoStack[state.redoStack.length - 1];
                 if (state.loops[loopId]) state.loops[loopId].redo();
                 else state.redoStack.pop();
            }
        });

        const loadBtn = document.getElementById('loadFile');
        if(loadBtn) loadBtn.addEventListener('change', (e) => ProjectManager.load(e));
        
        // --- Inputs / Checkboxes (Safe Helpers) ---
        // Handled by InputManager
        
        // --- Sync ---
        const syncControls = ['syncLoops', 'bpmInput', 'timeSigNum', 'timeSigDen', 'numBars', 'autoPlayAfterRecord', 'autoRecordNext', 'countInVisual', 'countInAudio'];
        syncControls.forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => SyncManager.updateSettings());
                el.addEventListener('input', () => SyncManager.updateSettings());
            }
        });
        
        // --- Effect Sliders & Controls (Safe Helpers) ---
        const metroVol = document.getElementById('metronomeVol');
        if (metroVol) metroVol.addEventListener('input', (e) => MetronomeScheduler.updateVolume(e.target.value));

        // Helper to safely attach input listeners
        const setup = (elId, param, effectType) => {
            const el = document.getElementById(elId);
            if (!el) return; // Skip if element missing
            el.addEventListener('input', (ev) => EffectManager.update(effectType, param, parseFloat(ev.target.value)));
        };
        
        // Helper to safely attach change listeners (Selects)
        const setupSelect = (elId, param, effectType) => {
            const el = document.getElementById(elId);
            if (!el) return; // Skip if element missing
            el.addEventListener('change', (ev) => EffectManager.update(effectType, param, ev.target.value));
        };
        
        // EQ
        setup('eqLcFreq', 'lcFreq', 'eq');
        setup('eqLsFreq', 'lsFreq', 'eq'); 
        setup('eqLsGain', 'lsGain', 'eq');
        for(let i=1; i<=6; i++) {
            setup(`eqP${i}Freq`, `p${i}Freq`, 'eq');
            setup(`eqP${i}Gain`, `p${i}Gain`, 'eq');
            setup(`eqP${i}Q`, `p${i}Q`, 'eq');
        }
        setup('eqHsFreq', 'hsFreq', 'eq');
        setup('eqHsGain', 'hsGain', 'eq');
        setup('eqHcFreq', 'hcFreq', 'eq');
        
        
        // --- Signal Chain ---
        const sigChain = document.getElementById('effectSignalChain');
        if (sigChain) sigChain.addEventListener('change', (ev) => EffectManager.setGlobalSignalChain(ev.target.value));
       
        // --- Mic FX Toggles ---
        // Handled by InputManager.renderUI()
    }

    /**
     * Toggles the global Overdub Mode state.
     */
    static toggleGlobalOverdub() {
        state.globalOverdubMode = !state.globalOverdubMode;
        if (state.globalOverdubMode) { state.globalSubstituteMode = false; }
        App.updateModeIndicators();
        UIManager.updateStatus();
    }

    /**
     * Toggles the global Substitute Mode state.
     */
    static toggleGlobalSubstitute() {
        state.globalSubstituteMode = !state.globalSubstituteMode;
        if (state.globalSubstituteMode) { state.globalOverdubMode = false; }
        App.updateModeIndicators();
        UIManager.updateStatus();
    }

    static toggleGlobalSus() {
        state.globalSusMode = !state.globalSusMode;
        App.updateModeIndicators();
        UIManager.updateStatus();
    }

    static updateModeIndicators() {
        const odInd = document.getElementById('odModeIndicator');
        const subInd = document.getElementById('subModeIndicator');
        const susInd = document.getElementById('susModeIndicator');
        if(odInd) odInd.style.display = state.globalOverdubMode ? 'inline' : 'none';
        if(subInd) subInd.style.display = state.globalSubstituteMode ? 'inline' : 'none';
        if(susInd) susInd.style.display = state.globalSusMode ? 'inline' : 'none';
    }

    /* Helper to prevent context menus on long-press for the loops */
    static setupTouchSafety() {
        document.addEventListener('contextmenu', function(event) {
            const target = event.target;
            if (target.matches('input[type="text"], textarea')) {
                return; // Allow native context menu for text fields
            }
            event.preventDefault(); // Disable for everything else
            
            // MIDI Learn Logic for Sliders
            if (target.tagName === 'INPUT' && target.type === 'range') {
                const oninput = target.getAttribute('oninput');
                if (!oninput) return;

                // Cancel existing learn if any
                if (state.midiLearn && state.midiLearn.active) {
                    if (state.midiLearn.cancelTimeout) clearTimeout(state.midiLearn.cancelTimeout);
                    if (state.midiLearn.element) state.midiLearn.element.style.outline = '';
                    if (state.midiLearn.restoreLabel) state.midiLearn.restoreLabel();
                    state.midiLearn.active = false;
                }

                let mappingInfo = null;
                let m;
                if ((m = oninput.match(/EffectManager\.update\('([^']+)',\s*'([^']+)'/))) mappingInfo = { type: 'effect', e: m[1], p: m[2] };
                else if ((m = oninput.match(/UIManager\.setLoopVolume\((\d+)/))) mappingInfo = { type: 'loop_vol', id: parseInt(m[1]) };
                else if ((m = oninput.match(/UIManager\.setLoopPan\((\d+)/))) mappingInfo = { type: 'loop_pan', id: parseInt(m[1]) };
                else if ((m = oninput.match(/DroneSynth\.setParam\((\d+),\s*'([^']+)'/))) mappingInfo = { type: 'drone_param', id: parseInt(m[1]), p: m[2] };
                else if ((m = oninput.match(/InputManager\.setVolume\((\d+)/))) mappingInfo = { type: 'in_vol', id: parseInt(m[1]) };
                else if ((m = oninput.match(/InputManager\.setMasterVolume\(/))) mappingInfo = { type: 'master_vol' };
                else if ((m = oninput.match(/AudioEngine\.updateMasterEQ\('([^']+)'/))) mappingInfo = { type: 'master_eq', p: m[1] };
                else if ((m = oninput.match(/AudioEngine\.updateMasterComp\('([^']+)'/))) mappingInfo = { type: 'master_comp', p: m[1] };

                if (mappingInfo) {
                    mappingInfo.min = parseFloat(target.min) || 0;
                    mappingInfo.max = parseFloat(target.max) || 1;
                    mappingInfo.element = target;
                    
                    // Cancel any previous learn timeout before overwriting
                    if (state.midiLearn && state.midiLearn.cancelTimeout) clearTimeout(state.midiLearn.cancelTimeout);
                    state.midiLearn = { active: true, ...mappingInfo };
                    target.style.outline = '2px solid #f0f';
                    KeyMapManager.setStatus('Waiting for MIDI CC...');

                    // Auto-cancel after 10 seconds to prevent the UI getting stuck
                    // in learn mode if the user right-clicked accidentally.
                    if (state.midiLearn.cancelTimeout) clearTimeout(state.midiLearn.cancelTimeout);
                    state.midiLearn.cancelTimeout = setTimeout(() => {
                        if (state.midiLearn && state.midiLearn.active) {
                            if (state.midiLearn.element) state.midiLearn.element.style.outline = '';
                            if (state.midiLearn.restoreLabel) state.midiLearn.restoreLabel();
                            state.midiLearn.active = false;
                            KeyMapManager.setStatus('MIDI Learn timed out');
                            setTimeout(() => KeyMapManager.setStatus(''), 2000);
                        }
                    }, 10000);
                    
                    const label = target.previousElementSibling;
                    if (label && label.tagName === 'LABEL') {
                        const origText = label.innerHTML;
                        label.innerHTML = `<span class="blink-text" style="color:#f0f;">LEARNING CC...</span>`;
                        state.midiLearn.restoreLabel = () => { label.innerHTML = origText; };
                    }
                }
            }
        }, false);
    }

    /**
     * Handles global keyboard shortcuts.
     */
	static handleKeyboardPress(event) {
        // Prevent input before app start to avoid "Mic not available" errors
        const overlay = document.getElementById('startOverlay');
        if (overlay && overlay.style.display !== 'none') return;
        if (state.listeningForInput.active && state.listeningForInput.type === 'kbd') {
             KeyMapManager.receiveInput('kbd', event.key.toLowerCase());
             event.preventDefault();
             return;
         }
        
        // Cancel MIDI Learn safely -- must run before the text-field guard so Escape
        // always works even when a text input has focus.
        if (event.code === 'Escape' && state.midiLearn && state.midiLearn.active) {
            if (state.midiLearn.cancelTimeout) clearTimeout(state.midiLearn.cancelTimeout);
            if (state.midiLearn.element) state.midiLearn.element.style.outline = '';
            if (state.midiLearn.restoreLabel) state.midiLearn.restoreLabel();
            state.midiLearn.active = false;
            KeyMapManager.setStatus('MIDI Learn Cancelled');
            setTimeout(() => KeyMapManager.setStatus(''), 2000);
            return;
        }

        // Allow global hotkeys on sliders/checkboxes, block only on text editing
        const tag = event.target.tagName.toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (tag === 'INPUT' && !['CHECKBOX', 'RADIO', 'RANGE', 'BUTTON', 'FILE', 'SUBMIT', 'RESET'].includes(event.target.type.toUpperCase())) return;
        
        // --- Sampler Tracks Hotkeys ---
        // Ctrl/Cmd/Alt combos belong to the browser (Ctrl+S saves the page, Alt+D focuses
        // the address bar), and OS key repeat would machine-gun togglePlay, so neither may
        // fire a pad. A bare repeat is still swallowed here: letting it fall through would
        // hand 'h' to the half-speed fallback on every echo of one held key.
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            const samplerIdx = SAMPLER_HOTKEYS.indexOf(event.key.toLowerCase());
            if (samplerIdx !== -1) {
                event.preventDefault();
                if (!event.repeat) SamplerManager.pad(samplerIdx);
                return;
            }
        }

        // Calc ID early to check for remapping conflicts
        const loopId = state.keyMapping.kbd.indexOf(event.key.toLowerCase());

        // --- GLOBAL: UNDO/REDO (Ctrl+Z / Ctrl+Shift+Z) ---
        // Must run before the generic modifier-key passthrough below.
        if (event.code === 'KeyZ' && (event.ctrlKey || event.metaKey)) {
             event.preventDefault();
             if (event.shiftKey) {
                 if (state.redoStack.length > 0) {
                     const redoId = state.redoStack[state.redoStack.length - 1];
                     if (state.loops[redoId]) state.loops[redoId].redo();
                 }
             } else {
                 if (state.undoStack.length > 0) {
                     const undoId = state.undoStack[state.undoStack.length - 1];
                     if (state.loops[undoId]) state.loops[undoId].undo();
                 }
             }
             return;
        }

        // Allow browser shortcuts (Ctrl+R, Ctrl+S, etc) to pass through
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        // Ignore OS key auto-repeat before the global hotkeys below: holding R
        // used to toggle master recording over and over.
        if (event.repeat) return;

        // --- GLOBAL HOTKEY: SPACEBAR (STOP ALL) ---
        // Only trigger Panic if Space is NOT mapped to a loop/drone
        if (event.code === 'Space' && loopId === -1) {
            event.preventDefault(); // Prevent scrolling
            LoopManager.stopAll();
            return;
        }

        // --- GLOBAL: RECORD (R) ---
        // Only trigger Master Rec if 'r' is NOT mapped to a loop/drone
        if (event.code === 'KeyR' && loopId === -1) {
            event.preventDefault();
            App.toggleMasterRecording();
            return;
        }

        // --- GLOBAL: UI ADVERTISED HOTKEYS (Fallback if unmapped) ---
        if (event.code === 'KeyS' && loopId === -1) { event.preventDefault(); ProjectManager.save(); return; }
        if (event.code === 'KeyL' && loopId === -1) { event.preventDefault(); const loadBtn = document.getElementById('loadFile'); if (loadBtn) loadBtn.click(); return; }
        if (event.code === 'KeyX' && loopId === -1) { event.preventDefault(); LoopManager.clearAll(); return; }
        if (event.code === 'KeyN' && loopId === -1) { event.preventDefault(); MetronomeScheduler.toggle(); return; }
        if (event.code === 'KeyM' && loopId === -1) { event.preventDefault(); App.toggleMasterRecording(); return; }
        if (event.code === 'KeyH' && loopId === -1) {
            event.preventDefault();
            if (typeof EffectManager.activeTab === 'number' && state.loops[EffectManager.activeTab]) {
                state.loops[EffectManager.activeTab].toggleHalfSpeed();
            }
            return;
        }
        if ((event.key === '/' || event.code === 'NumpadDivide') && loopId === -1) {
            event.preventDefault();
            if (typeof EffectManager.activeTab === 'number' && state.loops[EffectManager.activeTab]) {
                state.loops[EffectManager.activeTab].retrigger();
            }
            return;
        }
        if (event.key === '\\' && loopId === -1) {
            event.preventDefault();
            if (typeof EffectManager.activeTab === 'number' && state.loops[EffectManager.activeTab]) {
                state.loops[EffectManager.activeTab].multiply();
            }
            return;
        }

        if (event.repeat) return; // Ignore key repeats

        if (event.repeat) return; // Ignore key repeats

        // Handle Shift+Number for loops 11-20 (Indices 10-19) only if unmapped
        if (loopId === -1 && event.shiftKey && event.code.startsWith('Digit')) {
             let idx = parseInt(event.code.replace('Digit', ''));
             const charKey = idx; // Store original digit for ID construction
             if (idx === 0) idx = 9; else idx -= 1; // 1->0 ... 0->9
             idx += 10; // Shift to 10-19 range
             if (state.loops[idx]) {
                 App.handleInputPress(idx, 'kbd_Shift+' + charKey);
                 return; // Prevent double-trigger if mapped elsewhere
             }
        }
        
        if (loopId === 30) {
             App.toggleGlobalOverdub();
        } else if (loopId === 31) {
             App.toggleGlobalSubstitute();
        } else if (loopId === 32) {
             App.toggleGlobalSus();
        } else if (loopId !== -1) {
            App.handleInputPress(loopId, App.keyboardPressId(event));
        }
    }

    /**
     * Handles keyboard key release for long-press logic.
     */
    static handleKeyboardRelease(event) {
        const overlay = document.getElementById('startOverlay');
        if (overlay && overlay.style.display !== 'none') return;
        const tag = event.target.tagName.toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (tag === 'INPUT' && !['CHECKBOX', 'RADIO', 'RANGE', 'BUTTON', 'FILE', 'SUBMIT', 'RESET'].includes(event.target.type.toUpperCase())) return;

        const sourceKey = App.keyboardPressId(event);
        const pressData = state.inputPressTimers[sourceKey];
        if (pressData) {
            App.handleInputRelease(pressData.loopId, sourceKey);
        }

        // Extended: end the Shift+Digit presses (loops 11-20). Neither shiftKey nor the
        // digit mapping may gate it: shift is often up before the digit is released, and a
        // leaked press would let its long-press timer clear or stop the loop.
        if (event.code.startsWith('Digit')) {
            const idx = parseInt(event.code.replace('Digit', ''));
            // Map Digit to Loop ID 10-19
            let loopIdx = idx;
            if (loopIdx === 0) loopIdx = 9; else loopIdx -= 1;
            loopIdx += 10;
            App.handleInputRelease(loopIdx, 'kbd_Shift+' + idx);
        }
    }

    /**
     * Identity a keyboard press is tracked under, built from the physical key. event.key is
     * the character for that event's modifiers, so Shift flipping mid-hold turns '1' into '!'
     * and 'q' into 'Q': a text-based id makes the release miss its press, which leaves the
     * long-press timer to clear the take and the stale entry to swallow later taps.
     */
    static keyboardPressId(event) {
        return 'kbd_' + (event.code || event.key.toLowerCase());
    }

    /**
     * Central handler for when a loop input is pressed.
     */
    static handleInputPress(loopId, sourceKey) {
        const overlay = document.getElementById('startOverlay');
        if (overlay && overlay.style.display !== 'none') return;
        // Guard against stale entries left behind when a release event is missed
        // (window blur, alt-tab, etc.). A 10-second ceiling is far beyond any real
        // long-press but short enough to never mask a genuine stuck key.
        if (state.inputPressTimers[sourceKey]) {
            const existing = state.inputPressTimers[sourceKey];
            if (existing._ts && (Date.now() - existing._ts > 10000)) {
                clearTimeout(existing.timer);
                delete state.inputPressTimers[sourceKey];
            } else {
                return; // Already pressed
            }
        }

        let susAction = null;
        let isDrone = false;

        if (loopId >= 20 && loopId < 30) {
            isDrone = true;
            const droneId = loopId - 20;
            if (window.DroneSynth && DroneSynth.instances[droneId]) {
                DroneSynth.togglePlay(droneId);
            }
        } else {
            const loop = state.loops[loopId];
        if (!loop) return;

            const initialState = loop.state;

            if (state.globalSusMode) {
                if (initialState === 'empty') {
                    LoopManager.startRecording(loopId);
                    susAction = 'record';
                } else if (initialState === 'stopped') {
                    if (window.TrackerManager) TrackerManager.logLiveEvent(loopId, 'ON');
                    loop.play();
                    susAction = 'play';
                } else if (initialState === 'playing') {
                    if (state.globalSubstituteMode) {
                        LoopManager.startOverdub(loopId, true);
                        susAction = 'overdub';
                    } else if (state.globalOverdubMode) {
                        LoopManager.startOverdub(loopId, false);
                        susAction = 'overdub';
                    } else {
                        LoopManager.toggleMute(loopId);
                        susAction = 'mute';
                    }
                }
            } else {
                LoopManager.handleAction(loopId, 'short');
            }
        }

        const timer = setTimeout(() => {
            if (state.inputPressTimers[sourceKey]) {
                state.inputPressTimers[sourceKey].longPressFired = true;
                if (!state.globalSusMode && !isDrone) {
                    const loop = state.loops[loopId];
                    if (loop) {
                        if (loop.state === 'stopped') {
                            loop.clear();
                        } else if (loop.state === 'playing') {
                            loop.stop();
                        }
                    }
                }
            }
        }, 600);

        state.inputPressTimers[sourceKey] = {
            timer: timer,
            loopId: loopId,
            longPressFired: false,
            susAction: susAction,
            _ts: Date.now()
        };
    }

    static handleInputRelease(loopId, sourceKey) {
        const overlay = document.getElementById('startOverlay');
        if (overlay && overlay.style.display !== 'none') return;
        const pressData = state.inputPressTimers[sourceKey];
        if (pressData) {
            clearTimeout(pressData.timer);
            
            if (pressData.susAction) {
                const loop = state.loops[loopId];
                if (loop) {
                    if (pressData.susAction === 'record') {
                        LoopManager.stopRecording();
                    } else if (pressData.susAction === 'play') {
                        if (window.TrackerManager) TrackerManager.logLiveEvent(loopId, 'OFF');
                        loop.stop();
                    } else if (pressData.susAction === 'overdub') {
                        LoopManager.stopOverdub();
                    } else if (pressData.susAction === 'mute') {
                        LoopManager.toggleMute(loopId);
                    }
                }
            }
            
            delete state.inputPressTimers[sourceKey];
        }
    }
    
    /**
     * Toggles master recording on or off.
     */
    static _togglingMasterRec = false;

    // Live master recording captures each track's wetDestination stream, so
    // shared buses must be suspended and active graphs rebuilt privately before
    // stem recorders start (otherwise shared wet output bypasses the stems).
    static _setLoopSharedBusesSuspended(suspended) {
        if (typeof SharedEffectBus === 'undefined' || typeof SharedEffectBus.setSuspended !== 'function') return;
        SharedEffectBus.setSuspended(!!suspended);
        (state.loops || []).forEach(l => {
            if (l && l.state === 'playing' && l.graph &&
                typeof l.graph.rebuild === 'function' &&
                l.graph.nodes && l.graph.nodes.baseGain) {
                try { l.graph.rebuild(); } catch (e) {}
            }
        });
    }

    static async toggleMasterRecording() {
        if (this._togglingMasterRec) return;
        this._togglingMasterRec = true;
        let monitoredInputNode = null;
        try {
        if (!state.masterRecording) {
            // --- START ---
            // Resume handled implicitly, but good check
            if (!await AudioEngine.resume()) return;

            state.masterRecording = true;
            state.masterRecordingStartTime = AudioEngine.currentTime;
            state.masterChunks = [];
            state.inputChunks = [];
            state.stemRecorders = [];
            // Stem recorders capture each drone's and loop's post-FX output, so
            // suspend shared buses and rebuild private effects before capture begins.
            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(false);
            this._setLoopSharedBusesSuspended(true);

            try {
            // Start Wet Stem Recorders
            state.loops.forEach(l => {
                if (l.audioBuffer && l.wetDestination) {
                    l.stemChunks = [];
                    const trk = this.setupTrackRecorder(l.wetDestination.stream, l.stemChunks);
                    if (trk.recorder) state.stemRecorders.push(trk.recorder);
                }
            });
            if (window.DroneSynth) {
                DroneSynth.instances.forEach(d => {
                    if (d.wetDestination) {
                        d.stemChunks = [];
                        const trk = this.setupTrackRecorder(d.wetDestination.stream, d.stemChunks);
                        if (trk.recorder) state.stemRecorders.push(trk.recorder);
                    }
                });
            }

            // Collect active inputs
            const recordingNode = InputManager && InputManager.getRecordingNode ? InputManager.getRecordingNode() : null;
            monitoredInputNode = recordingNode;

            // Connect monitored input to *both* rec destinations
            if (monitoredInputNode && state.inputDestination) {
                monitoredInputNode.connect(state.inputDestination);
                // Also add monitored input to the master mix
            }

            // Setup Recorders
            const mixTrack = this.setupTrackRecorder(state.masterDestination.stream, state.masterChunks);
            state.masterRecorder = mixTrack.recorder;
            state.masterMimeType = mixTrack.usedMimeType;

            if (monitoredInputNode) {
                const inputTrack = this.setupTrackRecorder(state.inputDestination.stream, state.inputChunks);
                state.inputRecorder = inputTrack.recorder;
                state.inputMimeType = inputTrack.usedMimeType;
            }
            } catch (e) {
                Log.error('App', 'Recorder setup failed:', e);
                (state.stemRecorders || []).forEach(r => { try { r.stop(); } catch(_) {} });
                state.stemRecorders = [];
                // Clean up input recorder if it was already created
                if (state.inputRecorder) { try { state.inputRecorder.stop(); } catch(_) {} }
                if (state.masterRecorder) { try { state.masterRecorder.stop(); } catch(_) {} }
                state.masterRecorder = null;
                state.inputRecorder = null;
                // Disconnect monitored input from recording destination to prevent double-connection on retry
                if (monitoredInputNode && state.inputDestination) {
                    try { monitoredInputNode.disconnect(state.inputDestination); } catch(_) {}
                }
                state.masterRecording = false;
            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);
            this._setLoopSharedBusesSuspended(false);
                UIManager.updateStatus();
                return;
            }
            
            const expAllBtn = document.getElementById('exportAllBtn');
            const expMasterBtn = document.getElementById('exportMasterBtn');
            if (expAllBtn) expAllBtn.disabled = true;
            if (expMasterBtn) expMasterBtn.disabled = true;
            
            const recTimeEl = document.getElementById('masterRecTimeDisplay');
            if (recTimeEl) recTimeEl.style.display = 'block';
            
        } else {
            // --- STOP ---
            const masterRecBtn = document.getElementById('masterRecBtn');
            if (masterRecBtn) { masterRecBtn.textContent = 'Processing...'; masterRecBtn.disabled = true; }

            const recTimeEl = document.getElementById('masterRecTimeDisplay');
            if (recTimeEl) recTimeEl.style.display = 'none';

            const stopRecorder = (recorder) => {
                return new Promise((resolve) => {
                    if (recorder && recorder.state === 'recording') {
                        let resolved = false;
                        let safetyId = 0;
                        const done = () => {
                            if (safetyId) clearTimeout(safetyId);
                            if (!resolved) { resolved = true; resolve(); }
                        };
                        recorder.onstop = done;
                        recorder.onerror = done;
                        recorder.stop();
                        // Safety timeout: resolve if onstop never fires (e.g. broken MediaRecorder)
                        safetyId = setTimeout(done, 3000);
                    } else {
                        resolve();
                    }
                });
            };

            try {
                const stopPromises = (state.stemRecorders || []).map(r => stopRecorder(r));
                await Promise.all([
                    stopRecorder(state.masterRecorder),
                    stopRecorder(state.inputRecorder),
                    ...stopPromises
                ]);
            } finally {
                // Always reset recording state even if stop promises reject
                state.masterRecording = false;
            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);
            this._setLoopSharedBusesSuspended(false);
                state.masterRecorder = null;
                state.inputRecorder = null;
                state.stemRecorders = [];
                // Re-enable button inside finally so an exception in disconnect
                // cannot leave it permanently disabled.
                const masterRecBtnStop = document.getElementById('masterRecBtn');
                if (masterRecBtnStop) masterRecBtnStop.disabled = false;
            }

            // Disconnect input from recording destinations to prevent leaks
            const recordingNode = InputManager && InputManager.getRecordingNode ? InputManager.getRecordingNode() : null;
            if (recordingNode) {
                try { recordingNode.disconnect(state.inputDestination); } catch(e) {}
            }

            const statusText = state.masterChunks.length > 0 ? 'STOPPED' : 'OFF';
            const mBtn = document.getElementById('masterRecBtn');
            const mStatus = document.getElementById('masterRecStatus');

            if (mBtn) {
                mBtn.innerHTML = `[M]ASTER REC <span id="masterRecStatus" style="font-size:9px;">(${statusText})</span>`;
            } else if (mStatus) {
                mStatus.textContent = statusText;
            }

            UIManager.updateExportButtons();
        }
        if(window.UIManager) UIManager.updateStatus();
        } finally {
            this._togglingMasterRec = false;
        }
    }
    
    /**
     * Helper to create and start a MediaRecorder.
     */
    static setupTrackRecorder(stream, chunksArray) {
        chunksArray.length = 0; // Clear chunks
        const options = { mimeType: AUDIO_FORMATS.MASTER, audioBitsPerSecond: 512000 }; // Boosted for high quality
        let recorder;
        try {
            recorder = new MediaRecorder(stream, options);
        } catch (e) {
            console.warn("Failed to create master recorder, trying loop format.", e);
            options.mimeType = AUDIO_FORMATS.LOOP;
            try {
                recorder = new MediaRecorder(stream, options);
            } catch (e2) {
                throw new Error('No supported MediaRecorder format available');
            }
        }
        
        if (!recorder) throw new Error('No supported MediaRecorder format available');
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksArray.push(e.data); };
        recorder.start(100);
        return { recorder, usedMimeType: recorder.mimeType };
    }



    // --- Main Animation Loop ---
    
    /**
     * Starts the main requestAnimationFrame loop for UI updates.
     */
    static startAnimationLoop() {
        // Prevent multiple loops if startApp is called multiple times
        if (this._animationLoopRunning) return;
        this._animationLoopRunning = true;
        
        let last30FpsTime = -Infinity;
        let last10FpsTime = 0;

        const animate = (timestamp) => {
            requestAnimationFrame(animate);

            if (!state.audioContext) return;
            // Audio runs on the audio thread regardless; skip visual/DOM churn in background tabs
            if (document.hidden) return;
            if (state.audioContext.state !== 'running') {
                this.updateMeters(AudioEngine.currentTime);
                return;
            }
            
            const now = AudioEngine.currentTime;
            const playbackTime = AudioEngine.playbackTime;
            const elapsed = Math.max(0, playbackTime - state.masterStartTime);
            
            // 60 FPS (Every frame) - High priority visual updates (Playhead)
            this.updatePlayhead(elapsed);

            // 30 FPS - Medium priority (Meters, Waveforms, UI States)
            // Meters are sample/hold displays; 30 fps cuts the readMeter and
            // DOM work in half without a visible difference.
            if (timestamp - last30FpsTime >= 33.3) {
                last30FpsTime = timestamp;
                this.updateMeters(playbackTime);
                if(window.DroneSynth) DroneSynth.updateVisuals(playbackTime);
                SamplerManager.updateVisuals(playbackTime);
                UIManager.updateLoopDisplays(playbackTime);
                if (window.LoopManager && state.syncEnabled) LoopManager.realignDriftedLoops();
            }

            // 10 FPS - Low priority (Text Time Displays)
            if (timestamp - last10FpsTime >= 100) {
                last10FpsTime = timestamp;
                const timeDisp = document.getElementById('timeDisplay');
                if (timeDisp) {
                    const text = elapsed.toFixed(2) + 's';
                    if (timeDisp._lastText !== text) {
                        timeDisp.textContent = text;
                        timeDisp._lastText = text;
                    }
                }
                
                if (state.masterRecording) {
                    const recTimeEl = document.getElementById('masterRecTimeDisplay');
                    if (recTimeEl) {
                        const recTime = Math.max(0, now - state.masterRecordingStartTime);
                        const mins = Math.floor(recTime / 60).toString().padStart(2, '0');
                        const secs = Math.floor(recTime % 60).toString().padStart(2, '0');
                        const txt = `${mins}:${secs}`;
                        if (recTimeEl._lastText !== txt) {
                            recTimeEl.textContent = txt;
                            recTimeEl._lastText = txt;
                        }
                    }
                }
            }
        };
        requestAnimationFrame(animate);
    }

    static updateMeters(playbackTime = AudioEngine.playbackTime) {
        AudioEngine.readMeter(state.masterMeter, state.masterMeterData, state.masterPeak ||= {}, playbackTime);
        UIManager.renderMeter(document.getElementById('master-ascii-vu'), state.masterPeak, 'MASTER');
        UIManager.renderMeter(document.getElementById('live-master-ascii-vu'), state.masterPeak, 'MASTER');
        UIManager.renderMeter(document.getElementById('live_mm_vu_master'), state.masterPeak);
        ['mm_slider_master_vol', 'live_mm_slider_master_vol'].forEach(id => {
            document.getElementById(id)?.classList.toggle('clipping-slider', state.masterPeak.clipped);
        });

        InputManager.updateMeters(); // Capture feedback stays on the immediate audio clock.
        if (window.DroneSynth) DroneSynth.updateMeters(playbackTime);
        SamplerManager.updateMeters(playbackTime);

        state.loops.forEach(loop => {
            const active = ['playing', 'stopping', 'overdubbing', 'substituting', 'multiplying'].includes(loop.state);
            const hasGraph = active && loop.graph && !loop.graph.isDestroyed;
            // Disconnected analysers can retain stale samples; feed silence to let holds decay.
            AudioEngine.readMeter(hasGraph ? loop.analyser : null, hasGraph ? loop.analyserData : null, loop.peak ||= {}, playbackTime);
            UIManager.renderMeter(document.getElementById(`loop-ascii-vu-${loop.id}`), loop.peak);
            UIManager.renderMeter(document.getElementById(`live_mm_vu_l_${loop.id}`), loop.peak);
            [`loop-vol-slider-${loop.id}`, `mm_slider_l_${loop.id}`, `live_mm_slider_l_${loop.id}`].forEach(id => {
                document.getElementById(id)?.classList.toggle('clipping-slider', loop.peak.clipped);
            });
        });
    }

    static updatePlayhead(elapsed) {
        const timeline = document.getElementById('timeline');
        const ph = document.getElementById('playhead');
        if (!timeline || !ph) return;

        // Reading offsetWidth every frame forces layout. Cache it and refresh
        // on resize (plus once a second as a layout-change safety net).
        if (!this._timelineResizeHooked) {
            this._timelineResizeHooked = true;
            try {
                if (typeof window.addEventListener === 'function') {
                    window.addEventListener('resize', () => { this._timelineWidth = 0; });
                }
            } catch (e) {}
        }
        this._timelineFrames = (this._timelineFrames || 0) + 1;
        const refresh = this._timelineEl !== timeline || !this._timelineWidth || (this._timelineFrames % 60 === 0);
        if (refresh) {
            this._timelineEl = timeline;
            this._timelineWidth = Math.max(0, timeline.offsetWidth - 20);
        }
        const tw = this._timelineWidth;
        let pos = 0;
        
        if (tw > 0) {
            if (state.syncEnabled && state.loopLength > 0) {
                pos = (elapsed % state.loopLength) / state.loopLength * tw;
            } else {
                const beats = elapsed * (state.bpm / 60);
                const numBeats = state.timeSig.num;
                pos = (beats % numBeats) / numBeats * tw;
            }
        }
        // Use transform for GPU-accelerated movement instead of left property
        ph.style.transform = `translateX(${Math.max(0, pos) + 10}px)`;
    }
}


// =============================================
// MODULE 11: MASTER MIX MANAGER
// =============================================

class MasterMixManager {
    static setMasterMixVolume(val) {
        state.masterMixVolume = parseFloat(val);
        if (state.masterGain) {
            const now = AudioEngine.currentTime;
            AudioEngine.scheduledFade(state.masterGain, state.masterMixVolume, now, 20);
        }
        const faders = [document.getElementById('mm_slider_master_vol'), document.getElementById('live_mm_slider_master_vol')];
        const texts = [document.getElementById('mm_master_v'), document.getElementById('live_mm_master_v')];
        faders.forEach(f => { if (f && Number(f.value) !== state.masterMixVolume) f.value = state.masterMixVolume; });
        texts.forEach(t => { if (t) t.textContent = state.masterMixVolume.toFixed(2); });
    }

    static updateMuteSoloUI() {
        state.inputs.forEach(i => {
            ['mm_mute_in_', 'live_mm_mute_in_'].forEach(pref => {
                const b = document.getElementById(pref + i.id);
                if (b) { b.style.background = !i.monitor ? '#f00' : '#222'; b.style.color = !i.monitor ? '#000' : '#fff'; }
            });
        });
        state.loops.forEach(l => {
            ['mm_mute_l_', 'live_mm_mute_l_'].forEach(pref => {
                const b = document.getElementById(pref + l.id);
                if (b) { b.style.background = l.muted ? '#f00' : '#222'; b.style.color = l.muted ? '#000' : '#fff'; }
            });
            ['mm_solo_l_', 'live_mm_solo_l_'].forEach(pref => {
                const b = document.getElementById(pref + l.id);
                const isSolo = state.soloState && state.soloState.active && state.soloState.loopId === l.id;
                if (b) { b.style.background = isSolo ? '#ff0' : '#222'; b.style.color = isSolo ? '#000' : '#fff'; }
            });
        });
        if (typeof DroneSynth !== 'undefined') {
            DroneSynth.instances.forEach(d => {
                ['mm_mute_d_', 'live_mm_mute_d_'].forEach(pref => {
                    const b = document.getElementById(pref + d.id);
                    if (b) { b.style.background = d.muted ? '#f00' : '#222'; b.style.color = d.muted ? '#000' : '#fff'; }
                });
                ['mm_solo_d_', 'live_mm_solo_d_'].forEach(pref => {
                    const b = document.getElementById(pref + d.id);
                    const isSolo = DroneSynth.soloInstanceId === d.id;
                    if (b) { b.style.background = isSolo ? '#ff0' : '#222'; b.style.color = isSolo ? '#000' : '#fff'; }
                });
            });
        }
        state.samplers.forEach(s => {
            ['mm_mute_s_', 'live_mm_mute_s_'].forEach(pref => {
                const b = document.getElementById(pref + s.id);
                if (b) { b.style.background = s.muted ? '#f00' : '#222'; b.style.color = s.muted ? '#000' : '#fff'; }
            });
            ['mm_solo_s_', 'live_mm_solo_s_'].forEach(pref => {
                const b = document.getElementById(pref + s.id);
                const isSolo = SamplerManager.soloId === s.id;
                if (b) { b.style.background = isSolo ? '#ff0' : '#222'; b.style.color = isSolo ? '#000' : '#fff'; }
            });
        });
    }

    static init() {
        this.render(); // Ensure mixer renders on startup
    }

    static updateFader(type, id, val) {
        const sliders = [
            document.getElementById(`mm_slider_${type}_${id}`),
            document.getElementById(`live_mm_slider_${type}_${id}`)
        ];
        const texts = [
            document.getElementById(`mm_${type}_v_${id}`),
            document.getElementById(`live_mm_${type}_v_${id}`)
        ];
        const volume = parseFloat(val);
        sliders.forEach(slider => { if (slider && Number(slider.value) !== volume) slider.value = volume; });
        texts.forEach(text => { if (text) text.textContent = volume.toFixed(2); });
    }

    static applyMasterEQPreset(name) {
        const p = (typeof EffectManager !== 'undefined') && EffectManager.MASTER_EQ_PRESETS && EffectManager.MASTER_EQ_PRESETS[name];
        if (!p) return;
        Object.keys(p).forEach(k => AudioEngine.updateMasterEQ(k, p[k]));
        this.render();
    }

    static applyMasterCompPreset(name) {
        const p = (typeof EffectManager !== 'undefined') && EffectManager.MASTER_COMP_PRESETS && EffectManager.MASTER_COMP_PRESETS[name];
        if (!p) return;
        ['threshold', 'ratio', 'knee', 'attack', 'release', 'gain'].forEach(k => {
            if (p[k] !== undefined) AudioEngine.updateMasterComp(k, p[k]);
        });
        this.render();
    }

    static render() {
        const container = document.getElementById('mastermix-content');
        if(!container) return;
        
        // Use Flexbox for a mixing console layout (scrollable horizontally, vertical faders)
        let html = `<div style="display:flex; overflow-x:auto; gap:4px; margin-bottom:10px; padding-bottom:5px; height:185px; scrollbar-width:thin;">`;
        
        const sliderStyle = "writing-mode: vertical-lr; direction: rtl; -webkit-appearance: none; appearance: none; background: #222; border: 1px solid #444; width: 32px; height: 120px; margin: 12px 0; cursor: ns-resize; touch-action: none; position: relative; z-index: 1;";
        const stripStyle = "display:flex; flex-direction:column; align-items:center; justify-content:space-between; min-width:60px; background:#050505; border:1px solid #333; padding:8px 4px;";
        const valStyle = "font-size:9px; color:#888; text-align:center; height:12px; font-family:monospace;";
        const btnMuteStyle = "font-size:8px; padding:2px 4px; height: 20px; margin-bottom: 2px; min-height: unset;";
        
        // 1. Inputs
        state.inputs.forEach(i => {
            html += `<div style="${stripStyle} border-top:2px solid #0ff;" onwheel="event.preventDefault(); const s=document.getElementById('mm_slider_in_${i.id}'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); InputManager.setVolume(${i.id}, s.value); }">
                <label for="mm_slider_in_${i.id}" style="font-size:9px; color:#0ff; font-weight:bold;">${i.name || `IN ${i.id+1}`}</label>
                <input type="range" id="mm_slider_in_${i.id}" min="0" max="2" step="0.01" value="${i.volume}" style="${sliderStyle}" oninput="InputManager.setVolume(${i.id}, this.value);" aria-label="Input ${i.id+1} Volume">
                <div id="mm_in_v_${i.id}" style="${valStyle}">${i.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="mm_mute_in_${i.id}" class="small" style="${btnMuteStyle} background:${!i.monitor ? '#f00' : '#222'}; color:${!i.monitor ? '#000' : '#fff'};" onclick="InputManager.toggleMonitor(${i.id})">M</button>
                </div>
            </div>`;
        });

        // 2. Loops
        state.loops.forEach((l, idx) => {
            const color = l.audioBuffer ? '#0f0' : '#444';
            html += `<div style="${stripStyle} border-top:2px solid ${color};" onwheel="event.preventDefault(); const s=document.getElementById('mm_slider_l_${idx}'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); UIManager.setLoopVolume(${idx}, s.value); }">
                <label for="mm_slider_l_${idx}" style="font-size:9px; color:${color}; font-weight:bold;">L ${idx+1}</label>
                <input type="range" id="mm_slider_l_${idx}" min="0" max="2" step="0.01" value="${l.volume}" style="${sliderStyle}" oninput="UIManager.setLoopVolume(${idx}, this.value);" aria-label="Loop ${idx+1} Volume">
                <div id="mm_l_v_${idx}" style="${valStyle}">${l.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="mm_mute_l_${idx}" class="small" style="${btnMuteStyle} background:${l.muted ? '#f00' : '#222'}; color:${l.muted ? '#000' : '#fff'};" onclick="LoopManager.toggleMute(${idx})">M</button>
                    <button id="mm_solo_l_${idx}" class="small" style="${btnMuteStyle} background:${(state.soloState.active && state.soloState.loopId === idx) ? '#ff0' : '#222'}; color:${(state.soloState.active && state.soloState.loopId === idx) ? '#000' : '#fff'};" onclick="SoloManager.toggleSolo(${idx})">S</button>
                </div>
            </div>`;
        });

        // 3. Drones
        if (typeof DroneSynth !== 'undefined') {
        DroneSynth.instances.forEach(d => {
            // Get Hotkey Label safely
            const label = (d.id < 10 && state.keyMapping.kbd[20 + d.id]) ? state.keyMapping.kbd[20 + d.id].toUpperCase() : `D${d.id+1}`;
            html += `<div style="${stripStyle} border-top:2px solid #f0f;" onwheel="event.preventDefault(); const s=document.getElementById('mm_slider_d_${d.id}'); if(s){ s.value=Math.max(0, Math.min(1.0, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); DroneSynth.setParam(${d.id}, 'volume', s.value); }">
                <label for="mm_slider_d_${d.id}" style="font-size:9px; color:#f0f; font-weight:bold;">DRONE ${label}</label>
                <input type="range" id="mm_slider_d_${d.id}" min="0" max="1.0" step="0.01" value="${d.params.volume}" style="${sliderStyle}" oninput="DroneSynth.setParam(${d.id}, 'volume', this.value);" aria-label="Drone ${d.id+1} Volume">
                <div id="mm_d_v_${d.id}" style="${valStyle}">${d.params.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="mm_mute_d_${d.id}" class="small" style="${btnMuteStyle} background:${d.muted ? '#f00' : '#222'}; color:${d.muted ? '#000' : '#fff'};" onclick="DroneSynth.toggleMute(${d.id})">M</button>
                    <button id="mm_solo_d_${d.id}" class="small" style="${btnMuteStyle} background:${(typeof DroneSynth !== 'undefined' && DroneSynth.soloInstanceId === d.id) ? '#ff0' : '#222'}; color:${(typeof DroneSynth !== 'undefined' && DroneSynth.soloInstanceId === d.id) ? '#000' : '#fff'};" onclick="DroneSynth.toggleSolo(${d.id})">S</button>
                </div>
            </div>`;
        });
        } // end DroneSynth guard

        // 4. Samplers
        state.samplers.forEach((s, idx) => {
            const color = s.buffer ? '#08f' : '#444';
            html += `<div style="${stripStyle} border-top:2px solid ${color};" onwheel="event.preventDefault(); const sl=document.getElementById('mm_slider_s_${idx}'); if(sl){ sl.value=Math.max(0, Math.min(2, parseFloat(sl.value) + (event.deltaY < 0 ? 0.05 : -0.05))); SamplerManager.setVolume(${idx}, sl.value); }">
                <label for="mm_slider_s_${idx}" style="font-size:9px; color:${color}; font-weight:bold;">S ${idx+1}</label>
                <input type="range" id="mm_slider_s_${idx}" min="0" max="2" step="0.01" value="${s.volume}" style="${sliderStyle}" oninput="SamplerManager.setVolume(${idx}, this.value);" aria-label="Sampler ${idx+1} Volume">
                <div id="mm_s_v_${idx}" style="${valStyle}">${s.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="mm_mute_s_${idx}" class="small" style="${btnMuteStyle} background:${s.muted ? '#f00' : '#222'}; color:${s.muted ? '#000' : '#fff'};" onclick="SamplerManager.toggleMute(${idx})">M</button>
                    <button id="mm_solo_s_${idx}" class="small" style="${btnMuteStyle} background:${(SamplerManager.soloId === idx) ? '#ff0' : '#222'}; color:${(SamplerManager.soloId === idx) ? '#000' : '#fff'};" onclick="SamplerManager.toggleSolo(${idx})">S</button>
                </div>
            </div>`;
        });
        
        // 3.5 Master Volume Fader
        html += `<div style="${stripStyle} border-top:2px solid #f00; margin-left: 5px;" onwheel="event.preventDefault(); const s=document.getElementById('mm_slider_master_vol'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); MasterMixManager.setMasterMixVolume(s.value); }">
            <label for="mm_slider_master_vol" style="font-size:9px; color:#f00; font-weight:bold;">MASTER</label>
            <input type="range" id="mm_slider_master_vol" min="0" max="2" step="0.01" value="${state.masterMixVolume ?? 1.0}" style="${sliderStyle} border-color: #f00;" oninput="MasterMixManager.setMasterMixVolume(this.value);" aria-label="Master Volume">
            <div id="mm_master_v" style="${valStyle} color:#f00;">${(state.masterMixVolume ?? 1.0).toFixed(2)}</div>
        </div>`;
        
        html += `</div>`; // End Console Strip container

        // 4. Master Effects
        const eq = state.masterFx.eq;
        const cp = state.masterFx.comp;

        html += `<div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px; border-top:1px dashed #444; padding-top:10px;">
            <div class="retro-module" style="border-color:#4fd;">
                <div class="module-header" style="background:#4fd; color:#000;">MASTER RECORDING EQ</div>
                <div class="module-content">
                    <div class="control-group"><label for="m_eq_preset">Preset</label><select id="m_eq_preset" onchange="MasterMixManager.applyMasterEQPreset(this.value)" aria-label="Master EQ Preset"><option value="">-- PRESET --</option>${Object.keys(EffectManager.MASTER_EQ_PRESETS || {}).map(k => `<option value="${k}">${k}</option>`).join('')}</select></div>
                    <div class="control-group"><label for="m_lsGain_slide">Low Gain <span id="m_lsGain">${eq.lsGain}</span></label><input id="m_lsGain_slide" type="range" min="-12" max="12" step="0.1" value="${eq.lsGain}" oninput="AudioEngine.updateMasterEQ('lsGain', parseFloat(this.value)); document.getElementById('m_lsGain').textContent=this.value;" aria-label="Master Low Shelf Gain"></div>
                    <div class="control-group"><label for="m_lcFreq_slide">Low Cut <span id="m_lcFreq">${eq.lcFreq}</span></label><input id="m_lcFreq_slide" type="range" min="20" max="200" step="1" value="${eq.lcFreq}" oninput="AudioEngine.updateMasterEQ('lcFreq', parseFloat(this.value)); document.getElementById('m_lcFreq').textContent=this.value;" aria-label="Master Low Cut Frequency"></div>
                    <div class="control-group"><label for="m_hsGain_slide">Hi Gain <span id="m_hsGain">${eq.hsGain}</span></label><input id="m_hsGain_slide" type="range" min="-12" max="12" step="0.1" value="${eq.hsGain}" oninput="AudioEngine.updateMasterEQ('hsGain', parseFloat(this.value)); document.getElementById('m_hsGain').textContent=this.value;" aria-label="Master High Shelf Gain"></div>
                    <div class="control-group"><label for="m_hsFreq_slide">Hi Freq <span id="m_hsFreq">${eq.hsFreq}</span></label><input id="m_hsFreq_slide" type="range" min="2000" max="16000" step="100" value="${eq.hsFreq}" oninput="AudioEngine.updateMasterEQ('hsFreq', parseFloat(this.value)); document.getElementById('m_hsFreq').textContent=this.value;" aria-label="Master High Shelf Frequency"></div>
                </div>
            </div>

            <div class="retro-module" style="border-color:#afa;">
                <div class="module-header" style="background:#afa; color:#000;">MASTER RECORDING COMP</div>
                <div class="module-content">
                    <div class="control-group"><label for="m_comp_preset">Preset</label><select id="m_comp_preset" onchange="MasterMixManager.applyMasterCompPreset(this.value)" aria-label="Master Comp Preset"><option value="">-- PRESET --</option>${Object.keys(EffectManager.MASTER_COMP_PRESETS || {}).map(k => `<option value="${k}">${k}</option>`).join('')}</select></div>
                    <div class="control-group"><label for="m_cThresh_slide">Thresh <span id="m_cThresh">${cp.threshold}</span></label><input id="m_cThresh_slide" type="range" min="-60" max="0" step="0.5" value="${cp.threshold}" oninput="AudioEngine.updateMasterComp('threshold', parseFloat(this.value)); document.getElementById('m_cThresh').textContent=this.value;" aria-label="Master Comp Threshold"></div>
                    <div class="control-group"><label for="m_cRatio_slide">Ratio <span id="m_cRatio">${cp.ratio}</span></label><input id="m_cRatio_slide" type="range" min="1" max="20" step="0.1" value="${cp.ratio}" oninput="AudioEngine.updateMasterComp('ratio', parseFloat(this.value)); document.getElementById('m_cRatio').textContent=this.value;" aria-label="Master Comp Ratio"></div>
                    <div class="control-group"><label for="m_cAtt_slide">Attack <span id="m_cAtt">${cp.attack}</span></label><input id="m_cAtt_slide" type="range" min="0" max="1" step="0.01" value="${cp.attack}" oninput="AudioEngine.updateMasterComp('attack', parseFloat(this.value)); document.getElementById('m_cAtt').textContent=this.value;" aria-label="Master Comp Attack"></div>
                    <div class="control-group"><label for="m_cRel_slide">Release <span id="m_cRel">${cp.release}</span></label><input id="m_cRel_slide" type="range" min="0.01" max="1" step="0.01" value="${cp.release}" oninput="AudioEngine.updateMasterComp('release', parseFloat(this.value)); document.getElementById('m_cRel').textContent=this.value;" aria-label="Master Comp Release"></div>
                </div>
            </div>
        </div>`;

        container.innerHTML = html;
    }

    static renderLive(container) {
        if(!container) return;
        let html = `<div class="live-mixer-console">`;
        const sliderStyle = "writing-mode: vertical-lr; direction: rtl; -webkit-appearance: none; appearance: none; background: #222; border: 1px solid #444; width: 32px; height: 120px; margin: 0; cursor: ns-resize; touch-action: none; position: relative; z-index: 1;";
        const stripStyle = "display:flex; flex:0 0 auto; flex-direction:column; align-items:center; gap:4px; min-width:60px; background:#050505; border:1px solid #333; padding:8px 4px;";
        const valStyle = "font-size:9px; color:#888; text-align:center; height:12px; font-family:monospace;";
        const btnMuteStyle = "font-size:8px; padding:2px 4px; height: 20px; margin-bottom: 2px; min-height: unset;";

        html += `<div style="${stripStyle} border-top:2px solid #f00; margin-right: 5px;" onwheel="event.preventDefault(); const s=document.getElementById('live_mm_slider_master_vol'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); MasterMixManager.setMasterMixVolume(s.value); }">
            <label for="live_mm_slider_master_vol" style="font-size:9px; color:#f00; font-weight:bold;">MASTER</label>
            <div class="live-mixer-fader">
                <input type="range" id="live_mm_slider_master_vol" min="0" max="2" step="0.01" value="${state.masterMixVolume ?? 1.0}" style="${sliderStyle} border-color: #f00;" oninput="MasterMixManager.setMasterMixVolume(this.value);" aria-label="Master Volume">
                <div id="live_mm_vu_master" class="ascii-vu-meter vu-vertical" aria-label="Master output level"></div>
            </div>
            <div id="live_mm_master_v" style="${valStyle} color:#f00;">${(state.masterMixVolume ?? 1.0).toFixed(2)}</div>
        </div>`;

        state.inputs.forEach(i => {
            html += `<div style="${stripStyle} border-top:2px solid #0ff;" onwheel="event.preventDefault(); const s=document.getElementById('live_mm_slider_in_${i.id}'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); InputManager.setVolume(${i.id}, s.value); }">
                <label for="live_mm_slider_in_${i.id}" style="font-size:9px; color:#0ff; font-weight:bold;">${i.name || `IN ${i.id+1}`}</label>
                <div class="live-mixer-fader">
                    <input type="range" id="live_mm_slider_in_${i.id}" min="0" max="2" step="0.01" value="${i.volume}" style="${sliderStyle}" oninput="InputManager.setVolume(${i.id}, this.value);" aria-label="Input ${i.id+1} Volume">
                    <div id="live_mm_vu_in_${i.id}" class="ascii-vu-meter vu-vertical" aria-label="Input ${i.id+1} capture level"></div>
                </div>
                <div id="live_mm_in_v_${i.id}" style="${valStyle}">${i.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="live_mm_mute_in_${i.id}" class="small" style="${btnMuteStyle} background:${!i.monitor ? '#f00' : '#222'}; color:${!i.monitor ? '#000' : '#fff'};" onclick="InputManager.toggleMonitor(${i.id})">M</button>
                </div>
            </div>`;
        });

        state.loops.forEach((l, idx) => {
            const color = l.audioBuffer ? '#0f0' : '#444';
            html += `<div style="${stripStyle} border-top:2px solid ${color};" onwheel="event.preventDefault(); const s=document.getElementById('live_mm_slider_l_${idx}'); if(s){ s.value=Math.max(0, Math.min(2, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); UIManager.setLoopVolume(${idx}, s.value); }">
                <label for="live_mm_slider_l_${idx}" style="font-size:9px; color:${color}; font-weight:bold;">L ${idx+1}</label>
                <div class="live-mixer-fader">
                    <input type="range" id="live_mm_slider_l_${idx}" min="0" max="2" step="0.01" value="${l.volume}" style="${sliderStyle}" oninput="UIManager.setLoopVolume(${idx}, this.value);" aria-label="Loop ${idx+1} Volume">
                    <div id="live_mm_vu_l_${idx}" class="ascii-vu-meter vu-vertical" aria-label="Loop ${idx+1} output level"></div>
                </div>
                <div id="live_mm_l_v_${idx}" style="${valStyle}">${l.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="live_mm_mute_l_${idx}" class="small" style="${btnMuteStyle} background:${l.muted ? '#f00' : '#222'}; color:${l.muted ? '#000' : '#fff'};" onclick="LoopManager.toggleMute(${idx})">M</button>
                    <button id="live_mm_solo_l_${idx}" class="small" style="${btnMuteStyle} background:${(state.soloState.active && state.soloState.loopId === idx) ? '#ff0' : '#222'}; color:${(state.soloState.active && state.soloState.loopId === idx) ? '#000' : '#fff'};" onclick="SoloManager.toggleSolo(${idx})">S</button>
                </div>
            </div>`;
        });
        
        if (typeof DroneSynth !== 'undefined') {
            DroneSynth.instances.forEach(d => {
                const label = (d.id < 10 && state.keyMapping.kbd[20 + d.id]) ? state.keyMapping.kbd[20 + d.id].toUpperCase() : `D${d.id+1}`;
                html += `<div style="${stripStyle} border-top:2px solid #f0f;" onwheel="event.preventDefault(); const s=document.getElementById('live_mm_slider_d_${d.id}'); if(s){ s.value=Math.max(0, Math.min(1.0, parseFloat(s.value) + (event.deltaY < 0 ? 0.05 : -0.05))); DroneSynth.setParam(${d.id}, 'volume', s.value); }">
                    <label for="live_mm_slider_d_${d.id}" style="font-size:9px; color:#f0f; font-weight:bold;">DRONE ${label}</label>
                    <div class="live-mixer-fader">
                        <input type="range" id="live_mm_slider_d_${d.id}" min="0" max="1.0" step="0.01" value="${d.params.volume}" style="${sliderStyle}" oninput="DroneSynth.setParam(${d.id}, 'volume', this.value);" aria-label="Drone ${d.id+1} Volume">
                        <div id="live_mm_vu_d_${d.id}" class="ascii-vu-meter vu-vertical" aria-label="Drone ${d.id+1} output level"></div>
                    </div>
                    <div id="live_mm_d_v_${d.id}" style="${valStyle}">${d.params.volume.toFixed(2)}</div>
                    <div style="display:flex; gap:2px; margin:2px 0;">
                        <button id="live_mm_mute_d_${d.id}" class="small" style="${btnMuteStyle} background:${d.muted ? '#f00' : '#222'}; color:${d.muted ? '#000' : '#fff'};" onclick="DroneSynth.toggleMute(${d.id})">M</button>
                        <button id="live_mm_solo_d_${d.id}" class="small" style="${btnMuteStyle} background:${(typeof DroneSynth !== 'undefined' && DroneSynth.soloInstanceId === d.id) ? '#ff0' : '#222'}; color:${(typeof DroneSynth !== 'undefined' && DroneSynth.soloInstanceId === d.id) ? '#000' : '#fff'};" onclick="DroneSynth.toggleSolo(${d.id})">S</button>
                    </div>
                </div>`;
            });
        }
        state.samplers.forEach((s, idx) => {
            const color = s.buffer ? '#08f' : '#444';
            html += `<div style="${stripStyle} border-top:2px solid ${color};" onwheel="event.preventDefault(); const sl=document.getElementById('live_mm_slider_s_${idx}'); if(sl){ sl.value=Math.max(0, Math.min(2, parseFloat(sl.value) + (event.deltaY < 0 ? 0.05 : -0.05))); SamplerManager.setVolume(${idx}, sl.value); }">
                <label for="live_mm_slider_s_${idx}" style="font-size:9px; color:${color}; font-weight:bold;">S ${idx+1}</label>
                <div class="live-mixer-fader">
                    <input type="range" id="live_mm_slider_s_${idx}" min="0" max="2" step="0.01" value="${s.volume}" style="${sliderStyle}" oninput="SamplerManager.setVolume(${idx}, this.value);" aria-label="Sampler ${idx+1} Volume">
                    <div id="live_mm_vu_s_${idx}" class="ascii-vu-meter vu-vertical" aria-label="Sampler ${idx+1} output level"></div>
                </div>
                <div id="live_mm_s_v_${idx}" style="${valStyle}">${s.volume.toFixed(2)}</div>
                <div style="display:flex; gap:2px; margin:2px 0;">
                    <button id="live_mm_mute_s_${idx}" class="small" style="${btnMuteStyle} background:${s.muted ? '#f00' : '#222'}; color:${s.muted ? '#000' : '#fff'};" onclick="SamplerManager.toggleMute(${idx})">M</button>
                    <button id="live_mm_solo_s_${idx}" class="small" style="${btnMuteStyle} background:${(SamplerManager.soloId === idx) ? '#ff0' : '#222'}; color:${(SamplerManager.soloId === idx) ? '#000' : '#fff'};" onclick="SamplerManager.toggleSolo(${idx})">S</button>
                </div>
            </div>`;
        });
        
        html += `</div>`;
        container.innerHTML = html;
    }
}


// =============================================
// MODULE 10: INPUT MANAGER
// =============================================

class InputChannel {
    constructor(id, type = 'mic') {
        this.id = id;
        this.type = type; // 'mic' or 'system'
        this.name = ''; // User-defined label (e.g. "Vocals", "Guitar")
        this.stream = null;
        this.source = null;
        this.gain = null;
        this.panNode = null;
        this.analyser = null;
        this.analyserData = null;
        this.peak = {};
        this.visual = { rms: 0, peak: 0 };
        
        this.volume = 1.0;
        this.pan = 5;
        // Bus send: added inputs feed the input bus by default. The input bus
        // fader is the monitor level (recording taps the bus pre-fader), so a
        // new input can be recorded without being audible until that fader is raised.
        this.monitor = true;
        this.deviceId = 'default';
        this.channelMode = 'stereo'; // Default to Stereo, user chooses L/R if mono source
        this.channelModeUserSet = false; // true once the user picks L/R/ST manually (blocks auto-detect)
        this.autoChannelMode = null;
    }
}

class InputManager {
    // Master Input Bus Properties
    static droneRecord = false;
    static masterGain = null; // Final gain before recording/monitoring
    static masterChain = { nodes: {}, end: null }; // Effects nodes
    static masterParams = JSON.parse(JSON.stringify(effects)); // Global Input FX params
    static masterSignalChain = "QCATFODBVKZG";
    static masterEffectsState = { 
        reverb: false, machineReverb: false, delay: false, distortion: false, 
        fuzz: false, overdrive: false, compressor: false, dusk: false, arpDelay: false, eq: false, zigZ: false, griz: false, harmony: false
    }; // Toggles
    static inputBus = null; // Node where all inputs sum BEFORE effects
    static recordTap = null; // Post-FX, pre-monitor-fader tap used by recorders
    static masterVolume = 0.0; // Input bus monitor level (recording is pre-fader)
    static masterAnalyser = null;
    static masterAnalyserData = null;
    static masterPeak = {};
    static helperGraph = null; // Static helper to avoid GC churn on chain rebuilds
    static activePresets = {}; // Store presets for Input Bus
    static rebuildTimer = null;
    static lastInputError = null; // Last input init error, shown as a banner in the Input Mixer

    static getInput(id) {
        return state.inputs[id];
    }

    static initialize() {
        // Reset audio nodes to support App restarts/driver changes
        this.inputBus = null;
        this.masterGain = null;
        this.recordTap = null;
        this.masterAnalyser = null;
        this.masterChain = { nodes: {}, end: null };
        this.masterAnalyserData = new Float32Array(2048);
        
        // Initialize static helper once
        if (!this.helperGraph) this.helperGraph = new AudioGraph(new Loop(-1));

        if(state.inputs.length === 0) {
            this.setupMasterBus();
            // Native engines can run output-only (no input device); adding a
            // track then would fail immediately, so leave the mixer empty.
            const nativeWithoutInput = window.NativeAudio && NativeAudio.active &&
                !(NativeAudio.info && NativeAudio.info.inputChannels);
            if (!nativeWithoutInput) this.addInputTrack();
        } else {
            this.setupMasterBus();
            // Re-init existing inputs for new context
            state.inputs.forEach(inp => {
                 // Clean up nodes linked to the closed AudioContext to avoid connection errors
                 inp.source = null;
                 inp.gain = null;
                 inp.panNode = null;
                 inp.analyser = null;
                 inp.splitter = null;
                 this.initInputAudio(inp.id, inp.deviceId);
            });
            this.rebuildMasterChain();
        }
    }

    static async addInputTrack(deviceId = null, type = 'mic') {
        if (type === 'system' && window.NativeAudio && NativeAudio.active) {
            // APP/SYS uses getDisplayMedia; the native build hides the button.
            return;
        }
        // New tracks pick an unused device/pair automatically, so adding several
        // inputs gives distinct sources instead of stacking the default one.
        if (!deviceId && type !== 'system' && state.inputs.length > 0) {
            try { deviceId = await this.pickDefaultDevice(); } catch (e) {}
        }
        const id = state.inputs.length;
        const input = new InputChannel(id, type);
        state.inputs.push(input);
        
        const success = await this.initInputAudio(id, deviceId);
        if (success === null) return; // A newer request or removal owns this input now.
        if (!success) {
            const idx = state.inputs.indexOf(input);
            if (idx !== -1) state.inputs.splice(idx, 1);
            state.inputs.forEach((remaining, index) => { remaining.id = index; });
            this.renderUI(); // Re-render so the error banner + retry buttons are visible
            return;
        }
        EffectManager.refreshPresetDropdowns();
        this.renderUI();
        this.refreshInputPicker(true);
        if(window.MasterMixManager) MasterMixManager.render();
    }

    /**
     * Available input sources for the picker/add flow. Native mode exposes the
     * channel pairs of the single ASIO device; browser mode lists audio inputs.
     */
    static async getInputSources() {
        const used = new Set(state.inputs.map(i => i.deviceId).filter(Boolean));
        if (window.NativeAudio && NativeAudio.active) {
            const nativeSelect = document.getElementById('nativeInputSelect');
            const deviceLabel = nativeSelect && nativeSelect.selectedOptions[0]
                ? nativeSelect.selectedOptions[0].textContent
                : 'Native input';
            const channels = Math.max(1, (NativeAudio.info && NativeAudio.info.inputChannels) || 2);
            const pairs = [];
            if (channels <= 2) {
                pairs.push({ left: 0, right: channels > 1 ? 1 : 0, label: channels > 1 ? 'Ch 1-2 (stereo)' : 'Ch 1 (mono)' });
            } else {
                for (let ch = 0; ch < channels; ch++) {
                    pairs.push({ left: ch, right: ch, label: `Ch ${ch + 1} (mono)` });
                }
                for (let ch = 0; ch + 1 < channels; ch += 2) {
                    pairs.push({ left: ch, right: ch + 1, label: `Ch ${ch + 1}-${ch + 2} (stereo)` });
                }
            }
            return pairs.map(pair => {
                const value = `native:${pair.left}-${pair.right}`;
                return { value, label: `${deviceLabel} · ${pair.label}`, used: used.has(value), stereo: pair.right !== pair.left };
            });
        }
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            return devices.filter(d => d.kind === 'audioinput').map((d, index) => ({
                value: d.deviceId,
                label: d.label || `Input ${index + 1}`,
                used: used.has(d.deviceId),
                stereo: true
            }));
        } catch (e) {
            Log.warn('InputManager', 'Failed to enumerate audio devices:', e);
            return [];
        }
    }

    /** Pick an unused source for a new track; null means the system default. */
    static async pickDefaultDevice() {
        const sources = await this.getInputSources();
        if (!sources.length) return null;
        const unused = sources.filter(s => !s.used);
        if (!unused.length) return null;
        // Prefer a stereo pair on multi-channel native interfaces.
        return (unused.find(s => s.stereo) || unused[0]).value;
    }

    static async refreshInputPicker(force = false) {
        const sel = document.getElementById('newInputDevice');
        if (!sel) return;
        const now = Date.now();
        if (!force && this._pickerAt && now - this._pickerAt < 1500) return;
        const request = (this._pickerRequest || 0) + 1;
        this._pickerRequest = request;
        const sources = await this.getInputSources();
        if (request !== this._pickerRequest) return;
        this._pickerAt = Date.now();
        const previous = sel.value;
        sel.innerHTML = '';
        const addOption = (value, label) => {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = label;
            sel.appendChild(opt);
        };
        addOption('', 'Default input');
        sources.forEach(source => addOption(source.value, `${source.label}${source.used ? ' (in use)' : ''}`));
        const values = Array.from(sel.options).map(opt => opt.value);
        if (values.includes(previous)) sel.value = previous;
        else sel.selectedIndex = 0;
    }

    static async addSelectedInput(type = 'mic') {
        const sel = document.getElementById('newInputDevice');
        const deviceId = (sel && sel.value) ? sel.value : null;
        await this.addInputTrack(deviceId, type);
    }

    static async changeDevice(id, deviceId) {
        const input = state.inputs[id];
        if (!input) return;
        input.deviceId = deviceId;
        input.channelMode = 'stereo';
        input.channelModeUserSet = false;
        input.autoChannelMode = null;
        await this.initInputAudio(id, deviceId);
        this.renderUI();
    }

    static removeInputTrack(id) {
        const input = state.inputs[id];
        if (!input) return;

        this.stopChannelDetect(input);
        // The native bridge keeps a per-source wrapper and ring; without this
        // the worker keeps fanning device PCM into a dead track's ring.
        if (window.NativeAudio && typeof NativeAudio.releaseSource === 'function' && input.source) {
            try { NativeAudio.releaseSource(input.source); } catch (e) {}
        }
        if (input.stream) input.stream.getTracks().forEach(track => track.stop());
        for (const node of [input.source, input.gain, input.panNode, input.analyser, input.splitter]) {
            try { if (node) node.disconnect(); } catch(e) {}
        }

        state.inputs.splice(id, 1);
        state.inputs.forEach((remaining, index) => { remaining.id = index; });
        this.renderUI();
        this.refreshInputPicker(true);
        if (window.MasterMixManager) MasterMixManager.render();
    }

    static setupMasterBus() {
        if (this.inputBus) return;
        this.inputBus = state.audioContext.createGain(); // Summing point
        // Post-FX, pre-monitor-fader record tap. Loop/master recorders and the
        // dynamic pre-buffer attach here so the monitor fader cannot change the
        // recorded level.
        this.recordTap = state.audioContext.createGain();
        // Init Master Gain synchronously
        this.masterGain = state.audioContext.createGain(); 
        this.masterAnalyser = state.audioContext.createAnalyser();
        this.masterAnalyser.fftSize = 2048;
        this.masterAnalyserData = new Float32Array(2048);
        
        this.rebuildMasterChain();
    }

    /**
     * Decodes a native input selection (`native:<left>-<right>`) into device
     * channel indices. A non-native or stale selection falls back to the first
     * stereo pair (or channel 0 for mono devices).
     */
    static parseNativePair(deviceId, channels) {
        const count = Math.max(1, channels || 1);
        let left = 0;
        let right = count > 1 ? 1 : 0;
        if (typeof deviceId === 'string') {
            const match = /^native:(\d+)-(\d+)$/.exec(deviceId);
            if (match) {
                left = Math.min(count - 1, parseInt(match[1], 10));
                right = Math.min(count - 1, parseInt(match[2], 10));
            }
        }
        return { left, right };
    }

    static async initInputAudio(id, deviceId = null) {
        const input = state.inputs[id];
        if (!input) return null;
        const ctx = state.audioContext;
        const request = (input.audioRequest || 0) + 1;
        input.audioRequest = request;
        const current = () => state.inputs.includes(input) && input.audioRequest === request &&
            state.audioContext === ctx && ctx && ctx.state !== 'closed';
        let stream = null;
        this.stopChannelDetect(input);
        if (input.stream) input.stream.getTracks().forEach(t => t.stop());
        if (input.source) {
            if (window.NativeAudio) NativeAudio.releaseSource(input.source);
            input.source.disconnect();
        }

        try {
            // Native branch: the Rust engine already owns every device channel.
            // Each track selects a mono/stereo pair and gets its own SAB-backed
            // source worklet. getUserMedia/getDisplayMedia are never used.
            if (window.NativeAudio && NativeAudio.active) {
                if (input.type === 'system') {
                    throw new Error('APP/SYS capture is not available in the native build.');
                }
                const channels = Math.max(0, (NativeAudio.info && NativeAudio.info.inputChannels) || 0);
                if (channels < 1) {
                    throw new Error('The native engine was started without an input device. Choose an input device and restart.');
                }
                const pair = this.parseNativePair(deviceId, channels);
                input.stream = null;
                input.deviceId = `native:${pair.left}-${pair.right}`;
                input.source = NativeAudio.createSource(ctx, pair);
                if (!current()) {
                    NativeAudio.releaseSource(input.source);
                    input.source = null;
                    return null;
                }
                this.rebuildInputGraph(input.id);
                this.detectActiveChannel(input);
                this.lastInputError = null;
                return true;
            }

            if (input.type === 'system') {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: { width: 1, height: 1 },
                    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 }
                });
                stream.getVideoTracks().forEach(t => t.stop());
            } else {
                const constraints = {
                    audio: {
                        deviceId: deviceId ? { exact: deviceId } : undefined,
                        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
                        channelCount: 2, latency: 0
                    }
                };
                try {
                    stream = await navigator.mediaDevices.getUserMedia(constraints);
                } catch (err) {
                    if (!current()) return null;
                    if (deviceId) {
                        delete constraints.audio.deviceId;
                        Log.warn('InputManager', `Input ${input.id} specific device failed, trying default.`, err);
                        stream = await navigator.mediaDevices.getUserMedia(constraints);
                    } else throw err;
                }
            }
            // Permission dialogs may finish after removal, reindexing, a newer
            // device choice or a context restart. Never attach their stale stream.
            if (!current()) { stream.getTracks().forEach(t => t.stop()); return null; }
            if (stream.getAudioTracks().length === 0) throw new Error('The selected source has no audio track.');
            input.stream = stream;
            input.deviceId = input.type === 'system' ? 'system' : (stream.getAudioTracks()[0].getSettings?.().deviceId || deviceId || 'default');
            input.source = ctx.createMediaStreamSource(stream);
            this.rebuildInputGraph(input.id);
            this.detectActiveChannel(input);
            this.lastInputError = null;
            return true;
        } catch (e) {
            if (stream) stream.getTracks().forEach(t => t.stop());
            if (!current()) return null;
            if (input.stream === stream) input.stream = null;
            console.warn(`Input ${input.id} init failed:`, e);
            const isPermission = e.name === 'NotAllowedError' || e.name === 'SecurityError';
            const kind = input.type === 'system' ? 'APP/SYS' : 'MIC/LINE';
            this.lastInputError = isPermission
                ? `INPUT ${input.id + 1} (${kind}): permission denied. Allow it via the padlock icon in the address bar, then press "+ ${kind === 'APP/SYS' ? 'APP/SYS' : 'MIC/LINE'}" to retry.`
                : `INPUT ${input.id + 1} (${kind}): ${e.message}`;
            return false;
        }
    }
    static rebuildInputGraph(id) {
        const input = state.inputs[id];
        if (!input) return;

        // Disconnect old connections
        try { input.source.disconnect(); } catch(e) {}
        try { if(input.analyser) input.analyser.disconnect(); } catch(e) {}
        if (input.splitter) { try { input.splitter.disconnect(); } catch(e) {} input.splitter = null; }

        if (!input.gain) input.gain = state.audioContext.createGain();
        // Ensure distinct disconnection
        else { try { input.gain.disconnect(); } catch(e) {} }
        // Ensure volume matches state immediately (prevents jumps on re-init)
        input.gain.gain.value = input.volume;
        
        if (!input.source) return; // Wait for stream

        if (input.channelMode === 'stereo') {
            input.source.connect(input.gain);
        } else if (input.source.channelCount > 1) {
            input.splitter = state.audioContext.createChannelSplitter(2);
            input.source.connect(input.splitter);
            if (input.channelMode === 'left') input.splitter.connect(input.gain, 0);
            else input.splitter.connect(input.gain, 1);
        } else {
             input.source.connect(input.gain); // Fallback for native mono sources
        }
        
        if (!input.panNode || !input.panNode.context) input.panNode = state.audioContext.createStereoPanner();
        input.panNode.pan.value = (input.pan / 5.0) - 1.0;
        
        input.gain.connect(input.panNode);
        
        if (input.monitor) {
             try { input.panNode.connect(this.inputBus); } catch(e) {}
        } 
        // If not monitoring, simply do not connect. Previous disconnect calls handle cleanup.
        
        if (!input.analyser) {
             input.analyser = state.audioContext.createAnalyser();
             input.analyser.fftSize = 1024;
             input.analyserData = new Float32Array(1024);
        }
        input.gain.connect(input.analyser);
    }
    
    static rebuildMasterChain(fadeInEffectName = null, mixTimeMs = 0) {
        if (!this.inputBus) return;

        // Synchronous rebuild during fade-out ramp to eliminate silence gap.
        // The fade runs on the audio thread, so the main thread is free to
        // rebuild the chain while it happens — no setTimeout needed.
        const now = AudioEngine.currentTime;
        const FADE_MS = 20;

        // 1. Schedule fade-out on audio thread (runs independently)
        if (this.masterGain) {
            AudioEngine.scheduledFade(this.masterGain, 0, now, FADE_MS);
        }

        // 2. Detach the old chain exits. Effect internals stay wired so the
        // rebuild below can reuse delay lines and reverb tails instead of
        // destroying and recreating every effect on each toggle.
        const oldEffects = this.masterChain.nodes || {};
        if (this.helperGraph) {
            this.helperGraph.detachEffects(oldEffects);
        } else {
            Object.values(oldEffects).forEach(group => {
                 if (Array.isArray(group)) group.forEach(n => { try {n.disconnect()} catch(e){} });
            });
        }
        this.masterChain.nodes = {};

        // 3. Build new chain, reusing effect graphs where possible
        let lastNode = this.inputBus;
        this.helperGraph.loop.params = this.masterParams;

        for (const char of this.masterSignalChain) {
            const fxName = this.helperGraph._getEffectByChar(char);
            if (fxName && this.masterEffectsState[fxName]) {
                const cached = oldEffects[fxName];
                let res;
                if (Array.isArray(cached) && cached.chainExit) {
                    const entry = cached.chainEntry;
                    if (entry) lastNode.connect(entry);
                    if (cached.chainDry) lastNode.connect(cached.chainDry);
                    res = { output: cached.chainExit, nodes: cached };
                    delete oldEffects[fxName];
                } else {
                    res = this.helperGraph._createEffectNode(fxName, lastNode);
                }
                lastNode = res.output;
                this.masterChain.nodes[fxName] = res.nodes;

                if (fxName === fadeInEffectName && mixTimeMs > 20) {
                    EffectManager.applyMixInFade(res.nodes, fxName, mixTimeMs, this.masterParams);
                }
            }
        }

        // 4. Destroy whatever the new chain did not reuse
        if (this.helperGraph) this.helperGraph.destroyEffects(oldEffects);

        // Ensure the monitor gain and the pre-fader record tap exist
        if (!this.masterGain) {
            this.masterGain = state.audioContext.createGain();
        }
        if (!this.recordTap) {
            this.recordTap = state.audioContext.createGain();
        }

        // Post-FX signal feeds the record tap first, then the monitor fader.
        // Recorders tap `recordTap`, so moving the INPUT BUS fader changes
        // monitoring only, never the recorded level.
        try { this.recordTap.disconnect(); } catch(e){}
        this.recordTap.connect(this.masterGain);
        this.recordTap.connect(this.masterAnalyser);

        try { this.masterGain.disconnect(); } catch(e){}
        AudioEngine.connectToMaster(this.masterGain);

        // Restore Recorder Connection if active (pre-fader)
        if (state.isRecording && state.loopRecorder) {
            try { this.recordTap.connect(state.loopRecorder); } catch(e){}
        } else if (window.LoopManager) {
            // The idle dynamic pre-buffer also taps the record bus.
            LoopManager.reattachDynamicPreBuffer();
        }

        // Restore Master Recording Connection (pre-fader)
        if (state.masterRecording && state.inputDestination) {
            try { this.recordTap.connect(state.inputDestination); } catch(e){}
        }

        try { this.inputBus.disconnect(this.recordTap); } catch(e){}

        lastNode.connect(this.recordTap);
        this.masterChain.end = this.recordTap;

        // 4. Schedule fade-in to start when fade-out completes
        const fadeInStart = now + FADE_MS / 1000;
        this.masterGain.gain.setValueAtTime(0, fadeInStart);
        AudioEngine.scheduledFade(this.masterGain, this.masterVolume, fadeInStart, FADE_MS);
    }

    static updateMasterNode(effectType, param, value, now) {
        const nodes = this.masterChain.nodes[effectType];
        if (!nodes) return; 
        // updateLoopNode can splice a missing auto-pan stage into a live chain, and it
        // reaches for that helper through the loop's graph. The input bus has no
        // AudioGraph of its own, so hand it the shared builder that made these nodes.
        const mockLoop = {
            graph: {
                nodes: { effects: this.masterChain.nodes },
                _addAutoPanToWet: (wet, output, rate, depth, arr) => this.helperGraph?._addAutoPanToWet(wet, output, rate, depth, arr)
            },
            params: this.masterParams
        };
        
        EffectManager.updateLoopNode(mockLoop, effectType, param, value, now);
    }

    static toggleMonitor(id = -1) {
        if (id >= 0) {
            const input = state.inputs[id];
            if (!input) return;
            input.monitor = !input.monitor;

            if (input.panNode && this.inputBus) {
                if (input.monitor) {
                    try { input.panNode.connect(this.inputBus); } catch(e) {}
                } else {
                    try { input.panNode.disconnect(this.inputBus); } catch(e) {}
                }
            }
        }
        this.renderUI();
        if (window.MasterMixManager) MasterMixManager.updateMuteSoloUI();
    }

    static toggleMonitorAll() {
        const allOn = state.inputs.length > 0 && state.inputs.every(i => i.monitor);
        const targetState = !allOn;
        state.inputs.forEach(input => {
            input.monitor = targetState;
            if (input.panNode && this.inputBus) {
                if (targetState) {
                    try { input.panNode.connect(this.inputBus); } catch(e) {}
                } else {
                    try { input.panNode.disconnect(this.inputBus); } catch(e) {}
                }
            }
        });
        this.renderUI();
        if (window.MasterMixManager) MasterMixManager.updateMuteSoloUI();
    }

    static toggleEffect(effectName) {
        EffectManager.handleEffectToggleFade(this, 'input', effectName);
    }

    static toggleDroneRec() {
        this.droneRecord = !this.droneRecord;
        if (DroneSynth.bus) {
            DroneSynth.bus.disconnect();
            if (this.droneRecord) {
                if (this.inputBus) DroneSynth.bus.connect(this.inputBus);
            } else {
                AudioEngine.connectToMaster(DroneSynth.bus);
            }
        }
        this.renderUI();
    }

    static setVolume(id, val) {
        const input = state.inputs[id];
        // Ensure audio context is awake if user interacts with mixer first
        if (state.audioContext && state.audioContext.state === 'suspended') AudioEngine.resume();
        if (input) {
            input.volume = parseFloat(val);
            if (input.gain) {
                const now = AudioEngine.currentTime;
                AudioEngine.scheduledFade(input.gain, input.volume, now, 20);
            }
            const d = document.getElementById(`in-vol-val-${id}`);
            if(d) d.textContent = input.volume.toFixed(2);
            const normSlider = document.getElementById(`in-vol-slider-${id}`);
            if (normSlider && document.activeElement !== normSlider) normSlider.value = input.volume;
            if(window.MasterMixManager) MasterMixManager.updateFader('in', id, input.volume);
        }
    }
    
    static setMasterVolume(val) {
        this.masterVolume = parseFloat(val);
        if (this.masterGain) {
            const now = AudioEngine.currentTime;
            AudioEngine.scheduledFade(this.masterGain, this.masterVolume, now, 20);
        }
        const d = document.getElementById('in-master-vol-val');
        if(d) d.textContent = `Vol ${this.masterVolume.toFixed(2)}`;
        const hint = document.getElementById('in-monitor-hint');
        if (hint) {
            const muted = this.masterVolume <= 0.0001 && state.inputs.some(i => i.monitor);
            hint.style.display = muted ? '' : 'none';
        }
        const normSlider = document.getElementById('in-master-vol-slider');
        if (normSlider && document.activeElement !== normSlider) normSlider.value = this.masterVolume;
    }

    static setPan(id, val) {
        const input = state.inputs[id];
        // Ensure audio context is awake if user interacts with mixer first
        if (state.audioContext && state.audioContext.state === 'suspended') AudioEngine.resume();
        if (input) {
            input.pan = parseFloat(val);
            if (input.panNode) {
                const now = AudioEngine.currentTime;
                AudioEngine.scheduledFade(input.panNode.pan, (input.pan / 5) - 1, now, 20);
            }
            const d = document.getElementById(`in-pan-val-${id}`);
            if(d) d.textContent = input.pan;
        }
    }

    // Handle Channel Mode Selection
    static setChannelMode(id, mode) {
        const input = state.inputs[id];
        if (!input) return;
        this.stopChannelDetect(input);
        input.channelModeUserSet = true;
        input.autoChannelMode = null;
        if (input.channelMode !== mode) {
            input.channelMode = mode;
            this.rebuildInputGraph(id); // Re-route audio without re-requesting stream
        }
        this.renderUI();
    }

    static renameInput(id) {
        const input = state.inputs[id];
        if (!input) return;
        const current = input.name || '';
        const newName = prompt(`Name for Input ${id + 1}:`, current);
        if (newName === null) return; // Cancelled
        input.name = newName.trim();
        this.renderUI();
    }

    // Interfaces like the Topping E2x2 deliver inputs 1+2 as one stereo pair;
    // if the signal sits on only one side, route that channel through (mono,
    // centred) instead of leaving it hard-panned. Runs for a few seconds after
    // init unless the user already picked a mode manually.
    static detectActiveChannel(input) {
        this.stopChannelDetect(input);
        if (!input.source || input.source.channelCount < 2 || input.channelModeUserSet) return;

        const ctx = state.audioContext;
        const split = ctx.createChannelSplitter(2);
        const anL = ctx.createAnalyser(); anL.fftSize = 1024;
        const anR = ctx.createAnalyser(); anR.fftSize = 1024;
        input.source.connect(split);
        split.connect(anL, 0);
        split.connect(anR, 1);
        input._chDetectNodes = { split, anL, anR };

        const bufL = new Float32Array(anL.fftSize);
        const bufR = new Float32Array(anR.fftSize);
        const peak = buf => {
            let m = 0;
            for (let i = 0; i < buf.length; i++) {
                const v = buf[i] < 0 ? -buf[i] : buf[i];
                if (v > m) m = v;
            }
            return m;
        };

        let polls = 0, runL = 0, runR = 0, runBoth = 0;
        input._chDetect = setInterval(() => {
            if (!input.source) { this.stopChannelDetect(input); return; }
            anL.getFloatTimeDomainData(bufL);
            anR.getFloatTimeDomainData(bufR);
            const l = peak(bufL), r = peak(bufR);
            polls++;

            if (l > 0.02 && l >= r * 6)      { runL++; runR = 0; runBoth = 0; }
            else if (r > 0.02 && r >= l * 6) { runR++; runL = 0; runBoth = 0; }
            else if (l > 0.02 && r > 0.02)   { runBoth++; runL = 0; runR = 0; }
            else                             { runL = Math.max(0, runL - 1); runR = Math.max(0, runR - 1); }

            let decision = null;
            if (runL >= 3) decision = 'left';
            else if (runR >= 3) decision = 'right';
            else if (runBoth >= 5) decision = 'stereo'; // True stereo source: leave it alone

            if (decision || polls >= 50) { // ~4 s window
                this.stopChannelDetect(input);
                if (decision && decision !== 'stereo' && input.channelMode === 'stereo' && !input.channelModeUserSet) {
                    input.channelMode = decision;
                    input.autoChannelMode = decision;
                    this.rebuildInputGraph(input.id);
                    this.renderUI();
                    if (window.DebugManager && DebugManager.enabled) {
                        console.log(`[input ${input.id + 1}] auto-selected ${decision.toUpperCase()} channel (signal on one side only)`);
                    }
                }
            }
        }, 80);
    }

    static stopChannelDetect(input) {
        if (input._chDetect) { clearInterval(input._chDetect); input._chDetect = null; }
        const n = input._chDetectNodes;
        if (n) {
            try { n.split.disconnect(); } catch(e) {}
            try { n.anL.disconnect(); } catch(e) {}
            try { n.anR.disconnect(); } catch(e) {}
            input._chDetectNodes = null;
        }
    }

    static getRecordingNode() {
        // Post-FX, pre-monitor-fader bus tap. Falls back to masterGain for old
        // test harnesses that build a partial InputManager.
        return this.recordTap || this.masterGain;
    }
    
    static isAnyMonitored() {
        return state.inputs.some(i => i.monitor);
    }

    static async populateDeviceSelect(id) {
        const sel = document.getElementById(`in-dev-${id}`);
        const input = state.inputs[id];
        if (!sel || !input || input.type === 'system') return; // Skip for system tracks or missing input

        // Native mode: enumerate mono/stereo pairs of the input device that the
        // Rust engine opened. ASIO exposes one driver at a time, so every track
        // shares that device and only the channel pair differs.
        if (window.NativeAudio && NativeAudio.active) {
            const nativeSelect = document.getElementById('nativeInputSelect');
            const deviceLabel = nativeSelect && nativeSelect.selectedOptions[0]
                ? nativeSelect.selectedOptions[0].textContent
                : 'Native input';
            const channels = Math.max(1, (NativeAudio.info && NativeAudio.info.inputChannels) || 2);
            sel.innerHTML = '';
            const pairs = [];
            if (channels <= 2) {
                pairs.push({
                    left: 0,
                    right: channels > 1 ? 1 : 0,
                    label: channels > 1 ? 'Ch 1-2 (stereo)' : 'Ch 1 (mono)',
                });
            } else {
                for (let ch = 0; ch < channels; ch++) {
                    pairs.push({ left: ch, right: ch, label: `Ch ${ch + 1} (mono)` });
                }
                for (let ch = 0; ch + 1 < channels; ch += 2) {
                    pairs.push({ left: ch, right: ch + 1, label: `Ch ${ch + 1}-${ch + 2} (stereo)` });
                }
            }
            const current = input.deviceId || 'native:0-1';
            for (const pair of pairs) {
                const opt = document.createElement('option');
                opt.value = `native:${pair.left}-${pair.right}`;
                opt.textContent = `${deviceLabel} · ${pair.label}`;
                if (current === opt.value) opt.selected = true;
                sel.appendChild(opt);
            }
            return;
        }
        
        try {
             const devices = await navigator.mediaDevices.enumerateDevices();
             // The input may have been removed while enumeration was pending;
             // `input` is the track this select was built for.
             if (state.inputs[id] !== input) return;
             const inputDevices = devices.filter(d => d.kind === 'audioinput');
             sel.innerHTML = '';
             inputDevices.forEach((d, i) => {
                 const opt = document.createElement('option');
                 opt.value = d.deviceId;
                 opt.textContent = d.label || `Input ${i+1}`;
                 if (input.deviceId === d.deviceId) opt.selected = true;
                 sel.appendChild(opt);
             });
        } catch(e) {
            Log.warn('InputManager', 'Failed to enumerate audio devices:', e);
        }
    }

    static updateMeters() {
        const now = AudioEngine.currentTime;
        const renderLevel = (el, meter) => {
            if (!el) return;
            const text = UIManager.formatMeterLevel(meter);
            if (el._lastText !== text) {
                el.textContent = text;
                el._lastText = text;
            }
            el.classList.toggle('level-clipped', meter.clipped);
        };

        // Raw capture feedback must not wait for device-output latency.
        AudioEngine.readMeter(this.masterAnalyser, this.masterAnalyserData, this.masterPeak ||= {}, now, now);
        UIManager.renderMeter(document.getElementById('in-master-vu'), this.masterPeak);
        document.getElementById('in-master-vol-slider')?.classList.toggle('clipping-slider', this.masterPeak.clipped);
        renderLevel(document.getElementById('in-master-level'), this.masterPeak);

        state.inputs.forEach(inp => {
            // Keep measuring unmonitored capture and decaying disconnected inputs.
            AudioEngine.readMeter(inp.analyser, inp.analyserData, inp.peak ||= {}, now, now);
            UIManager.renderMeter(document.getElementById(`in-vu-${inp.id}`), inp.peak);
            UIManager.renderMeter(document.getElementById(`live_mm_vu_in_${inp.id}`), inp.peak);
            [`in-vol-slider-${inp.id}`, `mm_slider_in_${inp.id}`, `live_mm_slider_in_${inp.id}`].forEach(id => {
                document.getElementById(id)?.classList.toggle('clipping-slider', inp.peak.clipped);
            });
            renderLevel(document.getElementById(`in-level-${inp.id}`), inp.peak);
        });
    }

    static renderUI() {
        const container = document.getElementById('inputTracksContainer');
        if (!container) return;
        container.innerHTML = '';

        // Input init error banner (e.g. mic permission denied); retry via the add-source buttons below
        if (this.lastInputError) {
            const warn = document.createElement('div');
            warn.style.cssText = 'color:#ff0; background:#210; border:1px solid #630; padding:3px 6px; margin-bottom:4px; font-size:10px;';
            warn.textContent = `[!] ${this.lastInputError}`;
            container.appendChild(warn);
        }
        
        // Generate Global Presets Options for Input
        const globalOptions = Object.keys(state.globalPresets).map(name => 
            `<option value="GLOBAL:${name}" style="color:#0f0;">[FULL] ${name}</option>`
        ).join('');
        const chainOptions = Object.keys(state.fxPresets).map(k => 
            `<option value="${k}" ${state.fxPresets[k] === InputManager.masterSignalChain ? 'selected' : ''}>[CHAIN] ${k}</option>`
        ).join('');

        // 1. Render Input Rows
        state.inputs.forEach(inp => {
            const div = document.createElement('div');
            const isSys = inp.type === 'system';
            div.className = `mixer-row input-track-row${inp.monitor ? ' input-monitoring' : ' input-muted'}`;
            div.style.display = 'block'; // Override grid for this layout
            
            div.innerHTML = `
            <div style="display:flex; gap:4px; margin-bottom:2px; align-items:center;">
                <span id="in-label-${inp.id}" style="color:${inp.monitor ? '#0f0' : '#666'}; font-weight:bold; min-width:15px; max-width:60px; font-size:9px; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${inp.name || `Input ${inp.id + 1}`} (double-click to rename)" ondblclick="InputManager.renameInput(${inp.id})">${inp.name || (inp.id + 1)}</span>
                <select id="in-dev-${inp.id}" style="flex:1; font-size:9px;" ${isSys ? 'disabled' : ''} onchange="InputManager.changeDevice(${inp.id}, this.value)" aria-label="Input Device">
                    ${isSys ? '<option>APP/SYS AUDIO</option>' : ''}
                </select>
                ${inp.autoChannelMode ? `<span class="input-auto-channel" title="Automatically selected the ${inp.autoChannelMode} channel because the other side was silent.">AUTO ${inp.autoChannelMode === 'left' ? 'L' : 'R'}</span>` : ''}

                <span style="color:#888; font-size:8px;" aria-hidden="true">CH</span>
                <select style="width:38px; font-size:9px; text-align:center; background:#111; color:#ccc;" onchange="InputManager.setChannelMode(${inp.id}, this.value)" title="Input channel: L = left only, R = right only, ST = stereo. Auto-selects the channel with signal if the other is silent." aria-label="Input Channel Mode">
                    <option value="left" ${inp.channelMode==='left'?'selected':''}>L</option>
                    <option value="right" ${inp.channelMode==='right'?'selected':''}>R</option>
                    <option value="stereo" ${inp.channelMode==='stereo'?'selected':''}>ST</option>
                </select>
                <span id="in-level-${inp.id}" class="mixer-level">-∞ dBFS</span>
                <div id="in-vu-${inp.id}" class="mixer-vu ascii-vu-meter" role="meter" aria-label="Input ${inp.id + 1} level" style="flex:1;"></div>
            </div>
            <div style="display:flex; gap:2px; align-items:center; padding-left: 20px;">
                <input type="range" id="in-vol-slider-${inp.id}" class="mixer-slider" min="0" max="2" step="0.01" value="${inp.volume}" oninput="InputManager.setVolume(${inp.id}, this.value)" data-i18n-title="TIP_IN_VOL" style="width:50%;" aria-label="Input Volume">
                <span id="in-vol-val-${inp.id}" style="font-size:9px; width:25px; text-align:right;">${inp.volume.toFixed(2)}</span>
                
                <input type="range" class="mixer-slider" min="0" max="10" step="1" value="${inp.pan}" oninput="InputManager.setPan(${inp.id}, this.value)" data-i18n-title="TIP_IN_PAN" style="width:30px;" aria-label="Input Pan">
                <span id="in-pan-val-${inp.id}" style="font-size:9px; width:15px; text-align:right;">${inp.pan}</span>
                
                <button class="small ${inp.monitor?'btn-green':''}" onclick="InputManager.toggleMonitor(${inp.id})" aria-pressed="${inp.monitor}" title="Include this input in the input bus. Recording taps the bus pre-fader; the INPUT BUS fader controls monitoring." style="padding:0 4px; font-size:9px; width:54px; color:${inp.monitor?'#0f0':'#f00'}; border-color:${inp.monitor?'#0f0':'#444'}; font-weight:${inp.monitor?'bold':'normal'}">${inp.monitor ? 'BUS ON' : 'BUS OFF'}</button>
                <button class="small input-remove-btn" onclick="InputManager.removeInputTrack(${inp.id})" title="Remove this input source" aria-label="Remove input ${inp.id + 1}" style="padding:0 3px; font-size:9px;">DEL</button>
            </div>
            `;
            container.appendChild(div);
            this.populateDeviceSelect(inp.id);
        });

        // 2. Add Source Picker + Buttons (Below inputs)
        const addRow = document.createElement('div');
        // Column layout: the source picker and + ADD INPUT stay on one line,
        // and APP/SYS sits below it (it used to be pushed off screen when the
        // panel was narrow).
        addRow.style.cssText = 'display:flex; flex-direction:column; gap:4px; margin-top:5px; align-items:stretch;';
        const nativeMode = !!(window.NativeAudio && NativeAudio.active);
        addRow.innerHTML = `
            <div style="display:flex; gap:4px; align-items:center; min-width:0;">
                <select id="newInputDevice" style="flex:1; min-width:0; height:24px; font-size:9px;" aria-label="New input source"></select>
                <button onclick="InputManager.addSelectedInput('mic')" class="std-btn small btn-cyan" style="flex:0 0 auto;">+ ADD INPUT</button>
            </div>
            ${nativeMode ? '' : `<button onclick="InputManager.addInputTrack(null, 'system')" class="std-btn small btn-purple" style="width:100%;">+ APP/SYS</button>`}
        `;
        container.appendChild(addRow);

        const btnGrid = document.createElement('div');
        btnGrid.className = "std-btn-grid";
        btnGrid.style.marginTop = "5px";
        const anyBus = state.inputs.some(i => i.monitor);
        const allBus = state.inputs.length > 0 && state.inputs.every(i => i.monitor);
        btnGrid.innerHTML = `
            <button onclick="InputManager.toggleMonitorAll()" class="std-btn small" style="border-color:${anyBus ? '#0f0' : '#444'}; color:${anyBus ? '#0f0' : '#888'};">BUS ALL: ${allBus ? 'ON' : 'OFF'}</button>
            <button onclick="InputManager.toggleDroneRec()" class="std-btn small ${this.droneRecord ? 'btn-red' : ''}" style="border-color:${this.droneRecord ? '#f00' : '#444'}; color:${this.droneRecord ? '#f00' : '#888'};">DRONE REC: ${this.droneRecord ? 'ON' : 'OFF'}</button>
        `;
        container.appendChild(btnGrid);

        // 3. Separator
        const hr = document.createElement('hr');
        hr.style.cssText = "width:100%; border:0; border-bottom:1px dashed #444; margin: 8px 0;";
        container.appendChild(hr);

        // 4. Input Bus
        const masterDiv = document.createElement('div');
        masterDiv.className = 'mixer-master';
        
        let fxHtml = `
        <div style="display:flex; align-items:center; gap:5px; margin-top:5px; border-top:1px dashed #0ff; padding-top:4px;">
            <span style="flex-shrink: 0; font-weight: bold; color:#0ff; font-size:10px; cursor:pointer; text-decoration:underline;" onclick="EffectManager.setActiveTab('input-bus'); EffectManager.scrollToEffects();" title="Go to FX Controls">Chain:</span>
            <select style="font-size: 10px; width: 100px; max-width: 120px;"
                    onchange="EffectManager.setActiveTab('input-bus'); EffectManager.applyPresetToMic(this.value);"
                    onclick="event.stopPropagation()" aria-label="Input FX Chain Preset">
                <option value="">-- Custom --</option>
                ${globalOptions}
                ${chainOptions}
            </select>
            <input type="text" value="${this.masterSignalChain}" 
                   onfocus="EffectManager.setActiveTab('input-bus')"
                   onchange="EffectManager.setGlobalSignalChain(this.value); InputManager.renderUI();"
                   style="width: 80px; font-size: 10px; font-family: monospace; background: #000; color: #0ff; border: 1px solid #044; margin-left: 5px;" title="Manual FX Chain" aria-label="Input FX Chain Order">
            <a href="#mod-sync" onclick="document.getElementById('fxMixTimeSel').focus()" class="mixin-link" style="font-size:9px; color:#888; text-decoration:underline; margin-left:4px;">mixin time: ${state.fxMixTime || '2s'}</a>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:5px; margin-top:5px; justify-content: center;">`;

        const effectCharMap = {
            'B': { key: 'reverb', label: 'revB' },
            'V': { key: 'machineReverb', label: 'reVm' },
            'D': { key: 'delay', label: 'Dlay' },
            'A': { key: 'arpDelay', label: 'Arpd' },
            'T': { key: 'distortion', label: 'disTr' },
            'F': { key: 'fuzz', label: 'Fuzz' },
            'O': { key: 'overdrive', label: 'Odrv' },
            'C': { key: 'compressor', label: 'Comp' },
            'K': { key: 'dusk', label: 'dusK' },
            'Q': { key: 'eq', label: 'eQ' },
            'Z': { key: 'zigZ', label: 'zigZ' },
            'G': { key: 'griz', label: 'Griz' },
            'H': { key: 'harmony', label: 'Harm' }
        };

        // Filter valid chars and deduplicate based on current chain
        const uniqueChain = [...new Set(this.masterSignalChain.split(''))].join('');
        
        for (const char of uniqueChain) {
             let key, label, color;
             if (effectCharMap[char]) {
                 key = effectCharMap[char].key;
                 label = effectCharMap[char].label;
                 color = effectColors[key] || '#888';
             } else {
                 // Check custom
                 for (const [name, fx] of Object.entries(state.customEffects)) {
                    if (fx.code === char) {
                        key = name;
                        label = fx.name.substring(0,5);
                        color = fx.color || '#fff';
                        break;
                    }
                 }
             }
             
             if (key) {
                 const active = this.masterEffectsState[key];
                 fxHtml += `<span style="margin-right: 8px; color: ${color}; font-size:9px; white-space:nowrap;">
                    <input type="checkbox" ${active ? 'checked' : ''} onchange="InputManager.toggleEffect('${key}')" title="Toggle"> 
                    <span style="cursor:pointer; text-decoration:underline;" onclick="EffectManager.goToControl('input-bus', '${key}')" title="Go to Controls">${label}</span>
                 </span>`;
             }
        }
        fxHtml += `</div>`;

        masterDiv.innerHTML = `
            <div class="mixer-row" style="background:transparent; display:flex; align-items:center; gap:5px; padding: 5px; border: 1px dashed #0ff; margin-bottom: 5px;">
                <div class="mixer-label" style="font-weight:bold; color:#0ff; white-space:nowrap; font-size:12px;">${I18n.t('INPUT_BUS')}</div>
                <span id="in-master-level" class="mixer-level" style="color:#0ff;">-∞ dBFS</span>
                <div id="in-master-vu" class="mixer-vu ascii-vu-meter" role="meter" aria-label="Input bus level" style="flex:1;"></div>
                <span id="in-monitor-hint" style="color:#ff0; font-size:8px; white-space:nowrap; display:${(anyBus && this.masterVolume <= 0.0001) ? '' : 'none'};" title="Inputs are on the bus and will be recorded, but monitoring is muted.">MONITOR MUTED</span>
                <input type="range" id="in-master-vol-slider" class="mixer-slider" min="0" max="2" step="0.01" value="${this.masterVolume}" oninput="InputManager.setMasterVolume(this.value); EffectManager.setActiveTab('input-bus');" style="width:100px; height: 14px;" title="Input bus monitor level. Recording is pre-fader." aria-label="Input Bus Monitor Level">
                <span id="in-master-vol-val" style="font-size:10px; width:40px; text-align:right; color:#0ff;">Vol ${this.masterVolume.toFixed(2)}</span>
            </div>
            ${fxHtml}
        `;
        container.appendChild(masterDiv);

        // Ensure FX Tabs are updated
        if(window.UIManager && UIManager.renderEffectsTabs) UIManager.renderEffectsTabs();
        this.refreshInputPicker();
   }
}




// =============================================
// GLOBAL FUNCTIONS & INITIALIZATION
// =============================================

// --- Core Modules ---
window.App                = App;
window.AudioEngine        = AudioEngine;
window.I18n               = I18n;

// --- Managers & Systems ---
DroneSynth.PRESETS        = DRONE_PRESETS;
DroneSynth.SCALES         = DRONE_SCALES;
DroneSynth.SCALE_NAMES    = DRONE_SCALE_NAMES;
DroneSynth.SCALE_TUNING   = DRONE_SCALE_TUNING;
DroneSynth.SCALE_GROUPS   = DRONE_SCALE_GROUPS;
window.DroneSynth         = DroneSynth;
window.EffectManager      = EffectManager;
window.InputManager       = InputManager;
window.KeyMapManager      = KeyMapManager;
window.LoopManager        = LoopManager;
window.MasterMixManager   = MasterMixManager;
window.MetronomeScheduler = MetronomeScheduler;
window.ProjectManager     = ProjectManager;
window.SampleLab          = SampleLab;
window.SoloManager        = SoloManager;
window.SyncManager        = SyncManager;
window.TrackerManager     = TrackerManager;
window.UIManager          = UIManager;

// Bind start button click handler after function is defined
const initializePage = () => {
    const startBtn = document.getElementById('btn-start');
    if (startBtn) {
        startBtn.removeAttribute('onclick');
        startBtn.addEventListener('click', () => App.startApp('default'));
    }

    // Dynamic Versioning
    document.title = `ASCII Looper ${VERSION}`;
    const headerEl = document.getElementById('versionHeader');
    if (headerEl) headerEl.textContent = `ASCII Looper ${VERSION} © jorge salgueiro`;
    const overlayVer = document.getElementById('overlayVersion');
    if (overlayVer) overlayVer.textContent = `ASCII Looper ${VERSION} © jorge salgueiro`;
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializePage, { once: true });
} else {
    initializePage();
}

// <title>v0.76.01</title>
