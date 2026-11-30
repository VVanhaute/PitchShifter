/*
 * Moteur audio navigateur : contexte, AudioWorklets (pitch temps réel, enregistreur PCM),
 * Workers (transposition hors ligne) et captures (onglet, système, périphérique).
 */
const AudioEngine = (() => {
    const DSP = dspModule();
    const REALTIME_FFT = 2048;
    const REALTIME_OSAMP = 4;

    const WORKLET_SOURCE = `
const DSP = (${dspModule.toString()})();

class PitchProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.ratio = 1;
        this.alive = true;
        this.shifters = [];
        this.port.onmessage = e => {
            if (typeof e.data.ratio === 'number') this.ratio = e.data.ratio;
            if (e.data.stop) this.alive = false;
        };
    }
    process(inputs, outputs) {
        const input = inputs[0] || [];
        const output = outputs[0];
        for (let c = 0; c < output.length; c++) {
            if (!this.shifters[c]) this.shifters[c] = new DSP.StreamingPitchShifter(${REALTIME_FFT}, ${REALTIME_OSAMP});
            this.shifters[c].ratio = this.ratio;
            this.shifters[c].process(input[c] || input[0], output[c]);
        }
        return this.alive;
    }
}
registerProcessor('pitch-shifter', PitchProcessor);

class RecorderProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.recording = false;
        this.alive = true;
        this.size = 16384;
        this.reset();
        this.port.onmessage = e => {
            if (e.data === 'start') { this.reset(); this.recording = true; }
            if (e.data === 'stop') { this.flush(); this.recording = false; this.port.postMessage({ type: 'stopped' }); }
            if (e.data === 'dispose') { this.recording = false; this.alive = false; }
        };
    }
    reset() { this.bufs = [new Float32Array(this.size), new Float32Array(this.size)]; this.pos = 0; }
    flush() {
        if (this.pos > 0) {
            const channels = this.bufs.map(b => b.slice(0, this.pos));
            this.port.postMessage({ type: 'chunk', channels }, channels.map(c => c.buffer));
        }
        this.reset();
    }
    process(inputs) {
        if (!this.recording) return this.alive;
        const input = inputs[0] || [];
        const n = input[0] ? input[0].length : 128;
        for (let c = 0; c < 2; c++) {
            const src = input[c] || input[0];
            if (src) this.bufs[c].set(src, this.pos);
        }
        this.pos += n;
        if (this.pos + 128 > this.size) {
            this.port.postMessage({ type: 'chunk', channels: this.bufs }, this.bufs.map(c => c.buffer));
            this.reset();
        }
        return true;
    }
}
registerProcessor('pcm-recorder', RecorderProcessor);
`;

    const WORKER_SOURCE = `
const DSP = (${dspModule.toString()})();
self.onmessage = e => {
    const { channel, semitones, cents, preserveTempo } = e.data;
    try {
        let last = 0;
        const out = DSP.pitchShiftChannel(channel, semitones, cents, preserveTempo, p => {
            if (p - last > 0.01 || p === 1) { last = p; self.postMessage({ type: 'progress', p }); }
        });
        self.postMessage({ type: 'done', channel: out }, [out.buffer]);
    } catch (err) {
        self.postMessage({ type: 'error', message: String(err && err.message || err) });
    }
};
`;

    // En file://, Chromium refuse les worklets chargés depuis une URL blob: ; une URL data: fonctionne.
    const workletUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(WORKLET_SOURCE)}`;
    const workerUrl = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'application/javascript' }));
    const workletLoads = new WeakMap();
    let mainContext = null;

    function getContext() {
        if (!mainContext) mainContext = new AudioContext({ latencyHint: 'interactive' });
        if (mainContext.state === 'suspended') mainContext.resume();
        return mainContext;
    }

    function ensureWorklets(ctx) {
        if (!workletLoads.has(ctx)) {
            workletLoads.set(ctx, ctx.audioWorklet.addModule(workletUrl).catch(err => {
                workletLoads.delete(ctx);
                throw err;
            }));
        }
        return workletLoads.get(ctx);
    }

    function createPitchNode(ctx, ratio = 1) {
        const node = new AudioWorkletNode(ctx, 'pitch-shifter', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
        });
        node.setRatio = r => node.port.postMessage({ ratio: r });
        node.dispose = () => {
            node.port.postMessage({ stop: true });
            node.disconnect();
        };
        node.setRatio(ratio);
        return node;
    }

    function realtimeLatencyMs(ctx) {
        const dspLatency = (REALTIME_FFT - REALTIME_FFT / REALTIME_OSAMP) / ctx.sampleRate;
        return Math.round((dspLatency + (ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
    }

    /** Enregistreur PCM sans perte branché sur un nœud audio. */
    class PcmRecorder {
        constructor(ctx, sourceNode) {
            this.ctx = ctx;
            this.node = new AudioWorkletNode(ctx, 'pcm-recorder', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 2,
                channelCountMode: 'explicit',
                channelInterpretation: 'speakers',
            });
            // Sortie muette reliée à la destination pour que le nœud soit bien traité.
            this.sink = ctx.createGain();
            this.sink.gain.value = 0;
            sourceNode.connect(this.node);
            this.node.connect(this.sink).connect(ctx.destination);
            this.chunks = [[], []];
            this.length = 0;
            this.recording = false;
            this.node.port.onmessage = e => {
                if (e.data.type === 'chunk') {
                    this.chunks[0].push(e.data.channels[0]);
                    this.chunks[1].push(e.data.channels[1]);
                    this.length += e.data.channels[0].length;
                } else if (e.data.type === 'stopped' && this.onStopped) {
                    this.onStopped();
                }
            };
        }

        start() {
            this.chunks = [[], []];
            this.length = 0;
            this.recording = true;
            this.node.port.postMessage('start');
        }

        stop() {
            return new Promise(resolve => {
                this.onStopped = () => {
                    this.recording = false;
                    const channels = this.chunks.map(list => {
                        const out = new Float32Array(this.length);
                        let o = 0;
                        for (const c of list) { out.set(c, o); o += c.length; }
                        return out;
                    });
                    this.chunks = [[], []];
                    resolve({ channels, sampleRate: this.ctx.sampleRate });
                };
                this.node.port.postMessage('stop');
            });
        }

        dispose() {
            this.node.port.postMessage('dispose');
            try { this.node.disconnect(); this.sink.disconnect(); } catch (_) { /* déjà déconnecté */ }
        }
    }

    /** Transpose un AudioBuffer en parallèle (un Worker par canal). */
    function pitchShiftBuffer(buffer, { semitones, cents, preserveTempo }, onProgress) {
        const n = buffer.numberOfChannels;
        const progress = new Array(n).fill(0);
        const workers = [];
        let cancel;
        const cancelled = new Promise((_, reject) => {
            cancel = () => {
                workers.forEach(w => w.terminate());
                reject(Object.assign(new Error('Conversion annulée'), { cancelled: true }));
            };
        });
        const jobs = Array.from({ length: n }, (_, c) => new Promise((resolve, reject) => {
            const worker = new Worker(workerUrl);
            workers.push(worker);
            const channel = buffer.getChannelData(c).slice();
            worker.onmessage = e => {
                if (e.data.type === 'progress') {
                    progress[c] = e.data.p;
                    if (onProgress) onProgress(progress.reduce((a, b) => a + b, 0) / n);
                } else if (e.data.type === 'done') {
                    worker.terminate();
                    resolve(e.data.channel);
                } else {
                    worker.terminate();
                    reject(new Error(e.data.message));
                }
            };
            worker.onerror = e => { worker.terminate(); reject(new Error(e.message || 'Erreur du Worker')); };
            worker.postMessage({ channel, semitones, cents, preserveTempo }, [channel.buffer]);
        }));
        const promise = Promise.race([Promise.all(jobs), cancelled]).then(channels => DSP.preventClipping(channels));
        promise.cancel = cancel;
        return promise;
    }

    async function decodeBlob(blob) {
        const data = await blob.arrayBuffer();
        return getContext().decodeAudioData(data);
    }

    function encodeWavBlob(channels, sampleRate) {
        return new Blob([DSP.encodeWav(channels, sampleRate)], { type: 'audio/wav' });
    }

    const NO_PROCESSING = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

    /**
     * Capture l'audio d'un onglet ou du système via la fenêtre de partage du navigateur.
     * suppressLocal : coupe le son de l'onglet capturé (pour n'entendre que la version transposée).
     */
    async function captureDisplay(kind, { suppressLocal = false, excludeSelf = false } = {}) {
        const stream = await navigator.mediaDevices.getDisplayMedia({
            video: { displaySurface: kind === 'tab' ? 'browser' : 'monitor' },
            audio: {
                ...NO_PROCESSING,
                suppressLocalAudioPlayback: suppressLocal,
                restrictOwnAudio: excludeSelf,
            },
            preferCurrentTab: false,
            selfBrowserSurface: 'exclude',
            surfaceSwitching: 'include',
            systemAudio: 'include',
        });
        if (stream.getAudioTracks().length === 0) {
            stream.getTracks().forEach(t => t.stop());
            throw new Error(kind === 'tab'
                ? "Aucun son partagé : cochez « Partager aussi l'audio de l'onglet » dans la fenêtre de partage."
                : "Aucun son partagé : choisissez « Écran entier » et cochez « Partager aussi l'audio du système ».");
        }
        stream.getVideoTracks().forEach(t => { t.enabled = false; });
        return stream;
    }

    function captureDevice(deviceId) {
        return navigator.mediaDevices.getUserMedia({
            audio: {
                ...NO_PROCESSING,
                deviceId: deviceId ? { exact: deviceId } : undefined,
                channelCount: { ideal: 2 },
            },
        });
    }

    function capture(source, deviceId, options) {
        return source === 'device' ? captureDevice(deviceId) : captureDisplay(source, options);
    }

    async function listDevices() {
        const devices = await navigator.mediaDevices.enumerateDevices();
        return {
            inputs: devices.filter(d => d.kind === 'audioinput'),
            outputs: devices.filter(d => d.kind === 'audiooutput'),
            hasLabels: devices.some(d => d.label),
        };
    }

    async function unlockDeviceLabels() {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach(t => t.stop());
    }

    function stopStream(stream) {
        if (stream) stream.getTracks().forEach(t => t.stop());
    }

    function onStreamEnded(stream, callback) {
        const tracks = stream.getAudioTracks();
        tracks.forEach(t => t.addEventListener('ended', callback, { once: true }));
    }

    async function setOutputDevice(ctx, deviceId) {
        if (typeof ctx.setSinkId !== 'function') {
            if (deviceId) throw new Error('Ce navigateur ne permet pas de choisir la sortie audio (utilisez Chrome ou Edge récents).');
            return;
        }
        await ctx.setSinkId(deviceId || '');
    }

    return {
        DSP,
        getContext,
        ensureWorklets,
        createPitchNode,
        realtimeLatencyMs,
        PcmRecorder,
        pitchShiftBuffer,
        decodeBlob,
        encodeWavBlob,
        capture,
        listDevices,
        unlockDeviceLabels,
        stopStream,
        onStreamEnded,
        setOutputDevice,
        supportsOutputSelection: typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype,
    };
})();
