//! Sizes. Screens use these instead of numbers.

use std::{sync::Arc, time::Duration};

use gpui::{FontFeatures, Pixels, Styled, px};

pub mod space {
    use gpui::{Pixels, px};
    pub const XXS: Pixels = px(2.);
    pub const XS: Pixels = px(4.);
    pub const S: Pixels = px(8.);
    pub const M: Pixels = px(12.);
    pub const L: Pixels = px(16.);
    pub const XL: Pixels = px(24.);
    pub const XXL: Pixels = px(32.);
}

pub mod radius {
    use gpui::{Pixels, px};
    /// Chips.
    pub const S: Pixels = px(6.);
    /// Buttons, fields, tabs, run rows.
    pub const M: Pixels = px(8.);
    /// Blocks, the decision bar.
    pub const L: Pixels = px(12.);
    /// Panels, dialogs, the request box.
    pub const XL: Pixels = px(16.);
}

/// Heights of the rows lists and blocks are made of. A row with more to say
/// grows; these are what it has at least.
pub mod row {
    use gpui::{Pixels, px};
    /// A fact, or an event on the timeline.
    pub const LINE: Pixels = px(22.);
    /// A tab.
    pub const TAB: Pixels = px(32.);
    /// A block's heading.
    pub const HEAD: Pixels = px(36.);
    /// A run in the list: its title, and its state and time under it.
    pub const RUN: Pixels = px(58.);
}

pub mod control {
    use gpui::{Pixels, px};
    pub const S: Pixels = px(24.);
    pub const M: Pixels = px(28.);
    pub const L: Pixels = px(36.);
}

pub mod layout {
    use gpui::{Pixels, px};
    pub const WINDOW_WIDTH: Pixels = px(1100.);
    pub const WINDOW_HEIGHT: Pixels = px(760.);
    /// The smallest the window gets, at which all can be used.
    pub const MIN_WIDTH: Pixels = px(800.);
    pub const MIN_HEIGHT: Pixels = px(560.);
    pub const GALLERY_LIST: Pixels = px(200.);
    pub const DIALOG: Pixels = px(540.);
    /// Widest a column of text or a form gets.
    pub const READING: Pixels = px(760.);
    pub const LABEL: Pixels = px(120.);
    pub const TEXT_AREA: Pixels = px(96.);
    /// Narrower than this, a page's actions go under its title.
    pub const HEADER_TITLE: Pixels = px(380.);
    /// What a dialog and its margin take besides its body.
    pub const DIALOG_FRAME: Pixels = px(200.);

    /// The time beside an event.
    pub const TIME: Pixels = px(64.);

    /// The least a decision bar with something to warn of gets, and the most of
    /// the window's height any gets: what it cannot show in that it scrolls.
    pub const BAR_MIN: Pixels = px(128.);
    pub const BAR_SHARE: f32 = 0.7;
    /// What a run's view keeps beside a long bar, so that it can be read, and
    /// its change scrolled to the end.
    pub const CONTENT_MIN: Pixels = px(176.);
    /// The least a run's title gets before its state goes under it.
    pub const TITLE_MIN: Pixels = px(360.);
    /// The widest a name from another program gets in a chip.
    pub const CHIP_MAX: Pixels = px(160.);
    /// The box a request is typed in.
    pub const REQUEST: Pixels = px(160.);

    /// Around the panels and between them.
    pub const GAP: Pixels = px(10.);

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub enum Place {
        Runs,
        Run,
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    pub enum Width {
        /// `ideal`, but down to `min` where the rest would get less than it
        /// wants.
        Side { ideal: Pixels, min: Pixels },
        /// What the others leave.
        Rest { wants: Pixels },
    }

    /// The window's panels, left to right, and their widths. Nothing else
    /// names a panel's size or order; the layout editor will change this list.
    pub const SHELL: [(Place, Width); 2] = [
        (
            Place::Runs,
            Width::Side {
                ideal: px(276.),
                min: px(232.),
            },
        ),
        (Place::Run, Width::Rest { wants: px(640.) }),
    ];

    /// A side panel's width in a window this wide; `None` for the rest.
    pub fn width_of(place: Place, window: Pixels) -> Option<Pixels> {
        // The frame on both sides and the gaps between.
        let around = GAP * (SHELL.len() + 1) as f32;
        let wanted: Pixels = SHELL
            .iter()
            .map(|(_, width)| match width {
                Width::Rest { wants } => *wants,
                Width::Side { .. } => px(0.),
            })
            .fold(px(0.), |a, b| a + b);
        SHELL.iter().find_map(|(at, width)| match width {
            Width::Side { ideal, min } if *at == place => {
                Some((window - around - wanted).max(*min).min(*ideal))
            }
            _ => None,
        })
    }
}

/// The focus ring of a control: its width is GPUI's `border_2`.
pub mod ring {
    use gpui::{Pixels, px};
    /// Between the ring and what it rings.
    pub const GAP: Pixels = px(1.);
    pub const WIDTH: Pixels = px(2.);
    /// How far the ring of a button or a field reaches outside it.
    pub const OUT: Pixels = px(3.);
}

/// The small squares that stand for stages and events.
pub mod mark {
    use gpui::{Pixels, px};
    pub const SIZE: Pixels = px(12.);
    pub const RADIUS: Pixels = px(4.);
    pub const DOT: Pixels = px(6.);
    pub const DOT_RADIUS: Pixels = px(2.);
}

pub mod icon {
    use gpui::{Pixels, px};
    pub const S: Pixels = px(14.);
    pub const M: Pixels = px(16.);
    pub const L: Pixels = px(32.);
}

pub const FONT_UI: &str = "Geist";
pub const FONT_MONO: &str = "JetBrains Mono";
/// One turn of a spinner.
pub const SPIN: Duration = Duration::from_millis(900);

const CAPTION: Pixels = px(11.);
const SMALL: Pixels = px(12.);
const BODY: Pixels = px(13.);
const HEADING: Pixels = px(15.);
const TITLE: Pixels = px(20.);

/// No ligatures: `===`, `->` and `+++` are drawn as the characters they are.
/// A reviewer must see what an agent wrote, in prose as much as in code.
pub(crate) fn plain_glyphs() -> FontFeatures {
    let off = ["calt", "liga", "clig", "dlig"].map(|tag| (tag.to_owned(), 0));
    FontFeatures(Arc::new(off.into()))
}

/// The five text sizes and the fixed-width face.
pub trait Type: Styled + Sized {
    fn caption(self) -> Self {
        self.text_size(CAPTION)
    }
    fn small(self) -> Self {
        self.text_size(SMALL)
    }
    fn body(self) -> Self {
        self.text_size(BODY)
    }
    fn heading(self) -> Self {
        self.text_size(HEADING)
            .font_weight(gpui::FontWeight::SEMIBOLD)
    }
    fn title(self) -> Self {
        self.text_size(TITLE)
            .font_weight(gpui::FontWeight::SEMIBOLD)
    }
    fn mono(self) -> Self {
        self.font_family(FONT_MONO).font_features(plain_glyphs())
    }
}

impl<T: Styled> Type for T {}

#[cfg(test)]
mod tests {
    use gpui::px;

    use super::layout::{self, Place, width_of};

    #[test]
    fn the_run_list_gives_way_only_in_a_narrow_window() {
        assert_eq!(width_of(Place::Runs, layout::WINDOW_WIDTH), Some(px(276.)));
        assert_eq!(width_of(Place::Runs, layout::MIN_WIDTH), Some(px(232.)));
        assert_eq!(width_of(Place::Runs, px(930.)), Some(px(260.)));
        assert_eq!(width_of(Place::Run, layout::WINDOW_WIDTH), None);
    }
}
