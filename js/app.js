/*
 * Interface de Pitch Studio : onglets, transposition, écoute/enregistrement, live et bibliothèque.
 */
(() => {
    'use strict';

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
    const DSP = AudioEngine.DSP;

    const ICONS = {
        play: '<svg viewBox="0 0 24 24"><path d="M7 4v16l13-8z" class="fill"/></svg>',
        pause: '<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1" class="fill"/><rect x="14" y="4" width="4" height="16" rx="1" class="fill"/></svg>',
        stop: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" class="fill"/></svg>',
        pitch: '<svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
        download: '<svg viewBox="0 0 24 24"><path d="M12 4v12M7 11l5 5 5-5M4 20h16"/></svg>',
        edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg>',
        trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
    };

    const KIND_LABELS = { import: 'Importé', recording: 'Enregistré', pitched: 'Transposé', live: 'Live' };
    const LOOPBACK_PATTERN = /st[ée]r[ée]o mix|mixage st|cable|loopback|voicemeeter|what u hear|virtual/i;

    // ---------------------------------------------------------------- Utilitaires

    const pad2 = n => String(n).padStart(2, '0');

    function formatDuration(sec) {
        if (!isFinite(sec)) return '—';
        return `${Math.floor(sec / 60)}:${pad2(Math.floor(sec % 60))}`;
    }

    function formatTimer(sec) {
        return `${pad2(Math.floor(sec / 60))}:${pad2(Math.floor(sec % 60))}.${Math.floor((sec * 10) % 10)}`;
    }

    function formatSize(bytes) {
        if (!bytes) return '0 Ko';
        if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
        return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`;
    }

    function formatDate(ts) {
        return new Date(ts).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function formatSigned(v) {
        return v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0';
    }

    function formatShift(semitones, cents) {
        let s = semitones === 0 && !cents ? '±0' : formatSigned(semitones);
        if (cents) s += ` ${formatSigned(cents)}c`;
        return s;
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function baseName(filename) {
        return filename.replace(/\.[^.]+$/, '');
    }

    function safeFileName(name) {
        return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'morceau';
    }

    function extensionFor(track) {
        if (track.ext) return track.ext;
        const byMime = { 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/webm': 'webm' };
        return byMime[track.mime] || 'wav';
    }

    function toast(message, type = 'info', ms = 4500) {
        const el = document.createElement('div');
        el.className = `toast ${type}`;
        el.textContent = message;
        $('#toasts').appendChild(el);
        setTimeout(() => el.remove(), ms);
    }

    function captureErrorMessage(err) {
        if (!err) return 'Erreur inconnue.';
        if (err.name === 'NotAllowedError' || err.name === 'AbortError') return 'Partage annulé ou accès refusé.';
        if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') return 'Périphérique audio introuvable : actualisez la liste.';
        if (err.name === 'NotReadableError') return 'Le périphérique est déjà utilisé ou inaccessible.';
        return err.message || String(err);
    }

    function newTrack(fields) {
        return { id: Library.newId(), createdAt: Date.now(), ...fields };
    }

    let persistRequested = false;
    async function saveTrack(track) {
        await Library.put(track);
        if (!persistRequested && navigator.storage && navigator.storage.persist) {
            persistRequested = true;
            navigator.storage.persist().catch(() => {});
        }
    }

    // ---------------------------------------------------------------- Boucle d'animation (vu-mètres, chronos)

    const animations = new Set();
    let rafId = 0;

    function animate(fn) {
        animations.add(fn);
        if (!rafId) rafId = requestAnimationFrame(tick);
        return () => animations.delete(fn);
    }

    function tick() {
        animations.forEach(fn => fn());
        rafId = animations.size ? requestAnimationFrame(tick) : 0;
    }

    function createStereoMeter(ctx, node) {
        const up = ctx.createGain();
        up.channelCount = 2;
        up.channelCountMode = 'explicit';
        up.channelInterpretation = 'speakers';
        const split = ctx.createChannelSplitter(2);
        node.connect(up);
        up.connect(split);
        const analysers = [0, 1].map(i => {
            const a = ctx.createAnalyser();
            a.fftSize = 1024;
            split.connect(a, i);
            return a;
        });
        const buf = new Float32Array(1024);
        return {
            read() {
                return analysers.map(a => {
                    a.getFloatTimeDomainData(buf);
                    let peak = 0;
                    for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > peak) peak = v; }
                    return peak;
                });
            },
            dispose() {
                try { node.disconnect(up); } catch (_) { /* déjà déconnecté */ }
                up.disconnect();
                split.disconnect();
            },
        };
    }

    function setMeter(el, peaks) {
        $$('.meter-fill', el).forEach((fill, i) => {
            const p = peaks ? peaks[i] || 0 : 0;
            const target = p > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(p) + 60) / 60)) : 0;
            const prev = parseFloat(fill.dataset.level || '0');
            const level = peaks ? Math.max(target, prev * 0.92) : 0;
            fill.dataset.level = String(level);
            fill.style.setProperty('--level', `${(level * 100).toFixed(1)}%`);
        });
    }

    // ---------------------------------------------------------------- Contrôle de hauteur réutilisable

    function createPitchControl(root, onChange) {
        root.classList.add('pitch');
        root.innerHTML = `
            <div class="pitch-display">
                <button class="round" data-step="-1" title="Un demi-ton plus bas">−</button>
                <div class="pitch-value">
                    <span class="num">0</span>
                    <span class="unit">demi-ton</span>
                    <span class="ratio"></span>
                </div>
                <button class="round" data-step="1" title="Un demi-ton plus haut">+</button>
            </div>
            <div>
                <input type="range" class="range semi" min="-12" max="12" step="1" value="0" aria-label="Demi-tons">
                <div class="ticks">${[-12, -9, -6, -3, 0, 3, 6, 9, 12].map(v => `<span>${v > 0 ? '+' + v : v}</span>`).join('')}</div>
            </div>
            <div class="chips">${[-5, -3, -2, -1, 0, 1, 2, 3, 5].map(v => `<button class="chip" data-value="${v}">${formatSigned(v)}</button>`).join('')}</div>
            <label class="fine" title="Double-cliquez pour remettre à zéro">
                <span>Réglage fin</span>
                <input type="range" class="range cents" min="-50" max="50" step="1" value="0" aria-label="Cents">
                <output>0 cent</output>
            </label>`;

        const state = { semitones: 0, cents: 0 };
        const semi = $('.semi', root), cents = $('.cents', root);

        function render() {
            $('.num', root).textContent = formatSigned(state.semitones);
            $('.unit', root).textContent = Math.abs(state.semitones) > 1 ? 'demi-tons' : 'demi-ton';
            const total = state.semitones * 100 + state.cents;
            const ratio = DSP.semitonesToRatio(state.semitones, state.cents);
            $('.ratio', root).textContent = `${formatSigned(total)} cents · fréquence ×${ratio.toFixed(3).replace('.', ',')}`;
            semi.value = state.semitones;
            cents.value = state.cents;
            $('output', root).textContent = `${formatSigned(state.cents)} cent${Math.abs(state.cents) > 1 ? 's' : ''}`;
            $$('.chip', root).forEach(c => c.classList.toggle('active', Number(c.dataset.value) === state.semitones && state.cents === 0));
        }

        function set(semitones, c = state.cents, notify = true) {
            state.semitones = Math.max(-12, Math.min(12, Math.round(semitones)));
            state.cents = Math.max(-50, Math.min(50, Math.round(c)));
            render();
            if (notify && onChange) onChange({ ...state });
        }

        $$('.round', root).forEach(b => b.addEventListener('click', () => set(state.semitones + Number(b.dataset.step))));
        $$('.chip', root).forEach(b => b.addEventListener('click', () => set(Number(b.dataset.value), 0)));
        semi.addEventListener('input', () => set(Number(semi.value)));
        cents.addEventListener('input', () => set(state.semitones, Number(cents.value)));
        $('.fine', root).addEventListener('dblclick', () => set(state.semitones, 0));
        render();

        return {
            get value() { return { ...state }; },
            get ratio() { return DSP.semitonesToRatio(state.semitones, state.cents); },
            set,
        };
    }

    // ---------------------------------------------------------------- Onglets

    function switchTab(name) {
        $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.panel === name));
        $$('.panel').forEach(p => p.classList.toggle('active', p.id === `panel-${name}`));
        localStorage.setItem('pitch-studio.tab', name);
        if (name === 'pitch') requestAnimationFrame(drawWaveform);
    }

    $$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.panel)));

    // ---------------------------------------------------------------- Bibliothèque

    const library = { tracks: [], filter: 'all', search: '' };
    const player = { audio: $('#player-audio'), id: null, url: null };

    async function refreshLibrary(freshId) {
        library.tracks = await Library.all();
        renderLibrary(freshId);
    }

    function badgeFor(t) {
        const shift = t.kind === 'pitched' || t.kind === 'live' ? ` ${formatShift(t.semitones || 0, t.cents || 0)}` : '';
        return `<span class="badge ${t.kind}">${KIND_LABELS[t.kind] || t.kind}${escapeHtml(shift)}</span>`;
    }

    function matchesFilter(t) {
        if (library.filter === 'all') return true;
        if (library.filter === 'pitched') return t.kind === 'pitched' || t.kind === 'live';
        return t.kind === library.filter;
    }

    function renderLibrary(freshId) {
        const q = library.search.trim().toLowerCase();
        const list = library.tracks.filter(t => matchesFilter(t) && (!q || t.name.toLowerCase().includes(q)));
        const selectedId = pitch.track && pitch.track.id;
        $('#track-list').innerHTML = list.map(t => {
            const playing = player.id === t.id && !player.audio.paused;
            return `
            <li class="track${t.id === selectedId ? ' selected' : ''}${t.id === freshId ? ' fresh' : ''}" data-id="${t.id}">
                <button class="track-play${playing ? ' playing' : ''}" data-act="play" title="Écouter">${playing ? ICONS.pause : ICONS.play}</button>
                <div class="track-meta">
                    <div class="track-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</div>
                    <div class="track-sub">${badgeFor(t)}<span class="track-info" title="${formatSize(t.size)} · ${formatDate(t.createdAt)}">${formatDuration(t.duration)} · ${formatSize(t.size)} · ${formatDate(t.createdAt)}</span></div>
                </div>
                <div class="track-actions">
                    <button class="icon-btn" data-act="pitch" title="Transposer ce morceau">${ICONS.pitch}</button>
                    <button class="icon-btn" data-act="download" title="Télécharger">${ICONS.download}</button>
                    <button class="icon-btn" data-act="rename" title="Renommer">${ICONS.edit}</button>
                    <button class="icon-btn" data-act="delete" title="Supprimer">${ICONS.trash}</button>
                </div>
            </li>`;
        }).join('');
        $('#library-empty').hidden = library.tracks.length > 0;
        const total = library.tracks.reduce((s, t) => s + (t.size || 0), 0);
        const n = library.tracks.length;
        $('#library-stats').textContent = n ? `${n} morceau${n > 1 ? 'x' : ''} · ${formatSize(total)}` : 'Vide';
        if (freshId) {
            const el = $(`.track[data-id="${freshId}"]`);
            if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }

    function updatePlayButtons() {
        $$('.track').forEach(li => {
            const btn = $('.track-play', li);
            const playing = li.dataset.id === player.id && !player.audio.paused;
            btn.classList.toggle('playing', playing);
            btn.innerHTML = playing ? ICONS.pause : ICONS.play;
        });
    }

    async function togglePlay(id) {
        if (player.id === id) {
            if (player.audio.paused) player.audio.play(); else player.audio.pause();
            return;
        }
        const track = await Library.get(id);
        if (!track) return;
        if (player.url) URL.revokeObjectURL(player.url);
        player.url = URL.createObjectURL(track.blob);
        player.id = id;
        player.audio.src = player.url;
        $('#player-name').textContent = track.name;
        player.audio.play().catch(err => toast(`Lecture impossible : ${err.message}`, 'error'));
    }

    function stopPlayerIf(id) {
        if (player.id !== id) return;
        player.audio.pause();
        player.audio.removeAttribute('src');
        player.audio.load();
        if (player.url) URL.revokeObjectURL(player.url);
        player.url = null;
        player.id = null;
        $('#player-name').textContent = 'Aucune lecture';
    }

    ['play', 'pause', 'ended'].forEach(ev => player.audio.addEventListener(ev, updatePlayButtons));

    async function downloadTrack(id) {
        const track = await Library.get(id);
        if (!track) return;
        const url = URL.createObjectURL(track.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeFileName(track.name)}.${extensionFor(track)}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function startRename(li) {
        const nameEl = $('.track-name', li);
        const id = li.dataset.id;
        const original = nameEl.textContent;
        nameEl.contentEditable = 'true';
        nameEl.focus();
        document.getSelection().selectAllChildren(nameEl);
        const finish = async save => {
            nameEl.removeEventListener('keydown', onKey);
            nameEl.contentEditable = 'false';
            const value = nameEl.textContent.trim();
            if (!save || !value || value === original) {
                nameEl.textContent = original;
                return;
            }
            const track = await Library.get(id);
            track.name = value;
            await saveTrack(track);
            if (pitch.track && pitch.track.id === id) {
                pitch.track.name = value;
                $('#source-name').textContent = value;
            }
            if (player.id === id) $('#player-name').textContent = value;
            await refreshLibrary();
        };
        const onKey = e => {
            if (e.key === 'Enter') { e.preventDefault(); nameEl.blur(); }
            if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        };
        nameEl.addEventListener('keydown', onKey);
        nameEl.addEventListener('blur', () => finish(true), { once: true });
    }

    async function deleteTrack(id) {
        stopPlayerIf(id);
        if (pitch.track && pitch.track.id === id) clearSource();
        decodedCache.delete(id);
        await Library.remove(id);
        await refreshLibrary();
        toast('Morceau supprimé.');
    }

    $('#track-list').addEventListener('click', e => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const li = btn.closest('.track');
        const id = li.dataset.id;
        switch (btn.dataset.act) {
            case 'play': togglePlay(id); break;
            case 'pitch': switchTab('pitch'); selectSource(id); break;
            case 'download': downloadTrack(id); break;
            case 'rename': startRename(li); break;
            case 'delete':
                if (btn.classList.contains('confirm')) {
                    deleteTrack(id);
                } else {
                    btn.classList.add('confirm');
                    btn.textContent = 'Supprimer ?';
                    setTimeout(() => {
                        if (!btn.isConnected) return;
                        btn.classList.remove('confirm');
                        btn.innerHTML = ICONS.trash;
                    }, 3000);
                }
                break;
        }
    });

    $('#library-search').addEventListener('input', e => { library.search = e.target.value; renderLibrary(); });
    $$('#library-filters .chip').forEach(chip => chip.addEventListener('click', () => {
        $$('#library-filters .chip').forEach(c => c.classList.toggle('active', c === chip));
        library.filter = chip.dataset.filter;
        renderLibrary();
    }));

    // ---------------------------------------------------------------- Transposer

    const pitch = { track: null, buffer: null, startOffset: 0, preview: null, job: null };
    const decodedCache = new Map();

    async function getDecoded(track) {
        if (decodedCache.has(track.id)) return decodedCache.get(track.id);
        const buffer = await AudioEngine.decodeBlob(track.blob);
        decodedCache.set(track.id, buffer);
        while (decodedCache.size > 4) decodedCache.delete(decodedCache.keys().next().value);
        return buffer;
    }

    const pitchControl = createPitchControl($('#pitch-control'), () => onPitchPreviewChange());

    async function importFiles(files) {
        let lastId = null;
        for (const file of files) {
            try {
                const buffer = await AudioEngine.decodeBlob(file);
                const ext = (file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase();
                const track = newTrack({
                    name: baseName(file.name),
                    kind: 'import',
                    duration: buffer.duration,
                    sampleRate: buffer.sampleRate,
                    channels: buffer.numberOfChannels,
                    size: file.size,
                    mime: file.type || 'audio/*',
                    ext,
                    blob: new Blob([file], { type: file.type }),
                });
                await saveTrack(track);
                decodedCache.set(track.id, buffer);
                lastId = track.id;
            } catch (err) {
                toast(`« ${file.name} » : format audio non pris en charge.`, 'error');
            }
        }
        if (lastId) {
            await refreshLibrary(lastId);
            await selectSource(lastId);
            toast(files.length > 1 ? 'Fichiers ajoutés à la bibliothèque.' : 'Fichier ajouté à la bibliothèque.', 'success');
        }
    }

    const dropzone = $('#dropzone');
    $('#file-input').addEventListener('change', e => {
        importFiles(Array.from(e.target.files));
        e.target.value = '';
    });
    ['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, () => dropzone.classList.remove('dragover')));
    dropzone.addEventListener('drop', e => {
        e.preventDefault();
        const files = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('audio/') || /\.(mp3|wav|flac|ogg|oga|m4a|aac|opus|webm)$/i.test(f.name));
        if (files.length) importFiles(files); else toast('Déposez un fichier audio.', 'error');
    });
    // Empêche le navigateur d'ouvrir un fichier déposé hors de la zone.
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => e.preventDefault());

    async function selectSource(id) {
        stopPreview();
        const track = await Library.get(id);
        if (!track) return;
        try {
            pitch.buffer = await getDecoded(track);
        } catch (err) {
            toast('Impossible de décoder ce morceau.', 'error');
            return;
        }
        pitch.track = track;
        pitch.startOffset = 0;
        localStorage.setItem('pitch-studio.source', id);
        $('#source-track').hidden = false;
        $('#dropzone').hidden = true;
        $('#source-empty').hidden = true;
        $('#source-name').textContent = track.name;
        const b = pitch.buffer;
        $('#source-meta').innerHTML = `${badgeFor(track)}<span>${formatDuration(b.duration)}</span><span>·</span><span>${b.numberOfChannels === 1 ? 'Mono' : 'Stéréo'}</span><span>·</span><span>${(b.sampleRate / 1000).toFixed(1).replace('.', ',')} kHz</span>`;
        const hint = $('#source-hint');
        const original = track.originalId && library.tracks.find(t => t.id === track.originalId);
        if (track.kind === 'pitched' && original) {
            hint.hidden = false;
            hint.innerHTML = `Ce morceau est déjà transposé. Pour une meilleure qualité, transposez plutôt l'original <button class="link" id="use-original">« ${escapeHtml(original.name)} »</button>.`;
            $('#use-original').addEventListener('click', () => selectSource(original.id));
        } else {
            hint.hidden = true;
        }
        $('#preview-btn').disabled = false;
        $('#convert-btn').disabled = !!pitch.job;
        updatePlayhead();
        drawWaveform();
        renderLibrary();
    }

    function clearSource() {
        stopPreview();
        pitch.track = null;
        pitch.buffer = null;
        localStorage.removeItem('pitch-studio.source');
        $('#source-track').hidden = true;
        $('#dropzone').hidden = false;
        $('#source-empty').hidden = false;
        $('#preview-btn').disabled = true;
        $('#convert-btn').disabled = true;
        renderLibrary();
    }

    $('#source-clear').addEventListener('click', clearSource);

    function drawWaveform() {
        const canvas = $('#waveform');
        const buffer = pitch.buffer;
        if (!buffer || !canvas.clientWidth) return;
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.width = Math.floor(canvas.clientWidth * dpr);
        const h = canvas.height = Math.floor(canvas.clientHeight * dpr);
        const g = canvas.getContext('2d');
        g.clearRect(0, 0, w, h);
        const grad = g.createLinearGradient(0, 0, w, 0);
        grad.addColorStop(0, '#7c5cff');
        grad.addColorStop(1, '#22d3ee');
        g.fillStyle = grad;
        const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
        const len = buffer.length;
        const barW = Math.max(1, Math.round(2 * dpr));
        const gap = Math.max(1, Math.round(dpr));
        const bars = Math.floor(w / (barW + gap));
        const per = len / bars;
        const peaks = new Float32Array(bars);
        let max = 0;
        for (let i = 0; i < bars; i++) {
            const start = Math.floor(i * per), end = Math.min(len, Math.floor((i + 1) * per));
            const step = Math.max(1, Math.floor((end - start) / 600));
            let p = 0;
            for (const ch of channels) for (let j = start; j < end; j += step) { const v = Math.abs(ch[j]); if (v > p) p = v; }
            peaks[i] = p;
            if (p > max) max = p;
        }
        const scale = max > 0 ? 1 / max : 1;
        for (let i = 0; i < bars; i++) {
            const bh = Math.max(2 * dpr, peaks[i] * scale * (h - 8 * dpr));
            g.fillRect(i * (barW + gap), (h - bh) / 2, barW, bh);
        }
    }

    new ResizeObserver(() => drawWaveform()).observe($('#waveform-wrap'));

    function previewPosition() {
        const p = pitch.preview;
        if (!p) return pitch.startOffset;
        return Math.min(pitch.buffer.duration, p.offset + (p.ctx.currentTime - p.startedAt) * p.rate);
    }

    function updatePlayhead() {
        if (!pitch.buffer) return;
        const pos = previewPosition();
        $('#playhead').style.left = `${(pos / pitch.buffer.duration) * 100}%`;
    }

    function setPreviewButton(playing) {
        const btn = $('#preview-btn');
        btn.innerHTML = playing
            ? `${ICONS.stop}<span>Arrêter la pré-écoute</span>`
            : `${ICONS.play}<span>Pré-écouter</span>`;
    }

    async function startPreview() {
        if (!pitch.buffer) return;
        const ctx = AudioEngine.getContext();
        await ctx.resume();
        await AudioEngine.ensureWorklets(ctx);
        player.audio.pause();
        const preserve = $('#preserve-tempo').checked;
        const ratio = pitchControl.ratio;
        const src = ctx.createBufferSource();
        src.buffer = pitch.buffer;
        let node = null;
        if (preserve) {
            node = AudioEngine.createPitchNode(ctx, ratio);
            src.connect(node).connect(ctx.destination);
        } else {
            src.playbackRate.value = ratio;
            src.connect(ctx.destination);
        }
        const offset = pitch.startOffset >= pitch.buffer.duration - 0.05 ? 0 : pitch.startOffset;
        src.start(0, offset);
        pitch.preview = { ctx, src, node, preserve, offset, startedAt: ctx.currentTime, rate: preserve ? 1 : ratio };
        src.onended = () => { if (pitch.preview && pitch.preview.src === src) stopPreview(true); };
        pitch.preview.stopAnim = animate(updatePlayhead);
        setPreviewButton(true);
    }

    function stopPreview(ended = false) {
        const p = pitch.preview;
        if (!p) return;
        pitch.startOffset = ended ? 0 : previewPosition();
        p.src.onended = null;
        try { p.src.stop(); } catch (_) { /* déjà arrêtée */ }
        p.src.disconnect();
        if (p.node) p.node.dispose();
        p.stopAnim();
        pitch.preview = null;
        setPreviewButton(false);
        updatePlayhead();
    }

    function onPitchPreviewChange() {
        const p = pitch.preview;
        if (!p) return;
        const ratio = pitchControl.ratio;
        if (p.preserve) {
            p.node.setRatio(ratio);
        } else {
            p.offset = previewPosition();
            p.startedAt = p.ctx.currentTime;
            p.rate = ratio;
            p.src.playbackRate.setValueAtTime(ratio, p.ctx.currentTime);
        }
    }

    $('#preview-btn').addEventListener('click', () => (pitch.preview ? stopPreview() : startPreview()));

    $('#preserve-tempo').addEventListener('change', () => {
        if (!pitch.preview) return;
        stopPreview();
        startPreview();
    });

    $('#waveform-wrap').addEventListener('click', e => {
        if (!pitch.buffer) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const wasPlaying = !!pitch.preview;
        stopPreview();
        pitch.startOffset = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * pitch.buffer.duration;
        updatePlayhead();
        if (wasPlaying) startPreview();
    });

    document.addEventListener('keydown', e => {
        if (e.code !== 'Space' || e.target.closest('input, textarea, select, [contenteditable="true"], button')) return;
        if (!$('#panel-pitch').classList.contains('active') || !pitch.buffer) return;
        e.preventDefault();
        if (pitch.preview) stopPreview(); else startPreview();
    });

    function setConverting(active) {
        $('#convert-progress').hidden = !active;
        $('#convert-btn').disabled = active || !pitch.buffer;
        $('#source-clear').disabled = active;
        if (active) {
            $('#convert-fill').style.width = '0%';
            $('#convert-label').textContent = 'Préparation…';
        }
    }

    async function convert() {
        const track = pitch.track, buffer = pitch.buffer;
        if (!track || !buffer) return;
        const { semitones, cents } = pitchControl.value;
        const preserveTempo = $('#preserve-tempo').checked;
        if (semitones === 0 && cents === 0) {
            toast('Choisissez une transposition différente de 0.', 'error');
            return;
        }
        stopPreview();
        setConverting(true);
        const t0 = performance.now();
        const job = AudioEngine.pitchShiftBuffer(buffer, { semitones, cents, preserveTempo }, p => {
            $('#convert-fill').style.width = `${(p * 100).toFixed(1)}%`;
            const elapsed = (performance.now() - t0) / 1000;
            const eta = p > 0.03 ? Math.max(0, elapsed / p - elapsed) : null;
            $('#convert-label').textContent = `Calcul… ${Math.round(p * 100)} %${eta !== null ? ` · encore ~${Math.ceil(eta)} s` : ''}`;
        });
        pitch.job = job;
        try {
            const channels = await job;
            $('#convert-label').textContent = 'Encodage du fichier WAV…';
            const blob = AudioEngine.encodeWavBlob(channels, buffer.sampleRate);
            const result = newTrack({
                name: `${track.name} (${formatShift(semitones, cents)} dt${preserveTempo ? '' : ', vinyle'})`,
                kind: 'pitched',
                duration: channels[0].length / buffer.sampleRate,
                sampleRate: buffer.sampleRate,
                channels: channels.length,
                size: blob.size,
                mime: 'audio/wav',
                ext: 'wav',
                semitones,
                cents,
                preserveTempo,
                parentId: track.id,
                originalId: track.originalId || track.id,
                blob,
            });
            await saveTrack(result);
            await refreshLibrary(result.id);
            const secs = ((performance.now() - t0) / 1000).toFixed(1).replace('.', ',');
            toast(`« ${result.name} » ajouté à la bibliothèque (${secs} s).`, 'success');
        } catch (err) {
            if (!err.cancelled) toast(`Échec de la conversion : ${err.message}`, 'error');
        } finally {
            pitch.job = null;
            setConverting(false);
        }
    }

    $('#convert-btn').addEventListener('click', convert);
    $('#convert-cancel').addEventListener('click', () => {
        if (pitch.job) pitch.job.cancel();
        toast('Conversion annulée.');
    });

    // ---------------------------------------------------------------- Périphériques

    function fillInputSelect(select, devices) {
        const previous = select.value;
        select.innerHTML = '';
        devices.forEach((d, i) => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            const label = d.label || `Entrée audio ${i + 1}`;
            opt.textContent = LOOPBACK_PATTERN.test(label) ? `⟲ ${label}` : label;
            select.appendChild(opt);
        });
        if (!devices.length) {
            select.innerHTML = '<option value="">Aucun périphérique d\'entrée</option>';
            return;
        }
        if (devices.some(d => d.deviceId === previous)) {
            select.value = previous;
        } else {
            const loop = devices.find(d => LOOPBACK_PATTERN.test(d.label));
            if (loop) select.value = loop.deviceId;
        }
    }

    function fillOutputSelect(select, devices) {
        const previous = select.value;
        select.innerHTML = '<option value="">Sortie par défaut de Windows</option>';
        if (!AudioEngine.supportsOutputSelection) {
            select.disabled = true;
            return;
        }
        devices.filter(d => d.deviceId !== 'default' && d.deviceId !== 'communications').forEach((d, i) => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            opt.textContent = d.label || `Sortie audio ${i + 1}`;
            select.appendChild(opt);
        });
        if ([...select.options].some(o => o.value === previous)) select.value = previous;
    }

    async function refreshDevices() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
        try {
            const { inputs, outputs, hasLabels } = await AudioEngine.listDevices();
            fillInputSelect($('#record-device'), inputs);
            fillInputSelect($('#live-device'), inputs);
            fillOutputSelect($('#live-output'), outputs);
            $$('[data-action="unlock-devices"]').forEach(b => { b.hidden = hasLabels; });
        } catch (err) {
            toast(`Liste des périphériques indisponible : ${err.message}`, 'error');
        }
    }

    document.addEventListener('click', async e => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        e.preventDefault();
        if (btn.dataset.action === 'refresh-devices') {
            await refreshDevices();
            toast('Liste des périphériques actualisée.');
        } else if (btn.dataset.action === 'unlock-devices') {
            try {
                await AudioEngine.unlockDeviceLabels();
                await refreshDevices();
            } catch (err) {
                toast(captureErrorMessage(err), 'error');
            }
        }
    });

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
        navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
    }

    // ---------------------------------------------------------------- Écoute & enregistrement

    const rec = { stream: null, recorder: null, meter: null, monitor: null, source: null, startedAt: 0, stopAnim: null, busy: false };

    const RECORD_HINTS = {
        tab: "Une fenêtre de partage s'ouvre : choisissez l'onglet qui joue la musique et laissez cochée « Partager aussi l'audio de l'onglet ».",
        system: "Dans la fenêtre de partage, choisissez « Écran entier » et cochez « Partager aussi l'audio du système » : tous les sons du PC sont enregistrés.",
        device: "Pour capter la sortie du PC, choisissez « Mixage stéréo » (à activer dans Paramètres › Son › Plus de paramètres audio › Enregistrement) ou un câble virtuel comme VB-CABLE. ⟲ = périphérique de capture de sortie.",
    };

    function recordSource() {
        return $('input[name="record-source"]:checked').value;
    }

    function onRecordSourceChange() {
        const source = recordSource();
        $('#record-device-row').hidden = source !== 'device';
        $('#record-source-hint').textContent = RECORD_HINTS[source];
    }

    $$('input[name="record-source"]').forEach(r => r.addEventListener('change', onRecordSourceChange));

    function setRecordingUi(active) {
        $('#rec-btn').classList.toggle('recording', active);
        $('#rec-btn').setAttribute('aria-label', active ? "Arrêter l'enregistrement" : "Démarrer l'enregistrement");
        $('#rec-status').textContent = active ? 'Enregistrement en cours… cliquez pour arrêter' : 'Prêt à enregistrer';
        $$('input[name="record-source"], #record-device').forEach(el => { el.disabled = active; });
        if (!active) {
            $('#rec-timer').textContent = '00:00.0';
            setMeter($('#rec-meter'), null);
        }
    }

    function cleanupRecording() {
        if (rec.stopAnim) rec.stopAnim();
        if (rec.meter) rec.meter.dispose();
        if (rec.recorder) rec.recorder.dispose();
        if (rec.monitor) rec.monitor.disconnect();
        if (rec.source) rec.source.disconnect();
        AudioEngine.stopStream(rec.stream);
        Object.assign(rec, { stream: null, recorder: null, meter: null, monitor: null, source: null, stopAnim: null });
        setRecordingUi(false);
    }

    async function startRecording() {
        rec.busy = true;
        $('#rec-btn').disabled = true;
        try {
            const source = recordSource();
            rec.stream = await AudioEngine.capture(source, $('#record-device').value, { suppressLocal: false });
            const ctx = AudioEngine.getContext();
            await ctx.resume();
            await AudioEngine.ensureWorklets(ctx);
            rec.source = ctx.createMediaStreamSource(rec.stream);
            rec.recorder = new AudioEngine.PcmRecorder(ctx, rec.source);
            rec.meter = createStereoMeter(ctx, rec.source);
            rec.monitor = ctx.createGain();
            rec.monitor.gain.value = $('#rec-monitor').checked ? 1 : 0;
            rec.source.connect(rec.monitor).connect(ctx.destination);
            rec.recorder.start();
            rec.startedAt = performance.now();
            AudioEngine.onStreamEnded(rec.stream, () => { if (rec.recorder && !rec.busy) stopRecording(); });
            rec.stopAnim = animate(() => {
                $('#rec-timer').textContent = formatTimer((performance.now() - rec.startedAt) / 1000);
                if (rec.meter) setMeter($('#rec-meter'), rec.meter.read());
            });
            setRecordingUi(true);
            if (source === 'device' && refreshDevices) refreshDevices();
        } catch (err) {
            toast(captureErrorMessage(err), err && err.name === 'NotAllowedError' ? 'info' : 'error');
            cleanupRecording();
        } finally {
            rec.busy = false;
            $('#rec-btn').disabled = false;
        }
    }

    async function stopRecording() {
        if (!rec.recorder) return;
        rec.busy = true;
        $('#rec-btn').disabled = true;
        $('#rec-status').textContent = 'Finalisation…';
        try {
            const { channels, sampleRate } = await rec.recorder.stop();
            cleanupRecording();
            const duration = channels[0].length / sampleRate;
            if (duration < 0.3) {
                toast("Enregistrement trop court : rien n'a été sauvegardé.");
                return;
            }
            let peak = 0;
            for (const ch of channels) for (let i = 0; i < ch.length; i += 7) peak = Math.max(peak, Math.abs(ch[i]));
            const blob = AudioEngine.encodeWavBlob(channels, sampleRate);
            const name = $('#rec-name').value.trim() || `Enregistrement du ${new Date().toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
            const track = newTrack({ name, kind: 'recording', duration, sampleRate, channels: channels.length, size: blob.size, mime: 'audio/wav', ext: 'wav', blob });
            await saveTrack(track);
            $('#rec-name').value = '';
            await refreshLibrary(track.id);
            if (peak < 1e-4) {
                toast('Enregistrement sauvegardé, mais aucun son n\'a été capté : vérifiez la source.', 'error', 7000);
            } else {
                toast(`« ${name} » enregistré (${formatDuration(duration)}).`, 'success');
            }
            if ($('#rec-open-after').checked) {
                switchTab('pitch');
                await selectSource(track.id);
            }
        } catch (err) {
            toast(`Échec de l'enregistrement : ${err.message}`, 'error');
            cleanupRecording();
        } finally {
            rec.busy = false;
            $('#rec-btn').disabled = false;
        }
    }

    $('#rec-btn').addEventListener('click', () => {
        if (rec.busy) return;
        if (rec.recorder) stopRecording(); else startRecording();
    });

    $('#rec-monitor').addEventListener('change', e => {
        if (rec.monitor) rec.monitor.gain.value = e.target.checked ? 1 : 0;
    });

    // ---------------------------------------------------------------- Live

    const live = { ctx: null, stream: null, source: null, node: null, inMeter: null, outMeter: null, recorder: null, recording: false, recStartedAt: 0, stopAnim: null, busy: false };

    const livePitchControl = createPitchControl($('#live-pitch-control'), () => {
        if (live.node) live.node.setRatio(livePitchControl.ratio);
    });

    function onLiveSourceChange() {
        const source = $('#live-source').value;
        $('#live-device-field').hidden = source !== 'device';
        $('#live-system-warning').hidden = source !== 'system';
    }

    $('#live-source').addEventListener('change', onLiveSourceChange);

    function setLiveUi(active) {
        const btn = $('#live-btn');
        btn.classList.toggle('stop', active);
        btn.innerHTML = active ? `${ICONS.stop}<span>Arrêter</span>` : `${ICONS.play}<span>Démarrer</span>`;
        $('#live-rec-btn').disabled = !active;
        $$('#live-source, #live-device').forEach(el => { el.disabled = active; });
        const status = $('#live-status');
        status.classList.toggle('on', active);
        if (active) {
            status.textContent = `En direct · latence ≈ ${AudioEngine.realtimeLatencyMs(live.ctx)} ms · ${(live.ctx.sampleRate / 1000).toFixed(1).replace('.', ',')} kHz`;
        } else {
            status.textContent = 'Arrêté';
            setMeter($('#live-meter-in'), null);
            setMeter($('#live-meter-out'), null);
        }
    }

    function setLiveRecordingUi(active) {
        const btn = $('#live-rec-btn');
        btn.classList.toggle('recording', active);
        btn.querySelector('span:last-child').textContent = active ? "Arrêter l'enregistrement" : 'Enregistrer la sortie';
    }

    async function startLive() {
        live.busy = true;
        $('#live-btn').disabled = true;
        try {
            const source = $('#live-source').value;
            live.stream = await AudioEngine.capture(source, $('#live-device').value, {
                suppressLocal: source === 'tab',
                excludeSelf: source === 'system',
            });
            live.ctx = new AudioContext({ latencyHint: 'interactive' });
            await AudioEngine.setOutputDevice(live.ctx, $('#live-output').value);
            await AudioEngine.ensureWorklets(live.ctx);
            live.source = live.ctx.createMediaStreamSource(live.stream);
            live.node = AudioEngine.createPitchNode(live.ctx, livePitchControl.ratio);
            live.source.connect(live.node).connect(live.ctx.destination);
            live.inMeter = createStereoMeter(live.ctx, live.source);
            live.outMeter = createStereoMeter(live.ctx, live.node);
            live.recorder = new AudioEngine.PcmRecorder(live.ctx, live.node);
            await live.ctx.resume();
            AudioEngine.onStreamEnded(live.stream, () => { if (live.ctx && !live.busy) stopLive(); });
            live.stopAnim = animate(() => {
                if (live.inMeter) setMeter($('#live-meter-in'), live.inMeter.read());
                if (live.outMeter) setMeter($('#live-meter-out'), live.outMeter.read());
                if (live.recording) {
                    $('#live-status').textContent = `● Enregistrement ${formatTimer((performance.now() - live.recStartedAt) / 1000)} · latence ≈ ${AudioEngine.realtimeLatencyMs(live.ctx)} ms`;
                }
            });
            setLiveUi(true);
        } catch (err) {
            toast(captureErrorMessage(err), err && err.name === 'NotAllowedError' ? 'info' : 'error');
            await teardownLive();
        } finally {
            live.busy = false;
            $('#live-btn').disabled = false;
        }
    }

    async function saveLiveRecording() {
        live.recording = false;
        setLiveRecordingUi(false);
        const { channels, sampleRate } = await live.recorder.stop();
        const duration = channels[0].length / sampleRate;
        if (duration < 0.3) return;
        const { semitones, cents } = livePitchControl.value;
        const blob = AudioEngine.encodeWavBlob(channels, sampleRate);
        const track = newTrack({
            name: `Live (${formatShift(semitones, cents)} dt) du ${new Date().toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`,
            kind: 'live', duration, sampleRate, channels: channels.length, size: blob.size, mime: 'audio/wav', ext: 'wav', semitones, cents, blob,
        });
        await saveTrack(track);
        await refreshLibrary(track.id);
        toast(`Sortie transposée enregistrée (${formatDuration(duration)}).`, 'success');
    }

    async function teardownLive() {
        if (live.stopAnim) live.stopAnim();
        if (live.node) live.node.dispose();
        AudioEngine.stopStream(live.stream);
        if (live.ctx) await live.ctx.close().catch(() => {});
        Object.assign(live, { ctx: null, stream: null, source: null, node: null, inMeter: null, outMeter: null, recorder: null, recording: false, stopAnim: null });
        setLiveRecordingUi(false);
        setLiveUi(false);
    }

    async function stopLive() {
        live.busy = true;
        $('#live-btn').disabled = true;
        try {
            if (live.recording) await saveLiveRecording();
        } catch (err) {
            toast(`Échec de l'enregistrement : ${err.message}`, 'error');
        } finally {
            await teardownLive();
            live.busy = false;
            $('#live-btn').disabled = false;
        }
    }

    $('#live-btn').addEventListener('click', () => {
        if (live.busy) return;
        if (live.ctx) stopLive(); else startLive();
    });

    $('#live-rec-btn').addEventListener('click', async () => {
        if (!live.recorder) return;
        if (live.recording) {
            try { await saveLiveRecording(); } catch (err) { toast(`Échec de l'enregistrement : ${err.message}`, 'error'); }
            setLiveUi(true);
        } else {
            live.recorder.start();
            live.recording = true;
            live.recStartedAt = performance.now();
            setLiveRecordingUi(true);
        }
    });

    $('#live-output').addEventListener('change', async e => {
        if (!live.ctx) return;
        try {
            await AudioEngine.setOutputDevice(live.ctx, e.target.value);
        } catch (err) {
            toast(`Impossible de changer de sortie : ${err.message}`, 'error');
        }
    });

    // ---------------------------------------------------------------- Démarrage

    window.addEventListener('beforeunload', e => {
        if (rec.recorder || live.recording || pitch.job) {
            e.preventDefault();
            e.returnValue = '';
        }
    });

    async function init() {
        const supported = 'AudioWorkletNode' in window && navigator.mediaDevices && 'indexedDB' in window;
        $('#unsupported').hidden = !!supported;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            $$('input[name="record-source"][value="tab"], input[name="record-source"][value="system"]').forEach(r => { r.disabled = true; });
            $('input[name="record-source"][value="device"]').checked = true;
            $$('#live-source option[value="tab"], #live-source option[value="system"]').forEach(o => { o.disabled = true; });
            $('#live-source').value = 'device';
        }
        onRecordSourceChange();
        onLiveSourceChange();
        switchTab(localStorage.getItem('pitch-studio.tab') || 'pitch');
        try {
            await refreshLibrary();
        } catch (err) {
            toast(`Bibliothèque indisponible : ${err.message}`, 'error', 8000);
        }
        await refreshDevices();
        const lastSource = localStorage.getItem('pitch-studio.source');
        if (lastSource && library.tracks.some(t => t.id === lastSource)) selectSource(lastSource);
    }

    init();
})();
