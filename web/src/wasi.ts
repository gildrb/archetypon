// The WASI preview 1 imports archetypon.wasm needs, for a module that
// only computes: no files, no environment, output to the console.

const SUCCESS = 0;
const EBADF = 8;
const EINVAL = 28;
const ENOSYS = 52;

const REALTIME = 0;
const MONOTONIC = 1;
const STDOUT = 1;
const STDERR = 2;

const UNSUPPORTED = [
  "fd_close",
  "fd_fdstat_get",
  "fd_filestat_get",
  "fd_prestat_dir_name",
  "fd_read",
  "path_filestat_get",
  "path_open",
] as const;

type Call = (...args: never[]) => number;

export class WasiExit extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`exited with code ${code}`);
    this.code = code;
  }
}

export class Wasi {
  #memory: WebAssembly.Memory | null = null;
  #decoders = [new TextDecoder(), new TextDecoder()] as const;
  #pending: [string, string] = ["", ""];

  bind(memory: WebAssembly.Memory): void {
    this.#memory = memory;
  }

  imports(): { wasi_snapshot_preview1: Record<string, Call> } {
    const calls: Record<string, Call> = {
      clock_time_get: this.#clockTimeGet.bind(this),
      environ_get: () => SUCCESS,
      environ_sizes_get: this.#environSizesGet.bind(this),
      // EBADF ends wasi-libc's scan for preopens.
      fd_prestat_get: () => EBADF,
      fd_write: this.#fdWrite.bind(this),
      proc_exit: (code: number) => {
        throw new WasiExit(code);
      },
      random_get: this.#randomGet.bind(this),
      sched_yield: () => SUCCESS,
    };
    for (const name of UNSUPPORTED) {
      calls[name] = () => ENOSYS;
    }
    return { wasi_snapshot_preview1: calls };
  }

  #buffer(): ArrayBuffer {
    if (this.#memory === null) {
      throw new Error("WASI memory is not bound");
    }
    return this.#memory.buffer;
  }

  #view(): DataView {
    return new DataView(this.#buffer());
  }

  #bytes(ptr: number, len: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.#buffer(), ptr >>> 0, len >>> 0);
  }

  #clockTimeGet(id: number, _precision: bigint, time: number): number {
    let nanos;
    if (id === REALTIME) {
      nanos = BigInt(Date.now()) * 1_000_000n;
    } else if (id === MONOTONIC) {
      nanos = BigInt(Math.round(performance.now() * 1e6));
    } else {
      return EINVAL;
    }
    this.#view().setBigUint64(time, nanos, true);
    return SUCCESS;
  }

  #environSizesGet(count: number, size: number): number {
    const view = this.#view();
    view.setUint32(count, 0, true);
    view.setUint32(size, 0, true);
    return SUCCESS;
  }

  #fdWrite(fd: number, iovs: number, count: number, written: number): number {
    if (fd !== STDOUT && fd !== STDERR) {
      return EBADF;
    }
    const view = this.#view();
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const ptr = view.getUint32(iovs + i * 8, true);
      const len = view.getUint32(iovs + i * 8 + 4, true);
      this.#print(fd, this.#bytes(ptr, len));
      total += len;
    }
    view.setUint32(written, total, true);
    return SUCCESS;
  }

  #print(fd: typeof STDOUT | typeof STDERR, bytes: Uint8Array): void {
    const index = fd === STDOUT ? 0 : 1;
    const decoder = this.#decoders[index];
    const text = decoder.decode(bytes, { stream: true });
    const lines = (this.#pending[index] + text).split("\n");
    this.#pending[index] = lines.pop() ?? "";
    const log = fd === STDOUT ? console.log : console.error;
    for (const line of lines) {
      log(line);
    }
  }

  #randomGet(ptr: number, len: number): number {
    const chunk = 65536;
    for (let done = 0; done < len; done += chunk) {
      const size = Math.min(chunk, len - done);
      crypto.getRandomValues(this.#bytes(ptr + done, size));
    }
    return SUCCESS;
  }
}
