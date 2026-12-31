// Names the type checker cannot see on its own (npm run typecheck, tsconfig.json).

// set by webpack's DefinePlugin: the decoder file's hashed name (webpack.config.js)
declare const __OPUS_DECODER_FILE__: string;

// Safari's MediaSource for iOS, not in TypeScript's DOM library
interface Window {
    ManagedMediaSource?: typeof MediaSource;
}

// loaded only by the Node harnesses (WasmOpusBackend.js), never in a page
declare module 'node:fs';
declare module 'node:path';

// A timer handle that was never set is null in this code. The DOM's
// clearTimeout and clearInterval take it: WebIDL converts null to 0, which
// clears nothing.
declare function clearTimeout(id: number | null | undefined): void;
declare function clearInterval(id: number | null | undefined): void;

// Element Timing: not in TypeScript's DOM library
declare class PerformanceElementTiming extends PerformanceEntry {
    readonly identifier: string;
    readonly presentationTime: number | null;
}
