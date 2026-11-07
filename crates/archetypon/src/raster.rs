use resvg::tiny_skia::{self, Pixmap, Transform};
use resvg::usvg::{Size, Tree};

use crate::{Color, Error};

pub(crate) struct Raster {
	pub width: u32,
	pub height: u32,
	pub rgba: Vec<u8>,
}

/// Where a render puts the drawing: fitted to `width` by `height`
/// pixels and centered on an `outer_width` by `outer_height` pixmap.
/// Two equal canvases render the same pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Canvas {
	edge: u32,
	width: u16,
	height: u16,
	outer_width: u16,
	outer_height: u16,
}

impl Canvas {
	/// Fits `size` with its longest side at `edge` pixels. `square`
	/// centers the drawing on an `edge` by `edge` canvas.
	pub(crate) fn fit(
		size: Size,
		edge: u32,
		square: bool,
	) -> Result<Self, Error> {
		let edge16 =
			u16::try_from(edge).map_err(|_| Error::Render(edge))?;
		let longest = size.width().max(size.height());
		let width = fit(size.width(), longest, edge16);
		let height = fit(size.height(), longest, edge16);
		let (outer_width, outer_height) = if square {
			(edge16, edge16)
		} else {
			(width, height)
		};
		Ok(Self {
			edge,
			width,
			height,
			outer_width,
			outer_height,
		})
	}

	/// The longest side of the rendered image in pixels.
	pub(crate) fn longest(self) -> u32 {
		u32::from(self.outer_width.max(self.outer_height))
	}

	pub(crate) fn pixels(self) -> u32 {
		u32::from(self.outer_width) * u32::from(self.outer_height)
	}

	/// Whether the canvas has bands around the drawing.
	pub(crate) fn is_letterboxed(self) -> bool {
		self.outer_width != self.width
			|| self.outer_height != self.height
	}

	/// The canvas of the drawing alone, without bands.
	pub(crate) fn drawing(self) -> Self {
		Self {
			outer_width: self.width,
			outer_height: self.height,
			..self
		}
	}
}

/// Renders the drawing of `canvas`, clipped to the SVG's viewport.
pub(crate) fn render(
	tree: &Tree,
	canvas: Canvas,
	background: Option<Color>,
) -> Result<Raster, Error> {
	let size = tree.size();
	let mut pixmap = pixmap(canvas.drawing(), background)?;
	let transform = Transform::from_scale(
		f32::from(canvas.width) / size.width(),
		f32::from(canvas.height) / size.height(),
	);

	resvg::render(tree, transform, &mut pixmap.as_mut());
	Ok(Raster {
		width: pixmap.width(),
		height: pixmap.height(),
		rgba: unpremultiply(pixmap),
	})
}

/// Centers `drawing`, rendered at `canvas.drawing()`, on the full
/// canvas; the bands hold only the background.
pub(crate) fn letterbox(
	drawing: &Raster,
	canvas: Canvas,
	background: Option<Color>,
) -> Result<Raster, Error> {
	let pixmap = pixmap(canvas, background)?;
	let (width, height) = (pixmap.width(), pixmap.height());
	let mut rgba = unpremultiply(pixmap);
	let row = usize::from(canvas.outer_width) * 4;
	let drawn = usize::from(canvas.width) * 4;
	let left = usize::from((canvas.outer_width - canvas.width) / 2) * 4;
	let top = usize::from((canvas.outer_height - canvas.height) / 2);

	for (target, source) in rgba
		.chunks_exact_mut(row)
		.skip(top)
		.zip(drawing.rgba.chunks_exact(drawn))
	{
		target[left..left + drawn].copy_from_slice(source);
	}
	Ok(Raster {
		width,
		height,
		rgba,
	})
}

fn pixmap(canvas: Canvas, background: Option<Color>) -> Result<Pixmap, Error> {
	let mut pixmap = Pixmap::new(
		u32::from(canvas.outer_width),
		u32::from(canvas.outer_height),
	)
	.ok_or(Error::Render(canvas.edge))?;

	if let Some(color) = background {
		pixmap.fill(tiny_skia::Color::from_rgba8(
			color.red,
			color.green,
			color.blue,
			color.alpha,
		));
	}
	Ok(pixmap)
}

/// Turns tiny-skia's premultiplied pixels into straight RGBA.
fn unpremultiply(pixmap: Pixmap) -> Vec<u8> {
	let mut rgba = pixmap.take();

	for pixel in rgba.as_chunks_mut::<4>().0 {
		let alpha = u32::from(pixel[3]);

		if alpha == 0 || alpha == 255 {
			continue;
		}
		for channel in &mut pixel[..3] {
			let value =
				(u32::from(*channel) * 255 + alpha / 2) / alpha;
			*channel =
				u8::try_from(value.min(255)).unwrap_or(u8::MAX);
		}
	}
	rgba
}

#[expect(
	clippy::cast_possible_truncation,
	clippy::cast_sign_loss,
	reason = "the value is clamped to 1..=edge before the cast"
)]
fn fit(side: f32, longest: f32, edge: u16) -> u16 {
	let scaled = (side * f32::from(edge) / longest).round();

	scaled.clamp(1.0, f32::from(edge)) as u16
}
