export declare const FORMATS: readonly ["svg", "pdf", "png", "webp", "jpeg", "ico"];
export type Format = (typeof FORMATS)[number];
/** An SVG or SVGZ to convert; `stem` names its outputs in the ZIP. */
export type SvgInput = {
  stem: string;
  data: ArrayBuffer;
};
/** A TTF, OTF, or TTC file to set text in. */
export type FontInput = {
  name: string;
  data: ArrayBuffer;
};
/**
 * One conversion. `options` is the engine's configuration text, one
 * `key=value` per line (`sizes`, `background`, `jpeg-quality`). `stamp` is
 * the MS-DOS date (high half) and time (low half) every file in the ZIP
 * carries, so that conversions split across workers make the same archive.
 */
export type Request = {
  svgs: SvgInput[];
  fonts: FontInput[];
  formats: Format[];
  options: string;
  stamp: number;
};
/**
 * What a page sends a worker. `load` names the engine: the URL of
 * archetypon.wasm, which the worker compiles and sends back (`loaded`) for
 * the page to hand to its other workers, or that compiled module. With
 * `warm`, a worker that compiles it then runs it once on a sample, so the
 * browser optimizes it before the first file. A conversion sent before the
 * engine waits for it.
 */
export type Command = {
  type: "load";
  wasm: string | WebAssembly.Module;
  warm: boolean;
} | {
  type: "convert";
  request: Request;
};
/** A file the engine added to the ZIP. */
export type Output = {
  path: string;
  size: number;
};
export type Reply = {
  type: "loaded";
  module: WebAssembly.Module;
} | {
  type: "font";
  name: string;
  families: string[];
} | {
  type: "font-error";
  name: string;
  message: string;
} | {
  type: "open";
  index: number;
  width: number;
  height: number;
} | {
  type: "step";
  index: number;
  format: Format;
} | {
  type: "stepped";
  index: number;
  format: Format;
  files: Output[];
} | {
  type: "converted";
  index: number;
} | {
  type: "failed";
  index: number;
  code: number;
  message: string;
} | {
  type: "done";
  zip: ArrayBuffer | null;
  ms: number;
} | {
  type: "error";
  message: string;
};
export declare function isFormat(value: unknown): value is Format;
/** Checks a message sent to the worker against `Command`. */
export declare function decodeCommand(value: unknown): Command | null;
/** Checks a message from the worker against `Reply`. */
export declare function decodeReply(value: unknown): Reply | null;