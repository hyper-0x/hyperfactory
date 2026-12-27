use std::rc::Rc;

use gpui::{
    AnyElement, App, ElementId, Entity, FocusHandle, Focusable as _, InteractiveElement as _,
    IntoElement, MouseButton, ParentElement, RenderOnce, SharedString,
    StatefulInteractiveElement as _, Styled, Window, div, prelude::FluentBuilder as _,
};
use gpui_base::{
    InputBase, SwitchThumb, SwitchTrack, h_flex,
    input::{Enter, IndentInline, Input, InputState, OutdentInline, Textarea, TextareaState},
    v_flex,
};

use super::button::focus_ring;
use crate::{theme, tokens, tokens::Type as _};

/// A label over a field. The edge turns to the ring colour while typing.
fn labelled(label: SharedString, field: impl IntoElement) -> impl IntoElement {
    v_flex()
        .flex_none()
        .w_full()
        .gap(tokens::space::XS)
        .child(
            div()
                .small()
                .font_weight(gpui::FontWeight::MEDIUM)
                .child(label),
        )
        .child(field)
}

/// The focus ring round a field, outside it, so that the field keeps its
/// place.
fn ringed(focused: bool, field: impl IntoElement, cx: &App) -> impl IntoElement {
    div()
        .relative()
        .flex()
        .flex_col()
        .child(field)
        .when(focused, |wrap| {
            wrap.child(focus_ring(theme::colors(cx).ring))
        })
}

fn frame(id: ElementId, focused: bool, cx: &App) -> InputBase {
    let c = theme::colors(cx);
    InputBase::new(id)
        .w_full()
        .px(tokens::space::S)
        .rounded(tokens::radius::M)
        .border_1()
        .border_color(if focused { c.ring } else { c.input })
        .bg(c.surface)
        .text_color(c.foreground)
        .body()
}

/// One line of text.
#[derive(IntoElement)]
pub struct TextInput {
    label: SharedString,
    state: Entity<InputState>,
}

impl TextInput {
    pub fn new(label: impl Into<SharedString>, state: &Entity<InputState>) -> Self {
        Self {
            label: label.into(),
            state: state.clone(),
        }
    }
}

impl RenderOnce for TextInput {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let focused = self.state.read(cx).focus_handle(cx).is_focused(window);
        let state = self.state.clone();
        let field = frame(("input", self.state.entity_id()).into(), focused, cx)
            .h(tokens::control::L)
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                state.update(cx, |state, cx| state.focus(window, cx))
            })
            .child(Input::new(&self.state));
        labelled(self.label, ringed(focused, field, cx))
    }
}

/// Several lines of text.
#[derive(IntoElement)]
pub struct TextArea {
    label: SharedString,
    state: Entity<TextareaState>,
    large: bool,
    on_submit: Option<Submit>,
}

impl TextArea {
    pub fn new(label: impl Into<SharedString>, state: &Entity<TextareaState>) -> Self {
        Self {
            label: label.into(),
            state: state.clone(),
            large: false,
            on_submit: None,
        }
    }

    /// The box a request is typed in: higher, rounded as a panel is, and
    /// without its label, as the question above it says the same.
    pub fn large(mut self) -> Self {
        self.large = true;
        self
    }

    /// Cmd+Enter calls this. Enter alone makes a new line.
    pub fn on_submit(mut self, submit: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.on_submit = Some(Rc::new(submit));
        self
    }
}

impl RenderOnce for TextArea {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let focused = self.state.read(cx).focus_handle(cx).is_focused(window);
        let state = self.state.clone();
        let field = frame(("textarea", self.state.entity_id()).into(), focused, cx)
            .h(tokens::layout::TEXT_AREA)
            .when(self.large, |f| {
                f.h(tokens::layout::REQUEST).rounded(tokens::radius::XL)
            })
            .when_some(self.on_submit, |f, submit| {
                f.capture_action(move |enter: &Enter, window, cx| {
                    if enter.secondary {
                        cx.stop_propagation();
                        submit(window, cx);
                    }
                })
            })
            .py(tokens::space::S)
            .overflow_hidden()
            // Tab goes on to the next control, as everywhere else: these
            // are sentences and lists, not code to indent.
            .capture_action(|_: &IndentInline, window, cx| {
                cx.stop_propagation();
                window.focus_next(cx);
            })
            .capture_action(|_: &OutdentInline, window, cx| {
                cx.stop_propagation();
                window.focus_prev(cx);
            })
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                state.update(cx, |state, cx| state.focus(window, cx))
            })
            .child(div().size_full().child(Textarea::new(&self.state)));
        let field = ringed(focused, field, cx);
        if self.large {
            field.into_any_element()
        } else {
            labelled(self.label, field).into_any_element()
        }
    }
}

type Submit = Rc<dyn Fn(&mut Window, &mut App)>;
type Toggle = Rc<dyn Fn(bool, &mut Window, &mut App)>;
type Select = Rc<dyn Fn(usize, &mut Window, &mut App)>;

/// An on/off choice with its label.
#[derive(IntoElement)]
pub struct Switch {
    id: ElementId,
    label: SharedString,
    on: bool,
    on_change: Toggle,
}

impl Switch {
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        on: bool,
        on_change: impl Fn(bool, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            on,
            on_change: Rc::new(on_change),
        }
    }
}

impl RenderOnce for Switch {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let (on, on_change) = (self.on, self.on_change);
        let track_id: ElementId = (self.id.clone(), "track").into();
        h_flex()
            .gap(tokens::space::S)
            .body()
            .child(
                gpui_base::Switch::new(self.id)
                    .checked(on)
                    .accessibility_label(self.label.clone())
                    .flex_none()
                    .p(tokens::ring::GAP)
                    .rounded_full()
                    .border_2()
                    .border_color(gpui::transparent_black())
                    .cursor_pointer()
                    .hover(|s| s.bg(c.hover))
                    .focus_visible(|s| s.border_color(c.ring))
                    .on_change(move |next, _, window, cx| on_change(next, window, cx))
                    .child(
                        SwitchTrack::new(track_id)
                            .checked(on)
                            .flex()
                            .items_center()
                            .w(tokens::control::L)
                            .h(tokens::icon::M + tokens::space::XS)
                            .px(tokens::space::XXS)
                            .rounded_full()
                            .bg(if on { c.accent } else { c.input })
                            .when(on, |s| s.justify_end())
                            .child(
                                SwitchThumb::new(on)
                                    .size(tokens::icon::M)
                                    .rounded_full()
                                    .bg(if on { c.accent_foreground } else { c.surface }),
                            ),
                    ),
            )
            .child(self.label)
    }
}

/// A row of views of one thing.
#[derive(IntoElement)]
pub struct Tabs {
    id: ElementId,
    labels: Vec<SharedString>,
    counts: Vec<Option<usize>>,
    end: Option<AnyElement>,
    selected: usize,
    on_select: Select,
}

impl Tabs {
    pub fn new(
        id: impl Into<ElementId>,
        labels: impl IntoIterator<Item = impl Into<SharedString>>,
        selected: usize,
        on_select: impl Fn(usize, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            labels: labels.into_iter().map(Into::into).collect(),
            counts: Vec::new(),
            end: None,
            selected,
            on_select: Rc::new(on_select),
        }
    }

    /// At the right of the tabs: an id. Where the row has no room for it, it
    /// is the first thing left out.
    pub fn end(mut self, end: impl IntoElement) -> Self {
        self.end = Some(end.into_any_element());
        self
    }

    /// How many things each view holds, in the order of the labels.
    pub fn counts(mut self, counts: impl IntoIterator<Item = Option<usize>>) -> Self {
        self.counts = counts.into_iter().collect();
        self
    }
}

impl RenderOnce for Tabs {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let (selected, on_select, counts) = (self.selected, self.on_select, self.counts);
        let of = self.labels.len();
        // The kit's tab takes no focus of its own; these are kept, so that
        // left and right can move it.
        let handles: Vec<FocusHandle> = (0..of)
            .map(|i| {
                window
                    .use_keyed_state((self.id.clone(), i.to_string()), cx, |_, cx| {
                        cx.focus_handle().tab_stop(true)
                    })
                    .read(cx)
                    .clone()
            })
            .collect();
        let (keys, choose) = (handles.clone(), on_select.clone());
        let end = self.end;
        // The ring and its gap round a tab.
        let height = tokens::row::TAB + (tokens::ring::GAP + tokens::ring::WIDTH) * 2.;
        let tabs = gpui_base::Tabs::new(self.id)
            .flex()
            .flex_none()
            .gap(tokens::space::XXS)
            .children(self.labels.into_iter().enumerate().map(move |(i, label)| {
                let on_select = on_select.clone();
                let current = i == selected;
                let count = counts.get(i).copied().flatten();
                let said = match count {
                    Some(count) => format!("{label}, {count}").into(),
                    None => label.clone(),
                };
                let group: SharedString = format!("tab-{i}").into();
                // A box round the chosen tab and heavier words, not only a colour.
                let edge = if current {
                    c.accent
                } else {
                    gpui::transparent_black()
                };
                gpui_base::Tab::new(i)
                    .selected(current)
                    .accessibility_label(said)
                    .set_position(i + 1, of)
                    .track_focus(&handles[i])
                    .on_click(move |_, window, cx| on_select(i, window, cx))
                    .group(group.clone())
                    .flex()
                    .p(tokens::ring::GAP)
                    .rounded(tokens::radius::L)
                    .border_2()
                    .border_color(gpui::transparent_black())
                    .cursor_pointer()
                    .focus_visible(|s| s.border_color(c.ring))
                    .child(
                        h_flex()
                            .id("face")
                            .gap(tokens::space::S)
                            .h(tokens::row::TAB)
                            .px(tokens::space::M)
                            .rounded(tokens::radius::M)
                            .border_1()
                            .border_color(edge)
                            .body()
                            .text_color(if current { c.foreground } else { c.muted })
                            .when(current, |tab| {
                                tab.bg(c.selected).font_weight(gpui::FontWeight::SEMIBOLD)
                            })
                            .when(!current, |tab| {
                                tab.group_hover(group.clone(), |s| s.bg(c.hover))
                            })
                            .group_active(group, |s| s.bg(c.selected))
                            .child(label)
                            .children(
                                count.map(|count| div().mono().caption().child(count.to_string())),
                            ),
                    )
            }));
        // What does not fit beside the tabs wraps under them, out of sight.
        div()
            .flex()
            .flex_none()
            .flex_wrap()
            .w_full()
            .h(height)
            .overflow_hidden()
            .on_key_down(move |event, window, cx| {
                let step = match event.keystroke.key.as_str() {
                    "left" => of - 1,
                    "right" => 1,
                    _ => return,
                };
                if let Some(at) = keys.iter().position(|tab| tab.is_focused(window)) {
                    let next = (at + step) % of;
                    keys[next].focus(window, cx);
                    choose(next, window, cx);
                }
                cx.stop_propagation();
            })
            .child(tabs)
            .children(end.map(|end| {
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .h(height)
                    .ml_auto()
                    .pl(tokens::space::M)
                    .child(end)
            }))
    }
}
