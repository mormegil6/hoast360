// Safari and video with open GOPs (HEVC with B-frames, as Apple's encoder writes it).
//
// A key frame of an open GOP is a stream access point of type 3: decoding can
// start there, but a few frames that are shown before it need the GOP before.
// ISO/IEC 14496-12 (Annex I) marks such a frame by the sample group 'rap ' and
// leaves it flagged as a non-sync sample, and GPAC writes it that way. WebKit
// looks at the sync flag only, finds no key frame in the stream and drops every
// frame (measured in Safari 27.3 and on iOS 18, 2 January 2027). Chrome reads the
// key frame from the video data itself.
//
// markOpenGopKeyframes() marks these samples as sync samples before the segment
// reaches the browser. Where the segment carries flags for the sample, they are
// changed in place. Where all samples share the default flags (GPAC writes that
// too), the field for the first sample's own flags is added to the fragment.
// Other segments come back unchanged.

const NON_SYNC = 0x10000; // sample_is_non_sync_sample

/**
 * @param {ArrayBuffer} buffer one or more whole boxes of a fragmented MP4 segment
 * @returns {ArrayBuffer} the segment to append: the same buffer, or a longer copy
 */
export function markOpenGopKeyframes(buffer) {
    const view = new DataView(buffer);
    const missing = []; // truns whose first sample needs flags of its own

    function children(from, to, visit) {
        let at = from;
        while (at + 8 <= to) {
            let size = view.getUint32(at), head = 8;
            if (size === 1 && at + 16 <= to) { // 64-bit size: a large mdat
                size = view.getUint32(at + 8) * 4294967296 + view.getUint32(at + 12);
                head = 16;
            } else if (size === 0) size = to - at;
            if (size < head || at + size > to) return;
            visit(view.getUint32(at + 4), at + head, at + size, at);
            at += size;
        }
    }

    function mark(at) {
        const flags = view.getUint32(at);
        if (flags & NON_SYNC) view.setUint32(at, (flags & ~NON_SYNC) >>> 0);
    }

    function fragment(from, to, boxes) {
        const runs = [], truns = []; // runs: [sample count, in the group]
        let absolute = false;
        children(from, to, function (type, body, end) {
            if (type === 0x74666864) absolute = (view.getUint32(body) & 1) !== 0; // tfhd with a base_data_offset
            if (type === 0x7472756e) truns.push([body, end]); // trun
            if (type !== 0x73626770 || view.getUint32(body + 4) !== 0x72617020) return; // sbgp of 'rap '
            let at = body + (view.getUint8(body) === 1 ? 12 : 8); // version 1 has a grouping_type_parameter
            const entries = view.getUint32(at);
            at += 4;
            for (let i = 0; i < entries && at + 8 <= end; i++, at += 8) runs.push([view.getUint32(at), view.getUint32(at + 4) !== 0]);
        });
        if (!runs.some(r => r[1])) return;

        let run = 0, left = runs[0][0];
        function inGroup() { // for the samples in their order
            while (run < runs.length && left === 0) { run++; left = run < runs.length ? runs[run][0] : 0; }
            if (run >= runs.length) return false;
            left--;
            return runs[run][1];
        }
        truns.forEach(function ([body, end]) {
            const has = view.getUint32(body) & 0xffffff, count = view.getUint32(body + 4);
            let at = body + 8 + (has & 1 ? 4 : 0); // data_offset
            const first = has & 4 ? at : 0; // first_sample_flags
            if (first) at += 4;
            const before = (has & 0x100 ? 4 : 0) + (has & 0x200 ? 4 : 0); // duration, size
            const step = before + (has & 0x400 ? 4 : 0) + (has & 0x800 ? 4 : 0);
            for (let i = 0; i < count && at + step <= end; i++, at += step) {
                if (!inGroup()) continue;
                if (i === 0 && first) mark(first);
                else if (has & 0x400) mark(at + before);
                else if (i === 0 && !absolute) missing.push({ body: body, boxes: boxes });
                // a later sample with the shared default flags has no place for its own
            }
        });
    }

    const offsets = []; // where the data offsets of each moof are: [moof, position]
    children(0, view.byteLength, function (type, body, end, moof) {
        if (type !== 0x6d6f6f66) return; // moof
        children(body, end, function (t, b, e, traf) {
            if (t !== 0x74726166) return; // traf
            fragment(b, e, [moof, traf]);
            children(b, e, function (u, c) {
                if (u === 0x7472756e && view.getUint32(c) & 1) offsets.push([moof, c + 8]);
            });
        });
    });
    return missing.length ? withFirstSampleFlags(buffer, missing, offsets) : buffer;
}

// A copy of the segment in which each of these truns has first_sample_flags:
// "depends on no other sample, sync sample". The sizes of the boxes around it
// grow by 4, and so does the distance from the moof to the media data.
function withFirstSampleFlags(buffer, truns, offsets) {
    const source = buffer.slice(0), view = new DataView(source), bytes = new Uint8Array(source);
    const grow = at => view.setUint32(at, view.getUint32(at) + 4);
    truns.forEach(function ({ body, boxes }) {
        view.setUint32(body, view.getUint32(body) | 4);
        boxes.concat(body - 8).forEach(grow);
        offsets.forEach(o => { if (o[0] === boxes[0]) grow(o[1]); });
    });
    const out = new Uint8Array(source.byteLength + 4 * truns.length);
    let from = 0, to = 0;
    truns.forEach(function ({ body }) {
        const cut = body + 8 + (view.getUint32(body) & 1 ? 4 : 0); // after data_offset
        out.set(bytes.subarray(from, cut), to);
        to += cut - from;
        out.set([2, 0, 0, 0], to);
        to += 4;
        from = cut;
    });
    out.set(bytes.subarray(from), to);
    return out.buffer;
}
