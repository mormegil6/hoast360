// How much later the sound of a live manifest starts than its picture, in
// seconds, at the start of the time-shift window. attachDvrSeekClamp in
// hoast360.js uses it; the reason for the clamp is written there.
//
// Returns null when the manifest is not live or the answer cannot be read.
//
// Read from the FIRST Period only, and with each track's presentationTimeOffset
// taken off. The window starts in the first Period listed, and the S@t values
// of two Periods do not share an origin: a packager that writes one Period per
// run of the sender (GPAC here) starts each Period's timelines near zero.
// Taken over the whole manifest, as this was until rf80, a manifest whose first
// Period had only sound left gave "sound starts 186 s after the picture"
// (sound of the old Period against the picture of the new one; 3 of 1240 saved
// live manifests read more than 3 s that way, 2026-12-25), and a seek would
// have been moved that far.
//
// Two audio AdaptationSets since the keep-alive track, and the engines do not
// select the same one (WebKit takes the AAC set, Chromium the Opus set). The
// LATER start counts, which is inside both windows.
export function dvrStartDelta(mpd) {
    if (typeof mpd !== 'string' || !/type="dynamic"/.test(mpd)) return null;
    var periods = mpd.split(/(?=<Period[\s>])/);
    if (periods.length < 2) return null;
    var first = periods[1].split(/<\/Period>/)[0];
    var starts = {};
    first.split(/(?=<AdaptationSet[\s>])/).forEach(function (blk) {
        var mime = /mimeType="(audio|video)/.exec(blk);
        var ts = /timescale="(\d+)"/.exec(blk);
        var s = /<S[^>]*\st="(\d+)"/.exec(blk);            // the first S carries the window start
        if (!mime || !ts || !s) return;
        var pto = /presentationTimeOffset="(\d+)"/.exec(blk);
        var t0 = (parseInt(s[1], 10) - (pto ? parseInt(pto[1], 10) : 0)) / parseInt(ts[1], 10);
        if (!(mime[1] in starts) || t0 > starts[mime[1]]) starts[mime[1]] = t0;
    });
    if (!('audio' in starts) || !('video' in starts)) return null;
    return starts.audio - starts.video;
}

// The first Play on a live page: is the page further behind live than it should
// be? dash.js places a live page when the manifest loads and does not move it
// while it is paused, so a viewer who reads the page for N seconds before
// pressing Play would stay N seconds further behind for the whole visit (measured
// 2026-12-29: 3, 6, 10 and 13 s of waiting gave 33.7, 36.6, 40.5 and 43.6 s of
// delay where 30 s is set). dash.js's own catch-up (liveCatchup) corrects none of
// it: it is off unless the manifest is a low-latency one, and ours is not.
//
// range: dash.js's DVR window { start, end }; delay: the live delay; position:
// the element's time, all in seconds. Under 2 s, one segment, the page stays
// where it is: the picture is already buffered there.
export const FIRST_PLAY_SLACK_S = 2;
export function firstPlayIsLate(range, delay, position) {
    if (!range || !isFinite(range.start) || !isFinite(range.end)) return false;
    if (!(delay > 0) || !isFinite(position)) return false;
    return Math.max(range.end - delay, range.start) - position > FIRST_PLAY_SLACK_S;
}
