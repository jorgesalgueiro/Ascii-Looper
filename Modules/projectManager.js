

// =============================================
// MODULE 6: PROJECT MANAGEMENT
// =============================================

class ProjectManager {
    /**
     * Helper to get a filesystem-safe project name.
     */
    static getSafeProjectName() {
        const nameEl = document.getElementById('projectName');
        const raw = (nameEl ? nameEl.value.trim() : '') || 'MyProject';
        return this._safePart(raw, 'MyProject');
    }

    /**
     * Project folder state (File System Access API).
     *
     * `_projectParentDir` is the location the user picked; `_projectDir` is the
     * project-named folder created inside it. The layout is always:
     *
     *   <chosen location>/<Project Name>/<Project_Name>.alp
     *   <chosen location>/<Project Name>/media/
     *   <chosen location>/<Project Name>/export/
     */
    static _projectParentDir = null;
    static _projectDir = null;
    static _projectFolderName = null;
    static _projectNameAtLoad = null;
    static _projectMediaDir = null;
    static _projectExportDir = null;
    static _projectFileName = null;
    static _folderApiBroken = false;
    static _saving = false;

    static get folderApiAvailable() {
        return !this._folderApiBroken &&
            typeof window !== 'undefined' &&
            typeof window.showDirectoryPicker === 'function';
    }

    /** Filesystem-safe fragment, keeping dots/hyphens/underscores. */
    static _safePart(value, fallback) {
        let text = String(value == null ? '' : value)
            .normalize('NFKD')
            .replace(/[^\w.\- ]+/g, '')
            .trim()
            .replace(/\s+/g, '_')
            .replace(/^\.+|\.+$/g, '');
        // Windows refuses these device names as files or folders.
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(text)) text = `_${text}`;
        return text.slice(0, 120) || fallback;
    }

    static _mediaName(kind, id, name, projectName) {
        return `${this._safePart(projectName, 'project')}_${kind}_${id}_${this._safePart(name, kind)}.wav`;
    }

    /**
     * Parse a value from a project file into a sane integer range. Projects can
     * be hand-edited or written by older builds, and a negative/NaN tempo grid
     * propagates into loop length, recording plans and scheduling.
     */
    static _clampInt(value, min, max, fallback) {
        if (typeof value === 'string' && value.trim() === '') return fallback;
        const parsed = Math.round(Number(value));
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(min, Math.min(max, parsed));
    }

    static _setStatus(text) {
        const element = document.getElementById('projectStatus');
        if (element) element.textContent = text || '';
    }

    static _exportName(filename) {
        const text = String(filename || 'export');
        const extMatch = /\.[A-Za-z0-9]+$/.exec(text);
        const ext = extMatch ? extMatch[0] : '';
        const base = text.slice(0, text.length - ext.length)
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/\s+/g, '_');
        return (base || 'export') + ext;
    }

    static async _writeFile(dir, name, data) {
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        try {
            await writable.write(data);
        } finally {
            await writable.close();
        }
    }

    /** Ask the user where the project folder should be created. */
    static async _pickParentDirectory(mode = 'readwrite') {
        return window.showDirectoryPicker({
            id: 'ascii-looper-project',
            mode,
            startIn: 'documents'
        });
    }

    static async _listProjectFiles(dir) {
        const names = [];
        for await (const [name, handle] of dir.entries()) {
            if (!handle || handle.kind !== 'file') continue;
            if (/\.alp$/i.test(name)) {
                names.push(name);
            } else if (/\.json$/i.test(name) && await this._isProjectJson(dir, name)) {
                // Old projects can be JSON files even when the extension is not
                // .alp. Do not mistake unrelated JSON (package.json, presets)
                // for a project.
                names.push(name);
            }
        }
        return names.sort((a, b) => a.localeCompare(b));
    }

    static async _isProjectJson(dir, name) {
        try {
            const handle = await dir.getFileHandle(name);
            const file = await handle.getFile();
            const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
            return !!data && typeof data === 'object' && (
                Array.isArray(data.loops) ||
                typeof data.projectName === 'string' ||
                data.bpm !== undefined
            );
        } catch (_) {
            return false;
        }
    }

    /**
     * Accept both layouts: a project folder (contains `.alp`/legacy `.json` +
     * `media/`) or a location containing project-named folders. Returns the
     * project folder, its name and the project files it holds, or null.
     */
    static async _resolveProjectFolder(root) {
        const direct = await this._listProjectFiles(root);
        if (direct.length) {
            return { dir: root, folderName: root.name || null, alpNames: direct };
        }

        const candidates = [];
        for await (const [name, handle] of root.entries()) {
            if (!handle || handle.kind !== 'directory') continue;
            const alpNames = await this._listProjectFiles(handle).catch(() => []);
            if (alpNames.length) candidates.push({ dir: handle, folderName: name, alpNames });
        }
        if (!candidates.length) return null;

        candidates.sort((a, b) => a.folderName.localeCompare(b.folderName));
        if (candidates.length === 1) return candidates[0];

        const list = candidates.map((c) => `${c.folderName}  (${c.alpNames.join(', ')})`);
        const answer = prompt(`Choose the project folder:\n${list.join('\n')}`, candidates[0].folderName);
        if (!answer) return null;
        return candidates.find((c) => c.folderName === answer) ||
            candidates.find((c) => c.alpNames.includes(answer)) ||
            candidates[0];
    }

    /**
     * Open (or create) `<parent>/<folderName>/` and point the media/export
     * handles at the folders inside it.
     */
    static async _openProjectFolder(parent, folderName, mode = 'readwrite') {
        const dir = await parent.getDirectoryHandle(folderName, { create: mode === 'readwrite' });
        this._projectParentDir = parent;
        this._projectDir = dir;
        this._projectFolderName = folderName;
        this._projectMediaDir = mode === 'readwrite'
            ? await dir.getDirectoryHandle('media', { create: true })
            : await dir.getDirectoryHandle('media').catch(() => null);
        this._projectExportDir = mode === 'readwrite'
            ? await dir.getDirectoryHandle('export', { create: true })
            : null;
        return dir;
    }

    /** Forget the current project folder so the next save asks for a location. */
    static _clearProjectFolder() {
        this._projectParentDir = null;
        this._projectDir = null;
        this._projectFolderName = null;
        this._projectNameAtLoad = null;
        this._projectMediaDir = null;
        this._projectExportDir = null;
        this._projectFileName = null;
    }

    static async _exportDirectory() {
        if (!this._projectDir) return null;
        if (!this._projectExportDir) {
            this._projectExportDir = await this._projectDir.getDirectoryHandle('export', { create: true });
        }
        return this._projectExportDir;
    }

    static _downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        if (link.style) link.style.display = 'none';
        if (document.body && document.body.appendChild) document.body.appendChild(link);
        link.click();
        setTimeout(() => {
            URL.revokeObjectURL(url);
            link.remove();
        }, 100);
    }

    static _blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    }

    /**
     * Decode an inline project WAV without `fetch(data:...)`: the packaged
     * app's CSP has no `data:` in `connect-src`, so the fetch was rejected and
     * old single-file projects loaded with silent loops. `atob` is available in
     * every supported webview and avoids the network path entirely.
     */
    static _base64ToArrayBuffer(base64) {
        const raw = String(base64 || '').replace(/^data:[^,]*,/, '');
        let binary;
        if (typeof atob === 'function') {
            binary = atob(raw);
        } else {
            // Fallback for test VMs and webviews without atob.
            const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
            let out = '';
            let buffer = 0;
            let bits = 0;
            for (let i = 0; i < raw.length; i += 1) {
                const char = raw[i];
                if (char === '=') break;
                const value = alphabet.indexOf(char);
                if (value < 0) continue;
                buffer = (buffer << 6) | value;
                bits += 6;
                if (bits >= 8) {
                    bits -= 8;
                    out += String.fromCharCode((buffer >> bits) & 0xFF);
                }
            }
            binary = out;
        }
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }

    /**
     * Write an export next to the project (`<project>/export/`), or fall back
     * to a browser download when no project folder is active.
     */
    static async saveBlobToExport(blob, filename) {
        const name = this._exportName(filename);
        try {
            const dir = await this._exportDirectory();
            if (dir) {
                await this._writeFile(dir, name, blob);
                this._setStatus(`Export → ${name}`);
                return true;
            }
        } catch (error) {
            console.warn('ProjectManager: export folder write failed, downloading instead.', error);
        }
        this._downloadBlob(blob, filename);
        this._setStatus(`Downloaded ${filename}`);
        return false;
    }

    static async readMediaFile(relPath) {
        if (!this._projectMediaDir) throw new Error('Project media folder is not available');
        const name = String(relPath || '').replace(/^media[\\/]/, '');
        const handle = await this._projectMediaDir.getFileHandle(name);
        const file = await handle.getFile();
        return file.arrayBuffer();
    }

    /**
     * Saves the entire project state, including audio, to a JSON file.
     */
    static async save(saveAs = false) {
        if (this._saving || this._loading) return;
        this._saving = true;
        let saveBtns = [];
        try {
            const safeName = this.getSafeProjectName();
            const userInput = prompt("Save Project As:", safeName);
            if (userInput === null) return; // User cancelled
            const projectName = userInput.trim() || safeName;
            const nameInput = document.getElementById('projectName');
            if (nameInput) nameInput.value = projectName;
            const fileBase = this._safePart(projectName, 'MyProject');

            let dir = null;
            let mediaDir = null;
            if (this.folderApiAvailable) {
                const loadedBase = this._projectNameAtLoad;
                const folderChanged = loadedBase != null
                    ? fileBase !== loadedBase
                    : this._projectFolderName !== fileBase;
                // Only ask for a location when there is no project folder yet,
                // on Save As, or when a rename needs a sibling folder.
                const needParent = !this._projectDir || saveAs ||
                    (folderChanged && !this._projectParentDir);
                try {
                    if (needParent) {
                        this._projectParentDir = await this._pickParentDirectory('readwrite');
                    }
                    if (!this._projectDir || saveAs || folderChanged) {
                        dir = await this._openProjectFolder(this._projectParentDir, fileBase, 'readwrite');
                    } else {
                        dir = this._projectDir;
                        // A project folder loaded from disk may predate media/.
                        if (!this._projectMediaDir) {
                            this._projectMediaDir = await dir
                                .getDirectoryHandle('media', { create: true })
                                .catch(() => null);
                        }
                    }
                    mediaDir = this._projectMediaDir;
                    this._projectNameAtLoad = fileBase;
                } catch (error) {
                    if (error && error.name === 'AbortError') return;
                    // Some webviews expose the API but block it. Fall back to
                    // the single-file download instead of failing the save.
                    this._folderApiBroken = true;
                    dir = null;
                    mediaDir = null;
                    console.warn('ProjectManager: folder picker unavailable, saving a single .alp file.', error);
                }
            }
            
            saveBtns = document.querySelectorAll('#btnSaveProj');
            saveBtns.forEach(btn => {
                btn.dataset.origText = btn.textContent;
                btn.textContent = "SAVING...";
                btn.disabled = true;
                btn.setAttribute('aria-busy', 'true');
            });

            // A take that is still recording would not be in loop.audioBuffer
            // yet. Commit it before serializing so the saved project can
            // recreate every loop.
            if (typeof LoopManager !== 'undefined' && state.isRecording &&
                typeof LoopManager.finalizeRecording === 'function') {
                await LoopManager.finalizeRecording();
            }

            const loopsData = await Promise.all(state.loops.map(async loop => {
                const entry = {
                    id: loop.id,
                    name: loop.name,
                    state: (loop.audioBuffer ? 'stopped' : 'empty'),
                    duration: loop.duration,
                    volume: loop.volume,
                    muted: loop.muted,
                    pan: loop.pan,
                    playbackRate: loop.playbackRate,
                    feedback: loop.feedback,
                    startDelay: loop.startDelay,
                    signalChain: loop.signalChain,
                    effects: {...loop.effects},
                    activePresets: loop.activePresets,
                    originalBpm: loop.originalBpm,
                    dynamicRecorded: loop.dynamicRecorded,
                    params: loop.params, // Include loop specific effect params
                    audioFile: null,
                    audioWavBase64: null
                };
                if (loop.audioBuffer) {
                    const wavBuffer = AudioEngine.bufferToWAV(loop.audioBuffer);
                    if (mediaDir) {
                        const fileName = this._mediaName('loop', loop.id, loop.name, fileBase);
                        await this._writeFile(mediaDir, fileName, new Blob([wavBuffer], { type: 'audio/wav' }));
                        entry.audioFile = `media/${fileName}`;
                    } else {
                        entry.audioWavBase64 = await this._blobToBase64(new Blob([wavBuffer]));
                    }
                }
                return entry;
            }));

            // The tracker's S columns and the mixer both address these pads, so their audio
            // has to travel with the project or a reload sequences one-shots that are gone.
            const samplersData = await Promise.all(state.samplers.map(async sampler => {
                const entry = {
                    id: sampler.id,
                    name: sampler.name,
                    speed: sampler.speed,
                    volume: sampler.volume,
                    pan: sampler.pan,
                    muted: sampler.muted,
                    isLooping: sampler.isLooping,
                    audioFile: null,
                    audioWavBase64: null
                };
                if (sampler.buffer) {
                    const wavBuffer = AudioEngine.bufferToWAV(sampler.buffer);
                    if (mediaDir) {
                        const fileName = this._mediaName('sampler', sampler.id, sampler.name, fileBase);
                        await this._writeFile(mediaDir, fileName, new Blob([wavBuffer], { type: 'audio/wav' }));
                        entry.audioFile = `media/${fileName}`;
                    } else {
                        entry.audioWavBase64 = await this._blobToBase64(new Blob([wavBuffer]));
                    }
                }
                return entry;
            }));

            const projectData = {
                version: VERSION,
                projectName: projectName,
                
                // Sync State
                bpm: state.bpm,
                fxMixTime: state.fxMixTime,
                timeSig: state.timeSig,
                bars: state.bars,
                syncEnabled: state.syncEnabled,
                syncMode: state.syncMode,
                dynamicSnapWindow: state.dynamicSnapWindow,
                dynamicStartQuantize: state.dynamicStartQuantize,
                inputLatencyMs: state.inputLatencyMs, // Save manual latency correction
                autoPlayAfterRecord: state.autoPlayAfterRecord,
                autoRecordNext: state.autoRecordNext,
                metronomeVolume: state.metronome.volume,
                countIn: state.countIn, // Save Count-In preferences
                
                // Master Input State
                inputParams: InputManager.masterParams,
                inputChain: InputManager.masterSignalChain,
                inputEffectsState: InputManager.masterEffectsState,
                inputActivePresets: InputManager.activePresets,
                masterVolume: InputManager.masterVolume,
                // Master Bus State (house EQ, glue comp, master fader)
                masterFx: state.masterFx,
                masterMixVolume: state.masterMixVolume,
                // Input Tracks
                inputTracks: state.inputs.map(i => ({
                    id: i.id,
                    type: i.type || 'mic',
                    name: i.name || '',
                    volume: i.volume,
                    pan: i.pan,
                    monitor: i.monitor,
                    channelMode: i.channelMode,
                    deviceId: i.deviceId
                })),

                // Drone State
                drone: {
                    // Save User Presets that might have been added during session
                    userPresets: DroneSynth.PRESETS, 
                    instances: DroneSynth.instances.map(inst => ({
                        id: inst.id,
                        name: inst.name,
                    synthPreset: inst.synthPreset,
                        params: inst.params,
                        fxParams: inst.fxParams,
                        signalChain: inst.signalChain,
                        activePresets: inst.activePresets,
                        fxState: inst.fxState,
                        hold: inst.hold,
                        muted: inst.muted,
                        midiEnabled: inst.midiEnabled
                    }))
                },

                // Effects State
                effects: effects, // Save all global effect params
                customEffects: state.customEffects, // Save custom FX definitions

                // Tracker State
                tracker: {
                    playlist: state.tracker.playlist,
                    patterns: state.tracker.patterns,
                    loopColumns: MAX_LOOPS,
                    currentPatternIdx: state.tracker.currentPatternIdx,
                    mode: state.tracker.mode
                },
                keyMapping: {
                    ...state.keyMapping
                },
                
                // Loops
                loops: loopsData,
                samplers: samplersData,
                fxPresets: state.fxPresets,
                globalPresets: state.globalPresets,
                effectPresets: {
                    compressor: EffectManager.COMPRESSOR_PRESETS,
                    delay: EffectManager.DELAY_PRESETS,
                    distortion: EffectManager.DISTORTION_PRESETS,
                    fuzz: EffectManager.FUZZ_PRESETS,
                    overdrive: EffectManager.OVERDRIVE_PRESETS,
                    machineReverb: EffectManager.MACHINE_PRESETS,
                    arpDelay: EffectManager.ARPDELAY_PRESETS,
                    reverb: EffectManager.REVERB_PRESETS,
                    dusk: EffectManager.DUSK_PRESETS,
                    zigZ: EffectManager.ZIGZ_PRESETS,
                    griz: EffectManager.GRIZ_PRESETS,
                    harmony: EffectManager.HARMONY_PRESETS,
                    eq: EffectManager.EQ_PRESETS
                }
            };
            projectData.mediaMode = mediaDir ? 'folder' : 'inline';
            const jsonString = JSON.stringify(projectData);
            if (dir) {
                const fileName = `${fileBase}.alp`;
                await this._writeFile(dir, fileName, jsonString);
                this._projectFileName = fileName;
                const folderName = this._projectFolderName || fileBase;
                this._setStatus(`Saved ${folderName}/${fileName} + media/`);
                console.info(`Project saved: ${folderName}/${fileName}${mediaDir ? ' (+ media/)' : ''}`);
            } else {
                this._downloadBlob(
                    new Blob([jsonString], { type: 'application/json' }),
                    `${safeName}.alp`
                );
                this._setStatus('Downloaded .alp (folder API unavailable)');
            }
        } catch (error) {
            Log.error('ProjectManager', 'Error saving project:', error);
            this._setStatus('Save failed');
            if (this.folderApiAvailable) {
                alert(`Could not save the project folder:\n${error && error.message ? error.message : error}`);
            }
        } finally {
            this._saving = false;
            saveBtns.forEach(btn => {
                btn.textContent = btn.dataset.origText;
                btn.disabled = false;
                btn.removeAttribute('aria-busy');
            });
        }
    }

    /**
     * Loads a project from a JSON file event (single-file fallback).
     */
    static _loading = false;

    static async load(event) {
        const file = event && event.target && event.target.files ? event.target.files[0] : null;
        if (!file) return;
        await this.loadSingleFile(file);
        if (event && event.target) event.target.value = '';
    }

    /**
     * Load one project file (old single `.alp`, legacy `.json`, or a folder
     * project's `.alp`) and forget any previously used project folder.
     */
    static async loadSingleFile(file) {
        if (!file || this._loading || this._saving) return;
        // Loading a single file must not silently route later exports into a
        // previously used project folder.
        this._clearProjectFolder();
        await this.loadFile(file);
    }

    /**
     * Opens the single-file picker directly. This is the path for old projects
     * that predate the folder layout (audio embedded as base64 in a `.alp`, or
     * legacy `.json` files). Falls back to the hidden <input> when the File
     * System Access file picker is unavailable.
     */
    static async loadFileDialog() {
        if (this._loading) return;
        if (typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function') {
            try {
                const handles = await window.showOpenFilePicker({
                    id: 'ascii-looper-project-file',
                    multiple: false,
                    types: [{
                        description: 'ASCII Looper project',
                        accept: { 'application/json': ['.alp', '.json'] }
                    }]
                });
                const handle = handles && handles[0];
                if (handle) await this.loadSingleFile(await handle.getFile());
                return;
            } catch (error) {
                if (error && error.name === 'AbortError') return;
                Log.warn('ProjectManager', 'File picker failed, using the file input:', error);
            }
        }
        const input = document.getElementById('loadFile');
        if (input) input.click();
    }

    /**
     * Loads a project folder (project `.alp` + `media/`) when the File System
     * Access API is available; otherwise opens the single-file input. The user
     * may select either the project folder itself or the location that holds
     * project-named folders.
     */
    static async loadDialog() {
        if (this._loading) return;
        // A save assembles its file from live state across awaits; loading now
        // would mix the old project's media with the new project's settings.
        if (this._saving) {
            Log.warn('ProjectManager', 'Save in progress, ignoring load.');
            return;
        }
        if (!this.folderApiAvailable) {
            const input = document.getElementById('loadFile');
            if (input) input.click();
            return;
        }
        let dir;
        try {
            dir = await window.showDirectoryPicker({
                id: 'ascii-looper-project',
                mode: 'readwrite',
                startIn: 'documents'
            });
        } catch (error) {
            if (error && error.name === 'AbortError') return;
            Log.error('ProjectManager', 'Folder picker failed:', error);
            return;
        }

        let resolved;
        try {
            resolved = await this._resolveProjectFolder(dir);
        } catch (error) {
            Log.error('ProjectManager', 'Could not read project folder:', error);
            return;
        }
        if (!resolved) {
            this._setStatus('No project file in that folder — opening the file picker');
            alert('No .alp or .json project file found in the selected folder. Opening the file picker instead.');
            await this.loadFileDialog();
            return;
        }

        const base = (resolved.folderName || '').toLowerCase();
        let chosen = resolved.alpNames.find(
            (name) => base && name.toLowerCase() === `${base}.alp`
        ) || resolved.alpNames.find(
            (name) => base && name.toLowerCase() === `${base}.json`
        ) || resolved.alpNames[0];
        if (resolved.alpNames.length > 1) {
            const answer = prompt(`Choose the project file:\n${resolved.alpNames.join('\n')}`, chosen);
            if (!answer) return;
            chosen = resolved.alpNames.includes(answer)
                ? answer
                : resolved.alpNames.find((name) => name === `${answer}.alp`) ||
                  resolved.alpNames.find((name) => name === `${answer}.json`) || chosen;
        }

        try {
            const handle = await resolved.dir.getFileHandle(chosen);
            const file = await handle.getFile();
            this._projectDir = resolved.dir;
            this._projectParentDir = resolved.dir === dir ? null : dir;
            this._projectFolderName = resolved.folderName;
            this._projectFileName = chosen;
            this._projectMediaDir = await resolved.dir.getDirectoryHandle('media').catch(() => null);
            this._projectExportDir = null;
            await this.loadFile(file);
        } catch (error) {
            Log.error('ProjectManager', 'Error loading project folder:', error);
            alert(`Could not load the project:\n${error && error.message ? error.message : error}`);
        }
    }

    static async loadFile(file) {
        if (this._loading || this._saving) {
            Log.warn('ProjectManager', 'Load already in progress or a save is running, ignoring.');
            return;
        }
        this._loading = true;

        document.body.style.cursor = 'wait';

        try {
            const text = await file.text();
            const data = JSON.parse(text.replace(/^\uFEFF/, ''));
            
            if (!data || typeof data !== 'object') {
                throw new Error("Invalid project file");
            }
            // Remember the saved name so an unchanged SAVE overwrites the file
            // in the folder it came from, even when that folder was named
            // differently by an older build.
            this._projectNameAtLoad = this._safePart(data.projectName || '', 'MyProject');
            if (data.tracker && data.tracker.patterns !== undefined) {
                TrackerManager.validatePatterns(data.tracker.patterns);
            }

            // Projects saved in folder mode reference media/<file>.wav.
            const needsMedia = (Array.isArray(data.loops) && data.loops.some((loop) => loop.audioFile)) ||
                (Array.isArray(data.samplers) && data.samplers.some((sampler) => sampler.audioFile));
            if (needsMedia && !this._projectMediaDir) {
                if (this.folderApiAvailable) {
                    try {
                        const picked = await window.showDirectoryPicker({
                            id: 'ascii-looper-project',
                            mode: 'readwrite',
                            startIn: 'documents'
                        });
                        const resolved = await this._resolveProjectFolder(picked);
                        if (!resolved) {
                            throw new Error('No .alp project found in the selected folder.');
                        }
                        this._projectDir = resolved.dir;
                        this._projectParentDir = resolved.dir === picked ? null : picked;
                        this._projectFolderName = resolved.folderName;
                        this._projectMediaDir = await resolved.dir.getDirectoryHandle('media');
                    } catch (error) {
                        throw new Error('This project stores audio in a media/ folder. Load the project folder so the media can be read.');
                    }
                } else {
                    throw new Error('This project stores audio in a media/ folder; loading it needs a Chromium-based browser.');
                }
            }

            // Ensure AudioContext is ready before restoring buffers
            if (state.audioContext && state.audioContext.state === 'suspended') await AudioEngine.resume();

            // Check for track count mismatch
            while (data.loops && data.loops.length > MAX_LOOPS && MAX_LOOPS < 20) {
                LoopManager.addTracks();
            }

            // Stop all current playback and recording
            try { if (window.SampleLab && SampleLab.stopPreview) SampleLab.stopPreview(); } catch (_) {}
            if (window.DroneSynth) DroneSynth.stopAll();
            LoopManager.stopAll();
            if (window.TrackerManager && state.tracker.isPlaying) {
                TrackerManager.togglePlay(); // Stop tracker scheduler before tearing down state
            }
            if (state.masterRecording) {
                await App.toggleMasterRecording(); // Stop master recording safely
            }
            // Loading a new project must not let the previous session's take
            // finalize into a loop after the new state is installed.
            if (window.LoopManager && LoopManager.waitForRecordingToFinish) {
                await LoopManager.waitForRecordingToFinish();
            }

            // Clean up existing custom effects to avoid dirty state conflicts
            if (state.customEffects) {
                Object.keys(state.customEffects).forEach(key => {
                    delete effects[key];
                    delete FACTORY_EFFECTS[key];
                });
                state.customEffects = {};
            }

            // --- Restore State ---
            
            // Project Name
            const nameInput = document.getElementById('projectName');
            if (nameInput) nameInput.value = data.projectName || '';
			
			// Update UI Inputs *before* calling updateSettings so we don't overwrite state with defaults
            const loadedSig = (data.timeSig && typeof data.timeSig === 'object') ? data.timeSig : {};
            const safeNum = ProjectManager._clampInt(loadedSig.num, 1, 32, 4);
            const safeDen = ProjectManager._clampInt(loadedSig.den, 1, 32, 4);
            const safeBpmRaw = (data.bpm === null || data.bpm === undefined || data.bpm === '')
                ? NaN : Number(data.bpm);
            // Tempo is fractional (the sync engine reads it with parseFloat),
            // so clamp it as a number instead of rounding it to an integer.
            const safeBpm = Number.isFinite(safeBpmRaw) ? Math.max(10, Math.min(999, safeBpmRaw)) : 120;
            const safeBars = ProjectManager._clampInt(data.bars, 1, 64, 2);
            if(document.getElementById('bpmInput')) document.getElementById('bpmInput').value = safeBpm;
            if(document.getElementById('timeSigNum')) document.getElementById('timeSigNum').value = safeNum;
            if(document.getElementById('timeSigDen')) document.getElementById('timeSigDen').value = safeDen;
            if(document.getElementById('numBars')) document.getElementById('numBars').value = safeBars;

            state.fxMixTime = data.fxMixTime || '2s';
            if (document.getElementById('fxMixTimeSel')) document.getElementById('fxMixTimeSel').value = state.fxMixTime;
            EffectManager.updateFxMixTimeUI();

            // Sync Settings
            state.bpm = safeBpm;
            state.timeSig = { num: safeNum, den: safeDen };
            state.bars = safeBars;
            // Sync mode migration: new projects save syncMode; old ones only have syncEnabled
            if (data.syncMode) {
                state.syncMode = data.syncMode;
            } else {
                state.syncMode = (data.syncEnabled !== undefined && !data.syncEnabled) ? 'off' : 'static';
            }
            state.syncEnabled = state.syncMode !== 'off';
            state.dynamicSnapWindow = (data.dynamicSnapWindow !== undefined) ? data.dynamicSnapWindow : 0.1;
            state.dynamicStartQuantize = (data.dynamicStartQuantize !== undefined) ? data.dynamicStartQuantize : true;
            state.autoPlayAfterRecord = data.autoPlayAfterRecord !== false;
            // Reflect into the UI controls: SyncManager.updateSettings() reads them
            // back into state at the end of load and would otherwise restore
            // the stale on-screen values instead of the saved ones.
            const syncRadios = document.querySelectorAll('input[name="syncMode"]');
            if (syncRadios.length > 0) {
                syncRadios.forEach(r => r.checked = (r.value === state.syncMode));
            } else {
                // Legacy fallback: old checkbox
                const syncCb = document.getElementById('syncLoops');
                if (syncCb) syncCb.checked = state.syncEnabled;
            }
            // Dynamic options UI
            const snapSlider = document.getElementById('dynamicSnapWindow');
            if (snapSlider) snapSlider.value = state.dynamicSnapWindow;
            const snapVal = document.getElementById('dynamicSnapWindowVal');
            if (snapVal) snapVal.textContent = Math.round(state.dynamicSnapWindow * 1000) + 'ms';
            const startQCb = document.getElementById('dynamicStartQuantize');
            if (startQCb) startQCb.checked = state.dynamicStartQuantize;
            const dynPanel = document.getElementById('dynamicOptionsPanel');
            if (dynPanel) dynPanel.style.display = (state.syncMode === 'dynamic') ? '' : 'none';
            const autoPlayCb = document.getElementById('autoPlayAfterRecord');
            if (autoPlayCb) autoPlayCb.checked = state.autoPlayAfterRecord;
            state.autoRecordNext = data.autoRecordNext || false;
            if (document.getElementById('autoRecordNext')) document.getElementById('autoRecordNext').checked = state.autoRecordNext;
            if (data.metronomeVolume !== undefined) MetronomeScheduler.updateVolume(data.metronomeVolume);
            
            if (data.countIn && typeof data.countIn === 'object') {
                state.countIn = data.countIn;
            }
            // Update UI checkboxes (always, even if countIn came from existing state)
            if(document.getElementById('countInVisual')) document.getElementById('countInVisual').checked = state.countIn.visual;
            if(document.getElementById('countInAudio')) document.getElementById('countInAudio').checked = state.countIn.audio;
            
            // Restore Latency
            state.inputLatencyMs = ProjectManager._clampInt(data.inputLatencyMs, -200, 500, 0);
            const latSlider = document.getElementById('latencyCorrection');
            if (latSlider) latSlider.value = state.inputLatencyMs;

            // Restore Master Bus (house EQ, glue comp, master fader)
            if (data.masterFx || typeof data.masterMixVolume === 'number') {
                if (data.masterFx) {
                    // The EQ worklet and the compressor already exist, so the saved numbers
                    // go to their AudioParams through the same setters the sliders use.
                    Object.entries(data.masterFx.eq || {}).forEach(([key, value]) => AudioEngine.updateMasterEQ(key, value));
                    Object.entries(data.masterFx.comp || {}).forEach(([key, value]) => AudioEngine.updateMasterComp(key, value));
                }
                if (typeof data.masterMixVolume === 'number') MasterMixManager.setMasterMixVolume(data.masterMixVolume);
                // The console's sliders were built from the pre-load values, so the next
                // touch would jump the sound to whatever the slider still shows.
                MasterMixManager.render();
            }
            
            // Restore Tracker
            if (data.tracker) {
                state.tracker.playlist = (data.tracker.playlist && data.tracker.playlist.length > 0) ? data.tracker.playlist : [0];
                // A project saved before loopColumns existed still tells us its width:
                // one loop entry per strip was written whenever it was saved.
                const savedColumns = data.tracker.loopColumns ??
                    (Array.isArray(data.loops) && data.loops.length ? data.loops.length : MAX_LOOPS);
                state.tracker.patterns = TrackerManager.remapLoopColumns(
                    data.tracker.patterns || [{rows:16, data:{}}], savedColumns);
                if (data.tracker.currentPatternIdx !== undefined) state.tracker.currentPatternIdx = data.tracker.currentPatternIdx;
                    if (data.tracker.mode && (data.tracker.mode === 'pattern' || data.tracker.mode === 'song')) {
                        state.tracker.mode = data.tracker.mode;
                        const radios = document.getElementsByName('trkMode');
                        radios.forEach(r => r.checked = (r.value === state.tracker.mode));
                        TrackerManager.setMode(data.tracker.mode); // Ensure UI button text updates
                    }
                    TrackerManager.init();
                TrackerManager.renderSequence(); // Update UI input
                TrackerManager.selectPattern(state.tracker.currentPatternIdx);
            }

            // RESTORE CUSTOM EFFECTS FIRST (So loops can map them)
            if (data.customEffects) {
                for (const [name, fxDef] of Object.entries(data.customEffects)) {
                    // Register without prompting for new code (true)
                    try {
                        await EffectManager.registerCustomEffect(fxDef, true);
                    } catch (e) {
                        // One unusable effect must not cost the whole project; the
                        // missing-code warning below names the letter it lost.
                        Log.debug('ProjectManager', `Skipped custom effect '${name}':`, e.message);
                    }
                }
            }

        // Restore Drone State
        if (data.drone) {
            const dState = data.drone;
            // Restore user presets first if available
            if (dState.userPresets) {
                Object.assign(DroneSynth.PRESETS, dState.userPresets);
            }
            if (dState.instances) {
                DroneSynth.loadState(dState);
                DroneSynth.instances.forEach(inst => {
                    DroneSynth.rebuildFxChain(inst.id);
                    DroneSynth.renderFxToggles(inst.id); // UI Sync
                });
            }
            }

            // Verify missing effects in project dependencies
            const knownCodes = "QCTFODBVKAZGH" + Object.values(state.customEffects).map(e => e.code).join('');
            const usedChains = (data.loops || []).map(l => l.signalChain || "").concat(data.inputChain || "");
            const missingEffects = new Set();

            usedChains.forEach(chain => {
                if (!chain) return;
                for (const char of chain) {
                    if (!knownCodes.includes(char)) missingEffects.add(char);
                }
            });

            if (missingEffects.size > 0) {
                const missingList = Array.from(missingEffects).join(', ');
                alert(`WARNING: This project uses custom effects with codes [${missingList}] that are missing.\n\nPlease load the corresponding .afx files using 'LOAD FX' in the FX Chain Editor to hear the sound correctly.`);
            }

            // Effects Parameters
            if (data.effects && typeof data.effects === 'object') {
                // Merge loaded effects into default effects object
                for (const effectType in data.effects) {
                    if (effects[effectType]) {
                        Object.assign(effects[effectType], data.effects[effectType]);
                    }
            }
        }

            // Key Mapping
            const defaultMapping = {
                kbd: [
                    '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 
                    null, null, null, null, null, null, null, null, null, null,
                    'q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p',
                    '+', '-', '*'
                ],
                midi: new Array(33).fill(null).map((_, i) => (i < 10 ? 36+i : (i===30 ? 46 : (i===31 ? 47 : (i===32 ? 48 : null))))),
                gamepad: new Array(33).fill(null).map((_, i) => {
                    const defs = {0:2, 1:12, 2:1, 3:15, 4:13, 5:0, 6:14, 7:3, 8:8, 9:9, 30:4, 31:5, 32:6};
                    return defs[i] !== undefined ? defs[i] : null;
                })
            };
            
            const savedMap = data.keyMapping;
            if (savedMap) {
                const mergeArr = (saved, def) => {
                    if (!saved || !Array.isArray(saved)) return def;
                    const res = [...def];
                    for(let i=0; i<saved.length; i++) {
                        if (saved[i] !== undefined) res[i] = saved[i];
                    }
                    return res;
                };
                state.keyMapping = {
                    kbd: mergeArr(savedMap.kbd, defaultMapping.kbd).map(k => typeof k === 'string' ? k.toLowerCase() : k),
                    midi: mergeArr(savedMap.midi, defaultMapping.midi),
                    gamepad: mergeArr(savedMap.gamepad, defaultMapping.gamepad)
                };
            } else {
                state.keyMapping = defaultMapping;
            }
            try { localStorage.setItem('ascii_looper_keymap', JSON.stringify(state.keyMapping)); } catch(e) {}

           
            // FX Presets
            if (data.fxPresets) state.fxPresets = data.fxPresets; // Legacy
            if (data.globalPresets) {
                // Validate: only accept well-formed global preset entries
                const valid = Object.fromEntries(Object.entries(data.globalPresets).filter(([name, preset]) =>
                    typeof name === 'string' && name.trim() &&
                    preset && typeof preset === 'object' && !Array.isArray(preset) &&
                    typeof preset.chain === 'string' &&
                    preset.active && typeof preset.active === 'object' && !Array.isArray(preset.active) &&
                    preset.params && typeof preset.params === 'object' && !Array.isArray(preset.params)
                ));
                state.globalPresets = Object.keys(valid).length ? valid : JSON.parse(JSON.stringify(DEFAULT_GLOBAL_PRESETS));
            } else {
                state.globalPresets = JSON.parse(JSON.stringify(DEFAULT_GLOBAL_PRESETS));
            }

            if (data.effectPresets) {
                for (const [fxName, presets] of Object.entries(data.effectPresets)) {
                    const targetName = fxName === 'machineReverb' ? 'MACHINE_PRESETS' : fxName.toUpperCase() + '_PRESETS';
                    if (EffectManager[targetName]) {
                        EffectManager[targetName] = { ...EffectManager[targetName], ...presets };
                    }
                }
            }

            // Restore Master Input Bus
            if (data.inputParams) {
                for (const key in data.inputParams) {
                    if (InputManager.masterParams[key] && typeof InputManager.masterParams[key] === 'object') {
                        Object.assign(InputManager.masterParams[key], data.inputParams[key]);
                    } else {
                        InputManager.masterParams[key] = data.inputParams[key];
                    }
                }
            }
            if (data.inputChain) InputManager.masterSignalChain = data.inputChain;
            if (data.inputEffectsState) InputManager.masterEffectsState = data.inputEffectsState;
            if (data.inputActivePresets) InputManager.activePresets = data.inputActivePresets;
            if (data.masterVolume !== undefined) InputManager.setMasterVolume(data.masterVolume);
            
            // Restore Input Tracks
            state.inputs.forEach(i => { 
                InputManager.stopChannelDetect?.(i);
                if(i.stream) i.stream.getTracks().forEach(t=>t.stop());
                if(i.source) i.source.disconnect();
                if(i.panNode) i.panNode.disconnect();
                for (const node of [i.gain, i.analyser, i.splitter]) {
                    try { node?.disconnect(); } catch(e) {}
                }
            });
            state.inputs = [];

            if (data.inputTracks && Array.isArray(data.inputTracks)) {
                for(const trackData of data.inputTracks) {
                    const countBefore = state.inputs.length;
                    await InputManager.addInputTrack(trackData.deviceId, trackData.type || 'mic');
                    if (state.inputs.length <= countBefore) continue; // Track creation failed (e.g. permission denied)
                    const id = state.inputs.length - 1;
                    if (trackData.name) state.inputs[id].name = trackData.name;
                    InputManager.setVolume(id, trackData.volume ?? 1.0);
                    InputManager.setPan(id, trackData.pan ?? 5);
                    InputManager.setChannelMode(id, trackData.channelMode || 'stereo');
                    // Only toggle if saved state differs from default initialization state
                    if (trackData.monitor !== undefined && state.inputs[id].monitor !== trackData.monitor) {
                        InputManager.toggleMonitor(id);
                    }
                }
            } else {
                await InputManager.addInputTrack();
            }
            
            InputManager.rebuildMasterChain();
            InputManager.renderUI();

            EffectManager.refreshPresetDropdowns();
            // --- Restore Loops ---
            state.loops.forEach(l => l.clear()); // Clear existing
            if (data.loops && Array.isArray(data.loops)) {
                for (const loopData of data.loops) {
                    if (loopData.id >= 0 && loopData.id < MAX_LOOPS) {
                        try {
                            await this.restoreLoop(state.loops[loopData.id], loopData);
                        } catch (e) {
                            console.error(`Failed to restore loop ${loopData.id}, skipping.`, e);
                        }
                    }
                }
            }

            // --- Restore Samplers ---
            // Only when the file actually describes the pads: projects saved before this
            // key existed carry no samplers at all, and treating that as "empty" would
            // erase a live set's one-shots.
            if (Array.isArray(data.samplers)) {
                SamplerManager.soloId = -1;
                const savedPads = new Map(data.samplers.map(s => [s.id, s]));
                for (const sampler of state.samplers) {
                    try {
                        await this.restoreSampler(sampler, savedPads.get(sampler.id) || null);
                    } catch (e) {
                        console.error(`Failed to restore sampler ${sampler.id}, skipping.`, e);
                    }
                }
                SamplerManager.renderUI();
                if (window.MasterMixManager) MasterMixManager.render();
            }

            // --- Update UI ---
            // Regenerate reverb buffers for Input Bus and all Loops (IR is not saved in JSON)
            EffectManager.regenerateReverb('input-bus');
            state.loops.forEach(l => EffectManager.regenerateReverb(l.id));
            
            EffectManager.updateAllControlsUI(); // Update all sliders
            EffectManager.renderEffectsPanel(); // Update visible panel
            SyncManager.updateSettings();
            UIManager.renderLoops();
            UIManager.updateStatus();
            KeyMapManager.renderUI();
            KeyMapManager.updateManual();
			
            UIManager.updateExportButtons();
            
            this._setStatus(`Loaded ${data.projectName || 'project'}`);
            alert('Project loaded successfully!');
            
        } catch (error) {
            Log.error('ProjectManager', 'Error loading project:', error);
            this._setStatus('Load failed');
            if (typeof alert === 'function') {
                alert(`Could not load the project:\n${error && error.message ? error.message : error}`);
            }
        } finally {
            this._loading = false;
            document.body.style.cursor = 'default';
        }
    }

    /**
     * Helper to restore a single loop's data.
     */
    static async restoreLoop(loop, loopData) {
            if (!loop || !loopData) return;
            
            // Restore audio data
            if (loopData.audioFile || loopData.audioWavBase64) {
                try {
                    if (!state.audioContext) throw new Error('AudioContext not available');
                    let arrayBuffer;
                    if (loopData.audioFile) {
                        arrayBuffer = await this.readMediaFile(loopData.audioFile);
                    } else {
                        arrayBuffer = this._base64ToArrayBuffer(loopData.audioWavBase64);
                    }
                    loop.audioBuffer = await state.audioContext.decodeAudioData(arrayBuffer);
                    // No seam pass here: the WAV was encoded from a take that was already
                    // faded when it was recorded or imported, and this fade only attenuates,
                    // so replaying it every load grinds the attack and decay of every take
                    // down and writes the damage back into the next save.
                    loop.wavePeaks = UIManager.generateWaveformPeaks(loop.audioBuffer);
                    loop.duration = loopData.duration || loop.audioBuffer.duration;
                } catch (error) {
                    Log.error('ProjectManager', `Failed to restore loop ${loopData.id} WAV audio:`, error);
                    // Leave loop.audioBuffer null so the UI shows it as empty rather than
                    // silently presenting a loaded project with phantom audio.
                }
            }
            
            // Restore parameters
            loop.name = loopData.name || '';
            loop.volume = loopData.volume ?? 1.0;
            loop.muted = loopData.muted ?? false;
            loop.pan = loopData.pan ?? 5;
            loop.playbackRate = loopData.playbackRate ?? 1.0;
            loop.feedback = loopData.feedback ?? 0.80;
            loop.startDelay = loopData.startDelay || 0.0;
            loop.signalChain = loopData.signalChain || "QCATFODBVKZG";
            loop.originalBpm = loopData.originalBpm || state.bpm;
            loop.dynamicRecorded = loopData.dynamicRecorded === true;
            loop.state = (loop.audioBuffer) ? 'stopped' : 'empty';
            if (loopData.activePresets) loop.activePresets = loopData.activePresets;

            // Restore Params
            if (loopData.params) {
                loop.params = JSON.parse(JSON.stringify(effects)); // Initialize with safe defaults
                for (const key in loopData.params) {
                    if (loop.params[key]) {
                        Object.assign(loop.params[key], loopData.params[key]);
                    } else {
                        loop.params[key] = loopData.params[key];
                    }
                }
            } else {
                loop.params = JSON.parse(JSON.stringify(effects)); // Default if missing
            }
            
            if (loopData.effects) {
                Object.assign(loop.effects, loopData.effects);
            }
    }

    /**
     * Helper to restore a single sampler pad. A null samplerData clears the pad.
     */
    static async restoreSampler(sampler, samplerData) {
        if (!sampler) return;

        // A BufferSource keeps the buffer it was started with, so a pad still sounding
        // from the previous set would go on playing it under the new take and badge.
        SamplerManager.stop(sampler.id);

        let buffer = null;
        if (samplerData && (samplerData.audioFile || samplerData.audioWavBase64)) {
            try {
                if (!state.audioContext) throw new Error('AudioContext not available');
                let arrayBuffer;
                if (samplerData.audioFile) {
                    arrayBuffer = await this.readMediaFile(samplerData.audioFile);
                } else {
                    arrayBuffer = this._base64ToArrayBuffer(samplerData.audioWavBase64);
                }
                buffer = await state.audioContext.decodeAudioData(arrayBuffer);
            } catch (error) {
                console.error(`Error restoring sampler ${sampler.id} WAV audio:`, error);
            }
        }

        sampler.buffer = buffer;
        sampler.wavePeaks = buffer ? UIManager.generateWaveformPeaks(buffer) : null;
        sampler.name = (samplerData && samplerData.name) || `Sampler ${sampler.id + 1}`;
        sampler.speed = samplerData?.speed ?? 1.0;
        sampler.volume = samplerData?.volume ?? 0.8;
        sampler.pan = samplerData?.pan ?? 5;
        sampler.muted = samplerData?.muted ?? false;
        sampler.isMutedBySolo = false;
        sampler.isLooping = samplerData?.isLooping ?? true;
        sampler.state = buffer ? 'stopped' : 'empty';
    }

    /**
     * Exports a single loop as WAV.
     */
    static exportLoop(id) {
        const l = state.loops[id];
        if (!l || !l.audioBuffer) return;
        const loopName = (l.name || `Loop_${l.id + 1}`).replace(/[^a-z0-9]/gi, '_');
        const wavData = AudioEngine.bufferToWAV(l.audioBuffer);
        this.downloadWAV(wavData, `${loopName}_${Date.now()}.wav`);
    }

    static _exporting = false;

    static _suspendSharedEffectBuses(suspended) {
        if (typeof SharedEffectBus !== 'undefined' && typeof SharedEffectBus.setSuspended === 'function') {
            SharedEffectBus.setSuspended(!!suspended);
        }
    }

    /**
     * Exports both Dry and Wet signals for Loops and Drones via real-time hidden bouncing.
     */
    static async exportDryWet(type, id) {
        if (this._exporting) return alert('An export is already in progress.');
        this._exporting = true;
        // The bounce duration can exceed 30 seconds. Release only after its
        // recorder/decode finishes; an unrelated timer could unlock a newer export.
        try {
        const ts = Date.now();
        const safeName = this.getSafeProjectName();
        
        if (type === 'loop') {
            const loop = state.loops[id];
            if (!loop || !loop.audioBuffer) { this._exporting = false; return alert('Loop is empty.'); }

            // Dry
            const dryWav = AudioEngine.bufferToWAV(loop.audioBuffer);
            this.downloadWAV(dryWav, `${safeName}_Loop_${id+1}_Dry_${ts}.wav`);

            // Wet
            if (!state.audioContext || state.audioContext.state !== 'running') {
                this._exporting = false;
                return alert('Audio context is not running. Cannot export wet signal.');
            }
            const wasPlaying = loop.state === 'playing';
            const capturedBuffer = loop.audioBuffer;
            // The bounce is real time, and the graph plays at the same rate the source
            // does, so a slowed take needs duration / rate rather than duration seconds.
            const rate = Math.max(0.001, loop.effectivePlaybackRate || 1);
            const dur = loop.duration / rate + 3.0; // 3 sec tail
            const dest = state.audioContext.createMediaStreamDestination();
            const rec = new MediaRecorder(dest.stream);
            const chunks = [];
            rec.ondataavailable = e => chunks.push(e.data);

            if (wasPlaying) loop.stop();
            // The bounce must carry the complete effect tail through the
            // export graph's own output tap, so build it privately.
            this._suspendSharedEffectBuses(true);
            const graph = new AudioGraph(loop, 0);
            graph.immediate = true; 
            graph.build();

            // Tap the node that feeds the mix — the pan merger, or the post-FX gain when
            // zigZ owns the panning — and point it at the recorder. Disconnecting the
            // volume node instead would starve the merger and bounce a silent take.
            const tap = (graph.nodes.pan && graph.nodes.pan.merger) || graph.nodes.volume;
            tap.connect(dest);
            
            rec.start();
            graph.nodes.source.loop = false;
            
            const loopWrapper = document.getElementById(`loop-wrapper-${id}`);
            const btn = loopWrapper ? loopWrapper.querySelector('button[title*="SAVE"]') : null;
            if(btn) btn.textContent = "BOUNCING";

            setTimeout(async () => {
                try {
                    graph.cleanup();
                    // Restore sharing before restarting playback so the live
                    // graph can rejoin shared buses.
                    this._suspendSharedEffectBuses(false);
                    if (wasPlaying && state.loops[id] && state.loops[id].audioBuffer === capturedBuffer) loop.play(); 
                    if(btn) btn.textContent = "SAVE";

                    rec.onstop = async () => {
                        try {
                            if (!state.audioContext || state.audioContext.state === 'closed') return;
                            const blob = new Blob(chunks, { type: rec.mimeType });
                            const ab = await blob.arrayBuffer();
                            const buf = await state.audioContext.decodeAudioData(ab);
                            const wetWav = AudioEngine.bufferToWAV(buf);
                            this.downloadWAV(wetWav, `${safeName}_Loop_${id+1}_Wet_${ts}.wav`);
                        } catch (e) {
                            Log.error('ProjectManager', `Wet export decode failed for loop ${id+1}:`, e);
                            if(btn) btn.textContent = "SAVE";
                        } finally {
                            this._exporting = false;
                            this._suspendSharedEffectBuses(false);
                            if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);
                        }
                    };
                    rec.stop();
                } catch (e) {
                    Log.error('ProjectManager', `Wet export stop failed for loop ${id+1}:`, e);
                    try { graph.cleanup(); } catch(_) {}
                    this._suspendSharedEffectBuses(false);
                    if(btn) btn.textContent = "SAVE";
                    this._exporting = false;
                }
            }, dur * 1000);
            
        } else if (type === 'drone') {
            const synth = DroneSynth.instances[id];
            if (!synth) { this._exporting = false; return; }
            if (!state.audioContext || state.audioContext.state !== 'running') { this._exporting = false; return alert('Audio context is not running. Cannot export wet signal.'); }
            if (!synth.dryDestination) synth.dryDestination = state.audioContext.createMediaStreamDestination();
            if (!synth.wetDestination) { this._exporting = false; return alert("Drone not fully initialized."); }
            
            const bars = state.bars || 2;
            const dur = ((60 / state.bpm) * state.timeSig.num * bars) + 3.0;
            
            const dryChunks = []; const wetChunks = [];
            const dryRec = new MediaRecorder(synth.dryDestination.stream);
            const wetRec = new MediaRecorder(synth.wetDestination.stream);
            dryRec.ondataavailable = e => dryChunks.push(e.data);
            wetRec.ondataavailable = e => wetChunks.push(e.data);

            const wasPlaying = synth.state === 'playing' || synth.state === 'stopping';
            // The wet stem must contain this drone's full effect tail, so
            // suspend all shared buses and rebuild private effects first.
            if (typeof DroneSynth.setSharedEffectsEnabled === 'function') DroneSynth.setSharedEffectsEnabled(false);
            else if (typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(false);
            dryRec.start(); wetRec.start();
            if (!wasPlaying) DroneSynth._startSynth(id);
            
            const droneWrapper = document.getElementById(`drone-inst-${id}`);
            const btn = droneWrapper ? droneWrapper.querySelector('button[title*="WAV"]') : null;
            if(btn) btn.textContent = "REC";
            
            setTimeout(async () => {
                try {
                    if (!wasPlaying) DroneSynth._stopSynth(id);
                    if(btn) btn.textContent = "WAV";

                    let stopped = 0;
                    const checkDone = async () => {
                        if (++stopped < 2) return;
                        try {
                            if (!state.audioContext || state.audioContext.state === 'closed') return;
                            const dryBlob = new Blob(dryChunks, { type: dryRec.mimeType });
                            const wetBlob = new Blob(wetChunks, { type: wetRec.mimeType });
                            const dBuf = await state.audioContext.decodeAudioData(await dryBlob.arrayBuffer());
                            const wBuf = await state.audioContext.decodeAudioData(await wetBlob.arrayBuffer());
                            this.downloadWAV(AudioEngine.bufferToWAV(dBuf), `${safeName}_Drone_${id+1}_Dry_${ts}.wav`);
                            this.downloadWAV(AudioEngine.bufferToWAV(wBuf), `${safeName}_Drone_${id+1}_Wet_${ts}.wav`);
                        } catch (e) {
                            Log.error('ProjectManager', `Drone wet export decode failed for drone ${id+1}:`, e);
                            if(btn) btn.textContent = "WAV";
                        } finally { this._exporting = false; if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true); }
                    };
                    dryRec.onstop = checkDone;
                    wetRec.onstop = checkDone;
                    dryRec.stop();
                    wetRec.stop();
                } catch (e) {
                    Log.error('ProjectManager', `Drone wet export stop failed for drone ${id+1}:`, e);
                    if(btn) btn.textContent = "WAV";
                    this._exporting = false;
                    if (window.DroneSynth && typeof DroneSynth.setSharedReverbEnabled === 'function') DroneSynth.setSharedReverbEnabled(true);
                }
            }, dur * 1000);
        }
        } catch (e) { this._exporting = false; this._suspendSharedEffectBuses(false); throw e; }
    }

    /**
     * Exports all dry loops, master mix, and monitored input as WAV files.
     */
    static async exportAllTracks() {
        const safeName = this.getSafeProjectName();
        const hasLoops = state.loops.some(l => l.audioBuffer);
        const hasMix = state.masterChunks.length > 0;
        const hasInput = state.inputChunks.length > 0;
        const hasStems = state.loops.some(l => l.stemChunks && l.stemChunks.length > 0) || (window.DroneSynth && DroneSynth.instances.some(d => d.stemChunks && d.stemChunks.length > 0));

        if (!hasLoops && !hasMix && !hasInput && !hasStems) { alert('No tracks to export.'); return; }

        const exportBtn = document.getElementById('exportAllBtn');
        if (exportBtn) { exportBtn.disabled = true; exportBtn.textContent = 'Processing...'; }

        try {
        const ts = Date.now();
        let exported = 0;
        let errors = [];

        // 1. Export Dry Loops
        for (const l of state.loops) {
            if (l.audioBuffer) {
                try {
                    const loopName = (l.name || `Loop_${l.id + 1}`).replace(/[^a-z0-9]/gi, '_');				
                    // Export full loop, startDelay is a realtime parameter
                    const wavData = AudioEngine.bufferToWAV(l.audioBuffer);
                    this.downloadWAV(wavData, `${safeName}_${loopName}_${ts}.wav`);
                    exported++; 
                }
                catch (e) { errors.push(`Dry loop ${l.id + 1}: ${e.message}`); }
            }
        }

        // 2. Export Master Mix
        if (hasMix) {
            try {
                const blob = new Blob(state.masterChunks, { type: state.masterMimeType || 'audio/webm' });
                const ab = await blob.arrayBuffer();
                const buffer = await state.audioContext.decodeAudioData(ab);
                AudioEngine.applyFades(buffer, 0.01);
                const wavData = AudioEngine.bufferToWAV(buffer);
                this.downloadWAV(wavData, `${safeName}_Master_Mix_${ts}.wav`); 
                exported++;
                
                if (window.TrackerManager) {
                    TrackerManager.saveSong(`${safeName}_Performance_${ts}.trk`);
                }
            } catch (e) { errors.push(`Master Mix: ${e.message}`); }
        }

        // 3. Export Monitored Input
        if (hasInput) {
            try {
                const blob = new Blob(state.inputChunks, { type: state.inputMimeType });
                const ab = await blob.arrayBuffer();
                const buffer = await state.audioContext.decodeAudioData(ab);
                AudioEngine.applyFades(buffer, 0.01);
                const wavData = AudioEngine.bufferToWAV(buffer);
                this.downloadWAV(wavData, `${safeName}_Input_Rec_${ts}.wav`); 
                exported++;
            } catch (e) { errors.push(`Monitored Input: ${e.message}`); }
        }
        
        // 4. Export Wet Stems
        for (const l of state.loops) {
            if (l.stemChunks && l.stemChunks.length > 0) {
                try {
                    const loopName = (l.name || `Loop_${l.id + 1}`).replace(/[^a-z0-9]/gi, '_');
                    const blob = new Blob(l.stemChunks, { type: state.masterMimeType || 'audio/webm' });
                    const ab = await blob.arrayBuffer();
                    const buffer = await state.audioContext.decodeAudioData(ab);
                    AudioEngine.applyFades(buffer, 0.01);
                    const wavData = AudioEngine.bufferToWAV(buffer);
                    this.downloadWAV(wavData, `${safeName}_Wet_${loopName}_${ts}.wav`);
                    exported++;
                } catch(e) { errors.push(`Wet loop ${l.id+1}: ${e.message}`); }
            }
        }
        
        if (window.DroneSynth) {
            for (const d of DroneSynth.instances) {
                if (d.stemChunks && d.stemChunks.length > 0) {
                    try {
                        const droneName = (d.name || `Drone_${d.id + 1}`).replace(/[^a-z0-9]/gi, '_');
                        const blob = new Blob(d.stemChunks, { type: state.masterMimeType || 'audio/webm' });
                        const ab = await blob.arrayBuffer();
                        const buffer = await state.audioContext.decodeAudioData(ab);
                        AudioEngine.applyFades(buffer, 0.01);
                        const wavData = AudioEngine.bufferToWAV(buffer);
                        this.downloadWAV(wavData, `${safeName}_Wet_${droneName}_${ts}.wav`);
                        exported++;
                    } catch(e) { errors.push(`Wet drone ${d.id+1}: ${e.message}`); }
                }
            }
        }

        let msg = `${exported} track(s) exported!`;
        if (errors.length > 0) msg += `\n\nErrors:\n${errors.join('\n')}`;
        setTimeout(() => alert(msg), 300);

        } finally {
            const btn = document.getElementById('exportAllBtn');
            if (btn) { btn.disabled = false; btn.textContent = '[E] EXP ALL'; }
            UIManager.updateExportButtons();
        }
    }
    
    /**
     * Helper to trigger a download for a WAV ArrayBuffer.
     */
    /**
     * Route a WAV export to `<project>/export/` when a project folder is
     * active, otherwise trigger a browser download.
     */
    static async downloadWAV(wavBuffer, filename) {
        if (!wavBuffer || wavBuffer.byteLength < 44) {
            console.error("Invalid WAV data for", filename);
            return;
        }
        try {
            await this.saveBlobToExport(
                new Blob([wavBuffer], { type: 'audio/wav' }),
                filename
            );
        } catch (error) {
            console.error("Download error:", error);
        }
    }

    /**
     * Exports only the Master Mix.
     */
    static async exportMasterOnly() {
        if (state.masterChunks.length === 0) { alert("No master recording found."); return; }
        if (!state.audioContext || state.audioContext.state === 'closed') { alert("Audio context unavailable."); return; }
        const safeName = this.getSafeProjectName();
        const ts = Date.now();
        try {
            const blob = new Blob(state.masterChunks, { type: state.masterMimeType || 'audio/webm' });
            const ab = await blob.arrayBuffer();
            const buffer = await state.audioContext.decodeAudioData(ab);
            AudioEngine.applyFades(buffer, 0.01);
            const wavData = AudioEngine.bufferToWAV(buffer);
            this.downloadWAV(wavData, `${safeName}_Master_Mix_${ts}.wav`); 
            
            if (window.TrackerManager) {
                TrackerManager.saveSong(`${safeName}_Performance_${ts}.trk`);
            }
        } catch (e) { Log.error('ProjectManager', 'Master export failed:', e); }
    }

    /**
     * Exports only the Input recording.
     */
    static async exportInputOnly() {
        if (state.inputChunks.length === 0) { alert("No input recording found."); return; }
        if (!state.audioContext || state.audioContext.state === 'closed') { alert("Audio context unavailable."); return; }
        const safeName = this.getSafeProjectName();
        const ts = Date.now();
        try {
            const blob = new Blob(state.inputChunks, { type: state.inputMimeType || 'audio/webm' });
            const ab = await blob.arrayBuffer();
            const buffer = await state.audioContext.decodeAudioData(ab);
            AudioEngine.applyFades(buffer, 0.01);
            const wavData = AudioEngine.bufferToWAV(buffer);
        this.downloadWAV(wavData, `${safeName}_Input_Only_${ts}.wav`); 
    } catch (e) { Log.error('ProjectManager', 'Input export failed:', e); }
}
}


