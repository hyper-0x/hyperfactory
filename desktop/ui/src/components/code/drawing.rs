//! What a diff paints, and where. A stand-in for the fonts and the renderer
//! keeps the glyphs' places, so no font of the machine has a say.

use std::{borrow::Cow, cell::RefCell, rc::Rc, sync::Arc};

use gpui::{
    AtlasKey, AtlasTextureId, AtlasTextureKind, AtlasTile, Bounds, Context, DevicePixels, Font,
    FontId, FontMetrics, FontRun, GlyphId, HeadlessAppContext, IntoElement, LineLayout,
    NoopTextSystem, ParentElement as _, Pixels, PlatformAtlas, PlatformHeadlessRenderer,
    PlatformTextSystem, Render, RenderGlyphParams, Result, Scene, ShapedGlyph, ShapedRun, Size,
    Styled as _, TextRenderingMode, TileId, Window, div, point, px, size,
};

use super::{CHUNK, CONTINUED, DiffView, SIGN};
use crate::tokens;

/// Every character is its own glyph, all of one width.
struct Fixed(NoopTextSystem);

impl PlatformTextSystem for Fixed {
    fn add_fonts(&self, fonts: Vec<Cow<'static, [u8]>>) -> Result<()> {
        self.0.add_fonts(fonts)
    }
    fn all_font_names(&self) -> Vec<String> {
        self.0.all_font_names()
    }
    fn font_id(&self, font: &Font) -> Result<FontId> {
        self.0.font_id(font)
    }
    fn font_metrics(&self, font: FontId) -> FontMetrics {
        self.0.font_metrics(font)
    }
    fn typographic_bounds(&self, font: FontId, glyph: GlyphId) -> Result<Bounds<f32>> {
        self.0.typographic_bounds(font, glyph)
    }
    fn advance(&self, _: FontId, _: GlyphId) -> Result<Size<f32>> {
        Ok(size(600., 0.))
    }
    fn glyph_for_char(&self, _: FontId, ch: char) -> Option<GlyphId> {
        Some(GlyphId(ch as u32))
    }
    fn glyph_raster_bounds(&self, _: &RenderGlyphParams) -> Result<Bounds<DevicePixels>> {
        Ok(Bounds::new(
            Default::default(),
            size(DevicePixels(4), DevicePixels(8)),
        ))
    }
    fn rasterize_glyph(
        &self,
        _: &RenderGlyphParams,
        bounds: Bounds<DevicePixels>,
    ) -> Result<(Size<DevicePixels>, Vec<u8>)> {
        Ok((bounds.size, vec![0; 32]))
    }
    fn recommended_rendering_mode(&self, _: FontId, _: Pixels) -> TextRenderingMode {
        TextRenderingMode::Grayscale
    }
    fn layout_line(&self, text: &str, font_size: Pixels, _: &[FontRun]) -> LineLayout {
        let width = font_size * 0.6;
        let glyphs: Vec<ShapedGlyph> = text
            .char_indices()
            .enumerate()
            .map(|(n, (index, ch))| ShapedGlyph {
                id: GlyphId(ch as u32),
                position: point(width * n as f32, px(0.)),
                index,
                is_emoji: false,
            })
            .collect();
        LineLayout {
            font_size,
            width: width * glyphs.len() as f32,
            ascent: font_size,
            descent: font_size * 0.25,
            len: text.len(),
            runs: vec![ShapedRun {
                font_id: FontId(1),
                glyphs,
            }],
        }
    }
}

/// A glyph's tile says which character it is.
struct Atlas;

impl PlatformAtlas for Atlas {
    fn get_or_insert_with<'a>(
        &self,
        key: AtlasKey,
        _: &mut dyn FnMut() -> Result<Option<(Size<DevicePixels>, Cow<'a, [u8]>)>>,
    ) -> Result<Option<AtlasTile>> {
        let tile = match key {
            AtlasKey::Glyph(glyph) => glyph.glyph_id.0,
            _ => 0,
        };
        Ok(Some(AtlasTile {
            texture_id: AtlasTextureId {
                index: 0,
                kind: AtlasTextureKind::Monochrome,
            },
            tile_id: TileId(tile),
            padding: 0,
            bounds: Bounds::new(Default::default(), size(DevicePixels(4), DevicePixels(8))),
        }))
    }
    fn remove(&self, _: &AtlasKey) {}
    fn remove_svg(&self, _: &str) {}
}

/// A painted character, in device pixels: where, and from where on it shows.
#[derive(Clone, Copy)]
struct Painted {
    ch: char,
    x: f32,
    y: f32,
    shows_from: f32,
}

struct Keeps(Rc<RefCell<Vec<Painted>>>);

impl PlatformHeadlessRenderer for Keeps {
    fn render_scene_to_image(
        &mut self,
        scene: &Scene,
        _: Size<DevicePixels>,
    ) -> Result<image::RgbaImage> {
        *self.0.borrow_mut() = scene
            .monochrome_sprites
            .iter()
            .filter_map(|s| {
                Some(Painted {
                    ch: char::from_u32(s.tile.tile_id.0).filter(|c| *c != '\0')?,
                    x: s.bounds.origin.x.0,
                    y: s.bounds.origin.y.0,
                    shows_from: s.content_mask.bounds.origin.x.0,
                })
            })
            .collect();
        Ok(image::RgbaImage::new(1, 1))
    }
    fn render_scene(&mut self, _: &Scene, _: Size<DevicePixels>) -> Result<()> {
        Ok(())
    }
    fn sprite_atlas(&self) -> Arc<dyn PlatformAtlas> {
        Arc::new(Atlas)
    }
}

struct Shown(String);

impl Render for Shown {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().w_full().child(DiffView::new("diff", self.0.clone()))
    }
}

#[test]
fn the_text_starts_beside_the_column_and_every_line_of_it_has_its_mark() {
    // Long enough to wrap, and the last long enough to be two rows.
    let wrapped = "w".repeat(150);
    let long = "j".repeat(CHUNK + 100);
    // Far into a line a tab can be drawn as no width at all.
    let text = format!("@@ -1,3 +1,3 @@\n context\n a\tbcccccccccccc\td\n-{wrapped}\n+{long}\n");
    // Each row: the mark on its first line, and what it says.
    let want = [
        ("", "@@ -1,3 +1,3 @@".to_string()),
        ("", "context".to_string()),
        ("", "a\tbcccccccccccc d".to_string()),
        ("-", wrapped),
        ("+", long[..CHUNK - 1].to_string()),
        (CONTINUED, long[CHUNK - 1..].to_string()),
    ];

    let painted = Rc::new(RefCell::new(Vec::new()));
    let keeps = painted.clone();
    let mut cx = HeadlessAppContext::with_platform(
        Arc::new(Fixed(NoopTextSystem::new())),
        Arc::new(()),
        move || Ok(Some(Box::new(Keeps(keeps.clone())))),
    );
    cx.update(crate::init);
    let window = cx
        .open_window(size(px(400.), px(3000.)), |_, cx| {
            gpui::AppContext::new(cx, |_| Shown(text.clone()))
        })
        .unwrap();
    cx.run_until_parked();
    let scale = cx
        .update(|cx| {
            gpui::AppContext::update_window(cx, window.into(), |_, window, cx| {
                window.refresh();
                window.draw(cx).clear(cx);
                window.scale_factor()
            })
        })
        .unwrap();
    cx.capture_screenshot(window.into()).unwrap();

    // The box's border and the row's padding, then the column, then the text.
    let column = f32::from(px(1.) + tokens::space::M) * scale;
    let start = column + f32::from(SIGN) * scale;
    let near = |a: f32, b: f32| (a - b).abs() <= 1.;

    // The lines on screen, top to bottom, each left to right.
    let mut glyphs = painted.borrow().clone();
    glyphs.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut lines = glyphs.chunk_by(|a, b| near(a.y, b.y)).map(|line| {
        let (marks, said): (Vec<Painted>, Vec<Painted>) =
            line.iter().partition(|g| g.x < start - 1.);
        (marks, said)
    });
    for (first, says) in want {
        let mut rest = says.as_str();
        let mut n = 0;
        while !rest.is_empty() {
            let (marks, said) = lines.next().expect("a line is missing");
            assert!(marks.iter().all(|g| near(g.x, column)), "a mark is astray");
            let at = said.first().expect("a line with no text").x;
            assert!(near(at, start), "text at {at}, not {start}");
            assert!(
                said.iter().all(|g| near(g.shows_from, start)),
                "the text can draw into the column"
            );
            let mark: String = marks.iter().map(|g| g.ch).collect();
            let said: String = said.iter().map(|g| g.ch).collect();
            assert_eq!(mark, if n == 0 { first } else { CONTINUED }, "{said}");
            // A wrap can swallow the space it breaks at.
            rest = rest
                .trim_start()
                .strip_prefix(said.trim())
                .unwrap_or_else(|| panic!("{said:?} is not the next of {rest:?}"));
            n += 1;
        }
        assert!(n > 1 || says.len() < 40, "a long line did not wrap");
    }
    // Past the end of the diff there is only the line that says so.
    assert!(lines.all(|(marks, _)| marks.is_empty()));
}
