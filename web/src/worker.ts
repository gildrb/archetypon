import {
  decodeCommand,
  FORMATS,
  type Reply,
  type Request,
} from "./protocol.ts";
import { Wasi } from "./wasi.js";

// The compiled engine, settled by the page's `load`; a conversion sent
// before it waits here.
const compiled = Promise.withResolvers<WebAssembly.Module>();
let loading = false;
/** Whether a conversion has arrived; then no sample is needed to warm up. */
let converting = false;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OK = 0;

/** The engine's entry points that return a status code. */
type CallName = "start" | "font" | "configure" | "begin" | "step" | "finish";
type Fn = (...args: number[]) => number;

type Exports = {
  memory: WebAssembly.Memory;
  initialize: Fn;
  outputPtr: Fn;
  outputLen: Fn;
  input: Fn;
  calls: Record<CallName, Fn>;
};

class Failure extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function fn(exports: WebAssembly.Exports, name: string): Fn {
  const value = exports[name];
  if (typeof value !== "function") {
    throw new Error(`archetypon.wasm lacks ${name}`);
  }
  return (...args) => Number(value(...args));
}

function bindExports(exports: WebAssembly.Exports): Exports {
  const memory = exports["memory"];
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error("archetypon.wasm lacks memory");
  }
  const calls: Record<CallName, Fn> = {
    start: fn(exports, "start"),
    font: fn(exports, "font"),
    configure: fn(exports, "configure"),
    begin: fn(exports, "begin"),
    step: fn(exports, "step"),
    finish: fn(exports, "finish"),
  };
  return {
    memory,
    initialize: fn(exports, "_initialize"),
    outputPtr: fn(exports, "output_ptr"),
    outputLen: fn(exports, "output_len"),
    input: fn(exports, "input"),
    calls,
  };
}

class Engine {
  static async create(): Promise<Engine> {
    const wasi = new Wasi();
    const instance = await WebAssembly.instantiate(
      await compiled.promise,
      wasi.imports(),
    );
    const exports = bindExports(instance.exports);
    wasi.bind(exports.memory);
    exports.initialize();
    return new Engine(exports);
  }

  readonly exports: Exports;

  constructor(exports: Exports) {
    this.exports = exports;
  }

  output(): Uint8Array<ArrayBuffer> {
    const ptr = this.exports.outputPtr() >>> 0;
    const len = this.exports.outputLen() >>> 0;
    return new Uint8Array(this.exports.memory.buffer, ptr, len);
  }

  text(): string {
    return decoder.decode(this.output());
  }

  lines(): string[] {
    return this.text().split("\n").filter(Boolean);
  }

  input(bytes: Uint8Array): void {
    const ptr = this.exports.input(bytes.length) >>> 0;
    if (ptr === 0) {
      throw new Failure(1, this.text());
    }
    new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
  }

  call(name: CallName, ...args: number[]): void {
    const code = this.exports.calls[name](...args);
    if (code !== OK) {
      throw new Failure(code, this.text());
    }
  }
}

// The page's DOM types describe this worker's global scope too:
// `postMessage(message, { transfer })` means the same in both.
function post(reply: Reply, transfer: Transferable[] = []): void {
  postMessage(reply, { transfer });
}

function entry(line: string): { path: string; size: number } {
  const [path = "", size] = line.split("\t");
  return { path, size: Number(size) };
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(first.length + second.length);
  bytes.set(first);
  bytes.set(second, first.length);
  return bytes;
}

async function run(request: Request): Promise<void> {
  const { svgs, fonts, formats, options, stamp } = request;
  const started = performance.now();
  const engine = await Engine.create();
  engine.call("start", stamp);
  for (const font of fonts) {
    try {
      engine.input(new Uint8Array(font.data));
      engine.call("font");
      const families = [...new Set(engine.lines())];
      const name = font.name;
      post({ type: "font", name, families });
    } catch (error) {
      if (!(error instanceof Failure)) {
        throw error;
      }
      post({
        type: "font-error",
        name: font.name,
        message: error.message,
      });
    }
  }
  engine.input(encoder.encode(options));
  engine.call("configure");
  let converted = 0;
  for (const [index, svg] of svgs.entries()) {
    try {
      const stem = encoder.encode(svg.stem);
      engine.input(concat(stem, new Uint8Array(svg.data)));
      engine.call("begin", stem.length);
      const [width = NaN, height = NaN] = engine.text().split(" ").map(Number);
      post({ type: "open", index, width, height });
      for (const format of formats) {
        post({ type: "step", index, format });
        engine.input(encoder.encode(format));
        engine.call("step");
        const files = engine.lines().map(entry);
        post({ type: "stepped", index, format, files });
      }
      converted += 1;
      post({ type: "converted", index });
    } catch (error) {
      if (!(error instanceof Failure)) {
        throw error;
      }
      post({
        type: "failed",
        index,
        code: error.code,
        message: error.message,
      });
    }
  }
  if (converted === 0) {
    post({ type: "done", zip: null, ms: 0 });
    return;
  }
  engine.call("finish");
  const zip = engine.output().slice().buffer;
  const ms = performance.now() - started;
  post({ type: "done", zip, ms }, [zip]);
}

/** A small drawing with the features most SVGs use: paths, a gradient, a stroke. */
const SAMPLE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48">' +
  '<defs><linearGradient id="g"><stop offset="0" stop-color="#e44"/>' +
  '<stop offset="1" stop-color="#48e" stop-opacity=".6"/></linearGradient></defs>' +
  '<rect width="64" height="48" rx="6" fill="url(#g)"/>' +
  '<path d="M8 40C20 4 44 4 56 40Z" fill="#fc3" stroke="#222" stroke-width="2"/>' +
  '<circle cx="32" cy="24" r="9" fill="none" stroke="#fff" stroke-width="3"/></svg>';

/**
 * Runs every format once on `SAMPLE`, out of sight. The browser starts
 * WebAssembly in quick, slow code and optimizes the functions that run
 * most; this makes it do so before the first real file, for every worker
 * sharing the module, instead of during it.
 */
async function warmUp(): Promise<void> {
  const engine = await Engine.create();
  engine.call("start", 0x00210000);
  engine.input(encoder.encode("sizes=48,1024\nbackground=\njpeg-quality=90\n"));
  engine.call("configure");
  const stem = encoder.encode("sample");
  engine.input(concat(stem, encoder.encode(SAMPLE)));
  engine.call("begin", stem.length);
  for (const format of FORMATS) {
    engine.input(encoder.encode(format));
    engine.call("step");
  }
}

function fault(error: unknown): void {
  const message =
    error instanceof Failure
      ? error.message
      : "the converter stopped unexpectedly " +
        `(${error instanceof Error ? error.message : String(error)})`;
  post({ type: "error", message });
}

// The page compiles nothing itself (its policy keeps WebAssembly out): the
// first worker compiles from the URL and sends the module back to share.
function load(wasm: string | WebAssembly.Module, warm: boolean): void {
  if (loading) {
    return;
  }
  loading = true;
  if (typeof wasm !== "string") {
    compiled.resolve(wasm);
    return;
  }
  WebAssembly.compileStreaming(fetch(wasm)).then(
    (module) => {
      compiled.resolve(module);
      post({ type: "loaded", module });
      // A file already waiting warms the engine itself, sooner. Only
      // speed is at stake: a sample the engine refuses changes nothing.
      if (warm && !converting) {
        warmUp().catch(() => undefined);
      }
    },
    (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const message = `${wasm} did not load (${reason})`;
      // Conversions waiting for the engine fail with it; the page learns
      // even when none is waiting.
      compiled.reject(new Failure(1, message));
      post({ type: "error", message });
    },
  );
}

addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  const command = decodeCommand(data);
  if (command === null) {
    fault(new Error("malformed request"));
    return;
  }
  switch (command.type) {
    case "load":
      load(command.wasm, command.warm);
      return;
    case "convert":
      converting = true;
      run(command.request).catch(fault);
      return;
  }
});
