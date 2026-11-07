mod encode;
mod pdf;
mod raster;
mod svg;

use std::fmt;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use resvg::usvg;
pub use resvg::usvg::fontdb;

use crate::raster::{Canvas, Raster};

pub const MAX_EDGE: u32 = 8192;
pub const DEFAULT_SIZES: [u32; 9] = [16, 32, 48, 64, 128, 256, 512, 1024, 2048];
pub const ICO_SIZES: [u32; 3] = [16, 32, 48];
pub const INPUT_LIMIT: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Format {
	Svg,
	Pdf,
	Png,
	Webp,
	Jpeg,
	Ico,
}

impl Format {
	pub const ALL: [Self; 6] = [
		Self::Svg,
		Self::Pdf,
		Self::Png,
		Self::Webp,
		Self::Jpeg,
		Self::Ico,
	];

	#[must_use]
	pub fn name(self) -> &'static str {
		match self {
			Self::Svg => "svg",
			Self::Pdf => "pdf",
			Self::Png => "png",
			Self::Webp => "webp",
			Self::Jpeg => "jpeg",
			Self::Ico => "ico",
		}
	}

	#[must_use]
	pub fn is_raster(self) -> bool {
		matches!(self, Self::Png | Self::Webp | Self::Jpeg)
	}
}

impl FromStr for Format {
	type Err = Error;

	fn from_str(name: &str) -> Result<Self, Error> {
		match name.trim().to_ascii_lowercase().as_str() {
			"svg" => Ok(Self::Svg),
			"pdf" => Ok(Self::Pdf),
			"png" => Ok(Self::Png),
			"webp" => Ok(Self::Webp),
			"jpeg" | "jpg" => Ok(Self::Jpeg),
			"ico" => Ok(Self::Ico),
			_ => Err(Error::InvalidOption(format!(
				"unknown format '{name}'"
			))),
		}
	}
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Color {
	pub red: u8,
	pub green: u8,
	pub blue: u8,
	pub alpha: u8,
}

impl FromStr for Color {
	type Err = Error;

	fn from_str(text: &str) -> Result<Self, Error> {
		let color = svgtypes::Color::from_str(text.trim()).map_err(
			|error| {
				Error::InvalidOption(format!(
					"invalid color '{text}': {error}"
				))
			},
		)?;
		Ok(Self {
			red: color.red,
			green: color.green,
			blue: color.blue,
			alpha: color.alpha,
		})
	}
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Options {
	pub formats: Vec<Format>,
	pub sizes: Vec<u32>,
	pub background: Option<Color>,
	pub jpeg_quality: u8,
}

impl Default for Options {
	fn default() -> Self {
		Self {
			formats: Format::ALL.to_vec(),
			sizes: DEFAULT_SIZES.to_vec(),
			background: None,
			jpeg_quality: 90,
		}
	}
}

impl Options {
	fn normalized(&self) -> Result<Self, Error> {
		let mut formats = self.formats.clone();
		let mut sizes = self.sizes.clone();

		formats.sort_unstable();
		formats.dedup();
		sizes.sort_unstable();
		sizes.dedup();
		if formats.is_empty() {
			return Err(Error::InvalidOption(
				"no output formats selected".into(),
			));
		}
		if formats.iter().any(|format| format.is_raster())
			&& sizes.is_empty()
		{
			return Err(Error::InvalidOption(
				"no raster sizes selected".into(),
			));
		}
		if let Some(size) = sizes
			.iter()
			.find(|size| !(1..=MAX_EDGE).contains(*size))
		{
			return Err(Error::InvalidOption(format!(
				"size {size} is outside 1..={MAX_EDGE}"
			)));
		}
		if !(1..=100).contains(&self.jpeg_quality) {
			return Err(Error::InvalidOption(format!(
				"JPEG quality {} is outside 1..=100",
				self.jpeg_quality
			)));
		}
		Ok(Self {
			formats,
			sizes,
			background: self.background,
			jpeg_quality: self.jpeg_quality,
		})
	}
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asset {
	pub format: Format,
	pub path: String,
	pub edge: Option<u32>,
	pub bytes: Vec<u8>,
}

/// A parsed SVG. It keeps every raster it renders, so generating
/// another format from the same source reuses them.
pub struct Source {
	text: String,
	tree: usvg::Tree,
	fontdb: Arc<fontdb::Database>,
	rasters: Mutex<Vec<Rendered>>,
}

struct Rendered {
	canvas: Canvas,
	background: Option<Color>,
	raster: Arc<Raster>,
}

impl Source {
	/// Parses SVG or SVGZ data. `fonts` is called only when the SVG
	/// can draw text. `resources` resolves relative image references;
	/// `None` leaves them unresolved.
	///
	/// # Errors
	/// Oversized, non-UTF-8, or invalid SVG input, or text without fonts.
	pub fn parse(
		data: &[u8],
		fonts: impl FnOnce() -> Arc<fontdb::Database>,
		resources: Option<PathBuf>,
	) -> Result<Self, Error> {
		if data.len() > INPUT_LIMIT {
			return Err(Error::TooLarge);
		}
		let bytes = if data.starts_with(&[0x1f, 0x8b]) {
			usvg::decompress_svgz(data).map_err(Error::Parse)?
		} else {
			data.to_vec()
		};
		if bytes.len() > INPUT_LIMIT {
			return Err(Error::TooLarge);
		}
		let text = String::from_utf8(bytes)
			.map_err(|_| Error::Encoding)?;
		let needs = svg::fonts(&text)?;
		let fontdb = if needs.text || needs.image {
			fonts()
		} else {
			Arc::default()
		};
		if needs.text && fontdb.is_empty() {
			return Err(Error::NoFonts);
		}
		let options = usvg::Options {
			resources_dir: resources,
			fontdb: Arc::clone(&fontdb),
			..usvg::Options::default()
		};
		let tree = usvg::Tree::from_str(&text, &options)
			.map_err(Error::Parse)?;
		Ok(Self {
			text,
			tree,
			fontdb,
			rasters: Mutex::default(),
		})
	}

	#[must_use]
	pub fn width(&self) -> f32 {
		self.tree.size().width()
	}

	#[must_use]
	pub fn height(&self) -> f32 {
		self.tree.size().height()
	}

	fn raster(
		&self,
		canvas: Canvas,
		background: Option<Color>,
	) -> Result<Arc<Raster>, Error> {
		let cached = self.rendered().iter().find_map(|rendered| {
			(rendered.canvas == canvas
				&& rendered.background == background)
				.then(|| Arc::clone(&rendered.raster))
		});
		if let Some(raster) = cached {
			return Ok(raster);
		}
		let raster = if canvas.is_letterboxed() {
			let drawing =
				self.raster(canvas.drawing(), background)?;
			raster::letterbox(&drawing, canvas, background)?
		} else {
			raster::render(&self.tree, canvas, background)?
		};
		let raster = Arc::new(raster);
		self.rendered().push(Rendered {
			canvas,
			background,
			raster: Arc::clone(&raster),
		});
		Ok(raster)
	}

	fn rendered(&self) -> MutexGuard<'_, Vec<Rendered>> {
		self.rasters.lock().unwrap_or_else(PoisonError::into_inner)
	}
}

/// One distinct canvas and the formats encoded from it.
struct Render {
	canvas: Canvas,
	/// Raster formats saved as assets at this size.
	formats: Vec<Format>,
	/// Whether the ICO embeds this canvas as a PNG.
	ico: bool,
}

#[derive(Clone, Copy)]
enum Task<'a> {
	Svg,
	Pdf,
	Render(&'a Render),
}

#[derive(Default)]
struct Done {
	assets: Vec<Asset>,
	/// An ICO entry: edge and PNG.
	icon: Option<(u32, Vec<u8>)>,
}

/// Generates every selected asset in memory. Paths are relative and
/// use `/`; `stem` names the SVG and PDF outputs.
///
/// # Errors
/// Invalid stem or options, or a failed render or encode.
pub fn generate(
	source: &Source,
	stem: &str,
	options: &Options,
) -> Result<Vec<Asset>, Error> {
	validate_stem(stem)?;
	let options = options.normalized()?;
	let renders = renders(source, &options)?;
	// Renders take longest, so they come first.
	let mut tasks: Vec<Task<'_>> =
		renders.iter().map(Task::Render).collect();
	if options.formats.contains(&Format::Svg) {
		tasks.push(Task::Svg);
	}
	if options.formats.contains(&Format::Pdf) {
		tasks.push(Task::Pdf);
	}
	let mut assets = Vec::new();
	let mut icons = Vec::new();

	for done in map_all(tasks, |task| run(source, stem, &options, task)) {
		let done = done?;
		assets.extend(done.assets);
		icons.extend(done.icon);
	}
	if options.formats.contains(&Format::Ico) {
		icons.sort_unstable_by_key(|&(edge, _)| edge);
		let pngs: Vec<_> =
			icons.into_iter().map(|(_, png)| png).collect();
		assets.push(Asset {
			format: Format::Ico,
			path: "favicon.ico".into(),
			edge: None,
			bytes: encode::ico(&ICO_SIZES, &pngs)?,
		});
	}
	assets.sort_by_key(|asset| (asset.format, asset.edge));
	Ok(assets)
}

/// Lists each distinct canvas the selected formats need. An ICO size
/// that matches a raster size shares its render.
fn renders(source: &Source, options: &Options) -> Result<Vec<Render>, Error> {
	let size = source.tree.size();
	let formats: Vec<Format> = options
		.formats
		.iter()
		.copied()
		.filter(|format| format.is_raster())
		.collect();
	let mut renders = Vec::new();

	if !formats.is_empty() {
		for &edge in &options.sizes {
			renders.push(Render {
				canvas: Canvas::fit(size, edge, false)?,
				formats: formats.clone(),
				ico: false,
			});
		}
	}
	if options.formats.contains(&Format::Ico) {
		for edge in ICO_SIZES {
			let canvas = Canvas::fit(size, edge, true)?;
			match renders.iter_mut().find(|r| r.canvas == canvas) {
				Some(render) => render.ico = true,
				None => renders.push(Render {
					canvas,
					formats: Vec::new(),
					ico: true,
				}),
			}
		}
	}
	// Threads start the slowest renders first. Run in sequence, small
	// renders go first: wasm engines optimize a function only between
	// calls, so warming the code up on small sizes speeds up large ones.
	renders.sort_by_key(|render| render.canvas.pixels());
	#[cfg(feature = "parallel")]
	renders.reverse();
	Ok(renders)
}

fn run(
	source: &Source,
	stem: &str,
	options: &Options,
	task: Task<'_>,
) -> Result<Done, Error> {
	let render = match task {
		Task::Svg => {
			return Ok(Done::from(Asset {
				format: Format::Svg,
				path: format!("{stem}.svg"),
				edge: None,
				bytes: svg::optimize(source)?,
			}));
		}
		Task::Pdf => {
			return Ok(Done::from(Asset {
				format: Format::Pdf,
				path: format!("{stem}.pdf"),
				edge: None,
				bytes: pdf::encode(&source.tree)?,
			}));
		}
		Task::Render(render) => render,
	};
	let raster = source.raster(render.canvas, options.background)?;
	let edge = render.canvas.longest();
	let mut jobs = render.formats.clone();

	if render.ico && !jobs.contains(&Format::Png) {
		jobs.push(Format::Png);
	}
	let encoded = map_all(jobs.clone(), |format| {
		encode_raster(&raster, format, options.jpeg_quality)
	});
	let mut done = Done::default();

	for (format, bytes) in jobs.into_iter().zip(encoded) {
		let bytes = bytes?;
		let icon = render.ico && format == Format::Png;

		if !render.formats.contains(&format) {
			done.icon = Some((edge, bytes));
			continue;
		}
		if icon {
			done.icon = Some((edge, bytes.clone()));
		}
		let extension = match format {
			Format::Jpeg => "jpg",
			_ => format.name(),
		};
		done.assets.push(Asset {
			format,
			path: format!(
				"{}/{stem}-{edge}.{extension}",
				format.name()
			),
			edge: Some(edge),
			bytes,
		});
	}
	Ok(done)
}

impl From<Asset> for Done {
	fn from(asset: Asset) -> Self {
		Self {
			assets: vec![asset],
			icon: None,
		}
	}
}

fn encode_raster(
	raster: &Raster,
	format: Format,
	quality: u8,
) -> Result<Vec<u8>, Error> {
	match format {
		Format::Png => encode::png(raster),
		Format::Webp => encode::webp(raster),
		Format::Jpeg => encode::jpeg(raster, quality),
		Format::Svg | Format::Pdf | Format::Ico => {
			Err(Error::InvalidOption(format!(
				"{} is not a raster format",
				format.name()
			)))
		}
	}
}

fn validate_stem(stem: &str) -> Result<(), Error> {
	if stem.is_empty()
		|| stem == "." || stem == ".."
		|| stem.contains(['/', '\\', '\0'])
	{
		return Err(Error::InvalidOption(format!(
			"invalid output name '{stem}'"
		)));
	}
	Ok(())
}

fn map_all<T, R, F>(items: Vec<T>, f: F) -> Vec<R>
where
	T: Send,
	R: Send,
	F: Fn(T) -> R + Sync + Send,
{
	#[cfg(feature = "parallel")]
	{
		use rayon::prelude::*;
		items.into_par_iter().map(f).collect()
	}
	#[cfg(not(feature = "parallel"))]
	{
		items.into_iter().map(f).collect()
	}
}

#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
	TooLarge,
	Encoding,
	NoFonts,
	Parse(usvg::Error),
	Optimize(String),
	Render(u32),
	Png(oxipng::PngError),
	Webp(String),
	Jpeg(jpeg_encoder::EncodingError),
	Pdf(String),
	InvalidOption(String),
}

impl fmt::Display for Error {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::TooLarge => write!(
				f,
				"SVG exceeds the {} MiB limit",
				INPUT_LIMIT >> 20
			),
			Self::Encoding => f.write_str("SVG is not valid UTF-8"),
			Self::NoFonts => f.write_str(
				"SVG contains text but no fonts are loaded",
			),
			Self::Parse(error) => write!(f, "invalid SVG: {error}"),
			Self::Optimize(message) => {
				write!(f, "SVG optimization failed: {message}")
			}
			Self::Render(edge) => {
				write!(f, "cannot render at {edge} px")
			}
			Self::Png(error) => {
				write!(f, "PNG encoding failed: {error}")
			}
			Self::Webp(message) => {
				write!(f, "WebP encoding failed: {message}")
			}
			Self::Jpeg(error) => {
				write!(f, "JPEG encoding failed: {error}")
			}
			Self::Pdf(message) => {
				write!(f, "PDF encoding failed: {message}")
			}
			Self::InvalidOption(message) => f.write_str(message),
		}
	}
}

impl std::error::Error for Error {
	fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
		match self {
			Self::Parse(error) => Some(error),
			Self::Png(error) => Some(error),
			Self::Jpeg(error) => Some(error),
			_ => None,
		}
	}
}
