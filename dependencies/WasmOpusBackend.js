/* global __OPUS_DECODER_FILE__ */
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
// CONTRACT. decode(ctx, initBytes, prevBytes, curBytes, opts) resolves to
// { buffer, headSmp, silencedSmp, concealed, work, prevUsed }. buffer is an
// AudioBuffer at the STREAM's rate (48 kHz), not the context's; the source
// nodes resample on playout, and _storeDecoded reads its sampleRate. It
// holds every sample curBytes presents, trimmed exactly as the container
// says (see presentWindow and keepRange), preceded, when prevBytes is
// given, by headSmp samples of the predecessor's own tail: the feed
// crossfades its junctions over those. opts.last says curBytes is the
// presentation's last segment, whose last sample may end the bitstream
// short of its frames; nothing else is trimmed at the end unless an edit
// says so. silencedSmp counts the samples at the front of curBytes' part
// that were decoded as pre-roll and replaced with silence (see
// COLD_DISCARD_SMP). concealed counts packets libopus refused and that were
// decoded as lost (see lostPackets). work counts the packets this call
// decoded, pre-roll included. prevUsed is false when prevBytes were given
// but not decoded, because the same bytes have already failed here as
// damaged (see _damaged): the call is then a decode without them. A
// rejection whose error has damaged set failed on bytes that cannot be
// decoded as they are (a segment that does not parse, a packet whose TOC
// cannot be read, more refused packets than are concealed, a decode shorter
// than the packets): with predecessor set too, on prevBytes (see _preroll),
// otherwise on curBytes. Decoding the same bytes again gives the same
// result, so the feed downloads them again instead. A rejection whose error
// has init set failed on initBytes, which cannot be read (parseInit): no
// segment can be decoded with them, whatever its own bytes, so the feed
// gives the segment up without downloading it again, and a decoder that
// cannot decode anything hands the sound over to the element after its
// strikes. The init is not downloaded again: the feed takes a different
// init on a representation for an encoder restart (SegmentAudioFeed.js,
// _onFrag), so a copy that differs from the damaged one would start a new
// timeline. Any other rejection is the decoder's own (one that would not
// load, build or reset in time, or a decode that did not finish, see
// DECODE_TIMEOUT_MS), and the same bytes may decode on another try.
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
// reaches the seek target." The caller passes prevBytes whenever it has them.
// Without them the decoder starts fresh on curBytes, which is exact at the
// stream's start; anywhere else the first samples it decodes are that
// pre-roll, and are silenced (see COLD_DISCARD_SMP).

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
/** @type {Promise<any>|null} */
let _libPromise = null;
function loadDecoderLib() {
    if (_libPromise) return _libPromise;
    const load = (async function () {
        if (typeof globalThis !== 'undefined' && globalThis['opus-decoder']) return globalThis['opus-decoder'];
        if (typeof document !== 'undefined') {
            // served from the same directory as the app bundle
            /** @type {string|null} */
            let base = null;
            const tag = /** @type {HTMLScriptElement|null} */ (document.querySelector('script[src*="hoast360.bundle"]'));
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

// ---- fMP4 demux, first written for the iPhone poc (scratch/ios-probe/
// wasm-poc.html in the ambisonic-box repo) -----------------------------------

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

function child(dv, box, type) {
    for (const b of boxes(dv, box.s, box.e)) if (b.t === type) return b;
    return null;
}

// A media segment is one or more moof+mdat pairs. Per-sample sizes and
// durations live in trun when present; a muxer encoding fixed-size frames
// (ffmpeg's dash muxer with libopus does this) instead writes ONE
// default_sample_size in tfhd and omits the per-sample field entirely. A
// missing duration falls back to tfhd's default and then to the init
// segment's trex default. Each pair's sizes must
// sum to its mdat exactly or the parse is refused: a truncated fetch must fail
// loudly here, never decode as garbage.
//
// Yields every sample as { o, sz, dd, t }: its offset and size in the
// segment, its duration, and its decode time in the track's timescale, from
// tfdt (baseMediaDecodeTime) plus the durations before it, or null when the
// segment carries no tfdt and its place in the stream is therefore unknown.
function* samples(dv, trexDuration) {
    /** @type {{ sizes: number[], durs: number[], t0: number|null }|null} */
    let pending = null;   // { sizes, durs, t0 } from the moof awaiting its mdat
    /** @type {number|null} */
    let clock = null;     // decode time just past the last sample read
    let any = false;
    for (const b of boxes(dv, 0)) {
        if (b.t === 'moof') {
            const sizes = [], durs = [];
            let t0 = null;
            for (const b2 of boxes(dv, b.s, b.e)) if (b2.t === 'traf') {
                let defaultSize = null, defaultDur = trexDuration == null ? null : trexDuration;
                for (const b3 of boxes(dv, b2.s, b2.e)) {
                    if (b3.t === 'tfhd') {
                        const tf = dv.getUint32(b3.s) & 0xFFFFFF;
                        let p = b3.s + 8;                    // version/flags + track_ID
                        if (tf & 0x01) p += 8;               // base_data_offset
                        if (tf & 0x02) p += 4;               // sample_description_index
                        if (tf & 0x08) { defaultDur = dv.getUint32(p); p += 4; }
                        if (tf & 0x10) defaultSize = dv.getUint32(p);
                    }
                    if (b3.t === 'tfdt') {
                        t0 = dv.getUint8(b3.s) === 1 ? Number(dv.getBigUint64(b3.s + 4)) : dv.getUint32(b3.s + 4);
                    }
                    if (b3.t === 'trun') {
                        const flags = dv.getUint32(b3.s) & 0xFFFFFF, n = dv.getUint32(b3.s + 4);
                        let p = b3.s + 8;
                        if (flags & 1) p += 4; if (flags & 4) p += 4;
                        for (let i = 0; i < n; i++) {
                            let ss = defaultSize, dd = defaultDur;
                            if (flags & 0x100) { dd = dv.getUint32(p); p += 4; }
                            if (flags & 0x200) { ss = dv.getUint32(p); p += 4; }
                            if (flags & 0x400) p += 4;
                            if (flags & 0x800) p += 4;
                            if (ss == null) throw new Error('no sample size in trun or tfhd');
                            sizes.push(ss); durs.push(dd);
                        }
                    }
                }
            }
            if (t0 != null) clock = t0;
            pending = { sizes: sizes, durs: durs, t0: clock };
        }
        if (b.t === 'mdat') {
            if (!pending) throw new Error('mdat before moof');
            const total = pending.sizes.reduce(function (a, x) { return a + x; }, 0);
            if (total !== b.e - b.s) throw new Error('trun/mdat mismatch');
            let o = b.s, t = pending.t0;
            for (let i = 0; i < pending.sizes.length; i++) {
                const sz = pending.sizes[i], dd = pending.durs[i];
                yield { o: o, sz: sz, dd: dd, t: t };
                any = true;
                o += sz;
                t = (t == null || dd == null) ? null : t + dd;
            }
            clock = t;
            pending = null;
        }
    }
    if (!any) throw new Error('no moof+mdat pairs in segment');
}

// Returns { packets, durations, times }: the samples (see samples()) as
// packets of their own, their durations and their decode times.
export function parseSegment(ab, trexDuration) {
    const packets = [], durations = [], times = [];
    for (const x of samples(new DataView(ab), trexDuration)) {
        packets.push(new Uint8Array(ab.slice(x.o, x.o + x.sz)));
        durations.push(x.dd); times.push(x.t);
    }
    return { packets: packets, durations: durations, times: times };
}

// What a segment's container says about its place and length, read without
// copying its packets (u8, a Uint8Array): { t0, end, smp }. t0 is its first
// sample's decode time and end the decode time just past its last sample,
// both in the track's timescale (null when it has no tfdt, or a sample has
// no duration); smp is how many samples at 48 kHz its packets decode to,
// counted from their TOC bytes (opusPacketSamples), which is what a decoder
// outputs for them before any trimming. Throws where parseSegment would, and
// for a packet whose TOC cannot be read.
export function segmentTiming(u8, trexDuration) {
    /** @type {number|null|undefined} */
    let t0;
    /** @type {number|null} */
    let end = null;
    let smp = 0;
    for (const x of samples(new DataView(u8.buffer, u8.byteOffset, u8.byteLength), trexDuration)) {
        if (t0 === undefined) t0 = x.t;
        smp += opusPacketSamples(u8.subarray(x.o, x.o + Math.min(x.sz, 2)));
        end = (x.t == null || x.dd == null) ? null : x.t + x.dd;
    }
    return { t0: t0 == null ? null : t0, end: t0 == null ? null : end, smp: smp };
}

export function extractPackets(ab) {
    return parseSegment(ab, null).packets;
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

// What the init segment says about timing: the track's timescale (mdhd), the
// movie's (mvhd), the first edit that is not empty (elst) and the empty edits
// before it, and trex's default sample duration. The init is expected to hold
// the one Opus track.
/**
 * @typedef {object} InitInfo
 * @property {ReturnType<typeof parseDops>} dops
 * @property {number} timescale       the track's (mdhd)
 * @property {number} movieTimescale  the movie's (mvhd), which elst counts in
 * @property {{ mediaTime: number, segmentDuration: number }|null} edit  the first edit that is not empty
 * @property {number} emptyTicks  the empty edits before it (media_time -1), which delay the
 *     track, converted to the track's timescale; 0 where there are none
 * @property {number|null} trexDuration  trex's default sample duration
 */
/** @returns {InitInfo} */
export function parseInit(ab) {
    const dv = new DataView(ab);
    /** @type {InitInfo} */
    const out = { dops: parseDops(ab), timescale: 48000, movieTimescale: 1000, edit: null, emptyTicks: 0, trexDuration: null };
    let emptyMovie = 0;   // in the movie's timescale until both timescales are known
    function ts(b) { return dv.getUint32(b.s + (dv.getUint8(b.s) === 1 ? 20 : 12)); }
    for (const moov of boxes(dv, 0)) {
        if (moov.t !== 'moov') continue;
        for (const b of boxes(dv, moov.s, moov.e)) {
            if (b.t === 'mvhd') out.movieTimescale = ts(b) || out.movieTimescale;
            if (b.t === 'mvex') {
                const trex = child(dv, b, 'trex');
                if (trex) out.trexDuration = dv.getUint32(trex.s + 12);
            }
            if (b.t !== 'trak') continue;
            const mdia = child(dv, b, 'mdia'), mdhd = mdia && child(dv, mdia, 'mdhd');
            if (mdhd) out.timescale = ts(mdhd) || out.timescale;
            const edts = child(dv, b, 'edts'), elst = edts && child(dv, edts, 'elst');
            if (elst) {
                const v = dv.getUint8(elst.s), n = dv.getUint32(elst.s + 4);
                let p = elst.s + 8;
                for (let i = 0; i < n && p + (v === 1 ? 20 : 12) <= elst.e; i++) {
                    const dur = v === 1 ? Number(dv.getBigUint64(p)) : dv.getUint32(p);
                    const mt = v === 1 ? Number(dv.getBigInt64(p + 8)) : dv.getInt32(p + 4);
                    p += v === 1 ? 20 : 12;
                    if (mt === -1) { emptyMovie += dur; continue; }   // an empty edit delays the track, it trims nothing
                    out.edit = { mediaTime: mt, segmentDuration: dur };
                    break;
                }
            }
        }
    }
    out.emptyTicks = emptyMovie * out.timescale / out.movieTimescale;
    return out;
}

// The span of the track, in its own timescale, that is presented. Encapsulation
// of Opus in ISO Base Media File Format (v0.6.8, opus-codec.org), 4.4: "An edit
// in the Edit List Box can achieve this demand", with "media_time = the number
// of the priming samples" and "segment_duration = the number of the valid
// samples", where a segment_duration of 0 "represents implicit duration equal
// to the sum of the duration of all samples". Its 4.3.2 calls dOps PreSkip
// "informative only" for that purpose. A file with no edit list (Shaka
// Packager writes none) still has the OpusHead's pre-skip, which RFC 7845
// section 4.2 says "SHOULD be skipped (decoded but discarded) at the beginning
// of the stream", so that is the fallback.
function presentWindow(info) {
    const e = info.edit;
    if (e) {
        const end = e.segmentDuration > 0
            ? e.mediaTime + e.segmentDuration * info.timescale / info.movieTimescale : Infinity;
        return { start: e.mediaTime, end: end };
    }
    return { start: info.dops.preSkip * info.timescale / 48000, end: Infinity };
}

// Samples at 48 kHz that one Opus packet decodes to, from its TOC byte
// (RFC 6716 section 3.1, Table 2, and 3.2.5 for code 3). In a multistream
// sample every stream's packet has the same duration (Encapsulation of Opus
// in ISOBMFF 4.3.3), so the first stream's TOC, which is the sample's first
// byte in either framing (RFC 6716 Appendix B), decides.
export function opusPacketSamples(pkt) {
    if (!pkt.length) throw new Error('empty Opus packet');
    const code = pkt[0] & 3;
    let frames = code === 0 ? 1 : code === 3 ? 0 : 2;
    if (code === 3) {
        if (pkt.length < 2) throw new Error('code 3 Opus packet without a frame count');
        frames = pkt[1] & 0x3F;
        if (!frames) throw new Error('code 3 Opus packet with no frames');
    }
    const n = frames * frameSamples(pkt[0]);
    if (n > 5760) throw new Error('Opus packet longer than 120 ms');
    return n;
}

// One frame's samples at 48 kHz for a TOC byte's configuration (RFC 6716
// section 3.1, Table 2), counted in units of 2.5 ms (120 samples).
function frameSamples(toc) {
    const config = toc >> 3;
    const unit = config < 12 ? [4, 8, 16, 24][config & 3]
        : config < 16 ? [4, 8][config & 1]
        : [1, 2, 4, 8][config & 3];
    return unit * 120;
}

// Packets that stand in for one that libopus refused: as many as it has
// frames, each one frame of the same configuration with no data, so they
// decode to exactly as many samples (RFC 6716 section 3.1). RFC 6716 section
// 3.2.1: "The special length 0 indicates that no frame is available, either
// because it was dropped during transmission by some intermediary or because
// the encoder chose not to transmit it. Any Opus frame in any mode MAY have a
// length of 0." libopus decodes such a frame with its packet loss concealment
// (opus_decode_frame: "Payloads of 1 (2 including ToC) or 0 trigger the
// PLC/DTX", and "don't conceal more than what the ToC says"). A code 0 packet
// is its TOC byte followed by the frame's data (section 3.2.2), so here the
// TOC alone. In a multistream sample every stream's packet but the last uses
// the self-delimiting framing of RFC 6716 Appendix B, whose extra length byte
// "immediately precedes the compressed data of the first Opus frame", so
// those are the TOC and a length of 0. A packet whose TOC cannot be read
// cannot be counted, and opusPacketSamples refuses it before this is reached.
export function lostPackets(pkt, streams) {
    const toc = pkt[0] & 0xFC;   // same configuration, code 0: one frame
    const frames = opusPacketSamples(pkt) / frameSamples(pkt[0]);
    const one = new Uint8Array(2 * streams - 1);
    for (let s = 0; s < streams; s++) one[2 * s] = toc;   // the length bytes stay 0
    const out = [];
    for (let f = 0; f < frames; f++) out.push(one.slice());
    return out;
}

// How many of a packet's decoded samples are presented, and from which one.
// The front is cut where the packet starts before the presented span (the
// pre-skip at the stream's start), the end where it runs past the span's end
// (an edit with a segment_duration). A sample's own duration trims only the
// LAST sample of the bitstream. Encapsulation of Opus in ISOBMFF 4.3.4 gives
// every other sample the duration of its frames ("The duration of Opus sample
// is given by multiplying the total of frame sizes for a single Opus bitstream
// expressed in seconds by the value of the timescale field in the Media Header
// Box") and lets only that one say less: "To indicate the valid samples
// excluding the padded samples at the end of Opus bitstream, the duration of
// the last Opus sample of an Opus bitstream is given by multiplying the number
// of the valid samples by the value produced by dividing the value of the
// timescale field in the Media Header Box by 48000" (Shaka ends the VOD clips
// this way: 7000 of 20000 microseconds). A duration that differs from the
// frames anywhere else is timestamp jitter, not trimming, and every decoded
// sample is kept: earshot's live output carries such durations wherever its
// input's timestamps jump (952, and 432 to 480 where the demo loop wraps,
// measured 2026-12-11), and cutting them out spliced real audio out of the
// middle of a segment as a hard splice. The feed places each segment by the
// manifest, which ends it where the durations say, and so drops the
// difference at the segment's front, under its junction crossfade. Only the
// caller
// knows which sample is the bitstream's last (lastOfStream). A duration is
// only as fine as the timescale, so a shortfall under one tick is rounding,
// not trimming: at a 1 ms timescale a 2.5 ms frame can only be written as 2 or
// 3. A packet whose place in the stream is unknown (no tfdt) is not trimmed at
// the front.
function keepRange(n, t, dur, ts, win, lastOfStream) {
    let from = 0, to = n;
    if (lastOfStream && dur != null) {
        const d48 = dur * 48000 / ts;
        if (n - d48 >= 48000 / ts) to = Math.max(0, Math.round(d48));
    }
    if (t != null) {
        if (t < win.start) from = Math.min(to, Math.ceil((win.start - t) * 48000 / ts));
        if (t + n * ts / 48000 > win.end) to = Math.max(from, Math.min(to, Math.ceil((win.end - t) * 48000 / ts)));
    }
    return { from: from, to: Math.max(from, to) };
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
// A cold decode in the middle of the stream, in samples at 48 kHz: what is
// discarded from its front. The caller passes the predecessor's bytes
// whenever it has them, and the decoder pre-rolls on them instead; a cold
// decode is left for a predecessor that was lost or damaged, or not yet in
// when the segment had to be decoded, and for a start, join or seek far
// enough into the segment that the feed does not fetch the predecessor at
// all, since the discarded front then lies before what is played
// (SegmentAudioFeed.js, _sfEnsure). With no earlier packets to pre-roll on,
// the segment's own first samples are the pre-roll. RFC 7845 section 4.6 is
// written for seeking in Ogg ("start decoding (and discarding the output) at
// least 3840 samples (80 ms) prior to the seek target"); here the first
// sample after the discard is taken as the seek target. The samples are
// replaced with silence rather than cut, so the chunk keeps its place and its
// length: the feed finds decoded chunks by their start, and fades in where
// the silence ends. How much: the RFC's 3840 is a minimum, and on this
// stream's material it leaves the output wrong. Measured (2026-12-11) by
// decoding every mid-stream segment cold against one pass over the stream,
// all 16 channels, 10 ms windows, on the test fixture's two signals, the VOD
// clips "directions", "colortones" and the projection clips, and a capture of
// the live stream: in the first 30 ms the error reached 1.8 where a segment
// starts on a burst after silence (fixture bursts, projection clips); from
// 80 ms on the largest was still 6.4e-2 (fixture), 5.7e-2 (projection),
// 2.3e-2 ("directions") and 3.0e-3 (live); "colortones" is nearly silent and
// never exceeded 2.3e-5. The error then halves about every 20 ms; from 200 ms
// on the largest was 1.1e-3 (the fixture's gated tones), 5.5e-4
// ("directions"), 6.4e-5 (the fixture's bursts), 5.2e-5 (live) and 8.2e-7
// (projection). 200 ms is discarded: past it the output is within 1.1e-3 of
// the stream's own on all of them. The cost is 200 ms of sound at the end of
// a hole, or after a predecessor that came too late to be decoded first.
export const COLD_DISCARD_SMP = 9600;
// The predecessor's tail returned ahead of each segment, for the feed's
// junction crossfade (XF_SMP in SegmentAudioFeed.js, which must not exceed it).
export const HEAD_SMP = 960;
// Refused packets concealed in one segment (see _decodePcm); more and the
// segment is refused. A choice, not a standard's number: at this stream's
// 20 ms packets, at most 60 ms of concealed audio in a 2 s segment.
const MAX_CONCEALED = 3;
// How long one call to the library's decodeFrames may take. The worker
// variant answers through a message, and a worker that has died never
// answers: the decode would then wait for ever, and every decode queued
// behind it (the queue is serial), and the feed would wait for them with no
// error to act on. A 2 s segment of 16 channels decodes in about 40 ms on a
// desktop (measured 2026-12-11, weak point 1) and the slowest device the feed
// is tested for is modelled at 1 s, so the bound is ten times that, the same
// as the decoder's own instantiation and reset bounds below. A choice, not a
// standard's number.
const DECODE_TIMEOUT_MS = 10000;

// Marks an error as one in the bytes being decoded (see CONTRACT).
function damaged(e) {
    if (e && typeof e === 'object') e.damaged = true;
    return e;
}

// Marks an error as one in the init segment (see CONTRACT).
function unreadableInit(e) {
    if (e && typeof e === 'object') e.init = true;
    return e;
}

export class WasmOpusBackend {
    constructor() {
        this._dec = null;       // one decoder, kept while segments come in order
        this._cfgKey = null;
        this._fresh = false;    // the decoder has decoded nothing since it was built or reset
        this._frames = 0;       // packets it has been given since then (the library numbers its errors so)
        /** @type {{ bytes: any, head: Float32Array[]|null }|null} */
        this._last = null;      // { bytes, head }: the segment the decoder state follows, and its tail
        this._info = null;      // { bytes, info }: parseInit of the last init seen
        this._queue = Promise.resolve();  // the decoder is stateful; serialize
        this._destroyed = false;
        // Segment bytes (the caller's Uint8Array objects) that have failed
        // here as damaged. They are not decoded again, not even as a
        // successor's pre-roll: the decoder would refuse them the same way,
        // and the successor, queued behind them, would fail as well and go
        // to the back of the queue for its decode without them (on a device
        // whose decoder barely outpaces playback, too late to be played;
        // tests/player-audio, damaged-slow-device). It is decoded without
        // them at once instead, as the caller would have asked next. Init
        // segments that failed to parse are kept here too, and refused
        // unread.
        this._damaged = new WeakSet();
    }

    // Never await the decoder unbounded. The vendored bundle builds `ready` as
    // a bare promise that only ever RESOLVES: a failed or hung
    // WebAssembly.instantiate leaves it pending forever, and since decodes are
    // serialized, one pending await freezes every later decode with no
    // rejection for the feed's retry/strike/degrade path to catch - silent,
    // permanent, unrecoverable without a reload. A timeout converts that into
    // an ordinary rejection.
    _withTimeout(promise, ms, what) {
        /** @type {number|null} */
        let timer = null;
        return Promise.race([
            promise,
            new Promise(function (_, rej) {
                timer = setTimeout(function () { rej(new Error(what + ' timed out after ' + ms + 'ms')); }, ms);
            }),
        ]).finally(function () { if (timer) clearTimeout(timer); });
    }

    decode(ctx, initBytes, prevBytes, curBytes, opts) {
        const self = this;
        const last = !!(opts && opts.last);
        // chain unconditionally: a rejected call must not wedge the queue
        const run = this._queue.then(function () {
            return self._decodePcm(initBytes, prevBytes, curBytes, last);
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
            return { buffer: out, headSmp: pcm.headSmp, silencedSmp: pcm.silencedSmp,
                     concealed: pcm.concealed, work: pcm.work, prevUsed: pcm.prevUsed };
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
        // preSkip 0: the library would drop that many samples after every
        // start and reset, in the middle of the stream too. Trimming is done
        // here, from the container (presentWindow, keepRange).
        const dec = new Ctor({
            preSkip: 0, channels: cfg.ch, streamCount: cfg.streams,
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
        this._dec = dec; this._cfgKey = key; this._fresh = true; this._frames = 0;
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
        this._fresh = true; this._frames = 0;
    }

    // Decode packets with the decoder as it stands and keep what the
    // container presents of each (keepRange); lastIdx is the index among them
    // of the bitstream's last sample, or -1. A packet libopus refuses does not
    // make the library throw: it logs, outputs no samples for that packet and
    // lists it in errors, numbered from the decoder's start or reset. Its
    // samples would be missing and every later sample misplaced, so the call
    // rejects, with the refused packets' indices in err.refused for
    // _decodePcm to conceal.
    async _run(packets, durations, times, info, win, lastIdx) {
        if (!packets.length) return null;
        let counts;
        try { counts = packets.map(opusPacketSamples); } catch (e) { throw damaged(e); }
        this._fresh = false;
        const first = this._frames;
        this._frames += packets.length;
        let r;
        try {
            r = await this._withTimeout(Promise.resolve(this._dec.decodeFrames(packets)),
                                        DECODE_TIMEOUT_MS, 'Opus decode');
        } catch (e) {
            // A decode that threw or did not finish leaves the decoder in no
            // known state, and a worker that did not answer may never answer
            // again: drop it, so the next call builds a new one (_decoder).
            this._drop();
            throw e;
        }
        if (r.errors && r.errors.length) {
            const err = /** @type {Error & { refused?: number[] }} */ (new Error('Opus decode failed: ' + (r.errors[0].message || r.errors[0])));
            err.refused = r.errors.map(function (x) { return x.frameNumber - first; });
            throw damaged(err);
        }
        const total = counts.reduce(function (a, x) { return a + x; }, 0);
        if (r.channelData[0].length !== total)
            throw damaged(new Error('decoded ' + r.channelData[0].length + ' samples where the packets hold ' + total));
        const keep = [];
        let at = 0, kept = 0;
        for (let i = 0; i < packets.length; i++) {
            const k = keepRange(counts[i], times[i], durations[i], info.timescale, win, i === lastIdx);
            if (k.to > k.from) {
                const last = keep[keep.length - 1];
                if (last && last[1] === at + k.from) last[1] = at + k.to;
                else keep.push([at + k.from, at + k.to]);
                kept += k.to - k.from;
            }
            at += counts[i];
        }
        return r.channelData.map(function (c) {
            if (keep.length === 1 && keep[0][0] === 0 && keep[0][1] === c.length) return c;
            const o = new Float32Array(kept);
            let w = 0;
            keep.forEach(function (s) { o.set(c.subarray(s[0], s[1]), w); w += s[1] - s[0]; });
            return o;
        });
    }

    // After a discontinuity: decode enough of the predecessor's last packets
    // to cover the pre-roll and the head, and return only the head. A
    // predecessor shorter than that is decoded whole; if it is the stream's
    // first segment, that is the decode "from the beginning of the stream,
    // applying pre-skip as normal" that RFC 7845 section 4.6 asks for when the
    // pre-roll would reach back past the start. The predecessor has a
    // successor, so none of its samples is the bitstream's last. A failure
    // here in the predecessor's bytes is marked as the predecessor's
    // (err.predecessor), so the caller can tell a predecessor it cannot
    // pre-roll on from a segment it cannot decode. A fault of the decoder
    // itself is not the predecessor's, wherever it happens.
    async _preroll(prevBytes, info, win) {
        try {
            let prev;
            try { prev = parseSegment(toAb(prevBytes), info.trexDuration); } catch (e) { throw damaged(e); }
            let i = prev.packets.length, n = 0;
            while (i > 0 && n < PREROLL_SMP + HEAD_SMP) n += opusPacketSamples(prev.packets[--i]);
            const pcm = await this._run(prev.packets.slice(i), prev.durations.slice(i),
                                        prev.times.slice(i), info, win, -1);
            return { packets: prev.packets.length - i,
                     head: pcm && pcm.map(function (c) { return c.subarray(Math.max(0, c.length - HEAD_SMP)); }) };
        } catch (e) {
            if (e && e.damaged) e.predecessor = true;
            throw e;
        }
    }

    async _decodePcm(initBytes, prevGiven, curBytes, last) {
        // Bytes that have failed here as damaged are refused again at once,
        // undecoded: a failsafe beside the feed, which downloads them again
        // instead of asking (SegmentAudioFeed.js, _refetch).
        if (this._damaged.has(curBytes)) throw damaged(new Error('these bytes have already failed to decode'));
        const prevBytes = prevGiven && !this._damaged.has(prevGiven) ? prevGiven : null;
        if (!this._info || this._info.bytes !== initBytes) {
            // an init that has failed to parse is refused again unread
            if (this._damaged.has(initBytes)) throw unreadableInit(new Error('this init segment has already failed to parse'));
            let info;
            try { info = parseInit(toAb(initBytes)); }
            catch (e) { this._damaged.add(initBytes); throw unreadableInit(e); }
            this._info = { bytes: initBytes, info: info };
        }
        const info = this._info.info, win = presentWindow(info);
        await this._decoder(info.dops);
        // outside the try below: nothing has been decoded, so the decoder
        // still follows the segment it followed before (_last)
        let cur;
        try { cur = parseSegment(toAb(curBytes), info.trexDuration); }
        catch (e) { this._damaged.add(curBytes); throw damaged(e); }
        const lastIdx = last ? cur.packets.length - 1 : -1;
        /** @type {Float32Array[]|null} */
        let head = null;
        let work = 0, body, concealed = 0;
        try {
            if (prevBytes && this._last && this._last.bytes === prevBytes) {
                // in order: the decoder's state is the end of prevBytes
                head = this._last.head;
            } else {
                this._last = null;
                await this._restart();
                if (prevBytes) {
                    const p = await this._preroll(prevBytes, info, win);
                    work += p.packets; head = p.head;
                }
            }
            try {
                body = await this._run(cur.packets, cur.durations, cur.times, info, win, lastIdx);
                work += cur.packets.length;
            } catch (e) {
                if (!e.refused) throw e;
                // CONCEAL A FEW REFUSED PACKETS rather than give up the whole
                // segment. libopus checks a multistream packet before it
                // decodes any of its streams (opus_multistream_decode_native
                // calls opus_multistream_packet_validate first), so a refused
                // packet left the decoder as it was, but the packets after it
                // were decoded as if it had never existed. The decoder is
                // brought back to this segment's start the way it is after a
                // discontinuity, and the segment decoded again with each
                // refused packet replaced by lost frames of the same duration
                // (lostPackets), so every sample keeps its place. More than
                // MAX_CONCEALED refused packets means the segment is damaged
                // throughout, and it is refused: the feed's damaged-segment
                // path deals with it.
                const bad = e.refused;
                if (bad.length > MAX_CONCEALED || bad.some(function (i) { return !(i >= 0 && i < cur.packets.length); }))
                    throw e;
                work += cur.packets.length;
                this._last = null;
                await this._restart();
                if (prevBytes) {
                    const p = await this._preroll(prevBytes, info, win);
                    work += p.packets;
                }
                const packets = [], durations = [], times = [];
                let li = -1;
                for (let i = 0; i < cur.packets.length; i++) {
                    if (bad.indexOf(i) < 0) {
                        packets.push(cur.packets[i]); durations.push(cur.durations[i]); times.push(cur.times[i]);
                    } else {
                        // the stand-ins take the refused packet's place in
                        // time, one frame each; the last of them keeps what
                        // is left of its duration, which matters only if it
                        // is the bitstream's last sample
                        const lost = lostPackets(cur.packets[i], info.dops.streams);
                        const fs = frameSamples(cur.packets[i][0]) * info.timescale / 48000;
                        const t0 = cur.times[i], d0 = cur.durations[i];
                        lost.forEach(function (q, f) {
                            packets.push(q);
                            durations.push(f === lost.length - 1 && d0 != null ? d0 - f * fs : fs);
                            times.push(t0 == null ? null : t0 + f * fs);
                        });
                    }
                    if (i === lastIdx) li = packets.length - 1;
                }
                body = await this._run(packets, durations, times, info, win, li);
                work += packets.length;
                concealed = bad.length;
            }
            // a cold start anywhere but the stream's own start (where the
            // encoder started cold too and the pre-skip covers it); a segment
            // with no tfdt cannot show it is the start
            const streamStart = cur.times[0] != null && cur.times[0] <= win.start;
            const silenced = !prevBytes && !streamStart && body ? Math.min(body[0].length, COLD_DISCARD_SMP) : 0;
            if (silenced) body.forEach(function (c) { c.fill(0, 0, silenced); });
            const headLen = head ? head[0].length : 0, bodyLen = body ? body[0].length : 0;
            if (headLen + bodyLen === 0) throw damaged(new Error('segment presents no samples'));
            const channelData = [];
            for (let c = 0; c < info.dops.ch; c++) {
                const o = new Float32Array(headLen + bodyLen);
                if (headLen) o.set(/** @type {Float32Array[]} */ (head)[c], 0);
                if (bodyLen) o.set(body[c], headLen);
                channelData.push(o);
            }
            this._last = {
                bytes: curBytes,
                head: channelData.map(function (c) { return c.slice(Math.max(0, c.length - HEAD_SMP)); }),
            };
            return { channelData: channelData, headSmp: headLen, silencedSmp: silenced, concealed: concealed,
                     work: { packets: work, segmentPackets: cur.packets.length }, prevUsed: !!prevBytes };
        } catch (e) {
            // the decoder's state is no longer that of any whole segment
            this._last = null;
            if (e && e.damaged) this._damaged.add(e.predecessor ? prevBytes : curBytes);
            throw e;
        }
    }

    // Forget the decoder; the next call builds a new one.
    _drop() {
        const d = this._dec;
        this._dec = null; this._cfgKey = null; this._last = null;
        if (d) { try { d.free(); } catch (e) { /* already broken */ } }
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
