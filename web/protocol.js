// web/src/protocol.ts
const FORMATS = [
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
function svgInput(value) {
	const data = fields(value);
	if (data === null) return null;
	const { stem, data: bytes } = data;
	return typeof stem === "string" && bytes instanceof ArrayBuffer ? {
		stem,
		data: bytes
	} : null;
}
function fontInput(value) {
	const data = fields(value);
	if (data === null) return null;
	const { name, data: bytes } = data;
	return typeof name === "string" && bytes instanceof ArrayBuffer ? {
		name,
		data: bytes
	} : null;
}
function decodeRequest(value) {
	const data = fields(value);
	if (data === null) return null;
	const svgs = list(data["svgs"], svgInput);
	const fonts = list(data["fonts"], fontInput);
	const { formats, options, stamp } = data;
	if (svgs === null || fonts === null || !Array.isArray(formats) || !formats.every(isFormat) || typeof options !== "string" || typeof stamp !== "number" || !Number.isInteger(stamp)) return null;
	return {
		svgs,
		fonts,
		formats,
		options,
		stamp
	};
}
/** Checks a message sent to the worker against `Command`. */
function decodeCommand(value) {
	const data = fields(value);
	if (data === null) return null;
	switch (data["type"]) {
		case "load": {
			const { wasm, warm } = data;
			return (typeof wasm === "string" || wasm instanceof WebAssembly.Module) && typeof warm === "boolean" ? {
				type: "load",
				wasm,
				warm
			} : null;
		}
		case "convert": {
			const request = decodeRequest(data["request"]);
			return request === null ? null : {
				type: "convert",
				request
			};
		}
		default: return null;
	}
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
export { FORMATS, decodeCommand, decodeReply, isFormat };
