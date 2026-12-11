/* global globalThis, __OPUS_DECODER_FILE__ */
// WasmOpusBackend - decode Opus-in-fMP4 DASH segments without the platform.
//
// WHY THIS EXISTS. Safari cannot decode multichannel Opus through any native
// route: decodeAudioData rejects it, WebCodecs isConfigSupported says false,
// and MSE refuses audio/mp4 opus outright (docs/IOS-SAFARI.md in the
// ambisonic-box repo carries the measurements, macOS and two iPhones). The
// SegmentAudioFeed's only platform-bound step is its decode call, so this
// backend replaces exactly that step with libopus compiled to WASM, and
// nothing else changes: same fetch tap, same ring, same scheduling, same
// drift correction.
//
// The decoder is eshaz/wasm-audio-decoders' opus-decoder, the published
// package's own dist (0.7.12, pinned exactly in package.json). Releases
// before 0.7.12 minified away its multichannel constructor options (upstream
// issue #129) and silently decoded 16 channels as stereo, which is why this
// backend once built the decoder from source.
//
// CONTRACT. decode(ctx, initBytes, prevBytes, curBytes) resolves to
// { buffer, headSmp, work }. buffer is an AudioBuffer at the STREAM's rate
// (48 kHz), not the context's; the source nodes resample on playout, and
// _storeDecoded reads its sampleRate. It holds the samples curBytes decodes
// to, preceded, when prevBytes is given, by headSmp samples of the
// predecessor's own tail: the feed crossfades its junctions over those. The
// library drops the OpusHead pre-skip after every decoder start (see
// _decoder): at the stream's start that is the trim the stream needs, after a
// discontinuity it falls inside the discarded pre-roll, and a cold start in
// the middle of the stream loses those samples. work counts the packets this
// call decoded, pre-roll included.
//
// ONE DECODER, KEPT ACROSS SEGMENTS DECODED IN ORDER. Opus is a predictive
// codec: a segment's first frames come out right only from a decoder that has
// decoded what came before them. When curBytes follows exactly the segment the
// previous call decoded (prevBytes is that same object), the decoder simply
// goes on, and every packet is decoded once, as in one pass over the stream.
// After a discontinuity (a seek, a hole, a re-decode, a segment decoded out of
// order) the decoder starts fresh and decodes the predecessor's last packets
// first, discarding their output, as RFC 7845 section 4.6 asks: "When seeking
// within an Ogg Opus stream, an implementation SHOULD start decoding (and
// discarding the output) at least 3840 samples (80 ms) prior to the seek
// target in order to ensure that the output audio is correct by the time it
// reaches the seek target." Without prevBytes the decoder starts fresh on
// curBytes, which is exact at the stream's start; anywhere else its first
// output has not converged, which the feed's cold fade is for.

// The decoder bundle is NOT imported through the build. It embeds its WASM
// as a yEnc-encoded string, and any re-encoding pass - babel transcoding,
// terser normalizing string escapes - corrupts the binary and every decode
// fails crc32 at init. That is the same kind of trap as upstream #129, where
// the minifier mangled the option names; here it would mangle the payload. It
// ships beside the app bundle as its own file and is loaded verbatim at
// runtime, and it exposes globalThis['opus-decoder'].
//
// The file's name carries a hash of its content (webpack.config.js defines
// __OPUS_DECODER_FILE__). /dist/ is cached for hours by the CDN and by
// browsers under a URL with no ?v=, so a changed file under an unchanged name
// would be served stale, and a page could end up running an app bundle
// against a decoder file that is not the one it was built with. A hashed name
// makes that pairing impossible. An unbundled page falls back to the
// package's own file name.
function decoderFileName() {
    return typeof __OPUS_DECODER_FILE__ !== 'undefined' ? __OPUS_DECODER_FILE__ : 'opus-decoder.min.js';
}
let _libPromise = null;
function loadDecoderLib() {
    if (_libPromise) return _libPromise;
    const load = (async function () {
        if (typeof globalThis !== 'undefined' && globalThis['opus-decoder']) return globalThis['opus-decoder'];
        if (typeof document !== 'undefined') {
            // served from the same directory as the app bundle
            let base = null;
            const tag = document.querySelector('script[src*="hoast360.bundle"]');
            if (tag && tag.src) base = tag.src;
            const url = new URL(decoderFileName(), base || document.baseURI).href;
            await new Promise(function (res, rej) {
                const el = document.createElement('script');
                // classic scripts inherit the PAGE's charset; on a page without
                // <meta charset> that is windows-1252, which corrupts the yEnc
                // payload's multi-byte characters and fails crc32 at init.
                // Module scripts are immune (always UTF-8), classic ones need
                // this attribute unless the server sends a charset.
                el.setAttribute('charset', 'utf-8');
                el.src = url; el.async = true;
                el.onload = res;
                el.onerror = function () { rej(new Error('cannot load ' + url)); };
                document.head.appendChild(el);
            });
        } else {
            // node harnesses: evaluate the classic script in global scope
            const fs = await import(/* webpackIgnore: true */ 'node:fs');
            const path = await import(/* webpackIgnore: true */ 'node:path');
            const here = new URL(import.meta.url).pathname;
            const src = fs.readFileSync(path.join(path.dirname(here), '..', 'node_modules',
                'opus-decoder', 'dist', 'opus-decoder.min.js'), 'utf8');
            (0, eval)(src);   // indirect eval: global scope, sets globalThis['opus-decoder']
        }
        if (!globalThis['opus-decoder']) throw new Error(decoderFileName() + ' loaded but exposed no opus-decoder global');
        return globalThis['opus-decoder'];
    })();
    _libPromise = load;
    // A load that failed must not be remembered. The promise is module-wide, so
    // one transient error (a 404 while a deploy is half done, a dropped
    // connection) would otherwise leave every later decode in the page
    // rejecting with the same error until a reload. Forgetting it lets the
    // feed's own retry make a fresh attempt.
    load.catch(function () { if (_libPromise === load) _libPromise = null; });
    return load;
}

// ---- fMP4 demux, verbatim from the proven iPhone poc (scratch/ios-probe/
// wasm-poc.html, junction 1.5x on two devices) -------------------------------

function* boxes(dv, off, end) {
    end = end === undefined ? dv.byteLength : end;
    while (off + 8 <= end) {
        let sz = dv.getUint32(off), hdr = 8;
        const t = String.fromCharCode(dv.getUint8(off + 4), dv.getUint8(off + 5),
                                      dv.getUint8(off + 6), dv.getUint8(off + 7));
        if (sz === 1) { sz = Number(dv.getBigUint64(off + 8)); hdr = 16; }
        if (sz < hdr || off + sz > end) return;
        yield { t: t, s: off + hdr, e: off + sz };
        off += sz;
    }
}

// A media segment is one or more moof+mdat pairs. Per-sample sizes live in
// trun when present; a muxer encoding fixed-size frames (ffmpeg's dash muxer
// with libopus does this) instead writes ONE default_sample_size in tfhd and
// omits the per-sample field entirely - the poc's demuxer only ever met the
// per-sample layout and refused the other. Each pair's sizes must sum to its
// mdat exactly or the parse is refused: a truncated fetch must fail loudly
// here, never decode as garbage.
export function extractPackets(ab) {
    const dv = new DataView(ab);
    const pk = [];
    let pending = null;   // sizes[] from the moof awaiting its mdat
    for (const b of boxes(dv, 0)) {
        if (b.t === 'moof') {
            const sizes = [];
            for (const b2 of boxes(dv, b.s, b.e)) if (b2.t === 'traf') {
                let defaultSize = null;
                for (const b3 of boxes(dv, b2.s, b2.e)) {
                    if (b3.t === 'tfhd') {
                        const tf = dv.getUint32(b3.s) & 0xFFFFFF;
                        let p = b3.s + 8;                    // version/flags + track_ID
                        if (tf & 0x01) p += 8;               // base_data_offset
                        if (tf & 0x02) p += 4;               // sample_description_index
                        if (tf & 0x08) p += 4;               // default_sample_duration
                        if (tf & 0x10) defaultSize = dv.getUint32(p);
                    }
                    if (b3.t === 'trun') {
                        const flags = dv.getUint32(b3.s) & 0xFFFFFF, n = dv.getUint32(b3.s + 4);
                        let p = b3.s + 8;
                        if (flags & 1) p += 4; if (flags & 4) p += 4;
                        for (let i = 0; i < n; i++) {
                            let ss = defaultSize;
                            [0x100, 0x200, 0x400, 0x800].forEach(function (bit, k) {
                                if (flags & bit) { if (k === 1) ss = dv.getUint32(p); p += 4; }
                            });
                            if (ss == null) throw new Error('no sample size in trun or tfhd');
                            sizes.push(ss);
                        }
                    }
                }
            }
            pending = sizes;
        }
        if (b.t === 'mdat') {
            if (!pending) throw new Error('mdat before moof');
            const total = pending.reduce(function (a, x) { return a + x; }, 0);
            if (total !== b.e - b.s) throw new Error('trun/mdat mismatch');
            let o = b.s;
            for (const sz of pending) { pk.push(new Uint8Array(ab.slice(o, o + sz))); o += sz; }
            pending = null;
        }
    }
    if (!pk.length) throw new Error('no moof+mdat pairs in segment');
    return pk;
}

// The dOps box in the init segment carries the multistream layout. Found by
// signature scan rather than full stsd parsing: dOps appears exactly once.
export function parseDops(ab) {
    const u = new Uint8Array(ab);
    for (let i = 0; i < u.length - 4; i++)
        if (u[i] === 0x64 && u[i + 1] === 0x4F && u[i + 2] === 0x70 && u[i + 3] === 0x73) {
            const d = u.slice(i + 4);
            const ch = d[1], family = d[10];
            // family 0 (mono/stereo) ends AT the family byte: streams, coupled
            // and the mapping table simply are not present, and reading them
            // walks into whatever box follows. RFC 7845 gives family 0 the
            // implicit layout below.
            if (family === 0) {
                return { ch: ch, preSkip: (d[2] << 8) | d[3], family: 0,
                         streams: 1, coupled: ch === 2 ? 1 : 0,
                         map: ch === 2 ? [0, 1] : [0] };
            }
            return { ch: ch, preSkip: (d[2] << 8) | d[3], family: family,
                     streams: d[11], coupled: d[12], map: Array.from(d.slice(13, 13 + ch)) };
        }
    throw new Error('no dOps in init segment');
}

// Samples at 48 kHz that one Opus packet decodes to, from its TOC byte
// (RFC 6716 section 3.1, Table 2, and 3.2.5 for code 3). In a multistream
// sample every stream's packet has the same duration (Encapsulation of Opus
// in ISOBMFF 4.3.3), so the first stream's TOC, which is the sample's first
// byte in either framing (RFC 6716 Appendix B), decides.
export function opusPacketSamples(pkt) {
    if (!pkt.length) throw new Error('empty Opus packet');
    const toc = pkt[0], config = toc >> 3, code = toc & 3;
    // frame size in units of 2.5 ms (120 samples)
    const unit = config < 12 ? [4, 8, 16, 24][config & 3]
        : config < 16 ? [4, 8][config & 1]
        : [1, 2, 4, 8][config & 3];
    let frames = code === 0 ? 1 : code === 3 ? 0 : 2;
    if (code === 3) {
        if (pkt.length < 2) throw new Error('code 3 Opus packet without a frame count');
        frames = pkt[1] & 0x3F;
        if (!frames) throw new Error('code 3 Opus packet with no frames');
    }
    const n = frames * unit * 120;
    if (n > 5760) throw new Error('Opus packet longer than 120 ms');
    return n;
}

// ---- the backend -----------------------------------------------------------

// Pre-roll after a discontinuity, in samples at 48 kHz. RFC 7845 section 4.6
// asks for "at least 3840 samples (80 ms)". On this stream's material that is
// not enough to make the output correct: measured on 16-channel segments at
// 96 kb/s per channel (2026-12-11, through this decoder, against one pass over
// the stream), 80 ms of pre-roll still left a largest error of 5.9e-2 on the
// test fixture's gated tones and 1.3e-2 on the real "directions" clip, 160 ms
// 4.1e-3 and 8.4e-4, 400 ms 5.1e-7 and 2.7e-7; the output was identical from
// 500 ms on the fixture and from 800 ms on the clip. 400 ms keeps the error
// under 1e-6 for about a fifth of one 2 s segment's decode, paid only after a
// discontinuity.
const PREROLL_SMP = 19200;
// The predecessor's tail returned ahead of each segment, for the feed's
// junction crossfade (XF_SMP in SegmentAudioFeed.js, which must not exceed it).
export const HEAD_SMP = 960;

export class WasmOpusBackend {
    constructor() {
        this._dec = null;       // one decoder, kept while segments come in order
        this._cfgKey = null;
        this._fresh = false;    // the decoder has decoded nothing since it was built or reset
        this._last = null;      // { bytes, head }: the segment the decoder state follows, and its tail
        this._queue = Promise.resolve();  // the decoder is stateful; serialize
        this._destroyed = false;
    }

    // Never await the decoder unbounded. The vendored bundle builds `ready` as
    // a bare promise that only ever RESOLVES: a failed or hung
    // WebAssembly.instantiate leaves it pending forever, and since decodes are
    // serialized, one pending await freezes every later decode with no
    // rejection for the feed's retry/strike/degrade path to catch - silent,
    // permanent, unrecoverable without a reload. A timeout converts that into
    // an ordinary rejection.
    _withTimeout(promise, ms, what) {
        let timer = null;
        return Promise.race([
            promise,
            new Promise(function (_, rej) {
                timer = setTimeout(function () { rej(new Error(what + ' timed out after ' + ms + 'ms')); }, ms);
            }),
        ]).finally(function () { if (timer) clearTimeout(timer); });
    }

    decode(ctx, initBytes, prevBytes, curBytes) {
        const self = this;
        // chain unconditionally: a rejected call must not wedge the queue
        const run = this._queue.then(function () {
            return self._decodePcm(initBytes, prevBytes, curBytes);
        });
        // Chain the NEXT call on completion only - never on the value. A
        // plain `run.catch(...)` resolves WITH the pcm, pinning the last
        // decode's channelData (about 6 MB for a 2 s 16-channel segment) for
        // as long as the backend lives.
        this._queue = run.then(function () { /* drop value */ }, function () { /* next call proceeds */ });
        return run.then(function (pcm) {
            const out = ctx.createBuffer(pcm.channelData.length, pcm.channelData[0].length, 48000);
            for (let c = 0; c < pcm.channelData.length; c++)
                out.copyToChannel(pcm.channelData[c], c, 0);
            return { buffer: out, headSmp: pcm.headSmp, work: pcm.work };
        });
    }

    async _decoder(cfg) {
        const key = JSON.stringify(cfg);
        if (this._destroyed) throw new Error('backend destroyed');
        if (this._dec && this._cfgKey === key) return this._dec;
        const OpusDecoderLib = await this._withTimeout(loadDecoderLib(), 15000, 'decoder library load');
        if (this._dec) { try { this._dec.free(); } catch (e) { /* replaced */ } }
        this._dec = null; this._cfgKey = null; this._last = null;
        // OFF THE MAIN THREAD. The main-thread decoder competes with
        // video decode, HRIR loading and the page for the same thread,
        // which on Safari showed as choppy video and a long stretch of
        // placeholder-filter audio at startup (2026-08-25). The worker
        // variant has the identical API and moves ~40 % of a core off the
        // thread that paints. Falls back if Workers are unavailable.
        // Browser only: node harnesses have no DOM Worker, and testing the
        // decode CONTRACT does not need one - correctness is identical, the
        // worker only changes which thread pays.
        const inBrowser = typeof document !== 'undefined' && typeof Worker === 'function';
        const Ctor = (inBrowser && OpusDecoderLib.OpusDecoderWebWorker)
            || OpusDecoderLib.OpusDecoder;
        this._threaded = Ctor === OpusDecoderLib.OpusDecoderWebWorker;
        // The library drops preSkip samples at the start of its output after
        // every start and reset (see CONTRACT).
        const dec = new Ctor({
            preSkip: cfg.preSkip, channels: cfg.ch, streamCount: cfg.streams,
            coupledStreamCount: cfg.coupled, channelMappingTable: cfg.map,
        });
        try {
            await this._withTimeout(dec.ready, 10000, 'decoder instantiation');
        } catch (e) {
            try { dec.free(); } catch (e2) { /* never became usable */ }
            throw e;   // rejects THIS decode; the next call rebuilds cleanly
        }
        // key set only after a decoder that actually came up: setting it
        // before the await could leave a matching key pointing at a freed
        // or half-built decoder that a later call would then reset()
        this._dec = dec; this._cfgKey = key; this._fresh = true;
        return dec;
    }

    // A decoder with no history. This bundle's reset() is free()+init, a
    // fresh WASM instance, so it needs the same timeout as construction.
    async _restart() {
        if (this._fresh) return;
        try {
            await this._withTimeout(this._dec.reset(), 10000, 'decoder reset');
        } catch (e) {
            try { this._dec.free(); } catch (e2) { /* already broken */ }
            this._dec = null; this._cfgKey = null;
            throw e;
        }
        this._fresh = true;
    }

    // Decode packets with the decoder as it stands.
    async _run(packets) {
        if (!packets.length) return null;
        this._fresh = false;
        const r = await this._dec.decodeFrames(packets);
        return r.channelData;
    }

    // After a discontinuity: decode enough of the predecessor's last packets
    // to cover the pre-roll and the head, and return only the head. A
    // predecessor shorter than that is decoded whole; if it is the stream's
    // first segment, that is the decode "from the beginning of the stream,
    // applying pre-skip as normal" that RFC 7845 section 4.6 asks for when the
    // pre-roll would reach back past the start.
    async _preroll(prevBytes) {
        const prev = extractPackets(toAb(prevBytes));
        let i = prev.length, n = 0;
        while (i > 0 && n < PREROLL_SMP + HEAD_SMP) n += opusPacketSamples(prev[--i]);
        const pcm = await this._run(prev.slice(i));
        return { packets: prev.length - i,
                 head: pcm && pcm.map(function (c) { return c.subarray(Math.max(0, c.length - HEAD_SMP)); }) };
    }

    async _decodePcm(initBytes, prevBytes, curBytes) {
        const cfg = parseDops(toAb(initBytes));
        await this._decoder(cfg);
        const cur = extractPackets(toAb(curBytes));
        let head = null, work = 0;
        try {
            if (prevBytes && this._last && this._last.bytes === prevBytes) {
                // in order: the decoder's state is the end of prevBytes
                head = this._last.head;
            } else {
                this._last = null;
                await this._restart();
                if (prevBytes) {
                    const p = await this._preroll(prevBytes);
                    work += p.packets; head = p.head;
                }
            }
            const body = await this._run(cur);
            work += cur.length;
            const headLen = head ? head[0].length : 0, bodyLen = body ? body[0].length : 0;
            if (headLen + bodyLen === 0) throw new Error('segment decoded to no samples');
            const channelData = [];
            for (let c = 0; c < cfg.ch; c++) {
                const o = new Float32Array(headLen + bodyLen);
                if (headLen) o.set(head[c], 0);
                if (bodyLen) o.set(body[c], headLen);
                channelData.push(o);
            }
            this._last = {
                bytes: curBytes,
                head: channelData.map(function (c) { return c.slice(Math.max(0, c.length - HEAD_SMP)); }),
            };
            return { channelData: channelData, headSmp: headLen,
                     work: { packets: work, segmentPackets: cur.length } };
        } catch (e) {
            // the decoder's state is no longer that of any whole segment
            this._last = null;
            throw e;
        }
    }

    destroy() {
        this._destroyed = true;
        const d = this._dec; this._dec = null; this._cfgKey = null; this._last = null;
        if (d) this._queue = this._queue.then(function () { try { d.free(); } catch (e) { /* gone */ } });
    }
}

function toAb(u8) {
    return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}
