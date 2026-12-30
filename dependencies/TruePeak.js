// True peak: the highest level the waveform reaches between the samples as well
// as on them, as ITU-R BS.1770-5 Annex 2 measures it: four times oversampling
// with the 48-tap filter printed there. The converter that turns the samples
// into sound follows the waveform, so a programme whose samples stop at -1 dBFS
// can still go over full scale.
//
// makeTruePeak() holds everything it needs, because OutputPeakMeter.js also
// sends its source text to a worker: nothing outside it may be used inside, and
// no syntax for which babel adds a helper function (spread, destructuring).
export function makeTruePeak() {
    // PHASES[p][k] weighs the sample k places back. Phases 2 and 3 are phases 1 and
    // 0 read backwards.
    const P0 = [0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000, -0.0594482421875, 0.1373291015625,
        0.9721679687500, -0.1022949218750, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500];
    const P1 = [-0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250, -0.1665039062500, 0.4650878906250,
        0.7797851562500, -0.2003173828125, 0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375];
    const PHASES = [P0, P1, P1.slice().reverse(), P0.slice().reverse()];
    const TAPS = 12;
    // The most an output can exceed the largest of its 12 input samples: the
    // largest sum of a phase's absolute weights.
    const MOST = PHASES.reduce((m, p) => Math.max(m, p.reduce((a, c) => a + Math.abs(c), 0)), 0);
    const BLOCK = 64;

    // The true peak of the samples in buf, linear, never less than floor: a caller
    // that already knows a peak passes it and pays only for the places that could
    // beat it. The largest sample counts too, since the filter's passband is not
    // perfectly flat.
    return function truePeak(buf, floor = 0) {
        const n = buf.length;
        let peak = floor;
        for (let i = 0; i < n; i++) {
            const x = Math.abs(buf[i]);
            if (x > peak) peak = x;
        }
        let before = 0; // the largest of the 11 samples ahead of this block
        for (let b = 0; b < n; b += BLOCK) {
            const end = Math.min(b + BLOCK, n);
            let here = 0;
            for (let i = b; i < end; i++) here = Math.max(here, Math.abs(buf[i]));
            if (Math.max(before, here) * MOST > peak) {
                for (let i = Math.max(b, TAPS - 1); i < end; i++) {
                    for (let p = 0; p < 4; p++) {
                        const c = PHASES[p];
                        let y = 0;
                        for (let k = 0; k < TAPS; k++) y += c[k] * buf[i - k];
                        if (y < 0) y = -y;
                        if (y > peak) peak = y;
                    }
                }
            }
            before = 0;
            for (let i = Math.max(0, end - TAPS + 1); i < end; i++) before = Math.max(before, Math.abs(buf[i]));
        }
        return peak;
    };
}

export const truePeak = makeTruePeak();
