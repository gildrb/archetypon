import { type Outcome, type Pass, Pool, type Progress } from "./pool.ts";
import {
  isFormat,
  type Format,
  type FontInput,
  type Output,
  type SvgInput,
} from "./protocol.ts";

function $<T extends HTMLElement>(id: string, type: new () => T): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) {
    throw new Error(`#${id} is missing`);
  }
  return node;
}

const NO_FONTS = 2;
const MAX_EDGE = 8192;
const LABELS: Record<Format, string> = {
  svg: "SVG",
  pdf: "PDF",
  png: "PNG",
  webp: "WebP",
  jpeg: "JPEG",
  ico: "ICO",
};

type Item = {
  item: HTMLLIElement;
  meta: HTMLParagraphElement;
  chips: Map<Format, HTMLLIElement>;
  list: HTMLUListElement;
  count: HTMLSpanElement;
  details: HTMLDetailsElement;
  error: HTMLParagraphElement;
  files: number;
  bytes: number;
  size: string;
};

const svgs: File[] = [];
const fonts: File[] = [];
const urls: string[] = [];
const pool = new Pool("worker.js", "archetypon.wasm");
/** Counts conversions, so one that a newer one replaced stops reporting. */
let generation = 0;
let dragDepth = 0;

function kind(name: string): "svg" | "font" | null {
  const lower = name.toLowerCase();
  if (/\.svgz?$/.test(lower)) {
    return "svg";
  }
  if (/\.(ttf|otf|ttc)$/.test(lower)) {
    return "font";
  }
  return null;
}

function stemOf(name: string): string {
  return name.replace(/\.svgz?$/i, "");
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1000) {
    return `${bytes} B`;
  }
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit] ?? ""}`;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function setStatus(message: string, error = false): void {
  const status = $("status", HTMLElement);
  status.textContent = message;
  status.classList.toggle("error", error);
}

function upsert(list: File[], file: File): void {
  const index = list.findIndex((item) => item.name === file.name);
  if (index === -1) {
    list.push(file);
  } else {
    list[index] = file;
  }
}

function add(files: File[]): void {
  const ignored: string[] = [];
  for (const file of files) {
    const type = kind(file.name);
    if (type === "svg") {
      upsert(svgs, file);
    } else if (type === "font") {
      upsert(fonts, file);
    } else {
      ignored.push(file.name);
    }
  }
  updateButtons();
  if (svgs.length > 0) {
    void convert(ignored);
  } else if (ignored.length > 0) {
    setStatus(
      `Ignored ${ignored.join(", ")}: only SVG, SVGZ, ` +
        "TTF, OTF, and TTC files are supported.",
      true,
    );
  } else if (fonts.length > 0) {
    setStatus(`${count(fonts.length, "font file")} ready. Add an SVG.`);
  }
}

function updateButtons(): void {
  $("convert", HTMLButtonElement).disabled = svgs.length === 0;
  $("clear", HTMLButtonElement).disabled =
    svgs.length === 0 && fonts.length === 0;
}

function readOptions(): {
  errors: string[];
  formats: Format[];
  pass: Pass;
} {
  const form = $("options", HTMLFormElement);
  const formats: Format[] = [];
  for (const input of form.querySelectorAll("[name=format]:checked")) {
    if (input instanceof HTMLInputElement && isFormat(input.value)) {
      formats.push(input.value);
    }
  }
  const sizesInput = $("sizes", HTMLInputElement);
  const qualityInput = $("quality", HTMLInputElement);
  const raster = formats.some(
    (f) => f === "png" || f === "webp" || f === "jpeg",
  );
  const errors: string[] = [];
  const sizes: number[] = [];

  for (const part of sizesInput.value.split(/[\s,]+/)) {
    if (part === "") {
      continue;
    }
    const size = Number(part);
    if (!/^\d+$/.test(part) || size < 1 || size > MAX_EDGE) {
      errors.push(`“${part}” is not a size between 1 and ${MAX_EDGE}.`);
      break;
    }
    sizes.push(size);
  }
  if (raster && sizes.length === 0 && errors.length === 0) {
    errors.push("Enter at least one size for PNG, WebP, or JPEG.");
  }
  sizesInput.setAttribute("aria-invalid", String(errors.length > 0));

  const quality = qualityInput.value.trim();
  const qualityValid =
    /^\d+$/.test(quality) && Number(quality) >= 1 && Number(quality) <= 100;
  qualityInput.setAttribute("aria-invalid", String(!qualityValid));
  if (!qualityValid) {
    errors.push("JPEG quality must be a whole number from 1 to 100.");
  }
  if (formats.length === 0) {
    errors.push("Select at least one format.");
  }
  const background = $("background", HTMLInputElement).value.trim();
  return {
    errors,
    formats,
    pass: { formats, sizes, background, quality },
  };
}

async function previewUrl(file: File): Promise<string> {
  let blob: Blob = file;
  if (/\.svgz$/i.test(file.name)) {
    const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
    blob = await new Response(stream).blob();
  }
  const url = URL.createObjectURL(new Blob([blob], { type: "image/svg+xml" }));
  urls.push(url);
  return url;
}

function releaseUrls(): void {
  for (const url of urls.splice(0)) {
    URL.revokeObjectURL(url);
  }
}

function resultItem(file: File, formats: Format[]): Item {
  const preview = element("img", {
    className: "preview",
    alt: `Preview of ${file.name}`,
  });
  previewUrl(file).then(
    (url) => {
      preview.src = url;
    },
    () => {
      preview.alt = `No preview for ${file.name}`;
    },
  );
  const steps = element("ol", {
    className: "steps",
    ariaLabel: "Formats",
  });
  const chips = new Map<Format, HTMLLIElement>();
  for (const format of formats) {
    const chip = element("li", {}, LABELS[format]);
    chip.dataset["state"] = "pending";
    chips.set(format, chip);
    steps.append(chip);
  }
  const list = element("ul", { className: "files" });
  const label = element("span", {}, "Files");
  const details = element(
    "details",
    { hidden: true },
    element("summary", {}, label),
    list,
  );
  const meta = element("p", { className: "meta" }, "Waiting");
  const error = element("p", { className: "error", hidden: true });
  const item = element(
    "li",
    { className: "result" },
    preview,
    element(
      "div",
      {},
      element("h3", {}, file.name),
      meta,
      steps,
      error,
      details,
    ),
  );
  return {
    item,
    meta,
    chips,
    list,
    count: label,
    details,
    error,
    files: 0,
    bytes: 0,
    size: "",
  };
}

function fileItem(file: Output): HTMLLIElement {
  return element(
    "li",
    {},
    element("span", {}, file.path),
    element("span", {}, formatBytes(file.size)),
  );
}

function failMessage(name: string, code: number, message: string): string {
  if (code === NO_FONTS) {
    return (
      `${name} contains text, but no fonts were provided. ` +
      "Drop the font files it uses (.ttf, .otf, or .ttc) " +
      "here, or convert its text to outlines."
    );
  }
  return `${name}: ${message}`;
}

function setChip(entry: Item, format: Format, state: string): void {
  const chip = entry.chips.get(format);
  if (chip !== undefined) {
    chip.dataset["state"] = state;
  }
}

function report(
  reply: Progress,
  items: Item[],
  fontList: HTMLElement,
  failures: string[],
): void {
  switch (reply.type) {
    case "font":
      fontList.append(
        element("li", {}, reply.families.join(", ") || reply.name),
      );
      break;
    case "font-error":
      failures.push(`${reply.name}: ${reply.message}`);
      fontList.append(
        element(
          "li",
          { className: "error" },
          `${reply.name}: ${reply.message}`,
        ),
      );
      break;
    case "open": {
      const entry = items[reply.index];
      if (entry === undefined) {
        break;
      }
      entry.size = `${reply.width} × ${reply.height}`;
      entry.meta.textContent = entry.size;
      break;
    }
    case "step": {
      const entry = items[reply.index];
      if (entry === undefined) {
        break;
      }
      setChip(entry, reply.format, "running");
      entry.meta.textContent = `${entry.size} · Generating ${LABELS[reply.format]}…`;
      break;
    }
    case "stepped": {
      const entry = items[reply.index];
      if (entry === undefined) {
        break;
      }
      setChip(entry, reply.format, "done");
      for (const file of reply.files) {
        entry.files += 1;
        entry.bytes += file.size;
        entry.list.append(fileItem(file));
      }
      entry.count.textContent =
        `${entry.files} files, ` + formatBytes(entry.bytes);
      entry.details.hidden = false;
      break;
    }
    case "converted": {
      const entry = items[reply.index];
      if (entry !== undefined) {
        entry.meta.textContent = entry.size;
      }
      break;
    }
    case "failed": {
      const entry = items[reply.index];
      const file = svgs[reply.index];
      if (entry === undefined || file === undefined) {
        break;
      }
      const { code, message: detail } = reply;
      const message = failMessage(file.name, code, detail);
      failures.push(message);
      entry.meta.textContent = entry.size || "Not converted";
      entry.error.textContent = code === NO_FONTS ? message : detail;
      entry.error.hidden = false;
      entry.details.hidden = true;
      entry.list.replaceChildren();
      for (const chip of entry.chips.values()) {
        chip.dataset["state"] = "pending";
      }
      break;
    }
  }
}

async function convert(ignored: string[] = []): Promise<void> {
  if (svgs.length === 0) {
    return;
  }
  const { errors, formats, pass } = readOptions();
  if (errors.length > 0) {
    setStatus(errors.join(" "), true);
    return;
  }
  generation += 1;
  const current = generation;
  pool.cancel();
  releaseUrls();

  const download = $("download", HTMLAnchorElement);
  download.hidden = true;
  download.removeAttribute("href");
  const fontList = $("fonts", HTMLElement);
  fontList.replaceChildren();
  const results = $("results", HTMLElement);
  const items = svgs.map((file) => resultItem(file, formats));
  results.replaceChildren(...items.map((entry) => entry.item));
  $("output", HTMLElement).hidden = false;

  const note =
    ignored.length > 0 ? ` Ignored unsupported ${ignored.join(", ")}.` : "";
  setStatus(`Converting ${count(svgs.length, "SVG")}…${note}`);

  const svgData = await Promise.all(
    svgs.map(async (file): Promise<SvgInput> => ({
      stem: stemOf(file.name),
      data: await file.arrayBuffer(),
    })),
  );
  const fontData = await Promise.all(
    fonts.map(async (file): Promise<FontInput> => ({
      name: file.name,
      data: await file.arrayBuffer(),
    })),
  );
  if (generation !== current) {
    return;
  }
  const failures: string[] = [];
  const outcome = await pool.convert(
    { svgs: svgData, fonts: fontData, passes: [pass] },
    (reply) => report(reply, items, fontList, failures),
  );
  settle(outcome, items, failures, note);
}

function settle(
  outcome: Outcome,
  items: Item[],
  failures: string[],
  note: string,
): void {
  switch (outcome.type) {
    case "done":
      finish(outcome.zip, outcome.ms, items, failures, note);
      return;
    case "failed":
      setStatus(`Conversion failed: ${outcome.message}`, true);
      return;
    case "crashed":
      setStatus(
        `The converter could not start: ${outcome.message}; ` +
          "check that worker.js and archetypon.wasm are served.",
        true,
      );
      return;
    case "cancelled":
      return;
  }
}

function finish(
  zip: Uint8Array<ArrayBuffer> | null,
  ms: number,
  items: Item[],
  failures: string[],
  note: string,
): void {
  if (zip === null) {
    setStatus("Nothing was converted; see the problems below.", true);
    return;
  }
  const converted = items.filter((entry) => entry.error.hidden);
  const first = svgs[0];
  const name =
    svgs.length === 1 && first !== undefined
      ? `${stemOf(first.name)}.zip`
      : "archetypon.zip";
  const url = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
  urls.push(url);
  const download = $("download", HTMLAnchorElement);
  download.href = url;
  download.download = name;
  download.textContent = `Download ${name} (${formatBytes(zip.byteLength)})`;
  download.hidden = false;
  const files = converted.reduce((sum, entry) => sum + entry.files, 0);
  const seconds = (ms / 1000).toFixed(1);
  const summary =
    `Converted ${converted.length} of ` +
    `${count(items.length, "SVG")} into ` +
    `${count(files, "file")} in ${seconds} s.`;
  const problems =
    failures.length === 0
      ? ""
      : ` ${count(failures.length, "problem")} listed below.`;
  setStatus(summary + problems + note, failures.length > 0);
}

function clear(): void {
  generation += 1;
  pool.cancel();
  svgs.length = 0;
  fonts.length = 0;
  releaseUrls();
  $("results", HTMLElement).replaceChildren();
  $("fonts", HTMLElement).replaceChildren();
  $("output", HTMLElement).hidden = true;
  $("download", HTMLAnchorElement).hidden = true;
  updateButtons();
  setStatus("Cleared.");
}

function hasFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes("Files") ?? false;
}

addEventListener("dragenter", (event) => {
  pool.warm();
  if (!hasFiles(event)) {
    return;
  }
  event.preventDefault();
  dragDepth += 1;
  $("overlay", HTMLElement).hidden = false;
});

addEventListener("dragover", (event) => {
  if (hasFiles(event) && event.dataTransfer !== null) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }
});

addEventListener("dragleave", (event) => {
  if (!hasFiles(event)) {
    return;
  }
  dragDepth = Math.max(0, dragDepth - 1);
  $("overlay", HTMLElement).hidden = dragDepth > 0;
});

addEventListener("drop", (event) => {
  if (!hasFiles(event) || event.dataTransfer === null) {
    return;
  }
  event.preventDefault();
  dragDepth = 0;
  $("overlay", HTMLElement).hidden = true;
  add([...event.dataTransfer.files]);
});

const picker = $("files", HTMLInputElement);
$("pick", HTMLElement).addEventListener("click", () => picker.click());
picker.addEventListener("change", () => {
  add([...(picker.files ?? [])]);
  picker.value = "";
});
$("convert", HTMLElement).addEventListener("click", () => {
  void convert();
});
$("clear", HTMLElement).addEventListener("click", clear);
$("options", HTMLFormElement).addEventListener("submit", (event) => {
  event.preventDefault();
  void convert();
});

// Fetch and compile the engine once the page is idle, so the first file
// converts at once.
pool.warmWhenIdle();
