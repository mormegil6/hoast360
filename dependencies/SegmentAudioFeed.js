/*
 ==============================================================================
 This file is part of hoast360, the open-source, higher-order Ambisonics, 360
 degree audio/video player.

 https://github.com/thomasdeppisch/hoast360

 Authors: Thomas Deppisch, Nils Meyer-Kahlen

 This program is free software: you can redistribute it and/or modify
 it under the terms of the GNU General Public License as published by
 the Free Software Foundation, either version 3 of the License, or
 (at your option) any later version.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 GNU General Public License for more details.

 You should have received a copy of the GNU General Public License
 along with this program.  If not, see <http://www.gnu.org/licenses/>.
 ==============================================================================
 */

// SegmentAudioFeed: self-driven audio path for the combined-MPD (live) mode.
//
// Released Chromium's MSE ignores the edit list on the live video track and
// paints the picture early by the edit's net delay (Chromium 537235698, fixed
// from M159; EmptyEditProbe measures which behaviour this engine has). This was first
// misread as a fixed ~2 s delay on any Web Audio tap of an MSE-fed element;
// each elimination behind that reading (liveDelay, dash.js buffer targets, the
// tap API, playbackRate) measured only a relative offset. This module feeds the
// HOA graph from the audio DASH segments dash.js is already fetching
// (fragmentLoadingCompleted carries the bytes) instead of from the element,
// decodes them (decodeAudioData, or the WASM backend where the platform cannot
// decode 16-channel Opus), and schedules the decoded N-channel buffers on the
// AudioContext clock, aligned to the video element's currentTime and placed
// earlier by the part of the video's edit list the engine does not apply
// (presentationShiftS), so they match the picture it actually paints.
//
// Contract (binding):
//  - The video element is the sole master clock. This module never writes
//    currentTime, playbackRate, muted, or volume. When the video jumps
//    (seek, GapController), audio flushes and chases. If audio cannot keep
//    up it goes silent (bounded, logged); it never leads or drags the video.
//  - All drift correction is whole-buffer schedule-time correction applied
//    to not-yet-started chunks. Each chunk is one AudioBufferSourceNode
//    holding all N channels, so every correction moves all channels
//    identically and inter-channel phase coherence is structural. There is
//    no playbackRate and no resampling anywhere in this path.
//  - The HOA rendering graph is untouched: this module's output is a single
//    GainNode (feedBus) that the host connects to rotator.in.
//
// N (16 for 3OA, 25 for 4OA) is read from the first decoded buffer, never
// hardcoded; the host derives the ambisonic order from it.

"use strict";

import { probeEmptyEdit, MODELS as EDIT_MODELS, TRIM_MODELS } from './EmptyEditProbe.js';
import { COLD_DISCARD_SMP, parseInit, segmentTiming } from './WasmOpusBackend.js';

const HORIZON_S = 12;        // decode + schedule this far ahead of the playhead
// The segment numbers each Period of a show adds to its own (_sfLoad), so
// that the numbers of a manifest of several Periods never collide: a
// Period's own numbers are far below this (2 s segments, 63 years).
const PERIOD_N_SPAN = 1e9;
const RING_BACK_S = 30;      // encoded ring span behind the playhead
const RING_AHEAD_S = 45;     // and ahead (dash.js prefetches ~liveDelay worth)
const DEADBAND_S = 0.020;    // |drift| below this: do nothing
const STEP_MAX_S = 0.005;    // max schedule-time correction per chunk boundary
const HARD_RESYNC_S = 0.100; // |drift| above this: flush and re-anchor
// FINE TRACKING inside the deadband (see _maybeCorrect): the audio context and
// the element run on different clocks (an iPhone's context ran 17 ppm fast
// against the picture, measured 2026-12-12: 18.9 ms in 18 min), and the 5 ms
// step above only acted past 20 ms and never brought the offset back to zero.
// Each junction now moves by whole samples instead, inside its crossfade.
const FINE_WINDOW_S = 30;    // drift samples the offset is estimated from
const FINE_MIN_SPAN_S = 5;   // fewer seconds than this: the median of the last few
const FINE_GAIN = 0.5;       // share of the estimated offset taken out per correction
const FINE_MAX_SMP = 8;      // largest move per correction, in samples: 167 us, and 83 ppm at one correction per 2 s chunk; audio clocks are within about 50 ppm
const FINE_EVERY_S = 1.5;    // at most one fine correction per this much context time
// below this the estimate is left alone: the line through a browser's
// readings still wanders about 0.25 ms (the render quantum's 0.8 ms spread
// over 30 s of readings, and the slope's error over the 12 s lead), and
// correcting that would move junctions back and forth for nothing
const FINE_DEADZONE_S = 0.0005;
const FADE_S = 0.003;        // micro-fade at corrections, holes, run starts
const RAMP_S = 0.020;        // fade-out of the run's bus at a flush (see _flush)
const STALL_FADE_S = 0.050;  // slower fade when the element stalls
const PUMP_MS = 500;         // scheduler tick; also woken by events and at deadlines (_pump)
// How long after a looping clip's predicted end the clock is looked at for
// the wrap (_wrapDeadline): late enough that the element has wrapped, and
// if it has not, the watch is armed again from the clock it then reads. A
// choice, not a standard's number.
const WRAP_WATCH_S = 0.010;
// The presented-frame clock (_watchFrames, _clockPair). Choices, not a
// standard's numbers: enough frames to start from, a report counted stale
// after a quarter second, and a run start that waits at most 400 ms for the
// clock before it takes the element's instead.
const PF_MIN_FRAMES = 9;     // frames in sequence before the presented-frame clock is trusted
// The picture timeline is the middle of what the frames reported over the
// last PF_WINDOW_MS, not their latest value. Chrome lets a video's picture
// drift from its clock by up to half a frame before it drops or repeats one
// (VideoRendererAlgorithm, max_acceptable_drift_ = frame / 2, at least 1/60 s),
// so on a screen whose refresh does not divide the frame rate exactly the
// picture swings against the clock and jumps back: on a Zenfone 9 (119.4 Hz)
// a 30 fps clip in the flat view holds every frame for 4 refreshes, 33.49 ms
// against 33.33, falls about 4 ms a second behind and skips a frame about
// every 9 s, a sawtooth 33 ms deep. A 9-frame median followed it: where the
// run started in the swing set its offset (r -0.91 over 10 runs) and the
// drift steps chased it (studies/av-offset, zfl, 2026-12-15). The middle of
// the range seen over more than one swing is where the swing is centred; the
// 10th and 90th percentiles leave out a stall and the larger swing some runs
// make in their first seconds. The window rolls: the sound starts on the
// first frames as before (under PF_RANGE_MIN_MS of reports the median stands
// in, a range of a few frames being no range), and the estimate settles as
// the window fills, the drift steps following it. Replayed on the logged
// frames of 17 runs, from 12 s on it sits 0.4 ms (median) from the centre,
// the 9-frame median 7.9 ms (scratch/pf-log/sim_est3.py). On the Zenfone
// (zfx, 2026-12-15), from 12 s on, it moved under 3 ms in 5 of 6 runs in 360
// and 3 of 12 flat runs; in the other flat runs it followed a shift of about
// a frame that Chrome's reports made for 6 to 9 s, not explained yet. The
// 9-frame median moved 32 ms in every flat run. The sound at the
// screen measured the same as with the 9-frame median within the scatter
// between runs (+5.8 against +7.3 ms, about 5 ms). A report more than
// PF_MAX_AGE_MS after the last one starts the window again, as a frame from
// before playback began otherwise stays in it.
const PF_WINDOW_MS = 12000;
const PF_EDGE_Q = 0.10;
const PF_RANGE_MIN_MS = 1000;
// While that window is young, the sound is handed to the context only
// PF_YOUNG_HORIZON_S ahead instead of HORIZON_S. A run starts on the first
// frames' reports, which sit wherever Chrome's swing happens to be, up to half
// a frame off its middle; the window finds the middle within seconds, but a
// correction is heard only after what is already scheduled has played, and
// with 12 s scheduled the sound stayed off for 15 s (the player audio test
// frame-clock-swing; on the Zenfone, pairs in a run's first 12 s averaged
// +17.9 ms, 0.0 from 18 s on, zfx 2026-12-15). With 2 s scheduled the test's
// sound settles at 13 s instead of 22; the window itself needs one whole
// swing, about 9 s, before it knows the middle. On the Zenfone (zfh, 12 runs
// each way, flat) pairs in a run's first 12 s sat 10.9 ms from the picture on
// average against 18.2 with 12 s scheduled (one-sided permutation p 0.03).
// Decoding still runs HORIZON_S ahead; only the scheduling waits. The window
// counts as young until it spans PF_SETTLED_MS.
const PF_YOUNG_HORIZON_S = 2;
const PF_SETTLED_MS = 0.9 * PF_WINDOW_MS;
const DEADBAND_EXACT_S = 0.003; // step deadband while anchored on the presented frame
const PF_MAX_AGE_MS = 250;   // a frame report older than this: the clock is not running
const PF_WAIT_MS = 400;      // how long a run start waits for that clock before taking the element's
// expectedDisplayTime is a DOMHighResTimeStamp on the clock of the callback's
// own now (performance.now()), a few frames from it. Safari reports it, and
// presentationTime, on another clock whenever the element plays through
// MediaSource or ManagedMediaSource: hundreds of thousands of seconds before
// now, constant during playback: WebKit passes the time since its video
// renderer started where a timestamp belongs (WebKit bug 336220,
// https://bugs.webkit.org/show_bug.cgi?id=336220). Seen on macOS Safari 27.2,
// on iOS 27.2.1 in Safari and in Chrome (WebKit underneath), and on iOS 18.7
// (scratch/rvfc-clock, 2026-12-14); a plain src is correct on all of them. On the iPhone XS the report was -150379614 ms
// against a now of 9812 ms (studies/av-offset, iosdiag-real-1). Paired with
// getOutputTimestamp that placed the picture at media time 150000 s and
// scheduled every buffer in the past: a silent session. A report further than
// this from its now is not trusted, and the frame clock is then not used on
// that element.
const PF_SANE_MS = 1000;
// What the screen adds after Chrome's expectedDisplayTime. On Android that
// time is the next vsync plus one vsync period, worked out in advance and
// never corrected by when the frame really showed (Chromium's
// video_frame_submitter.cc and video_frame_compositor.cc), so composition and
// scan-out are not in it. A photodiode on the screen saw the frame 26 ms after
// it on a OnePlus 5T and 26 to 29 ms after it on a Zenfone 9, plain or
// through MSE, muted or not; with this taken off, the player measured +3 to
// +16 ms (sound after picture) on both phones through their headphone jacks,
// and on the Zenfone the same from 37 to 52 °C (studies/av-offset,
// 2026-12-13 to 15). A USB-C audio adapter adds about 11 ms that the phone
// does not report (Zenfone 9, 2026-12-14), which no value here can know of.
// Measured on Android only, so 0 elsewhere. That is not shown to be right:
// on a MacBook Pro, Chrome's player leaves the sound about 40 ms before the
// picture, as Chrome's own video element does (36 ms), and one Mac is too few
// to set a value for all of them. Safari does not get here: its frame times
// are not trusted (PF_SANE_MS).
// Firefox makes up its time differently (the next refresh, nsRefreshDriver::
// RunVideoFrameCallbacks), so this is not for it: with it, its flat view was
// 20 ms late on the Zenfone (studies/av-offset, zfffb, 2027-01-01).
// To be removed when Chromium 597427358 is fixed, or the lag counts twice
// (TEMPORARY-FIXES.md).
const DISPLAY_LAG_S = (typeof navigator !== 'undefined' && /Android.*Chrome\//.test(navigator.userAgent)) ? 0.027 : 0;
const START_LEAD_S = 0.08;   // scheduling lead when starting a run
// The page's sound delay is held to this either way. The measured gaps
// between sound and picture at the screen are 0 to 80 ms (studies/av-offset
// RESULTS.md, Part 2); a value past this is a typing slip, not a screen.
const MAX_AUDIO_DELAY_S = 0.25;
// Two media times are taken as the same point within this: a chunk's start
// and the junction it is to be placed at (_decodedNear and the queries after
// it), or a chunk's end and the next one's start where their containers
// cannot be read (_adjacent). They come from the manifest, and the
// junction moves off them by the drift corrections (STEP_MAX_S each) and by
// the pre-skip a cold decodeAudioData decode may lose at its front (312
// samples, 6.5 ms, in this stack's streams). Far below the segment durations
// this stack writes, so a chunk is never taken for its neighbour. A choice,
// not a standard's number. Where the containers can be read, whether two
// segments meet is decided from them exactly (_adjacent).
const JOIN_TOL_S = 0.030;
// A chunk whose predecessor is still on its way waits for it, so it can be
// decoded warm, until it is this close to playing; then it is decoded cold, so
// it is ready if the predecessor never comes. The margin is this plus two
// decodes as this device has recently timed them (queueing included): one
// ahead of it in the queue and its own. Also how close to playing a cold
// chunk waits for its warm decode (_schedule). The pump wakes at both
// deadlines (_deadlineIn), so this is a margin for a decode slower than the
// recent ones and for a wake that runs late on a busy main thread. It was
// one pump interval (PUMP_MS) when only the timer pump took these
// decisions. A choice, not a standard's number; the listening test gives
// the same sound with 0.25 (2026-12-11), so it is not tuned by it.
const COLD_DEADLINE_S = 0.5;
const FREEZE_S = 0.9;        // element clock unchanged this long while running: a stall
// A cold decode in the middle of the stream (no predecessor to be had) is
// silent for its first COLD_DISCARD_SMP samples at 48 kHz, the unconverged
// output, discarded as RFC 7845 section 4.6 has a decoder discard its
// pre-roll before a seek target (WasmOpusBackend.js gives the measurement
// and how the rule is applied here), and then fades in from silence over
// this long, so the sound does not start on a step. A choice, not a
// standard's number: a raised cosine this short is a declick, and costs
// almost nothing of the converged sound after it.
const COLD_FADE_S = 0.010;
// How long a start or seek waits for the predecessor of a chunk whose front
// it would otherwise play cold (_coldStartWait). A choice, not a standard's
// number: the predecessor is asked for together with the chunk and normally
// lands within a round trip of it, and one that has not come in a second is
// slow or lost, so the start then takes the cold decode and its discarded
// front rather than stay silent longer. While the picture plays the wait
// ends sooner, once the front has gone past.
const COLD_FRONT_WAIT_S = 1.0;
// crossfade span at junctions, in samples: a warm decode makes the overlapped
// content of consecutive decodes identical, so a linear fade pair sums to 1.0
// and the join is immune to engine start()-time quantization (real Safari
// rounds to 128-sample quanta; butt joints there tick every 2 s). The WASM
// backend returns the very samples it decoded for the predecessor, or after a
// discontinuity a decode of them measured within 1e-6 of those;
// decodeAudioData decodes the whole pair. No larger than the backend's
// HEAD_SMP.
const XF_SMP = 256;
// The longest an Opus packet can be, in samples at 48 kHz. RFC 6716 section
// 3.2.5: "the audio duration contained within a packet MUST NOT exceed 120
// ms". The slack of the sample count check where a stream's container cannot
// be read (_fewestDecodedSmp).
const MAX_OPUS_PACKET_SMP = 5760;
// LIVE MANIFEST REFRESH (_sfEnsure). A manifest that says it is live
// (type="dynamic") is read again every minimumUpdatePeriod it declares, held
// between MPD_REFRESH_FLOOR_MS and MPD_REFRESH_CEIL_MS; one that declares
// none, or a static one, only when the horizon nears the snapshot's last
// known segment (MPD_REFRESH_LEAD_S), and then at most every
// MPD_REFRESH_FALLBACK_MS. Earshot declares PT2S. Reading it at 5 s
// whatever it declared found a segment written 4 s before it played up to
// 5 s late after an encoder restart (tests/player-audio, live-restart-seek).
// It is also read again at once (no sooner than the floor) when the playhead
// lies before the snapshot's first segment, which a timeline that slid
// before an encoder restart puts there once the picture moves to the new
// run (live-restart-no-init); a window that has not slid starts at zero in
// both runs, and there the restart is found by the rules in _isRebased.
// And at once when dash.js has loaded a live manifest whose
// availabilityStartTime is not the one the feed last read
// (_onManifestLoaded): dash.js polls it too, and an encoder restart
// changes it. The floor and ceiling are choices, not a
// standard's numbers: the floor keeps a manifest that declares PT0S from
// being read on every pump, and the ceiling keeps a restart from going
// unnoticed for longer than that.
const MPD_REFRESH_LEAD_S = 4;
const MPD_REFRESH_FALLBACK_MS = 5000;
const MPD_REFRESH_FLOOR_MS = 1000;
const MPD_REFRESH_CEIL_MS = 10000;
// A read of the manifest that has not answered in this long has failed, and
// the next one is sent (the backoff in _selfFetchSetup). Nothing else bounds
// it, and only one read is on its way at a time: a request that never
// answered stopped every read after it, and a restart after that was never
// found (tests/player-audio, live-manifest-hang). The same as the refresh
// ceiling, so a hung read delays the next one no longer than the slowest
// refresh pace would. A choice, not a standard's number.
const MPD_READ_TIMEOUT_MS = MPD_REFRESH_CEIL_MS;
// run start: wait for this much decoded content before anchoring, so Safari's
// busy first seconds do not underrun-resync audibly before settling
// Cushion required before the first note sounds, and it is load-bearing.
// Moving decode into a worker looked like it should have made this cheap, so it
// was swept downward on 2026-08-26 to cut startup latency. It does not survive:
//   1.2  resync on the first run, re-anchor at 0.79 s
//   2.0  resync in 2 of 3 runs, same 0.79 s re-anchor
//   2.5  resync in 2 of 3 runs
//   3.5  clean across every run
// The re-anchor lands around 0.8 s and is audible as a drop, which is a worse
// artifact than the wait it buys back. Do not lower this without re-running
// seam-check several times: a single clean run means nothing here, all three
// lower values passed once before failing.
const MIN_START_AHEAD_S = 3.5;    // contiguous decoded audio needed before a run starts
// THE NEW RUN'S OPENING. After an encoder restart the picture plays the old
// run from its buffer until dash.js moves it onto the new one; on an iPhone
// (Safari, the stack's own encoder restarted, 8 runs) it moved to the new
// run's start (it seeked to 0). Meanwhile the feed fetches and decodes the
// new run's first segments up to this far past its start, so that its sound
// can start as soon as the picture gets there: a start needs
// MIN_START_AHEAD_S of decoded sound, and two 2 s segments decoded one after
// the other only once the picture had moved cost half a second of silence
// (tests/player-audio, live-restart-reanchor). If the picture lands
// elsewhere, the feed fetches there as after any seek and this was only
// extra downloads. What a start needs, plus one 2 s segment for where in
// its first segment the picture lands. A choice, not a standard's number.
const NEW_RUN_OPENING_S = MIN_START_AHEAD_S + 2;
const WATCHDOG_S = 15;       // no audio fragments for this long: degrade
const STRIKE_WINDOW_S = 60;  // decode-failure strikes counted in this window
const STRIKE_LIMIT = 3;      // segments failing in a row, none decoding between
const UNDERRUN_FLOOR_S = 0.1;  // fade out when scheduled audio runs this low
// The junction waits for a chunk that is still being fetched or decoded only
// while more than this much audio is still scheduled ahead of it; below that it
// gives the chunk up as a hole. The pump wakes at that moment (_deadlineIn),
// so the jump is decided there, and the margin over the underrun floor is
// for a wake that runs late on a busy main thread (a choice, not a
// standard's number). It used to include one pump interval (PUMP_MS), as
// only the timer pump decided, anywhere in the half second after the
// deadline: a segment that arrived 0.5 s before it played was then kept
// or given up as a hole by where the ticks fell (tests/player-audio,
// pause-while-late, lost with the wake and the old margin).
const HOLE_WAIT_SLACK_S = UNDERRUN_FLOOR_S + 0.25;
const REJOIN_DEPTH_S = 2;      // and rejoin only with this much decoded again
// A segment whose bytes cannot be decoded is downloaded again, never decoded
// again as it is: a decoder given the same bytes fails the same way. At most
// this many downloads after the first, the first at once (a transfer's fault
// is usually gone a moment later) and each later one REFETCH_BACKOFF_MS
// after the one before, doubling. Choices, not a standard's numbers: two
// fit well inside the HORIZON_S a segment is normally fetched ahead, and a
// segment damaged at its source comes back the same and is given up after
// the first (_onRefetched).
const REFETCH_MAX = 2;
const REFETCH_BACKOFF_MS = 500;
// How long one decodeAudioData call may take before the feed stops waiting
// for it. Nothing else bounds the wait, and a call that never settled
// kept its chunk a first decode in flight for ever: the junction
// waited for it (_decodePendingAt) and the rest of the stream was silent
// (tests/player-audio, chromium-decoder-hangs). The same bound as the WASM
// backend's own (DECODE_TIMEOUT_MS in WasmOpusBackend.js), ten times the
// slowest device the feed is tested for. A choice, not a standard's number.
const NATIVE_DECODE_TIMEOUT_MS = 10000;
// THE WAY BACK FROM THE ELEMENT'S AUDIO. A feed that has handed the sound
// over (_degrade) does not stay off: it tries one segment again (_probe)
// PROBE_FIRST_S after the hand-over, and after every probe that fails waits
// twice as long as before, up to PROBE_MAX_S. A probe that decodes brings the
// feed back (_close), and the sound returns to it at its next run start
// (_startNode). Choices, not a standard's numbers: the first probe comes
// soon because the commonest cause, a decoder that died, is rebuilt on the
// next call (WasmOpusBackend.js drops a decoder that failed), and the cap
// keeps a feed that cannot decode at all (a platform without the codec, an
// unreadable init) to one segment downloaded every half minute, decoded
// once, or twice when it fails behind a predecessor that may be the damaged
// one (_probeDecode).
const PROBE_FIRST_S = 2;
const PROBE_MAX_S = 30;
// A probe's target lies this far past the playhead, plus two decodes as this
// device has timed them, so its decode is in hand before it plays and the
// run that follows can start on it.
const PROBE_LEAD_S = 1;
// A probe that has not finished in this long has failed: the decode is
// bounded (DECODE_TIMEOUT_MS, NATIVE_DECODE_TIMEOUT_MS) but a download is not.
const PROBE_TIMEOUT_MS = 20000;
// The feed has to stay back this long before a later hand-over starts the
// probes from PROBE_FIRST_S again; within it the pace goes on from where it
// was, so a stream that keeps failing soon after each return is not
// probed at the first pace for ever.
const PROBE_STABLE_S = 60;
// The fade across which the sound passes between the feed and the page's
// element path, both ways: the feed's sound fades out while the element's
// fades in, over the same span of the context clock (onDegrade, onRecover).
// Long enough to be no click when the two paths are not in time with each
// other (the element's audio on Chromium is not, see the header), short
// enough that two offset copies of the programme are not heard as an echo.
// A choice, not a standard's number.
const HANDOVER_FADE_S = 0.050;
// The page is told of a hand-over this long before it, so that the fade it
// schedules on the context clock is still ahead (a timer can run late on a
// busy main thread). A choice, not a standard's number.
const HANDOVER_LEAD_S = 0.25;
// ONE RECORD PER SEGMENT. Everything the feed knows about one audio segment
// is in one record (this.segs, by _key; made by _segAt):
//   entry      the bytes in hand, also in this.ring, which orders them by
//              time; null when none are
//   buf        the decoded sound the scheduler places (_storeDecoded), or
//              null; a cold one is replaced when it is decoded warm again
//   phase      what the bytes need next:
//                absent   no bytes in hand
//                due      a decode: the first, or once more after a failure
//                         (alone, faulted below)
//                done     decoded; nothing more unless buf is cold and its
//                         predecessor has come (_ensureDecoded)
//                refetch  the bytes failed to decode, and a download of
//                         them again is asked for or on its way (_refetch)
//                failed   given up until new bytes arrive: a hole
//   decodes    decodes of it running, each in one of the two decode slots
//   fetches    downloads of it on their way (_sfFetch); n and asked: its
//              segment number, and whether it has been asked for since the
//              last discontinuity (_forgetFetched), so it is asked for once
//   alone      decode it without its predecessor: a pair decode failed in a
//              way that may be the predecessor's (on the decodeAudioData
//              route whichever half failed, on the WASM route
//              err.predecessor), or the WASM backend decoded it without the
//              predecessor, whose bytes had failed (prevUsed false); cleared
//              when new bytes for it or its predecessor arrive (_onFrag)
//   faulted    the decoder itself failed on it once
//   waitEnded  the junction has ended its wait for its predecessor
//              (_schedule)
//   bad, tries, bust  bytes of it that failed to decode, downloads of it
//              asked for since, and whether the next goes past a shared
//              cache (_refetch)
// The phase changes only along PHASES (_setPhase, which refuses any other
// change, logs it and counts it in counters.badPhase; a caller whose change
// is refused does nothing more with the record). buf is held apart from the
// phase: a decode that lands keeps its sound whatever the bytes need next,
// and a cold sound plays while its warm decode runs. New bytes make a
// record due, or done where it holds sound; leaving the ring makes it
// absent. The flags beside the phase are not free either: what each phase
// requires of them is written in _recordFault and checked whenever a
// record's phase changes and for every record after each pump
// (_checkRecords), a breach logged and counted in counters.badRecord. The
// listening test fails a run in which either counter is not zero.
// Types for npm run typecheck (tsconfig.json). Loose where a structure is
// read in one place only; what they pin down is where a value may be null.
/**
 * @typedef {object} SegRecord  one audio segment (see PHASES below)
 * @property {string} key
 * @property {number} epoch
 * @property {string} [pk]  the Period it belongs to (_periodOf), once known
 * @property {number} t
 * @property {number} dur
 * @property {RingEntry|null} entry
 * @property {DecodedBuf|null} buf
 * @property {string} phase
 * @property {number} decodes
 * @property {number} fetches
 * @property {number|null} n
 * @property {boolean} asked
 * @property {boolean} alone
 * @property {boolean} faulted
 * @property {boolean} waitEnded
 * @property {Uint8Array|null} bad
 * @property {number} tries
 * @property {boolean} bust
 * @property {number} refetchId
 * @property {number|null} refetchTimer
 */
/**
 * @typedef {object} RingEntry  the bytes in hand for a segment (_onFrag)
 * @property {number} epoch
 * @property {string} pk  the Period it belongs to, '' where none is known (_periodOf)
 * @property {number|null} pStart  that Period's start, in presentation seconds
 * @property {number} t
 * @property {number} dur
 * @property {number|null} mst  the manifest's start for it in media time, seconds (dash.js's
 *     FragmentRequest.mediaStartTime: t less the Period's start plus its presentationTimeOffset),
 *     null where the request does not carry one (_containerPlace)
 * @property {Uint8Array} bytes
 * @property {boolean} last
 * @property {string|null} url
 * @property {boolean} fromCache
 * @property {SegRecord} seg  set as the entry is filed (_onFrag)
 * @property {any} [timing]  segmentTiming's answer, once read (_timingOf)
 */
/**
 * @typedef {object} DecodedBuf  a segment's decoded sound (_storeDecoded)
 * @property {number} t
 * @property {number} dur
 * @property {number} preS
 * @property {AudioBuffer} buffer
 * @property {number} lastUse
 * @property {boolean} cold
 * @property {number} discardS
 * @property {string} key
 */
/**
 * @typedef {object} InitRecord  an audio init segment (this.inits)
 * @property {Uint8Array} bytes
 * @property {number} epoch
 * @property {string} rep
 * @property {string} pk  the Period whose chunks it decodes (_periodOf)
 * @property {string|null} url
 * @property {number} [timecodeScale]
 * @property {any} [info]  parseInit's answer, once read (_initInfo)
 */
/**
 * @typedef {object} FeedNode  a scheduled AudioBufferSourceNode (_startNode)
 * @property {AudioBufferSourceNode} src
 * @property {GainNode} gain
 * @property {number} ctxStart
 * @property {number} endCtx
 * @property {number} endT
 */
/** @typedef {{ ctxAt: number, mediaAt: number, exact: boolean, lead: number|null }} Anchor */
/** @typedef {{ [k: string]: any }} Loose  a structure typed no further */

const PHASES = {
    absent: ['due', 'done'],
    due: ['done', 'refetch', 'failed', 'absent'],
    done: ['due', 'refetch', 'failed', 'absent'],
    refetch: ['due', 'done', 'failed', 'absent'],
    failed: ['due', 'done', 'absent'],
};

export default class SegmentAudioFeed {

    // opts: { context, getElement, onReady(N), onDegrade(reason, handover),
    //         onRecover(handover), onStatus(status) }
    // onDegrade: the feed hands the sound over to the page's element path.
    // onRecover: the feed takes it back. handover is { atCtx, fadeS }: the
    // feed's sound fades out (onDegrade) or in (onRecover) linearly from
    // context time atCtx over fadeS seconds, and the page fades its element
    // path the other way over the same span, so the two sum to one and the
    // programme is neither doubled nor cut. onStatus: see _emitStatus.
    // Every field of the feed is declared here, with what it holds and the
    // method that keeps it; no method adds a field of its own. The initial
    // values are the ones the code reads as "not yet" (undefined where it
    // tests for undefined, null where it tests == null).
    constructor(opts) {
        this.ctx = opts.context;
        this.getElement = opts.getElement;
        this.onReady = opts.onReady || function () { };
        this.onDegrade = opts.onDegrade || function () { };
        this.onRecover = opts.onRecover || function () { };
        this.onStatus = opts.onStatus || function () { };

        this.feedBus = this.ctx.createGain();
        this.feedBus.gain.value = 1;   // and it stays at one: a flush fades the run's own bus (see _flush)
        /** @type {GainNode|null} */
        this.runBus = null;            // this run's GainNode into feedBus, made on its first node
        this._ending = 0;              // stopped nodes whose ended event has not come yet (_endNodes)

        // TWO EPOCHS. An epoch is one encoder run's timeline: a restart starts
        // the media times and segment numbers again from zero, so the same
        // time means different sound in two epochs. epoch is the newest one
        // seen, which every download goes to (_sfFetch). playEpoch is the one
        // the picture shows, which the scheduler, the decoder and the
        // queries behind them read (_decodedAt and the rest): the picture
        // goes on playing the old run from its buffer for a while after the
        // manifest has shown the restart, and its sound is the old run's
        // until its playhead is on the new one (_followPicture).
        this.epoch = 0;
        this.playEpoch = 0;
        this.presentationShiftS = 0; // video elst delay the engine does not apply (audio placed earlier by this)
        // How much later than the picture the sound is to be heard (seconds;
        // negative: earlier), for a screen that shows the picture after the
        // sound reaches the ear. Set by the page; see setAudioDelay.
        this.audioDelayS = SegmentAudioFeed.clampDelay(opts.audioDelayS);
        // How far the sound is held behind the element, in seconds, while the
        // 360 view chooses its frames by the sound (FrameRing.js, pictureDueAt);
        // null while the picture is the video element itself.
        this._pictureLead = typeof opts.pictureLeadS === 'function' ? opts.pictureLeadS : null;
        /** @type {{ emptyS: number, trimS: number }|null} */
        this.elstEdit = null;        // { emptyS, trimS } from the latest video init that had an edit list
        /** @type {string|null} */
        this.engineEdit = null;      // how this engine's MSE applies such an edit list (EmptyEditProbe)
        /** @type {import('./EmptyEditProbe.js').ProbeResult|null} */
        this.engineEditProbe = null; // the probe's whole answer, trimOnly included, once it has come
        let scope = this;
        probeEmptyEdit().then(function (r) {
            scope.engineEditProbe = r;
            if (scope.destroyed) return;
            if (!r.model) console.warn('SegmentAudioFeed: empty-edit probe gave no model (' + r.reason
                + ', buffered start ' + r.startS + '); assuming the edit list is ignored');
            scope.engineEdit = r.model;
            scope._applyShift();
        });
        /** @type {Map<string, InitRecord>} */
        this.inits = new Map();     // epoch + ':' + representationId -> { bytes, epoch, rep, url, timecodeScale }
        /** @type {RingEntry[]} */
        this.ring = [];              // { epoch, t, dur, bytes, seg, ... } sorted by t: the entries of segs
        /** @type {Map<string, SegRecord>} */
        this.segs = new Map();       // key -> the segment's record (see PHASES)
        this._decoding = 0;          // records with a decode running (the decode slots taken)
        /** @type {FeedNode[]} */
        this.nodes = [];             // { src, gain, ctxStart, endCtx, key }
        /** @type {number|null} */
        this.runFirstCtx = null;     // context time this run's first node starts at (_audibleEnd)
        /** @type {Anchor|null} */
        this.anchor = null;          // { ctxAt, mediaAt, exact, lead }: media m plays at ctxAt + (m - mediaAt); exact: on the frame clock (_clockPair); lead: what _lead() was
        /** @type {number|null} */
        this.nextT = null;           // media time of the next junction
        /** @type {number|null} */
        this.nextCtx = null;         // context time of the next junction
        this.state = 'idle';         // idle | running | paused | stalled | underrun
        this.N = 0;                  // channels of the programme, 0 until the first decode
        this.destroyed = false;
        // The breaker (see PROBE_FIRST_S): 'closed' while the feed works,
        // 'open' once it has handed the sound over and waits for its next
        // probe, 'probing' while a probe is on its way. degraded is true
        // while it is not closed: the feed fetches, decodes and schedules
        // nothing then, beyond the probe.
        this.breaker = 'closed';
        this.degraded = false;
        /** @type {string|null} */
        this.degradeReason = null;
        this._permanent = false;      // handed over for good: no probes (forceDegrade, a manifest it cannot read)
        this._handedOver = false;     // the page's element path has the sound (from onDegrade to onRecover)
        /** @type {{ from: number, timer: number }|null} */
        this._holding = null;         // { from, timer }: the breaker is open and the sound in hand plays on until from (_degrade)
        this._recovering = false;     // closed again, and the sound goes back to the feed at its next node
        this._probeLevel = 0;         // failed probes since the hand-over: the wait doubles with each
        /** @type {number|null} */
        this._probeTimer = null;
        /** @type {number|null} */
        this._probeAt = null;         // performance.now() of the next probe
        /** @type {object|null} */
        this._probeToken = null;      // the probe in flight; a late answer of an older one is ignored
        /** @type {number|null} */
        this._closedAt = null;        // when a probe last brought the feed back
        /** @type {string|null} */
        this._statusKey = null;       // the last status reported, so onStatus hears only changes (_emitStatus)
        /** @type {Uint8Array|null} */
        this._badInit = null;         // bytes of an audio init the WASM backend could not read
        /** @type {AudioNode|null} */
        this.connectedTo = null;      // the node feedBus is connected to (connectTo)

        // the clocks against each other (_sampleDrift) and the watchdogs (_pumpOnce)
        /** @type {number[]} */
        this.driftSamples = [];       // the last five readings of the sound's drift from the picture (s)
        /** @type {{ t: number, d: number }[]|null} */
        this._driftLog = null;        // the drift readings of the last FINE_WINDOW_S, for the fine tracking (_fineCorrect)
        /** @type {Anchor|null} */
        this._driftLogAnchor = null;  // the anchor _driftLog was read against; a new anchor starts it again
        /** @type {number|null} */
        this._fineAt = null;          // context time of the last fine correction (_fineCorrect)
        /** @type {boolean|null} */
        this._finePlaced = null;      // false from a fine correction until a junction has placed it
        /** @type {Loose[]|null} */
        this._lastResyncs = null;     // the last eight resyncs (_hardResync), for stats
        this.lastSampleElT = -1;      // the element clock at the last pump, to see it move
        this.lastElTChangedAt = 0;    // when the element clock last moved (the freeze check, FREEZE_S)
        /** @type {number|undefined} */
        this._lastPumpT = undefined;  // the element clock at the last pump, to see it jump back (undefined: none yet)
        this.outputLatency = 0;       // the context's output latency (s), read at each pump, plus graphLatency
        // what the graph after the feed adds before the sound reaches the
        // output (s): the player's safety limiter looks 6 ms ahead
        this.graphLatency = isFinite(opts.graphLatencyS) && opts.graphLatencyS > 0 ? opts.graphLatencyS : 0;
        this.pumpCount = 0;
        this.lastFragAt = performance.now();  // when audio bytes last arrived (the watchdog, WATCHDOG_S)
        this.sawAudioFrag = false;    // any audio bytes have arrived at all
        /** @type {number[]} */
        this.strikes = [];            // times of recent decode failures (STRIKE_LIMIT within STRIKE_WINDOW_S)
        this._decodeCostS = 0.3;      // recent decode duration (moving average)
        this.counters = { decodes: 0, decodeFails: 0, resyncs: 0, steps: 0, fine: 0, fineSmp: 0, holes: 0, epochBumps: 0,
            xfades: 0, fadedJoins: 0, coldFronts: 0, handovers: 0, probes: 0, recoveries: 0, badPhase: 0, badRecord: 0,
            staleManifests: 0, placedByContainer: 0, containerFar: 0 };
        // media times of the first faded joins, for after-the-fact diagnosis
        // of which junctions were not seamless. Bounded; diagnostics only.
        /** @type {number[]} */
        this.fadedAt = [];
        /** @type {number[]|null} */
        this._seamLog = null;         // the first 24 junction gaps, in samples (_startNode), for stats
        /** @type {Loose[]|null} */
        this._ctxStates = null;       // the context's last ten state changes, for stats
        this._ctxWatch = false;       // the context's statechange listener is attached (stats)

        // Optional decode backend. Chromium's decodeAudioData handles 16-ch
        // Opus-in-fMP4 natively; Safari's does not, and WasmOpusBackend decodes
        // the identical bytes through libopus-in-WASM with the same contract
        // (see that file). Null means the native path, unchanged.
        this.decodeBackend = opts.decodeBackend || null;
        // Self-fetch mode, for engines whose MSE refuses the audio type: dash.js
        // then drops the audio AdaptationSet and never loads an audio byte, so
        // there is nothing to tap. The feed instead reads the manifest itself
        // and fetches the audio segments its timeline lists around the
        // element's clock (_sfEnsure).
        this.selfFetchAudio = !!opts.selfFetchAudio;
        // The binaural decoder runs cardioid placeholder filters until its
        // HRIRs load; audio scheduled before that is quiet and non-spatial,
        // then jumps in level when the real filters arrive. Hold the anchor
        // until the render is real. Decoding continues meanwhile, so the
        // cushion is already built when audio does start.
        this.renderReady = opts.renderReady !== false;
        /** @type {Loose|null} */
        this._sf = null;              // the manifest snapshot in hand (_sfLoad): { aInitUrl, aMedia(n)->url, segs, ... }
        /** @type {Loose|null} */
        this._oldSf = null;           // the snapshot before an encoder restart, while the picture still plays that run (_sfEnsureOldRun)
        /** @type {number|null} */
        this._oldRunFirstT = null;    // the first media time of that old run
        this._sfLoading = false;      // a manifest read is on its way (_selfFetchSetup)
        this._sfReadAgain = false;    // another read was asked for meanwhile
        /** @type {number|null} */
        this._sfReadAt = null;        // performance.now() when the last read began (the refresh, sf.refreshMs)
        /** @type {number|null} */
        this._sfRetry = null;         // the timer of the next read after a failed one
        this._sfFails = 0;            // manifest reads failed in a row (backoff)
        this._sfInitFails = 0;        // audio init downloads failed in a row (backoff)
        // the order of the Periods of the show in hand, by key, as the feed
        // first saw them (_sfLoad), and the availabilityStartTime it is for
        /** @type {Map<string, number>} */
        this._periodOrd = new Map();
        /** @type {number|null} */
        this._periodOrdAst = null;
        // the Periods whose init a download is on its way for, by run and
        // Period (_sfPeriodInit)
        /** @type {Set<string>} */
        this._sfInitsWanted = new Set();
        /** @type {string|null} */
        this._preRolledFor = null;    // the run-out whose opening segments were already released for a looping clip
        /** @type {number|null} */
        this._sfLastAstMs = null;     // the availabilityStartTime of the last manifest read, taken or not (_onManifestLoaded)
        // every run the feed has taken a snapshot of (_sfLoad): { astMs, its
        // availabilityStartTime, epoch, the newest epoch taken with it }
        /** @type {{ astMs: number, epoch: number }[]} */
        this._astRuns = [];
        // The picture's last jump (a seek, a rebase of its clock, a jump back
        // with no seek event): { t: where it landed, at: when, advancedAt:
        // when it was first seen playing on from there }; the only way
        // onto a restarted encoder's new run (_followPicture)
        /** @type {{ t: number, at: number, advancedAt: number|null }|null} */
        this._move = null;
        this._epochFrom = -Infinity;  // no jump before this can have been onto the newest run (_followPicture)
        /** @type {number|undefined} */
        this._lastEpochBumpAt = undefined; // performance.now() of the last new epoch; the restart guard (undefined: none yet)
        /** @type {number|null} */
        this._initBumpAt = null;      // performance.now() of the last new epoch a changed audio init started (_sfLoad)
        /** @type {number|null} */
        this._frontWaitSince = null;  // when this start began waiting for a cold front's predecessor
        this._forceFade = false;      // the next junction fades its node in (a hole, a step, a flush)
        // The frame clock: when each frame reached the screen, from the
        // element's requestVideoFrameCallback (_watchFrames, _clockPair)
        /** @type {Loose|null} */
        this._pf = null;              // the frame window: frames seen and the fit over them
        /** @type {HTMLVideoElement|null} */
        this._pfEl = null;            // the element the frame callbacks are on
        /** @type {{ now: number, edt: number }|null} */
        this._pfUntrusted = null;     // why the frame times are not used, once found unusable (PF_SANE_MS)
        /** @type {number|null} */
        this._pfWaitFrom = null;      // when a start began waiting for the frame clock (PF_WAIT_MS)

        /** @type {any} */
        this.mp = null;               // the dash.js player tapped (attach)
        this._onFrag = this._onFrag.bind(this);
        this._onManifestLoaded = this._onManifestLoaded.bind(this);
        /** @type {Loose[]} */
        this._listeners = [];         // element and context listeners, to remove at destroy
        /** @type {HTMLVideoElement|null} */
        this._boundEl = null;         // the element the listeners are on (_bindElement)
        /** @type {number|null} */
        this._rebindTimer = null;     // the timer that looks for a new element (_bindElement)
        /** @type {number|null} */
        this._seekTimer = null;       // the pump after a seek settles
        this._deadlineS = Infinity;   // the nearest decision put off during this pump (_deadlineIn)
        /** @type {number|null} */
        this._wakeTimer = null;       // one extra pump where a wait ends (_wakeIn)
        this._wakeAt = 0;
        this._nearShortLogged = false; // a pair refused by less than one packet has been logged (_decodeCall)
        /** @type {number|null} */
        this._wrapArmedAt = null;     // the element clock when the loop wrap's wake was last armed (_wrapDeadline)
        this._pump = this._pump.bind(this);
        /** @type {number|null} */
        this._pumpTimer = setInterval(this._pump, PUMP_MS);
        this._bindElement();
    }

    // ---- public API --------------------------------------------------------

    setRenderReady(v) {
        if (this.renderReady === !!v) return;
        this.renderReady = !!v;
        if (this.renderReady) this._pump();
    }

    attach(mediaPlayer) {
        if (this.destroyed || this.mp === mediaPlayer) return;
        this.detach();
        this.mp = mediaPlayer;
        if (this.selfFetchAudio) this._selfFetchSetup(mediaPlayer);
        // string literal on purpose: the inlined dash.js instance may not be
        // the same module as any imported dashjs, so shared event constants
        // cannot be assumed
        mediaPlayer.on('fragmentLoadingCompleted', this._onFrag);
        mediaPlayer.on('manifestLoaded', this._onManifestLoaded);
    }

    detach() {
        if (this.mp) {
            try { this.mp.off('fragmentLoadingCompleted', this._onFrag); } catch (e) { /* already detached */ }
            try { this.mp.off('manifestLoaded', this._onManifestLoaded); } catch (e) { /* already detached */ }
            this.mp = null;
        }
    }

    // DASH.JS HAS LOADED THE MANIFEST, at its start and at every refresh of a
    // live one (its ManifestModel fires 'manifestLoaded' with the parsed
    // manifest, in which availabilityStartTime is a Date). An encoder
    // restart starts a new run with an availabilityStartTime of its own
    // (ffmpeg's dash muxer sets it at its first packet, libavformat/dashenc.c
    // in 7.1), and dash.js sees it at its next refresh, before it moves the
    // picture there. A live manifest whose availabilityStartTime is not the
    // one the feed last read has the feed read the manifest itself at once,
    // and _sfLoad decides as for any read whether it is a new run; the
    // feed's own refresh (_sfEnsure) goes on beside this, for a dash.js that
    // stops polling. On the route where dash.js loads the audio the feed
    // reads the manifest only here, to find a restart whose audio init is
    // the same bytes (tests/player-audio, chromium-live-restart-same-init).
    _onManifestLoaded(e) {
        if (this.destroyed || this._permanent || !this.mp) return;
        const m = e && e.data;
        if (!m || m.type !== 'dynamic') return;
        const ast = m.availabilityStartTime;
        const astMs = ast instanceof Date ? ast.getTime() : SegmentAudioFeed._dateMs(ast);
        if (astMs === null || !isFinite(astMs) || astMs === this._sfLastAstMs) return;
        // the first read is on its way (attach), and it is this manifest
        if (this._sfLoading && this._sfLastAstMs === null) return;
        this._selfFetchSetup(this.mp);
    }

    connectTo(destination) {
        if (this.destroyed) return;
        if (this.N > 0) {
            this.feedBus.channelCount = this.N;
            this.feedBus.channelCountMode = 'explicit';
            this.feedBus.channelInterpretation = 'discrete';
        }
        if (this.connectedTo !== destination) {
            try { this.feedBus.disconnect(); } catch (e) { /* already detached */ }
            this.feedBus.connect(destination);
            this.connectedTo = destination;
        }
        this._pump();
    }

    // The page hands the sound over for good (a channel count it cannot
    // render): no probe would change that.
    forceDegrade(reason) { this._degrade(reason, true); }

    // What the page can show about where the sound comes from:
    //   state    'feed'        the feed plays it
    //            'fallback'    the page's element path has it
    //            'recovering'  a probe decoded; the element path plays on
    //                          until the feed's next run starts
    //            'off'         handed over for good, no probes
    //   breaker  'closed'      the feed works
    //            'open'        it stopped after decode failures; probeInS
    //                          says when it tries one segment again (with
    //                          state 'feed' the sound it had in hand still
    //                          plays meanwhile)
    //            'probing'     a probe is on its way
    //   reason   why the breaker opened (null while it is closed and the
    //            feed has the sound)
    //   probes   probes tried since the page opened
    // onStatus is called with it whenever state, breaker or reason changes.
    status() {
        let state = 'feed';
        if (this._permanent && this._handedOver) state = 'off';
        else if (this._handedOver) state = this.breaker === 'closed' ? 'recovering' : 'fallback';
        return {
            state: state,
            breaker: this.breaker,
            reason: state === 'feed' && this.breaker === 'closed' ? null : this.degradeReason,
            probes: this.counters.probes,
            probeInS: this.breaker === 'open' && this._probeAt !== null
                ? Math.max(0, Math.round((this._probeAt - performance.now()) / 100) / 10) : null,
        };
    }

    _emitStatus() {
        const s = this.status();
        const key = s.state + '|' + s.breaker + '|' + s.reason;
        if (key === this._statusKey) return;
        this._statusKey = key;
        try { this.onStatus(s); } catch (e) { console.warn('SegmentAudioFeed: onStatus threw: ' + ((e && e.message) || e)); }
    }

    stats() {
        const el = this.getElement();
        // Lazily watch the context's state transitions: iOS flips a context
        // through 'interrupted' without any page-visible event between two
        // 15-second beacon samples, and a stuttering context clock is one of
        // the two candidate causes of the drift-resync loop. First stats()
        // call arms it, well before any burst matters.
        if (!this._ctxWatch && this.ctx && this.ctx.addEventListener) {
            this._ctxWatch = true;
            const self = this;
            this.ctx.addEventListener('statechange', function () {
                (self._ctxStates = self._ctxStates || []).push({
                    t: Math.round(self.ctx.currentTime * 100) / 100, s: self.ctx.state });
                if (self._ctxStates.length > 10) self._ctxStates.shift();
            });
        }
        return {
            lastResyncs: this._lastResyncs || [],
            ctxStates: this._ctxStates || [],
            state: this.state, epoch: this.epoch, playEpoch: this.playEpoch, N: this.N,
            ring: this.ring.length, decoded: this._bufCount(),
            scheduled: this.nodes.length,
            drift: this._medianDrift(),
            scheduledAheadSec: this.nextCtx != null ? Math.max(0, this.nextCtx - this.ctx.currentTime) : 0,
            degraded: this.degraded,
            degradeReason: this.degradeReason,
            breaker: this.breaker,
            audioPath: this.status(),
            renderReady: this.renderReady,
            seams: this._seamLog || [], counters: this.counters,
            // held behind the element by this much for the 360 view; null: the element is the picture
            pictureLeadMs: this._lead() === null ? null : this._lead() * 1000,
            // the frame clock: on, waiting for frames, or refused with the report that showed it is on another clock
            frameClock: this._pfUntrusted ? { untrusted: this._pfUntrusted } : (this._pf && this._pf.n >= PF_MIN_FRAMES ? 'on' : 'waiting'),
            fadedAt: this.fadedAt,
            // axis corroboration: the ring's media span should bracket elT
            elT: el ? Math.round(el.currentTime * 100) / 100 : null,
            ringT0: this.ring.length ? Math.round(this.ring[0].t) : null,
            ringT1: this.ring.length ? Math.round(this.ring[this.ring.length - 1].t + this.ring[this.ring.length - 1].dur) : null,
            outputLatency: Math.round(this.outputLatency * 1000),
            presentationShiftMs: Math.round(this.presentationShiftS * 1000),
            audioDelayMs: Math.round(this.audioDelayS * 1000),
            elstEdit: this.elstEdit,
            engineEdit: this.engineEditProbe || null,
            // the design's per-epoch sanity constant: content axis (cluster
            // timestamp) minus placement axis (request.startTime) for the
            // newest ring entry; a large constant here means dash.js's segment
            // start times do not sit on the media PTS axis and placement must
            // compensate
            axisDeltaMs: this._axisDeltaMs(),
        };
    }

    // The edit list of an fMP4 init segment: empty edits (media_time -1) delay
    // the track by their duration in the movie timescale (emptyS), and the
    // first real edit's media_time trims head media, in the track timescale
    // (trimS). The net presentation delay is emptyS - trimS. Returns null when
    // there is no edit list. How much of it the engine applies is measured by
    // EmptyEditProbe (see _applyShift).
    _parseElst(b) {
        function u32(o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
        function find(fourcc, from) {
            for (let i = from; i < b.length - 4; i++)
                if (b[i] === fourcc.charCodeAt(0) && b[i + 1] === fourcc.charCodeAt(1)
                    && b[i + 2] === fourcc.charCodeAt(2) && b[i + 3] === fourcc.charCodeAt(3)) return i;
            return -1;
        }
        const elst = find('elst', 0);
        if (elst < 0) return null;
        let movieTs = 1000, mediaTs = 90000;
        const mvhd = find('mvhd', 0);
        if (mvhd > 0) movieTs = u32(mvhd + 4 + (b[mvhd + 4] === 1 ? 20 : 12)) || 1000;
        const mdhd = find('mdhd', 0);
        if (mdhd > 0) mediaTs = u32(mdhd + 4 + (b[mdhd + 4] === 1 ? 20 : 12)) || 90000;
        const ver = b[elst + 4];
        const count = u32(elst + 8);
        let p = elst + 12, emptyS = 0, trimS = 0;
        for (let i = 0; i < count && p + (ver === 1 ? 20 : 12) <= b.length; i++) {
            let dur, mt;
            if (ver === 1) {
                dur = u32(p) * 4294967296 + u32(p + 4);
                const hi = u32(p + 8), lo = u32(p + 12);
                mt = (hi === 0xFFFFFFFF && lo === 0xFFFFFFFF) ? -1 : hi * 4294967296 + lo;
                p += 20;
            } else {
                dur = u32(p);
                mt = u32(p + 4); if (mt === 0xFFFFFFFF) mt = -1;
                p += 12;
            }
            if (mt === -1) emptyS += dur / movieTs;
            else { trimS = mt / mediaTs; break; }
        }
        return { emptyS: emptyS, trimS: trimS };
    }

    // presentationShiftS = the part of the edit list's net delay that this
    // engine does not apply, which is how early it paints the picture. Until
    // the probe answers, and if it cannot classify the engine, the edit list
    // is assumed ignored, which is what every released Chromium and Safari did
    // when this feed was written.
    _applyShift() {
        if (!this.elstEdit) return;
        const e = this.elstEdit.emptyS, m = this.elstEdit.trimS;
        const model = EDIT_MODELS[this.engineEdit] || EDIT_MODELS['none'];
        // A list that opens with an empty edit is the shape the probe measures
        // first. A list that is a trimming edit alone is measured on its own:
        // an engine that skips the first shape whole can still apply this one
        // (Chrome 157, Safari 27.2), and taking the trim off the audio again
        // then leaves it late by the whole trim. Unmeasured, it falls back to
        // the first model, as before.
        const tm = e === 0 && this.engineEditProbe && this.engineEditProbe.trimOnly
            && TRIM_MODELS[this.engineEditProbe.trimOnly.model];
        const applied = tm ? tm.applied(m) : model.applied(e, m);
        const shift = (e - m) - applied;
        if (Math.abs(shift - this.presentationShiftS) > 0.001) {
            this.presentationShiftS = shift;
            if (this.anchor !== null) this._hardResync('elst-shift');
        }
    }

    // ---- presented-frame clock ---------------------------------------------
    // el.currentTime is the engine's media clock, not the frame on the screen,
    // and ctx.currentTime - outputLatency is not the sample at the speakers;
    // both differ from what is seen and heard by an amount that changes from
    // one playback to the next. requestVideoFrameCallback tells which frame
    // is shown at which moment (mediaTime, expectedDisplayTime) and
    // getOutputTimestamp which context time is heard at which moment, both on
    // the performance.now() clock, so the two can be paired at one instant.
    _watchFrames(el) {
        if (!el || this._pfEl === el || typeof el.requestVideoFrameCallback !== 'function') return;
        this._pfEl = el;
        this._pf = null;
        this._pfUntrusted = null;
        const self = this;
        const cb = function (now, md) {
            if (self._pfEl !== el) return;
            if (!(Math.abs(md.expectedDisplayTime - now) < PF_SANE_MS)) {
                self._pf = null;
                self._pfUntrusted = { now: Math.round(now), edt: Math.round(md.expectedDisplayTime) };
                return;
            }
            const f = self._pf;
            // a frame that does not follow the last one (a seek, a wrap, a
            // gap) starts the count again
            const cont = f && md.mediaTime > f.mt && md.mediaTime - f.mt < 0.25
                && md.expectedDisplayTime - f.edt < PF_MAX_AGE_MS;
            const hist = cont ? f.hist : [];
            hist.push([md.expectedDisplayTime, md.mediaTime - md.expectedDisplayTime / 1000]);
            while (hist[0][0] < md.expectedDisplayTime - PF_WINDOW_MS) hist.shift();
            const srt = hist.map(function (h) { return h[1]; }).sort(function (a, b) { return a - b; });
            let c;
            if (md.expectedDisplayTime - hist[0][0] < PF_RANGE_MIN_MS) {
                c = srt[Math.floor(srt.length / 2)];
            } else {
                c = (srt[Math.floor(PF_EDGE_Q * (srt.length - 1))] + srt[Math.ceil((1 - PF_EDGE_Q) * (srt.length - 1))]) / 2;
            }
            self._pf = { mt: md.mediaTime, edt: md.expectedDisplayTime, at: now, n: cont ? f.n + 1 : 0,
                hist: hist, c: c };
            el.requestVideoFrameCallback(cb);
        };
        el.requestVideoFrameCallback(cb);
    }

    // how far ahead the chain is scheduled: short while a run on the frame
    // clock has a young window (PF_YOUNG_HORIZON_S), so that the drift steps
    // following the settling estimate are heard soon
    _scheduleHorizon() {
        const f = this._pf;
        if (this.anchor && this.anchor.exact && f && f.hist && f.hist.length
            && f.edt - f.hist[0][0] < PF_SETTLED_MS)
            return PF_YOUNG_HORIZON_S;
        return HORIZON_S;
    }

    // media time of the picture on screen at page time P, or null while the
    // frames do not run steadily (paused, seeking, starting, not reported)
    _presentedAt(el, P) {
        const f = this._pf;
        if (!f || this._pfEl !== el || f.n < PF_MIN_FRAMES) return null;
        if (el.paused || el.seeking || el.playbackRate !== 1 || P - f.at > PF_MAX_AGE_MS) return null;
        const lead = this._lead();
        return P / 1000 + f.c - (lead === null ? DISPLAY_LAG_S : lead);
    }

    // context time of the feed's sample heard at the speakers at page time P,
    // or null. The output timestamp is the context's: what left the feed
    // reaches the context's output graphLatency later (the limiter).
    _heardAt(P) {
        if (typeof this.ctx.getOutputTimestamp !== 'function') return null;
        const ts = this.ctx.getOutputTimestamp();
        if (!(ts && ts.contextTime > 0 && ts.performanceTime > 0)) return null;
        const c = ts.contextTime + (P - ts.performanceTime) / 1000;
        return c - this.graphLatency - this._stampLacks(c + (performance.now() - P) / 1000);
    }

    // What the output timestamp leaves out of the way to the speakers, in
    // seconds. Safari's names the sample being rendered, not the one heard
    // (WebKit bug 332977): with AirPods that is 160 ms. Told from the timestamp
    // itself, so that a Safari that mends it is not corrected twice: how far it
    // lies behind the context's clock, against the latency the context reports
    // at that moment, by the majority of the last 15 readings: single ones
    // jitter by a render quantum, and a change of output (AirPods to the
    // speakers) must not weigh old readings against a new latency.
    // c: the context time it gives for now.
    _stampLacks(c) {
        const reported = this.ctx.outputLatency || this.ctx.baseLatency || 0;
        this._stampShort = (this._stampShort || []).concat(this.ctx.currentTime - c < reported / 2).slice(-15);
        return this._stampShort.filter(Boolean).length > this._stampShort.length / 2 ? reported : 0;
    }

    _lead() {
        return this._pictureLead ? this._pictureLead() : null;
    }

    // the media time a run started now begins with, the picture being at playhead
    _startsFrom(playhead) {
        return playhead - (this._lead() || 0) + START_LEAD_S + this.outputLatency;
    }

    // Media time of the picture that belongs to the sound heard at page time P,
    // or null while no sound is placed there: what the 360 view draws by. From
    // the sound as scheduled, so a correction in it moves the picture too.
    pictureDueAt(P) {
        if (this.state !== 'running' || this.anchor === null) return null;
        const c = this._heardAt(P);
        if (c === null) return null;
        // before the run's first sample, what is heard is not this run's (a
        // clip that loops still plays its end)
        if (this.runFirstCtx === null || c < this.runFirstCtx) return null;
        const n = this.nodes.find(function (x) { return x.endCtx > c; });
        const m = n ? n.endT - (n.endCtx - c) : this.anchor.mediaAt + (c - this.anchor.ctxAt);
        return m - this.presentationShiftS + this.audioDelayS;
    }

    // one instant on both clocks: { media, ctx, exact }. exact: from the frame
    // on screen and the output timestamp; otherwise the element clock and
    // the context clock less the output latency, as before.
    _clockPair(el) {
        const P = performance.now();
        const pic = this._presentedAt(el, P);
        const heard = pic === null ? null : this._heardAt(P);
        if (pic !== null && heard !== null)
            return { media: pic + this.presentationShiftS - this.audioDelayS, ctx: heard, exact: true };
        return { media: this._masterTime(el) - (this._lead() || 0), ctx: this.ctx.currentTime - this.outputLatency, exact: false };
    }

    _masterTime(el) {
        // what the engine actually displays: currentTime plus the edit-list
        // delay it did not apply; audio chases the picture, not the DASH clock.
        // Less the audio delay: the sound is aimed at the picture that far
        // back, so the anchor, the drift reading and every correction keep
        // the sound that much behind it, and nothing fights the delay.
        return el.currentTime + this.presentationShiftS - this.audioDelayS;
    }

    // The page's sound delay (seconds, positive: the sound later), at most
    // MAX_AUDIO_DELAY_S either way; anything not a finite number means none.
    static clampDelay(s) {
        s = Number(s);
        if (!isFinite(s)) return 0;
        return Math.max(-MAX_AUDIO_DELAY_S, Math.min(MAX_AUDIO_DELAY_S, s));
    }

    // A new delay while sound is playing starts the chain again on the new
    // mapping (a short fade, as for a change in the edit-list shift), since
    // the fine tracking moves at most 8 samples per chunk and a step of tens
    // of milliseconds would otherwise take minutes.
    setAudioDelay(s) {
        const d = SegmentAudioFeed.clampDelay(s);
        if (Math.abs(d - this.audioDelayS) < 0.0005) return;
        this.audioDelayS = d;
        if (this.anchor !== null) this._hardResync('audio-delay');
    }

    _axisDeltaMs() {
        if (!this.ring.length) return null;
        const entry = this.ring[this.ring.length - 1];
        const init = this._initFor(entry.epoch, entry.pk);
        if (!init) return null;
        const c = this._clusterTimestampS(entry.bytes, init.timecodeScale);
        if (c == null) return null;
        return Math.round((c - entry.t) * 1000);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.detach();
        clearInterval(this._pumpTimer);
        if (this._rebindTimer) clearInterval(this._rebindTimer);
        if (this._seekTimer) clearTimeout(this._seekTimer);
        if (this._wakeTimer) clearTimeout(this._wakeTimer);
        if (this._probeTimer) { clearTimeout(this._probeTimer); this._probeTimer = null; }
        this._probeToken = null;
        if (this._holding) { clearTimeout(this._holding.timer); this._holding = null; }
        this._listeners.forEach(function (l) { l.target.removeEventListener(l.type, l.fn, l.opts); });
        this._listeners = [];
        this._flush(0);
        // with nodes still ending, the last of them takes the bus off (_endNodes)
        if (!this._ending) { try { this.feedBus.disconnect(); } catch (e) { /* already detached */ } }
        this.segs.forEach(function (sg) { if (sg.refetchTimer) clearTimeout(sg.refetchTimer); });
        this.segs.clear(); this.ring = []; this.inits.clear(); this._decoding = 0;
        // the backend was made for this feed, and its worker with the libopus
        // memory lives until it is told to go
        if (this.decodeBackend) this.decodeBackend.destroy();
        if (this._sfRetry) { clearTimeout(this._sfRetry); this._sfRetry = null; }
    }

    // ---- element coupling (read-only master clock) -------------------------

    _bindElement() {
        const self = this;
        const bindWhenPresent = function () {
            const el = self.getElement();
            if (!el || self._boundEl === el) return;
            self._boundEl = el;
            // The element stands from here: what the frames said about media
            // against page time ends with it. Kept over a pause or stall
            // shorter than PF_MAX_AGE_MS, it put the sound early by the length
            // of the pause, and held it there for up to 19 s.
            self._on(el, 'pause', function () { self._pf = null; self._enterPaused(); });
            self._on(el, 'play', function () { self._resume(); });
            self._on(el, 'playing', function () { self._resume(); });
            self._on(el, 'seeking', function () {
                const wrapped = self._hasWrapped(el);
                // a seek onto a restarted encoder's new run (_followPicture)
                self._noteJump(el, false);
                // A seek can land anywhere, including on content whose decoded
                // chunks were pruned and which are still marked asked for.
                self._forgetFetched();
                // the jump is this seek's, not one to detect later (_pump)
                self._lastPumpT = undefined;
                self._flush(RAMP_S, wrapped ? self._heldUntil() : undefined);
                self.state = self.state === 'paused' ? 'paused' : 'stalled';
            });
            self._on(el, 'seeked', function () {
                if (self._seekTimer) clearTimeout(self._seekTimer);
                // debounced: GapController can emit bursts of micro-jumps
                self._seekTimer = setTimeout(function () {
                    self._seekTimer = null;
                    if (!self.getElement() || self.getElement().paused) return; // audible rebuild waits for play
                    self._resume();
                }, 150);
            });
            self._on(el, 'waiting', function () { self._pf = null; self._enterStalled(); });
        };
        bindWhenPresent();
        this._on(document, 'visibilitychange', function () { self._pump(); });
        this._rebindTimer = setInterval(bindWhenPresent, 1000);
    }

    _on(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        this._listeners.push({ target: target, type: type, fn: fn, opts: opts });
    }

    _enterPaused() {
        // scheduled sources keep playing through a paused element unless
        // stopped: the classic trap. Fade, stop, keep all caches. At the
        // clip's end the sound held behind the element still plays out.
        const el = this.getElement();
        this._flush(RAMP_S, el && el.ended ? this._heldUntil() : undefined);
        this.state = 'paused';
    }

    // the clock went back because a looping clip starts again, and no viewer moved it
    _hasWrapped(el) {
        return el.loop && isFinite(el.duration) && el.currentTime < 1
            && this._lastPumpT !== undefined && this._lastPumpT > el.duration - 1;
    }

    // Context time at which the sound that belongs to the element's present
    // moment is due while it is held behind the element (_lead): what is
    // scheduled up to there still has its picture to come.
    _heldUntil() {
        return this.ctx.currentTime + (this._lead() || 0);
    }

    _enterStalled() {
        if (this.state === 'stalled' || this.state === 'paused') return;
        this._flush(STALL_FADE_S);
        this.state = 'stalled';
    }

    _resume() {
        // the clock moves again from here, though it may still read what it
        // read while it waited: the loop wrap's wake is armed afresh
        // (_wrapDeadline)
        this._wrapArmedAt = null;
        const el = this.getElement();
        if (!el || el.paused || this.destroyed || this.degraded) return;
        // NOT WHILE A SEEK IS UNDER WAY. currentTime already reads the target
        // then, but the picture holds still until 'seeked', which resumes
        // (debounced, see there). A run anchored in between mapped the
        // target to a moment before the picture moved and played every
        // sample that much early: 10 ms in tests/player-audio
        // (live-restart-mid-decode, a timer pump inside a 20 ms seek, with
        // the new run's sound already decoded so the start was immediate).
        if (el.seeking) return;
        // IDEMPOTENT. Both 'play' and 'playing' land here, and at startup they
        // fire ~0.7 s apart: without this guard the second one tore down the
        // chain the first had just built and re-anchored it, an audible drop
        // inside the first second on every engine. A chain that is already
        // running against a live anchor needs nothing. Every path that does
        // want a rebuild ('seeking', 'waiting', 'pause') leaves the state
        // stalled or paused first, so this cannot swallow one of those.
        if (this.state === 'running' && this.anchor && this.nodes.length) return;
        // fresh anchor: drift is definitionally zero after a rebuild, so the
        // post-stall rule (never bridge stall residue with steps) holds
        this._flush(0);
        this.state = 'running';
        this.lastElTChangedAt = performance.now();   // a fresh start is not a freeze
        this.driftSamples = [];
        this._pump();
    }

    // FOR THE OWNER'S IN-PLACE RECOVERY. Re-attaching the MediaSource rebases
    // the element clock, and the position write lands before metadata, so no
    // 'seeking' event ever fires: to this feed the rebase is invisible. The
    // anchor keeps mapping the dead timeline, _resume()'s idempotent guard
    // sees running+anchor+nodes and returns, and the pump idles forever on
    // stale bookkeeping (measured on an iPhone Xs, session ggwsi0, 2026-09-01:
    // decodes frozen across 30 s, then drained to stalled). Same recipe as the
    // 'seeking' handler; the flush also drops the anchor, so the next resume
    // rebuilds against the rebased clock.
    reanchor() {
        if (this.destroyed) return;
        const elR = this.getElement();
        if (elR) this._noteJump(elR, false);
        this._forgetFetched();
        // the jump is this rebase's, not one for the clock watch to find
        // again and rebuild a second time (_watchClock)
        this._lastPumpT = undefined;
        this._flush(RAMP_S);
        this.state = this.state === 'paused' ? 'paused' : 'stalled';
        const el = this.getElement();
        if (el && !el.paused) this._resume();
    }

    // ---- self-fetched audio (MSE-refused engines) --------------------------

    // READS THE MANIFEST, the one way every caller does (the start, the
    // sweep's refresh in _sfEnsure, a video init in _onFrag, a manifest
    // dash.js has loaded in _onManifestLoaded, the backoff below). One read
    // at a time: a call while one is on its way asks for one more read once
    // it lands (a video init may have come after that read was sent, and
    // must see a manifest at least as new), and a read started here cancels
    // a pending backoff retry, which would otherwise send a second one
    // beside it. A read is bounded (MPD_READ_TIMEOUT_MS in _sfLoad), so
    // one that never answers does not hold the place for ever. _sfReadAt
    // is when the last read ended, whatever came of it: the sweep paces its
    // refresh by it, so a read that failed or brought back an older
    // manifest does not leave a refresh due on every pump (the backoff owns
    // the next read after a failure). On the route where dash.js loads the
    // audio the snapshot only tells an encoder restart (_onManifestLoaded):
    // nothing is fetched after it, and a read that fails is left to dash.js's
    // next refresh.
    _selfFetchSetup(mediaPlayer) {
        const self = this;
        if (this._sfLoading) { this._sfReadAgain = true; return; }
        if (this._sfRetry) { clearTimeout(this._sfRetry); this._sfRetry = null; }
        const loaded = this._sfLoad(mediaPlayer);
        if (!loaded) {
            this._sfRetry = setTimeout(function () { self._sfRetry = null; if (!self.destroyed) self._selfFetchSetup(mediaPlayer); }, 500);
            return;
        }
        this._sfLoading = true;
        this._sfReadAgain = false;
        const again = function () {
            self._sfLoading = false;
            self._sfReadAt = performance.now();
            if (!self._sfReadAgain || self.destroyed || self.degraded || !self.mp) return false;
            self._sfReadAgain = false;
            self._selfFetchSetup(self.mp);
            return true;
        };
        loaded.then(function () {
            if (again() || self.destroyed || !self.selfFetchAudio) return;
            // The audio init once per run, and again only when the manifest
            // names another: downloaded after every read, it was 30 requests
            // a minute at PT2S, each one more chance to fetch the new run's
            // init just after a read that still listed the old run.
            const sf = self._sf;
            const have = sf && self.inits.get(self._initKey(self.epoch, '0', sf.aInitPk));
            if (sf && (!have || have.url !== sf.aInitUrl)) self._sfFetchInit();
            // the segments the manifest has just listed are asked for now,
            // not at the next timer pump up to PUMP_MS later: after an
            // encoder restart that wait was part of the silence before the
            // new run's sound (tests/player-audio, live-restart-reanchor)
            if (!self.degraded) self._pump();
        }).catch(function (e) {
            if (again() || self.destroyed) return;
            const msg = (e && e.message) || String(e);
            if (!self.selfFetchAudio) {
                console.log('SegmentAudioFeed: manifest read failed (' + msg + ')');
                return;
            }
            // While the sound is handed over, the probe reads the manifest
            // again itself when it needs it (_probeFetch), and retrying here
            // as well would keep a second loop of requests going.
            if (self.degraded) return;
            // Structural manifest problems are permanent; a lost request is
            // not. Degrading on the first network miss cost the whole session,
            // and on Safari the element-audio path degraded TO is silent
            // (dash.js dropped the audio set), so this must retry like every
            // other fetch in this file does. Only a start that never got a
            // manifest gives up (the sound goes to the element path, and the
            // probe goes on trying). With a snapshot in hand a failed refresh
            // opens nothing: the sound goes on from the snapshot for as long
            // as it lists, the element path has nothing to give on this
            // route, and the probe's slower pace (up to PROBE_MAX_S) kept the
            // sound away up to 30 s after the manifest was back
            // (tests/player-audio, live-manifest-outage-long).
            const structural = /AdaptationSet|SegmentTemplate/.test(msg);
            self._sfFails = (self._sfFails || 0) + 1;
            if (structural || (!self._sf && self._sfFails > 8)) {
                self._degrade('self-fetch setup: ' + msg, structural);
                return;
            }
            const backoff = Math.min(5000, 500 * Math.pow(2, self._sfFails - 1));
            if (self._sfRetry) clearTimeout(self._sfRetry);
            self._sfRetry = setTimeout(function () {
                self._sfRetry = null;
                if (!self.destroyed && self.mp) self._selfFetchSetup(self.mp);
            }, backoff);
        });
    }

    // Reads the manifest and takes its audio addressing (this._sf). Null when
    // dash.js has no source yet; otherwise a promise that settles once the
    // addressing is in place, or with the reason it is not.
    _sfLoad(mediaPlayer) {
        const self = this;
        /** @type {any} */
        let mpdUrl = null;
        try { mpdUrl = mediaPlayer.getSource(); } catch (e) { /* not ready */ }
        if (!mpdUrl || typeof mpdUrl !== 'string') return null;
        // dash.js hands back whatever it was given, which may be a bare path;
        // template resolution below needs an absolute base
        try { mpdUrl = new URL(mpdUrl, document.baseURI).href; } catch (e) { /* leave as-is; the fetch will say */ }
        const sentAt = performance.now();
        // bounded (MPD_READ_TIMEOUT_MS): an answer after that is not waited
        // for, and the request is cancelled where the platform can
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        let timer = /** @type {number|null} */ (null);
        const timedOut = new Promise(function (_, rej) {
            timer = setTimeout(function () {
                if (ctrl) { try { ctrl.abort(); } catch (e) { /* nothing to cancel */ } }
                rej(new Error('MPD read timed out after ' + MPD_READ_TIMEOUT_MS + 'ms'));
            }, MPD_READ_TIMEOUT_MS);
        });
        // the origin's clock when it answered (the Date header), for a
        // timeline whose end is only "now" (nowS below)
        let servedMs = /** @type {number|null} */ (null);
        const read = fetch(mpdUrl, ctrl ? { cache: 'no-store', signal: ctrl.signal } : { cache: 'no-store' }).then(function (r) {
            if (!r.ok) throw new Error('MPD HTTP ' + r.status);
            try { servedMs = SegmentAudioFeed._dateMs(r.headers.get('date')); } catch (e) { /* no headers to read */ }
            return r.text();
        });
        return Promise.race([read, timedOut]).finally(function () { clearTimeout(timer); }).then(function (xml) {
            if (self.destroyed) return;
            const doc = new DOMParser().parseFromString(xml, 'text/xml');
            // An answer that is not a manifest at all (a Wi-Fi login page or
            // a proxy's error page sent with status 200, an empty body) says
            // nothing about the stream: it is a failed read, retried like a
            // 503, never the structural fault below. Read as one, its missing
            // AdaptationSet stopped the sound for the rest of the session
            // while the picture came back (iPhone, 2026-12-11).
            if (!doc.querySelector('MPD')) throw new Error('MPD read: the answer is not a manifest');
            // A SHOW OF SEVERAL PERIODS: earshot's GPAC packager writes one
            // Period per encoder run into one manifest (ISO/IEC 23009-1
            // 5.3.2), each with its own sets, init and numbering, on one
            // presentation timeline. Each Period's sets are chosen by the
            // rules below, and their segments listed together in
            // presentation order (the Period's start plus the segment's time
            // in it), numbered apart (PERIOD_N_SPAN apiece, in the order the
            // feed first saw the Periods, _periodOrd) and each with its
            // Period, whose own init decodes it (_initFor). Media of a Period
            // that runs past the next Period's start is not presented there
            // (5.3.2.1) and is not listed. A manifest of one Period, as
            // ffmpeg writes, reads as before: its numbers are its own.
            const mpdEl = doc.querySelector('MPD');
            const astNow = SegmentAudioFeed._dateMs(mpdEl && mpdEl.getAttribute('availabilityStartTime'));
            // A new show (another availabilityStartTime) may name its Periods
            // as an earlier one did (the packager counts its runs from one
            // again after a restart), so the order starts again with it. A
            // manifest without one (a show that has ended, type="static")
            // keeps the order it has.
            if (astNow !== null && (self._periodOrdAst === null || Math.abs(astNow - self._periodOrdAst) >= 1000)) {
                self._periodOrd = new Map();
                self._periodOrdAst = astNow;
            }
            const pickSets = function (scope) {
                const sets = scope.querySelectorAll('AdaptationSet');
                const audioSets = [];
                let v = /** @type {Element|null} */ (null);
                sets.forEach(function (as) {
                    const rep0 = as.querySelector('Representation');
                    const ct = (as.getAttribute('contentType') || '')
                        || ((as.getAttribute('mimeType') || (rep0 || as).getAttribute('mimeType') || '').split('/')[0]);
                    if (ct === 'audio') audioSets.push(as);
                    if (ct === 'video' && !v) v = as;
                });
                // MORE THAN ONE AUDIO SET since the WebKit keep-alive track (silent
                // stereo AAC, there only to stop a backgrounded element being
                // suspended). Taking the first audio set worked purely because the
                // keep-alive happens to be appended last - nothing here controls
                // muxer order. Select by CODEC instead: this feed decodes through
                // libopus, so "is it Opus" is exactly the question that decides
                // whether the bytes are playable at all. Between Opus sets
                // (WebM, where the keep-alive is Opus too) the higher bitrate is
                // the programme. AudioChannelConfiguration cannot tell them apart:
                // its value is a loudspeaker layout code, and ambisonics has none.
                let a = null;
                audioSets.forEach(function (as) {
                    if (codecOf(as).indexOf('opus') < 0) return;
                    if (!a || rateOf(as) > rateOf(a)) a = as;
                });
                if (!a) audioSets.forEach(function (as) {   // no Opus set: highest bitrate
                    if (!a || rateOf(as) > rateOf(a)) a = as;
                });
                return { a: a, v: v, n: audioSets.length };
            };
            const codecOf = function (as) {
                const rep = as.querySelector('Representation');
                return (((rep && rep.getAttribute('codecs')) || as.getAttribute('codecs') || '')).toLowerCase();
            };
            const rateOf = function (as) {
                let n = -1;
                as.querySelectorAll('Representation').forEach(function (rep) {
                    n = Math.max(n, parseInt(rep.getAttribute('bandwidth') || '', 10) || -1);
                });
                return n;
            };
            // NOW, in presentation seconds, where a live timeline whose last S
            // element has a negative @r ends for this read: the segments that
            // end by then are available (ISO/IEC 23009-1 5.3.9.5.3), and the
            // next read lists what came after. By the origin's clock, which
            // availabilityStartTime is written by: the later of publishTime
            // and the answer's Date header, both at or before the true time
            // there. The device's own clock only where neither is given, as
            // it may be off by minutes.
            const originMs = [servedMs, SegmentAudioFeed._dateMs(mpdEl && mpdEl.getAttribute('publishTime'))]
                .filter(function (v) { return v !== null; });
            const nowS = astNow === null ? null
                : ((originMs.length ? Math.max.apply(null, originMs) : Date.now()) - astNow) / 1000;
            // as: the set; base: what its Period adds to each segment number;
            // pStart, pEnd: its Period's start and end, in presentation
            // seconds, the end null where it is still open
            const tpl = function (as, base, pStart, pEnd) {
                const st = as.querySelector('SegmentTemplate');
                if (!st) throw new Error('no SegmentTemplate (self-fetch supports the template shape this stack ships)');
                const rep = as.querySelector('Representation');
                const rid = rep ? (rep.getAttribute('id') || '0') : '0';
                const ex = function (t, n) {
                    t = t.split('$RepresentationID$').join(rid);
                    t = t.replace(/\$Number(%0(\d+)d)?\$/, function (m, f, w) {
                        let d = String(n); if (w) while (d.length < +w) d = '0' + d; return d;
                    });
                    return new URL(t, mpdUrl).href;
                };
                const ts = parseFloat(st.getAttribute('timescale') || '1');
                const pto = parseFloat(st.getAttribute('presentationTimeOffset') || '0') / ts;
                const startNum = parseInt(st.getAttribute('startNumber') || '1', 10);
                // WALK THE REAL TIMELINE, never a modal duration. This stack's
                // audio segments are NOT uniform: the box's own live manifest
                // carries d=96464/96440 splice segments among runs of d=96000
                // wherever the demo loop wraps. Grid arithmetic drops those
                // ~9.5 ms each, which both misplaces content (~11 ms/min of
                // audio-leads-video that the drift corrector cannot see, since
                // it measures against the same grid) and makes the crossfade
                // overlay non-identical content, blipping at every splice.
                const segs = [];   // { n, t, d } in presentation seconds
                const ss = st.querySelectorAll('SegmentTimeline > S');
                if (ss.length) {
                    let n = startNum, tTicks = /** @type {number|null} */ (null);
                    for (let i = 0; i < ss.length; i++) {
                        const S = ss[i];
                        const tAttr = S.getAttribute('t');
                        if (tAttr !== null) tTicks = parseFloat(tAttr);
                        const d = parseFloat(S.getAttribute('d') || '0');
                        if (tTicks === null) tTicks = 0;
                        const r = parseInt(S.getAttribute('r') || '0', 10);
                        let reps = r + 1;
                        // A negative @r repeats @d until the next S@t or, for
                        // the last S element, until the end of the Period or
                        // the next MPD update (ISO/IEC 23009-1 5.3.9.6).
                        // DASH-IF IOP 4.3 4.4.3.4 asks for one at the end of
                        // every live timeline. Read as r + 1 = 0 segments, it
                        // left the sound out of the whole run.
                        if (r < 0 && d > 0) {
                            const nextT = i + 1 < ss.length ? ss[i + 1].getAttribute('t') : null;
                            const at = pStart + tTicks / ts - pto;
                            if (nextT !== null) reps = Math.ceil((parseFloat(nextT) - tTicks) / d - 1e-6);
                            else if (pEnd !== null) reps = Math.ceil((pEnd - at) * ts / d - 1e-6);
                            else if (nowS !== null) reps = Math.floor((nowS - at) * ts / d + 1e-6);
                            else reps = 1;
                        }
                        for (let k = 0; k < reps; k++) {
                            segs.push({ n: base + n++, t: pStart + tTicks / ts - pto, d: d / ts });
                            tTicks += d;
                        }
                    }
                }
                const fixed = st.getAttribute('duration')
                    ? parseFloat(st.getAttribute('duration')) / ts : null;
                return { init: ex(st.getAttribute('initialization') || '', 0),
                         media: function (n) { return ex(st.getAttribute('media') || '', n - base); },
                         start: base + startNum, segs: segs, fixed: fixed,
                         // @duration manifests have no timeline to walk; the
                         // grid IS the truth there, so it stays the fallback
                         segDur: fixed || (segs.length ? segs[0].d : null),
                         // addressed by a SegmentTimeline, even one with no
                         // entries yet (an encoder that has just started)
                         timeline: !fixed && !!st.querySelector('SegmentTimeline'),
                         p0: segs.length ? segs[0].t : pStart, pto: pto,
                         mediaTpl: st.getAttribute('media') || '', rid: rid };
            };
            // each Period's start: its own, or where the one before ends
            // (5.3.2.1), or the presentation's start for the first
            const periodEls = Array.prototype.slice.call(doc.querySelectorAll('Period'));
            const parts = [];   // { pk, ord, start, A, V }
            const presDur = mpdEl ? SegmentAudioFeed._isoDurationS(mpdEl.getAttribute('mediaPresentationDuration')) : null;
            let prevEnd = /** @type {number|null} */ (null), audioSetsSeen = 0;
            (periodEls.length ? periodEls : [doc]).forEach(function (P, i) {
                const own = P === doc ? null : SegmentAudioFeed._isoDurationS(P.getAttribute('start'));
                const dur = P === doc ? null : SegmentAudioFeed._isoDurationS(P.getAttribute('duration'));
                const start = own !== null ? own : (prevEnd !== null ? prevEnd : 0);
                prevEnd = dur !== null ? start + dur : null;
                // where the Period ends: its own duration, the next one's
                // start, or, for the last, the presentation's end
                const nextStart = i + 1 < periodEls.length
                    ? SegmentAudioFeed._isoDurationS(periodEls[i + 1].getAttribute('start')) : presDur;
                const end = prevEnd !== null ? prevEnd : nextStart;
                const sets = pickSets(P);
                if (!sets.a || !sets.v) return;
                audioSetsSeen = sets.n;
                const pk = (P !== doc && P.getAttribute('id')) || ('#' + i);
                let ord = self._periodOrd.get(pk);
                if (ord === undefined) {
                    let o1 = 0;
                    self._periodOrd.forEach(function (o) { if (o >= o1) o1 = o + 1; });
                    self._periodOrd.set(pk, o1);
                    ord = o1;
                }
                parts.push({ pk: pk, ord: ord, start: start, sets: sets,
                             A: tpl(sets.a, ord * PERIOD_N_SPAN, start, end), V: tpl(sets.v, ord * PERIOD_N_SPAN, start, end) });
            });
            if (!parts.length) throw new Error('MPD lacks an audio+video AdaptationSet pair');
            const newestPart = parts[parts.length - 1];
            if (audioSetsSeen > 1)
                console.log('SegmentAudioFeed: ' + audioSetsSeen + ' audio sets, chose codecs="'
                    + codecOf(newestPart.sets.a) + '" ' + Math.round(rateOf(newestPart.sets.a) / 1000) + ' kbit/s');
            const A = parts[0].A, V = newestPart.V;
            self._sfFails = 0;
            const prevSf = self._sf;
            // THE PRESENTATION'S LAST SEGMENT, whose last Opus sample may end
            // the bitstream short of its frames: the one place where the
            // decoder trims a packet by its duration (see keepRange in
            // WasmOpusBackend.js). Known only for a manifest that says it is
            // complete (type="static") and has one Period, from the end of
            // its timeline; a live manifest's timeline ends at the edge, not
            // at the end of the stream, and an @duration grid has no last
            // entry to read. Where it is not known nothing is trimmed, and at
            // most one packet's padding plays at the very end.
            const complete = !!mpdEl && (mpdEl.getAttribute('type') || '') === 'static';
            // A live manifest is read again every minimumUpdatePeriod it
            // declares, within bounds (MPD_REFRESH_FLOOR_MS and _CEIL_MS);
            // one that declares none, or a static one, only near the
            // snapshot's end, at the fallback pace (_sfEnsure).
            const dynamic = !!mpdEl && (mpdEl.getAttribute('type') || '') === 'dynamic';
            const mupS = mpdEl ? SegmentAudioFeed._isoDurationS(mpdEl.getAttribute('minimumUpdatePeriod')) : null;
            const refreshMs = mupS === null ? MPD_REFRESH_FALLBACK_MS
                : Math.min(MPD_REFRESH_CEIL_MS, Math.max(MPD_REFRESH_FLOOR_MS, mupS * 1000));
            // every Period's segments, in presentation order, less what a
            // Period lists past the next one's start; and the last of each
            // closed Period, which ends its encoder's bitstream (each one
            // but the newest, and that one too once the show has ended)
            const allSegs = [], lastNs = [];
            parts.forEach(function (p, k) {
                const until = k + 1 < parts.length ? parts[k + 1].start - 1e-6 : Infinity;
                const kept = p.A.segs.filter(function (g) { return g.t < until; });
                kept.forEach(function (g) { allSegs.push(g); });
                if (kept.length && (k + 1 < parts.length || complete)) lastNs.push(kept[kept.length - 1].n);
            });
            const partOf = function (n) {
                const ord = Math.floor(n / PERIOD_N_SPAN);
                for (let k = 0; k < parts.length; k++) if (parts[k].ord === ord) return parts[k];
                return parts[0];
            };
            const next = { aInitUrl: newestPart.A.init, aInitPk: newestPart.pk,
                           aMedia: function (n) { return partOf(n).A.media(n); },
                           // the Period segment n belongs to: its key, start and init
                           periodOf: function (n) { const p = partOf(n); return { pk: p.pk, start: p.start, init: p.A.init, pto: p.A.pto }; },
                           aStart: A.start,
                           segs: allSegs, segDur: A.timeline ? A.segDur : (A.segDur || V.segDur),
                           p0: allSegs.length ? allSegs[0].t : A.p0,
                           timeline: parts.some(function (p) { return p.A.timeline; }),
                           lastNs: lastNs,
                           dynamic: dynamic, refreshMs: refreshMs, poll: dynamic && mupS !== null,
                           astMs: SegmentAudioFeed._dateMs(mpdEl && mpdEl.getAttribute('availabilityStartTime')),
                           // the run it is of: its own availabilityStartTime,
                           // or, for a show that has ended (a static manifest
                           // has none), the one the show had (_showMove)
                           runAstMs: null,
                           publishMs: SegmentAudioFeed._dateMs(mpdEl && mpdEl.getAttribute('publishTime')),
                           sentAt: sentAt };
            next.runAstMs = next.astMs !== null ? next.astMs : (prevSf ? prevSf.runAstMs : null);
            if (next.dynamic && next.astMs !== null) self._sfLastAstMs = next.astMs;
            // AN OLDER MANIFEST THAN THE ONE IN HAND is not taken: a cache or
            // a second origin can answer with a copy written before the last
            // one read, and taken, its shorter list looked like a timeline
            // that went back (an encoder restart, below). ffmpeg's DASH
            // muxer writes publishTime, the moment it wrote the manifest, on
            // every live write, and availabilityStartTime once, at its first
            // packet (libavformat/dashenc.c in 7.1), so the second tells one
            // run from another (_astMove). Within one run a copy with an
            // earlier publishTime is older. A run the feed has already left
            // (an availabilityStartTime it has taken before, earlier than
            // the one in hand) is older as well. An earlier
            // availabilityStartTime it has never seen is a new run on an
            // origin whose clock has stepped back, and is taken: refused, a
            // whole run was refused with it, as it never moves forward again
            // (tests/player-audio, live-restart-clock-back). publishTime is
            // not compared across runs, for the same reason.
            if (prevSf && prevSf.dynamic && next.dynamic) {
                const move = SegmentAudioFeed._astMove(prevSf, next);
                const tolMs = SegmentAudioFeed._runTolMs(prevSf, next);
                const older = move === -1
                    ? self._astRuns.some(function (a) { return Math.abs(a.astMs - /** @type {number} */ (next.astMs)) < tolMs; })
                    : move !== 1 && prevSf.publishMs !== null && next.publishMs !== null && next.publishMs < prevSf.publishMs;
                if (older) {
                    self.counters.staleManifests++;
                    console.log('SegmentAudioFeed: a manifest older than the one in hand, not taken');
                    return;
                }
            }
            // A REBASED TIMELINE IS A DISCONTINUITY, whatever the init bytes
            // say. ffmpeg regenerates byte-identical audio inits across
            // restarts for an unchanged encoder config, so the init-compare
            // epoch bump never fires here; without this, the new run's segment
            // numbers collide with the old run's dedup keys and are skipped
            // silently until the numbering passes the old high-water mark -
            // minutes of total silence after a restart.
            //
            // TESTED ON THE MAPPING, NOT ON THE WINDOW. A live window advances
            // startNumber and its first segment's time on every refresh - this
            // box publishes type="dynamic" with minimumUpdatePeriod PT2S - so
            // comparing aStart/p0 for change fired on every ordinary slide.
            // Measured on an iPhone Xs (probe wsa46k): 5 bumps in 123 s of
            // healthy playback, each one stranding the whole encoded ring,
            // because _prune deliberately never age-prunes across a
            // discontinuity. What actually distinguishes a restart is that the
            // SAME segment number maps to a DIFFERENT presentation time.
            //
            // The snapshot compared against is the last one taken, also when
            // a video init asked for this read (_onFrag): clearing it there
            // first left nothing to compare with, and a restart was never
            // seen on that path (tests/player-audio, live-restart-seek).
            //
            // A restart that a different audio init has already shown since
            // the last snapshot was taken (_onFrag, on the route where
            // dash.js loads the audio) is the same restart, and is not
            // counted again.
            //
            // A NEW RUN CANNOT HAVE WRITTEN MORE than the time since the last
            // read was sent: that read did not show it, so it started
            // after. A list that changed in a way only a restart explains
            // and that lists more than that is an older copy of the run in
            // hand (on an origin that writes no publishTime, which tells one
            // otherwise), and is not taken. Taken for a restart, the sound
            // stayed on the old run for good: the picture never jumps, as
            // there is nowhere to jump to (tests/player-audio,
            // live-stale-manifest-nopub). A new availabilityStartTime is a
            // new run whatever its list says.
            const rebased = !!prevSf && self._isRebased(prevSf, next);
            const astMove = SegmentAudioFeed._showMove(prevSf, next) || SegmentAudioFeed._astMove(prevSf, next);
            if (rebased && astMove !== 1 && astMove !== -1) {
                let writtenS = 0;
                for (let i = 0; i < next.segs.length; i++) writtenS += next.segs[i].d;
                if (writtenS * 1000 > performance.now() - prevSf.sentAt + SegmentAudioFeed._runTolMs(prevSf, next)) {
                    self.counters.staleManifests++;
                    console.log('SegmentAudioFeed: a manifest that lists more than a new run could have written since the last read, not taken');
                    return;
                }
            }
            const counted = rebased && self._initBumpAt != null && self._initBumpAt >= prevSf.sentAt;
            if (rebased && !counted) {
                self.epoch++;
                self.counters.epochBumps++;
                // read by _strike() to tell restart debris from a decoder
                // problem
                self._lastEpochBumpAt = performance.now();
                self._forgetAsked();
                // The previous snapshot did not show the restart, so the
                // picture cannot have been moved onto the new run before
                // that read was sent (_followPicture).
                self._epochFrom = prevSf.sentAt;
            }
            // where the run before began, as far as anyone can still
            // reach it (_followPicture), and what it listed last, which the
            // picture can still be playing (_sfEnsureOldRun)
            if (rebased) {
                self._oldRunFirstT = prevSf.segs && prevSf.segs.length ? prevSf.segs[0].t : null;
                self._oldSf = prevSf;
            }
            next.epoch = self.epoch;
            self._sf = next;
            if (next.dynamic && next.astMs !== null) {
                const tolMs = SegmentAudioFeed._runTolMs(prevSf || next, next);
                const known = self._astRuns.find(function (a) { return Math.abs(a.astMs - /** @type {number} */ (next.astMs)) < tolMs; });
                // a restart on an origin that keeps availabilityStartTime
                // gives the same value a later epoch
                if (known) known.epoch = Math.max(known.epoch, next.epoch);
                else {
                    self._astRuns.push({ astMs: next.astMs, epoch: next.epoch });
                    if (self._astRuns.length > 16) self._astRuns.shift();
                }
            }
            if (rebased && !counted) self._afterRebase();
        });
    }

    // An encoder restart has just been seen (a manifest read in _sfLoad, or
    // a different audio init in _onFrag). The picture may still be playing
    // the old run from its buffer, and then its sound stays the old run's
    // until the picture is on the new one (_followPicture). While the sound
    // is handed over nothing of the feed's is playing, and the new run is
    // taken at once.
    _afterRebase() {
        if (this.degraded) this._showNewestEpoch(true);
        else this._followPicture(true);
    }

    // Whether media time t lies within what the newest run is known to
    // cover (the manifest's list for it, or its chunks in hand), or more
    // than a second before the first segment the old run's manifest still
    // listed (_followPicture).
    _landedOnNewest(t) {
        let lo = Infinity, hi = -Infinity;
        const sf = this._sf;
        if (sf && sf.epoch === this.epoch && sf.segs && sf.segs.length) {
            const last = sf.segs[sf.segs.length - 1];
            lo = sf.segs[0].t; hi = last.t + last.d;
        }
        for (let i = 0; i < this.ring.length; i++) {
            const c = this.ring[i];
            if (c.epoch !== this.epoch) continue;
            lo = Math.min(lo, c.t); hi = Math.max(hi, c.t + c.dur);
        }
        if (t >= lo - JOIN_TOL_S && t <= hi) return true;
        return this._oldRunFirstT != null && t < this._oldRunFirstT - 1;
    }

    // The picture's clock has jumped: a seek (from its 'seeking'), a rebase
    // of the clock the page reports (reanchor), or a jump back the clock
    // watch saw with no seek event (_watchClock). Where it landed is
    // remembered for _followPicture, and looked at at once.
    _noteJump(el, rebuild) {
        this._move = { t: this._masterTime(el), at: performance.now(), advancedAt: null };
        // The frames reported so far are of the place left. Chrome says 'playing'
        // right after 'seeked', before the first frame of the new place is
        // reported: a run started then took its clock from the old frames, and
        // up to 0.9 s of sound came from as much as 1.3 s beside the picture.
        this._pf = null;
        this._followPicture(rebuild);
    }

    // WHICH RUN THE PICTURE SHOWS after an encoder restart. Continuous
    // playback never crosses from one run to another: the new run is
    // another timeline, and the picture gets onto it only by a jump of its
    // clock (a seek, or a rebase the page reports), which _noteJump
    // records. So only where the picture last jumped to is looked at, and
    // only a jump made after the restart could have been seen
    // (_epochFrom). Read from the playhead as it plays, a picture that
    // paused or stalled on the old run with its buffer intact was taken for
    // the new run as soon as the new run's list caught up with it, and the
    // new run's sound played under the old run's picture (tests/player-audio,
    // live-restart-pause-old-run, live-restart-young-stall).
    //
    // A jump is no proof of leaving the old run either: dash.js makes small
    // seeks over gaps, and a viewer can scrub within what it still holds of
    // the old run, which plays without a fetch (live-restart-gap-seek,
    // live-restart-scrub-back). The jump is onto the newest run when it
    // landed within what that run is known to cover: the manifest's list
    // for it, or its chunks in hand (dash.js loads them on the route where
    // it loads the audio). Or when it landed more than a second before the
    // first segment the old run's manifest still listed, where nothing of
    // the old run can be, as a move to a timeline that starts again from
    // zero puts it while the new run lists nothing yet. Neither yet: the
    // new run's list may not reach where the picture landed (dash.js read a
    // newer manifest than the feed's), so it is looked at again on every
    // pump until the picture has played on from there and a manifest has
    // been read since: anything of the new run the picture plays, a
    // manifest listed before it played it, and on the other route dash.js
    // loaded its chunk before. Then the jump was within the old run.
    // A scrub on the old run to a time the new run's list also covers looks
    // the same as a move, and is taken for one: the media time means both.
    // rebuild: as _showNewestEpoch.
    _followPicture(rebuild) {
        if (this.playEpoch === this.epoch) return;
        const mv = this._move;
        if (!mv || mv.at < this._epochFrom) return;
        const el = this.getElement();
        if (!el) return;
        if (this._landedOnNewest(mv.t)) {
            this._move = null;
            this._showNewestEpoch(rebuild);
            return;
        }
        if (mv.advancedAt === null) {
            if (!el.paused && !el.seeking && this._masterTime(el) > mv.t + JOIN_TOL_S) mv.advancedAt = performance.now();
            return;
        }
        const sf = this._sf;
        if (!this.selfFetchAudio || (sf && sf.sentAt > mv.advancedAt)) this._move = null;
    }

    // THE PICTURE NOW SHOWS THE NEWEST RUN. Everything of the older runs is
    // dropped: their bytes, their decoded sound and their inits, because
    // their media times are now another run's, and a query that matched by
    // time alone played the old run's sound on the new timeline and saw a
    // false hole at the junction (tests/player-audio, live-restart-seek).
    // A decode of them still running is dropped when it lands
    // (_decodeChunk). rebuild: the sound scheduled so far belongs to the
    // old run and is faded out, and the chain is built again on the new
    // one; a caller that rebuilds itself (a seek, a rebase) passes false.
    _showNewestEpoch(rebuild) {
        if (this.playEpoch === this.epoch) return;
        this.playEpoch = this.epoch;
        // Failures at the new run's first segments are restart debris as
        // much as those right after the restart was read, and the picture
        // can reach them up to the old run's buffer later: the window in
        // which _strike() takes failures for debris counts from here as
        // well as from the epoch bump.
        this._lastEpochBumpAt = performance.now();
        const pe = this.playEpoch;
        const self = this;
        this.ring = this.ring.filter(function (c) { return c.epoch >= pe; });
        this.segs.forEach(function (sg) {
            if (sg.epoch >= pe) return;
            if (sg.entry) self._dropBytes(sg);
            sg.buf = null;
            sg.asked = false;
            self._dropIfEmpty(sg);
        });
        // An older run's init goes, but not the last one when the new run
        // has none of its own: dash.js appends an init it holds in its cache
        // without loading it (BufferController.appendInitSegmentFromCache,
        // keyed by representation id, which a restarted encoder keeps), and
        // the feed then hears of no init for the new run. Kept under the new
        // run, it is the init dash.js appended; deleted, _initFor has nothing
        // and the new run never sounds (review of 2026-12-12; a real init
        // event for the new run, which Chromium sent in every run measured,
        // replaces it in _onFrag).
        let newest = /** @type {InitRecord|null} */ (null), own = false;
        this.inits.forEach(function (v) {
            if (v.epoch >= pe) own = true;
            else if (!newest || v.epoch > newest.epoch) newest = v;
        });
        const dead = [];
        this.inits.forEach(function (v, k) { if (v.epoch < pe) dead.push(k); });
        dead.forEach(function (k) { self.inits.delete(k); });
        // Only where dash.js supplies the inits: the self-fetching feed loads
        // the new run's init itself (_selfFetchSetup compares its url), and a
        // copy filed under the new run would stand in for it.
        if (!own && newest && !this.selfFetchAudio) {
            const kept = Object.assign({}, newest, { epoch: pe });
            this.inits.set(this._initKey(pe, kept.rep, kept.pk), kept);
        }
        console.log('SegmentAudioFeed: the picture is on the new encoder run (epoch ' + pe + ')');
        if (!rebuild || this.degraded) return;
        this._lastPumpT = undefined;
        this._flush(RAMP_S);
        if (this.state !== 'paused') this.state = 'stalled';
        const el = this.getElement();
        if (el && !el.paused) this._resume();
    }

    // An xs:dateTime as the MPD writes it ("2026-12-11T16:04:57.034Z"), in
    // milliseconds since 1970, or null when there is none or it cannot be
    // read.
    static _dateMs(v) {
        if (!v) return null;
        const ms = Date.parse(v);
        return isFinite(ms) ? ms : null;
    }

    // Whether two live manifests are of the same encoder run, from their
    // availabilityStartTime: 0 the same run, 1 the second is of a later one,
    // -1 of an earlier one, null when either has none. Compared as a time,
    // not as text, and only a move of at least the shortest segment either
    // lists counts (_runTolMs): a run cannot start again before the one
    // before it had written that segment, which took at least that long
    // after its start, so a value written another way, or one that moves by
    // a millisecond, is the same run (tests/player-audio, live-ast-rewritten).
    // 1 when b is the next show after a show that has ended: a is static
    // (the end of a show turns its manifest static, earshot's dash-end.sh)
    // and b is live with another availabilityStartTime than the show a
    // ended (runAstMs). Both shows start at presentation time 0 and number
    // their segments from 1, so the numbers can map to the same times in
    // both and the list alone does not tell them apart; taken for the same
    // run, the new show's sound was filed beside the old show's at the same
    // times. 0 otherwise.
    static _showMove(a, b) {
        if (!a || !b || a.dynamic || !b.dynamic || a.runAstMs == null || b.astMs === null) return 0;
        return Math.abs(b.astMs - a.runAstMs) >= SegmentAudioFeed._runTolMs(a, b) ? 1 : 0;
    }

    static _astMove(a, b) {
        if (!a || !b || a.astMs === null || b.astMs === null) return null;
        const tolMs = SegmentAudioFeed._runTolMs(a, b);
        const d = b.astMs - a.astMs;
        return d >= tolMs ? 1 : d <= -tolMs ? -1 : 0;
    }

    // The shortest segment the first snapshot lists, or the second where the
    // first lists none (a run that has just started), in milliseconds; one
    // second where neither lists any.
    static _runTolMs(a, b) {
        let shortestS = Infinity;
        [a, b].forEach(function (sf) {
            if (shortestS < Infinity || !sf || !sf.segs) return;
            for (let i = 0; i < sf.segs.length; i++) shortestS = Math.min(shortestS, sf.segs[i].d);
        });
        return shortestS < Infinity ? shortestS * 1000 : 1000;
    }

    // An ISO 8601 duration as the MPD writes it (PnDTnHnMnS, as in "PT2S"
    // or "PT0.5S"), in seconds, or null when there is none or it cannot be
    // read. Years and months have no fixed length and are not read.
    static _isoDurationS(v) {
        if (!v) return null;
        const m = /^\s*P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?\s*$/.exec(v);
        if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined && m[4] === undefined)) return null;
        return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
    }

    _sfFetchInit() {
        const self = this;
        this._sfLoadInit().catch(function (e) {
            if (self.destroyed) return;
            // while the sound is handed over, the probe fetches the init
            // itself when it has none (_probeFetch)
            if (self.degraded) return;
            // the init URL is permanent: a miss is transient by definition
            self._sfInitFails = (self._sfInitFails || 0) + 1;
            if (self._sfInitFails > 8) {
                self._degrade('audio init fetch: ' + ((e && e.message) || e));
                return;
            }
            const backoff = Math.min(5000, 500 * Math.pow(2, self._sfInitFails - 1));
            setTimeout(function () { if (!self.destroyed && !self.degraded) self._sfFetchInit(); }, backoff);
        });
    }

    // Fetches the audio init segment of the addressing in hand and takes it
    // (_onFrag). A promise that settles once it is taken, or with the reason
    // it is not.
    // per: the Period whose init it is ({ pk, start, init }, sf.periodOf),
    // the newest one the manifest lists unless given.
    _sfLoadInit(per) {
        const self = this;
        if (!this._sf) return Promise.reject(new Error('no audio addressing to fetch the init from'));
        const url = per ? per.init : this._sf.aInitUrl;
        const pk = per ? per.pk : this._sf.aInitPk;
        const pStart = per ? per.start : null;
        return fetch(url, { cache: 'no-store' }).then(function (r) {
            if (!r.ok) throw new Error('audio init HTTP ' + r.status);
            return r.arrayBuffer();
        }).then(function (ab) {
            if (self.destroyed) return;
            self._sfInitFails = 0;
            self._onFrag({ request: { mediaType: 'audio', type: 'InitializationSegment', selfFetched: true,
                                      representationId: '0', url: url, period: pk, pStart: pStart }, response: ab });
        });
    }

    // THE INIT OF AN EARLIER PERIOD. _selfFetchSetup downloads the newest
    // Period's init; a viewer who joins a show while the picture still
    // plays an earlier Period (its live delay reaches back past the newest
    // run's start) needs that Period's as well, before any of its chunks
    // decode. Asked for as its first segment is, once per run and Period,
    // and again after a failure by the next segment asked for.
    _sfPeriodInit(sf, per) {
        if (!per || per.pk === sf.aInitPk) return;
        if (this.inits.get(this._initKey(sf.epoch, '0', per.pk))) return;
        const want = sf.epoch + ':' + per.pk;
        if (this._sfInitsWanted.has(want)) return;
        this._sfInitsWanted.add(want);
        const self = this;
        this._sfLoadInit(per).then(function () {
            if (!self.destroyed && !self.degraded) self._pump();
        }).catch(function (e) {
            console.log('SegmentAudioFeed: the init of Period ' + per.pk + ' failed (' + ((e && e.message) || e) + ')');
        }).finally(function () { self._sfInitsWanted.delete(want); });
    }

    _sfEnsure(elT) {
        // called only with a snapshot in hand (_pumpOnce)
        const sf = /** @type {Loose} */ (this._sf);
        // A timeline with no entries is a live encoder that has not written
        // its first segment yet, not an @duration grid: taken for a grid
        // with no duration, it stopped the sweep and every read of the
        // manifest after it, and an encoder restart left the sound silent
        // for good (tests/player-audio, live-restart-no-init).
        if (sf.timeline || (sf.segs && sf.segs.length)) {
            // real timeline: exact t and d per segment, no grid to drift off
            // From the segment that ends up to 0.5 s before the playhead: a
            // start or seek within 0.5 s of a segment's start then asks for
            // that segment's predecessor too, to decode it warm from, and
            // the start waits for it if the segment lands first (_schedule,
            // _coldStartWait; bounded by COLD_FRONT_WAIT_S). Further in, the
            // front a cold decode discards (COLD_DISCARD_SMP, then
            // COLD_FADE_S) lies before the playhead and is never played.
            // While the picture still plays a run the manifest no longer
            // lists (an encoder restart, _showNewestEpoch), its playhead is a
            // time on the old timeline and says nothing about the new one:
            // the new run's opening is fetched instead (NEW_RUN_OPENING_S).
            const opening = this.playEpoch !== this.epoch;
            const from = opening ? -Infinity : elT - 0.5;
            const to = opening ? (sf.segs.length ? sf.segs[0].t : 0) + NEW_RUN_OPENING_S : elT + HORIZON_S;
            for (let i = 0; i < sf.segs.length; i++) {
                const g = sf.segs[i];
                if (g.t + g.d < from) continue;
                if (g.t >= to) break;
                this._sfFetch(g.n, g.t, g.d);
            }
            if (opening) this._sfEnsureOldRun(elT, sf);
            // live: the snapshot's timeline ends at the edge it was fetched
            // at, so it is read again (see MPD_REFRESH_LEAD_S): every
            // refreshMs while it is live and declares how often it changes,
            // otherwise once the horizon reaches the last known segment; and
            // at once when the playhead lies before its first segment, where
            // a move to a restarted encoder's new run puts it once the old
            // run's window has slid. Paced by when the last read ended,
            // whatever came of it (_selfFetchSetup); after a failed
            // one the backoff retry (_sfRetry) sends the next, and the sweep
            // waits for it: paced by the last snapshot taken instead, a
            // manifest outage left a read due on every pump, beside the
            // backoff, and the failures that open the breaker piled up in
            // about 2.4 s.
            const last = sf.segs.length ? sf.segs[sf.segs.length - 1] : null;
            const age = performance.now() - (this._sfReadAt || 0);
            const due = (sf.poll || !last || elT + HORIZON_S > last.t + last.d - MPD_REFRESH_LEAD_S) && age >= sf.refreshMs;
            const waiting = this._sfLoading || !!this._sfRetry;
            // and the pump wakes when the next read is due, not at the next
            // timer pump up to PUMP_MS later: read on the ticks, PT2S came
            // to every 2.5 s, and a restart whose second segment was found
            // that much later started its sound 0.6 s after the picture
            // (tests/player-audio, live-restart-mid-decode with the restart
            // moved to 13.5 s)
            if (sf.poll && !due && !waiting) this._deadlineIn((sf.refreshMs - age) / 1000);
            const before = sf.dynamic && !!last && elT < sf.segs[0].t - 1 && age > MPD_REFRESH_FLOOR_MS;
            if ((due || before) && this.mp && !waiting) {
                // sent from a timer of its own, not from inside this pass;
                // _sfLoading holds the place meanwhile
                this._sfLoading = true;
                const self = this;
                setTimeout(function () { self._sfLoading = false; if (!self.destroyed) self._selfFetchSetup(self.mp); }, 0);
            }
            return;
        }
        // @duration manifests carry no timeline; the grid is the truth there
        const rel = elT - sf.p0;
        const n0 = Math.max(sf.aStart, sf.aStart + Math.floor((rel - 0.5) / sf.segDur));
        let n1 = sf.aStart + Math.floor((rel + HORIZON_S) / sf.segDur);
        // STOP THE GRID AT THE END OF THE MEDIA. The horizon is 12 s, so from
        // about 10 s before the end of a finite clip this walked past the last
        // segment and asked for numbers that do not exist. Those 404s are not
        // behind the playhead, so the catch below used to drop their keys and
        // let every sweep ask again, for a set that grew as the horizon moved:
        // an accelerating request storm in the final seconds. An iPhone Xs died
        // there every time, at the same second, roughly 10 s before the end of
        // a 120 s clip, with everything healthy in the report before it.
        // A live stream has no meaningful duration and is unaffected.
        const elForDur = this.getElement();
        const elDur = elForDur && isFinite(elForDur.duration) && elForDur.duration > 0
            ? elForDur.duration : null;
        if (elDur !== null) {
            const nLast = sf.aStart + Math.max(0, Math.ceil(elDur / sf.segDur) - 1);
            if (n1 > nLast) n1 = nLast;
        }
        for (let n = n0; n <= n1; n++)
            this._sfFetch(n, sf.p0 + (n - sf.aStart) * sf.segDur, sf.segDur);

        // PRE-ROLL THE START WHILE A LOOPING CLIP RUNS OUT. At the wrap the feed
        // needs audio from zero, and it will not anchor until it holds
        // MIN_START_AHEAD_S of contiguous decoded content, so fetching only
        // after the wrap costs a couple of seconds of silence at the top of
        // every pass. Heard on an iPhone Xs on 2026-08-29. Fetch the opening
        // segments during the last stretch instead, so the content is already
        // there when the clock comes back.
        if (elDur !== null && elForDur.loop && elDur - elT < HORIZON_S) {
            const wrapNeed = HORIZON_S - (elDur - elT);
            const nEnd = sf.aStart + Math.floor(wrapNeed / sf.segDur);
            // The opening segments were fetched at the start of THIS pass, so
            // records are still marked asked and the fetch below would skip them: the
            // pre-roll would then do nothing on the first wrap, which is what
            // the device measured, 4.4 s of silence at the first wrap against
            // 0.8 s at the second. Release just those keys, once per run-out,
            // so the content is really fetched again before the clock comes
            // back. The flag is cleared with the rest at the wrap.
            const runOutKey = this.epoch + ':runout';
            if (this._preRolledFor !== runOutKey) {
                this._preRolledFor = runOutKey;
                for (let n = sf.aStart; n <= nEnd; n++) {
                    const sg = this._askedSeg(this.epoch, n);
                    if (sg) { sg.asked = false; this._dropIfEmpty(sg); }
                }
            }
            for (let n = sf.aStart; n <= nEnd; n++)
                this._sfFetch(n, sf.p0 + (n - sf.aStart) * sf.segDur, sf.segDur);
        }
    }

    // THE OLD RUN'S PLAYOUT. Until the picture moves to a restarted
    // encoder's new run it plays the old run from its buffer, which holds up
    // to the last segment the old run published (dash.js fetches ahead by
    // its own buffer targets; an iPhone played 12 to 14 s of it). The feed
    // goes on fetching the old run's segments up to HORIZON_S ahead of the
    // playhead from the last snapshot of that run, as it did before it
    // read the restart; it used to stop there, and what it had fetched by
    // then ended before the playout did (tests/player-audio,
    // live-restart-late-rejoin). An origin whose encoders all write into
    // one directory under the same names, as earshot's do, still serves the
    // old run's segment n until the new run writes its own n, and the old
    // run's playhead is ahead of the new run's edge by where it stood when
    // the restart came. A number the new run's snapshot lists, or the next
    // two it may write before the next read, may already be the new run's,
    // and is not asked for.
    _sfEnsureOldRun(elT, sf) {
        const old = this._oldSf;
        if (!old || old.epoch !== this.playEpoch || !old.segs) return;
        const newLast = sf.segs && sf.segs.length ? sf.segs[sf.segs.length - 1].n : sf.aStart - 1;
        for (let i = 0; i < old.segs.length; i++) {
            const g = old.segs[i];
            if (g.t + g.d < elT - 0.5) continue;
            if (g.t >= elT + HORIZON_S) break;
            if (g.n <= newLast + 2) continue;
            const had = this.segs.get(this._key(old.epoch, g.t));
            if (had && (had.entry || had.buf || this._downloading(had))) continue;   // one on its way when a rebase cleared asked is not sent twice
            this._sfFetch(g.n, g.t, g.d, old);
        }
    }

    // FORGET WHAT WE HAVE ALREADY ASKED FOR. A record's asked exists so a segment
    // that will never arrive is not requested on every sweep, but it also means
    // a segment fetched once is never fetched again. That is fine going
    // forward, and wrong the moment the clock moves back: after the loop wrap
    // the feed needs audio near zero, those chunks were pruned an hour of media
    // ago, and the fetcher declined to ask for them because they were
    // still marked asked. The feed then sat in state "running" with no anchor and
    // no scheduled nodes, which is silence that looks healthy from outside.
    // Measured on an iPhone Xs on 2026-08-29: after the wrap, nodes 0,
    // nextT null, anchor null, and no sound for the whole second pass.
    _forgetFetched() {
        const before = this._forgetAsked();
        this._preRolledFor = null;   // the next run-out pre-rolls again
        if (before) console.log('SegmentAudioFeed: cleared ' + before
            + ' fetch keys after a discontinuity');
    }

    // Every record is no longer asked for, and nor is a predecessor wait
    // ended before the discontinuity: the junction ended it because it had
    // reached a hole in front of the chunk on the pass before, and on a loop
    // or a seek back the same records come back with their predecessors on
    // their way again, to be waited for. Returns how many were asked for.
    _forgetAsked() {
        let n = 0;
        const self = this;
        this.segs.forEach(function (sg) {
            if (sg.asked) n++;
            sg.asked = false;
            sg.waitEnded = false;
            self._dropIfEmpty(sg);
        });
        return n;
    }

    // The record of this epoch's segment number n that has been asked for,
    // or null.
    _askedSeg(epoch, n) {
        for (const sg of this.segs.values()) if (sg.asked && sg.n === n && sg.epoch === epoch) return sg;
        return null;
    }

    // Downloads segment n of a run, at media time t for dur seconds, and
    // takes it into the ring (_onFrag). sf: the snapshot that addresses it,
    // the one in hand unless given; its run is the one the bytes are filed
    // under.
    _sfFetch(n, t, dur, sf) {
        sf = sf || this._sf;
        const epochAtStart = sf.epoch;
        if (this._askedSeg(epochAtStart, n)) return;
        const sg = this._segAt(epochAtStart, t, dur);
        sg.n = n;
        sg.asked = true;
        this._boundAsked();
        const self = this;
        // on its way until it lands or fails: a successor that arrives first
        // waits for it rather than decoding cold (see _ensureDecoded)
        sg.fetches++;
        let settled = false;
        const settle = function () { if (!settled) { settled = true; sg.fetches--; } };
        const url = sf.aMedia(n);
        // the Period it belongs to, whose init decodes it
        const per = sf.periodOf ? sf.periodOf(n) : null;
        if (per) { sg.pk = per.pk; this._sfPeriodInit(sf, per); }
        let fromCache = false;
        fetch(url, { cache: 'no-store' }).then(function (resp) {
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            fromCache = SegmentAudioFeed._fromCache(resp);
            return resp.arrayBuffer();
        }).then(function (ab) {
            settle();
            if (self.destroyed) return;
            // Filed under the run it was asked for, also when a restart was
            // read while it was on its way: the picture plays the old run
            // from its buffer until it moves, and the old run's sound for the
            // rest of that is what was asked for last. Dropped, the playout's
            // last second or so was silent (tests/player-audio,
            // live-restart-late-rejoin). Not once the picture has left that
            // run.
            if (epochAtStart < self.playEpoch) { self._dropIfEmpty(sg); return; }
            self._onFrag({ request: { mediaType: 'audio', type: 'MediaSegment', selfFetched: true,
                                      representationId: '0', startTime: t, duration: dur, epoch: epochAtStart,
                                      mediaStartTime: SegmentAudioFeed._mediaStart(t, per),
                                      period: per ? per.pk : null, pStart: per ? per.start : null,
                                      last: sf.lastNs.indexOf(n) >= 0,
                                      url: url, fromCache: fromCache },
                           response: ab });
        }).catch(function (err) {
            settle();
            if (self.destroyed) return;
            const el = self.getElement();
            const behind = el && t + (dur || 0) < el.currentTime;
            const is404 = /HTTP 404/.test(String(err && err.message || err));
            // A segment past the end of a finite clip is as permanent as an
            // expired one: it will never appear, so keep the key and stop
            // asking. Without this the sweep re-requested every number beyond
            // the last one, forever. The bound above should prevent this being
            // reached at all; it stays as the failsafe, because the bound
            // depends on the element reporting a duration.
            const past = el && isFinite(el.duration) && el.duration > 0 && t >= el.duration;
            if (!(is404 && (behind || past))) sg.asked = false;
            self._dropIfEmpty(sg);
        });
    }

    // At most 512 records asked for, as a long session would otherwise keep
    // one for every segment it has played: past that, the oldest are no
    // longer asked for, down to 256.
    _boundAsked() {
        let n = 0;
        this.segs.forEach(function (sg) { if (sg.asked) n++; });
        if (n <= 512) return;
        const self = this;
        this.segs.forEach(function (sg) {
            if (n > 256 && sg.asked) { sg.asked = false; n--; self._dropIfEmpty(sg); }
        });
    }

    _onFrag(e) {
        // While the sound is handed over the feed still takes what reaches
        // it: the segments dash.js loads for the element are what a probe on
        // the Chromium route decodes, a self-fetched one is the probe's own,
        // and a new init or edit list must not be missed. It asks for nothing
        // more meanwhile (no pump).
        if (this.destroyed || this._permanent) return;
        if (!e || e.error || !e.response || !e.request) return;
        const r = e.request;

        // Video init segments carry the key to a constant A/V skew: ffmpeg
        // dashenc expresses the contribution's video start delay as an edit
        // list (empty edit + media offset). An engine whose MSE does not apply
        // it (released Chromium and Safari) paints the video EARLY by the
        // edit's net delay, and the audio must be placed that much earlier to
        // match what it actually displays. One that applies it (Firefox,
        // Chromium from M159) needs no shift; _applyShift decides by the
        // engine's measured behaviour.
        if ((r.mediaType || '') === 'video' && r.type === 'InitializationSegment') {
            if (this.selfFetchAudio && this._sf && this.mp) {
                // An encoder restart rebases the timeline: read the manifest
                // and the init again. The snapshot in hand stays, both for
                // the rebase test to compare against (_sfLoad) and for the
                // fetches until the new one is in.
                this._selfFetchSetup(this.mp);
            }
            const edit = this._parseElst(new Uint8Array(e.response));
            if (edit) {
                this.elstEdit = edit;
                this._applyShift();
            }
            return;
        }

        if ((r.mediaType || '') !== 'audio') return;
        // NOT OUR AUDIO. In self-fetch mode the feed downloads the 16-channel
        // Opus segments itself, so any audio fragment dash.js loads belongs to
        // a different AdaptationSet - specifically the silent stereo AAC
        // keep-alive track that stops WebKit suspending a backgrounded video
        // element. Before this guard those AAC bytes were handed to libopus and
        // came back as OPUS_INVALID_PACKET, 43 decode failures in 12 s and
        // silence, the moment a second audio set appeared in the manifest.
        // (the feed re-enters here with selfFetched:true to reuse this path)
        if (this.selfFetchAudio && !r.selfFetched) return;
        const rep = String(r.representationId != null ? r.representationId : '0');
        const per = SegmentAudioFeed._periodOf(r);

        if (r.type === 'InitializationSegment') {
            const bytes = new Uint8Array(e.response.slice(0));
            let prev = /** @type {InitRecord|null} */ (null);
            this.inits.forEach(function (v) { if (v.rep === rep && (v.pk || '') === per.pk && (!prev || v.epoch > prev.epoch)) prev = v; });
            // A different init on the same representation is an encoder
            // restart: a new epoch, whose sound the picture gets once it is
            // on the new run (_followPicture). Not when the newest init is of an older
            // epoch than the current one: a manifest read has started this
            // epoch already (_sfLoad), and this is its init. Only within a
            // Period: the next Period of a show is the next encoder run on
            // the same timeline, played into without a jump, and its init
            // is its own (every run's differs, if only in mvhd's creation
            // time), not a restart.
            const bumped = !!prev && !this._sameBytes(prev.bytes, bytes) && prev.epoch === this.epoch;
            if (bumped) {
                this.epoch++;
                this.counters.epochBumps++;
                this._lastEpochBumpAt = performance.now();
                // a manifest read may show this restart next (_sfLoad)
                this._initBumpAt = performance.now();
                // the snapshot in hand, if any, was read before the restart
                this._epochFrom = this._sf ? this._sf.sentAt : -Infinity;
            }
            // each epoch keeps its own init, which decodes its chunks
            this.inits.set(this._initKey(this.epoch, rep, per.pk), { bytes: bytes, epoch: this.epoch, rep: rep, pk: per.pk, url: r.url || null,
                                                     timecodeScale: this._parseTimecodeScale(bytes) });
            if (bumped) {
                // no manifest says where the old run began on this route
                this._oldRunFirstT = null;
                this._afterRebase();
            }
            return;
        }
        if (r.type !== 'MediaSegment') return;
        if (typeof r.startTime !== 'number' || !isFinite(r.startTime)) return;

        // a self-fetched segment says which run it was asked for (_sfFetch),
        // and dash.js's request says it by its availabilityStartTime
        // (_epochOfRequest)
        const epoch = typeof r.epoch === 'number' ? r.epoch : this._epochOfRequest(r);
        // nothing of a run the picture has left is taken (_showNewestEpoch)
        if (epoch < this.playEpoch) return;
        this.sawAudioFrag = true;
        this.lastFragAt = performance.now();
        const entry = /** @type {RingEntry} */ ({
            epoch: epoch,
            // the Period it belongs to, whose init decodes it (_initFor)
            pk: per.pk, pStart: per.start,
            t: r.startTime,
            dur: (typeof r.duration === 'number' && isFinite(r.duration) && r.duration > 0) ? r.duration : 5,
            mst: (typeof r.mediaStartTime === 'number' && isFinite(r.mediaStartTime)) ? r.mediaStartTime : null,
            bytes: new Uint8Array(e.response.slice(0)),
            last: !!r.last,
            // where to download it again if its bytes cannot be decoded
            // (dash.js's request carries its URL too), and whether the
            // response came out of a shared cache (_refetch)
            url: typeof r.url === 'string' ? r.url : null,
            fromCache: !!r.fromCache,
        });
        // The same bytes as a copy of this chunk that has already failed to
        // decode (dash.js loading it again after a seek, or the sweep asking
        // for it again) are not new bytes: they would fail the same way, so
        // the chunk keeps its state, given up or waiting for a download.
        const had = this.segs.get(this._key(entry.epoch, entry.t));
        if (had && had.bad && this._sameBytes(had.bad, entry.bytes)) return;
        const sg = this._segAt(entry.epoch, entry.t, entry.dur);
        sg.dur = entry.dur;
        sg.pk = entry.pk;
        entry.seg = sg;
        // A re-request replaces the entry it had (found by its record, so
        // an entry of another epoch between them does not hide it);
        // otherwise an ordered insert, as loads complete out of order.
        let i;
        if (sg.entry) {
            i = this.ring.indexOf(sg.entry);
            this.ring[i] = entry;
        } else {
            i = this.ring.length;
            while (i > 0 && this.ring[i - 1].t > entry.t + 0.001) i--;
            this.ring.splice(i, 0, entry);
        }
        sg.entry = entry;
        // New bytes for a chunk get a fresh try: a failure was about the
        // bytes it had before (a damaged first fetch, downloaded again by
        // _refetch, after a seek or at a loop wrap, must not stay a hole),
        // and a download of it again that is still to come is not needed.
        sg.alone = false; sg.faulted = false; sg.waitEnded = false;
        this._cancelRefetch(sg);
        this._setPhase(sg, sg.buf ? 'done' : 'due');
        // and the chunk after it may now decode warm with these bytes
        const succ = this.ring[i + 1];
        if (succ && this._adjacent(entry, succ)) succ.seg.alone = false;
        if (this.degraded) {
            // no pump runs to prune the ring while the sound is handed over,
            // and dash.js goes on loading for the element
            const el = this.getElement();
            if (el) this._prune(this._masterTime(el));
            return;
        }
        this._pump();
    }

    // THE RUN A SEGMENT DASH.JS LOADED BELONGS TO. dash.js takes a new
    // manifest for its loads only after it has synchronised its clock
    // (STREAMS_COMPOSED), well after it fired 'manifestLoaded' and the feed
    // read the manifest and took the restart (_onManifestLoaded), and a load
    // of the old run sent before that can land later still. Filed under the
    // newest run, such a segment was lost to the old run's playout under a
    // picture still playing it, 2 s of silence, and it stretched what the
    // new run seemed to cover to the old playhead, so that a small seek
    // there was taken for the move (_landedOnNewest) and the rest of the
    // playout went silent (tests/player-audio,
    // chromium-live-restart-old-run-in-flight). dash.js 4.7.4 sets the
    // request's availabilityStartTime (a Date) to the run's
    // availabilityStartTime plus the segment's end, less the
    // Representation's availabilityTimeOffset (getSegment and
    // _calcAvailabilityTimeFromPresentationTime in dash.all.debug.js), so
    // taking the segment's end off gives the run, which is matched against
    // the runs the feed has read, as runs are told apart (_astMove). A
    // request without it, or of a run the feed has not read yet, goes to
    // the newest run.
    _epochOfRequest(r) {
        const a = r.availabilityStartTime;
        const reqMs = a instanceof Date ? a.getTime() : (typeof a === 'number' ? a : NaN);
        if (!isFinite(reqMs) || !isFinite(r.duration)) return this.epoch;
        const astMs = reqMs - (r.startTime + r.duration) * 1000;
        const tolMs = SegmentAudioFeed._runTolMs(this._sf, null);
        let best = /** @type {{ d: number, epoch: number }|null} */ (null);
        for (let i = 0; i < this._astRuns.length; i++) {
            const d = Math.abs(this._astRuns[i].astMs - astMs);
            if (d < tolMs && (!best || d < best.d)) best = { d: d, epoch: this._astRuns[i].epoch };
        }
        return best ? best.epoch : this.epoch;
    }

    // Every byte compared. Inits were compared by every 16th byte and the
    // last 16, which took an init that differs elsewhere (another creation
    // time in mvhd) for the same one, and a restart on the Chromium route
    // for none (tests/player-audio, chromium-live-restart).
    _sameBytes(a, b) {
        if (a === b) return true;
        if (!a || !b || a.byteLength !== b.byteLength) return false;
        for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
        return true;
    }


    // ---- WebM parsing (trim inputs only; never used for placement) ---------

    _parseTimecodeScale(bytes) {
        // Info > TimecodeScale (0x2AD7B1), default 1000000 ns per tick
        for (let i = 0; i < bytes.length - 4; i++) {
            if (bytes[i] === 0x2A && bytes[i + 1] === 0xD7 && bytes[i + 2] === 0xB1) {
                const size = bytes[i + 3] & 0x7F; // short vint sizes only
                if ((bytes[i + 3] & 0x80) && size >= 1 && size <= 4) {
                    let v = 0;
                    for (let j = 0; j < size; j++) v = v * 256 + bytes[i + 4 + j];
                    if (v > 0) return v;
                }
            }
        }
        return 1000000;
    }

    _clusterTimestampS(bytes, timecodeScale) {
        // first Cluster (0x1F43B675) > Timestamp (0xE7), big-endian uint
        for (let i = 0; i < bytes.length - 8; i++) {
            if (bytes[i] === 0x1F && bytes[i + 1] === 0x43 && bytes[i + 2] === 0xB6 && bytes[i + 3] === 0x75) {
                // skip the cluster size vint: its length is the position of the
                // first set bit in the leading byte
                const first = bytes[i + 4];
                let l = 1, mask = 0x80;
                while (mask > 0 && !(first & mask)) { mask >>= 1; l++; }
                let p = i + 4 + l;
                if (bytes[p] === 0xE7) {
                    const sfirst = bytes[p + 1];
                    let sl = 1, smask = 0x80;
                    while (smask > 0 && !(sfirst & smask)) { smask >>= 1; sl++; }
                    if (sl <= 2) {
                        let size = sfirst & (0xFF >> sl);
                        for (let j = 1; j < sl; j++) size = size * 256 + bytes[p + 1 + j];
                        let v = 0;
                        for (let j = 0; j < size; j++) v = v * 256 + bytes[p + 1 + sl + j];
                        return v * timecodeScale / 1e9;
                    }
                }
                return null;
            }
        }
        return null;
    }

    // ---- decode ------------------------------------------------------------

    _key(epoch, t) { return epoch + ':' + Math.round(t * 1000); }

    // ---- segment records (see PHASES) --------------------------------------

    // The record of the segment at (epoch, t), made absent if there is none.
    _segAt(epoch, t, dur) {
        const key = this._key(epoch, t);
        let sg = this.segs.get(key);
        if (!sg) {
            sg = { key: key, epoch: epoch, t: t, dur: dur, entry: null, buf: null, phase: 'absent',
                   decodes: 0, fetches: 0, n: null, asked: false,
                   alone: false, faulted: false, waitEnded: false,
                   bad: null, tries: 0, bust: false, refetchId: 0, refetchTimer: null };
            this.segs.set(key, sg);
        }
        return sg;
    }

    // Moves a record to phase `to` if PHASES allows it, and refuses
    // otherwise (see there). Staying in a phase is no change.
    _setPhase(sg, to) {
        if (sg.phase === to) return true;
        if (PHASES[sg.phase].indexOf(to) < 0) {
            this.counters.badPhase++;
            console.error('SegmentAudioFeed: refused to move the segment at ' + sg.t.toFixed(3)
                + ' s from ' + sg.phase + ' to ' + to);
            return false;
        }
        sg.phase = to;
        this._checkRecord(sg);
        return true;
    }

    // What is wrong with a record, or null: each phase's requirements of the
    // record's other fields (see PHASES).
    _recordFault(sg) {
        const ph = sg.phase;
        if (!sg.entry !== (ph === 'absent')) return ph + (sg.entry ? ' with' : ' without') + ' bytes in hand';
        if (sg.entry && sg.entry.seg !== sg) return 'bytes in hand that belong to another record';
        if (ph === 'done' && !sg.buf) return 'done without decoded sound';
        if (ph === 'refetch' && (!sg.bad || sg.tries < 1)) return 'refetch without failed bytes or a download counted';
        if (ph !== 'refetch' && sg.refetchTimer) return 'a download again timed in phase ' + ph;
        if (ph === 'absent' && (sg.alone || sg.faulted || sg.waitEnded || sg.bad || sg.tries || sg.bust))
            return 'absent with the state of bytes it no longer holds';
        if (sg.decodes < 0 || sg.fetches < 0) return 'a negative count of decodes or downloads';
        return null;
    }

    _recordBreach(what) {
        if (this.counters.badRecord++ < 5) console.error('SegmentAudioFeed: segment record ' + what);
    }

    _checkRecord(sg) {
        const f = this._recordFault(sg);
        if (f) this._recordBreach('at ' + sg.t.toFixed(3) + ' s: ' + f);
    }

    // Every record (_recordFault), and the two things kept beside them: the
    // ring holds exactly the bytes in hand of the records, and the decode
    // slots taken (_decoding) are the records with a decode running.
    _checkRecords() {
        let held = 0, decoding = 0;
        const self = this;
        this.segs.forEach(function (sg) {
            if (sg.entry) held++;
            if (sg.decodes > 0) decoding++;
            self._checkRecord(sg);
        });
        const ringOk = held === this.ring.length && this.ring.every(function (e) {
            return e.seg && e.seg.entry === e && self.segs.get(e.seg.key) === e.seg;
        });
        if (!ringOk) this._recordBreach('ring and records disagree: ' + this.ring.length + ' entries, ' + held + ' records with bytes');
        if (decoding !== this._decoding) this._recordBreach('decode slots: ' + this._decoding + ' taken, ' + decoding + ' records decoding');
    }

    // A record that holds nothing and is asked for nothing is dropped.
    _dropIfEmpty(sg) {
        if (sg.entry || sg.buf || sg.decodes || sg.fetches || sg.asked) return;
        if (this.segs.get(sg.key) === sg) this.segs.delete(sg.key);
    }

    _decodeStarted(sg) { if (sg.decodes++ === 0) this._decoding++; }
    _decodeEnded(sg) { if (sg.decodes > 0 && --sg.decodes === 0) this._decoding--; }

    // A download of the record's bytes again that is still to come is not
    // needed: its timer is stopped and an answer to it is ignored.
    _cancelRefetch(sg) {
        if (sg.refetchTimer) { clearTimeout(sg.refetchTimer); sg.refetchTimer = null; }
        sg.refetchId++;
    }

    // True while a download of the record's bytes is on its way: a fetch
    // (_sfFetch), or a download again (_refetch) asked for.
    _downloading(sg) { return sg.fetches > 0 || sg.phase === 'refetch'; }

    _bufCount() {
        let n = 0;
        this.segs.forEach(function (sg) { if (sg.buf) n++; });
        return n;
    }

    _ensureDecoded(playhead) {
        if (this._decoding >= 2) return;
        // From the chunk that holds the playhead. One that ends before it
        // cannot be played from here on, and a chunk is warmed by its
        // predecessor's bytes, not by its decoded output: decoding the
        // predecessor of a start or seek target took a decode slot the
        // target needed (tests/player-audio,
        // bursts-seek-slow-predecessor-long-settle).
        // Nor, while no run is playing and the picture moves, one that will
        // have ended before a decode started now lands (_decodeCostS, the
        // recent time from asking to landing): a start can only bind to a
        // chunk still ahead of the playhead, so such a decode is wasted, and
        // on a device whose decoder barely outpaces playback each wasted
        // decode leaves the decoder further behind. One damaged segment near
        // the start, downloaded again, made it fall behind like that, and
        // the run that started went silent four times, 1.1 s in all
        // (tests/player-audio, damaged-once-slow-device). A running chain is
        // not affected: it waits for its next chunk, and enters one decoded
        // late where playback has got to (_startNode).
        const el = this.getElement();
        const lo = this.anchor === null && el && !el.paused && !el.seeking
            ? playhead + this._decodeCostS : playhead;
        const hi = playhead + HORIZON_S;
        // While a run plays, a chunk being downloaded again (_refetch) keeps
        // a decode slot for itself: nothing further ahead takes the second
        // one meanwhile. Otherwise its new bytes land with both slots given
        // to chunks that play after it, and on a slow device its decode
        // comes too late for its place (tests/player-audio,
        // damaged-once-slow-device-playing, decode 0.7 s: silent 160 ms and
        // 180 ms). The WASM backend's decode of the successor without the
        // failed bytes (prevUsed false) is what frees that slot early: the
        // successor no longer fails behind its predecessor and waits for a
        // decode again, so its slot falls free while the download is on its
        // way and the chunk after it takes it. Not before a run starts: the
        // start binds to whatever chunk is decoded first, and holding a slot
        // then only put the start back, by up to 4.3 s where a decode takes
        // 0.9 s.
        let slotKept = false;
        for (let i = 0; i < this.ring.length; i++) {
            const entry = this.ring[i];
            // only the run the picture shows: the playhead is a time on its timeline
            if (entry.epoch !== this.playEpoch || entry.t + entry.dur <= lo || entry.t > hi) continue;
            const sg = entry.seg;
            if (sg.phase === 'refetch') { slotKept = this.anchor !== null; continue; }
            if (slotKept && this._decoding >= 1) return;
            if (sg.decodes || sg.phase === 'failed') continue;
            const prev = sg.alone ? null : this._contiguousPrev(i);
            if (sg.buf) {
                // A chunk decoded cold because its predecessor was missing
                // (lost, damaged, or later than the cold deadline) is decoded
                // again with it once it is in hand, while the scheduler has
                // not placed the chunk yet and there is time: otherwise the
                // front a cold decode discards (_storeDecoded) is missing
                // again on every later pass over it, a loop or a seek back
                // (tests/player-audio, damaged-once-loop). The warm result
                // replaces the cold one when it lands.
                // Close to playing there is no time left for it, except
                // while a start or seek would play this chunk's front: then
                // nothing is scheduled yet and the start waits for it
                // (_coldFrontAhead, _schedule).
                const rec = sg.buf;
                if (!rec.cold || !prev || (this.nextT !== null && entry.t < this.nextT - JOIN_TOL_S)
                    || (entry.t - playhead <= this._coldDeadlineS() && !this._coldFrontAhead(rec.t, rec.discardS, playhead))) continue;
                this._decodeChunk(entry, prev);
                if (this._decoding >= 2) return;
                continue;
            }
            // NEVER DECODE COLD WHAT COULD BE DECODED WARM. The self-fetcher
            // asks for several segments at once and they land in any order;
            // a segment decoded before its predecessor arrived used to start
            // from a fresh Opus decoder in the middle of the stream, and is
            // never decoded again. A fresh decoder predicts each band's energy
            // from its initial state instead of from the frames before, so
            // after silence the first frames come out far too loud: W peaked
            // at 1.52 where the stream has 0.11, about 60 ms of low-frequency
            // thud. Heard on an iPhone Xs once in the first seconds of nearly
            // every VOD start (2026-12-09), always at a segment boundary, and
            // reproduced in node with this backend: cold 1.524, warm 0.113,
            // ffmpeg 0.113. When the predecessor is still in flight, wait for
            // it; its arrival pumps again. The wait ends when the chunk comes
            // close enough to playing that it must be decoded now to be ready
            // (_coldDeadlineS), so a predecessor that never arrives costs only
            // its own span and the front of this chunk that a cold decode
            // discards (_storeDecoded). It used to
            // end after a fixed 3 s instead, whatever the play time: a segment
            // 2 s late then made its successor decode cold although both were
            // in hand seconds before either played, and the cold one sat
            // 6.5 ms early (tests/player-audio, late-in-time).
            // Past the deadline a start or seek still does not play the cold
            // chunk's front while its predecessor may come: _schedule holds
            // the start (_coldStartWait), and the chunk is decoded again warm
            // above if the predecessor lands in time. Decoding it cold at
            // once costs a second decode only then, and has it ready when
            // the wait ends.
            if (!prev && this._predecessorPending(entry) && !sg.waitEnded) {
                const leftS = entry.t - playhead - this._coldDeadlineS();
                if (leftS > 0) { this._deadlineIn(leftS); continue; }
                if (this._startNeedsFirst(entry, playhead)) continue;
            }
            sg.waitEnded = false;
            this._decodeChunk(entry, prev);
            if (this._decoding >= 2) return;
        }
        if (this.playEpoch !== this.epoch) this._decodeOpening();
    }

    // The new run's opening (NEW_RUN_OPENING_S), decoded with a slot the
    // run the picture shows has left free, so its sound is ready when the
    // picture moves there (_sfEnsure fetches it). In order, each behind its
    // predecessor: one whose predecessor is still on its way waits for it,
    // as there is no deadline here to decode it cold for.
    _decodeOpening() {
        let t0 = Infinity;
        for (let i = 0; i < this.ring.length; i++)
            if (this.ring[i].epoch === this.epoch) { t0 = Math.min(t0, this.ring[i].t); }
        for (let i = 0; i < this.ring.length && this._decoding < 2; i++) {
            const entry = this.ring[i];
            if (entry.epoch !== this.epoch || entry.t >= t0 + NEW_RUN_OPENING_S) continue;
            const sg = entry.seg;
            if (sg.buf || sg.decodes || sg.phase !== 'due') continue;
            const prev = sg.alone ? null : this._contiguousPrev(i);
            if (!prev && !this._atStreamStart(entry) && this._predecessorPending(entry)) continue;
            this._decodeChunk(entry, prev);
        }
    }

    // previous contiguous segment in the same epoch, the one that warms the
    // Opus decoder so this segment's first samples come from a converged
    // state: the WASM backend goes on from it when it was the last segment
    // decoded, or pre-rolls on its last packets; decodeAudioData decodes it
    // whole in front of this one. Not one whose bytes have failed to decode
    // (given up for them, or waiting to be downloaded again): they would
    // fail this decode too. One given up because the decoder itself failed
    // on it has good bytes and warms this one as well as any: a probe after
    // a decoder fault (_probeDecode) otherwise decoded its chunk cold and
    // lost the chunk's front (tests/player-audio, decoder-broken-long).
    _contiguousPrev(ringIndex) {
        const entry = this.ring[ringIndex];
        for (let i = ringIndex - 1; i >= 0; i--) {
            const c = this.ring[i];
            if (c.epoch !== entry.epoch) continue;
            if (!this._adjacent(c, entry)) return null;
            return this._bytesFailed(c.seg) ? null : c;
        }
        return null;
    }

    // True while a chunk's bytes have failed to decode: given up for them
    // (_refetch, _markBad), or waiting to be downloaded again.
    _bytesFailed(sg) {
        return sg.phase === 'refetch' || (!!sg.bad && sg.phase === 'failed');
    }

    // How close to playing a chunk may come before it stops waiting for its
    // predecessor and is decoded cold (see COLD_DEADLINE_S).
    _coldDeadlineS() {
        return COLD_DEADLINE_S + 2 * this._decodeCostS;
    }

    // True when no run is under way and a start would begin inside this
    // chunk's predecessor, which is on its way: the start cannot come
    // before that lands (_schedule counts the fetches on their way), so this
    // chunk loses nothing by waiting for it and is then decoded warm. After
    // a hand-back the chunk a probe decoded lies about a second past the
    // playhead, and its predecessor, the one the start plays first, is
    // asked for only once the feed runs again; decoded cold at once, past
    // the cold deadline, it played its cold front, 50 ms of silence
    // (tests/player-audio, decoder-broken-long). Only the start's own
    // chunk: a wait for any later one keeps a slow device from decoding
    // ahead while the start is held back for other reasons
    // (tests/player-audio, slow-decode-late, 2.2 s later).
    _startNeedsFirst(entry, playhead) {
        if (this.anchor !== null) return false;
        const startT = this._startsFrom(playhead);
        for (const p of this.segs.values())
            if (this._downloading(p) && p.epoch === entry.epoch && (p.pk || '') === (entry.pk || '')
                && Math.abs((p.t + p.dur) - entry.t) < JOIN_TOL_S)
                return p.t <= startT && startT < entry.t;
        return false;
    }

    // True while a fetch of the chunk before this one is on its way. A fetch
    // has no bytes to read yet, so it is placed by its manifest times.
    _predecessorPending(entry) {
        for (const p of this.segs.values())
            if (this._downloading(p) && p.epoch === entry.epoch && (p.pk || '') === (entry.pk || '')
                && Math.abs((p.t + p.dur) - entry.t) < JOIN_TOL_S) return true;
        return false;
    }

    // True when chunk b follows chunk a in the stream with nothing between
    // them. From their containers where both can be read, as the WASM
    // backend reads them (tfdt, then each sample's duration; _timingOf):
    // a's last sample ends exactly where b's first starts. The two packagers
    // this stack uses write them so (measured 2026-12-11 on every segment of
    // the test fixtures, from ffmpeg, and of the VOD clips "directions" and
    // "colortones", from Shaka Packager). Otherwise (a WebM stream, bytes
    // that do not parse, no init yet) from their media times, within
    // JOIN_TOL_S.
    _adjacent(a, b) {
        if (a.epoch !== b.epoch || (a.pk || '') !== (b.pk || '')) return false;
        const ta = this._timingOf(a), tb = this._timingOf(b);
        if (ta && tb && ta.end !== null && tb.t0 !== null) return ta.end === tb.t0;
        return Math.abs((a.t + a.dur) - b.t) < JOIN_TOL_S;
    }

    // What a chunk's container says about its timing (segmentTiming in
    // WasmOpusBackend.js: { t0, end, smp }), or null where it cannot be read.
    // Read once per entry, and only once its init is in hand.
    _timingOf(entry) {
        if (entry.timing !== undefined) return entry.timing;
        const info = this._initInfo(this._initFor(entry.epoch, entry.pk));
        if (!info) return null;
        try { entry.timing = segmentTiming(entry.bytes, info.trexDuration); }
        catch (e) { entry.timing = null; }
        return entry.timing;
    }

    // parseInit of an init segment (WasmOpusBackend.js), or null for one it
    // cannot read (a WebM stream's, or damaged). Read once per init.
    _initInfo(init) {
        if (!init) return null;
        if (init.info === undefined) {
            const b = init.bytes;
            try { init.info = parseInit(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }
            catch (e) { init.info = null; }
        }
        return init.info;
    }

    // The most a decoder trims from the front of what it is given, in
    // samples at rate sr: the stream's pre-skip, which RFC 7845 section 4.2
    // says "SHOULD be skipped (decoded but discarded) at the beginning of the
    // stream", read from the init (dOps) or, larger where it is, from the
    // edit list's first media_time (the WASM backend trims by that one;
    // WasmOpusBackend.js, presentWindow). decodeAudioData is a whole-file
    // decode and may trim it from any file it is given. One longest Opus
    // packet where the init cannot be read.
    _preSkipSmp(epoch, sr, pk) {
        const info = this._initInfo(this._initFor(epoch, pk));
        if (!info) return Math.ceil(MAX_OPUS_PACKET_SMP * sr / 48000);
        const edit = info.edit ? Math.ceil(info.edit.mediaTime * 48000 / info.timescale) : 0;
        return Math.ceil(Math.max(info.dops.preSkip, edit) * sr / 48000);
    }

    // The most a whole-file decode (decodeAudioData) may trim from the
    // front of what it is given, in samples at rate sr: the dOps pre-skip
    // and the edit list's first media_time together. Encapsulation of Opus
    // in ISOBMFF (v0.6.8) 4.4 has the edit list remove the priming samples
    // and calls the pre-skip "informative only" then (WasmOpusBackend.js,
    // presentWindow), so a decoder should apply one of them; one that
    // applies both trims twice the pre-skip (624 samples here, where
    // ffmpeg writes both). Chrome 157 trims exactly the pre-skip (measured
    // in the review of weak point 5, 2026-12-11: every lone and pair
    // decode one sample over the floor, at every context rate from 8 to
    // 96 kHz). Counting only that made the floor exact to one sample, and
    // a platform that trimmed a little more would have had every pair
    // refused and every chunk decoded alone, cold, its front silenced,
    // with nothing to say why. A pair short by less than this is placed
    // up to this much off (6.5 ms here); damage that ends a decode early
    // costs at least one whole packet, 960 samples in this stack's 20 ms
    // frames, and is still refused.
    _frontTrimMostSmp(epoch, sr, pk) {
        const info = this._initInfo(this._initFor(epoch, pk));
        if (!info) return Math.ceil(MAX_OPUS_PACKET_SMP * sr / 48000);
        const edit = info.edit ? Math.ceil(info.edit.mediaTime * 48000 / info.timescale) : 0;
        return Math.ceil((info.dops.preSkip + edit) * sr / 48000);
    }

    // The fewest samples, at rate sr, that a whole-file decode of these
    // chunks in order (decodeAudioData) returns when it has decoded them all:
    // what their packets decode to (from the containers, _timingOf), less
    // the most a decoder trims at the front (_frontTrimMostSmp), and for the
    // stream's last chunk less the padding its last sample's duration cuts
    // off (Encapsulation of Opus in ISOBMFF 4.3.4, see keepRange in
    // WasmOpusBackend.js), and one sample for the rate conversion. Where a
    // container cannot be read (a WebM stream), from the manifest's
    // durations less one longest Opus packet (MAX_OPUS_PACKET_SMP), which
    // covers this stack's pre-skip (312 samples) and the end padding.
    _fewestDecodedSmp(chunks, sr) {
        const info = this._initInfo(this._initFor(chunks[0].epoch, chunks[0].pk));
        let smp = /** @type {number|null} */ (0);
        for (let i = 0; i < chunks.length && smp !== null; i++) {
            const tm = info ? this._timingOf(chunks[i]) : null;
            if (!tm) { smp = null; break; }
            let n = tm.smp;
            if (chunks[i].last && tm.end !== null)
                n = Math.min(n, Math.round((tm.end - tm.t0) * 48000 / info.timescale));
            smp += n;
        }
        if (smp !== null) return Math.floor(smp * sr / 48000) - this._frontTrimMostSmp(chunks[0].epoch, sr, chunks[0].pk) - 1;
        let s = 0;
        chunks.forEach(function (c) { s += c.dur; });
        return Math.floor(s * sr) - Math.ceil(MAX_OPUS_PACKET_SMP * sr / 48000);
    }

    // True while a run is starting (no anchor: a start, a seek, a rejoin) and
    // the start would play some of the first frontS seconds of the chunk at
    // chunkT, the front its cold decode discarded (a decoded chunk's
    // discardS), within COLD_DEADLINE_S of starting. The start plays
    // from the media time _startsFrom gives (_schedule). Where the front lies wholly before that point it is never
    // played and costs nothing. A chunk further on is reached by the running
    // chain, which has its own deadlines for a warm decode (_ensureDecoded,
    // and COLD_DEADLINE_S in _schedule); counting it here held every chunk
    // ahead of a start that a slow device had not made yet, and delayed
    // that start by 2.2 s (tests/player-audio, slow-decode-late).
    _coldFrontAhead(chunkT, frontS, playhead) {
        const startT = this._startsFrom(playhead);
        return this.anchor === null && chunkT + frontS > startT && chunkT < startT + COLD_DEADLINE_S;
    }

    // One pump after ms, between the timer's pumps. Only the earliest
    // requested is kept.
    _wakeIn(ms) {
        const at = performance.now() + Math.max(0, ms);
        if (this._wakeTimer && this._wakeAt <= at) return;
        if (this._wakeTimer) clearTimeout(this._wakeTimer);
        this._wakeAt = at;
        const self = this;
        this._wakeTimer = setTimeout(function () {
            self._wakeTimer = null;
            if (!self.destroyed) self._pump();
        }, Math.max(0, ms) + 1);
    }

    // One decode of a chunk, behind prev when given, on whichever route this
    // feed has. Resolves to { buffer, silencedSmp, prevUsed } (see the WASM
    // backend's CONTRACT; prevUsed is undefined on the decodeAudioData
    // route), rejects with the decoder's error. Every call is bounded.
    _decodeCall(entry, prev, init) {
        const self = this;
        let decoded;
        if (this.decodeBackend) {
            // The WASM backend keeps one decoder across segments decoded in
            // order and pre-rolls after a discontinuity (see its CONTRACT):
            // what comes back is this chunk's samples behind a short head of
            // the predecessor's tail, and how many of its first samples were
            // pre-roll and are silence.
            decoded = this.decodeBackend.decode(this.ctx, init.bytes,
                                                prev ? prev.bytes : null, entry.bytes,
                                                { last: entry.last });
        } else {
            // decodeAudioData keeps no decoder state between calls and takes
            // only a whole file, so the predecessor that warms the decoder is
            // decoded with this chunk in one file, all of it: a shorter
            // pre-roll would need the segment re-muxed, or a stateful
            // decoder (WebCodecs AudioDecoder).
            const parts = prev ? [init.bytes, prev.bytes, entry.bytes] : [init.bytes, entry.bytes];
            let len = 0; parts.forEach(function (p) { len += p.byteLength; });
            const buf = new Uint8Array(len);
            let o = 0; parts.forEach(function (p) { buf.set(p, o); o += p.byteLength; });
            // Bounded (NATIVE_DECODE_TIMEOUT_MS). A timeout is the
            // decoder's fault, not the bytes' (it is no EncodingError), so
            // the catch in _decodeChunk decodes the chunk once more and then
            // gives it up. A late answer from the abandoned call is ignored.
            let timer = /** @type {number|null} */ (null);
            const bounded = Promise.race([
                this.ctx.decodeAudioData(buf.buffer),
                new Promise(function (_, rej) {
                    timer = setTimeout(function () {
                        rej(new Error('decodeAudioData timed out after ' + NATIVE_DECODE_TIMEOUT_MS + 'ms'));
                    }, NATIVE_DECODE_TIMEOUT_MS);
                }),
            ]).finally(function () { if (timer) clearTimeout(timer); });
            decoded = bounded.then(function (ab) {
                // A pair decode must cover both halves. decodeAudioData can
                // read the predecessor and stop at a damaged second half
                // without failing, and tail-anchoring that output would
                // replay the predecessor in this chunk's slot. Checked
                // against the samples the containers say the pair holds
                // (_fewestDecodedSmp). Before, up to half of the chunk could
                // be missing and pass, and that much of the predecessor was
                // played in its place (tests/player-audio,
                // chromium-pair-stops-short). (The WASM backend counts every
                // packet's samples itself and throws.) A refusal by less than
                // one longest Opus packet is more likely a platform that
                // trims more than the floor allows than damage, and would
                // repeat on every pair, each chunk then decoded cold: the
                // first is logged with its numbers, so that shows.
                const fewest = prev && ab ? self._fewestDecodedSmp([prev, entry], ab.sampleRate || self.ctx.sampleRate) : 0;
                if (prev && ab && ab.length < fewest) {
                    if (!self._nearShortLogged && fewest - ab.length < MAX_OPUS_PACKET_SMP * (ab.sampleRate || self.ctx.sampleRate) / 48000) {
                        self._nearShortLogged = true;
                        console.warn('SegmentAudioFeed: a pair decode at ' + entry.t.toFixed(3) + ' s returned ' + ab.length
                            + ' samples, ' + (fewest - ab.length) + ' fewer than the ' + fewest
                            + ' its containers allow; refused, and its chunk is decoded alone');
                    }
                    throw new Error('pair decode stopped short (' + ab.length + ' samples)');
                }
                // A lone segment in the middle of the stream is decoded by a
                // fresh decoder, as the WASM backend's cold decode is, and
                // its front is discarded the same way (_storeDecoded
                // silences it). Counted in output samples: a platform that
                // trims a pre-skip at the start of the file has decoded that
                // much more before the first of them, so no less is
                // discarded.
                const sr = (ab && ab.sampleRate) || self.ctx.sampleRate;
                const discard = !prev && !self._atStreamStart(entry) ? Math.round(COLD_DISCARD_SMP * sr / 48000) : 0;
                return { buffer: ab, silencedSmp: discard };
            });
        }
        return decoded;
    }

    _decodeChunk(entry, prev) {
        const init = this._initFor(entry.epoch, entry.pk);
        if (!init) return;
        const key = this._key(entry.epoch, entry.t);
        const sg = entry.seg;
        this._decodeStarted(sg);
        const self = this;
        const startedAt = performance.now();
        this._decodeCall(entry, prev, init).then(function (r) {
            self._decodeEnded(sg);
            if (self.destroyed) return;
            // One that lands while the breaker is open is kept for when the
            // feed runs again. It does not close the breaker: only a probe
            // does, at the probes' pace.
            // the time a decode took, queueing behind another included,
            // which is what the cold deadline has to allow for
            self._decodeCostS += 0.3 * ((performance.now() - startedAt) / 1000 - self._decodeCostS);
            // a decoder that decodes is not broken, whatever failed before
            self.strikes = [];
            // and these bytes are good: a later failure of new bytes for
            // this chunk gets the whole budget of downloads again
            if (sg.phase !== 'refetch' && sg.entry === entry) sg.tries = 0;
            // a run the picture has left (_showNewestEpoch)
            if (entry.epoch < self.playEpoch) { self._dropIfEmpty(sg); return; }
            self.counters.decodes++;
            // The WASM backend decodes without a predecessor whose bytes have
            // already failed there (prevUsed false): a cold decode, stored as
            // one. It is decoded warm again only with new bytes for the
            // predecessor: if they have arrived meanwhile (downloaded again,
            // _refetch), at once (_ensureDecoded); if not, once they do
            // (_onFrag clears alone then).
            const used = prev && !(r && r.prevUsed === false) ? prev : null;
            if (prev && !used && prev.seg.entry === prev) sg.alone = true;
            self._storeDecoded(entry, used, init, r.buffer, key, r.silencedSmp || 0);
            self._pump();
        }).catch(function (err) {
            self._decodeEnded(sg);
            if (self.destroyed) return;
            if (entry.epoch < self.playEpoch) { self._dropIfEmpty(sg); return; }
            self.counters.decodeFails++;
            // the first few reasons, not every retry: a decode failure's cause
            // is the whole diagnosis and was invisible here until 2026-08-25
            if (self.counters.decodeFails <= 3)
                console.warn('SegmentAudioFeed: decode failed:', (err && (err.message || err.name)) || err);
            // The WASM backend says when the chunk's own bytes failed
            // (err.damaged without err.predecessor), whatever was in front
            // of them: those bytes are downloaded again (_refetch below),
            // never decoded again.
            const ownBytes = !!(self.decodeBackend && err && err.damaged && !err.predecessor);
            // A decode that was on its way when the sound was handed over:
            // nothing more is done for it (no download, no strike), but
            // bytes of its own that failed are remembered, so that neither a
            // probe nor the feed once back decodes them again.
            if (self.degraded) {
                const own = self.decodeBackend ? ownBytes : !prev && !!(err && err.name === 'EncodingError');
                if (own && sg.entry === entry) self._markBad(entry, sg);
                return;
            }
            // An init segment the WASM backend cannot read (err.init): no
            // chunk decodes with it, and downloading the chunk again does
            // not change that, so the chunk is given up at once; the strikes
            // hand the sound over to the element. Unless the epoch's init
            // has been replaced meanwhile: then the chunk is decoded with
            // the new one. (WasmOpusBackend.js CONTRACT says why the init is
            // not downloaded again.)
            if (self.decodeBackend && err && err.init) {
                self._badInit = init.bytes;   // and no probe decodes with these bytes (_probeDecode)
                if (self._initFor(entry.epoch, entry.pk) !== init) self._pump(); else self._giveUp(sg);
                return;
            }
            // Bytes that have since been replaced (downloaded again by
            // _refetch while this decode waited its turn): the chunk's own,
            // and the failure was theirs, so the chunk gets a decode with the
            // bytes there are now. Or the predecessor's in front of it, when
            // the failure may have been the predecessor's (a decodeAudioData
            // pair, which does not say which half it could not read, or
            // err.predecessor): taken as the predecessor's failure, it would
            // send the chunk cold although the predecessor has come good, and
            // lose its front (_storeDecoded). Not when the chunk's own bytes
            // failed: decoded again behind the new predecessor, they failed
            // a second time (two adjacent segments damaged once, review of
            // weak point 3; tests/player-audio, two-damaged-once-adjacent).
            if (sg.entry !== entry || (!ownBytes && prev && prev.seg.entry !== prev)) { self._pump(); return; }
            // A DAMAGED SEGMENT COSTS ITS OWN SPAN AND NOTHING ELSE. What
            // happens next depends on what failed.
            // The predecessor, when it may be what failed: the chunk is
            // decoded once more alone; if that works, the predecessor was the
            // bad one. decodeAudioData cannot say which half of a pair it
            // could not read (and a result that stops short is rejected
            // above), so there that is every failure of a pair; the WASM
            // backend marks bytes it cannot decode (err.damaged) and those
            // of the predecessor (err.predecessor, after a discontinuity it
            // pre-rolls on the predecessor's last packets). A chunk is not
            // decoded cold while its predecessor's bytes are good, since a
            // cold decode loses its front (_storeDecoded).
            if (prev && (!self.decodeBackend || (err && err.predecessor))) {
                sg.alone = true; self._pump(); return;
            }
            // The chunk's own bytes: decoding them again gives the same
            // result, so they are downloaded again (_refetch). The WASM
            // backend says so with err.damaged. decodeAudioData rejects with
            // an EncodingError exactly when it cannot decode the data (Web
            // Audio API, decodeAudioData(): "If can decode is false, ...
            // Let error be a DOMException whose name is EncodingError");
            // its other rejections (a document no longer fully active, a
            // detached buffer) are not about the bytes.
            const bytesBad = self.decodeBackend ? ownBytes
                : !!(err && err.name === 'EncodingError');
            if (bytesBad) { self._refetch(entry, sg); return; }
            // The decoder itself (it would not load, build or reset in time,
            // or a decode did not finish): the bytes may be good, so they are
            // decoded once more, with the predecessor still in front.
            if (!sg.faulted) { sg.faulted = true; self._pump(); return; }
            self._giveUp(sg);
            // The next step (the decode alone, the download, the retry, or a
            // start that was waiting for this chunk) is taken at once, not on
            // the next timer pump: three attempts half a second apart cost a
            // seek back over a damaged segment its whole first chunk
            // (tests/player-audio, chromium-damaged-seek-back).
        });
    }

    // The ring entry for a chunk key, or null.
    _entryFor(key) {
        const sg = this.segs.get(key);
        return sg ? sg.entry : null;
    }

    // GIVE A CHUNK UP: a hole the junction steps over, and never decoded
    // again until new bytes for it arrive (_onFrag clears it then). It used
    // to be re-decoded on every pump, and the failures of it and of its
    // successor's pair decodes added up to the three strikes that turn the
    // whole feed off: one damaged segment silenced the rest of the session
    // (tests/player-audio, damaged-segment). It counts one strike, unless the
    // restart guard drops it (_strike); either way the chunk stays given up,
    // since a decoder that is really broken fails the chunks after it too,
    // and those earn the strikes once the guard is over. Before, a chunk
    // whose strike the guard dropped was decoded again on the next pump, and
    // so on every pump for the guard's 10 s: about 25 failed decodes of one
    // damaged segment in the review's trace (tests/player-audio,
    // restart-guard-damaged).
    // A chunk whose bytes have left the ring meanwhile has nothing left to
    // give up, but its strike counts.
    _giveUp(sg) {
        this._cancelRefetch(sg);
        if (sg.entry) this._setPhase(sg, 'failed');
        this._strike();
        this._pump();
    }

    // Whether a response came out of a shared cache's store rather than from
    // the origin. RFC 9111 section 4: "When a stored response is used to
    // satisfy a request without validation, a cache MUST generate an Age
    // header field"; section 5.1: "The presence of an Age header field
    // implies that the response was not generated or validated by the origin
    // server for this request." The converse does not hold ("lack of an Age
    // header field does not imply the origin was contacted"), so this is
    // evidence one way only. Age is not a CORS-safelisted response header: a
    // cross-origin response shows it only if the server exposes it, and
    // reads as not from a cache otherwise.
    static _fromCache(resp) {
        try { return !!(resp && resp.headers && resp.headers.get('age') !== null); }
        catch (e) { return false; }
    }

    // DOWNLOAD A CHUNK AGAIN WHOSE BYTES COULD NOT BE DECODED. A decoder
    // given the same bytes fails the same way, so the chunk is not decoded
    // again until new bytes arrive (_ensureDecoded skips it while this is
    // pending, and _onFrag drops a copy identical to the failed one). The
    // chunk is in phase refetch meanwhile, so the junction waits for it while
    // there is time, as for any fetch (_fetchPendingAt), and the chunk after
    // it waits for it, to be decoded warm, until its own cold deadline
    // (_predecessorPending; _contiguousPrev does not offer bytes that
    // failed). At most REFETCH_MAX downloads per chunk, spaced by
    // REFETCH_BACKOFF_MS doubling; then, or with no URL to ask, or once the
    // chunk is behind the playhead, it is given up.
    //
    // WHICH URL. The feed asks with cache mode "no-store", so the browser's
    // own cache is not used (Fetch standard, cache mode "no-store": "Fetch
    // behaves as if there is no HTTP cache at all"), and that mode also adds
    // `Cache-Control: no-cache` and `Pragma: no-cache` to the request, by
    // which the client "prefers a stored response not be used to satisfy the
    // request without successful validation on the origin server" (RFC 9111
    // section 5.2.1.4). A preference: a CDN may be configured to ignore it,
    // and a validation that finds the origin's copy unchanged lets the cache
    // serve the copy it stored. So when the damaged response came out of a
    // shared cache (_fromCache), the download goes past it with a query
    // parameter of its own: the cache key is "at a minimum, the request
    // method and target URI" (RFC 9111 section 2), so the cache cannot match
    // the stored copy and asks the origin. Only then: every such request
    // costs the origin a download that no other viewer can share, and leaves
    // an entry in the cache that nobody will ask for again. A response that
    // did not come out of a cache is asked for again at the same URL.
    // Bytes of a chunk that cannot be decoded, kept as given up without a
    // download again and without a strike: _onFrag drops the same bytes
    // when they come again, and new bytes clear it.
    _markBad(entry, sg) {
        this._cancelRefetch(sg);
        if (this._setPhase(sg, 'failed')) sg.bad = entry.bytes;
    }

    _refetch(entry, sg) {
        // a chunk given up meanwhile stays given up (PHASES has no way from
        // failed to refetch), and one whose bytes have left the ring has
        // nothing to download again
        if (sg.phase === 'failed' || sg.phase === 'absent' || sg.entry !== entry) return;
        sg.bad = entry.bytes;
        if (entry.fromCache) sg.bust = true;
        const el = this.getElement();
        const behind = el && entry.t + entry.dur <= this._masterTime(el);
        if (!entry.url || sg.tries >= REFETCH_MAX || behind) { this._giveUp(sg); return; }
        sg.tries++;
        this._cancelRefetch(sg);
        if (!this._setPhase(sg, 'refetch')) return;
        const id = sg.refetchId;
        const self = this;
        const delay = sg.tries === 1 ? 0 : REFETCH_BACKOFF_MS * Math.pow(2, sg.tries - 2);
        sg.refetchTimer = setTimeout(function () {
            sg.refetchTimer = null;
            if (!self._refetchCurrent(sg, id)) return;
            if (self._overwrittenByNewRun(entry)) { self._markBad(entry, sg); self._pump(); return; }
            let url = entry.url;
            if (sg.bust) url += (url.indexOf('?') < 0 ? '?' : '&') + 'refetch='
                + Math.round(performance.now()).toString(36) + '-' + sg.tries;
            let fromCache = false;
            fetch(url, { cache: 'no-store' }).then(function (resp) {
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                fromCache = SegmentAudioFeed._fromCache(resp);
                return resp.arrayBuffer();
            }).then(function (ab) {
                self._onRefetched(entry, sg, id, new Uint8Array(ab), fromCache, null);
            }, function (e) {
                self._onRefetched(entry, sg, id, null, false, e);
            });
        }, delay);
        this._pump();
    }

    // False once the download again numbered id has been superseded: the
    // chunk given up, pruned, new bytes from elsewhere, another download
    // asked for, or the feed torn down.
    _refetchCurrent(sg, id) {
        return !this.destroyed && this.segs.get(sg.key) === sg && sg.phase === 'refetch' && sg.refetchId === id;
    }

    _onRefetched(entry, sg, id, bytes, fromCache, err) {
        if (!this._refetchCurrent(sg, id)) return;
        // A run the picture still plays, though a newer one has been read
        // since (the old run's playout), keeps its downloads again: a
        // damaged segment of the playout is repaired as any other. Not
        // once the picture has left that run, and not when the new run may
        // have written its own segment under that name while this one was
        // on its way (_overwrittenByNewRun): these bytes may be the new
        // run's, and the chunk is given up.
        if (entry.epoch < this.playEpoch) { this._markBad(entry, sg); return; }
        if (this._overwrittenByNewRun(entry)) { this._markBad(entry, sg); this._pump(); return; }
        // The sound was handed over meanwhile: new bytes are taken (a probe
        // may decode them), and the chunk stays given up otherwise, without
        // a strike or a download again, so a probe does not decode the bytes
        // that failed.
        if (this.degraded) {
            if (!err && bytes && !this._sameBytes(sg.bad, bytes))
                this._onFrag({ request: { mediaType: 'audio', type: 'MediaSegment', selfFetched: true,
                                          representationId: '0', startTime: entry.t, duration: entry.dur,
                                          mediaStartTime: entry.mst,
                                          epoch: entry.epoch, period: entry.pk, pStart: entry.pStart,
                                          last: entry.last, url: entry.url, fromCache: fromCache },
                               response: bytes.buffer });
            else this._setPhase(sg, 'failed');
            return;
        }
        if (err) {
            console.warn('SegmentAudioFeed: download of a damaged segment again failed: '
                + ((err && err.message) || err));
            this._refetch(entry, sg);
            return;
        }
        if (this._sameBytes(sg.bad, bytes)) {
            // The same bytes: decoding them would fail the same way. A copy
            // out of a cache may be the cache's alone, so the next download
            // goes past it; a copy from the origin, or one that came past the
            // cache already, is what the origin serves, and asking again
            // would bring it once more.
            if (fromCache && !sg.bust) { sg.bust = true; this._refetch(entry, sg); return; }
            this._giveUp(sg);
            return;
        }
        this._onFrag({ request: { mediaType: 'audio', type: 'MediaSegment', selfFetched: true,
                                  representationId: '0', startTime: entry.t, duration: entry.dur,
                                  mediaStartTime: entry.mst,
                                  epoch: entry.epoch, period: entry.pk, pStart: entry.pStart,
                                          last: entry.last, url: entry.url, fromCache: fromCache },
                       response: bytes.buffer });
    }

    // Whether the origin may now serve a newer run's segment under the name
    // of this older run's one. Earshot's encoders all write into one
    // directory under the same names, numbered from 1 on the same 2 s grid,
    // so the old run's segment at t stays on the origin only until the new
    // run writes its own at t. As _sfEnsureOldRun reckons it: anything up to
    // what the newest run's snapshot lists, and two segments past that, which
    // it may have written before the next read. Without a snapshot of the
    // newest run it cannot be told, and the name is taken as overwritten.
    _overwrittenByNewRun(entry) {
        if (entry.epoch >= this.epoch) return false;
        const sf = this._sf;
        if (!sf || sf.epoch !== this.epoch || !sf.segs) return true;
        const last = sf.segs.length ? sf.segs[sf.segs.length - 1] : null;
        const listedEnd = last ? last.t + last.d : 0;
        return entry.t < listedEnd + 2 * (sf.segDur || entry.dur);
    }

    // The init that decodes a run's chunks of one Period (pk: the Period's
    // key, '' where none is known; see _periodOf). Each Period of a show
    // has an init of its own, which may differ in more than its bytes (a
    // run of another channel count), so a chunk is never decoded with
    // another Period's.
    /** @returns {InitRecord|null} */
    _initFor(epoch, pk) {
        const want = pk || '';
        let found = /** @type {InitRecord|null} */ (null);
        this.inits.forEach(function (v) { if (v.epoch === epoch && (v.pk || '') === want) found = v; });
        if (found) return found;
        // fall back to the newest init of the Period: dash.js may not
        // refetch the init after an encoder restart when the URL is unchanged
        this.inits.forEach(function (v) { if ((v.pk || '') === want && (!found || v.epoch > found.epoch)) found = v; });
        return found;
    }

    // The key an init is kept under: its run, its representation and its
    // Period.
    _initKey(epoch, rep, pk) { return epoch + ':' + rep + (pk ? ':' + pk : ''); }

    // Which Period a segment request belongs to: { pk, start }. A
    // self-fetched one says so (_sfFetch); dash.js's carries it in its
    // mediaInfo (FragmentRequest.mediaInfo.streamInfo: the Period's id and
    // start). pk '' and start null where neither does.
    static _periodOf(r) {
        if (r.period != null) return { pk: String(r.period), start: typeof r.pStart === 'number' ? r.pStart : null };
        const si = r.mediaInfo && r.mediaInfo.streamInfo;
        if (!si || si.id == null) return { pk: '', start: null };
        return { pk: String(si.id), start: typeof si.start === 'number' && isFinite(si.start) ? si.start : null };
    }

    // The media time, in seconds, at which the manifest starts a segment the
    // feed fetches itself, as dash.js gives it for its own requests
    // (FragmentRequest.mediaStartTime): its presentation time t less its
    // Period's start, plus the Period's presentationTimeOffset (ISO/IEC
    // 23009-1 7.2.1). Null where the Period is not known.
    static _mediaStart(t, per) {
        if (!per || typeof per.start !== 'number' || !isFinite(per.start)) return null;
        return t - per.start + (typeof per.pto === 'number' && isFinite(per.pto) ? per.pto : 0);
    }

    // True for a chunk that starts its bitstream: the start of the
    // presentation, or the first chunk of a Period (each Period of a show
    // is one encoder run, which started cold there too). A cold decode of
    // it is exact, and nothing of its front is silenced.
    _atStreamStart(entry) {
        if (entry.t < JOIN_TOL_S) return true;
        return entry.pStart != null && entry.pk !== '' && entry.t - entry.pStart < JOIN_TOL_S;
    }

    // WHERE A SEGMENT'S OWN CONTAINER PUTS IT: { t, dur } in presentation
    // seconds, or null to place it by the manifest. Its first sample's decode
    // time (tfdt) and the decode time just past its last (segmentTiming),
    // made presentation times by the init's edit list (the empty edits delay
    // the track, the first media edit's media_time is where presentation
    // starts; the part of a segment before that start is trimmed by the
    // decoder, so a segment that holds it starts there), and moved onto the
    // manifest's timeline by the difference between the segment's media time
    // there (mst, dash.js's mediaStartTime) and its presentation time (t).
    // ISO/IEC 23009-1 7.2.1: with a SegmentTimeline the MPD start time "shall
    // provide exactly the Media Presentation time", with @duration it
    // "should provide an approximation", off by at most half a segment. The
    // @duration grid starts every segment on the nominal mark, and a
    // packager that trims the Opus pre-skip with an edit list (ffmpeg, GPAC)
    // starts the media 312 samples earlier: placed by the grid, the sound
    // came 6.5 ms after the picture, whose frames MSE places by their own
    // container times (tests/player-audio, duration-container-time). Every
    // SegmentTimeline of the stack's packagers (ffmpeg live and VOD, Shaka
    // Packager, GPAC, with and without empty edits) agrees with its
    // containers to the sample (measured 2026-12-23 on 210 manifests), so
    // there this changes nothing. A difference beyond half the segment is
    // not the manifest's approximation but a manifest of other media (a
    // segment overwritten under the same name), and the manifest is kept.
    _containerPlace(entry) {
        if (entry.mst === null || entry.mst === undefined) return null;
        const info = this._initInfo(this._initFor(entry.epoch, entry.pk));
        const tm = info ? this._timingOf(entry) : null;
        if (!tm || tm.t0 === null || tm.end === null || !(info.timescale > 0)) return null;
        const ts = info.timescale;
        const mt = info.edit ? info.edit.mediaTime : 0;
        const empty = info.emptyTicks || 0;
        const start = (Math.max(tm.t0, mt) - mt + empty) / ts;
        const end = (tm.end - mt + empty) / ts;
        if (!(end > start)) return null;
        const shift = start - entry.mst;
        if (!(Math.abs(shift) <= entry.dur / 2)) {
            if (this.counters.containerFar++ === 0)
                console.warn('SegmentAudioFeed: the segment at ' + entry.t.toFixed(3) + ' s starts '
                    + (shift * 1000).toFixed(1) + ' ms from where the manifest puts it, more than half its'
                    + ' duration; placed by the manifest');
            return null;
        }
        this.counters.placedByContainer++;
        return { t: entry.t + shift, dur: end - start };
    }

    _storeDecoded(entry, prev, init, ab, key, silencedSmp) {
        // The buffer's own rate: decodeAudioData resamples to the context rate
        // so this is identical on the native path, but the WASM backend returns
        // the stream's 48 kHz and the source nodes resample on playout instead.
        const sr = ab.sampleRate || this.ctx.sampleRate;
        let offset = 0, preSmp = 0;
        // Where the segment's own container puts it, where that can be read
        // and lies within the manifest's tolerance (_containerPlace), and
        // where the manifest does otherwise.
        const place = this._containerPlace(entry) || { t: entry.t, dur: entry.dur };
        let tEff = place.t;
        let span;
        if (prev) {
            // TAIL-ANCHORED: the decode ends exactly at this chunk's end, so
            // the junction sits entry.dur before that end - independent of
            // how much of prev came back in front of it (all of it from
            // decodeAudioData, a short head from the WASM backend). The
            // earlier form placed it prevDur from the FRONT, and prev.dur
            // understates by the pre-skip for a VOD's first chunk, an error
            // that then propagated through every later junction (~6 ms of
            // misplaced content per join: the metronomic VOD click,
            // 2026-08-25). Live was immune only because a mid-stream first
            // chunk loses nothing.
            // NOT frame-snapped: the stream-start pre-skip shifts every frame
            // boundary off the nominal 20 ms grid, so snapping the junction
            // re-introduces the exact misplacement tail-anchoring removes.
            // Copying from an arbitrary sample offset is fine - frame
            // alignment is a decoder concern and decode already happened.
            offset = Math.max(0, ab.length - Math.round(place.dur * sr));
            span = Math.min(ab.length - offset, Math.round(place.dur * sr));
            // keep a crossfade pre-roll of the previous chunk's tail; identical
            // content to what the previous node plays there, by construction
            preSmp = Math.min(XF_SMP, offset);
            offset -= preSmp;
            span += preSmp;
        } else {
            // chain start: whatever the decode presents short of the
            // manifest's duration is counted as lost at the front, so the
            // successor still lands at the true junction and this chunk is
            // placed where its surviving samples belong. On the WASM backend
            // that is the pre-skip at the stream's start, which it trims from
            // the container. Its other trim, the last sample of a complete
            // presentation's last segment, leaves no shortfall: the manifest's
            // duration is the sum of the sample durations (both packagers this
            // stack uses write it so). A segment whose sample durations jitter
            // decodes longer than the manifest says, and nothing is counted.
            // decodeAudioData is a whole-file decode, which may trim the
            // pre-skip at the start of any file it is given.
            // Only as much as a decoder trims at the front of what it is
            // given: the stream's pre-skip (_preSkipSmp). A shortfall beyond
            // that is a decode that stopped short at its tail (a
            // decodeAudioData decode of damaged bytes may, without
            // failing), and counted as front loss it placed the whole chunk
            // late by the missing amount (tests/player-audio,
            // chromium-cold-decode-stops-short). The chunk is placed by its
            // front, and the junction after its last sample is a gap the
            // scheduler places its successor across (_schedule).
            const frontLoss = Math.min(Math.max(0, Math.round(place.dur * sr) - ab.length),
                                       this._preSkipSmp(entry.epoch, sr, entry.pk));
            tEff = place.t + frontLoss / sr;
            span = ab.length;
        }
        if (span <= 0) return;
        const first = !this.N;
        if (first) {
            this.N = ab.numberOfChannels;
            this.feedBus.channelCount = this.N;
            this.feedBus.channelCountMode = 'explicit';
            this.feedBus.channelInterpretation = 'discrete';
        }
        const out = this.ctx.createBuffer(ab.numberOfChannels, span, sr);
        const tmp = new Float32Array(span);
        // A cold decode in the middle of the stream (no predecessor to be
        // had: it was lost or damaged, it came too late to be decoded first,
        // or it was never fetched because playback starts too far into this
        // chunk for its front to be played, see _sfEnsure) starts from an
        // unconverged decoder, whose first frames can be far too loud (see
        // _ensureDecoded). Its first silencedSmp samples are
        // that unconverged output, treated as the pre-roll RFC 7845 section
        // 4.6 says to decode and discard before a seek target, with the
        // first sample after them as the target (COLD_DISCARD_SMP): the WASM
        // backend has already silenced them, and on the decodeAudioData
        // route they are silenced here. The sound then fades in from that
        // silence over COLD_FADE_S, on output that has converged. The stream's real start is exempt:
        // there the encoder started cold too, so the decode is exact and
        // nothing is silenced.
        const cold = !prev && !this._atStreamStart(entry);
        const skip = Math.min(span, silencedSmp || 0);
        const fadeSmp = skip ? Math.min(span - skip, Math.round(COLD_FADE_S * sr)) : 0;
        for (let c = 0; c < ab.numberOfChannels; c++) {
            ab.copyFromChannel(tmp, c, offset);
            tmp.fill(0, 0, skip);
            for (let k = 0; k < fadeSmp; k++) tmp[skip + k] *= 0.5 - 0.5 * Math.cos(Math.PI * k / fadeSmp);
            out.copyToChannel(tmp, c, 0);
        }
        const sg = entry.seg;
        sg.buf = { t: tEff, dur: (span - preSmp) / sr, preS: preSmp / sr, buffer: out, lastUse: performance.now(),
                   cold: cold, discardS: (skip + fadeSmp) / sr, key: key };
        if (sg.phase === 'due') this._setPhase(sg, 'done');
        // Only now: the page's onReady connects the feed, which pumps, and a
        // pump before the chunk is stored saw it neither decoded nor in flight
        // and decoded the first chunk a second time (a whole decode added to
        // every start, a second of silence on a slow phone;
        // tests/player-audio, slow-decode-late).
        if (first) this.onReady(this.N);
    }

    // True only for a timeline that was REBASED, i.e. one where segment
    // numbering no longer means what it did: numbering went backwards, a shared
    // number moved in presentation time, or the windows no longer overlap at
    // all. A window that merely slid forward is the normal live case and must
    // NOT bump the epoch. Manifests with no SegmentTimeline (@duration grids)
    // have no mapping to compare, so they keep the original window test.
    // A live manifest of another run is a new timeline as well
    // (_astMove): ffmpeg's dash muxer sets availabilityStartTime once, at
    // its first packet (libavformat/dashenc.c in 7.1). On earshot this is
    // the rule that finds a restart before the old run's window has slid:
    // both runs number from 1 and list the same times, and the mapping
    // cannot tell them apart until the new run's list is shorter than the
    // old one's (tests/player-audio, live-restart-unslid). An earlier one
    // that the feed has taken before is an older manifest, which _sfLoad
    // does not take.
    _isRebased(prevSf, next) {
        if (!prevSf) return false;
        if (SegmentAudioFeed._showMove(prevSf, next) === 1) return true;
        const a = prevSf.segs, b = next.segs;
        if (prevSf.dynamic && next.dynamic) {
            const move = SegmentAudioFeed._astMove(prevSf, next);
            if (move === 1 || move === -1) return true;
        }
        // A live timeline that listed segments and lists none: a slide never
        // empties it, an encoder that has just started again has written
        // nothing yet (tests/player-audio, live-restart-no-init).
        if (next.timeline && a && a.length && b && !b.length) return true;
        if (!a || !a.length || !b || !b.length)
            return prevSf.aStart !== next.aStart
                || Math.abs((prevSf.p0 || 0) - (next.p0 || 0)) > 0.5;
        if (next.aStart < prevSf.aStart) return true;
        // The newest segment number went back. A slide only ever adds
        // newer ones; a restart before the old window slid keeps startNumber
        // 1 and the same times for the numbers both list, which the test
        // below cannot tell from no change (live-restart-twice).
        if (b[b.length - 1].n < a[a.length - 1].n) return true;
        const was = new Map();
        for (let i = 0; i < a.length; i++) was.set(a[i].n, a[i].t);
        let shared = 0;
        for (let i = 0; i < b.length; i++) {
            const t0 = was.get(b[i].n);
            if (t0 === undefined) continue;
            shared++;
            if (Math.abs(t0 - b[i].t) > 0.5) return true;
        }
        // No shared numbering at all. Either a restart, or a gap longer than the
        // whole time-shift window (a backgrounded tab). Both are discontinuities
        // as far as the decoded chain is concerned.
        return shared === 0;
    }

    // Strikes count segments that failed for good with no decode succeeding in
    // between (a success clears them): a decoder that cannot decode anything,
    // not a stream with a bad segment in it.
    _strike() {
        const now = performance.now();
        // strikes right after an epoch bump, or right after the picture
        // moved onto the new run (_showNewestEpoch), are restart debris,
        // not a decoder problem; do not let them degrade the session
        // (only a real bump: the page's start is not one, or a decoder that
        // fails from the first segment was given ten free seconds)
        if (this._lastEpochBumpAt !== undefined && now - this._lastEpochBumpAt < 10000) return false;
        this.strikes.push(now);
        this.strikes = this.strikes.filter(function (t) { return now - t < STRIKE_WINDOW_S * 1000; });
        if (this.strikes.length >= STRIKE_LIMIT) this._degrade('decode-failures');
        return true;
    }

    // ---- scheduling --------------------------------------------------------

    // WATCH THE CLOCK ITSELF FOR A JUMP BACKWARDS. Every rebuild until now
    // hung off the element's 'seeking' and 'seeked' events, and the rewind
    // an element performs for its own loop attribute does not reliably fire
    // them. So at the wrap the media clock returned to zero while the feed
    // went on waiting to place audio near the end of the clip, and there was
    // silence for the whole of the second pass: reported on an iPhone Xs on
    // 2026-08-29, where the picture looped correctly and the sound did not
    // come back until the page was reloaded.
    //
    // Detected from the clock rather than from any event, so it covers the
    // loop rewind, an engine that omits the events, and anything else that
    // moves the playhead behind our back. The threshold is well above
    // ordinary jitter and below any real seek.
    //
    // Also while the breaker is open (_pump): a wrap then must still clear
    // the fetch keys, or the feed back after it never asks again for the
    // segments of the pass before, and is silent until the next wrap while
    // it reports 'feed' (tests/player-audio, outage-loop-wrap). A wrap while
    // the sound in hand still plays ends that sound, which belongs to the
    // pass before, and the hand-over comes with it (_flush), as on a seek.
    _watchClock(el) {
        const nowT = el.currentTime;
        if (this._lastPumpT !== undefined && nowT < this._lastPumpT - 0.5 && !el.seeking) {
            this.counters.resyncs++;
            console.log('SegmentAudioFeed: clock jumped back ' + (this._lastPumpT - nowT).toFixed(2)
                + 's with no seek event (loop rewind); rebuilding');
            const wrapped = this._hasWrapped(el);
            this._noteJump(el, false);
            this._forgetFetched();
            this._lastPumpT = nowT;
            if (this.degraded) { if (this._holding) this._flush(RAMP_S); return; }
            this._flush(0, wrapped ? this._heldUntil() : undefined);
            if (this.state === 'running') this.state = 'stalled';
            if (!el.paused) this._resume();
        } else {
            this._lastPumpT = nowT;
        }
    }

    // ONE PASS OF THE SCHEDULER, and a wake at the earliest moment a decision
    // it has put off is due. The timer pump (PUMP_MS) and the events (a
    // fetch or decode landing, a node ending) run it; a decision that waits
    // for a deadline (a chunk's wait for its predecessor, the junction's
    // wait for a chunk, a cold chunk's wait for its warm decode) also gives
    // the moment it ends (_deadlineIn), and the pump runs again then
    // (_wakeIn), not at the next tick up to PUMP_MS later. The same for the
    // end of a looping clip, where the clock wraps (_watchClock).
    _pump() {
        if (this.destroyed) return;
        this._deadlineS = Infinity;
        this._pumpOnce();
        if (this.destroyed) return;
        this._checkRecords();
        if (this._permanent) return;
        this._wrapDeadline();
        if (this._deadlineS < Infinity) this._wakeIn(this._deadlineS * 1000);
    }

    // A decision put off now is to be taken dS seconds from now (_pump).
    _deadlineIn(dS) {
        if (dS > 0 && dS < this._deadlineS) this._deadlineS = dS;
    }

    // A looping clip wraps where its duration ends: the clock watch runs
    // then (WRAP_WATCH_S after it), so the new pass is rebuilt at once.
    // Seen only at the next timer pump, up to PUMP_MS late, the start of the
    // new pass was lost (tests/player-audio, loop-wrap-between-ticks).
    // Only while the clock moves: the wake is armed from the time left to
    // the end, and an element that waits for data just before its end, not
    // paused, leaves that time tiny for as long as it waits, so the wake
    // was armed again at every pass and the pump ran at 20 to 90 Hz instead
    // of its tick (tests/player-audio, loop-stall-before-wrap). A clock that
    // reads what it read when the wake was last armed has not moved since;
    // the tick and the element's events ('playing') take over until it does.
    _wrapDeadline() {
        const el = this.getElement();
        if (!el || !el.loop || el.paused || el.seeking || !(isFinite(el.duration) && el.duration > 0)) {
            this._wrapArmedAt = null;
            return;
        }
        const t = el.currentTime;
        if (t === this._wrapArmedAt) return;
        this._wrapArmedAt = t;
        const rate = el.playbackRate > 0 ? el.playbackRate : 1;
        this._deadlineIn(Math.max(0, el.duration - t) / rate + WRAP_WATCH_S);
    }

    _pumpOnce() {
        if (this.degraded) {
            // while the breaker is open only the clock is watched: a loop
            // wrap that came and went then is otherwise never seen
            // (_watchClock)
            const elD = this.getElement();
            if (elD && !this._permanent) this._watchClock(elD);
            return;
        }
        this.pumpCount++;
        const el = this.getElement();
        if (!el) return;

        // refresh output latency every ~5 s: a device switch shifts it by
        // 100 ms class with no other observable event
        if (this.pumpCount % 10 === 1)
            this.outputLatency = (this.ctx.outputLatency || this.ctx.baseLatency || 0) + this.graphLatency;

        // the picture has moved between the 360 view and the video element
        // (picture-in-picture): the sound starts again where it belongs to the
        // new one, for the same reason as in setAudioDelay
        const lead = this._lead();
        if (this.anchor !== null && lead !== this.anchor.lead) { this._hardResync('picture-lead'); return; }

        this._watchFrames(el);
        this._watchClock(el);
        // after an encoder restart, whether the picture is on the new run yet
        this._followPicture(true);

        // A paused element loads nothing on either route, so paused time must
        // not count against the no-fragments watchdog: pressing play in a tab
        // that sat idle degraded the feed instantly (2026-08-25).
        if (el.paused) this.lastFragAt = performance.now();

        // self-fetch coverage from the element clock. Fragment-completion
        // triggering alone starves on VOD, where dash.js fills its video
        // buffer within seconds and then never loads again; the clock-driven
        // sweep also covers seeks and the live edge (a 404 on a segment not
        // yet available is retried by the next sweep).
        if (this.selfFetchAudio && this._sf && (this._sf.segDur || this._sf.timeline) && !el.paused)
            this._sfEnsure(el.currentTime);

        // watchdog: an advancing element with no audio fragments means the tap
        // is not delivering (wrong dash.js surface, changed event payload):
        // fall back to the field-tested element path rather than stay silent
        if (!this.degraded && this.state === 'running' && !this.sawAudioFrag
            && performance.now() - this.lastFragAt > WATCHDOG_S * 1000
            && el.currentTime > 0 && !el.paused) {
            this._degrade('no-audio-fragments');
            return;
        }

        if (el.paused) { if (this.state === 'running') this._enterPaused(); return; }

        // freeze detector: dynamic-stream gap handling can freeze currentTime
        // with no waiting event; a frozen master must gate the drift sampler
        // and reads as a stall. Measured in TIME, not in calls: the pump also
        // runs once per arriving segment, and several segments arriving
        // together read the same clock value. Counting two such calls as a
        // freeze cut the sound for a third of a second after every seek and
        // at every start (tests/player-audio, seek-away-and-back).
        const pnow = performance.now();
        if (this.state !== 'running' || el.currentTime !== this.lastSampleElT) this.lastElTChangedAt = pnow;
        if (this.state === 'running' && pnow - this.lastElTChangedAt > FREEZE_S * 1000) {
            this.lastSampleElT = el.currentTime;
            this._enterStalled();
            return;
        }
        if (this.state === 'stalled') {
            if (el.currentTime !== this.lastSampleElT && el.readyState >= 3) { this.lastSampleElT = el.currentTime; this._resume(); return; }
        }
        this.lastSampleElT = el.currentTime;

        if (this.state === 'paused' || this.state === 'stalled') return;
        if (this.state === 'idle' || this.state === 'underrun') {
            if (el.currentTime <= 0 || el.readyState < 3) return;
            if (this.state === 'underrun') {
                // rejoin only with a real cushion, never glitch straight back
                let depth = 0;
                const ph = el.currentTime;
                const pe = this.playEpoch;
                this.segs.forEach(function (sg) {
                    const rec = sg.buf;
                    if (rec && sg.epoch === pe && rec.t + rec.dur > ph) depth += (rec.t + rec.dur) - Math.max(rec.t, ph);
                });
                if (depth < REJOIN_DEPTH_S) { this._ensureDecoded(ph); return; }
            }
            this.state = 'running';
        }

        const playhead = this._masterTime(el);
        this._ensureDecoded(playhead);
        this._schedule(playhead);
        this._sampleDrift(el);
        this._maybeCorrect();
        this._prune(playhead);
    }

    _schedule(playhead) {
        const now = this.ctx.currentTime;

        if (this.anchor === null) {
            // run start: bind to the chunk that contains the playhead.
            // Content m must reach the SPEAKERS when the SCREEN shows m. The
            // anchor pairs the two clocks at one instant (_clockPair): the
            // frame on screen and the context time heard then, or, until the
            // frame clock runs, the element clock and ctx time now - OL. The
            // start point sits as far past the anchor's media time as the
            // node starts past its ctx time (START_LEAD plus the gap between
            // now and the heard time). With that, measured drift is zero at
            // the anchor by construction; anchoring at now + lead instead
            // bakes lead + OL in as permanent apparent drift and the
            // corrector fights it forever.
            const chunk = this._decodedAt(playhead);
            if (!chunk) return; // decode in flight; bounded silence, never a fight
            // never anchor onto placeholder filters (see renderReady)
            if (!this.renderReady) { this._ensureDecoded(playhead); return; }
            // never start inside the front a cold decode discarded while
            // the chunk can still be had warm (_coldStartWait)
            if (this._coldStartWait(chunk, playhead)) return;
            // wait for MIN_START_AHEAD_S of contiguous decoded content before
            // anchoring (unless the stream has nothing more to offer): Safari's
            // first seconds otherwise underrun-resync audibly while WASM and
            // the video pipeline fight for the main thread
            let covered = 0, tScan = playhead;
            for (;;) {
                const c = this._decodedAt(tScan + 0.001);
                if (!c) break;
                const adv = (c.rec.t + c.rec.dur) - tScan;
                if (adv <= 0) break;
                covered += adv; tScan += adv;
                if (covered >= MIN_START_AHEAD_S) break;
            }
            if (covered < MIN_START_AHEAD_S) {
                // how far the stream has more to offer: the ring, and the
                // fetches on their way for the run the picture is on (a run
                // that starts with the ring short, after a hand-back or a
                // seek, has asked for
                // the rest a moment ago; without them it took the ring's end
                // for the stream's and started on the one chunk in hand)
                let ringMax = -Infinity;
                for (let i = 0; i < this.ring.length; i++)
                    if (this.ring[i].epoch === this.playEpoch) ringMax = Math.max(ringMax, this.ring[i].t + this.ring[i].dur);
                for (const p of this.segs.values())
                    if (p.epoch === this.playEpoch && this._downloading(p)) ringMax = Math.max(ringMax, p.t + p.dur);
                // more is coming: wait, unless what comes next is a chunk that
                // has failed for good, which will never fill the gap
                const nextFailed = this.ring.some(function (c) {
                    return c.epoch === this.playEpoch && Math.abs(c.t - tScan) <= JOIN_TOL_S
                        && c.seg.phase === 'failed';
                }, this);
                if (ringMax > tScan + 0.05 && !nextFailed) return;
            }
            // the anchor pairs the frame on screen with the sample heard at
            // one instant; a start waits a little for the frame clock to run
            const el = this.getElement();
            const pair = this._clockPair(el);
            if (!pair.exact && typeof el.requestVideoFrameCallback === 'function' && !this._pfUntrusted) {
                const P = performance.now();
                if (this._pfWaitFrom == null) this._pfWaitFrom = P;
                if (P - this._pfWaitFrom < PF_WAIT_MS) { this._deadlineIn(0.02); return; }
            }
            this._pfWaitFrom = null;
            this.anchor = { ctxAt: pair.ctx, mediaAt: pair.media, exact: pair.exact, lead: this._lead() };
            const from = (pair.media - chunk.rec.t) + (now + START_LEAD_S - pair.ctx);
            // held behind the element (_lead), the sound can be due from just
            // before this chunk: then it starts that much later
            const into = Math.max(0, from), startAt = now + START_LEAD_S + Math.max(0, -from);
            if (into < chunk.rec.dur) {
                this._startNode(chunk.rec, into, startAt, true);
                // The anchor node's endCtx works out to exactly
                // anchor.ctxAt + (nextT - anchor.mediaAt), i.e. nextCtx, so the
                // next chunk has a crossfade partner waiting and the junction
                // is seamless. Forcing a fade here instead cost an audible
                // amplitude notch at the first junction - one drop ~2 s in,
                // then silence-clean thereafter, in every engine.
            } else {
                // playhead is at the chunk tail: no anchor node, so the next
                // chunk opens the chain cold and its edge does need a fade
                this._forceFade = true;
            }
            this.nextT = chunk.rec.t + chunk.rec.dur;
            this.nextCtx = this.anchor.ctxAt + (this.nextT - this.anchor.mediaAt);
        }

        // A scheduler loop that cannot terminate must never be able to take the
        // page down again. The bound is far above any real pass: at a 12 s
        // horizon and 2 s chunks a healthy sweep runs about six times.
        let spins = 0;
        const horizon = this._scheduleHorizon();
        // (nextT and nextCtx are set and cleared together)
        while (this.nextCtx !== null && this.nextT !== null && this.nextCtx - now < horizon) {
            if (++spins > 200) {
                this.counters.scheduleSpins = (this.counters.scheduleSpins || 0) + 1;
                console.warn('SegmentAudioFeed: schedule loop hit its bound at nextT='
                    + this.nextT + '; breaking out');
                break;
            }
            const next = this._decodedNear(this.nextT);
            // a cold chunk whose warm decode is on its way waits for it while
            // there is time (see _ensureDecoded); its landing pumps again
            if (next && next.cold && this._decodingKey(next.key) && this.nextCtx - now > COLD_DEADLINE_S) {
                this._deadlineIn(this.nextCtx - now - COLD_DEADLINE_S);
                break;
            }
            if (next) {
                // A chunk that starts after the junction leaves the gap silent
                // and is placed where it belongs. That is a cold decode that
                // presents less than its segment: decodeAudioData may drop
                // the Opus pre-skip at the start of the file it is given, and
                // the chunk then begins 6.5 ms after its segment does (the
                // WASM backend presents a cold decode in the middle of the
                // stream whole, and places it on its segment). Butting it
                // against the junction played it that much early, and with it
                // every chunk chained after it (tests/player-audio,
                // late-in-time).
                if (next.t - this.nextT > 0.5 / this.ctx.sampleRate) {
                    this.nextCtx += next.t - this.nextT;
                    this.nextT = next.t;
                    this._forceFade = true;
                }
                // a pending late-correction moved nextT into the chunk: play it
                // from the matching inner offset (content skip) under a fade.
                // Under half a sample is float rounding (a cold chunk's start
                // plus its length), not a skip, and must not cost the
                // crossfade: it did, as a 3 ms dip at the junction after every
                // cold chunk (tests/player-audio, never-arrives).
                let into = this.nextT - next.t;
                if (into < 0.5 / this.ctx.sampleRate) into = 0;
                this._startNode(next, into, this.nextCtx, into > 0 || this._forceFade);
                this._forceFade = false;
                this._finePlaced = true;
                this.nextT = next.t + next.dur;
                this.nextCtx += (next.dur - into);
                continue;
            }
            // A CHUNK THAT IS FETCHED BUT NOT DECODED YET IS NOT A HOLE. After a
            // loop wrap the chain restarts at zero while the decoded set still
            // holds chunks from the end of the previous pass (and decodes finish
            // out of order, two at a time). Treating the not-yet-decoded
            // chunk as a hole made the junction jump to one of those later
            // chunks and skip the real content in between as silence: every
            // pass after the first lost 6 to 8 seconds at fixed positions,
            // including most of the second half. Wait for the decode instead;
            // the pump runs again when it lands. Only a first decode is
            // waited for here, as long as it takes: every call into the
            // decoder is bounded (on the WASM route DECODE_TIMEOUT_MS and the
            // bounds on building and resetting the decoder in
            // WasmOpusBackend.js; on the decodeAudioData route
            // NATIVE_DECODE_TIMEOUT_MS), and a chunk
            // decoded after its time is entered where playback has got to
            // (_startNode), or the chain fades out at the underrun floor and
            // rejoins with it; giving up a decode that is merely slow would
            // lose the whole chunk.
            if (this._decodePendingAt(this.nextT)) break;
            const slack = this.nextCtx - now;
            // A chunk whose first decode has failed is decoded once more
            // from its bytes (alone, or the decoder's retry; its download
            // again is a fetch, _refetch, and waited for by the fetch rule
            // below). That decode is waited for while there is time, as a
            // fetch is, started or still waiting for a decode slot; a retry
            // that lands in time plays whole (tests/player-audio,
            // bursts-decoder-hiccup). Once there is no time left the
            // junction steps over it only onto sound that is already
            // decoded (hole handling below, `retrying`): landing on a later
            // chunk that is not decoded either would give this one up for a
            // wait that need not be any shorter, where this one's decode,
            // if it lands late, is entered where playback has got to
            // (_startNode). So the wait is one decode at most, and that is
            // bounded (DECODE_TIMEOUT_MS in WasmOpusBackend.js,
            // NATIVE_DECODE_TIMEOUT_MS for decodeAudioData). It used to
            // be counted as a first decode, and so waited for through the
            // pair decode and the decode alone.
            const retrying = this._retryPendingAt(this.nextT);
            if (retrying && slack > HOLE_WAIT_SLACK_S) { this._deadlineIn(slack - HOLE_WAIT_SLACK_S); break; }
            // NOR IS A CHUNK THAT IS STILL BEING FETCHED, while there is time to
            // wait for it. The junction runs up to HORIZON_S ahead of the
            // playhead, so it reaches a chunk long before the chunk is due, and
            // a fetch that merely finished after its successors used to be
            // given up as a hole: one slow segment at the start of a VOD clip
            // became 2 s of silence although it arrived 4 s before it played
            // (measured in Chromium on the WASM feed, segment held 1.5 s).
            // The chunks after it wait for their own predecessors until their
            // own cold deadlines (_ensureDecoded), so they are ready if it
            // never lands.
            if (this._fetchPendingAt(this.nextT) && slack > HOLE_WAIT_SLACK_S) { this._deadlineIn(slack - HOLE_WAIT_SLACK_S); break; }
            // hole handling: if a later chunk exists, jump the junction to it
            // (time-addressed silence exactly spanning the hole); never butt-
            // chain across a hole or all later audio slides off sync
            // Searched up to HORIZON_S past the playhead as well as past the
            // junction: a junction the clock has left behind (the chain ran
            // out where the stream had nothing more to give, and no pump saw
            // its last node end inside the underrun floor) otherwise looked
            // only up to HORIZON_S past where it stopped, and never found the
            // sound where playback had got to: it waited there for good,
            // silent while it reported 'running' (tests/player-audio,
            // live-manifest-outage-long, after the manifest was back).
            const reach = Math.max(this.nextT, playhead) + HORIZON_S;
            let later = /** @type {{ t: number }|null} */ (this._decodedAfter(this.nextT + JOIN_TOL_S, reach));
            // Never jump over a chunk that is in the ring but not decoded yet:
            // the jump would leave it behind the junction and it would never
            // play. Its wait for a warm predecessor ends here, so it decodes
            // now, cold: its front is discarded and the sound fades in after
            // it (_storeDecoded). With time to spare the junction
            // waits for it; without, it jumps onto it, and _decodePendingAt
            // holds it there until the decode lands.
            //
            // Nor over one that is still being fetched: the junction lands on
            // it and the wait above starts again there, with a whole chunk of
            // slack. Jumping to the next decoded chunk instead lost a segment
            // that arrived 2 s before it played, because the one before it
            // never came (tests/player-audio, lost-then-late). Whichever of
            // the two comes first is the target. A chunk in the ring has its
            // wait for its predecessor ended here; a fetch still in flight
            // ends none, and once it lands it waits for its predecessor until
            // its own cold deadline (_ensureDecoded).
            const bound = later ? later.t : reach;
            const inFlight = this._fetchPendingAfter(this.nextT + JOIN_TOL_S, bound);
            const pending = this._undecodedAfter(this.nextT + JOIN_TOL_S,
                inFlight !== null ? inFlight : bound);
            // The chunk found ends its wait for its predecessor (the
            // junction has found nothing before it to play or to wait for),
            // so it decodes on the next pump, whether the junction then
            // waits for it or jumps onto it.
            // Only that one: the chunks after it keep waiting for their own
            // predecessors until their own deadlines. Ending every wait in
            // the range made a chunk 4 s ahead decode cold because the one
            // before it was late although it arrived 3 s before it played
            // (tests/player-audio, two-late-in-time).
            if (pending) {
                pending.seg.waitEnded = true;
                if (slack > HOLE_WAIT_SLACK_S) { this._deadlineIn(slack - HOLE_WAIT_SLACK_S); break; }
                if (retrying) break;
                later = pending;
            } else if (inFlight !== null) {
                if (retrying) break;
                later = { t: inFlight };
            }
            if (later) {
                this.counters.holes++;
                const gap = later.t - this.nextT;
                this.nextCtx += gap;
                this.nextT = later.t;
                this._forceFade = true; // silence hole: fade the rejoin edge
                continue;
            }
            break;
        }

        // self-underrun: decode fell behind playback; fade out rather than
        // glitch, rejoin when a real cushion exists again
        if (this.state === 'running' && this.nextCtx !== null && this.nextCtx - now < UNDERRUN_FLOOR_S && this.nodes.length > 0) {
            this._flush(STALL_FADE_S);
            this.state = 'underrun';
        }
    }

    // A START OR SEEK ON A COLD CHUNK'S FRONT. The run would start inside the
    // front the chunk's decode discarded (silence, then the fade-in), where
    // the stream has sound. RFC 7845 section 4.6, written for Ogg: "When
    // seeking within an Ogg Opus stream, an implementation SHOULD start
    // decoding (and discarding the output) at least 3840 samples (80 ms)
    // prior to the seek target"; here the target is the start's first
    // sample, and the chunk's predecessor carries the samples before it. So
    // while the chunk can still be decoded warm, the start waits: its warm
    // decode is in flight, or its predecessor is in the ring and
    // _ensureDecoded will start one, or the predecessor is still being
    // fetched (a start or seek asks for both together, and they land in any
    // order: tests/player-audio, bursts-seek-slow-predecessor).
    // The wait ends at the earliest of: the chunk decoded warm; the
    // picture moving on until the front lies before the start point, after
    // which the cold decode costs the start nothing (_coldFrontAhead); and
    // COLD_FRONT_WAIT_S after this start began to wait, whatever it waits
    // for, so a predecessor that never comes or a decode that keeps
    // failing cannot hold the sound back. The feed pumps at the moment the
    // wait would end rather than at the next timer pump, up to PUMP_MS
    // later, so a start that waits in vain sounds no later than one that
    // took the cold decode at once.
    _coldStartWait(chunk, playhead) {
        const rec = chunk.rec;
        if (!rec.cold || !rec.discardS || !this._coldFrontAhead(rec.t, rec.discardS, playhead)) return false;
        const sg = this.segs.get(chunk.key);
        if (!sg || sg.phase === 'failed' || !sg.entry) return false;
        const i = this.ring.indexOf(sg.entry);
        const warmComing = sg.decodes > 0
            || (!sg.alone && this._contiguousPrev(i) !== null)
            || this._predecessorPending(sg.entry);
        if (!warmComing) return false;
        const now = performance.now();
        if (this._frontWaitSince === null) this._frontWaitSince = now;
        const leftMs = this._frontWaitSince + COLD_FRONT_WAIT_S * 1000 - now;
        if (leftMs <= 0) return false;
        const el = this.getElement();
        const passMs = el && !el.paused && !el.seeking
            ? (rec.t + rec.discardS - this._startsFrom(playhead)) * 1000 : Infinity;
        this._wakeIn(Math.min(leftMs, passMs));
        return true;
    }

    // The queries the scheduler places sound by (_decodedAt to
    // _decodedAfter) match by media time, so they read only the run the
    // picture shows (playEpoch): another run's chunks at the same times are
    // another run's sound.
    /** @returns {{ key: string, rec: DecodedBuf }|null} */
    _decodedAt(mediaT) {
        let bestKey = /** @type {string|null} */ (null), bestRec = /** @type {DecodedBuf|null} */ (null);
        const pe = this.playEpoch;
        this.segs.forEach(function (sg, key) {
            const rec = sg.buf;
            if (rec && sg.epoch === pe && mediaT >= rec.t && mediaT < rec.t + rec.dur) { bestKey = key; bestRec = rec; }
        });
        return bestKey ? { key: bestKey, rec: /** @type {DecodedBuf} */ (bestRec) } : null;
    }

    // True while a decode of the chunk with this key is running.
    _decodingKey(key) {
        const sg = this.segs.get(key);
        return !!(sg && sg.decodes);
    }

    // The chunk to place at the junction: the first one that starts within
    // the join tolerance of it and still has sound after it. A chunk shorter
    // than the tolerance is within it even once it has been placed whole, and
    // clips end in one (Shaka's last audio segment is 7 ms, ffmpeg's 6.5 ms).
    // Matched again, it was placed again and again at zero length, each node
    // ending at once and running the pump for the next: about 1000 nodes a
    // second for the last 12 s of a 44 s clip, until the audio thread fell
    // behind and the sound came 0.2 s late (measured on an iPhone Xs and in
    // Chrome, 2026-12-30). Whether a clip did it hung on how its last
    // start plus its length rounded, so the comparison allows half a sample.
    // Every chunk returned here moves the junction on by at least that much,
    // which is what ends the scheduler's loop. It has wedged the page before
    // (an iPhone Xs, 7 ms segment at 120.001 s).
    _decodedNear(mediaT) {
        let found = /** @type {DecodedBuf|null} */ (null);
        const pe = this.playEpoch, from = mediaT + 0.5 / this.ctx.sampleRate;
        this.segs.forEach(function (sg) {
            const rec = sg.buf;
            if (!rec || sg.epoch !== pe || Math.abs(rec.t - mediaT) > JOIN_TOL_S || rec.t + rec.dur <= from) return;
            if (!found || rec.t <= found.t) found = rec;
        });
        return found;
    }

    // True when the encoded ring holds a chunk that starts at mediaT (within the
    // join tolerance) with no decoded form yet and no failed decode: its
    // first decode is on its way, or waits for its predecessor until its
    // cold deadline (_ensureDecoded). The junction waits for it.
    _decodePendingAt(mediaT) {
        for (let i = 0; i < this.ring.length; i++) {
            const entry = this.ring[i];
            if (entry.epoch !== this.playEpoch || Math.abs(entry.t - mediaT) > JOIN_TOL_S) continue;
            if (entry.seg.buf || this._failedOnce(entry.seg)) continue;
            return true;
        }
        return false;
    }

    // A chunk that is not waiting for its first decode with its
    // predecessor: given up, waiting for new bytes, to be decoded once more
    // after a decoder fault, or to be decoded without its predecessor
    // (alone, which also marks a chunk the WASM backend decoded cold
    // without failing; such a chunk holds its sound, which _decodePendingAt
    // checks first).
    _failedOnce(sg) {
        return sg.faulted || sg.alone || sg.phase === 'failed' || sg.phase === 'refetch';
    }

    // True when a chunk at mediaT whose first decode failed is to be decoded
    // once more from the bytes it has: alone, after its predecessor failed,
    // or again after the decoder itself failed (faulted). In
    // flight, or waiting for a decode slot (_ensureDecoded starts two at a
    // time, in ring order): waiting only for one already in flight let the
    // junction step over one that had not been started yet.
    _retryPendingAt(mediaT) {
        for (let i = 0; i < this.ring.length; i++) {
            const entry = this.ring[i];
            if (entry.epoch !== this.playEpoch || Math.abs(entry.t - mediaT) > JOIN_TOL_S) continue;
            const sg = entry.seg;
            if ((sg.faulted || sg.alone) && sg.phase !== 'failed' && sg.phase !== 'refetch' && !sg.buf) return true;
        }
        return false;
    }

    // True when a fetch of the run the picture shows that starts at mediaT is in flight.
    _fetchPendingAt(mediaT) {
        for (const p of this.segs.values())
            if (p.epoch === this.playEpoch && this._downloading(p) && Math.abs(p.t - mediaT) <= JOIN_TOL_S) return true;
        return false;
    }

    // The start of the earliest fetch of the run the picture shows in
    // flight that starts in (fromT, toT), or null.
    _fetchPendingAfter(fromT, toT) {
        let first = /** @type {number|null} */ (null);
        for (const p of this.segs.values())
            if (p.epoch === this.playEpoch && this._downloading(p) && p.t > fromT && p.t < toT
                && (first === null || p.t < first)) first = p.t;
        return first;
    }

    // The earliest ring chunk of the run the picture shows starting in (fromT, toT) with
    // no decoded form yet that is still to be decoded, or null: not one given
    // up, and not one waiting for a download (_fetchPendingAfter finds that
    // one). A chunk to be decoded once more after a failure counts: jumping
    // over it lost it even when its decode alone landed in time
    // (tests/player-audio, damaged-segment). A query only: the caller ends
    // that chunk's predecessor wait (_schedule).
    _undecodedAfter(fromT, toT) {
        let first = /** @type {RingEntry|null} */ (null);
        for (let i = 0; i < this.ring.length; i++) {
            const entry = this.ring[i];
            if (entry.epoch !== this.playEpoch || entry.t <= fromT || entry.t >= toT) continue;
            const sg = entry.seg;
            if (sg.buf || sg.phase === 'failed' || sg.phase === 'refetch') continue;
            if (!first || entry.t < first.t) first = entry;
        }
        return first;
    }

    _decodedAfter(fromT, toT) {
        let found = /** @type {DecodedBuf|null} */ (null);
        const pe = this.playEpoch;
        this.segs.forEach(function (sg) {
            const rec = sg.buf;
            if (rec && sg.epoch === pe && rec.t > fromT && rec.t < toT && (!found || rec.t < found.t)) found = rec;
        });
        return found;
    }

    _startNode(rec, offsetS, whenCtx, rampInArg) {
        // the first node after a probe brought the feed back takes the sound
        // back from the element path, across the hand-over fade (_close)
        let rampIn = rampInArg || this._recovering;
        const fadeS = this._recovering ? HANDOVER_FADE_S : FADE_S;
        // A CHUNK READY AFTER ITS TIME IS ENTERED WHERE PLAYBACK HAS GOT TO.
        // Its start has passed (a decode that landed late, on a slow device or
        // behind a late segment), so it begins at the content that belongs to
        // the moment it can actually start, under a fade, and everything
        // after it stays where it belongs. Starting it from the top at that
        // moment instead played the whole chunk late, half a second in the
        // measured case, and then the next junction had to cut that much out
        // (tests/player-audio, slow-decode).
        const late = this.ctx.currentTime + 0.005 - whenCtx;
        if (late > 0) {
            offsetS += late;
            whenCtx += late;
            rampIn = true;
            if (offsetS >= rec.dur) return;
        }
        const src = this.ctx.createBufferSource();
        src.buffer = rec.buffer;
        const g = this.ctx.createGain();
        if (!this.runBus) this.runBus = this._newRunBus();
        src.connect(g); g.connect(this.runBus);
        const preS = rec.preS || 0;
        // CROSSFADED JOIN. When this chunk carries pre-roll (identical, by
        // pair-decode, to the previous chunk's tail), start it preS early and
        // fade the pair linearly across the overlap: identical content under
        // gains summing to 1 is an exact join, whatever the engine rounds the
        // start time to. Only for seamless chains (offsetS 0, no correction
        // fade requested, and a node actually ending at this junction).
        let xfPrev = /** @type {FeedNode|null} */ (null);
        if (!rampIn && offsetS === 0 && preS > 0 && this.nodes.length
            && whenCtx - preS >= this.ctx.currentTime + 0.005) {
            const cand = this.nodes[this.nodes.length - 1];
            if (Math.abs(cand.endCtx - whenCtx) < 0.001) xfPrev = cand;
            // a partner further off than that is not a seamless join: a gap
            // or an overlap at a hard edge, so it gets a fade instead
            else rampIn = true;
        }
        if (xfPrev) whenCtx -= preS;
        else offsetS += preS;   // no crossfade partner: skip the pre-roll content
        let when = Math.max(whenCtx, this.ctx.currentTime + 0.005);
        // OVERLAP GUARD. A chained node must never begin before the previous
        // node's scheduled end: that plays two chunks at once (the operator
        // observed a -13225-sample overlap, 0.28 s of doubled audio, at a VOD
        // end on 2026-08-25) and the chain does not self-heal afterwards.
        // The originating path was never reproduced headlessly, so rather than
        // guess at it this makes the bad state unreachable and counts it -
        // if the counter ever moves, the log line says where from.
        if (this.nodes.length) {
            const lastEnd = this.nodes[this.nodes.length - 1].endCtx;
            // a crossfaded node starts preS early by design and meets the
            // previous end at when + preS; any other starts at when
            const overlapS = lastEnd - (xfPrev ? when + preS : when);
            if (overlapS > 0.002) {
                this.counters.overlaps = (this.counters.overlaps || 0) + 1;
                if (this.counters.overlaps <= 3)
                    console.warn('SegmentAudioFeed: junction overlap of '
                        + (overlapS * 1000).toFixed(1) + ' ms suppressed (state=' + this.state
                        + ', rampIn=' + !!rampIn + ', xf=' + !!xfPrev + ')');
                // start at the previous end instead, skipping the overlapping
                // content so placement stays truthful, and fade the edge
                if (overlapS < rec.dur * 0.5) {
                    offsetS += overlapS;
                    when = lastEnd;
                    if (xfPrev) { xfPrev = null; }   // partner content no longer aligns
                    rampIn = true;
                } else {
                    return;   // wholly covered: dropping it is the honest answer
                }
            }
        }
        // SAMPLE-ALIGN the schedule. when and offset are float seconds, and
        // 95688/48000-style values are not binary-exact, so consecutive nodes
        // can land up to half a sample apart on the context's sample grid: a
        // phase jump per junction, inaudible in noise or music and a clean
        // tick on a sine (heard on the orbit test, Safari and Brave alike,
        // 2026-08-25). Rounding both to whole samples makes the butt joint
        // exact by construction; buffers are at the context rate since the
        // 48 kHz context change, so no resampling reintroduces error.
        const SR = this.ctx.sampleRate;
        when = Math.round(when * SR) / SR;
        offsetS = Math.max(0, Math.round(offsetS * SR)) / SR;
        if (xfPrev) {
            const xfEnd = when + preS;
            g.gain.setValueAtTime(0, when);
            g.gain.linearRampToValueAtTime(1, xfEnd);
            try {
                xfPrev.gain.gain.setValueAtTime(1, when);
                xfPrev.gain.gain.linearRampToValueAtTime(0, xfEnd);
            } catch (e) { /* previous node already gone: plain fade-in remains */ }
        } else if (rampIn) {
            g.gain.setValueAtTime(0, when);
            g.gain.linearRampToValueAtTime(1, when + fadeS);
        } else {
            g.gain.value = 1;
        }
        try { src.start(when, offsetS); } catch (e) { return; }
        if (this.runFirstCtx === null) this.runFirstCtx = when;
        rec.lastUse = performance.now();
        if (this._recovering) {
            // when is on the context's sample grid (above), and the page
            // fades its element path out over the same span
            this._recovering = false;
            this._handedOver = false;
            this.counters.recoveries++;
            console.log('SegmentAudioFeed: the sound is back on the feed at context ' + when.toFixed(3) + ' s');
            this.onRecover({ atCtx: when, fadeS: fadeS });
            this._emitStatus();
        }
        // endCtx is the LOGICAL junction end, from integer sample spans:
        //  crossfade: started preS early, plays preS+dur -> ends at when+preS+dur
        //  otherwise: offsetS already includes the skipped pre-roll, so the
        //             node plays (preS + dur - offsetS) from `when`
        const endCtx = xfPrev
            ? when + Math.round((preS + rec.dur) * SR) / SR
            : when + Math.round((preS + rec.dur - offsetS) * SR) / SR;
        // junction census: a healthy steady chain is all crossfades. Faded
        // joins are legitimate at a cold start, a hole rejoin or a correction,
        // so this counts them rather than warning - a climbing fadedJoins
        // against a still decodes count is the signature of a chain that has
        // stopped joining cleanly.
        if (xfPrev) this.counters.xfades++;
        else if (rampIn) {
            this.counters.fadedJoins++;
            if (this.fadedAt.length < 16)
                this.fadedAt.push(+(rec.t + offsetS).toFixed(3));
        }
        // cold-start census: a cold chunk started inside the front its decode
        // discarded, or inside the fade-in after it, plays silence where the
        // stream has sound. That is right after a lost predecessor, and after
        // a start or seek whose wait for the predecessor ran out
        // (COLD_FRONT_WAIT_S); anywhere else it is wrong, since the
        // predecessor could have been had (_sfEnsure fetches it for a start
        // within 0.5 s of a segment's start, and _coldStartWait holds the
        // start for it).
        if (rec.discardS && offsetS < rec.discardS) this.counters.coldFronts++;
        // endT: the media time the node's sound ends at, its chunk's end
        const node = { src: src, gain: g, ctxStart: when, endCtx: endCtx, endT: rec.t + rec.dur };
        // junction-seam audit: the gap between the previous node's scheduled
        // end and this start, in samples at the context rate. Zero is a
        // sample-exact butt joint; anything else is audible as a tick and
        // invisible to every counter. Kept at debug level, capped.
        if (this.nodes.length) {
            const prevEnd = this.nodes[this.nodes.length - 1].endCtx;
            // junction alignment: a crossfaded node starts preS EARLY by design,
            // so compare the junction it lands on, not its start time
            const gapSmp = ((xfPrev ? when + preS : when) - prevEnd) * this.ctx.sampleRate;
            this._seamLog = this._seamLog || [];
            if (this._seamLog.length < 24) {
                const tag = Math.abs(gapSmp) > 24000 ? ' (hole/restart, expected)'
                          : xfPrev ? ' (xf)' : rampIn ? ' (ramped)' : '';
                this._seamLog.push(Math.round(gapSmp * 100) / 100);
                console.debug('SegmentAudioFeed seam[' + this._seamLog.length + ']: '
                    + gapSmp.toFixed(2) + ' samples' + tag);
            }
        }
        this.nodes.push(node);
        const self = this;
        src.onended = function () {
            const i = self.nodes.indexOf(node);
            if (i >= 0) self.nodes.splice(i, 1);
            try { g.disconnect(); } catch (e) { /* already detached */ }
            self._pump(); // audio-thread wake source, immune to timer throttling
        };
    }

    // ---- drift (single mechanism: whole-buffer schedule-time correction) ---

    _sampleDrift(el) {
        if (this.anchor === null) return;
        if (el.paused || el.seeking || el.readyState < 3 || el.playbackRate !== 1) return;
        // media time currently audible at the speakers
        const pair = this._clockPair(el);
        // a run started on the element clock moves onto the frame clock once
        // that runs: the anchor stays, and what it was off by reads as drift,
        // which the steps take out at the next junctions
        if (pair.exact && !this.anchor.exact) {
            this.anchor.exact = true;
            this.driftSamples = [];
            this._driftLog = [];
        }
        // read on the clocks the anchor is on, or not at all
        if (pair.exact !== !!this.anchor.exact) return;
        const audible = this.anchor.mediaAt + (pair.ctx - this.anchor.ctxAt);
        const drift = pair.media - audible; // positive: audio late
        this.driftSamples.push(drift);
        if (this.driftSamples.length > 5) this.driftSamples.shift();
        // the long log the fine tracking reads; a new anchor (a run start, a
        // flush, a resync) starts it again, a correction shifts it (below)
        if (this._driftLogAnchor !== this.anchor) { this._driftLog = []; this._driftLogAnchor = this.anchor; }
        const now = this.ctx.currentTime;
        // never null here: the anchor is set, and the first one seen gives the log its first array (above)
        const log = /** @type {{ t: number, d: number }[]} */ (this._driftLog);
        log.push({ t: now, d: drift });
        while (log.length && log[0].t < now - FINE_WINDOW_S) log.shift();
    }

    // The offset now and how fast it moves (seconds per context second), from
    // a least-squares line through the drift log: one reading carries the
    // context clock's render quantum (128 samples, about 0.8 ms of spread)
    // and the line takes that out, where the median of the last few kept
    // most of it. null while the log spans too little time.
    _fineDrift() {
        const L = this._driftLog;
        if (!L || L.length < 6 || L[L.length - 1].t - L[0].t < FINE_MIN_SPAN_S) return null;
        let st = 0, sd = 0;
        L.forEach(function (p) { st += p.t; sd += p.d; });
        const mt = st / L.length, md = sd / L.length;
        let num = 0, den = 0;
        L.forEach(function (p) { num += (p.t - mt) * (p.d - md); den += (p.t - mt) * (p.t - mt); });
        const slope = den > 0 ? num / den : 0;
        return { d: md + slope * (L[L.length - 1].t - mt), slope: slope };
    }

    // a correction of c seconds (positive: the audio moved earlier) lowers
    // every logged drift by c, so the log stays on the anchor it describes
    _shiftDriftLog(c) {
        if (this._driftLog) this._driftLog.forEach(function (p) { p.d -= c; });
    }

    _medianDrift() {
        if (this.driftSamples.length < 3) return 0;
        const s = this.driftSamples.slice().sort(function (a, b) { return a - b; });
        return s[Math.floor(s.length / 2)];
    }

    _maybeCorrect() {
        if (this.anchor === null || this.driftSamples.length < 3) return;
        if (this.nextT === null || this.nextCtx === null) return;
        const d = this._medianDrift();
        if (Math.abs(d) <= (this.anchor.exact ? DEADBAND_EXACT_S : DEADBAND_S)) { this._fineCorrect(); return; }
        if (Math.abs(d) > HARD_RESYNC_S) { this._hardResync('drift ' + (d * 1000).toFixed(0) + 'ms'); return; }
        // one bounded schedule-time step, applied at the NEXT junction by the
        // scheduler; all N channels of every chunk move together by
        // construction, so inter-channel phase coherence cannot break
        const step = Math.max(-STEP_MAX_S, Math.min(STEP_MAX_S, d));
        if (step > 0) {
            // audio late: skip step of content at the junction. Moving nextT
            // into the next chunk makes _schedule play it from that inner
            // offset (trimmed head, 3 ms fade); the junction ctx time stays
            this.nextT += step;
            this.anchor.ctxAt -= step;   // future content plays step earlier
        } else {
            // audio early: edge-faded micro gap at the junction
            this.nextCtx += -step;
            this.anchor.ctxAt += -step;  // future content plays step later
            this._forceFade = true;
        }
        this.counters.steps++;
        this.driftSamples = [];
        this._shiftDriftLog(step);
    }

    // FINE TRACKING: bring the offset back to zero and hold it there, a few
    // samples at a time. The move is made where the next chunk is placed
    // (nextCtx), so it lands at a junction, and a junction is a crossfade of
    // identical content that _startNode keeps for a partner up to 1 ms off:
    // there is no fade, no gap and no skipped content, only the two copies
    // under the crossfade a few samples apart (8 samples at most, 167 us). As
    // with the steps, every channel of a chunk moves together and nothing is
    // resampled. Within the deadband the step above never acted, so an offset
    // stayed wherever it had drifted to, up to 20 ms, and the 5 ms step took a
    // 20 ms offset only to 15 ms (GStreamer's audiobasesink, for comparison,
    // corrects its skew back to zero). A clock 17 ppm off moves 34 us per 2 s
    // chunk, about 1.6 samples, which this takes out as it accrues.
    _fineCorrect() {
        if (this.anchor === null || this.nextCtx === null) return;   // _maybeCorrect has checked; here for the types
        const now = this.ctx.currentTime;
        if (this._fineAt != null && now - this._fineAt < FINE_EVERY_S && now >= this._fineAt) return;
        // at most one correction per chunk placed: while the junction waits
        // (a late segment, a decode on its way) they would pile up on the
        // same junction, and past the 1 ms the crossfade allows for its
        // partner the chunk joined with a hard gap or overlap instead
        if (this._finePlaced === false) return;
        const est = this._fineDrift();
        if (est === null) return;
        // aimed at the moment the chunk placed next is heard, not at now: the
        // chain is scheduled up to HORIZON_S ahead, and by the time a move made
        // here plays, the clocks have drifted on by slope x that lead. Aimed
        // at now, the sound heard stayed that much behind the correction (0.2
        // ms at 17 ppm and a 12 s lead, 0.7 ms at 60 ppm).
        const lead = Math.max(0, this.nextCtx - now);
        const target = est.d + est.slope * lead;
        if (Math.abs(target) < FINE_DEADZONE_S) return;
        const sr = this.ctx.sampleRate;
        const smp = Math.max(-FINE_MAX_SMP, Math.min(FINE_MAX_SMP, Math.round(FINE_GAIN * target * sr)));
        if (smp === 0) return;
        const c = smp / sr;
        // positive: audio late, so the next chunk is placed c earlier; the
        // anchor follows, so the drift measured from here on is the new one
        this.nextCtx -= c;
        this.anchor.ctxAt -= c;
        this._fineAt = now;
        this._finePlaced = false;
        this.counters.fine++;
        this.counters.fineSmp += smp;
        this._shiftDriftLog(c);
        this.driftSamples = this.driftSamples.map(function (x) { return x - c; });
    }

    _hardResync(reason) {
        this.counters.resyncs++;
        // Field forensics: a resync burst empties driftSamples every time, so
        // by the moment a beacon samples stats() the median reads 0 and the
        // burst's cause is invisible (session jzat56, 46 resyncs, drift=0 in
        // every sample). Keep the last few resyncs' reason and magnitude.
        const el0 = this.getElement();
        (this._lastResyncs = this._lastResyncs || []).push({
            reason: reason || 'drift',
            driftMs: Math.round(this._medianDrift() * 1000),
            elT: el0 ? Math.round(el0.currentTime * 100) / 100 : null,
            ctxT: Math.round(this.ctx.currentTime * 100) / 100,
        });
        if (this._lastResyncs.length > 8) this._lastResyncs.shift();
        console.debug('SegmentAudioFeed: hard resync #' + this.counters.resyncs
            + ' (' + (reason || 'drift') + ') drift=' + (this._medianDrift() * 1000).toFixed(1) + 'ms');
        this._flush(RAMP_S);
        this.state = 'running';
        this.driftSamples = [];
        this._pump();
    }

    // ---- flush / degrade / prune -------------------------------------------

    // ONE BUS PER RUN, FADED ONCE AND THROWN AWAY. A flush used to ramp the
    // shared feedBus.gain to zero and schedule it back to one 5 ms after the
    // ramp. A seek runs several flushes close together ('seeking', then the
    // clock-jump rebuild and _resume() as 'playing' arrives), and when the
    // later ones landed after the first one's ramp had ended but before its
    // re-open, the bus stayed at zero: every later chunk was scheduled,
    // anchored and played into a muted bus, with drift near zero and nothing
    // wrong in any counter. Seen on 2026-11-07 in headless, muted Chrome 156 on
    // a 24 s test clip looped by seeking back to 12.25 s, inside an audio
    // chunk: 'seeked' came 16 to 21 ms after 'seeking' and the bus read zero
    // after 8 of 10 of those seeks, through the rest of the pass in all 4
    // followed that far. Seeks to the chunk start ('seeked' within 10 ms) left
    // it at one in 6 of 6. A bare GainNode given the same calls at the same
    // 21 ms spacing re-opened every time, so what made the re-open fail is not
    // known.
    // So nothing re-opens a bus any more. Each run's nodes go through a fresh
    // GainNode (created on the run's first node, _newRunBus); a flush gives it
    // one ramp from the value it has now, anchored at now, drops it, and
    // disconnects it after the fade. The nodes' own crossfades carry on under
    // the fade exactly as they did under the old shared one, and feedBus stays
    // at one. Fading each node's own gain instead was tried and is worse:
    // cancelAndHoldAtTime adds no event at now on a node whose last event is in
    // the past, so the ramp starts from that old event and the gain falls in
    // one sample (rendered in Chrome 156: 1 to 0.03, a click), and nodes that
    // start inside the fade window lose their crossfade.
    _newRunBus() {
        const bus = this.ctx.createGain();
        bus.gain.value = 1;
        if (this.N > 0) {
            bus.channelCount = this.N;
            bus.channelCountMode = 'explicit';
            bus.channelInterpretation = 'discrete';
        }
        bus.connect(this.feedBus);
        return bus;
    }

    // STOP NODES, AND LET GO OF THEM WHEN THEY HAVE ENDED. A source is only
    // processed while it is connected to the destination. One that is stopped
    // and disconnected before the audio thread has got to its stop time never
    // ends, and WebKit keeps it with its buffer for as long as the context
    // lives: 370 such buffers held 1.1 GB, a garbage collection freed none
    // (WebKit 26.4; Safari 27.3 does end such a source). A timer cannot tell
    // when that moment is, since the context's clock may run slower than the
    // wall clock or stand still. The ended event can, and it also comes for a
    // node stopped before its start.
    // bus: the run's GainNode, disconnected after the last of its nodes.
    /** @param {FeedNode[]} nodes @param {GainNode|null} bus @param {number} [stopAt] context time, now when left out */
    _endNodes(nodes, bus, stopAt) {
        const self = this;
        let left = nodes.length;
        const off = function (n) { try { n.disconnect(); } catch (e) { /* already detached */ } };
        if (!left) { if (bus) off(bus); return; }
        this._ending += left;
        nodes.forEach(function (n) {
            n.src.onended = function () {
                n.src.onended = null;
                off(n.gain);
                if (--left === 0 && bus) off(bus);
                if (--self._ending === 0 && self.destroyed) off(self.feedBus);
            };
            try { n.src.stop(stopAt || 0); } catch (e) { /* already stopped */ }
        });
    }

    // atCtx: the fade starts at that context time rather than now (the hand-
    // over, _degrade); what is scheduled plays on unchanged until then.
    // Returns the context time the fade starts at. A flush while the breaker
    // holds (_degrade) ends the sound the feed had in hand sooner than
    // planned (a seek, a pause), so the hand-over comes with it.
    _flush(fadeS, atCtx) {
        const now = this.ctx.currentTime;
        const t0 = atCtx != null && atCtx > now ? atCtx : now;
        const holding = this._holding;
        if (holding) { clearTimeout(holding.timer); this._holding = null; }
        const bus = this.runBus;
        this.runBus = null;
        if (bus) {
            const p = bus.gain;
            try {
                // this bus's gain has never moved from its initial one, so its value is exact
                p.setValueAtTime(p.value, t0);
                if (fadeS > 0) p.linearRampToValueAtTime(0, t0 + fadeS);
                else p.setValueAtTime(0, t0);
            } catch (e) { /* already detached */ }
        }
        const nodes = this.nodes;
        this.nodes = [];
        this._endNodes(nodes, bus, t0 + fadeS + 0.002);
        this.anchor = null;
        this.runFirstCtx = null;
        this.nextT = null;
        this.nextCtx = null;
        this._frontWaitSince = null;   // the next start waits afresh
        this._pfWaitFrom = null;       // for the frame clock too
        // A fade asked for at the junction of the run that is gone (a hole
        // jumped, a drift step) is not this one's: left set, it faded the
        // second node of the next run in from silence against the first
        // one's hard end, a 3 ms dip (tests/player-audio,
        // chromium-outage-then-back, after the hand-back).
        this._forceFade = false;
        if (holding && !this.destroyed) this._handOver(t0, fadeS);
        return t0;
    }

    // OPEN THE BREAKER: the feed stops fetching, decoding and scheduling,
    // and tries again with one segment at a time (_armProbe). permanent: it
    // hands the sound over to the page's element path for good, with no
    // probe (the page's own decision, or a manifest it cannot read).
    // Before, it handed over for good every time: three segments failing in
    // a row turned it off until the page was reloaded, and on Safari the
    // element path it degrades to is silent (dash.js dropped the audio set
    // there).
    //
    // HOLD BEFORE HANDING OVER. What is already scheduled and plays on
    // without a gap from now is good sound, decoded before the failures,
    // and usually seconds of it (HORIZON_S): it plays on, and the first
    // probe comes while it does. A probe that decodes in that time closes
    // the breaker with nothing handed over and nothing cut (_close): a
    // decoder that failed for a few seconds costs no sound at all
    // (tests/player-audio, decoder-broken-then-back). Only when the sound in
    // hand runs out with the breaker still open is the sound handed over
    // (_commit), at the end of what was scheduled: the feed's sound fades
    // out over HANDOVER_FADE_S while the page fades its element path in
    // over the same span (onDegrade). Before, the feed was cut at once, and
    // up to HORIZON_S of good sound before a failed segment was lost with
    // it (tests/player-audio, outage-permanent).
    _degrade(reason, permanent) {
        if (this.destroyed) return;
        const now = this.ctx.currentTime;
        if (permanent && !this._permanent) {
            this._permanent = true;
            if (this._probeTimer) { clearTimeout(this._probeTimer); this._probeTimer = null; }
            this._probeToken = null;
            this._probeAt = null;
            clearInterval(this._pumpTimer);
            this._pumpTimer = null;
            this.detach();
        }
        if (this.degraded) {
            // open already (a probe may be on its way): only a hand-over for
            // good changes anything
            if (permanent) {
                this.breaker = 'open';
                this.degradeReason = reason;
                if (this._holding) this._commit(now);
                this._emitStatus();
            }
            return;
        }
        this.degraded = true;
        this.breaker = 'open';
        this.degradeReason = reason;
        console.warn('SegmentAudioFeed: ' + (permanent ? 'handing the sound over to the element audio path for good'
            : 'stopping after decode failures; the sound already scheduled plays on while a probe tries again')
            + ' (' + reason + ')');
        // The pump timer runs on for the clock watch alone (_pump,
        // _watchClock), except when the sound is handed over for good
        // (stopped above).
        if (this._wakeTimer) { clearTimeout(this._wakeTimer); this._wakeTimer = null; }
        // A breaker that opens again soon after a probe closed it goes on at
        // the pace the probes had reached; one that held for a while starts
        // again from PROBE_FIRST_S.
        const t = performance.now();
        if (this._closedAt !== null && t - this._closedAt < PROBE_STABLE_S * 1000) this._probeLevel++;
        else this._probeLevel = 0;
        this._recovering = false;
        if (this._handedOver) {
            // the element path has had the sound since an earlier hand-over
            // (this ends a recovery that had not started a run yet)
            this._flush(0);
        } else {
            const end = permanent ? now : this._audibleEnd(now);
            const from = Math.max(now, end - HANDOVER_FADE_S);
            if (from - now > HANDOVER_LEAD_S) {
                const self = this;
                this._holding = { from: from, timer: setTimeout(function () { self._commit(from); },
                    (from - now - HANDOVER_LEAD_S) * 1000) };
            } else this._commit(from);
        }
        if (!this._permanent) this._armProbe(this._probeDelayMs());
        this._emitStatus();
    }

    // HAND THE SOUND OVER at context time atCtx (or now, if that has
    // passed): the feed's sound fades out from there (_flush) and the page
    // fades its element path in over the same span (_handOver).
    _commit(atCtx) {
        if (this._holding) { clearTimeout(this._holding.timer); this._holding = null; }
        if (this.destroyed || this._handedOver) return;
        const t0 = this._flush(HANDOVER_FADE_S, atCtx);
        this._handOver(t0, HANDOVER_FADE_S);
    }

    _handOver(atCtx, fadeS) {
        this._handedOver = true;
        this.counters.handovers++;
        console.warn('SegmentAudioFeed: the sound goes to the element audio path at context '
            + atCtx.toFixed(3) + ' s (' + this.degradeReason + ')');
        this.onDegrade(this.degradeReason, { atCtx: atCtx, fadeS: fadeS });
        this._emitStatus();
    }

    // A GAP IN THE SCHEDULED CHAIN THAT MAY BE FILLED NOW. While the decoder
    // failed, chunks were given up and the junction jumped over them as a
    // hole (_schedule), scheduling the sound after them. When a probe then
    // shows the decoder works, those chunks are decoded again (_close), but
    // the junction has passed them. So the chain is cut back to its first
    // gap still ahead: what is scheduled after the gap is stopped before it
    // plays, and the junction, which may have moved on past the gap with
    // nothing scheduled (onto a fetch in flight), returns to the gap's
    // start, where the scheduler goes on with the chunks decoded again,
    // crossfaded onto the sound before the gap as at any junction. Only
    // with time before the gap for the junction's own wait and, unless the
    // chunk at the gap is decoded already, one decode as this device has
    // timed them; otherwise the hole stays. The margin is the junction's
    // own (HOLE_WAIT_SLACK_S) by construction, not by choice: once cut back,
    // the junction waits for the chunk at the gap only while more than that
    // is in hand (_schedule), so a cut with less would be given up at once,
    // and a larger margin leaves gaps the junction could have filled. When
    // the decode lands later than timed, the junction gives the chunk up and
    // goes on with the chunks after the gap, decoded already since they
    // were scheduled: the same hole as without the cut. Without this a
    // decoder that failed for eight seconds left four seconds of silence
    // although it worked again well before them (tests/player-audio,
    // decoder-broken-then-back); with the junction's margin before 40d0c90,
    // 0.5 s wider, a decoder back 0.77 s before the gap left the same four
    // seconds (decoder-back-just-before-gap).
    _cutChainAtGap(now) {
        if (this.anchor === null || !this.nodes.length) return;
        const end = this._audibleEnd(now);
        if (end - now <= HOLE_WAIT_SLACK_S) return;
        const keep = [], drop = [];
        for (let i = 0; i < this.nodes.length; i++)
            (this.nodes[i].ctxStart > end + 0.001 ? drop : keep).push(this.nodes[i]);
        // nothing scheduled after the gap, and the junction at its start
        // nextCtx is set while the anchor is (_flush clears both)
        if (!keep.length || (!drop.length && /** @type {number} */ (this.nextCtx) <= end + 0.001)) return;
        const last = keep[keep.length - 1];
        if (last.endT === undefined) return;
        // and only for a chunk at the gap that can be decoded now: one whose
        // bytes failed stays a hole, and the junction is better where it is
        const self = this;
        const fill = this.ring.some(function (c) {
            return c.epoch === self.playEpoch && Math.abs(c.t - last.endT) <= JOIN_TOL_S
                && c.seg.phase !== 'failed' && c.seg.phase !== 'refetch';
        });
        if (!fill) return;
        if (end - now <= HOLE_WAIT_SLACK_S + (this._decodedNear(last.endT) ? 0 : this._decodeCostS)) return;
        this._endNodes(drop, null);
        this.nodes = keep;
        this.nextT = last.endT;
        this.nextCtx = last.endCtx;
        this._forceFade = false;
        // The corrections made since `last` was placed (fine ones and steps)
        // moved the anchor and the junction together; the junction is now
        // back at `last`, so the anchor must be too. Left in the anchor they
        // were lost for good: the drift is read from the anchor, so it never
        // showed them again (a 90 ppm clock through a decoder outage kept
        // about 1 ms off for the rest of the run). Every node is placed on
        // the anchor's map, so `last` gives the anchor it was placed with.
        const back = (last.endCtx - (last.endT - this.anchor.mediaAt)) - this.anchor.ctxAt;
        if (Math.abs(back) * this.ctx.sampleRate >= 0.5 && Math.abs(back) < 0.05) {
            this.anchor.ctxAt += back;
            this._shiftDriftLog(-back);
            this.driftSamples = this.driftSamples.map(function (x) { return x + back; });
        }
        console.log('SegmentAudioFeed: chain cut back to its gap at media ' + last.endT.toFixed(3)
            + ' s, to fill it with chunks decoded again');
    }

    // The context time at which the sound already scheduled runs out: the
    // end of the nodes that play on without a gap between them, from now or,
    // while a run has not started yet, from its first node. The lead
    // between a run's start and its first node (START_LEAD_S, or a start
    // placed later) is not a gap: nothing before it belongs to the run.
    // Counting it as one handed the sound over at once when the breaker
    // opened in that lead, and cut seconds of good sound already scheduled
    // (tests/player-audio, outage-at-start).
    _audibleEnd(now) {
        let end = now;
        if (this.runFirstCtx !== null && this.runFirstCtx > now) end = this.runFirstCtx;
        for (let i = 0; i < this.nodes.length; i++) {
            const n = this.nodes[i];
            if (n.ctxStart > end + 0.001) break;
            if (n.endCtx > end) end = n.endCtx;
        }
        return end;
    }

    _probeDelayMs() {
        return Math.min(PROBE_MAX_S, PROBE_FIRST_S * Math.pow(2, this._probeLevel)) * 1000;
    }

    _armProbe(ms) {
        if (this._probeTimer) clearTimeout(this._probeTimer);
        const self = this;
        this._probeAt = performance.now() + ms;
        this._probeTimer = setTimeout(function () {
            self._probeTimer = null;
            self._probe();
        }, Math.max(0, ms));
    }

    // THE PROBE: one segment, fetched (self-fetch) or taken from what dash.js
    // has loaded for the element, and decoded. The segment is the one that
    // plays PROBE_LEAD_S plus two decodes after the playhead, so it is the
    // sound about to be needed and, if it decodes, it is in hand for the run
    // that follows. While the picture does not move nothing is tried and the
    // pace is kept. Only one probe is ever on its way, and none while one
    // is due: nothing but this and the pump's clock watch (_watchClock)
    // runs while the sound is handed over.
    _probe() {
        if (this.destroyed || this._permanent || this.breaker !== 'open') return;
        const el = this.getElement();
        if (!el || el.paused || el.seeking) { this._armProbe(this._probeDelayMs()); return; }
        this.breaker = 'probing';
        this.counters.probes++;
        this._emitStatus();
        const playhead = this._masterTime(el);
        this._prune(playhead);
        const target = playhead + PROBE_LEAD_S + 2 * this._decodeCostS;
        const self = this;
        const token = {};
        this._probeToken = token;
        let timer = /** @type {number|null} */ (null);
        const timeout = new Promise(function (_, rej) {
            timer = setTimeout(function () { rej(new Error('probe timed out after ' + PROBE_TIMEOUT_MS + 'ms')); }, PROBE_TIMEOUT_MS);
        });
        const got = this.selfFetchAudio ? this._probeFetch(target) : Promise.resolve(this._probeEntry(target));
        Promise.race([got.then(function (entry) {
            if (self._probeToken !== token) return null;
            return self._probeDecode(entry);
        }), timeout]).finally(function () { if (timer) clearTimeout(timer); })
            .then(function (ok) { self._probeDone(token, ok, null); },
                  function (err) { self._probeDone(token, false, err); });
    }

    // Chromium route: the ring chunk dash.js has loaded that plays at target,
    // or the first after it, or null.
    _probeEntry(target) {
        let best = /** @type {RingEntry|null} */ (null);
        for (let i = 0; i < this.ring.length; i++) {
            const c = this.ring[i];
            if (c.epoch !== this.playEpoch || c.t + c.dur <= target) continue;
            if (!best || c.t < best.t) best = c;
        }
        return best;
    }

    // Self-fetch route: the segment that plays at target, downloaded and
    // taken into the ring (_onFrag). The manifest is read again first when
    // the addressing in hand does not reach target (a live window has moved
    // on while the sound was handed over) or there is none, and the init is
    // fetched when there is none. Resolves to the ring entry, or null when
    // the bytes are the same as a copy that has already failed (_onFrag
    // drops them).
    _probeFetch(target) {
        const self = this;
        const ready = this._sf && this._sfSegAt(target) ? Promise.resolve()
            : (this._sfLoad(this.mp) || Promise.reject(new Error('dash.js has no source')));
        // the Period of the segment at target, whose init the probe needs
        const perAt = function () {
            const sf = /** @type {Loose|null} */ (self._sf);
            const g0 = sf && self._sfSegAt(target);
            return sf && g0 && sf.periodOf ? sf.periodOf(g0.n) : null;
        };
        return ready.then(function () {
            // an init that could not be read is fetched again: a copy that
            // differs is a new start of the stream (_onFrag), and the same
            // bytes fail the probe in _probeDecode without a decode
            const per = perAt();
            const init = self._initFor(self.epoch, per ? per.pk : '');
            return init && !self._initUnreadable(init) ? null : self._sfLoadInit(per);
        }).then(function () {
            const per = perAt();
            if (self._initUnreadable(self._initFor(self.epoch, per ? per.pk : ''))) throw new Error('the audio init cannot be read');
            const g = self._sf && self._sfSegAt(target);
            if (!g) throw new Error('the manifest has no segment at ' + target.toFixed(2) + ' s');
            // bytes the feed holds already, and that have not failed, are
            // not downloaded again
            const have = self._entryFor(self._key(self.epoch, g.t));
            if (have && have.seg.phase !== 'failed' && have.seg.phase !== 'refetch') return have;
            const epoch = self.epoch;
            const url = /** @type {Loose} */ (self._sf).aMedia(g.n);   // g was found in it
            let fromCache = false;
            return fetch(url, { cache: 'no-store' }).then(function (resp) {
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                fromCache = SegmentAudioFeed._fromCache(resp);
                return resp.arrayBuffer();
            }).then(function (ab) {
                if (self.destroyed || epoch !== self.epoch) return null;
                // the feed back would otherwise download it again (_sfEnsure)
                const sg = self._segAt(epoch, g.t, g.d);
                sg.n = g.n;
                sg.asked = true;
                const key = sg.key;
                const before = self._entryFor(key);
                const per = self._sf && self._sf.periodOf ? self._sf.periodOf(g.n) : null;
                self._onFrag({ request: { mediaType: 'audio', type: 'MediaSegment', selfFetched: true,
                                          representationId: '0', startTime: g.t, duration: g.d,
                                          mediaStartTime: SegmentAudioFeed._mediaStart(g.t, per),
                                          period: per ? per.pk : null, pStart: per ? per.start : null,
                                          last: self._sf != null && self._sf.lastNs.indexOf(g.n) >= 0,
                                          url: url, fromCache: fromCache },
                               response: ab });
                const entry = self._entryFor(key);
                return entry && entry !== before ? entry : null;
            });
        });
    }

    // The self-fetched segment that plays at media time t, as { n, t, d },
    // or null when the addressing in hand does not reach it.
    _sfSegAt(t) {
        const sf = this._sf;
        if (!sf) return null;
        if (sf.segs && sf.segs.length) {
            for (let i = 0; i < sf.segs.length; i++) {
                const g = sf.segs[i];
                if (g.t + g.d > t) return g;
            }
            return null;
        }
        if (!sf.segDur) return null;
        const el = this.getElement();
        const n = sf.aStart + Math.max(0, Math.floor((t - sf.p0) / sf.segDur));
        if (el && isFinite(el.duration) && el.duration > 0
            && n > sf.aStart + Math.max(0, Math.ceil(el.duration / sf.segDur) - 1)) return null;
        return { n: n, t: sf.p0 + (n - sf.aStart) * sf.segDur, d: sf.segDur };
    }

    // Decodes the probe's chunk, behind its predecessor when the ring has it
    // and its bytes have not failed. A chunk whose bytes have failed already
    // is not decoded again: the probe has failed. What decodes warm is kept
    // (_storeDecoded) for the run that follows. Resolves true when the chunk
    // decodes to a buffer the scheduler can place: the stream's channel
    // count, and on the decodeAudioData route every sample the containers
    // say it holds (_fewestDecodedSmp; the WASM backend counts them itself
    // and throws). A decode that stopped short is placed by the feed, but it
    // says the bytes are damaged, not that the decoder works.
    //
    // A PROBE IS JUDGED ON ITS OWN CHUNK. The predecessor in front of it is
    // often one nobody has decoded: on the Chromium route dash.js goes on
    // loading audio while the sound is handed over. When the pair fails in
    // a way that may be the predecessor's (any failure of a decodeAudioData
    // pair, which does not say which half it could not read, or
    // err.predecessor from the WASM backend), the chunk is decoded once
    // more alone, as _decodeChunk does, and the probe is judged on that.
    // Before, a damaged predecessor failed a probe whose own segment was
    // good, and the sound stayed on the element path for another backoff
    // period, up to PROBE_MAX_S (tests/player-audio,
    // chromium-outage-ends-before-probe).
    _probeDecode(entry) {
        if (!entry) throw new Error('no new bytes to probe with');
        const key = this._key(entry.epoch, entry.t);
        const sg = entry.seg;
        if (sg.phase === 'failed' || sg.phase === 'refetch') throw new Error('the bytes at ' + entry.t.toFixed(2) + ' s have failed already');
        const init = this._initFor(entry.epoch, entry.pk);
        if (!init) throw new Error('no audio init');
        if (this._initUnreadable(init)) throw new Error('the audio init cannot be read');
        const i = this.ring.indexOf(entry);
        const prev = i >= 0 && !sg.alone ? this._contiguousPrev(i) : null;
        const self = this;
        return this._probeDecodeWith(entry, key, init, prev).catch(function (err) {
            if (!prev || self.destroyed || sg.entry !== entry
                || (self.decodeBackend && !(err && err.predecessor))) throw err;
            console.warn('SegmentAudioFeed: the probe failed behind its predecessor ('
                + ((err && (err.message || err.name)) || err) + '); decoding it alone');
            sg.alone = true;
            return self._probeDecodeWith(entry, key, init, null);
        });
    }

    _probeDecodeWith(entry, key, init, prev) {
        const self = this;
        const startedAt = performance.now();
        const sg = entry.seg;
        this._decodeStarted(sg);
        return this._decodeCall(entry, prev, init).then(function (r) {
            self._decodeEnded(sg);
            const ab = r && r.buffer;
            const sr = (ab && ab.sampleRate) || self.ctx.sampleRate;
            if (!ab || (self.N && ab.numberOfChannels !== self.N)
                || (!self.decodeBackend && ab.length < self._fewestDecodedSmp(prev ? [prev, entry] : [entry], sr)))
                throw new Error('the probe decoded to ' + (ab ? ab.numberOfChannels + ' channels, ' + ab.length + ' samples' : 'nothing'));
            self._decodeCostS += 0.3 * ((performance.now() - startedAt) / 1000 - self._decodeCostS);
            if (self.destroyed || sg.entry !== entry) return true;
            // Kept only when decoded warm (or at the stream's start). A cold
            // one lies too close to the playhead to be decoded warm again
            // once its predecessor arrives (_coldDeadlineS), and its
            // discarded front was then played as a gap after the hand-back
            // (tests/player-audio, decoder-broken-long); the feed decodes it
            // warm itself once it runs.
            const used = prev && !(r.prevUsed === false) ? prev : null;
            if (used || self._atStreamStart(entry)) self._storeDecoded(entry, used, init, ab, key, r.silencedSmp || 0);
            return true;
        }, function (err) {
            self._decodeEnded(sg);
            // bytes that cannot be decoded are not decoded again, by a
            // probe or by the feed once back; a decoder's own fault says
            // nothing about them
            const own = self.decodeBackend ? !!(err && err.damaged && !err.predecessor)
                : !prev && !!(err && err.name === 'EncodingError');
            if (own && sg.entry === entry) self._markBad(entry, sg);
            if (self.decodeBackend && err && err.init) self._badInit = init.bytes;
            throw err;
        });
    }

    // True for an init whose bytes the WASM backend could not read (err.init).
    _initUnreadable(init) {
        return !!(this._badInit && init && this._sameBytes(init.bytes, this._badInit));
    }

    _probeDone(token, ok, err) {
        if (this.destroyed || this._probeToken !== token) return;
        this._probeToken = null;
        if (this._permanent || this.breaker !== 'probing') return;
        if (ok) { this._close(); return; }
        console.warn('SegmentAudioFeed: probe ' + this.counters.probes + ' failed ('
            + ((err && (err.message || err.name)) || err) + ')');
        this.breaker = 'open';
        this._probeLevel++;
        this._armProbe(this._probeDelayMs());
        this._emitStatus();
    }

    // A PROBE DECODED: the decoder works, and the feed runs again.
    // Chunks given up while the decoder itself failed (not for bytes that
    // cannot be decoded, which stay given up until new bytes come) get a
    // decode again. If the breaker opened while sound was still in hand and
    // that sound still plays (_degrade, holding), the run simply goes on
    // from it: nothing was handed over and nothing is cut. Otherwise the
    // sound stays on the element path until the feed's next run starts
    // (_startNode), where it fades in over HANDOVER_FADE_S while the page
    // fades the element path out (onRecover). That run starts as any start
    // does, once it holds MIN_START_AHEAD_S of decoded sound, placed on the
    // picture's clock to the sample, so the hand-back costs no gap and no
    // doubled sound.
    _close() {
        this.breaker = 'closed';
        this.degraded = false;
        this.strikes = [];
        this._closedAt = performance.now();
        this._probeAt = null;
        const self = this;
        this.segs.forEach(function (sg) {
            if (sg.phase === 'failed' && !sg.bad) self._setPhase(sg, sg.buf ? 'done' : 'due');
            sg.faulted = false;
        });
        // the watchdog and the freeze detector count from here: the pump
        // only watched the clock for a wrap while the breaker was open
        // (_watchClock), and the element clock last seen by the rest of it
        // read as frozen for that long, so the first pump took the sound
        // still in hand for a stall and cut it (tests/player-audio,
        // decoder-broken-then-back)
        this.lastFragAt = performance.now();
        this.lastElTChangedAt = performance.now();
        // The pump timer ran on while the breaker was open (_degrade), on
        // its own phase: restarting it here moved its ticks to the probe's
        // moment.
        console.log('SegmentAudioFeed: probe ' + this.counters.probes + ' decoded; the feed runs again');
        if (this._holding) {
            clearTimeout(this._holding.timer);
            this._holding = null;
            this._cutChainAtGap(this.ctx.currentTime);
            this._emitStatus();
            this._pump();
            return;
        }
        this._recovering = this._handedOver;
        // _lastPumpT is kept: the clock watch read it up to now, and a wrap
        // after its last tick is still seen by the next pump
        this._emitStatus();
        this._flush(0);
        if (this.state !== 'paused') this.state = 'stalled';
        const el = this.getElement();
        if (el && !el.paused) this._resume();
    }

    _prune(playhead) {
        // encoded ring: window around the playhead, on the run the picture
        // shows. A newer run's chunks (downloaded after the manifest showed
        // an encoder restart, while the picture still plays the old run) are
        // on another timeline, which the playhead says nothing about: the
        // earliest NEWER_KEEP of them are kept, the new run's opening that
        // the picture is expected to move to (NEW_RUN_OPENING_S), each
        // holding its compressed bytes (~312 kB per audio segment here).
        // Older runs are dropped when the picture leaves them
        // (_showNewestEpoch), and a run between the two, which the manifest
        // no longer lists and the picture can no longer reach, here.
        const lo = playhead - RING_BACK_S, hi = playhead + RING_AHEAD_S;
        const pe = this.playEpoch;
        const NEWER_KEEP = 8;
        // the ring is time-ascending, so the earliest come first
        let newerSeen = 0;
        const self = this;
        this.ring = this.ring.filter(function (c) {
            const keep = c.epoch === pe ? (c.t + c.dur) >= lo && c.t <= hi
                : c.epoch === self.epoch && ++newerSeen <= NEWER_KEEP;
            if (!keep) self._dropBytes(c.seg);
            return keep;
        });
        // decoded chunks: behind the playhead or far ahead
        // Keep the opening chunks while a looping clip runs out; they were
        // fetched deliberately for the wrap and pruning them here would undo
        // the pre-roll above on the very pass that needs it.
        const el2 = this.getElement();
        const keepHead = !!(el2 && el2.loop && isFinite(el2.duration) && el2.duration > 0
                            && el2.duration - playhead < HORIZON_S);
        this.segs.forEach(function (sg) {
            const rec = sg.buf;
            if (!rec || (keepHead && rec.t < HORIZON_S)) return;
            if (sg.epoch === self.epoch && sg.epoch > pe && sg.entry) return;   // the newest run: kept while its bytes are (above)
            if (rec.t + rec.dur < playhead - 1 || rec.t > playhead + HORIZON_S + 10) {
                sg.buf = null;
                sg.faulted = false;
                // its bytes, if still in the ring, are to be decoded again
                if (sg.phase === 'done') self._setPhase(sg, 'due');
                self._dropIfEmpty(sg);
            }
        });
    }

    // A chunk's bytes leave the ring. What was known about them goes with
    // them: a failure was about bytes the ring no longer holds (new bytes
    // for a chunk still in the ring clear it in _onFrag), a wait for its
    // predecessor will never be resolved, and a download of it again is not
    // waited for. Its decoded sound stays until it is pruned in its turn.
    _dropBytes(sg) {
        sg.entry = null;
        sg.alone = false; sg.faulted = false; sg.waitEnded = false;
        this._cancelRefetch(sg);
        sg.bad = null; sg.tries = 0; sg.bust = false;
        this._setPhase(sg, 'absent');
        this._dropIfEmpty(sg);
    }
}
