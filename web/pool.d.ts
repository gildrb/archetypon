import { FontInput, Format, Reply, SvgInput } from "./protocol.js";
/**
 * One engine configuration and the formats made with it. The engine takes
 * its options once, before the first SVG, so formats that need different
 * options (another background) are separate passes.
 */
export type Pass = {
  formats: Format[];
  sizes: number[];
  /** A CSS color, or empty for transparent. */
  background: string;
  quality: string;
};
export type Job = {
  svgs: SvgInput[];
  fonts: FontInput[];
  passes: Pass[];
};
/**
 * What a running conversion reports: the replies one worker running the
 * passes in turn would send. Each step is reported once, when all of its
 * shards are done; a failure is reported once its pass has tried the SVG
 * in every shard, with the message of its earliest format.
 */
export type Progress = Extract<Reply, {
  type: "font" | "font-error" | "open" | "step" | "stepped" | "converted" | "failed";
}>;
export type Outcome = {
  type: "done";
  zip: Uint8Array<ArrayBuffer> | null;
  ms: number;
} | {
  type: "failed";
  message: string;
} | {
  type: "crashed";
  message: string;
} | {
  type: "cancelled";
};
/**
 * Warm workers for one page. `script` is worker.js; `wasm` the URL of
 * archetypon.wasm, which the first worker compiles and the page hands to
 * the others as a module.
 */
export declare class Pool {
  #private;
  constructor(script: string | URL, wasm: string);
  /**
   * Warms once the page has loaded and gone idle, off its critical path,
   * unless the browser is saving data. Returns a function that calls it off.
   */
  warmWhenIdle(): () => void;
  /** Starts the workers and the engine's download, if not yet started. */
  warm(): void;
  /** Runs a job, cancelling the one before it. */
  convert(job: Job, report: (progress: Progress) => void): Promise<Outcome>;
  /** Stops the running job: its workers are replaced by the next `warm`. */
  cancel(): void;
  /** Stops every worker; a later `warm` or `convert` starts again. */
  dispose(): void;
}