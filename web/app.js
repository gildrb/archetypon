// web/src/protocol.ts
var FORMATS = [
	"svg",
	"pdf",
	"png",
	"webp",
	"jpeg",
	"ico"
];
function fields(value) {
	if (typeof value !== "object" || value === null) return null;
	return Object.fromEntries(Object.entries(value));
}
function isFormat(value) {
	return FORMATS.some((format) => format === value);
}
function isIndex(value) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
function isStrings(value) {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function output(value) {
	const data = fields(value);
	if (data === null) return null;
	const { path, size } = data;
	return typeof path === "string" && typeof size === "number" ? {
		path,
		size
	} : null;
}
function list(value, item) {
	if (!Array.isArray(value)) return null;
	const items = [];
	for (const entry of value) {
		const decoded = item(entry);
		if (decoded === null) return null;
		items.push(decoded);
	}
	return items;
}
/** Checks a message from the worker against `Reply`. */
function decodeReply(value) {
	const data = fields(value);
	if (data === null) return null;
	const { type, index, name, message, format } = data;
	switch (type) {
		case "loaded": {
			const { module } = data;
			return module instanceof WebAssembly.Module ? {
				type,
				module
			} : null;
		}
		case "font": {
			const { families } = data;
			return typeof name === "string" && isStrings(families) ? {
				type,
				name,
				families
			} : null;
		}
		case "font-error": return typeof name === "string" && typeof message === "string" ? {
			type,
			name,
			message
		} : null;
		case "open": {
			const { width, height } = data;
			return isIndex(index) && typeof width === "number" && typeof height === "number" ? {
				type,
				index,
				width,
				height
			} : null;
		}
		case "step": return isIndex(index) && isFormat(format) ? {
			type,
			index,
			format
		} : null;
		case "stepped": {
			const files = list(data["files"], output);
			return isIndex(index) && isFormat(format) && files !== null ? {
				type,
				index,
				format,
				files
			} : null;
		}
		case "converted": return isIndex(index) ? {
			type,
			index
		} : null;
		case "failed": {
			const { code } = data;
			return isIndex(index) && typeof code === "number" && typeof message === "string" ? {
				type,
				index,
				code,
				message
			} : null;
		}
		case "done": {
			const { zip, ms } = data;
			return (zip === null || zip instanceof ArrayBuffer) && typeof ms === "number" ? {
				type,
				zip,
				ms
			} : null;
		}
		case "error": return typeof message === "string" ? {
			type,
			message
		} : null;
		default: return null;
	}
}
// web/src/pool.ts
/** The most workers a page runs; past this the shards stop getting shorter. */
var MAX_WORKERS = 8;
/** What a conversion may hold in memory at once, in MiB, when the device does not say. */
var DEFAULT_BUDGET = 2048;
/** The formats made at every raster size: each size is a shard of its own. */
var RASTER = {
	svg: false,
	pdf: false,
	png: true,
	webp: true,
	jpeg: true,
	ico: false
};
function compare(first, second) {
	for (const [index, value] of first.entries()) {
		const other = second[index] ?? 0;
		if (value !== other) return value - other;
	}
	return first.length - second.length;
}
function message(error) {
	return error instanceof Error ? error.message : String(error);
}
function dosTime(date) {
	return (Math.min(Math.max(date.getFullYear(), 1980), 2107) - 1980 << 25 | date.getMonth() + 1 << 21 | date.getDate() << 16 | date.getHours() << 11 | date.getMinutes() << 5 | date.getSeconds() >> 1) >>> 0;
}
/** Whether the user asked the browser to save data (Chromium says). */
function savingData() {
	if (!("connection" in navigator)) return false;
	const { connection } = navigator;
	return typeof connection === "object" && connection !== null && "saveData" in connection && connection.saveData === true;
}
/** The device's memory in GiB, where the browser says (Chromium does). */
function deviceMemory() {
	return "deviceMemory" in navigator && typeof navigator.deviceMemory === "number" && navigator.deviceMemory > 0 ? navigator.deviceMemory : null;
}
/**
* The shards of a job, the largest first. A raster shard's memory is its
* pixels several times over (the render, and each format's encoding); its
* work is its pixels for each format. The vector shard makes no large
* raster.
*/
function plan(passes) {
	const shards = [];
	for (const [pass, { formats, sizes }] of passes.entries()) {
		const vector = formats.filter((format) => !RASTER[format]);
		const raster = formats.filter((format) => RASTER[format]);
		if (vector.length > 0) shards.push({
			pass,
			formats: vector,
			rank: 0,
			shards: 1,
			sizes,
			memory: 64,
			work: 262144 * vector.length
		});
		if (raster.length === 0) continue;
		const sorted = [...new Set(sizes)].toSorted((a, b) => a - b);
		const chunks = sorted.length > 0 ? sorted.map((size) => [size]) : [sizes];
		for (const [rank, chunk] of chunks.entries()) {
			const edge = Math.max(0, ...chunk);
			shards.push({
				pass,
				formats: raster,
				rank,
				shards: chunks.length,
				sizes: chunk,
				memory: 32 + edge * edge * (16 + 8 * raster.length) / 2 ** 20,
				work: edge * edge * (1 + raster.length)
			});
		}
	}
	return shards.toSorted((a, b) => b.work - a.work);
}
function readZip(zip) {
	const bytes = new Uint8Array(zip);
	const view = new DataView(zip);
	let end = bytes.length - 22;
	while (end >= 0 && view.getUint32(end, true) !== 101010256) end -= 1;
	if (end < 0) throw new Error("an archive has no end record");
	const total = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	const decoder = new TextDecoder();
	const entries = [];
	for (let index = 0; index < total; index += 1) {
		if (view.getUint32(at, true) !== 33639248) throw new Error("an archive entry is broken");
		const nameLength = view.getUint16(at + 28, true);
		const length = 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
		const start = view.getUint32(at + 42, true);
		const stored = 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true) + view.getUint32(at + 20, true);
		entries.push({
			name: decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
			local: bytes.subarray(start, start + stored),
			central: bytes.slice(at, at + length)
		});
		at += length;
	}
	return entries;
}
/** The entries as one archive: their data in order, then their directory. */
function writeZip(entries) {
	const data = entries.reduce((sum, entry) => sum + entry.local.length, 0);
	const directory = entries.reduce((sum, entry) => sum + entry.central.length, 0);
	if (entries.length > 65535 || data + directory + 22 > 4294967295) throw new Error("the archive is too large");
	const zip = new Uint8Array(data + directory + 22);
	const view = new DataView(zip.buffer);
	let offset = 0;
	let at = data;
	for (const entry of entries) {
		zip.set(entry.local, offset);
		zip.set(entry.central, at);
		view.setUint32(at + 42, offset, true);
		offset += entry.local.length;
		at += entry.central.length;
	}
	view.setUint32(at, 101010256, true);
	view.setUint16(at + 8, entries.length, true);
	view.setUint16(at + 10, entries.length, true);
	view.setUint32(at + 12, directory, true);
	view.setUint32(at + 16, data, true);
	return zip;
}
/** One conversion's shards and what they have reported so far. */
var Conversion = class {
	#job;
	#report;
	#stamp = dosTime(/* @__PURE__ */ new Date());
	#started = performance.now();
	#queue;
	/** The shard whose font replies are reported; every shard reads the fonts. */
	#fonts;
	/** How many shards each pass has. */
	#widths;
	#left;
	#opened = /* @__PURE__ */ new Set();
	#stepping = /* @__PURE__ */ new Set();
	/** The format each shard is making, for the SVG it is on. */
	#making = /* @__PURE__ */ new Map();
	/** The files of a pass's SVG's format, by shard rank, until all arrive. */
	#steps = /* @__PURE__ */ new Map();
	/** Per pass and SVG: the shards yet to finish it, and its earliest failure. */
	#ends = /* @__PURE__ */ new Map();
	/** The passes and SVGs that failed, whose files leave the archive. */
	#failed = /* @__PURE__ */ new Set();
	#orders = /* @__PURE__ */ new Map();
	#zips = [];
	constructor(job, report) {
		this.#job = job;
		this.#report = report;
		this.#queue = job.svgs.length > 0 ? plan(job.passes) : [];
		this.#fonts = this.#queue[0];
		this.#left = this.#queue.length;
		this.#widths = job.passes.map((_, pass) => this.#queue.filter((shard) => shard.pass === pass).length);
	}
	get empty() {
		return this.#left === 0;
	}
	/** The next shard to send, if it fits beside `memory` MiB already running. */
	next(memory, budget) {
		const index = this.#queue.findIndex((shard) => memory === 0 || memory + shard.memory <= budget);
		return index < 0 ? null : this.#queue.splice(index, 1)[0] ?? null;
	}
	request(shard) {
		const { background, quality } = this.#job.passes[shard.pass] ?? {
			background: "",
			quality: ""
		};
		return {
			svgs: this.#job.svgs,
			fonts: this.#job.fonts,
			formats: shard.formats,
			options: [
				`sizes=${shard.sizes.join(",")}`,
				`background=${background}`,
				`jpeg-quality=${quality}`,
				""
			].join("\n"),
			stamp: this.#stamp
		};
	}
	/** A format's place in its pass. */
	#position(shard, format) {
		return this.#job.passes[shard.pass]?.formats.indexOf(format) ?? -1;
	}
	progress(shard, reply) {
		switch (reply.type) {
			case "font":
			case "font-error":
				if (shard === this.#fonts) this.#report(reply);
				return;
			case "open":
				if (!this.#opened.has(reply.index)) {
					this.#opened.add(reply.index);
					this.#report(reply);
				}
				return;
			case "step": {
				this.#making.set(shard, {
					index: reply.index,
					format: reply.format
				});
				const key = `${shard.pass} ${reply.index} ${reply.format}`;
				if (!this.#stepping.has(key)) {
					this.#stepping.add(key);
					this.#report(reply);
				}
				return;
			}
			case "stepped": {
				const order = [
					shard.pass,
					reply.index,
					this.#position(shard, reply.format),
					shard.rank
				];
				for (const [file, { path }] of reply.files.entries()) this.#orders.set(path, [...order, file]);
				const key = `${shard.pass} ${reply.index} ${reply.format}`;
				const parts = this.#steps.get(key) ?? Array.from({ length: shard.shards }, () => null);
				parts[shard.rank] = reply.files;
				this.#steps.set(key, parts);
				const files = [];
				for (const part of parts) {
					if (part === null) return;
					files.push(...part);
				}
				this.#report({
					...reply,
					files
				});
				return;
			}
			case "converted":
			case "failed": {
				const key = `${shard.pass} ${reply.index}`;
				const end = this.#ends.get(key) ?? {
					left: this.#widths[shard.pass] ?? 0,
					failure: null
				};
				this.#ends.set(key, end);
				end.left -= 1;
				const making = this.#making.get(shard);
				const order = [making?.index === reply.index ? this.#position(shard, making.format) : -1, shard.rank];
				if (reply.type === "failed" && (end.failure === null || compare(order, end.failure.order) < 0)) end.failure = {
					order,
					reply
				};
				if (end.left > 0) return;
				if (end.failure === null) this.#report({
					type: "converted",
					index: reply.index
				});
				else {
					this.#failed.add(key);
					this.#report(end.failure.reply);
				}
				return;
			}
		}
	}
	/** Takes a shard's archive; after the last, the job's outcome. */
	finish(zip) {
		if (zip !== null) this.#zips.push(zip);
		this.#left -= 1;
		if (this.#left > 0) return null;
		try {
			return {
				type: "done",
				zip: this.#join(),
				ms: performance.now() - this.#started
			};
		} catch (error) {
			return {
				type: "failed",
				message: `the archive could not be made (${message(error)})`
			};
		}
	}
	/**
	* The shards' archives as one, in the order of one worker's passes: by
	* pass, SVG, format and size. A pass's SVG that failed in any shard
	* leaves all of that pass's files out, as the engine drops them.
	*/
	#join() {
		const kept = [];
		for (const zip of this.#zips) for (const entry of readZip(zip)) {
			const order = this.#orders.get(entry.name);
			if (order === void 0) throw new Error(`${entry.name} was never reported`);
			if (!this.#failed.has(`${order[0]} ${order[1]}`)) kept.push({
				order,
				entry
			});
		}
		if (kept.length === 0) return null;
		return writeZip(kept.toSorted((a, b) => compare(a.order, b.order)).map(({ entry }) => entry));
	}
};
/**
* Warm workers for one page. `script` is worker.js; `wasm` the URL of
* archetypon.wasm, which the first worker compiles and the page hands to
* the others as a module.
*/
var Pool = class {
	#script;
	#wasm;
	#size;
	#budget;
	#module = null;
	/** The worker compiling the engine, until it sends the module. */
	#loader = null;
	/** Workers started before the module arrived, that are yet to get it. */
	#waiting = /* @__PURE__ */ new Set();
	#idle = [];
	#busy = /* @__PURE__ */ new Map();
	#job = null;
	constructor(script, wasm) {
		this.#script = script;
		this.#wasm = wasm;
		const memory = deviceMemory();
		this.#size = Math.max(1, Math.min(navigator.hardwareConcurrency || 1, MAX_WORKERS, memory === null ? MAX_WORKERS : Math.floor(memory)));
		this.#budget = memory === null ? DEFAULT_BUDGET : memory * 1024 / 4;
	}
	/**
	* Warms once the page has loaded and gone idle, off its critical path,
	* unless the browser is saving data. Returns a function that calls it off.
	*/
	warmWhenIdle() {
		let timer;
		let idle = null;
		const start = () => {
			if (!savingData()) this.warm();
		};
		const schedule = () => {
			if (typeof requestIdleCallback === "function") idle = requestIdleCallback(start, { timeout: 2e3 });
			else timer = window.setTimeout(start, 200);
		};
		if (document.readyState === "complete") schedule();
		else addEventListener("load", schedule, { once: true });
		return () => {
			removeEventListener("load", schedule);
			if (idle !== null) cancelIdleCallback(idle);
			clearTimeout(timer);
		};
	}
	/** Starts the workers and the engine's download, if not yet started. */
	warm() {
		while (this.#idle.length + this.#busy.size < this.#size) this.#spawn();
	}
	/** Runs a job, cancelling the one before it. */
	convert(job, report) {
		this.cancel();
		const conversion = new Conversion(job, report);
		if (conversion.empty) return Promise.resolve({
			type: "done",
			zip: null,
			ms: 0
		});
		const { promise, resolve } = Promise.withResolvers();
		this.#job = {
			conversion,
			resolve
		};
		this.warm();
		this.#dispatch();
		return promise;
	}
	/** Stops the running job: its workers are replaced by the next `warm`. */
	cancel() {
		this.#end({ type: "cancelled" });
	}
	/** Stops every worker; a later `warm` or `convert` starts again. */
	dispose() {
		this.cancel();
		for (const worker of this.#idle) worker.terminate();
		this.#idle = [];
		this.#waiting.clear();
		this.#loader = null;
	}
	#spawn() {
		const worker = new Worker(this.#script, { type: "module" });
		worker.addEventListener("message", ({ data }) => this.#message(worker, data));
		worker.addEventListener("error", (event) => {
			event.preventDefault();
			this.#crash(event.message);
		});
		this.#idle.push(worker);
		if (this.#module !== null) this.#load(worker, this.#module);
		else if (this.#loader === null) {
			this.#loader = worker;
			this.#load(worker, this.#wasm);
		} else this.#waiting.add(worker);
	}
	#load(worker, wasm) {
		const command = {
			type: "load",
			wasm,
			warm: this.#job === null
		};
		try {
			worker.postMessage(command, []);
		} catch {
			this.#load(worker, this.#wasm);
		}
	}
	#dispatch() {
		const job = this.#job;
		if (job === null) return;
		let memory = 0;
		for (const shard of this.#busy.values()) memory += shard.memory;
		for (;;) {
			const worker = this.#idle.at(-1);
			const shard = worker && job.conversion.next(memory, this.#budget);
			if (worker === void 0 || !shard) return;
			this.#idle.pop();
			this.#busy.set(worker, shard);
			memory += shard.memory;
			const command = {
				type: "convert",
				request: job.conversion.request(shard)
			};
			worker.postMessage(command, []);
		}
	}
	#message(worker, data) {
		const reply = decodeReply(data);
		if (reply === null) {
			this.#end({
				type: "failed",
				message: "the converter sent something it should not have"
			});
			return;
		}
		switch (reply.type) {
			case "loaded":
				this.#module = reply.module;
				this.#loader = null;
				for (const other of this.#waiting) this.#load(other, reply.module);
				this.#waiting.clear();
				return;
			case "error":
				if (this.#module === null) {
					this.#end({
						type: "failed",
						message: reply.message
					});
					this.dispose();
				} else if (this.#busy.has(worker)) this.#end({
					type: "failed",
					message: reply.message
				});
				return;
			case "done": {
				const job = this.#job;
				if (job === null || !this.#busy.delete(worker)) return;
				this.#idle.push(worker);
				const outcome = job.conversion.finish(reply.zip);
				if (outcome === null) this.#dispatch();
				else this.#end(outcome);
				return;
			}
			case "font":
			case "font-error":
			case "open":
			case "step":
			case "stepped":
			case "converted":
			case "failed": {
				const shard = this.#busy.get(worker);
				if (shard !== void 0) this.#job?.conversion.progress(shard, reply);
			}
		}
	}
	#crash(reason) {
		this.#end({
			type: "crashed",
			message: reason || "worker.js or archetypon.wasm did not load"
		});
		this.dispose();
	}
	/** Settles the job; the workers still busy with it are stopped. */
	#end(outcome) {
		const job = this.#job;
		this.#job = null;
		for (const worker of this.#busy.keys()) {
			worker.terminate();
			this.#waiting.delete(worker);
			if (worker === this.#loader) this.#loader = null;
		}
		this.#busy.clear();
		if (this.#module === null && this.#loader === null) {
			const [next] = this.#waiting;
			if (next !== void 0) {
				this.#waiting.delete(next);
				this.#loader = next;
				this.#load(next, this.#wasm);
			}
		}
		job?.resolve(outcome);
	}
};
// web/src/app.ts
function $(id, type) {
	const node = document.getElementById(id);
	if (!(node instanceof type)) throw new Error(`#${id} is missing`);
	return node;
}
var NO_FONTS = 2;
var MAX_EDGE = 8192;
var LABELS = {
	svg: "SVG",
	pdf: "PDF",
	png: "PNG",
	webp: "WebP",
	jpeg: "JPEG",
	ico: "ICO"
};
var svgs = [];
var fonts = [];
var urls = [];
var pool = new Pool("worker.js", "archetypon.wasm");
/** Counts conversions, so one that a newer one replaced stops reporting. */
var generation = 0;
var dragDepth = 0;
function kind(name) {
	const lower = name.toLowerCase();
	if (/\.svgz?$/.test(lower)) return "svg";
	if (/\.(ttf|otf|ttc)$/.test(lower)) return "font";
	return null;
}
function stemOf(name) {
	return name.replace(/\.svgz?$/i, "");
}
function count(n, noun) {
	return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
function formatBytes(bytes) {
	if (bytes < 1e3) return `${bytes} B`;
	const units = [
		"kB",
		"MB",
		"GB"
	];
	let value = bytes / 1e3;
	let unit = 0;
	while (value >= 1e3 && unit < units.length - 1) {
		value /= 1e3;
		unit += 1;
	}
	const digits = value < 10 ? 1 : 0;
	return `${value.toFixed(digits)} ${units[unit] ?? ""}`;
}
function element(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	Object.assign(node, props);
	node.append(...children);
	return node;
}
function setStatus(message, error = false) {
	const status = $("status", HTMLElement);
	status.textContent = message;
	status.classList.toggle("error", error);
}
function upsert(list, file) {
	const index = list.findIndex((item) => item.name === file.name);
	if (index === -1) list.push(file);
	else list[index] = file;
}
function add(files) {
	const ignored = [];
	for (const file of files) {
		const type = kind(file.name);
		if (type === "svg") upsert(svgs, file);
		else if (type === "font") upsert(fonts, file);
		else ignored.push(file.name);
	}
	updateButtons();
	if (svgs.length > 0) convert(ignored);
	else if (ignored.length > 0) setStatus(`Ignored ${ignored.join(", ")}: only SVG, SVGZ, TTF, OTF, and TTC files are supported.`, true);
	else if (fonts.length > 0) setStatus(`${count(fonts.length, "font file")} ready. Add an SVG.`);
}
function updateButtons() {
	$("convert", HTMLButtonElement).disabled = svgs.length === 0;
	$("clear", HTMLButtonElement).disabled = svgs.length === 0 && fonts.length === 0;
}
function readOptions() {
	const form = $("options", HTMLFormElement);
	const formats = [];
	for (const input of form.querySelectorAll("[name=format]:checked")) if (input instanceof HTMLInputElement && isFormat(input.value)) formats.push(input.value);
	const sizesInput = $("sizes", HTMLInputElement);
	const qualityInput = $("quality", HTMLInputElement);
	const raster = formats.some((f) => f === "png" || f === "webp" || f === "jpeg");
	const errors = [];
	const sizes = [];
	for (const part of sizesInput.value.split(/[\s,]+/)) {
		if (part === "") continue;
		const size = Number(part);
		if (!/^\d+$/.test(part) || size < 1 || size > MAX_EDGE) {
			errors.push(`“${part}” is not a size between 1 and ${MAX_EDGE}.`);
			break;
		}
		sizes.push(size);
	}
	if (raster && sizes.length === 0 && errors.length === 0) errors.push("Enter at least one size for PNG, WebP, or JPEG.");
	sizesInput.setAttribute("aria-invalid", String(errors.length > 0));
	const quality = qualityInput.value.trim();
	const qualityValid = /^\d+$/.test(quality) && Number(quality) >= 1 && Number(quality) <= 100;
	qualityInput.setAttribute("aria-invalid", String(!qualityValid));
	if (!qualityValid) errors.push("JPEG quality must be a whole number from 1 to 100.");
	if (formats.length === 0) errors.push("Select at least one format.");
	return {
		errors,
		formats,
		pass: {
			formats,
			sizes,
			background: $("background", HTMLInputElement).value.trim(),
			quality
		}
	};
}
async function previewUrl(file) {
	let blob = file;
	if (/\.svgz$/i.test(file.name)) {
		const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
		blob = await new Response(stream).blob();
	}
	const url = URL.createObjectURL(new Blob([blob], { type: "image/svg+xml" }));
	urls.push(url);
	return url;
}
function releaseUrls() {
	for (const url of urls.splice(0)) URL.revokeObjectURL(url);
}
function resultItem(file, formats) {
	const preview = element("img", {
		className: "preview",
		alt: `Preview of ${file.name}`
	});
	previewUrl(file).then((url) => {
		preview.src = url;
	}, () => {
		preview.alt = `No preview for ${file.name}`;
	});
	const steps = element("ol", {
		className: "steps",
		ariaLabel: "Formats"
	});
	const chips = /* @__PURE__ */ new Map();
	for (const format of formats) {
		const chip = element("li", {}, LABELS[format]);
		chip.dataset["state"] = "pending";
		chips.set(format, chip);
		steps.append(chip);
	}
	const list = element("ul", { className: "files" });
	const label = element("span", {}, "Files");
	const details = element("details", { hidden: true }, element("summary", {}, label), list);
	const meta = element("p", { className: "meta" }, "Waiting");
	const error = element("p", {
		className: "error",
		hidden: true
	});
	return {
		item: element("li", { className: "result" }, preview, element("div", {}, element("h3", {}, file.name), meta, steps, error, details)),
		meta,
		chips,
		list,
		count: label,
		details,
		error,
		files: 0,
		bytes: 0,
		size: ""
	};
}
function fileItem(file) {
	return element("li", {}, element("span", {}, file.path), element("span", {}, formatBytes(file.size)));
}
function failMessage(name, code, message) {
	if (code === NO_FONTS) return `${name} contains text, but no fonts were provided. Drop the font files it uses (.ttf, .otf, or .ttc) here, or convert its text to outlines.`;
	return `${name}: ${message}`;
}
function setChip(entry, format, state) {
	const chip = entry.chips.get(format);
	if (chip !== void 0) chip.dataset["state"] = state;
}
function report(reply, items, fontList, failures) {
	switch (reply.type) {
		case "font":
			fontList.append(element("li", {}, reply.families.join(", ") || reply.name));
			break;
		case "font-error":
			failures.push(`${reply.name}: ${reply.message}`);
			fontList.append(element("li", { className: "error" }, `${reply.name}: ${reply.message}`));
			break;
		case "open": {
			const entry = items[reply.index];
			if (entry === void 0) break;
			entry.size = `${reply.width} × ${reply.height}`;
			entry.meta.textContent = entry.size;
			break;
		}
		case "step": {
			const entry = items[reply.index];
			if (entry === void 0) break;
			setChip(entry, reply.format, "running");
			entry.meta.textContent = `${entry.size} · Generating ${LABELS[reply.format]}…`;
			break;
		}
		case "stepped": {
			const entry = items[reply.index];
			if (entry === void 0) break;
			setChip(entry, reply.format, "done");
			for (const file of reply.files) {
				entry.files += 1;
				entry.bytes += file.size;
				entry.list.append(fileItem(file));
			}
			entry.count.textContent = `${entry.files} files, ` + formatBytes(entry.bytes);
			entry.details.hidden = false;
			break;
		}
		case "converted": {
			const entry = items[reply.index];
			if (entry !== void 0) entry.meta.textContent = entry.size;
			break;
		}
		case "failed": {
			const entry = items[reply.index];
			const file = svgs[reply.index];
			if (entry === void 0 || file === void 0) break;
			const { code, message: detail } = reply;
			const message = failMessage(file.name, code, detail);
			failures.push(message);
			entry.meta.textContent = entry.size || "Not converted";
			entry.error.textContent = code === NO_FONTS ? message : detail;
			entry.error.hidden = false;
			entry.details.hidden = true;
			entry.list.replaceChildren();
			for (const chip of entry.chips.values()) chip.dataset["state"] = "pending";
			break;
		}
	}
}
async function convert(ignored = []) {
	if (svgs.length === 0) return;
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
	const note = ignored.length > 0 ? ` Ignored unsupported ${ignored.join(", ")}.` : "";
	setStatus(`Converting ${count(svgs.length, "SVG")}…${note}`);
	const svgData = await Promise.all(svgs.map(async (file) => ({
		stem: stemOf(file.name),
		data: await file.arrayBuffer()
	})));
	const fontData = await Promise.all(fonts.map(async (file) => ({
		name: file.name,
		data: await file.arrayBuffer()
	})));
	if (generation !== current) return;
	const failures = [];
	settle(await pool.convert({
		svgs: svgData,
		fonts: fontData,
		passes: [pass]
	}, (reply) => report(reply, items, fontList, failures)), items, failures, note);
}
function settle(outcome, items, failures, note) {
	switch (outcome.type) {
		case "done":
			finish(outcome.zip, outcome.ms, items, failures, note);
			return;
		case "failed":
			setStatus(`Conversion failed: ${outcome.message}`, true);
			return;
		case "crashed":
			setStatus(`The converter could not start: ${outcome.message}; check that worker.js and archetypon.wasm are served.`, true);
			return;
		case "cancelled": return;
	}
}
function finish(zip, ms, items, failures, note) {
	if (zip === null) {
		setStatus("Nothing was converted; see the problems below.", true);
		return;
	}
	const converted = items.filter((entry) => entry.error.hidden);
	const first = svgs[0];
	const name = svgs.length === 1 && first !== void 0 ? `${stemOf(first.name)}.zip` : "archetypon.zip";
	const url = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
	urls.push(url);
	const download = $("download", HTMLAnchorElement);
	download.href = url;
	download.download = name;
	download.textContent = `Download ${name} (${formatBytes(zip.byteLength)})`;
	download.hidden = false;
	const files = converted.reduce((sum, entry) => sum + entry.files, 0);
	const seconds = (ms / 1e3).toFixed(1);
	setStatus(`Converted ${converted.length} of ${count(items.length, "SVG")} into ${count(files, "file")} in ${seconds} s.` + (failures.length === 0 ? "" : ` ${count(failures.length, "problem")} listed below.`) + note, failures.length > 0);
}
function clear() {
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
function hasFiles(event) {
	return event.dataTransfer?.types.includes("Files") ?? false;
}
addEventListener("dragenter", (event) => {
	pool.warm();
	if (!hasFiles(event)) return;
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
	if (!hasFiles(event)) return;
	dragDepth = Math.max(0, dragDepth - 1);
	$("overlay", HTMLElement).hidden = dragDepth > 0;
});
addEventListener("drop", (event) => {
	if (!hasFiles(event) || event.dataTransfer === null) return;
	event.preventDefault();
	dragDepth = 0;
	$("overlay", HTMLElement).hidden = true;
	add([...event.dataTransfer.files]);
});
var picker = $("files", HTMLInputElement);
$("pick", HTMLElement).addEventListener("click", () => picker.click());
picker.addEventListener("change", () => {
	add([...picker.files ?? []]);
	picker.value = "";
});
$("convert", HTMLElement).addEventListener("click", () => {
	convert();
});
$("clear", HTMLElement).addEventListener("click", clear);
$("options", HTMLFormElement).addEventListener("submit", (event) => {
	event.preventDefault();
	convert();
});
pool.warmWhenIdle();
