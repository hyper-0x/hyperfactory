use std::rc::Rc;

use gpui::{
    App, ClickEvent, Div, ElementId, Hsla, InteractiveElement, IntoElement, ParentElement,
    RenderOnce, SharedString, StatefulInteractiveElement as _, Styled, Window, div,
    prelude::FluentBuilder as _, transparent_black,
};
use gpui_base::h_flex;

use crate::{Icon, IconName, Spinner, theme, tokens, tokens::Type as _};

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum ButtonKind {
    /// The one action a screen is for.
    Primary,
    #[default]
    Plain,
    /// No edge until hovered.
    Quiet,
    Danger,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum ControlSize {
    Small,
    #[default]
    Medium,
    Large,
}

/// The focus ring of a button or a field: outside it with a gap, and taking no
/// room, so that nothing moves.
pub(crate) fn focus_ring(color: Hsla) -> Div {
    div()
        .absolute()
        .top(-tokens::ring::OUT)
        .bottom(-tokens::ring::OUT)
        .left(-tokens::ring::OUT)
        .right(-tokens::ring::OUT)
        .rounded(tokens::radius::L)
        .border_2()
        .border_color(color)
}

type Handler = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;

/// A button with words, an icon, or both. Without words it needs `name`.
#[derive(IntoElement)]
pub struct Button {
    id: ElementId,
    label: Option<SharedString>,
    name: Option<SharedString>,
    icon: Option<IconName>,
    kind: ButtonKind,
    size: ControlSize,
    busy: bool,
    disabled: bool,
    start: bool,
    chosen: bool,
    on_click: Option<Handler>,
}

impl Button {
    pub fn new(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Self {
        Self {
            id: id.into(),
            label: Some(label.into()),
            name: None,
            icon: None,
            kind: ButtonKind::default(),
            size: ControlSize::default(),
            busy: false,
            disabled: false,
            start: false,
            chosen: false,
            on_click: None,
        }
    }

    /// An icon alone. `name` is what a screen reader hears.
    pub fn icon_only(
        id: impl Into<ElementId>,
        icon: IconName,
        name: impl Into<SharedString>,
    ) -> Self {
        let mut button = Self::new(id, "");
        button.label = None;
        button.name = Some(name.into());
        button.icon = Some(icon);
        button.kind = ButtonKind::Quiet;
        button
    }

    /// What a screen reader hears, where that is more than the words.
    pub fn name(mut self, name: impl Into<SharedString>) -> Self {
        self.name = Some(name.into());
        self
    }

    pub fn icon(mut self, icon: IconName) -> Self {
        self.icon = Some(icon);
        self
    }

    pub fn kind(mut self, kind: ButtonKind) -> Self {
        self.kind = kind;
        self
    }

    pub fn size(mut self, size: ControlSize) -> Self {
        self.size = size;
        self
    }

    /// Marks where the person is.
    pub fn chosen(mut self, chosen: bool) -> Self {
        self.chosen = chosen;
        self
    }

    /// Its content at the left, for one that fills a column.
    pub fn start(mut self) -> Self {
        self.start = true;
        self
    }

    /// Shows a spinner and ignores clicks.
    pub fn busy(mut self, busy: bool) -> Self {
        self.busy = busy;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    pub fn on_click(
        mut self,
        handler: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_click = Some(Rc::new(handler));
        self
    }
}

impl RenderOnce for Button {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let focus = window
            .use_keyed_state(self.id.clone(), cx, |_, cx| cx.focus_handle())
            .read(cx)
            .clone();
        let off = self.disabled || self.busy;
        // The face, its words, its edge, and the face under the pointer and
        // pressed. A control that is not the main one shows where it is by its
        // edge.
        let none = transparent_black();
        let (fill, text, edge, hover, pressed) = match self.kind {
            ButtonKind::Primary => (
                c.accent,
                c.accent_foreground,
                c.accent,
                c.accent.opacity(0.85),
                c.accent.opacity(0.7),
            ),
            ButtonKind::Plain => (c.surface, c.foreground, c.input, c.raised, c.selected),
            ButtonKind::Quiet => (none, c.foreground, none, c.hover, c.selected),
            ButtonKind::Danger => (none, c.blocked, c.input, c.hover, c.selected),
        };
        let (fill, edge, hover) = if self.chosen {
            (c.selected, c.accent, c.selected)
        } else {
            (fill, edge, hover)
        };
        // The words of a button that decides can be read in any theme. A
        // danger button has no face of its own and stands on the decision bar.
        let (fill, text) = match self.kind {
            ButtonKind::Quiet => (fill, text),
            ButtonKind::Danger => (
                fill,
                theme::readable(text, theme::solid(c.raised), c.foreground),
            ),
            ButtonKind::Primary | ButtonKind::Plain => {
                let fill = theme::solid(fill);
                (fill, theme::readable(text, fill, c.foreground))
            }
        };
        let height = match self.size {
            ControlSize::Small => tokens::control::S,
            ControlSize::Medium => tokens::control::M,
            ControlSize::Large => tokens::control::L,
        };
        let group: SharedString = format!("button-{}", self.id).into();

        let face = h_flex()
            .id("face")
            .debug_selector(|| "button-face".into())
            // Its own width is the button's; in a wider button it fills it.
            .flex_auto()
            .h(height)
            .when(self.label.is_none(), |f| f.w(height))
            .when(self.label.is_some(), |f| f.px(tokens::space::M))
            .map(|f| {
                if self.start {
                    f.justify_start()
                } else {
                    f.justify_center()
                }
            })
            .gap(tokens::space::S)
            .rounded(tokens::radius::M)
            .border_1()
            .border_color(edge)
            .bg(fill)
            .when(!off, |f| {
                f.group_hover(group.clone(), move |s| s.bg(hover))
                    .group_active(group.clone(), move |s| s.bg(pressed))
            })
            .when(self.busy, |f| f.child(Spinner::new().color(text)))
            .when_some(self.icon.filter(|_| !self.busy), |f, icon| {
                f.child(Icon::new(icon).color(text))
            })
            .when_some(self.label, |f, label| f.child(label));

        let ringed = focus.is_focused(window) && window.last_input_was_keyboard();
        gpui_base::Button::new(self.id)
            .track_focus(&focus)
            .selected(self.chosen)
            .disabled(off)
            .when_some(self.name, |b, name| b.accessibility_label(name))
            .when_some(self.on_click, |b, handler| {
                b.on_click(move |event, window, cx| handler(event, window, cx))
            })
            .group(group)
            .flex()
            .flex_none()
            .relative()
            .text_color(text)
            .body()
            .font_weight(gpui::FontWeight::MEDIUM)
            .when(off, |b| b.opacity(0.5))
            .when(!off, |b| b.cursor_pointer())
            .child(face)
            .when(ringed, |b| b.child(focus_ring(c.ring)))
    }
}
