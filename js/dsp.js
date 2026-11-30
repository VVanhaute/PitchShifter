/*
 * Moteur DSP de Pitch Studio.
 * Tout est encapsulé dans `dspModule` pour pouvoir injecter le même code
 * dans un Web Worker et dans un AudioWorklet (via dspModule.toString()),
 * ce qui permet à l'appli de fonctionner en ouvrant simplement index.html.
 */
function dspModule() {
    const TWO_PI = 2 * Math.PI;

    function princarg(phase) {
        return phase - TWO_PI * Math.round(phase / TWO_PI);
    }

    function hann(n) {
        const w = new Float64Array(n);
        for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / n);
        return w;
    }

    function semitonesToRatio(semitones, cents) {
        return Math.pow(2, (semitones + (cents || 0) / 100) / 12);
    }

    /** Indices des maxima locaux (sur ±2 bins) du spectre d'amplitude. */
    function findPeaks(mag, half, peaks) {
        let n = 0;
        for (let k = 0; k <= half; k++) {
            const v = mag[k];
            if (v > 1e-9
                && (k < 1 || v > mag[k - 1]) && (k < 2 || v > mag[k - 2])
                && (k > half - 1 || v >= mag[k + 1]) && (k > half - 2 || v >= mag[k + 2])) {
                peaks[n++] = k;
            }
        }
        return n;
    }

    class FFT {
        constructor(n) {
            this.n = n;
            const levels = Math.round(Math.log2(n));
            this.cos = new Float64Array(n / 2);
            this.sin = new Float64Array(n / 2);
            for (let i = 0; i < n / 2; i++) {
                this.cos[i] = Math.cos(TWO_PI * i / n);
                this.sin[i] = Math.sin(TWO_PI * i / n);
            }
            this.rev = new Uint32Array(n);
            for (let i = 0; i < n; i++) {
                let r = 0;
                for (let b = 0, x = i; b < levels; b++, x >>= 1) r = (r << 1) | (x & 1);
                this.rev[i] = r;
            }
        }

        /** FFT complexe en place, non normalisée. */
        transform(re, im, inverse) {
            const n = this.n, rev = this.rev, cos = this.cos, sin = this.sin;
            for (let i = 0; i < n; i++) {
                const j = rev[i];
                if (j > i) {
                    let t = re[i]; re[i] = re[j]; re[j] = t;
                    t = im[i]; im[i] = im[j]; im[j] = t;
                }
            }
            const sign = inverse ? 1 : -1;
            for (let size = 2; size <= n; size <<= 1) {
                const half = size >> 1, step = n / size;
                for (let i = 0; i < n; i += size) {
                    for (let j = 0, k = 0; j < half; j++, k += step) {
                        const wr = cos[k], wi = sign * sin[k];
                        const a = i + j, b = a + half;
                        const tr = re[b] * wr - im[b] * wi;
                        const ti = re[b] * wi + im[b] * wr;
                        re[b] = re[a] - tr; im[b] = im[a] - ti;
                        re[a] += tr; im[a] += ti;
                    }
                }
            }
        }
    }

    /**
     * Time-stretch par vocodeur de phase avec verrouillage de phase
     * (identity phase locking, Laroche & Dolson) : la durée est multipliée par `alpha`.
     */
    function timeStretch(x, alpha, onProgress, fftSize = 4096, hopS = 1024) {
        const N = fftSize, half = N / 2;
        const fft = new FFT(N);
        const w = hann(N);
        const hopA = hopS / alpha;
        const nFrames = Math.max(1, Math.floor((x.length - N) / hopA) + 1);
        const y = new Float32Array((nFrames - 1) * hopS + N);
        const re = new Float64Array(N), im = new Float64Array(N);
        const mag = new Float64Array(half + 1);
        const phase = new Float64Array(half + 1);
        const prevPhase = new Float64Array(half + 1);
        const synPhase = new Float64Array(half + 1);
        const peaks = new Int32Array(half + 1);
        // Gain de reconstruction : FFT non normalisée et somme des fenêtres de Hann² = 1.5 (recouvrement 4).
        const norm = 1 / (N * (N / hopS) * 0.375);
        let prevPos = 0;

        for (let m = 0; m < nFrames; m++) {
            const pos = Math.round(m * hopA);
            const ha = m === 0 ? hopA : pos - prevPos;
            prevPos = pos;

            for (let n = 0; n < N; n++) {
                const idx = pos + n;
                re[n] = idx < x.length ? x[idx] * w[n] : 0;
                im[n] = 0;
            }
            fft.transform(re, im, false);
            for (let k = 0; k <= half; k++) {
                mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
                phase[k] = Math.atan2(im[k], re[k]);
            }

            if (m === 0) {
                synPhase.set(phase);
            } else {
                const nPeaks = findPeaks(mag, half, peaks);
                if (nPeaks === 0) {
                    for (let k = 0; k <= half; k++) {
                        const omega = TWO_PI * k / N;
                        const dphi = princarg(phase[k] - prevPhase[k] - omega * ha);
                        synPhase[k] = princarg(synPhase[k] + (omega + dphi / ha) * hopS);
                    }
                } else {
                    for (let i = 0; i < nPeaks; i++) {
                        const p = peaks[i];
                        const omega = TWO_PI * p / N;
                        const dphi = princarg(phase[p] - prevPhase[p] - omega * ha);
                        synPhase[p] = princarg(synPhase[p] + (omega + dphi / ha) * hopS);
                    }
                    // Chaque bin suit la phase du pic le plus proche (frontière à mi-chemin entre deux pics).
                    let pi = 0;
                    for (let k = 0; k <= half; k++) {
                        while (pi < nPeaks - 1 && Math.abs(peaks[pi + 1] - k) <= Math.abs(peaks[pi] - k)) pi++;
                        const p = peaks[pi];
                        if (k !== p) synPhase[k] = synPhase[p] + phase[k] - phase[p];
                    }
                }
            }
            prevPhase.set(phase);

            for (let k = 0; k <= half; k++) {
                re[k] = mag[k] * Math.cos(synPhase[k]);
                im[k] = mag[k] * Math.sin(synPhase[k]);
            }
            im[0] = 0; im[half] = 0;
            for (let k = 1; k < half; k++) {
                re[N - k] = re[k];
                im[N - k] = -im[k];
            }
            fft.transform(re, im, true);
            const out = m * hopS;
            for (let n = 0; n < N; n++) y[out + n] += re[n] * w[n] * norm;

            if (onProgress && (m & 255) === 0) onProgress(m / nFrames);
        }
        return y;
    }

    /**
     * Rééchantillonnage par sinc fenêtré (Blackman) : lit `src` à la vitesse `ratio`.
     * Le filtre anti-repliement s'adapte quand ratio > 1.
     */
    function resample(src, ratio, outLength) {
        const fc = Math.min(1, 1 / ratio) * 0.97;
        const zeroCrossings = 10;
        const halfWidth = zeroCrossings / fc;
        const resolution = 512;
        const tableSize = Math.ceil(halfWidth * resolution) + 2;
        const table = new Float32Array(tableSize);
        for (let i = 0; i < tableSize; i++) {
            const d = i / resolution;
            if (d >= halfWidth) { table[i] = 0; continue; }
            const xx = d * fc;
            const sinc = xx === 0 ? 1 : Math.sin(Math.PI * xx) / (Math.PI * xx);
            const r = d / halfWidth;
            const win = 0.42 + 0.5 * Math.cos(Math.PI * r) + 0.08 * Math.cos(TWO_PI * r);
            table[i] = fc * sinc * win;
        }
        const out = new Float32Array(outLength);
        const len = src.length;
        for (let i = 0; i < outLength; i++) {
            const t = i * ratio;
            const j0 = Math.max(0, Math.ceil(t - halfWidth));
            const j1 = Math.min(len - 1, Math.floor(t + halfWidth));
            let sum = 0;
            for (let j = j0; j <= j1; j++) {
                const pos = Math.abs(t - j) * resolution;
                const ip = pos | 0;
                const frac = pos - ip;
                sum += src[j] * (table[ip] + (table[ip + 1] - table[ip]) * frac);
            }
            out[i] = sum;
        }
        return out;
    }

    /**
     * Transpose un canal.
     * preserveTempo = true : durée identique (vocodeur de phase + rééchantillonnage).
     * preserveTempo = false : effet « vinyle », la vitesse change avec la hauteur.
     */
    function pitchShiftChannel(x, semitones, cents, preserveTempo, onProgress) {
        const ratio = semitonesToRatio(semitones, cents);
        const progress = p => onProgress && onProgress(p);
        if (Math.abs(ratio - 1) < 1e-9) {
            progress(1);
            return Float32Array.from(x);
        }
        if (!preserveTempo) {
            const r = resample(x, ratio, Math.max(1, Math.round(x.length / ratio)));
            progress(1);
            return r;
        }
        const pad = 4096, fftSize = 4096;
        const padded = new Float32Array(x.length + 3 * pad);
        padded.set(x, pad);
        const stretched = timeStretch(padded, ratio, p => progress(p * 0.85), fftSize);
        const shifted = resample(stretched, ratio, Math.min(padded.length, Math.floor(stretched.length / ratio)));
        progress(1);
        // Les trames sont placées par leur début : on recale sur leur centre.
        const start = pad - Math.round((fftSize / 2) * (1 - 1 / ratio));
        const out = new Float32Array(x.length);
        out.set(shifted.subarray(start, Math.min(shifted.length, start + x.length)));
        return out;
    }

    /** Atténue l'ensemble des canaux si un échantillon dépasse 0 dBFS. */
    function preventClipping(channels) {
        let peak = 0;
        for (const ch of channels) for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
        if (peak > 0.999) {
            const g = 0.999 / peak;
            for (const ch of channels) for (let i = 0; i < ch.length; i++) ch[i] *= g;
        }
        return channels;
    }

    /**
     * Pitch-shifter temps réel en flux : chaque pic spectral est déplacé avec sa région
     * et les phases sont verrouillées sur le pic (Laroche & Dolson).
     * Latence = fftSize - fftSize / osamp échantillons.
     */
    class StreamingPitchShifter {
        constructor(fftSize = 2048, osamp = 4) {
            this.N = fftSize;
            this.osamp = osamp;
            this.hop = fftSize / osamp;
            this.latency = fftSize - this.hop;
            this.fft = new FFT(fftSize);
            this.win = hann(fftSize);
            const half = fftSize / 2;
            this.inFifo = new Float32Array(fftSize);
            this.outFifo = new Float32Array(fftSize);
            this.accum = new Float32Array(fftSize);
            this.lastPhase = new Float64Array(half + 1);
            this.anaPhase = new Float64Array(half + 1);
            this.anaMag = new Float64Array(half + 1);
            this.anaFreq = new Float64Array(half + 1);
            this.synMag = new Float64Array(half + 1);
            this.synPhase = new Float64Array(half + 1);
            this.prevSynPhase = new Float64Array(half + 1);
            this.synBest = new Float64Array(half + 1);
            this.peaks = new Int32Array(half + 1);
            this.re = new Float64Array(fftSize);
            this.im = new Float64Array(fftSize);
            this.rover = this.latency;
            this.ratio = 1;
            this.norm = 1 / (fftSize * osamp * 0.375);
        }

        process(input, output) {
            const n = output.length;
            for (let i = 0; i < n; i++) {
                this.inFifo[this.rover] = input ? input[i] : 0;
                output[i] = this.outFifo[this.rover - this.latency];
                this.rover++;
                if (this.rover >= this.N) {
                    this.rover = this.latency;
                    this.frame();
                }
            }
        }

        frame() {
            const N = this.N, half = N / 2, hop = this.hop, osamp = this.osamp;
            const re = this.re, im = this.im, win = this.win, ratio = this.ratio;
            const anaMag = this.anaMag, anaPhase = this.anaPhase, anaFreq = this.anaFreq;
            const synMag = this.synMag, synPhase = this.synPhase, prevSyn = this.prevSynPhase, peaks = this.peaks;
            const expected = TWO_PI * hop / N;
            const binAdvance = TWO_PI / osamp;

            for (let n = 0; n < N; n++) { re[n] = this.inFifo[n] * win[n]; im[n] = 0; }
            this.fft.transform(re, im, false);

            for (let k = 0; k <= half; k++) {
                const ph = Math.atan2(im[k], re[k]);
                const delta = princarg(ph - this.lastPhase[k] - k * expected);
                this.lastPhase[k] = ph;
                anaPhase[k] = ph;
                anaMag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
                anaFreq[k] = k + delta * osamp / TWO_PI;
            }

            const nPeaks = findPeaks(anaMag, half, peaks);
            const best = this.synBest;
            synMag.fill(0);
            best.fill(0);
            for (let k = 0; k <= half; k++) synPhase[k] = prevSyn[k] + k * binAdvance;
            for (let i = 0; i < nPeaks; i++) {
                const p = peaks[i];
                const target = Math.round(p * ratio);
                if (target > half) break;
                const lo = i === 0 ? 0 : ((peaks[i - 1] + p) >> 1) + 1;
                const hi = i === nPeaks - 1 ? half : (p + peaks[i + 1]) >> 1;
                const shift = target - p;
                const psi = prevSyn[target] + anaFreq[p] * ratio * binAdvance;
                for (let k = lo; k <= hi; k++) {
                    const j = k + shift;
                    if (j < 0 || j > half) continue;
                    synMag[j] += anaMag[k];
                    // Vers le grave, les régions se chevauchent : la contribution la plus forte fixe la phase.
                    if (anaMag[k] >= best[j]) {
                        best[j] = anaMag[k];
                        synPhase[j] = psi + anaPhase[k] - anaPhase[p];
                    }
                }
            }

            for (let k = 0; k <= half; k++) {
                const ph = princarg(synPhase[k]);
                prevSyn[k] = ph;
                re[k] = synMag[k] * Math.cos(ph);
                im[k] = synMag[k] * Math.sin(ph);
            }
            im[0] = 0; im[half] = 0;
            for (let k = 1; k < half; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
            this.fft.transform(re, im, true);

            for (let n = 0; n < N; n++) this.accum[n] += re[n] * win[n] * this.norm;
            for (let n = 0; n < hop; n++) this.outFifo[n] = this.accum[n];
            this.accum.copyWithin(0, hop);
            this.accum.fill(0, N - hop);
            this.inFifo.copyWithin(0, hop);
        }
    }

    /** Encode des canaux Float32 en WAV PCM 16 bits. */
    function encodeWav(channels, sampleRate) {
        const numCh = channels.length;
        const length = channels[0].length;
        const dataSize = length * numCh * 2;
        const buffer = new ArrayBuffer(44 + dataSize);
        const v = new DataView(buffer);
        const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
        writeStr(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
        writeStr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
        v.setUint16(22, numCh, true); v.setUint32(24, sampleRate, true);
        v.setUint32(28, sampleRate * numCh * 2, true); v.setUint16(32, numCh * 2, true); v.setUint16(34, 16, true);
        writeStr(36, 'data'); v.setUint32(40, dataSize, true);
        let o = 44;
        for (let i = 0; i < length; i++) {
            for (let c = 0; c < numCh; c++) {
                const s = Math.max(-1, Math.min(1, channels[c][i]));
                v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
                o += 2;
            }
        }
        return buffer;
    }

    return { FFT, timeStretch, resample, pitchShiftChannel, preventClipping, StreamingPitchShifter, encodeWav, semitonesToRatio };
}
