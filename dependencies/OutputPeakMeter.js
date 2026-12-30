// The true peak (TruePeak.js) of what an audio graph plays, measured off the
// page's main thread. A read takes tens of milliseconds on a phone (36 ms on
// average, 96 at most, OnePlus 5T, 2026-12-30), and the 360 view cannot be
// drawn while it runs: with four reads a second, 7 % of the video frames never
// reached a build that copies every frame, against 0.3 % with this meter. Here
// the page only copies the samples out of the analysers, and a worker does the
// arithmetic.
import { makeTruePeak, truePeak } from './TruePeak.js';

// The largest analyser window, 0.68 s at 48 kHz.
const WINDOW = 32768;
// Samples measured again at each read, more than the filter's 11 and than the
// context's clock can be ahead of the analyser.
const OVERLAP = 4096;

function workerMain(makeTruePeak) {
    const truePeak = makeTruePeak();
    self.onmessage = function (e) {
        let m = 0;
        for (let i = 0; i < e.data.length; i++) m = truePeak(e.data[i], m);
        self.postMessage(m);
    };
}

export const WORKER_SOURCE = () => `(${workerMain})(${makeTruePeak});`;

function startWorker() {
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE()], { type: 'text/javascript' }));
    try { return new Worker(url); }
    finally { URL.revokeObjectURL(url); }
}

export class OutputPeakMeter {
    // Listens to the first two channels of node. start makes the worker; a
    // browser that refuses one is measured on the main thread.
    constructor(context, node, start = startWorker) {
        this.context = context;
        const split = context.createChannelSplitter(2);
        node.connect(split);
        this._taps = [0, 1].map((i) => {
            const a = context.createAnalyser();
            a.fftSize = WINDOW;
            split.connect(a, i);
            return a;
        });
        this._buf = new Float32Array(WINDOW);
        this._readTo = context.currentTime;
        this._peak = 0;       // the highest result since the last read
        this._pending = 0;    // reads the worker has not answered
        this._worker = null;
        try {
            this._worker = start();
            this._worker.onmessage = (e) => { this._pending--; this._peak = Math.max(this._peak, e.data); };
            this._worker.onerror = () => this._dropWorker();
        } catch (e) { /* no worker here: read() measures */ }
    }

    // Takes the sound since the last read, at most 0.68 s, and returns the
    // highest true peak measured since then, linear, 0 in silence. The worker's
    // answer to this read comes back with the next one.
    read() {
        const now = this.context.currentTime;
        const fresh = Math.ceil((now - this._readTo) * this.context.sampleRate);
        // A worker two reads behind gets no more to do; the next read takes
        // the skipped sound along as far as the window reaches.
        if (fresh > 0 && this._pending < 2) {
            this._readTo = now;
            const from = Math.max(0, WINDOW - fresh - OVERLAP);
            const ears = this._taps.map((a) => {
                a.getFloatTimeDomainData(this._buf);
                return this._buf.slice(from);
            });
            if (this._worker) {
                this._pending++;
                this._worker.postMessage(ears, ears.map((e) => e.buffer));
            } else for (const e of ears) this._peak = truePeak(e, this._peak);
        }
        const m = this._peak;
        this._peak = 0;
        return m;
    }

    _dropWorker() {
        if (this._worker) this._worker.terminate();
        this._worker = null;
        this._pending = 0;
    }

    close() {
        this._dropWorker();
        this._taps = [];
    }
}
