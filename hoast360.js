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

import * as dashjs from 'dashjs';
import { WasmOpusBackend } from './dependencies/WasmOpusBackend.js';
import { dvrStartDelta, firstPlayIsLate } from './dependencies/DvrWindow.js';
import { OutputPeakMeter } from './dependencies/OutputPeakMeter.js';
import videojs from 'video.js';
import 'videojs-contrib-dash'
import 'videojs-http-source-selector';
import 'videojs-contrib-quality-levels';
import './dependencies/videojs-xr/plugin.js';
import MatrixMultiplier from './dependencies/MatrixMultiplier.js';
import { zoomMtx, stepsize, minZoomfactor, maxZoomfactor } from './dependencies/HoastZoom.js';
import PlaybackEventHandler from './dependencies/PlaybackEventHandler.js';
import HOASTloader from './dependencies/HoastLoader.js';
import HOASTBinDecoder from './dependencies/HoastBinauralDecoder.js';
import HOASTRotator from './dependencies/HoastRotator.js';
import AmbisonicNormalisation from './dependencies/AmbisonicNormalisation.js';
import SegmentAudioFeed from './dependencies/SegmentAudioFeed.js';
import { isMobileTabletVRDevice } from './dependencies/UserAgentChecker.js';
import { markOpenGopKeyframes } from './dependencies/OpenGopKeyframes.js';
import { probeOpusSupport, CHROME_OPUS_HELP_URL } from './dependencies/OpusProbe.js';
import './css/video-js.css';
import './css/hoast360.css';

"use strict";

// Live streams: start 30 s behind the live edge. ffmpeg writes the live MPD
// non-atomically and announces segments at the edge before they are fully on
// disk, so joining near the edge stalls and gap-jumps on startup. dash.js
// gives an explicit liveDelay precedence over the MPD's
// suggestedPresentationDelay; the setting is ignored for static (VOD) MPDs.
const LIVE_DELAY_S = 30;
const BUILD_TAG = 'rf101';  // diagnostic badge + gl.maxTextureSize. A hand-set
                            // label, not the cache key: index.html's ?v= is a
                            // hash of the bundle. The build stamp that identifies
                            // the exact build is window.HOAST360_BUILD, which is
                            // also logged when the player starts.

// STALL WATCHDOG: how long playback may go without progress (while playing
// and the tab is visible) before the session is treated as dead and
// reloaded. See the watchdog itself, wired up in the constructor, for why
// this can't just react to dash.js's own PLAYBACK_STALLED/BUFFER_EMPTY
// events - those fire for ordinary, self-recovering rebuffering too.
const STALL_RELOAD_MS = 60000;
const LEAVE_FADE_S = 0.03;       // fade-out when the page starts to navigate away
const LEAVE_RESTORE_MS = 5000;   // sound back if the page is still here after this
const LEAVE_RESTORE_SHORT_MS = 1500;   // the same after beforeunload alone
const STALL_CHECK_INTERVAL_MS = 15000;

// SAFETY LIMITER on the output, after the volume: the last thing before the
// speakers, so a programme the page has turned up (setLoudnessGain), or a
// sender far too hot, cannot clip. A DynamicsCompressorNode set up as a
// limiter, not an AudioWorklet: native nodes are what this graph is built
// from. Measured offline on 2026-12-17 in Chrome 159, Firefox 159 and
// Safari 27.2, with a 997 Hz sine (steady, and stepped from -20 to +6 dBFS)
// and with pink-noise bursts like the projection test clips:
//  - Chrome and Safari give identical results. With LIMITER below, the gain
//    is exactly 0 dB on a sine up to -3 dBFS, bursts peaking at -1 dBFS lose
//    0.14 dB, 12 dB of overload comes out at -0.8 dBFS, and no sample of
//    the step gets above 0 dBFS, because the node looks 6 ms ahead.
//  - Firefox's node reduces much more, and reduces bursts that stay below
//    its threshold: at the same settings, bursts peaking at -1 dBFS lose
//    2.5 dB and come out peaking at -4.2. At the highest threshold the API
//    allows, 0 dBFS (LIMITER_GECKO), they lose 0.9 dB, 12 dB of overload
//    comes out at -0.25 dBFS and no sample of the step exceeds 0 dBFS, the
//    nearest Firefox comes to the others. Bursts peaking at -3 dBFS lose
//    0.07 dB there, so the page raises a quiet programme in Firefox only
//    until its peaks reach -3 dBFS (transparentDb, limiterTransparentDb()).
//    Played in Firefox, the projection clip raised by 5.1 dB (peaks at
//    -1.6 dBFS) still dipped by up to 2.9 dB at threshold 0; Chrome's dipped
//    by 0.18 dB at most.
//  - All three delay the sound by 6 ms (LIMITER_LOOKAHEAD_S), which the
//    segment feed adds to the output latency it places the sound by, so the
//    sound stays where it was against the picture.
// The node adds its own makeup gain, (1 / gain at full scale)^0.6 in the
// Web Audio spec's algorithm: 1.14 dB at -2 dBFS and none at 0, measured
// exactly in all three, and taken off again by trimDb. ?nolimiter leaves the
// limiter out.
const LIMITER = { threshold: -2, knee: 0, ratio: 20, attack: 0.003, release: 0.1, trimDb: -1.14, transparentDb: -1 };
const LIMITER_GECKO = { threshold: 0, knee: 0, ratio: 20, attack: 0.003, release: 0.1, trimDb: 0, transparentDb: -3 };
const LIMITER_SET = typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent) ? LIMITER_GECKO : LIMITER;
const LIMITER_LOOKAHEAD_S = 0.006;
// The binaural filters are 256 samples long at 44.1 kHz with their peak in the
// middle, in every order, so the sound leaves them half a filter later. A rig
// recording heard each beep 3.2 to 3.4 ms after its scheduled time with the
// limiter allowed for (OnePlus 5T, 2026-12-30).
const FILTER_DELAY_S = 128 / 44100;
// Released Chromium's MSE ignores the edit list on the live video track, so it
// paints the picture early by the edit's net delay (1.6 to 2.0 s measured on
// live joins; Chromium 537235698, reproduced at mse-edit-list-repro, fixed from
// M159). This was first misread as a ~2 s delay on any Web Audio tap of an
// MSE-fed element. The segment-audio feed places the audio by whatever part of
// that edit the engine does not apply, as measured by EmptyEditProbe
// (SegmentAudioFeed). Firefox honours the edit list and takes the feed all the
// same: only a sound the player schedules itself can be held for the 360
// view's picture (FrameRing.js), and without that it was 49 ms early there
// (studies/av-offset, ffbi, 2027-01-01). An engine whose own decoder fails the
// multichannel probe in initialize(), as Safari's does, decodes with WASM.
// UA-only test: Firefox and WebKit Safari never carry "Chrome/", while every
// Chromium build (Chrome, Brave, Edge, HeadlessChrome) does. window.chrome is
// deliberately NOT required: headless Chromium omits it and would silently
// fall back to the legacy path in test harnesses.
const IS_CHROMIUM = typeof navigator !== 'undefined' && /Chrome\//.test(navigator.userAgent);
const IS_FIREFOX = typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent);
// every browser on an iPhone too
const IS_WEBKIT = typeof navigator !== 'undefined' && !IS_CHROMIUM && !IS_FIREFOX && /AppleWebKit\//.test(navigator.userAgent);

// An on/off item the page adds to the settings menu (the cog), above the
// picture qualities: addSettingsToggle(). A menuitemcheckbox, so screen
// readers hear its state; it reads the state from the page each time the
// menu is built and hands every click back to the page.
const MenuItem = videojs.getComponent('MenuItem');
class SettingsToggleItem extends MenuItem {
    constructor(player, options) {
        super(player, Object.assign({}, options, { selectable: true, multiSelectable: true, selected: !!options.toggle.get() }));
        this.addClass('vjs-settings-toggle');
        if (options.last) this.addClass('vjs-settings-toggle-last');
    }
    handleClick() {
        const t = this.options_.toggle;
        t.set(!t.get());
        this.selected(!!t.get());
    }
}

// The combined-MPD path is driven through this hook, which fires after the
// MediaPlayer is created and before initialize(). It used to run on
// videojs-contrib-dash's own inlined dash.js 4.2.0 rather than the dashjs
// package import; since the webpack alias bundles contrib-dash from source
// (rf31) there is one dash.js, the patched 4.7.4, on every path. NOTE: the
// hook fires on BOTH the combined and the separate-MPD path, so feed
// attachment is gated by the flag the owning instance sets before calling
// src().
videojs.Html5DashJS.hook('beforeinitialize', function (player, mediaPlayer) {
    // PUT THE KEEP-ALIVE TRACK ON THE ELEMENT, NOT THE PROGRAMME. The live
    // manifest carries two audio sets: the ambisonic programme (4 or 16 ch) and
    // a silent stereo keep-alive. The programme is fetched and rendered by the
    // segment feed, never by the element, so whichever set dash.js attaches to
    // the element is only ever there to keep a media session alive. Asking for
    // the 2-channel one makes that explicit rather than accidental.
    //
    // It matters because the element can only be unmuted safely when it carries
    // silence, and unmuting is what earns a Now Playing entry on iOS and a media
    // notification on Android (Chromium creates no media session for a muted
    // element). Safari reached that state by luck, dropping the 16-channel Opus
    // set as undecodable; Chromium decodes it, so without this it attaches the
    // programme and unmuting would play raw ambisonics at the viewer.
    //
    // Done on STREAM_INITIALIZED rather than through
    // setInitialMediaSettingsFor here: the MediaController that stores those
    // settings does not exist until initialize() runs, so the call throws in
    // this hook and a defensive catch hides it. Measured: Chromium kept the
    // 16-channel set, and Safari's stereo selection was its own capability
    // filter dropping Opus, not this code working.
    //
    // Safe on a manifest with no keep-alive set: nothing matches, the selection
    // is left alone, and the mute pin keeps the element muted because the track
    // it finds is not stereo.
    // ONLY WHERE THE FEED FETCHES ITS OWN AUDIO. On the native backend the feed
    // consumes the very audio fragments dash.js loads, so repointing this track
    // takes the programme away from it: measured as N=2, degraded=true,
    // degradeReason "unsupported-channel-count", and silence. The element's
    // audio track IS the ambisonic source there and must not be touched. Only
    // when the feed self-fetches (the WASM path) is the element's track free.
    // KEEP THE OPUS PROGRAMME OFF THE ELEMENT FROM THE START on the WASM path,
    // with a capabilities filter, which runs before dash.js makes its first
    // choice. The repoint below runs only after that choice, and Safari 27.2
    // fails at the first append if the choice was the 16-channel Opus set:
    // MEDIA_ERR_SRC_NOT_SUPPORTED 0.1 s after the manifest loaded, before
    // STREAM_INITIALIZED, and nothing plays (measured 2026-12-19). Safari has
    // so far dropped that set by itself only because ffmpeg spells the codec
    // "opus": isTypeSupported is false for it and true for "Opus", the
    // RFC 6381 spelling (the sample entry, case sensitive) that GPAC writes
    // and FFmpeg will write once pull request 27030 or 27032 is merged. iOS
    // already answers true for "opus". The filter matches either spelling.
    // Read at manifest time, not here: _feedBackend is the owning instance's
    // decision, and on the native backend the element's audio is what the
    // programme falls back on, so it must stay.
    if (mediaPlayer.registerCustomCapabilitiesFilter) {
        mediaPlayer.registerCustomCapabilitiesFilter(function (rep) {
            const h = player.__hoast360;
            if (!h || !h._useSegmentFeed || h._feedBackend !== 'wasm') return true;
            return !/^\s*opus\b/i.test((rep && rep.codecs) || '');
        });
    }
    if (mediaPlayer.on && IS_WEBKIT) {
        // before dash.js's own listener (priority 0), which hands the segment on
        mediaPlayer.on('fragmentLoadingCompleted', function (e) {
            if (!e || !e.request || e.request.mediaType !== 'video' || !(e.response instanceof ArrayBuffer)) return;
            try { e.response = markOpenGopKeyframes(e.response); } catch (err) { /* a damaged segment: the browser judges it */ }
        }, null, { priority: 5000 });
    }
    if (mediaPlayer.on) {
        mediaPlayer.on('streamInitialized', function () {
            try {
                const h = player.__hoast360;
                if (!h || h._feedBackend !== 'wasm') return;
                const tracks = mediaPlayer.getTracksFor('audio') || [];
                let silent = null;
                tracks.forEach(function (t) {
                    if ((t.audioChannelConfiguration || []).indexOf('2') !== -1) silent = t;
                });
                const now = mediaPlayer.getCurrentTrackFor('audio');
                if (silent && silent !== now) mediaPlayer.setCurrentTrack(silent);
            } catch (e) { /* leave dash.js's own choice in place */ }
        });
    }
    mediaPlayer.updateSettings({ streaming: {
        delay: { liveDelay: LIVE_DELAY_S },
        // NEVER RESTORE A REMEMBERED AUDIO TRACK. dash.js persists the last
        // selected track to localStorage and restores it on every later
        // session, per origin. There is exactly one correct audio track here,
        // the ambisonic programme, and the feed selects it by codec and
        // bitrate; the only other set in the manifest is the silent stereo
        // keep-alive. So a remembered choice can only ever be the wrong one,
        // and on the native feed backend restoring it starves the decoder:
        // measured on a Galaxy S25 as 2 channels, degraded,
        // "unsupported-channel-count", and no spatial audio at all, on a build
        // whose own code repoints nothing. It survives reloads, so a viewer who
        // once touched the audio menu stays broken until site data is cleared.
        // Disabling the cache stops both the write and the restore.
        lastMediaSettingsCachingInfo: { enabled: false },
        // Cap SourceBuffer depth so high-bitrate rungs stay within MSE quota. At
        // dash.js defaults, >10 min VOD uses bufferTimeAtTopQualityLongForm = 60 s;
        // 60 s of an 8K/60 Mbps rung is ~450 MB and throws QuotaExceededError, so
        // dash.js thrashes (clear/refill = visible stutter). ~8 s forward keeps 8K
        // well under quota; trades a thinner buffer for smooth top-quality playback.
        buffer: {
            bufferToKeep: 6,
            bufferTimeAtTopQuality: 8,
            bufferTimeAtTopQualityLongForm: 8
        }
    } });
    // KEEP PHONES OFF THE 4K H.264 RUNG. An iPhone Xs plays it, then raises
    // MEDIA_ERR_DECODE or freezes outright, repeatedly, on 2026-08-28. The
    // stream is not the problem: it was measured well inside H.264 level 5.1
    // (78% of MaxFS, 70% of MaxMBPS, 5 of 6 DPB frames). The device is simply
    // out of headroom decoding 3840x1920 while also running a WebGL sphere, 16
    // convolvers and a WASM Opus worker.
    //
    // Only the H.264 ladder and only the engines that have nothing but
    // ManagedMediaSource, which is iOS. An AV1-capable device never sees this
    // AdaptationSet, and the desktops that fall back to H.264 showed none of
    // this. Dropping the rung is better than leaving it selectable: ABR cannot
    // see a hard decode error (it increments no dropped-frame counter), and
    // dash.js's recovery resumes at the same rung and fails again.
    //
    // The cost is 8% of linear resolution. The camera shows a 113.8 degree
    // horizontal slice of the equirect, so at the phone's player box the 2880
    // rung still delivers about 0.92 device pixels per screen pixel against
    // 1.22 for the 4K one, and in landscape neither oversupplies.
    // DEMOTE ON A REAL FAILURE, DO NOT PRE-JUDGE THE DEVICE. An iPhone Xs (A12)
    // cannot sustain the 4K H.264 rung alongside a WebGL sphere, 16 convolvers
    // and a WASM Opus worker; it plays, then raises MEDIA_ERR_DECODE or takes
    // the tab down with it. But every iPhone from the A16 on is also on this
    // ladder, since none of them decode AV1, and those have the headroom. A
    // blanket cap by engine would take 4K away from all of them to protect the
    // oldest, so cap only after the device has actually failed at a rung.
    //
    // ABR cannot do this itself: a hard decode error increments no
    // dropped-frame counter, so DroppedFramesRule never sees it, and dash.js's
    // recovery resumes at the very same rung and fails again, which is the loop
    // this breaks. maxBitrate is computed from the rung that failed rather than
    // hardcoded, so it stays correct across re-encodes.
    if (mediaPlayer.on) {
        mediaPlayer.on('error', function (e) {
            try {
                var code = e && e.error && e.error.code;
                if (code !== 3 && !(e && e.event && e.event.code === 3)) return;   // MEDIA_ERR_DECODE
                var idx = mediaPlayer.getQualityFor('video');
                var reps = mediaPlayer.getBitrateInfoListFor('video') || [];
                var bad = reps[idx];
                if (!bad) return;
                var ceiling = Math.floor(bad.bitrate / 1000) - 1;   // kbps, just under it
                console.warn('HOAST360: decode failed at ' + bad.width + 'x' + bad.height
                    + '; keeping ABR below it until the viewer picks it again');
                mediaPlayer.updateSettings({ streaming: { abr: { maxBitrate: { video: ceiling } } } });
                // The ceiling binds AUTOMATIC selection only. Picking the rung
                // from the quality menu clears it (see _wireQualityLevels), so a
                // device that can in fact manage it is never talked out of it;
                // this only stops ABR from walking back into a rung that just
                // failed and failing again, which is a loop the viewer cannot
                // escape from the menu.
                if (player.__hoast360) player.__hoast360._abrCeilingKbps = ceiling;
            } catch (err) { /* leave the ladder alone if the shape surprises us */ }
        });
    }

    attachManifestRetry(mediaPlayer);
    announceEnd(mediaPlayer);

    var h = player.__hoast360;
    if (h && h._useSegmentFeed) h._attachSegmentFeed(mediaPlayer);
    attachDvrSeekClamp(player);
});

// THE END, AS DASH.JS SEES IT. The element's ended event is not all of it: dash.js
// checks every 200 ms whether the end of the presentation is reached, and when it
// gets there first it stops the element itself (it pauses it and seeks it to the
// end), after which the browser fires no ended event. That happens when the check
// falls into the last few milliseconds, which a manifest ending a little before
// the media has by nature (seen in Safari and Chrome, 2026-12-25). dash.js
// announces both kinds of end with its own playbackEnded event, passed on here as
// a 'hoast360ended' event on the document, for a page that follows shows.
function announceEnd(mediaPlayer) {
    if (!mediaPlayer.on || mediaPlayer.__hoastAnnounceEnd) return;
    mediaPlayer.__hoastAnnounceEnd = true;
    mediaPlayer.on('playbackEnded', function (e) {
        if (e && e.isLast) document.dispatchEvent(new CustomEvent('hoast360ended'));
    });
}

// KEEP A LIVE STREAM'S MANIFEST REFRESHING AFTER A FAILED REFRESH. When a live
// manifest refresh fails, dash.js reports it as an 'error' event and stops
// refreshing: it arms its next refresh only after a manifest that loaded. The
// code is 25 (DOWNLOAD_ERROR_ID_MANIFEST_CODE) when the request and its three
// retries failed, about 1.5 s in all, and 10
// (MANIFEST_LOADER_PARSING_FAILURE_ERROR_CODE) when a response arrived but was
// not a manifest: a captive portal's login page, a proxy's error page sent with
// status 200, an empty body. Without this, either one left the player on its
// last manifest for good: the picture ran to the end of the segments it knew
// and stopped, and a restarted encoder was never seen.
//
// The public MediaPlayer.refreshManifest() would be the way back, but upstream
// (4.7.4, and still 5.3.0) it does nothing after a failed refresh, because the
// failure leaves ManifestUpdater's in-progress mark set. Our dash.js patch
// clears it (see ManifestUpdater.onManifestLoaded); when to retry stays here.
//
// So ask for a refresh again: first after about the manifest's own update
// period, then twice as long after each further failure, up to
// RETRY_MAX_DELAY_S. Each wait is drawn from 0.75 to 1.25 times that, so that
// viewers whose refreshes failed together do not all come back together. At the
// cap a viewer makes on average about 4 requests per 11.5 s (one attempt and
// dash.js's three retries per cycle for code 25, one request for code 10),
// below the 1 request per 2 s of normal polling. 10 s is the cap because a
// known manifest holds about LIVE_DELAY_S (30 s) of segments ahead of the
// playhead: an origin that is back within about 20 s is seen before those run
// out. One that takes longer may be seen only after the picture has stopped,
// and the stall watchdog's reload covers that in a visible tab. The next
// manifest that loads, from this retry or anything else, resets the backoff,
// and dash.js's own polling takes over again.
//
// The retries have no limit, on purpose: a stream that comes back after an hour
// is still picked up, including in a hidden tab, where the stall watchdog does
// not act. They end when a manifest loads or the stream is torn down, and once
// at the cap they cost less than the normal polling of a stream that is up.
// dash.js's own timer can add one burst on top: a play() during the outage
// (PLAYBACK_STARTED) arms it, and its failure is not counted here because a
// retry is already pending. That is one extra refresh per play(), not a loop,
// so it is left alone.
//
// Only for a refresh: both codes also report a FIRST manifest load that failed,
// and that path stays as it was. The handler therefore acts only once this
// MediaPlayer has loaded a dynamic manifest, and forgets it when the stream is
// torn down (reset, dispose, source change).
function attachManifestRetry(mediaPlayer) {
    if (!mediaPlayer.on || mediaPlayer.__hoastManifestRetry) return;
    mediaPlayer.__hoastManifestRetry = true;
    var MANIFEST_DOWNLOAD_ERROR = 25;   // dash.js Errors.DOWNLOAD_ERROR_ID_MANIFEST_CODE
    var MANIFEST_PARSE_ERROR = 10;      // dash.js Errors.MANIFEST_LOADER_PARSING_FAILURE_ERROR_CODE
    var RETRY_MAX_DELAY_S = 10;
    var liveLoaded = false;   // a dynamic manifest has loaded since the last teardown
    var updatePeriodS = 2;    // the last manifest's minimumUpdatePeriod
    var failures = 0;         // refreshes that failed in a row
    var timer = null;

    function cancel() {
        if (timer !== null) { clearTimeout(timer); timer = null; }
    }

    mediaPlayer.on('manifestLoaded', function (e) {
        var mpd = e && e.data;
        liveLoaded = !!(mpd && mpd.type === 'dynamic');
        if (mpd && mpd.minimumUpdatePeriod > 0) updatePeriodS = mpd.minimumUpdatePeriod;
        failures = 0;
        cancel();
    });
    mediaPlayer.on('streamTeardownComplete', function () {
        liveLoaded = false;
        failures = 0;
        cancel();
    });
    mediaPlayer.on('error', function (e) {
        var code = e && e.error && e.error.code;
        if (code !== MANIFEST_DOWNLOAD_ERROR && code !== MANIFEST_PARSE_ERROR) return;
        if (!liveLoaded || timer !== null) return;
        failures++;
        var baseS = Math.min(Math.max(updatePeriodS, 1), RETRY_MAX_DELAY_S);
        var delayS = Math.min(RETRY_MAX_DELAY_S, baseS * Math.pow(2, failures - 1));
        var delayMs = delayS * 1000 * (0.75 + 0.5 * Math.random());
        console.warn('HOAST360: live manifest refresh failed (code ' + code + ', ' + failures
            + ' in a row); asking again in ' + (delayMs / 1000).toFixed(1) + ' s');
        timer = setTimeout(function () {
            timer = null;
            if (!liveLoaded) return;
            try {
                // A callback is required: without one, refreshManifest() calls
                // an undefined callback when no source is attached.
                mediaPlayer.refreshManifest(function () { /* outcome arrives as events */ });
            } catch (err) { /* player reset in the meantime */ }
        }, delayMs);
    });
}

// TELL VIDEO.JS WHERE LIVE IS. Its live UI (the LIVE button and its dot, the
// seek bar's right end and 99 % snap, the End key, LiveTracker's first-play
// catch-up) treats the end of seekable() as where live playback belongs, and
// video.js's own engine keeps that contract by reporting the playlist end minus
// the presentation delay. videojs-contrib-dash has no seekable(), so video.js
// read the element's range, which dash.js sets to [now - timeShiftBufferDepth,
// now]: the instant the encoder is producing, whose segment is not published
// yet, while dash.js plays LIVE_DELAY_S behind it. Clicking LIVE jumped about
// 30 s onto unpublished media, rebuffered about once per 2 s segment and
// settled 4-6 s behind the edge on a 1-4 s buffer, in Chrome, Firefox and
// WebKit alike (measured 2026-10-24), and at the intended delay the dot was
// always grey, inviting the click. This reports the end at dash.js's own target
// delay instead, for as long as the element reports an infinite duration, which
// is as long as video.js treats the stream as live. (dash.js's isDynamic() is
// not the test: it turns false at the switch to a static manifest about 20 s
// before the element's duration does, and in that window the old wall-clock
// end came back and a LIVE click seeked past the end of the media.) The
// element's range is untouched, so dash.js, the browser's seek clamp and
// attachDvrSeekClamp still see the full window.
videojs.Html5DashJS.prototype.seekable = function () {
    const range = this.el_.seekable;
    let delay = 0;
    try {
        if (range.length && this.mediaPlayer_ && this.el_.duration === Infinity) {
            delay = this.mediaPlayer_.getTargetLiveDelay();
        }
    } catch (e) { /* dash.js throws until playback is initialised */ }
    if (!(delay > 0)) return range;
    const start = range.start(0);
    const end = range.end(range.length - 1);
    return videojs.createTimeRanges(start, Math.max(start, end - delay));
};

// KEYBOARD STEPS STOP AT THE LIVE POINT TOO. With the seek bar focused, the
// Right and Up arrows add 5 s to currentTime and PageUp adds 60 s, with no
// upper bound (video.js SeekBar.stepForward and handleKeyDown), while the LIVE
// button, End, a drag to the right end and the number keys all stop at
// liveTracker.liveCurrentTime(), which since the seekable() patch above is
// where dash.js plays. On a live stream a step past it landed at the wall-clock
// edge, whose segments are not published yet, and rebuffered there the way a
// LIVE click did before that patch. This middleware caps every seek video.js
// makes at the live point while the stream is live; VOD seeks pass untouched.
videojs.use('*', function (player) {
    return {
        setCurrentTime: function (t) {
            try {
                const lt = player.liveTracker;
                if (lt && lt.isLive()) {
                    const live = lt.liveCurrentTime();
                    if (isFinite(live) && t > live) return live;
                }
            } catch (e) { /* a failed cap must never block a seek */ }
            return t;
        }
    };
});

// FAILSAFE, not the fix - the fix is -seg_duration 2 at the earshot muxer
// (docker-compose.yml, 2026-08-09). The muxer still rounds video up to the
// next contribution keyframe, so any publisher whose GOP does not divide the
// segment target reopens the trap this guards: a 3 s guest GOP makes 3 s video
// segments against 2 s audio, -window_size counts SEGMENTS, so the video DVR
// window outgrows audio's by ~100 s and dash.js advertises seekable time whose
// audio is pruned. Seeking there wedges playback with NO error: readyState 1,
// buffered empty, video.error null (measured 2026-08-08). With a public guest
// port planned, "our own GOP is correct" is not a property we control.
//
// The clamp: read BOTH SegmentTimelines from the live manifest and bump any
// seek below the later timeline's start up to it (+margin for the segment
// being pruned right now). A mismatched publisher then degrades to a shorter
// usable DVR instead of a silent hang.
//
// From the MANIFEST, not from dash.js's accounting, and that is a measured
// decision: the first version asked getCurrentDVRInfo('audio')/('video') and
// the inlined dash.js 4.2 build returned nothing for audio, so the clamp saw
// only the video start and bumped a doomed seek to a different doomed time
// (t=5 -> t=80.79, still ~90 s inside the dead zone, still readyState 1).
// The manifest is ground truth: inside one Period both <SegmentTimeline> starts
// share one media timeline origin, so (audioStart - videoStart) is the
// dead-zone width, offset-free, and element seekable.start() is video-derived
// (that asymmetry IS the bug), so safe = seekable.start + delta + margin. The
// reading is dvrStartDelta (dependencies/DvrWindow.js), which takes the first
// Period only.
//
// Under PACKAGER=gpac the trap itself does not exist: GPAC's window is a length
// of time, the same for every track, and the sound started later than the
// picture in 9 of 1240 saved live manifests, by one segment (2026-12-25).
//
// The fetch is same-origin, ~2 KB, cached for 3 s, and asynchronous: the first
// application uses the cached delta, the refreshed one re-applies. A second
// 'seeking' event fired by our own correction lands at/above the safe point,
// so it cannot loop, and every failure path leaves the seek untouched.
function attachDvrSeekClamp(player) {
    if (player.__dvrClampAttached) return;   // hook can re-fire on src changes
    player.__dvrClampAttached = true;
    var el = player.el() && player.el().querySelector('video');
    if (!el) return;
    var MARGIN_S = 4;            // two audio segments: clear of the pruning edge
    var cachedDelta = null;      // audioStart - videoStart, seconds; null = unknown
    var lastFetch = 0;

    function applyClamp() {
        try {
            if (cachedDelta === null || cachedDelta <= 0) return;   // audio covers video: nothing to guard
            if (!el.seekable.length) return;
            var safe = el.seekable.start(0) + cachedDelta + MARGIN_S;
            // A target past the seekable end cannot be reached: the element
            // moves such a seek back to the end, that fires 'seeking' again,
            // and the clamp would repeat it without end (seen 2026-12-26 with
            // the old multi-Period reading: 1525.88 -> 1596.63 over and over).
            if (!(safe < el.seekable.end(el.seekable.length - 1))) return;
            if (el.currentTime < safe) el.currentTime = safe;
        } catch (e) { /* a failed clamp must never break a working seek */ }
    }

    el.addEventListener('seeking', function () {
        if (el.duration !== Infinity) return;              // live only; VOD durations are finite
        applyClamp();                                      // immediate, from the cached delta
        var now = Date.now();
        if (now - lastFetch < 3000) return;
        lastFetch = now;
        try {
            fetch(player.currentSrc(), { cache: 'no-store' })
                .then(function (r) { return r.text(); })
                .then(function (x) { cachedDelta = dvrStartDelta(x); applyClamp(); })
                .catch(function () { /* keep the previous delta */ });
        } catch (e) { /* no fetch, no clamp - never break the seek */ }
    });
}

/* global __HOAST_BUILD__ */
const HOAST_BUILD = typeof __HOAST_BUILD__ !== 'undefined' ? __HOAST_BUILD__ : 'dev';
if (typeof window !== 'undefined') window.HOAST360_BUILD = HOAST_BUILD;

export class HOAST360 {
    constructor() {
        this.order = 0;
        // sound later than the picture by this (seconds; negative: earlier).
        // See setAudioDelay.
        this.audioDelayS = 0;
        // the safety limiter (LIMITER); ?nolimiter leaves it out
        this._limiterOn = !new URLSearchParams(location.search).has('nolimiter');
        this.irs = '';
        this.mediaUrl = '';
        this.irUrl = '';
        this.audioPlayer = null;
        this.sourceNode = null;
        this.audioSetupComplete = false;
        this.videoSetupComplete = false;
        this.xrActive = false;
        this.context = null;
        this.rotator = null;
        this.normalisation = null;   // SN3D to N3D after the rotator (_setupAudio)
        this.multiplier = null;
        this.decoder = null;
        this.masterGain = 0;
        this.numCh = 0;
        this.videoPlayer = null;
        this.maxOrder = 4;
        this.opusSupport = true;
        this.zoomIndex = 1;
        this.zoomEnabled = true;

        console.log('HOAST360 build ' + HOAST_BUILD);
        var AudioContext = window.AudioContext || window.webkitAudioContext;
        // At the stream's 48 kHz, explicitly. On a 44.1 kHz output device the
        // context otherwise comes up at 44.1, every scheduled AudioBufferSource
        // resamples its 48 kHz buffer INDEPENDENTLY, and resampler state does
        // not carry across node boundaries - which clicks at every segment
        // junction on the WASM feed (heard on Safari, 2026-08-25). One
        // context-level resample to the device is continuous and silent.
        //
        // On phones and headsets the context also asks for a 'balanced'
        // output buffer instead of the default 'interactive' one. On a Galaxy
        // S25 in Chrome 158, playing to Bluetooth earbuds, the default is a
        // 3 ms buffer and the audio thread missed it 12 times in 73 s: each
        // miss is a 3 ms gap, heard as a small crackle. 'balanced' gave a
        // 20 ms buffer and no miss in 65 s (2026-12-06, the context's
        // playbackStats). The feed already places the sound by outputLatency,
        // so the picture stays in sync; what the larger buffer costs is 17 ms
        // more between a turn of the head and the sound.
        const ctxOptions = { sampleRate: 48000 };
        if (isMobileTabletVRDevice()) ctxOptions.latencyHint = 'balanced';
        try { this.context = new AudioContext(ctxOptions); }
        catch (e) { this.context = new AudioContext(); }
        console.log(this.context);

        if (isMobileTabletVRDevice()) {
            this.zoomEnabled = false; // disable zoom on mobile and VR devices to improve efficiency
            console.log('detected mobile device: zoom disabled');
        }
            
        this.playbackEventHandler = new PlaybackEventHandler(this.context);

        // create as many audio players as we need for max order
        this.audioElement = new Audio();
        // Real decode capability, not MediaSource.isTypeSupported(): WebKit has
        // a long history of isTypeSupported answering true for WebM+Opus while
        // actual decode still fails (see the comment in OpusProbe.js), so an
        // advisory-only check lets some browsers through the gate only to fail
        // deep inside DASH/MSE with no clean error. Started here, memoized, and
        // awaited in initialize() so the probe overlaps with page load instead
        // of adding to it.
        this._opusProbe = probeOpusSupport();

        this.videoPlayer = videojs('hoast360-player', {
            html5: { nativeCaptions: false },
            liveui: true,
            // The window video.js sees is LIVE_DELAY_S shorter (seekable() at the
            // top of this file), and a cold start begins with about 43 s of it
            // (the page waits for that much), leaving about 13 s: under the
            // default 20 s threshold the LIVE button and seek bar never appear.
            // This also arms LiveTracker's first-play catch-up: a viewer who
            // waits more than its 15 s tolerance before pressing play is moved
            // forward to the live point, which seekable() puts at LIVE_DELAY_S,
            // the intended delay (measured: one wait of up to 2.6 s when the
            // page sat 30 s or more, because dash.js has not refreshed the
            // manifest yet). Never lower the threshold without that seekable():
            // the same catch-up would then send every viewer to the wall-clock
            // edge (measured).
            liveTracker: { trackingThreshold: 0 },
            plugins: {
                httpSourceSelector: { default: 'auto' }
            }
        });
        // lets the static beforeinitialize hook find the owning instance
        this.videoPlayer.__hoast360 = this;

        let scope = this;
        // THE PLAY EVENT IS NOT A USER GESTURE. iOS 13+ grants
        // DeviceOrientationEvent.requestPermission() only from inside a handler
        // for a real user interaction, and the 'play' event fires later, on the
        // engine's own schedule, by which time the gesture is spent. Every
        // iPhone run on 2026-08-28 logged "Requesting device orientation access
        // requires a user gesture" and no sensor ever worked, in any mode.
        // Hook the raw interaction instead, once, and keep the play handler for
        // engines that need no prompt.
        const askOrientation = function () {
            try {
                if (scope.videoPlayer.usingPlugin('xr')) scope.videoPlayer.xr().enableOrientation();
            } catch (e) { /* plugin not ready; the next tap tries again */ }
        };
        try {
            const rootEl = this.videoPlayer.el();
            const once = function () {
                rootEl.removeEventListener('touchend', once, true);
                rootEl.removeEventListener('click', once, true);
                askOrientation();
            };
            rootEl.addEventListener('touchend', once, true);
            rootEl.addEventListener('click', once, true);
        } catch (e) { /* no element yet */ }

        // Intent, not state. A 'pause' EVENT only fires when something asked for
        // a pause; the silent pause dash.js induces while resetting the media
        // source fires nothing, which is what makes this a reliable
        // discriminator between the two.
        // CLOSE THE AUDIO CONTEXT WHEN THE PAGE GOES AWAY. Hygiene, and nothing
        // more: it releases the context rather than leaving it for a reload to
        // inherit. pagehide rather than unload, because iOS does not fire unload
        // reliably and pagehide is the event WebKit guarantees.
        //
        // THIS DOES NOT FIX THE SILENT-PLAYER BUG, whatever the 2026-08-28 note
        // that introduced it said. That note read the silence as unreclaimed
        // contexts hitting WebKit's per-process limit. Instrumented on an iPhone
        // Xs on 2026-08-29 (probes cu4p85, c7f0dl, nyxueu), it is not:
        //   - a silent process still builds 6 realtime AudioContexts, all of
        //     which report 'running' with a 9 ms outputLatency, so no limit is
        //     being hit;
        //   - a plain <audio> element is silent there too, playing a 0.6 s beep
        //     to completion with currentTime advanced, one played range and no
        //     error, so the loss is below Web Audio entirely;
        //   - the silence outlives closing this context AND the page reload that
        //     follows it, and clears only when Safari's process is killed.
        // It is a WebKit fault in the content process's audio output, and the
        // page can neither detect nor repair it. Keep the close for hygiene, and
        // do not let it be read as a cure. ?noclose=1 disables it for testing.
        // See docs/IOS-SAFARI.md.
        let skipClose = false;
        try { skipClose = /[?&]noclose=1/.test(window.location.search); } catch (e) { /* no location */ }
        // FADE OUT BEFORE THE PAGE GOES. Following a link (the clip tabs, live
        // to VOD) let the audio run until the browser swapped the page in, then
        // cut it wherever the waveform stood. Recorded from macOS Safari through
        // BlackHole on 2026-12-09: the old page's sound stopped 50 to 90 ms
        // after the click, mid-burst. On iOS it is worse: the demo recording
        // has a 70 ms buzz with a DC offset at the live-to-VOD switch, the
        // last output buffer repeating while the page freezes. A short fade as
        // soon as the navigation starts makes that buffer silence. pagehide
        // alone is too late (nothing renders after it), so the fade starts at
        // the first signal the browser gives: the Navigation API where there is
        // one, beforeunload, and a plain click on a link, which is the only one
        // iOS 18 gives. A navigation that never happens (cancelled, a download,
        // a mail link) gets the sound back once the page is visible and the
        // navigation has had its time; a back/forward restore gets it back on
        // pageshow. pagehide fades only a page that is really going: a
        // persisted pagehide also comes with switching tabs on iOS (see the
        // close below), where the sound is meant to go on.
        const leaving = function () { scope._fadeForLeave(true, LEAVE_RESTORE_MS); };
        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigate', function (e) {
                // pushState, replaceState and hash links fire this too
                if ((e.destination && e.destination.sameDocument) || e.hashChange) return;
                // null for a navigation, a file name (possibly '') for a download
                if (e.downloadRequest !== null && e.downloadRequest !== undefined) return;
                if (e.sourceElement && e.sourceElement.hasAttribute && e.sourceElement.hasAttribute('download')) return;
                let url = null;
                try { url = new URL(e.destination.url); } catch (e2) { /* no destination */ }
                if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
                leaving();
            });
        }
        // Says nothing about where the page is going (a mail link fires it in
        // some browsers), so its fade gives way sooner. iOS does not fire it.
        window.addEventListener('beforeunload', function () { scope._fadeForLeave(true, LEAVE_RESTORE_SHORT_MS); });
        // A link click, only where there is no Navigation API to say so
        // exactly (iOS 18). Judged once the click has been dispatched to every
        // listener, so a handler that cancels it (one added after this one, at
        // window, included) has had its say.
        if (!window.navigation) window.addEventListener('click', function (e) {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
            if (!a || a.hasAttribute('download')) return;
            const target = (a.getAttribute('target') || '').toLowerCase();
            if (target && target !== '_self' && target !== '_top' && target !== '_parent') return;
            let url;
            try { url = new URL(a.href, window.location.href); } catch (e2) { return; }
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
            // a link to a place on this same page is not a navigation, an
            // empty fragment ('#', which url.hash reports as '') included
            if (url.href.split('#')[0] === window.location.href.split('#')[0] && a.href.indexOf('#') !== -1) return;
            setTimeout(function () { if (!e.defaultPrevented) leaving(); }, 0);
        });
        window.addEventListener('pageshow', function () { scope._fadeForLeave(false); });

        window.addEventListener('pagehide', function (e) {
            if (!e.persisted) scope._fadeForLeave(true, 0);
            if (skipClose) return;
            // e.persisted true means WebKit is bfcache-ing this page for a
            // likely back/forward restore, not destroying it - the whole JS
            // heap survives, including this exact context object. Closing it
            // here kills audio for a page that never actually unloaded.
            // Measured on an iPhone Xs on 2026-08-31: switching to another
            // tab and back (and separately, back-arrow then forward) left the
            // element playing normally, dash.js untouched, while this
            // unconditional close made this.context permanently 'closed' for
            // the rest of that page's life, with no reload and no way back.
            if (e.persisted) return;
            scope._releaseAudio();
        });

        // DISABLE BFCACHE FOR THIS PAGE, experimental, opt-in via
        // ?nobfcache=1. Theory (2026-08-31): the persisted check just above
        // correctly leaves a bfcache-frozen page's context open when WebKit
        // intends to restore that exact instance later. But if the next
        // navigation instead lands on a genuinely fresh load of this page -
        // forward to a new URL, not a browser back/forward restore of the
        // frozen one - that frozen instance is never torn down at all: its
        // context and ManagedMediaSource just sit there indefinitely, with no
        // event left to hook and no way for the new page's own JS to reach
        // in and close them, bfcached pages being separate, isolated
        // realms. A fresh page's own ManagedMediaSource then has to acquire
        // a sourceopen grant while a ghost from the previous visit may still
        // be holding one - one candidate for why a single tab navigating
        // away and back (no second tab needed) was already enough to
        // reproduce the silent-teardown crash all night. A no-op unload
        // listener is the standard way to make a page ineligible for
        // bfcache, so every navigation away and back goes through a full
        // teardown and fresh reload instead of a frozen-instance restore.
        // Off by default pending a verdict on whether it actually reduces
        // the crash rate; the cost is losing instant back/forward if it does
        // not.
        let disableBfcache = false;
        try { disableBfcache = /[?&]nobfcache=1/.test(window.location.search); } catch (e) { /* no location */ }
        if (disableBfcache) {
            window.addEventListener('unload', function () { /* no-op: presence alone opts the page out of bfcache */ });
        }

        // Re-arm the audio session category on every pageshow: a bfcache
        // restore re-enters a page whose category cache may be stale for the
        // same GPU-relaunch reason as above, and on a healthy stack the cycle
        // costs nothing. See _rearmAudioSession.
        window.addEventListener('pageshow', function () { scope._rearmAudioSession(); });

        // KEEP THE SCREEN ON WHILE PLAYING. iOS keeps the display awake for a
        // video that is playing audio, and this element is muted by design
        // because the real audio comes from Web Audio, so the phone treats a
        // 360 session as an idle page and locks the screen under the viewer.
        // Reported from an iPhone Xs on 2026-08-28, where it also corrupted
        // every stability measurement: a locked screen suspends media, so the
        // clock stops for reasons that have nothing to do with the player.
        // The lock is dropped whenever the page hides, so it has to be taken
        // again on the way back.
        const wake = { lock: null };
        const takeWakeLock = function () {
            try {
                if (!navigator.wakeLock || wake.lock || document.hidden) return;
                navigator.wakeLock.request('screen').then(function (l) {
                    wake.lock = l;
                    l.addEventListener('release', function () { wake.lock = null; });
                }, function (e) {
                    console.log('HOAST360: screen wake lock refused (' + (e && e.name) + ')');
                });
            } catch (e) { /* not supported; the screen will sleep as before */ }
        };
        const dropWakeLock = function () {
            try { if (wake.lock) { wake.lock.release(); wake.lock = null; } } catch (e) { /* already gone */ }
        };
        this.videoPlayer.on('playing', takeWakeLock);
        this.videoPlayer.on('pause', dropWakeLock);
        this.videoPlayer.on('ended', dropWakeLock);
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) return;
            if (scope.videoPlayer && !scope.videoPlayer.paused()) takeWakeLock();
        });

        this.videoPlayer.on('pause', function () { scope._userPaused = true; });
        // RESUME AFTER A DECODE-ERROR RESET. dash.js answers MEDIA_ERR_DECODE by
        // detaching and re-attaching the same MediaSource, and then nothing ever
        // calls play() again: contrib-dash sets autoplay off, there is no
        // autoplay attribute, and the reset's own pause fires no event. The
        // element sits paused at the right time with a full buffer, video.js
        // sees paused() and hides the control bar behind vjs-has-started, and
        // the audio feed waits for a 'play' that never comes. That is the
        // "stuck, no controls, reload fixes it" an iPhone Xs reported on
        // 2026-08-28. One play() restores all three.
        this.videoPlayer.on('loadstart', function () {
            if (!scope._playbackStarted || scope._userPaused) return;
            if (!scope.videoPlayer.paused()) return;
            console.warn('HOAST360: source reattached while playing (decode-error '
                + 'recovery); resuming');
            const p = scope.videoPlayer.play();
            // If the engine re-arms the gesture requirement after load(), leave
            // it to the watchdog rather than trapping the viewer behind a
            // control bar that is not there.
            if (p && p.catch) p.catch(function (e) {
                console.warn('HOAST360: resume after reattach refused: ' + (e && e.name));
            });
        });
        this.videoPlayer.on('play', function () {
            scope._userPaused = false;
            if (!scope._playbackStarted) scope._firstPlayAtLiveDelay();
            scope._playbackStarted = true;
            // autoplay policy: the context starts suspended; the play click is the
            // user gesture that may resume it. PlaybackEventHandler covers the
            // separate-audio path, but the combined-MPD path has no other resume.
            // TELL iOS THIS IS PLAYBACK, NOT AMBIENT SOUND. On this player the
            // video element is muted and every sample comes from Web Audio, and
            // iOS then treats the page as ambient: the audio session follows the
            // ringer switch, so a phone on silent renders a running context with
            // a full gain chain completely inaudible. Measured on an iPhone Xs
            // on 2026-08-28: masterGain 1.0, context running, the feed
            // scheduling nodes, and no sound at all in the page, while the same
            // graph WAS audible inside an immersive session, which iOS gives a
            // playback session of its own. Safari 16.4 and later expose
            // navigator.audioSession for exactly this.
            try {
                if (navigator.audioSession && navigator.audioSession.type !== 'playback')
                    navigator.audioSession.type = 'playback';
            } catch (e) { /* not supported; nothing lost */ }
            if (scope.context.state !== 'running')
                scope.context.resume().catch(function (e) {
                    // resume() rejects on a closed context. Nothing closes this
                    // one today, so this is a guard rather than a known path,
                    // but an unhandled rejection here would be silent noise in
                    // the console exactly when audio is already failing.
                    console.warn('AudioContext resume failed:', e);
                });
            scope._watchAudioContextState();

            // Kept for engines that need no permission prompt at all.
            if (scope.videoPlayer.usingPlugin('xr'))
                scope.videoPlayer.xr().enableOrientation();
        });

        // dash.js's own manifest-refresh timer runs on a schedule
        // independent of buffer/decode health, so a session whose actual
        // segment fetching has silently died - a decode error, a
        // SourceBuffer append failure, a backgrounded tab whose media
        // pipeline the browser suspended - keeps refreshing the live
        // manifest forever with no visible symptom: the page looks alive,
        // nothing plays, and neither this player nor dash.js itself
        // surfaces or recovers from that state on its own. Confirmed live
        // 2026-08-19: a real viewer's segment requests (chunk-stream0
        // .m4s/chunk-stream1 .webm) stopped outright while manifest polling
        // continued unchanged for 2h23m+, indistinguishable server-side
        // from an active viewer. Watching actual playback progress
        // (currentTime advancing) is the only signal that distinguishes
        // that from ordinary, self-recovering rebuffering, which is why
        // this watches timeupdate rather than dash.js's own
        // PLAYBACK_STALLED/BUFFER_EMPTY events - those fire, and clear,
        // constantly under normal network jitter.
        this._lastProgressAt = Date.now();
        this._lastProgressT = null;
        this.videoPlayer.on('timeupdate', function () {
            // THE EVENT IS NOT THE PROGRESS. dash.js's teardown calls
            // element.load(), and the HTML load algorithm fires a timeupdate
            // while it zeroes the clock, so refreshing on the event alone let
            // the collapse itself re-arm the watchdog that exists to catch it.
            // Refresh only when the clock actually moved.
            const el = scope.videoPlayer.el
                ? scope.videoPlayer.el().querySelector('video') : null;
            const t = el ? el.currentTime : null;
            if (t === null || t !== scope._lastProgressT) {
                scope._lastProgressT = t;
                scope._lastProgressAt = Date.now();
            }
            // A moving clock means the last in-place recovery took, so re-arm
            // it for the next collapse. t=0 excluded: the load algorithm fires
            // a timeupdate while zeroing the clock, which is not progress.
            if (t !== null && t > 0) scope._inPlaceRecoveryTried = false;
            // Where an on-demand recovery resumes: the collapse zeroes the
            // clock before the recovery runs, so keep the last real position.
            if (t !== null && t > 0) scope._lastPlayedT = t;
            if (el && el.duration > 0) scope._lastDuration = el.duration;
        });
        // THE EMPTIED EVENT IS THE COLLAPSE ITSELF, so react to it instead of
        // waiting out up to two 15-second poll ticks: half a minute of black
        // error box is longer than a viewer waits before reloading by hand
        // (measured on the operator, 2026-09-01). Verify 2 s later that the
        // element is genuinely dead first: dash.js's own recovery and the
        // in-place re-attach both run the load algorithm too, and their
        // emptied resolves to a healthy element by then, so they no-op here.
        // The interval watchdog above stays as the backstop for a collapse
        // whose emptied fired before this listener existed.
        try {
            const vel = scope.videoPlayer.el().querySelector('video');
            vel.addEventListener('emptied', function () {
                if (scope._userPaused || !scope._playbackStarted) return;
                setTimeout(function () {
                    const el2 = scope.videoPlayer && scope.videoPlayer.el
                        ? scope.videoPlayer.el().querySelector('video') : null;
                    if (!el2 || el2.readyState !== 0 || el2.buffered.length !== 0) return;
                    scope._recoverInPlace('element emptied while playing');
                }, 2000);
            });
        } catch (e) { /* no element yet; the interval watchdog covers it */ }
        setInterval(function () {
            // Only a pause the VIEWER asked for silences the watchdog. dash.js
            // recovers a decode error by detaching and re-attaching the media
            // source, and the HTML load algorithm that runs inside that sets
            // paused=true WITHOUT firing a 'pause' event. So the element ends up
            // paused with nobody having asked, and the plain paused() guard
            // switched off the one mechanism built to catch exactly this.
            if (scope._userPaused) return;
            if (scope.videoPlayer.paused() && !scope._playbackStarted) return;
            // A TORN-DOWN SESSION IS NOT A STALL, and waiting out the stall
            // timer for it costs a minute of dead air. dash.js's error path
            // ends in StreamController.reset(), which detaches the source and
            // leaves the element at readyState 0 with an empty buffer - a state
            // a healthy element never sits in once playback has started.
            // Measured on an iPhone Xs (probe rhr9k0): the element collapsed at
            // t=21 s and was still dead 66 s later, with the stall reload not
            // yet due. Two consecutive checks, so a single sample during an
            // ordinary source switch cannot trigger it.
            //
            // CHECKED EVEN WHILE HIDDEN, unlike the stall-timeout branch below.
            // Backgrounding is plausibly what triggers this collapse in the
            // first place - ManagedMediaSource exists specifically for iOS to
            // reclaim media resources from tabs it is not showing - which makes
            // a hidden tab the case that most needs this, not one to skip.
            // Measured live 2026-08-31 (probe np4nod): a session collapsed to
            // readyState 0 right as the tab went to background and sat dead for
            // 150+ seconds with no recovery, purely because this whole check
            // used to return early on document.hidden before ever reaching the
            // torn-down test below. Reloading costs nothing when nobody is
            // looking at the tab anyway.
            const el = scope.videoPlayer.el
                ? scope.videoPlayer.el().querySelector('video') : null;
            const tornDown = !!el && el.readyState === 0 && el.buffered.length === 0
                && scope._playbackStarted;
            scope._tornDownTicks = tornDown ? (scope._tornDownTicks || 0) + 1 : 0;
            if (scope._tornDownTicks >= 2) {
                // IN PLACE FIRST, RELOAD SECOND. The torn-down state is the
                // MediaSource being detached from the element (measured on
                // macOS Safari 27: an external removeAttribute('src')+load()
                // closes a ManagedMediaSource permanently, endstreaming ->
                // abort -> emptied, the exact tail 8 of 11 iPhone captures
                // show). Re-attaching a source is the only recovery that
                // works; see _recoverInPlace. This interval branch is the
                // backstop for a collapse whose emptied event the fast path
                // below never saw, and for the second detection after a spent
                // in-place attempt, which falls through to the reload.
                if (scope._recoverInPlace('media session torn down (readyState 0, no buffer) while playing')) return;
                console.warn('HOAST360: media session torn down (readyState 0, no '
                    + 'buffer) while playing - reloading to recover');
                scope._recoverByReload();
                return;
            }
            // A hidden tab is expected to stall for reasons that have nothing
            // to do with a torn-down session - browsers throttle or suspend
            // background media decode on purpose, and reloading behind the
            // user's back for an ordinary stall would fight that rather than
            // help. The tornDown check above is exempt from this for the
            // reason given there; only the generic progress-timeout below
            // waits for the tab to become visible again.
            if (document.hidden) return;
            // An element that has played to its end is not stalled: a live
            // show that has ended stands still until the page joins the next
            // one (switchSource), or for good when there is none. Nor is one
            // whose show waits for its sender to reconnect (holdStall).
            if (el && (el.ended || scope._stallHeld)) { scope._lastProgressAt = Date.now(); return; }
            if (Date.now() - scope._lastProgressAt > STALL_RELOAD_MS) {
                console.warn('HOAST360: no playback progress for ' + STALL_RELOAD_MS
                    + 'ms while playing and visible - reloading to recover');
                scope._recoverByReload();
            }
        }, STALL_CHECK_INTERVAL_MS);
    }

    // Shuts the audio down for good, for a page that is going away: the feed
    // (decoded sound and the decoder's worker), the graph, the context. The
    // convolvers and the limiter lose their input before the context closes,
    // because WebKit keeps a node with a tail that loses its input afterwards,
    // and with it the whole context, for as long as the tab lives: about 9 MB
    // and a thread per reload (WebKit 626.1, 2026-12-29). Returns the promise
    // of close(), or null when there is nothing to close.
    _releaseAudio() {
        try { if (this.audioFeed) this.audioFeed.destroy(); }
        catch (e) { /* going away regardless */ }
        if (this._peakMeter) { this._peakMeter.close(); this._peakMeter = null; }
        try {
            if (this.decoder) this.decoder.in.disconnect();
            if (this.masterGain) this.masterGain.disconnect();
        } catch (e) { /* nothing connected yet */ }
        try {
            if (this.context && this.context.state !== 'closed') return this.context.close();
        } catch (e) { /* already gone */ }
        return null;
    }

    // RELEASE THE AUDIO BEFORE MINTING ANOTHER. Every reload constructs a new
    // realtime AudioContext, and WebKit does not reclaim the old one on its own:
    // after a few reloads in one Safari process a fresh context runs, renders and
    // reports 'running' while producing no sound at all, which only quitting
    // Safari clears (see the pagehide close above, and probe w1umyk on
    // 2026-08-29, where the graph measured rms 0.0348 into silence). pagehide
    // should cover this, but a recovery reload is the one path that can afford to
    // be certain, so close explicitly and let the reload proceed either way.
    _recoverByReload() {
        const go = function () { window.location.reload(); };
        const closing = this._releaseAudio();
        if (closing && closing.then) closing.then(go, go);
        else go();
    }

    // The in-place half of torn-down recovery, shared by the fast emptied
    // path and the interval watchdog. One attempt per collapse (re-armed when
    // the clock moves again); returns false when the attempt is spent or
    // failed, so the caller can fall back to the reload, which is known to
    // work. Also clears the error overlay videojs raises over the dead
    // element, resumes the playback the collapse silently paused, and kicks
    // the WASM feed the same way the context watcher does, once the fresh
    // source can play: the feed's chain is anchored to a clock the detach
    // stopped, and nothing else tells it the timeline came back.
    _recoverInPlace(reason) {
        const mp = this.videoPlayer && this.videoPlayer.dash
            && this.videoPlayer.dash.mediaPlayer;
        if (!mp || this._inPlaceRecoveryTried) return false;
        this._inPlaceRecoveryTried = true;
        this._tornDownTicks = 0;
        // ON DEMAND, RESUME WHERE IT WAS. Without a start time dash.js begins
        // a static presentation at 0, so a recovery 40 s into a clip played it
        // again from the top. A live stream is left to dash.js, which starts
        // it at its live delay as before. Whether the stream is live is read
        // from the element's duration, since the torn-down dash.js player can
        // no longer answer it.
        const live = this._lastDuration === Infinity;
        const resumeAt = !live && this._lastPlayedT > 0 ? this._lastPlayedT : undefined;
        console.warn('HOAST360: ' + reason + ' - re-attaching the source in place'
            + (resumeAt !== undefined ? ' at ' + resumeAt.toFixed(1) + ' s' : ''));
        try {
            mp.attachSource(mp.getSource(), resumeAt);
        } catch (e) {
            return false;
        }
        try { this.videoPlayer.error(null); } catch (e) { /* overlay only */ }
        // The feed cannot see this recovery: the re-attach rebases the clock
        // with a position write that lands before metadata, so no 'seeking'
        // event fires and its anchor keeps mapping the dead timeline (measured
        // on an iPhone Xs, session ggwsi0: video back in seconds, decodes
        // frozen, audio never returned). Tell it explicitly; the play() below
        // then drives the rebuild against the rebased clock.
        try {
            const f = this.audioFeed;
            if (f && typeof f.reanchor === 'function') f.reanchor();
        } catch (e) { /* the feed keeps its own watchers */ }
        // The teardown this recovery answers is, per the WebKit source trail,
        // most often the visible half of a GPU-process relaunch, after which
        // the tab's audio category is silently wedged; re-arm it here too.
        this._rearmAudioSession();
        this._playAfterAttach();
        return true;
    }

    // PLAY AFTER AN ATTACH. attachSource() leaves the element paused (its
    // load() does that), and the viewer was watching, so play again at once.
    // dash.js used to miss a play() made before the new stream was
    // initialized: it was not listening to the element yet, never learned
    // that it played, and read a live manifest only once, so the picture
    // stopped 30 to 40 s later (measured 2026-12-21). That is fixed in our
    // dash.js patch (PlaybackController, 2026-12-25), so nothing waits here.
    _playAfterAttach() {
        const pr = this.videoPlayer.play();
        if (pr && pr.catch) pr.catch(function () { /* gesture-gated; the viewer's next tap resumes */ });
    }

    // A LIVE SHOW WAITING FOR ITS SENDER. The page holds the stall watchdog
    // while the server reports that the sender's connection was lost and the
    // show waits for it to come back (up to minutes): the element stands at
    // the live edge then, and a reload would cost the viewer a tap and gain
    // nothing. Released when the sender is back or the show has ended.
    holdStall(on) {
        this._stallHeld = !!on;
        this._lastProgressAt = Date.now();
    }

    // THE NEXT SHOW, JOINED IN PLACE. A live show that has ended (its
    // manifest turned static and the element played to its end) is followed
    // by the next show, at the same address or another, and the page asks
    // for it here. A reload would cost the viewer a tap: the browser lets the
    // sound start only from a gesture, and a reloaded page has had none. The
    // source is attached again as in _recoverInPlace, and the audio graph and
    // the feed stay: to the feed the new show is a new run (another
    // availabilityStartTime), which it follows once the picture is there.
    // Only for a show of the order the graph was built for: the graph cannot
    // change order while it plays (_onFeedReady), so the page reloads for
    // another. Returns false when there is no player to attach to.
    switchSource(url) {
        const mp = this.videoPlayer && this.videoPlayer.dash
            && this.videoPlayer.dash.mediaPlayer;
        if (!mp || !url) return false;
        console.log('HOAST360: joining the next show (' + url + ')');
        try {
            mp.attachSource(url);
        } catch (e) {
            return false;
        }
        this._lastProgressAt = Date.now();
        this._inPlaceRecoveryTried = false;
        try { this.videoPlayer.error(null); } catch (e) { /* overlay only */ }
        try {
            const f = this.audioFeed;
            if (f && typeof f.reanchor === 'function') f.reanchor();
        } catch (e) { /* the feed keeps its own watchers */ }
        this._playAfterAttach();
        return true;
    }

    // RE-ARM THE AUDIO SESSION CATEGORY. WebKit's web-process RemoteAudioSession
    // caches the category and dedups SetCategory IPCs, and never clears that
    // cache when the GPU process (owner of the one real AVAudioSession) dies
    // and relaunches. A tab that set navigator.audioSession.type='playback'
    // therefore can never re-push MediaPlayback to the fresh GPU proxy, whose
    // default None resolves to AVAudioSessionCategoryAmbient, which the
    // iPhone's Ring/Silent switch hard-mutes while every render callback keeps
    // firing (the tab-wide silence of WebKit bug 323104, sessions ggwsi0,
    // jzat56, q22o9m). Cycling the type through a genuinely different value
    // forces two real category changes through every dedup guard. On a healthy
    // stack this is two redundant IPCs and a one-tick flip.
    _rearmAudioSession() {
        try {
            if (!navigator.audioSession) return;
            navigator.audioSession.type = 'ambient';
            setTimeout(function () {
                try { navigator.audioSession.type = 'playback'; } catch (e) { /* unsupported */ }
            }, 0);
        } catch (e) { /* unsupported */ }
    }

    // The shipped zoom matrices are 25x25 (fourth order). Take the leading
    // block for the order actually being rendered; see the multiplier
    // construction for why that is exact rather than a truncation.
    _sliceZoomMtx(mtx) {
        const n = (this.order + 1) * (this.order + 1);
        if (!mtx || mtx.length === n) return mtx;
        const out = new Array(n);
        for (let r = 0; r < n; r++) out[r] = mtx[r].slice(0, n);
        return out;
    }

    // FULLSCREEN ON IPHONE UNWRAPS THE SPHERE, so replace it with a CSS one.
    // Safari on iPhone exposes fullscreen only on a video element (iPad does
    // support Element.requestFullscreen, hence the capability test rather than
    // a user-agent one), and video.js therefore falls back to the element's
    // native fullscreen. That is the system player: it plays the equirect frame
    // flat and never paints the WebGL canvas the sphere lives on, which is what
    // an iPhone Xs showed on 2026-08-28. Expanding the player container instead
    // keeps the canvas, the projection and the controls, at the cost of the
    // browser chrome staying on screen.
    // PICTURE-IN-PICTURE, the sanctioned way to keep audio going once the
    // browser is backgrounded. Both engines otherwise pause a backgrounded
    // video by policy (WebKit by media type on iOS, Chromium via
    // IsBackgroundMediaSuspendEnabled on Android phones), and both exempt PiP.
    //
    // Two things video.js does not do for us. Its own control uses the standard
    // requestPictureInPicture(), which iPhone Safari does not expose; there the
    // call is webkitSetPresentationMode('picture-in-picture'), measured working
    // on an iPhone Xs. And leaving PiP should stop playback rather than leave
    // audio running invisibly, which is the whole objection to keeping it alive
    // by other means.
    _installPictureInPicture() {
        if (this._pipInstalled) return;
        let el;
        try { el = this.videoPlayer.tech({ IWillNotUseThisInPlugins: true }).el(); }
        catch (e) { return; }
        if (!el) return;
        this._pipInstalled = true;
        const scope = this;

        // WebKit fallback, installed only where the standard call is missing so
        // the button keeps video.js's own behaviour everywhere else.
        if (!el.requestPictureInPicture && el.webkitSetPresentationMode) {
            const btn = this.videoPlayer.controlBar
                && this.videoPlayer.controlBar.getChild('PictureInPictureToggle');
            if (btn) {
                btn.off('click');
                btn.on('click', function () {
                    try {
                        el.webkitSetPresentationMode(
                            el.webkitPresentationMode === 'picture-in-picture'
                                ? 'inline' : 'picture-in-picture');
                    } catch (e) { /* refused; the viewer can try again */ }
                });
                btn.show();
            }
        }

        // LEAVING PiP IS TWO DIFFERENT ACTIONS. The event fires both when the
        // viewer closes the window and when they press its return-to-tab
        // control, and only the first should stop playback: coming back to the
        // page and finding it paused is not what anyone asked for. The spec
        // gives no flag to tell them apart, but the outcome does. Returning
        // makes the document visible; closing it from another app leaves the
        // document hidden, which is the case where audio would otherwise keep
        // playing with nothing on screen to stop it. Checked after a beat,
        // because visibility settles just after the event.
        // Do not race the visibility flip. Sampling document.hidden once after
        // a fixed delay worked on iOS and failed on Android, where the document
        // is still hidden well after the event when the viewer presses
        // return-to-tab. So arm the pause and let becoming visible cancel it:
        // whichever order the two arrive in, coming back never stops playback,
        // and closing the window from another app still does.
        let pipExitTimer = null;
        const cancelPipExitPause = function () {
            if (pipExitTimer) { clearTimeout(pipExitTimer); pipExitTimer = null; }
        };
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) cancelPipExitPause();
        });
        const leftPip = function () {
            cancelPipExitPause();
            pipExitTimer = setTimeout(function () {
                pipExitTimer = null;
                if (document.hidden && !el.paused) el.pause();
            }, 1500);
        };
        el.addEventListener('leavepictureinpicture', leftPip);
        // webkitpresentationmodechanged fires for FULLSCREEN too, so "mode is
        // now inline" is not the same as "left PiP". Pausing on it outright
        // stops playback every time the viewer closes fullscreen. Only act when
        // the mode we are leaving was actually picture-in-picture.
        let lastMode = el.webkitPresentationMode || 'inline';
        el.addEventListener('webkitpresentationmodechanged', function () {
            const mode = el.webkitPresentationMode || 'inline';
            if (lastMode === 'picture-in-picture' && mode !== 'picture-in-picture') leftPip();
            lastMode = mode;
        });
        // Keep a media session that reflects reality while the window is up, so
        // the transport in the notification is not a dead control. The browser
        // derives the rest, including the timeline, from the element itself.
        if ('mediaSession' in navigator) {
            try {
                navigator.mediaSession.setActionHandler('play', function () {
                    scope.videoPlayer.play();
                });
                navigator.mediaSession.setActionHandler('pause', function () {
                    scope.videoPlayer.pause();
                });
                // Polled as well as event driven. Driving it from play/pause
                // alone left the notification's transport showing the wrong
                // icon: the events can fire before this installs, or on an
                // element the session is not built from, and the control then
                // looks dead even though pressing it works. Reading the element
                // every half second cannot drift.
                const sync = function () {
                    const want = el.paused ? 'paused' : 'playing';
                    if (navigator.mediaSession.playbackState !== want)
                        navigator.mediaSession.playbackState = want;
                };
                el.addEventListener('play', sync);
                el.addEventListener('pause', sync);
                this._mediaSessionSync = setInterval(sync, 500);
                sync();
            } catch (e) { /* action handlers are best effort */ }
        }
    }

    _installPseudoFullscreen() {
        if (this._pseudoFsInstalled) return;
        const canElementFullscreen = !!(document.fullscreenEnabled
            || document.webkitFullscreenEnabled || document.mozFullScreenEnabled);
        if (canElementFullscreen) return;      // real fullscreen works here
        const player = this.videoPlayer;
        const root = player.el && player.el();
        if (!root) return;
        this._pseudoFsInstalled = true;
        const settle = function () {
            // The XR plugin resizes its renderer from a window resize event and
            // reads the player's box, so the class has to be applied first.
            try { window.dispatchEvent(new Event('resize')); } catch (e) { /* older engines */ }
            setTimeout(function () {
                try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignore */ }
            }, 120);
        };
        // Read the state back off the DOM rather than video.js's own flag.
        // The flag is authoritative about the BROWSER's fullscreen, which we are
        // deliberately not using, and setting it did not survive: the toggle
        // then read false while the player was expanded, so a second tap
        // re-entered instead of exiting. The class is the truth here.
        const origIsFullscreen = player.isFullscreen.bind(player);
        player.isFullscreen = function (value) {
            if (value === undefined) return root.classList.contains('hoast-pseudo-fs');
            return origIsFullscreen(value);
        };
        player.requestFullscreen = function () {
            root.classList.add('hoast-pseudo-fs');
            // vjs-fullscreen is what video.js's own stylesheet keys the exit
            // icon and the fullscreen layout off, so the control looks right.
            player.addClass('vjs-fullscreen');
            document.documentElement.classList.add('hoast-pseudo-fs-lock');
            player.trigger('fullscreenchange');
            settle();
            return Promise.resolve();
        };
        player.exitFullscreen = function () {
            root.classList.remove('hoast-pseudo-fs');
            player.removeClass('vjs-fullscreen');
            document.documentElement.classList.remove('hoast-pseudo-fs-lock');
            player.trigger('fullscreenchange');
            settle();
            return Promise.resolve();
        };
        console.log('HOAST360: element fullscreen unavailable; using the CSS '
            + 'fullscreen that keeps the 360 view');
    }

    // The first Play of a visit starts at the live delay, however long the page
    // stood ready before it (firstPlayIsLate in dependencies/DvrWindow.js says
    // why dash.js does not see to that). Only the first: a viewer who pauses
    // and presses Play again goes on where they stopped.
    _firstPlayAtLiveDelay() {
        try {
            const mp = this.videoPlayer.dash.mediaPlayer;
            if (!mp.isDynamic()) return;
            const metrics = mp.getDashMetrics();
            const info = metrics.getCurrentDVRInfo('video') || metrics.getCurrentDVRInfo('audio');
            const at = this.videoPlayer.currentTime();
            if (!firstPlayIsLate(info && info.range, mp.getTargetLiveDelay(), at)) return;
            console.log('HOAST360: Play pressed late, moving from '
                + at.toFixed(1) + ' s to the live delay');
            mp.seekToOriginalLive();
        } catch (e) { /* no stream yet: dash.js picks the start itself */ }
    }

    // iOS HAS A THIRD AudioContext STATE, AND IT IS NOT 'suspended'.
    // WebKit parks a context at 'interrupted' when the system takes audio away
    // (a call, another app, screen lock) and, as measured on an iPhone Xs on
    // 2026-08-28, after a pause: beacon run to3fjf reported state 'interrupted'
    // while the element sat paused. Nothing in the player watched for that, so
    // audio came back only when the next 'play' happened to run the resume in
    // the play handler, which is the few seconds of silence after resuming.
    //
    // An interruption also invalidates what the feed has already scheduled:
    // its AudioBufferSourceNodes are anchored to a context clock that stopped.
    // Resuming the context alone would leave the graph running against a dead
    // anchor, so the feed is pushed back through its stalled path, which is the
    // one route that rebuilds and re-anchors from scratch.
    _watchAudioContextState() {
        if (this._ctxWatch || !this.context || !this.context.addEventListener) return;
        this._ctxWatch = true;
        const scope = this;
        this.context.addEventListener('statechange', function () {
            const st = scope.context.state;
            if (st === 'running') return;
            const el = scope.videoPlayer && scope.videoPlayer.el
                ? scope.videoPlayer.el().querySelector('video') : null;
            // Only fight for the context while the viewer expects sound. A
            // deliberate pause should stay quiet, and resuming a context the
            // system suspended on purpose can be refused anyway.
            if (!el || el.paused) return;
            console.log('HOAST360: AudioContext went ' + st + ' during playback; resuming');
            const p = scope.context.resume();
            const after = function () {
                const f = scope.audioFeed;
                if (!f) return;
                // Force the rebuild path rather than the idempotent one: the
                // chain that was scheduled before the interruption is anchored
                // to a clock that no longer advances.
                if (f.state === 'running') f.state = 'stalled';
                if (typeof f._resume === 'function') f._resume();
            };
            if (p && p.then) p.then(after, function () { /* refused; next play retries */ }); else after();
        });
    }

    // newOptions.projection picks the movie screen: '360' (the default), '180'
    // for 180 degrees in mono, '180_LR' for VR180 side-by-side stereo or '360_TB'
    // for stereo 360, left eye on top. Unknown values fall back to '360'; see
    // dependencies/videojs-xr/projection.js.
    async initialize(newMediaUrl, newIrUrl, newOrder, newOptions) {
        // Not re-entrant on a live instance: the xr plugin keeps its scene when
        // the same <video> loads a new source (see init() in
        // dependencies/videojs-xr/plugin.js), so a second call would build no
        // audio graph for it. Call reset() first; the page reloads instead.
        if (this.videoPlayer.usingPlugin('xr') && (this.videoPlayer.xr().initialized_ || this.videoPlayer.xr().initFailed_)) {
            console.warn('HOAST360: initialize() called again without reset(); ignored');
            return;
        }
        const opus = await this._opusProbe;
        this.opusSupport = opus.ok;
        // The probe judges the PLATFORM decoder, but on the WASM feed the
        // platform never decodes Opus: video is avc1 through MSE and audio is
        // libopus-in-WASM. Safari fails the multichannel probe by design
        // (docs/IOS-SAFARI.md) and must not be bounced to "use Chrome" for a
        // codec path this player no longer needs there.
        const qpEarly = new URLSearchParams(window.location.search);
        // Safari (macOS and iOS alike) cannot decode multichannel Opus through
        // ANY native route - decodeAudioData, WebCodecs, MSE - measured in
        // docs/IOS-SAFARI.md. On macOS its MSE also refuses the audio/mp4
        // "opus" type (not "Opus"), and on the WASM path a capabilities filter
        // (the beforeinitialize hook) keeps every Opus set off the element
        // whatever the spelling. The feed then carries the audio, decoding through libopus-in-WASM instead of
        // decodeAudioData. Probed by capability, not user agent, so any other
        // browser with the same gap gets the same treatment; ?wasmaudio forces
        // the WASM backend anywhere for A/B measurement.
        const MSEarly = window.MediaSource || window.ManagedMediaSource;
        let mseOpus = false;
        try { mseOpus = !!MSEarly && MSEarly.isTypeSupported('audio/mp4; codecs="opus"'); } catch (e) { /* absent */ }
        this._feedBackend = (qpEarly.has('wasmaudio') || (!IS_CHROMIUM && !mseOpus)) ? 'wasm' : 'native';
        // THE TYPE CHECK LIES ON iOS. iOS 26.6 answers isTypeSupported
        // ('audio/mp4; codecs="opus"') TRUE (probe run kc5du0), where macOS
        // Safari says false, so the type check alone would land iPhone on
        // native audio and hand the 16-channel set to a decoder that has never
        // demonstrated multichannel. The REAL decode probe outranks the type
        // check: a non-Chromium browser that failed multichannel gets the WASM
        // feed no matter what isTypeSupported claims.
        if (!IS_CHROMIUM && this._feedBackend === 'native' && !opus.ok) {
            console.log('HOAST360: MSE claims Opus-in-MP4 but the multichannel '
                + 'decode probe failed; taking the WASM feed instead');
            this._feedBackend = 'wasm';
        }
        this._useSegmentFeed = String(newMediaUrl).includes('.mpd')
            && !qpEarly.has('legacyaudio');
        const wasmFeedPlanned = this._useSegmentFeed && this._feedBackend === 'wasm';
        if (!this.opusSupport && wasmFeedPlanned) {
            console.log('HOAST360: native Opus probe failed (' + (opus.diagnosis || 'no decode')
                + '), continuing on the WASM audio feed, which does not use the platform decoder');
        }
        if (!this.opusSupport && !wasmFeedPlanned) {
            // Two different failures need two different answers. A browser that
            // cannot decode Opus at all is a dead end here; one that decodes
            // stereo but not multichannel is almost certainly Chrome 151 or 152
            // with a field trial that later builds fixed, and telling that user
            // "your browser does not support Opus" would be both wrong and
            // useless, since their browser supports it right up until the
            // channel count goes above 2.
            if (opus.diagnosis === 'multichannel-only-failure') {
                this.videoPlayer.error(
                    'Error: This browser decodes stereo Opus but fails on multichannel, which this '
                    + 'player needs. Firefox or Brave will work. On Chrome, updating it fixes this. '
                    + 'If you cannot update, a one-flag fix works on Chrome 151 and 152, with the '
                    + 'exact command for each OS: ' + CHROME_OPUS_HELP_URL);
                // The message is rendered as plain text by video.js, so repeat
                // it where a link is clickable and the detail can be longer.
                console.error(
                    'Multichannel Opus decode failed while stereo Opus decoded successfully.\n'
                    + 'Check chrome://version before concluding a cause: the field trial below\n'
                    + 'affected Chrome 151 and 152, so on an older embedded Chromium the cause\n'
                    + 'is a decoder that never supported multichannel Opus, not this trial.\n'
                    + 'Known cause on Chrome 151 and 152: the DirectOpusAudioDecoding field trial, which is\n'
                    + 'server-delivered, does not appear in chrome://flags, and is NOT cleared by\n'
                    + 'incognito, a guest profile, or restarting the browser. Fixed in Chrome 153.0.8010.36 and later.\n'
                    + 'Workaround on 151 and 152: relaunch Chrome with --disable-features=DirectOpusAudioDecoding\n'
                    + 'Background and evidence: ' + CHROME_OPUS_HELP_URL);
            } else {
                this.videoPlayer.error('Error: Your browser does not support the OPUS audio codec. Please use Firefox or Chrome-based browsers.');
            }
            return;
        }

        // The projection has to reach the plugin before src() below: the scene
        // is built on the first loadedmetadata.
        this.videoPlayer.xr().setProjection(newOptions && newOptions.projection);
        // the picture goes by the feed's sound, which is held behind the element for
        // it (pictureLeadS below), unless the element plays the sound itself
        this.videoPlayer.xr().soundIsHeld = function () { return !!scope.audioFeed && !scope._feedDegraded; };
        this.videoPlayer.xr().pictureDue = function (at) { return scope.audioFeed.pictureDueAt(at); };
        console.log(this.videoPlayer);
        console.log(this.videoPlayer.xr());

        this.audioSetupComplete = false;
        this.videoSetupComplete = false;

        if (this.order > this.maxOrder)
            console.error('Ambisonic orders greater than 4 not supported!');

        this.order = newOrder;
        this.mediaUrl = newMediaUrl;
        this.irUrl = newIrUrl;
        this._setOrderDependentVariables();

        // Segment-audio feed (combined-MPD path): audio is scheduled from the
        // DASH segments rather than tapped from the element, and placed by the
        // video's edit list (see IS_CHROMIUM). Decided at the top of initialize()
        // (before src() below, because the beforeinitialize hook reads the
        // flag), where the opus error gates already need the answer.
        // ?legacyaudio forces the old wiring for A/B measurements.
        this._xrReady = false;
        // true when the 360 view could not be built (the 'initfailed' listener)
        this._xrFailed = false;
        this._feedN = 0;
        // true from the feed's onDegrade to its onRecover: the element path
        // has the sound or is about to take it (_onFeedDegrade)
        this._feedDegraded = false;
        // true while the element path is audible (_elementPath)
        this._elementOn = false;
        this._feedStatus = null;
        // All Chromium, mobile included: gate G6 (per-segment 16-ch Opus
        // pair-decode on a real phone, via ?audiofeed) passed 2026-07-21 with
        // no dropouts, and the degrade path covers weaker devices. ?legacyaudio
        // still forces the old element-audio wiring anywhere.
        // Backend and feed mode were decided at the top of initialize(), where
        // the error gates need them; nothing here may redecide them, or the
        // probe-outranks-typecheck override above would be silently undone.
        const qp = qpEarly;

        // RENDER AT THE DISPLAY'S REAL PIXEL RATIO. Default since 2026-08-17.
        //
        // videojs-xr constructs THREE.WebGLRenderer with a devicePixelRatio
        // option, which is NOT a WebGLRenderer option: three.js reads the ratio
        // only through setPixelRatio(), and nothing ever calls it. The renderer
        // therefore sits at its default ratio of 1, the WebGL canvas is
        // allocated at CSS size, and the browser upscales it to the physical
        // pixels - a 2x softening in each direction on a 2x display.
        //
        // Measured 2026-08-12 on the concert master: at a 100 deg viewport a
        // 4096-wide equirect supplies ~1138 real pixels, so an ~800 px canvas
        // sits BELOW the source's detail and discards some of it. Rendering at
        // 1600 scores 47.5 dB PSNR against that native detail versus 40.2 dB
        // for the 800 px canvas upscaled: a 7.3 dB gain. Above ~1138 px there
        // is nothing further to recover, so this saturates rather than
        // improving without limit.
        //
        // Was gated behind ?beta until the two devices that mattered were
        // measured. Quest 3, 2026-08-16, controlled A/B against the same build
        // with DPR off: worst 81 fps -> 82 fps, sustained 90 fps -> 90 fps.
        // Sustained framerate is IDENTICAL; DPR costs nothing measurable
        // against the 16-convolver ambisonic graph running beside it. The Mac
        // Mini never got its half of the measurement and now cannot: it has
        // been repurposed to a headless Ubuntu server with no browser at all,
        // so it drops out of this decision rather than having passed it.
        // ?legacydpr forces the old DPR-1 rendering, same escape-hatch pattern
        // as ?legacyaudio above, kept for A/B measurement on any future device
        // this has not been checked on.
        // The flag only. An earlier version of this called setPixelRatio here
        // and it did NOTHING: videojs-xr creates the renderer later, so
        // videoPlayer.xr().renderer is still undefined at this point and the
        // call went into a catch. That is the very bug being fixed - a
        // pixel-ratio call that looks right and has no effect - so the real
        // work happens where the renderer is constructed, in the xr plugin.
        this._dprCorrectRendering = !qp.has('legacydpr');
        window.__hoastDprCorrect = this._dprCorrectRendering;

        // ?legacyrot puts back the ambisonic rotation from before the pitch and
        // roll sign fix (HoastRotator.updateRotationFromCamera), for an A/B by
        // ear in a headset. The rotator reads it on every update.
        window.__hoastLegacyRotation = qp.has('legacyrot');

        // Debug badge so a screen recording self-documents which build it is:
        // an A/V-sync experiment is worthless if you cannot tell which liveDelay
        // was actually loaded (cache makes that ambiguous).
        try {
            // Only with ?dbg in the URL: a badge showing the build plus the live
            // renderer/video state, so a mobile screenshot pinpoints why the
            // sphere is black or warped (element size vs drawing-buffer size vs
            // camera aspect vs whether the video is actually playing). Hidden for
            // visitors.
            if (qp.has('dbg')) {
                var badge = document.getElementById('ld-badge') || document.createElement('div');
                badge.id = 'ld-badge';
                badge.style.cssText = 'position:absolute;top:8px;left:8px;z-index:9999;white-space:pre;'
                    + 'background:rgba(0,0,0,.72);color:#0f0;font:11px monospace;line-height:1.35;'
                    + 'padding:4px 7px;border-radius:4px;pointer-events:none';
                var host = document.querySelector('.player') || document.body;
                if (host && badge.parentNode !== host) host.appendChild(badge);
                var badgeScope = this;
                // deviceorientation delivery counter: ev grows only if the OS/
                // browser actually hands sensor events to the page, which is the
                // one link the emulated-sensor harness cannot test. ev0 with the
                // gate on means delivery is blocked (e.g. Chrome's Motion
                // sensors site setting), not a player bug.
                if (!window.__oriProbe) {
                    window.__oriProbe = { n: 0, a: null, pa: '?', pg: '?' };
                    window.addEventListener('deviceorientation', function (e) {
                        window.__oriProbe.n++; window.__oriProbe.a = e.alpha;
                    });
                    // Chromium exposes the Motion-sensors site setting through the
                    // Permissions API: denied here = the browser setting blocks
                    // delivery, and no player code can see a single event.
                    try {
                        navigator.permissions.query({ name: 'accelerometer' })
                            .then(function (s) { window.__oriProbe.pa = s.state; }, function () {});
                        navigator.permissions.query({ name: 'gyroscope' })
                            .then(function (s) { window.__oriProbe.pg = s.state; }, function () {});
                    } catch (e) { /* non-Chromium: keep '?' */ }
                }
                // FRAME RATE, sampled from rAF. On a headset there is no
                // console to read, so the number has to be on screen and has to
                // survive a screenshot: show the current rate plus the WORST
                // one-second bucket since load, because a mean hides exactly the
                // stutter that would make DPR 2 unusable.
                if (!window.__fpsProbe) {
                    window.__fpsProbe = { n: 0, fps: 0, min: 999, t0: performance.now(),
                                          skip: true, hid: 0 };
                    // A HIDDEN TAB MUST NOT COUNT. Browsers throttle rAF to about
                    // 1 Hz in a background tab, so a single tab-away would pin
                    // `worst` at a single digit for the rest of the session and
                    // destroy exactly the long unattended watch this number is
                    // for. Buckets that touch a hidden period are discarded, and
                    // the first bucket after returning is skipped too because it
                    // straddles the transition. hid counts how many times that
                    // happened, so the reading stays honest about what it missed.
                    document.addEventListener('visibilitychange', function () {
                        var f = window.__fpsProbe;
                        if (document.hidden) { f.hid++; }
                        f.skip = true; f.n = 0; f.t0 = performance.now();
                    });
                    (function tick() {
                        var f = window.__fpsProbe;
                        f.n++;
                        var now = performance.now(), dt = now - f.t0;
                        if (dt >= 1000) {
                            f.fps = Math.round(f.n * 1000 / dt);
                            if (f.skip || document.hidden) {
                                f.skip = false;          // discard this bucket only
                            } else {
                                f.min = Math.min(f.min, f.fps);
                            }
                            f.n = 0; f.t0 = now;
                        }
                        requestAnimationFrame(tick);
                    })();
                }
                if (!window.__ldBadgeTimer) window.__ldBadgeTimer = setInterval(function () {
                    try {
                        var p = badgeScope.videoPlayer;
                        var xr = (p && p.xr) ? p.xr() : null;
                        var r = xr && xr.renderer, cam = xr && xr.camera;
                        var v = (host && host.querySelector('video')) || document.querySelector('video');
                        var o = xr && xr.controls3d && xr.controls3d.orientation;
                        var fp = window.__fpsProbe || { fps: '?', min: '?' };
                        badge.textContent = BUILD_TAG + ' · ld' + LIVE_DELAY_S + 's'
                            + (badgeScope._dprCorrectRendering ? '' : ' · LEGACYDPR')
                            + '\nfps   ' + fp.fps + ' (worst ' + (fp.min === 999 ? '-' : fp.min) + ')'
                            + (fp.hid ? ' bg' + fp.hid : '')
                            + '\ndpr   ' + (r && typeof r.getPixelRatio === 'function'
                                    ? r.getPixelRatio() : '?')
                                + ' / dev ' + (window.devicePixelRatio || '?')
                            + '\nelem  ' + (p ? p.currentWidth() + 'x' + p.currentHeight() : '?')
                            + '\nbuf   ' + (r && r.domElement ? r.domElement.width + 'x' + r.domElement.height : '?')
                            + '\naspect ' + (cam ? cam.aspect.toFixed(3) : '?')
                            + '\nvideo ' + (v ? v.videoWidth + 'x' + v.videoHeight + ' pause' + (v.paused ? 1 : 0) + ' rs' + v.readyState : '?')
                            + '\ngl.max ' + (r && r.capabilities ? r.capabilities.maxTextureSize : '?')
                            + '\nori   ' + (!xr || !xr.controls3d ? 'noctl'
                                : (o ? ((o.connected ? 'conn' : 'NOCONN') + (o.enabled ? '' : ' DISABLED')) : 'off(gate)'))
                            + ' ev' + window.__oriProbe.n
                            + (window.__oriProbe.a != null ? ' a' + window.__oriProbe.a.toFixed(0) : '')
                            + '\nperm  acc:' + window.__oriProbe.pa + ' gyr:' + window.__oriProbe.pg;
                    } catch (e) { badge.textContent = BUILD_TAG + ' dbg:' + (e && e.message); }
                }, 1000);
            }
        } catch (e) { /* badge is best-effort, never block playback */ }

        if (this.mediaUrl.includes(".mpd")) { // in this case audio and video are inside the same mpd
            // Feed mode must not create a MediaElementSource AT ALL: an
            // unconnected capture freezes the element clock outright, and a
            // connected one was measured +1.65 s late at the speakers while
            // the graph-level signal was in sync. That figure predates the
            // edit-list diagnosis and matches its offset (see IS_CHROMIUM), so
            // it is not evidence of a capture latency; it has not been
            // re-measured since. So in feed mode the element is silenced by
            // pinning muted instead, re-asserted against UI writes; the feed
            // audio level follows the volume slider via masterGain.
            // FIREFOX IS CAPTURED, at zero gain. The native backend needs the
            // programme on the element, so the element cannot carry the silent
            // track there, and it may not be heard. Muted, it gets no media
            // control in Firefox, and it runs on a clock of its own: in the
            // background on a OnePlus 5T, where the sound gets too little
            // processor time, the picture was 6 s ahead of it after 38 s.
            // Captured, the element follows the context's clock and the two
            // stay together (2027-01-02).
            // ?capture captures the element in every browser, ?capture=0 in none.
            const capture = new URLSearchParams(window.location.search).get('capture');
            this._noCapture = this._useSegmentFeed
                && (capture === null ? !(IS_FIREFOX && this._feedBackend === 'native') : capture === '0');

            if (!this._noCapture) {
                if (!this.sourceNode)
                    this.sourceNode = this.context.createMediaElementSource(this.videoPlayer.tech({ IWillNotUseThisInPlugins: true }).el());

                if (this._useSegmentFeed && !this._elementSink) {
                    // captured variant: keep the capture pulled through zero
                    // gain so the element clock advances while staying silent
                    this._elementSink = this.context.createGain();
                    this._elementSink.gain.value = 0;
                    this.sourceNode.connect(this._elementSink);
                    this._elementSink.connect(this.context.destination);
                }
            } else {
                let scope2 = this;
                // KEEP-ALIVE. WebKit suspends a backgrounded <video> unless it
                // has a decodable audio track AND is unmuted - measured three
                // times over: muted-with-no-track and unmuted-with-no-track both
                // froze the instant the page hid, while unmuted-with-a-silent-
                // track kept decoding. Our audio is slaved to the element clock,
                // so a suspended element silences the feed within ~2 s of the
                // operator switching Spaces.
                // Unmuting is safe on the WASM path specifically: Safari's
                // CapabilitiesFilter always drops the 16-channel Opus set, so
                // the element carries either the silent stereo AAC keep-alive
                // track or no audio track at all. Both are silent. On Chromium
                // the Opus set IS decodable and unmuting would double the audio,
                // so the mute pin stands there.
                // ?keepalive=0 opts out. Headless WebKit refuses unmuted
                // playback outright (it has no real output device), so a harness
                // that leaves this on measures a paused element rather than the
                // pipeline it meant to test. The keep-alive is verified in real
                // Safari by hand; harnesses turn it off and test everything else.
                // UNMUTE ONLY WHEN THE ELEMENT CARRIES SILENCE, read from
                // dash.js rather than inferred from the platform. The old test
                // was _feedBackend === 'wasm', a proxy for "Safari dropped the
                // Opus set, so whatever is left is silent". It held the element
                // muted forever on Chromium, which decodes the programme, and a
                // muted element gets no media session there at all: measured on
                // a Galaxy S25, background playback with no notification and
                // nothing to press. Asking which track is actually attached
                // covers both engines and needs no per-browser knowledge.
                let keepAliveEnabled =
                    new URLSearchParams(window.location.search).get('keepalive') !== '0';
                let elementCarriesSilence = function () {
                    try {
                        const mp = scope2.videoPlayer.dash && scope2.videoPlayer.dash.mediaPlayer;
                        if (!mp || !mp.getCurrentTrackFor) return false;
                        const t = mp.getCurrentTrackFor('audio');
                        // No track at all is not silence worth unmuting for: it
                        // buys no media session on either engine, and WebKit
                        // suspends the element the same way regardless.
                        return !!t && (t.audioChannelConfiguration || []).indexOf('2') !== -1;
                    } catch (e) { return false; }
                };
                // GATED ON A REAL GESTURE. WebKit pauses an unmuted element that
                // began playing without one, so unmuting unconditionally breaks
                // muted autoplay outright - it stopped playback dead in every
                // headless harness. A user pressing play is a gesture, so the
                // keep-alive still applies exactly when a person is watching;
                // an autoplaying muted page keeps working and simply forgoes it.
                let sawGesture = false;
                ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) {
                    document.addEventListener(ev, function () { sawGesture = true; },
                        { capture: true, passive: true });
                });
                // While the element path has the sound (_elementPath), the
                // pin holds the element at the viewer's mute instead, so the
                // pin and the reroutes below stay in place across a hand-over
                // and the feed's way back finds them as they were.
                let pin = function () {
                    try {
                        let el = scope2.videoPlayer.tech({ IWillNotUseThisInPlugins: true }).el();
                        if (!el) return;
                        if (scope2._elementOn) {
                            if (el.muted !== !!scope2._uiMuted) el.muted = !!scope2._uiMuted;
                        } else if (keepAliveEnabled && sawGesture && elementCarriesSilence()) {
                            if (el.muted) el.muted = false;
                        } else if (!el.muted) el.muted = true;
                    } catch (e) { /* tech not ready yet */ }
                };
                pin();
                this._mutePin = setInterval(pin, 500);
                // Kept so teardown can remove it: left behind, it re-muted the
                // element the degraded fallback had just unmuted, and every
                // reset() stacked one more.
                this._pinOnVolume = pin;
                this.videoPlayer.on('volumechange', pin);

                // videojs reads muted() from the element, and the pin owns the
                // element's muted (held true, or false only while it carries
                // the silent keep-alive), so the button would show the pin's
                // state and do nothing. Reroute the player's muted() to a
                // UI-intent flag driving masterGain: the button works again,
                // and the element stays silent either way.
                if (!this._origMuted) {
                    this._origMuted = this.videoPlayer.muted.bind(this.videoPlayer);
                    this._uiMuted = false;
                    this.videoPlayer.muted = function (m) {
                        if (m === undefined) return scope2._uiMuted;
                        // A write from the mute toggle's icon update is the
                        // element mirrored back (see below), never a tap.
                        if (scope2._mirroringMute) return scope2.videoPlayer;
                        const next = !!m;
                        if (next === scope2._uiMuted) return scope2.videoPlayer;
                        scope2._uiMuted = next;
                        if (scope2.masterGain && scope2.masterGain.gain)
                            scope2._setMasterGain(next ? 0 : scope2.videoPlayer.volume());
                        scope2.videoPlayer.trigger('volumechange');
                        return scope2.videoPlayer;
                    };
                }
                // THE ELEMENT'S muted IS NOT THE VIEWER'S INTENT. Under IS_IOS,
                // MuteToggle.updateIcon_ writes player.muted(tech_.el_.muted)
                // on every loadstart and volumechange (video.es.js:15438), and
                // the pin above holds that element muted. Through the reroute
                // that write lands in _uiMuted, so the viewer's intent latched
                // to the ELEMENT: masterGain sat at 0 behind a muted icon.
                // Guarding only our own volumechange dispatch was not enough,
                // because the pin's first el.muted = true fires a native
                // volumechange and src() fires loadstart, both after the
                // reroute is in place. Measured on the iPhone Xs (iOS 18.7):
                // every VOD clip loaded muted until the toggle was pressed. A
                // live stream recovered by accident, since the pin unmutes an
                // element carrying the keep-alive after the first tap and the
                // same mirror then wrote false. Flag the icon update itself, so
                // the mirror never reaches the setter, whatever event drives it.
                const cbm = this.videoPlayer.controlBar;
                const mt = cbm && cbm.volumePanel && cbm.volumePanel.muteToggle;
                if (mt && typeof mt.updateIcon_ === 'function' && !mt._mirrorGuarded) {
                    const updateIcon = mt.updateIcon_;
                    mt.updateIcon_ = function () {
                        const prev = scope2._mirroringMute;
                        scope2._mirroringMute = true;
                        try { return updateIcon.apply(this, arguments); }
                        finally { scope2._mirroringMute = prev; }
                    };
                    mt._mirrorGuarded = true;
                }
            }

            // iOS Safari has no MediaSource, only ManagedMediaSource, and WebKit
            // only activates MMS when remote playback is disabled (or an AirPlay
            // source alternative exists) - without this, sourceopen never fires
            // and playback silently never starts. Harmless everywhere else.
            try {
                const vel = this.videoPlayer.tech({ IWillNotUseThisInPlugins: true }).el();
                if (!window.MediaSource && window.ManagedMediaSource) {
                    if (vel) vel.disableRemotePlayback = true;
                }
                // playsinline, unconditionally: without it iPhone enters the
                // native fullscreen player on play(), which blacks out the
                // WebGL sphere that paints from this element. Harmless
                // everywhere else. Probe run kc5du0 verified inline 4K
                // playback with the attribute present.
                if (vel) {
                    vel.setAttribute('playsinline', '');
                    vel.setAttribute('webkit-playsinline', '');
                }
                // THE VOLUME CONTROL ASKS THE WRONG ELEMENT ON iOS. video.js
                // decides whether to show it from Html5.canControlVolume(),
                // which probes whether setting a video element's .volume
                // sticks. On iOS it does not, so the panel is hidden and the
                // iPhone Xs run on 2026-08-28 had a control that could not be
                // tapped. That probe is correct about the element and
                // irrelevant here: on the WASM feed the element is muted and
                // every audible sample comes from masterGain in Web Audio,
                // which the existing volumechange handler already drives. So
                // re-enable the control on the feed path only, where our own
                // gain node is what the slider actually moves.
                if (this._feedBackend === 'wasm') {
                    const tech = this.videoPlayer.tech({ IWillNotUseThisInPlugins: true });
                    if (tech) tech.featuresVolumeControl = true;
                    // The PANEL and the CONTROL inside it are hidden by two
                    // separate checkVolumeSupport calls, so unhiding the panel
                    // alone left a slider that opened and did nothing, reported
                    // from the iPhone Xs on rf34.
                    const cb = this.videoPlayer.controlBar;
                    const vp = cb && cb.volumePanel;
                    if (vp && vp.removeClass) vp.removeClass('vjs-hidden');
                    // THE SLIDER IS A MOUSE CONTROL. video.js binds touchstart to
                    // the same handler as mousedown and applies the value where
                    // the finger LANDS, with no drag and no lift required
                    // (video.es.js:12958, :1530), and under the fork's own
                    // max-width:480px rule that target is about 35 x 3 px with
                    // gain 0 at its left edge. On an iPhone Xs a tap meant to
                    // nudge the level silenced the player outright, twice in one
                    // session (probes rhr9k0 and wsa46k, masterGain measured at
                    // 0.00). Touch keeps the panel and the mute toggle, which the
                    // mirror guard on updateIcon_ above makes work on iOS; level lives
                    // on the hardware buttons there, as it does in every other
                    // mobile player.
                    const fine = !window.matchMedia
                        || window.matchMedia('(any-pointer: fine)').matches;
                    const vc = vp && vp.volumeControl;
                    if (fine && vc && vc.removeClass) vc.removeClass('vjs-hidden');
                    // AND THE EVENT NEVER ARRIVES ON iOS. video.js relays
                    // 'volumechange' from the media element, and setting
                    // element.volume is a no-op there, so the element never
                    // fires it and the masterGain handler below never runs: the
                    // slider moved and nothing got louder. Drive the gain from
                    // the setter instead, which is the call the slider actually
                    // makes. The event handler stays for engines that do fire.
                    // VIRTUALISE THE LEVEL, do not just mirror it. Reading it
                    // back from the element is what broke rf35 on the iPhone Xs:
                    // a tap on the slider set volume 0, iOS ignored the write so
                    // the element still reported 1, the bar never moved, and the
                    // gain went to 0 and stayed there. The result was a control
                    // that felt dead and a player with no sound at all, with the
                    // UI insisting the volume was full. Keeping the value here
                    // makes the bar, the getter and the gain the same number, so
                    // a slider move is visible and reversible.
                    // Installed once and undone in teardown and on a degrade,
                    // as muted() is: wrapped again on every set-up, each wrap
                    // called the one before it.
                    const scopeV = this;
                    if (typeof scopeV._uiVolume !== 'number') scopeV._uiVolume = 1;
                    if (!this._origVolume) this._origVolume = this.videoPlayer.volume.bind(this.videoPlayer);
                    const origVolume = this._origVolume;
                    this.videoPlayer.volume = function (value) {
                        if (value === undefined) return scopeV._uiVolume;
                        let v = Number(value);
                        if (!isFinite(v)) return scopeV._uiVolume;
                        v = Math.max(0, Math.min(1, v));
                        scopeV._uiVolume = v;
                        try { origVolume(v); } catch (e) { /* iOS ignores the element */ }
                        if (scopeV.masterGain && typeof scopeV._setMasterGain === 'function')
                            scopeV._setMasterGain(scopeV._uiMuted ? 0 : v);
                        // iOS fires no volumechange of its own, because the
                        // element's volume never actually moved, so the control
                        // bar would never redraw without this. The mute toggle
                        // answers it by mirroring the muted element into
                        // muted(), which the guard on updateIcon_ drops.
                        scopeV.videoPlayer.trigger('volumechange');
                        return scopeV.videoPlayer;
                    };
                }
                this._installPseudoFullscreen();
                this._installPictureInPicture();
            } catch (e) { /* tech not ready; dash.js will surface the failure */ }
            this.videoPlayer.src({ type: 'application/dash+xml', src: this.mediaUrl });
            this._wireQualityLevels();
            this.audioPlayer = null;
        } else { // load audio and video from separate mpds
            this.audioPlayer = dashjs.MediaPlayer().create();
            // keep the audio delay identical to the video player's (hook above)
            this.audioPlayer.updateSettings({ streaming: { delay: { liveDelay: LIVE_DELAY_S } } });
            if (!this.sourceNode)
                this.sourceNode = this.context.createMediaElementSource(this.audioElement);
                
            this.videoPlayer.src({ type: 'application/dash+xml', src: this.mediaUrl + 'video.mpd' });
            this.audioPlayer.initialize(this.audioElement);
            this.audioPlayer.setAutoPlay(false);
            this.audioPlayer.attachSource(this.mediaUrl + "audio.mpd");
        }

        let scope = this;

        this.videoPlayer.xr().on("initialized", function () {
            console.log("xr initialized");
            scope._xrReady = true;
            scope._startSetup();

            // playback event handler is only needed if we have separate audio and video players
            if (scope.audioPlayer)
                scope.playbackEventHandler.initialize(scope.videoPlayer, scope.audioPlayer);
        });
        // No 360 view (the WebGL context was refused, see the loadedmetadata
        // handler in dependencies/videojs-xr/plugin.js): the picture stays the
        // plain video and the sound is set up all the same, facing front, the
        // centre of that picture. Before this the whole session was silent.
        this.videoPlayer.xr().on("initfailed", function () {
            console.warn('HOAST360: no 360 picture (' + this.initFailed_ + '); playing the plain video with sound');
            scope._xrFailed = true;
            scope._xrReady = true;
            if (scope.audioPlayer)
                scope.playbackEventHandler.initialize(scope.videoPlayer, scope.audioPlayer);
            scope._startSetup();
        });
    }

    // Bridge dash.js video renditions into video.js's qualityLevels() list, so the
    // httpSourceSelector menu (auto / 1920p / ... / 360p) populates for DASH (which
    // videojs-contrib-dash does not do on its own). Picking a rung pins dash.js to
    // it; "auto" re-enables dash.js ABR.
    _wireQualityLevels() {
        let scope = this;
        let player = this.videoPlayer;
        let qualityLevels = player.qualityLevels();
        let wired = false;
        let attach = function () {
            if (wired) return;
            let mp = player.dash && player.dash.mediaPlayer;
            if (!mp || !mp.getBitrateInfoListFor) return;
            wired = true;
            let reconcileTimer = null;
            // The levels outlive the dash.js player they were made for: reset()
            // resets it and a new source replaces it. And the in-place recovery
            // (_recoverInPlace) re-attaches the source to the SAME player, which
            // has no active period until the stream is back; dash.js throws on a
            // quality call then. A pick that lands in that gap is kept in the
            // levels and applied once the period is active again (see
            // onPeriod below); for a replaced player it is dropped.
            let current = function () {
                return !player.isDisposed() && player.dash && player.dash.mediaPlayer === mp;
            };
            let reconcile = function () {
                reconcileTimer = null;
                if (!current()) return;
                let on = [];
                for (let i = 0; i < qualityLevels.length; i++)
                    if (qualityLevels[i].enabled) on.push(i);
                // all (or none) enabled -> dash.js ABR ("auto"); exactly one -> pin it
                let auto = (on.length === 0 || on.length === qualityLevels.length);
                // AN EXPLICIT PICK OUTRANKS THE AUTOMATIC CEILING. If a decode
                // error lowered the ABR ceiling and the viewer then chooses that
                // rung anyway, honour it: the ceiling exists to stop ABR
                // looping through a failure, not to overrule a person who can
                // see the picture and decide for themselves.
                if (!auto && scope._abrCeilingKbps) {
                    mp.updateSettings({ streaming: { abr: { maxBitrate: { video: -1 } } } });
                    scope._abrCeilingKbps = 0;
                }
                mp.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: auto } } } });
                try {
                    if (!auto) {
                        mp.setQualityFor('video', on[on.length - 1], true);
                    } else if (mp.getQualityFor) {
                        // Back to adaptive. Re-report the current rendition even
                        // though it has not changed, so the menu rebuilds and stops
                        // showing Auto and the old rung ticked at the same time.
                        reportSelection(mp.getQualityFor('video'), true);
                    }
                } catch (e) { /* no active period yet: onPeriod applies the pick */ }
            };
            let schedule = function () {
                if (reconcileTimer) clearTimeout(reconcileTimer);
                reconcileTimer = setTimeout(reconcile, 0);   // coalesce the menu's per-level sets
            };
            // dash.js loads the next period of a multi-period stream ahead and
            // sends its quality events and its streamInitialized as well, while
            // the list describes the period being played; a preloaded period
            // sends only streamActivated once it plays.
            let isActivePeriod = function (streamId) {
                try {
                    let s = mp.getActiveStream();
                    return !!s && s.getStreamInfo().id === streamId;
                } catch (e) {
                    return false;
                }
            };
            // The rungs, rebuilt only when the period's renditions differ from
            // the list's (a re-attach of the same stream keeps them, so a pick
            // survives it).
            let populate = function () {
                let reps = mp.getBitrateInfoListFor('video') || [];
                if (!reps.length) return;
                let same = reps.length === qualityLevels.length && reps.every(function (rep, i) {
                    return qualityLevels[i].height === rep.height && qualityLevels[i].bitrate === rep.bitrate;
                });
                if (same) return;
                for (let i = qualityLevels.length - 1; i >= 0; i--)
                    qualityLevels.removeQualityLevel(qualityLevels[i]);
                reps.forEach(function (rep) {
                    qualityLevels.addQualityLevel({
                        id: 'v' + rep.qualityIndex,
                        width: rep.width,
                        height: rep.height,
                        bandwidth: rep.bitrate,   // the lib reads .bandwidth, not .bitrate
                        enabled: function (enable) {
                            if (enable === undefined) return this.__on !== false;
                            this.__on = enable;
                            schedule();           // menu selection -> drive dash.js directly
                            return enable;
                        }
                    });
                });
            };
            // The OTHER half of the tech's contract, and the reason the quality
            // menu used to misbehave here. videojs-contrib-quality-levels keeps
            // the active rendition in selectedIndex_, and the menu plugin
            // rebuilds itself on the list's 'change' event; VHS does this for
            // HLS, so the plugin is correct there. Populating the list without
            // ever reporting the selection left selectedIndex at -1 forever, so
            // no rung matched, nothing was ticked at startup, and clicks never
            // cleared the previous highlight because no rebuild was ever
            // triggered. That is our omission, not the plugin's bug.
            // force = report even when the index has not moved. Needed when the
            // user picks Auto: adaptive mode resumes but dash.js often keeps the
            // same rendition, so no qualityChangeRendered follows, no rebuild
            // happens, and the menu is left showing both Auto (marked by the
            // click) and the previously active rung.
            let reportSelection = function (index, force) {
                if (typeof index !== 'number' || index < 0) return;
                if (qualityLevels.selectedIndex === index && !force) return;
                qualityLevels.selectedIndex_ = index;
                qualityLevels.trigger({ type: 'change', selectedIndex: index });
            };
            // dash.js reports the rendition it has actually rendered. Our rungs
            // are added in getBitrateInfoListFor order, so list index and
            // dash.js quality index line up.
            mp.on('qualityChangeRendered', function (e) {
                if (e && e.mediaType === 'video' && isActivePeriod(e.streamId)) reportSelection(e.newQuality);
            });
            // A pick made while PAUSED renders nothing, so the event above never
            // arrives and the menu keeps its previous tick until playback
            // resumes: the switch has happened, only the highlight lies. Same
            // shape as the Auto case that force exists for, one step further
            // out. dash.js announces the switch it is about to make separately,
            // and that does fire while paused, so report it too. force, because
            // picking the rendition dash.js already holds is exactly the case
            // that otherwise reports nothing. The rendered event still follows
            // and agrees; this only makes the menu honest sooner.
            mp.on('qualityChangeRequested', function (e) {
                if (e && e.mediaType === 'video' && e.streamInfo && isActivePeriod(e.streamInfo.id))
                    reportSelection(e.newQuality, true);
            });
            let onPeriod = function (e) {
                if (!e || !e.streamInfo || !isActivePeriod(e.streamInfo.id)) return;
                populate();
                // A pick made while no period was active (the re-attach above)
                // or kept through it: apply it now. Otherwise report whatever
                // dash.js already chose, before any switch happens.
                let on = 0;
                for (let i = 0; i < qualityLevels.length; i++) if (qualityLevels[i].enabled) on++;
                if (on > 0 && on < qualityLevels.length) reconcile();
                else if (mp.getQualityFor) reportSelection(mp.getQualityFor('video'));
            };
            mp.on('streamInitialized', onPeriod);
            mp.on('streamActivated', onPeriod);
            populate();   // in case the stream is already initialized
            if (mp.getQualityFor) reportSelection(mp.getQualityFor('video'));
        };
        attach();
        player.one('loadstart', attach);
        player.one('loadedmetadata', attach);
    }

    reset() {
        // Only the page that built no audio graph at all stops here. Safari
        // fails the native Opus probe and plays on the WASM feed, whose graph,
        // feed and timers the rest of this tears down; returning early for it
        // left them all running after a reset.
        if (!this.opusSupport && !this._useSegmentFeed) {
            this.videoPlayer.reset();
            return;
        }

        if (this.audioPlayer)
            this.playbackEventHandler.reset();

        this.videoPlayer.pause();
        this._disconnectAudio();
        this.videoPlayer.xr().reset();
        this.videoPlayer.dash.mediaPlayer.reset();
        this.videoPlayer.reset(); // this triggers an error "failed to remove source buffer from media source", but seems to work anyway
        if (this.audioPlayer)
            this.audioPlayer.reset();
    }

    _disconnectAudio() {
        // feed teardown must run before dash.mediaPlayer.reset() so no
        // listener remains on a dead MediaPlayer
        if (this.audioFeed) { this.audioFeed.destroy(); this.audioFeed = null; }
        if (this._peakMeter) { this._peakMeter.close(); this._peakMeter = null; }
        // null-guards: with graph construction deferred to the first decode, a
        // reset() can arrive before _setupAudio ever ran (masterGain is still
        // the number 0 then), and an unguarded dereference wedges reset()
        if (this.sourceNode) try { this.sourceNode.disconnect(); } catch (e) { /* already disconnected */ }
        if (this._elementSink) { try { this._elementSink.disconnect(); } catch (e) { /* already disconnected */ } this._elementSink = null; }
        if (this._elementGate) { try { this._elementGate.disconnect(); } catch (e) { /* already disconnected */ } this._elementGate = null; }
        if (this._elementSwitch) { clearTimeout(this._elementSwitch); this._elementSwitch = null; }
        this._elementOn = false;
        this._feedStatus = null;
        if (this._mutePin) { clearInterval(this._mutePin); this._mutePin = null; }
        if (this._pinOnVolume) { this.videoPlayer.off('volumechange', this._pinOnVolume); this._pinOnVolume = null; }
        if (this._mediaSessionSync) { clearInterval(this._mediaSessionSync); this._mediaSessionSync = null; }
        this._pipInstalled = false;
        if (this._origMuted) { this.videoPlayer.muted = this._origMuted; this._origMuted = null; }
        if (this._origVolume) { this.videoPlayer.volume = this._origVolume; this._origVolume = null; }
        // the leave fade's node and timers belong to this graph
        this._clearLeaveRestore();
        this._leaveRestoreAt = null;
        if (this._leaveGain) { try { this._leaveGain.disconnect(); } catch (e) { /* already disconnected */ } this._leaveGain = null; }
        if (this.rotator && this.rotator.out) this.rotator.out.disconnect();
        if (this.normalisation && this.normalisation.out) this.normalisation.out.disconnect();
        if (this.multiplier && this.multiplier.out) this.multiplier.out.disconnect();
        if (this.decoder && this.decoder.out) this.decoder.out.disconnect();
        if (this.masterGain && this.masterGain.disconnect) this.masterGain.disconnect();
    }

    _startSetup() {
        if (this.audioSetupComplete || this.videoSetupComplete) return;
        if (!this._xrReady) return;
        // Combined-path feed: wait for the first decoded segment so the graph
        // is built with the stream's channel count (16 or 25), not the page's
        // guess. With the 30 s live delay the first decode lands well before
        // playout. If the feed degrades instead, build on the legacy path.
        if (this._useSegmentFeed && !this._feedDegraded && !this._feedN) return;
        this._setupAudio();
        this._setupVideo();
    }

    _attachSegmentFeed(mediaPlayer) {
        if (!this.audioFeed) {
            let scope = this;
            this.audioFeed = new SegmentAudioFeed({
                context: this.context,
                decodeBackend: this._feedBackend === 'wasm' ? new WasmOpusBackend() : null,
                selfFetchAudio: this._feedBackend === 'wasm',
                renderReady: !!this._irsReady,
                audioDelayS: this.audioDelayS,
                // what the page's own graph delays the sound by: the binaural filters and the limiter's look-ahead
                graphLatencyS: FILTER_DELAY_S + (this._limiterOn ? LIMITER_LOOKAHEAD_S : 0),
                // the 360 view draws the frame that belongs to the sound (pictureDue below)
                pictureLeadS: function () { const xr = scope._canvasShown(); return xr ? xr.pictureLead() : null; },
                getElement: function () {
                    try { return scope.videoPlayer.tech({ IWillNotUseThisInPlugins: true }).el(); }
                    catch (e) { return document.querySelector('#hoast360-player video, .video-js video'); }
                },
                onReady: function (n) { scope._onFeedReady(n); },
                onDegrade: function (why, handover) { scope._onFeedDegrade(why, handover); },
                onRecover: function (handover) { scope._onFeedRecover(handover); },
                onStatus: function (status) { scope._onFeedStatus(status); }
            });
            // read-only debug surface for measurement harnesses
            window.__hoastAudioFeed = function () { return scope.audioFeed ? scope.audioFeed.stats() : null; };
        }
        this.audioFeed.attach(mediaPlayer);
    }

    // The 360 plugin while its canvas is the picture on screen, else null: not
    // the plain video after a refused WebGL context, not the element in
    // picture-in-picture, and not a hidden canvas (the rig's flat view hides
    // it and shows the element).
    _canvasShown() {
        if (!this._xrReady || this._xrFailed || document.pictureInPictureElement) return null;
        try {
            // an iPhone's picture-in-picture and its own fullscreen player
            const mode = this.videoPlayer.xr().getVideoEl_().webkitPresentationMode;
            if (mode && mode !== 'inline') return null;
            const xr = this.videoPlayer.xr(), r = xr.renderer;
            return r && r.domElement && r.domElement.getClientRects().length ? xr : null;
        } catch (e) { return null; }
    }

    _onFeedReady(n) {
        let order = Math.round(Math.sqrt(n)) - 1;
        if ((order + 1) * (order + 1) !== n || order < 1 || order > this.maxOrder) {
            console.error('HOAST360: stream has ' + n + ' audio channels, which is not a supported ambisonic layout; using element audio');
            if (this.audioFeed) this.audioFeed.forceDegrade('unsupported-channel-count');
            return;
        }
        if (order !== this.order && this.audioSetupComplete) {
            // the feed failed before its first decode, the graph was built
            // for the element path at the page's order, and the feed's
            // first decode came with a probe: the graph cannot change order
            // while it plays
            console.error('HOAST360: stream is order ' + order + ' but the audio graph was built for order '
                + this.order + '; the element audio stays');
            if (this.audioFeed) this.audioFeed.forceDegrade('order-differs-from-graph');
            return;
        }
        if (order !== this.order) {
            console.warn('HOAST360: stream is order ' + order + ' (' + n + ' ch); page requested order '
                + this.order + '. Using the stream order.');
            this.order = order;
            this._setOrderDependentVariables();
        }
        this._feedN = n;
        this._startSetup();
    }

    // THE FEED HANDS THE SOUND OVER, and may take it back (_onFeedRecover):
    // it stops after decode failures, probes one segment at growing
    // intervals, and returns when a probe decodes. handover is { atCtx,
    // fadeS }: the feed's sound fades out linearly from context time atCtx
    // over fadeS, and the element path fades in over the same span
    // (_elementPath). Called before the graph is built too: the feed can
    // fail during set-up (an on-demand manifest that self-fetch cannot
    // address), and the graph is then built for the element path.
    _onFeedDegrade(reason, handover) {
        console.warn('HOAST360: element audio path takes over (' + reason + ')');
        this._feedDegraded = true;
        if (!this.audioSetupComplete) {
            this._startSetup();
            return;
        }
        this._elementPath(true, handover);
    }

    // THE FEED TAKES THE SOUND BACK: its first node fades in from atCtx over
    // fadeS, the element path fades out over the same span.
    _onFeedRecover(handover) {
        console.log('HOAST360: the segment feed has the sound again');
        this._feedDegraded = false;
        // a graph built while the feed was down has the feed unconnected
        if (this.audioFeed && this.rotator && this._feedN) this.audioFeed.connectTo(this.rotator.in);
        this._elementPath(false, handover);
    }

    // What the page can show about where the sound comes from: the feed's
    // status (SegmentAudioFeed.status: state 'feed', 'fallback',
    // 'recovering' or 'off', breaker, reason, probes, probeInS), as the
    // player event 'audiofeedstatus' (listener(event, status)) on every
    // change and from audioFeedStatus() at any time; null without a feed.
    _onFeedStatus(status) {
        this._feedStatus = status;
        try { this.videoPlayer.trigger('audiofeedstatus', status); } catch (e) { /* player gone */ }
    }

    // Delay the sound against the picture, in seconds (negative: earlier), for
    // a screen whose picture reaches the eye after the sound reaches the ear.
    // Applies on the segment feed (the WASM and decodeAudioData paths); where
    // the <video> element plays the sound itself (the legacy path) it does
    // nothing. Callable before or after initialize; a change while playing
    // restarts the sound with a short fade.
    setAudioDelay(s) {
        this.audioDelayS = SegmentAudioFeed.clampDelay(s);
        if (this.audioFeed) this.audioFeed.setAudioDelay(this.audioDelayS);
        return this.audioDelayS;
    }

    // The page's loudness normalisation gain, in dB, reached by a linear ramp
    // over rampS seconds (0: at once). Before the audio graph exists it is
    // kept and applied when the graph is built. Returns the gain set.
    setLoudnessGain(db, rampS) {
        const v = isFinite(db) ? Math.max(-40, Math.min(24, db)) : 0;
        this._loudnessDb = v;
        const g = this.loudnessGain;
        if (!g || !this.context) return v;
        const t = this.context.currentTime, lin = Math.pow(10, v / 20);
        try {
            g.gain.cancelScheduledValues(t);
            g.gain.setValueAtTime(g.gain.value, t);
            if (rampS > 0) g.gain.linearRampToValueAtTime(lin, t + rampS);
            else g.gain.setValueAtTime(lin, t);
        } catch (e) { g.gain.value = lin; }
        return v;
    }

    // Adds an on/off item to the settings menu: { label, get, set }. The cog
    // belongs to videojs-http-source-selector, which builds the menu from the
    // picture qualities and builds it again on every quality change, so the
    // page's items are added, at the top, each time it does. The cog appears once the
    // manifest is loaded; an item added before then waits for it.
    addSettingsToggle(toggle) {
        if (!toggle || typeof toggle.get !== 'function' || typeof toggle.set !== 'function') return;
        (this._settingsToggles = this._settingsToggles || []).push(toggle);
        const player = this.videoPlayer, scope = this;
        if (!player) return;
        const hook = () => {
            const btn = player.controlBar && player.controlBar.getChild('SourceMenuButton');
            if (!btn) return false;
            if (!btn._hoastToggles) {
                btn._hoastToggles = true;
                const base = btn.createItems.bind(btn);
                btn.createItems = function () {
                    // first, since the menu scrolls beyond a few qualities
                    const ts = scope._settingsToggles || [];
                    return ts.map((t, i) => new SettingsToggleItem(player, { label: t.label, toggle: t, last: i === ts.length - 1 }))
                        .concat(base());
                };
            }
            btn.update();
            return true;
        };
        if (!hook()) player.one('loadedmetadata', () => setTimeout(hook, 0));
    }

    // The highest peak, in dBFS, that the safety limiter lets through
    // essentially untouched in this browser (LIMITER): a page raising a
    // quiet programme stops there. 0 without the limiter (?nolimiter).
    limiterTransparentDb() {
        return this._limiterOn ? LIMITER_SET.transparentDb : 0;
    }

    // The highest true peak of the decoder's output, in dBTP, measured since
    // the last call (OutputPeakMeter.js), both ears, before the loudness gain
    // and the volume; null before the audio graph exists, -Infinity in silence.
    // A worker measures, so a peak is reported one call after the one that
    // took it. A page that wants to miss nothing calls at least every 0.5 s.
    readOutputPeak() {
        if (!this._peakMeter) return null;
        const m = this._peakMeter.read();
        return m > 0 ? 20 * Math.log10(m) : -Infinity;
    }

    audioFeedStatus() {
        return this.audioFeed ? this.audioFeed.status() : null;
    }

    // Makes the element path audible (on) or silent, from the feed's
    // handover { atCtx, fadeS }, or at once when there is none.
    // Captured (?capture): the element's capture reaches the rotator
    // through _elementGate, whose gain ramps over the same span as the
    // feed's fade, on the same clock, so the two sum to one.
    // Not captured (the default in feed mode): the element plays out
    // directly and only its muted flag can switch it, by a timer at atCtx;
    // that is not sample-accurate, and the step is the browser's. On Safari
    // the element carries only the silent keep-alive track (Safari drops
    // the 16-channel Opus set), so the element path is silent there either
    // way. Neither route lines the element up with the feed: the element's
    // own audio has Chromium's MSE delay (see IS_CHROMIUM).
    _elementPath(on, handover) {
        const ctx = this.context;
        const now = ctx.currentTime;
        const at = handover && isFinite(handover.atCtx) ? Math.max(now, handover.atCtx) : now;
        const fadeS = handover && handover.fadeS > 0 ? handover.fadeS : 0;
        if (this._noCapture) {
            if (this._elementSwitch) { clearTimeout(this._elementSwitch); this._elementSwitch = null; }
            const scope = this;
            const apply = function () {
                scope._elementSwitch = null;
                scope._elementOn = on;
                if (scope._pinOnVolume) scope._pinOnVolume();
            };
            if (at > now) this._elementSwitch = setTimeout(apply, (at - now) * 1000);
            else apply();
            return;
        }
        if (!this.sourceNode || !this.rotator) return;
        if (!this._elementGate) {
            this._elementGate = ctx.createGain();
            this._elementGate.gain.value = 0;
            this.sourceNode.channelCount = this.numCh;
            this.sourceNode.connect(this._elementGate);
            this._elementGate.connect(this.rotator.in);
        }
        this._elementOn = on;
        const g = this._elementGate.gain;
        g.cancelScheduledValues(at);
        g.setValueAtTime(on ? 0 : 1, at);
        if (fadeS > 0) g.linearRampToValueAtTime(on ? 1 : 0, at + fadeS);
        else g.setValueAtTime(on ? 1 : 0, at);
    }

    _setupAudio() {
        let scope = this;

        // initialize ambisonic rotator
        this.rotator = new HOASTRotator(this.context, this.order);
        console.log(this.rotator);

        // SN3D (the stream, AmbiX) into N3D (the filters, the zoom matrix):
        // see AmbisonicNormalisation.js. ?legacynorm keeps the old levels.
        this.normalisation = new AmbisonicNormalisation(this.context, this.order,
            !new URLSearchParams(location.search).has('legacynorm'));
        this.rotator.out.connect(this.normalisation.in);

        // BUILD THE ZOOM MATRIX AT THE STREAM'S ORDER, NOT ALWAYS THE FOURTH.
        // MatrixMultiplier allocates a GainNode per matrix cell, so order 4 is
        // 625 live nodes plus a 25-way splitter and merger. On a third-order
        // stream, which is everything this project serves, 369 of those nodes
        // multiply inputs that do not exist, and every one of them still runs
        // in the audio graph on every render quantum. That is real work on a
        // phone already near its limit; an iPhone Xs was crashing its tab on
        // 2026-08-28.
        //
        // Slicing the zoom matrix to the stream's channel count is exact, not
        // an approximation: the discarded columns multiply absent inputs, and
        // the discarded rows produce components the decoder never reads.
        this.multiplier = new MatrixMultiplier(this.context, this.order);
        console.log(this.multiplier);

        this.decoder = new HOASTBinDecoder(this.context, this.order);
        console.log(this.decoder);

        var loader_filters = new HOASTloader(this.context, this.order, this.irs, (foaBuffer, hoaBuffer) => {
            this.decoder.updateFilters(foaBuffer, hoaBuffer);
            // Until this fires, HoastBinauralDecoder runs resetFilters()'s
            // cardioid placeholders: quiet, essentially non-spatial. On the
            // element-audio path that window is short and masked by startup;
            // on the WASM feed it lasted seconds and was heard as "a quiet
            // tone that suddenly gets louder" (2026-08-25). Let the feed hold
            // its audio until the real HRIRs are in, so the first thing heard
            // is the actual render.
            this._irsReady = true;
            if (this.audioFeed) this.audioFeed.setRenderReady(true);

            if (this.audioPlayer)
                this.playbackEventHandler.setAllBuffersLoaded(true);
        });
        loader_filters.load();

        this.masterGain = this.context.createGain();
        // FROM THE UI STATE, NOT 1.0. The graph is built when the first segment
        // has been decoded, and the volumechange handler below is added only
        // then, so what the viewer set during start-up is read from the player
        // here. Its muted() and volume() are the viewer's on every path.
        this.masterGain.gain.value = this.videoPlayer.muted() ? 0 : this.videoPlayer.volume();
        // RAMPED, never assigned. Writing .gain.value steps the gain within a
        // single sample, which is a click whenever audio is already flowing -
        // audible at startup as a pop just before playback, because the UI-mute
        // flag clears and the gain jumps 0 -> volume in one sample. 15 ms is
        // short enough to feel instant on a slider and long enough to be
        // inaudible as a transient.
        this._setMasterGain = function (v) {
            var g = scope.masterGain;
            if (!g || !g.gain) return;
            var t = scope.context.currentTime;
            try {
                g.gain.cancelScheduledValues(t);
                g.gain.setValueAtTime(g.gain.value, t);
                g.gain.linearRampToValueAtTime(v, t + 0.015);
            } catch (e) { g.gain.value = v; }   // pre-Web-Audio-1.1 fallback
        };

        this.videoPlayer.on("volumechange", function () {
            if (!scope.masterGain)
                return;

            // In no-capture feed mode the element itself is pinned muted and
            // the player's muted() is rerouted to the UI-intent flag, which
            // together with the volume slider drives the feed audio level.
            if (scope._noCapture && scope._useSegmentFeed && !scope._feedDegraded) {
                scope._setMasterGain(scope._uiMuted ? 0 : this.volume());
                return;
            }

            if (this.muted())
                scope._setMasterGain(0);
            else
                scope._setMasterGain(this.volume());
        });

        if (this._useSegmentFeed && this.audioFeed && this._feedN && !this._feedDegraded) {
            // Decoded segment audio drives the graph, bypassing Chromium's
            // fixed MSE tap delay. The element stays silent: pinned muted
            // when not captured (the default), or captured (?capture) and
            // pulled through _elementSink at zero gain. It joins the graph
            // only while the feed has handed the sound over (_elementPath).
            this.audioFeed.connectTo(this.rotator.in);
        } else if (this._useSegmentFeed) {
            // The feed failed before this graph was built, which is normal,
            // not exceptional: an on-demand manifest addresses audio with
            // SegmentBase, self-fetch only understands SegmentTemplate, and
            // it gives up at once because a manifest shape is not a
            // transient error. The element path has the sound from the
            // start, so a feed that recovers can take it back
            // (_onFeedRecover). Captured, that is through _elementGate. Not
            // captured, no MediaElementSource exists and none may be made
            // here: createMediaElementSource reroutes the element into the
            // graph, so an element about to play its own audio would go
            // silent. _elementPath then only has the mute pin let the
            // element sound. This branch once read sourceNode.channelCount
            // in that mode and threw on null, killing playback outright,
            // which is how a VOD clip in Safari became a spinner that never
            // resolved.
            this._elementPath(true, null);
        } else if (!this._noCapture) {
            this.sourceNode.channelCount = this.numCh;
            this.sourceNode.connect(this.rotator.in);
        }

        if (this.zoomEnabled) {
            this.normalisation.out.connect(this.multiplier.in);
            this.multiplier.out.connect(this.decoder.in);
        }
        else {
            this.normalisation.out.connect(this.decoder.in);
        }
        
        // LOUDNESS: the page's normalisation gain (setLoudnessGain) sits
        // before the volume, and the peak meter (readOutputPeak) reads the
        // decoder's output ahead of it, so the page measures headroom on the
        // programme as it arrives, whatever gain it has applied.
        const ctx = this.context;
        this.loudnessGain = ctx.createGain();
        this.loudnessGain.gain.value = Math.pow(10, (this._loudnessDb || 0) / 20);
        this.decoder.out.connect(this.loudnessGain);
        this.loudnessGain.connect(this.masterGain);
        if (this._peakMeter) this._peakMeter.close();
        this._peakMeter = new OutputPeakMeter(ctx, this.decoder.out);

        let tail = this.masterGain;
        if (this._limiterOn) {
            const set = LIMITER_SET;
            this.limiter = ctx.createDynamicsCompressor();
            for (const k of ['threshold', 'knee', 'ratio', 'attack', 'release']) this.limiter[k].value = set[k];
            this._limiterTrim = ctx.createGain();
            this._limiterTrim.gain.value = Math.pow(10, set.trimDb / 20);
            this.masterGain.connect(this.limiter);
            this.limiter.connect(this._limiterTrim);
            tail = this._limiterTrim;
        }
        // Its own node, so the fade on leaving the page (see _fadeForLeave)
        // never fights the volume and mute ramps on masterGain.
        this._leaveGain = ctx.createGain();
        tail.connect(this._leaveGain);
        this._leaveGain.connect(ctx.destination);

        this.audioSetupComplete = true;
    }

    // Fades the whole output out (true) or back in (false) on the leave gain.
    // After a fade out, the sound comes back by itself restoreMs later, but
    // only on a visible page: a hidden one gets it back when it is shown again.
    // See FADE OUT BEFORE THE PAGE GOES in the constructor.
    //
    // The time the sound comes back only ever moves later while it is faded
    // out. One navigation fires several of the signals, and beforeunload,
    // which allows the least, comes after the navigate event or the link
    // click, which allow more: replacing the deadline each time brought the
    // sound back after 1.5 s on a navigation that was still loading.
    // restoreMs 0 means never (pagehide: the page is going).
    _fadeForLeave(out, restoreMs) {
        const g = this._leaveGain;
        if (!g || !this.context || this.context.state === 'closed') return;
        let at = null;
        if (out) {
            at = restoreMs > 0 ? performance.now() + restoreMs : Infinity;
            if (this._leaveRestoreAt != null && this._leaveRestoreAt > at) at = this._leaveRestoreAt;
        }
        this._clearLeaveRestore();
        this._leaveRestoreAt = at;
        const t = this.context.currentTime;
        try {
            g.gain.cancelScheduledValues(t);
            g.gain.setValueAtTime(g.gain.value, t);
            g.gain.linearRampToValueAtTime(out ? 0 : 1, t + LEAVE_FADE_S);
        } catch (e) { g.gain.value = out ? 0 : 1; }
        if (out && at !== Infinity) {
            const scope = this;
            this._leaveRestore = setTimeout(function () {
                scope._leaveRestore = null;
                if (document.visibilityState === 'visible') { scope._fadeForLeave(false); return; }
                scope._leaveOnVisible = function () {
                    if (document.visibilityState === 'visible') scope._fadeForLeave(false);
                };
                document.addEventListener('visibilitychange', scope._leaveOnVisible);
            }, Math.max(0, at - performance.now()));
        }
    }

    _clearLeaveRestore() {
        if (this._leaveRestore) { clearTimeout(this._leaveRestore); this._leaveRestore = null; }
        if (this._leaveOnVisible) {
            document.removeEventListener('visibilitychange', this._leaveOnVisible);
            this._leaveOnVisible = null;
        }
    }

    _setupVideo() {
        // no 360 view: no camera or controls to wire, and the sound stays facing front
        if (this._xrFailed) { this.videoSetupComplete = true; return; }
        this.videoPlayer.xr().camera.rotation.order = 'YZX'; // in THREE Y is vertical axis! -> set to yaw-pitch-roll
        let vidControls = this.videoPlayer.xr().controls3d;
        vidControls.orbit.minDistance = -700;
        vidControls.orbit.maxDistance = 200;

        let scope = this;
        // this.controls3d.orbit.on( .. ) does not work for custom events!
        // view change
        vidControls.orbit.addEventListener("change", function () {
            if (scope.xrActive)
                return;

            // OrbitControls fires 'change' after lookAt(), and three's lookAt
            // refreshes matrixWorld BEFORE it writes the new rotation, so the
            // matrix read here was the camera's previous pose: one step behind
            // for a drag, and on a phone with the gyro the raw phone pose that
            // DeviceOrientationControls had just written, which turns 1:1 with
            // the phone and carries its roll. A finger drag then made the sound
            // field alternate between that and the view, every other frame.
            // Refresh it first.
            const cam = scope.videoPlayer.xr().camera;
            cam.updateMatrixWorld();
            scope.rotator.updateRotationFromCamera(cam.matrixWorld.elements);
        });

        // view change if HMD is used
        this.videoPlayer.xr().on("xrCameraUpdate", function () {
            if (!scope.xrActive)
                return;

            scope.rotator.updateRotationFromCamera(this.xrPose.views[0].transform.matrix);
        });

        if (this.zoomEnabled) {
            vidControls.orbit.addEventListener("zoom", function () { // zoom change
                scope._updateZoom();
            });
        }

        this.videoPlayer.xr().on("xrSessionActivated", function () {
            scope.xrActive = true;
            scope.multiplier.bypass(true);
        });

        this.videoPlayer.xr().on("xrSessionDeactivated", function () {
            scope.xrActive = false;
            scope.multiplier.bypass(false);
            if (scope.zoomEnabled)
                scope._updateZoom();

            this.camera.updateMatrixWorld();
            scope.rotator.updateRotationFromCamera(this.camera.matrixWorld.elements);
        });

        // The 'change' listener only hears the view change from here on. A phone
        // whose first sensor reading came before setup (Android connects the
        // sensor at loadedmetadata) and that then rests still never sends one,
        // so the sound field would face front and level while the picture shows
        // the phone's tilt, until the phone moved. Hand it the current view once.
        if (!this.xrActive) {
            const cam = this.videoPlayer.xr().camera;
            cam.updateMatrixWorld();
            this.rotator.updateRotationFromCamera(cam.matrixWorld.elements);
        }

        this.videoSetupComplete = true;
    }

    _updateZoom() {
        let currentDistance = this.videoPlayer.xr().controls3d.orbit.currentDistance;
        let minDistance = this.videoPlayer.xr().controls3d.orbit.minDistance;

        let zoomFactor = (minDistance + currentDistance) / minDistance;
        if (zoomFactor >= minZoomfactor && zoomFactor <= maxZoomfactor) {
            let newZoomIndex = Math.round((zoomFactor - minZoomfactor) / stepsize);
            if (newZoomIndex != this.zoomIndex) {
                this.multiplier.updateMtx(this._sliceZoomMtx(zoomMtx[newZoomIndex]));
                this.zoomIndex = newZoomIndex;
            }
        }
    }

    _setOrderDependentVariables() {
        this.numCh = (this.order + 1) * (this.order + 1);

        // irUrl may be a full URL, a path from the site root ('/irs/', as this
        // project's page passes it) or a path without the leading slash, which
        // has always meant the same root. Pasting the origin, a slash and
        // '/irs/' together asked for //irs/hoast_o3.wav: nginx's merge_slashes
        // hid it, a host that keeps both slashes would not.
        const file = 'hoast_o' + this.order + '.wav';
        const root = window.location.protocol + '//' + window.location.host + '/';
        if (this.irUrl.includes('://')) // protocol already included
            this.irs = this.irUrl + file;
        else
            this.irs = root + this.irUrl.replace(/^\/+/, '') + file;
    }
}
