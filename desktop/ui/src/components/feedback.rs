use std::rc::Rc;

use gpui::{
    Animation, AnimationExt as _, AnyElement, App, ElementId, FocusHandle, Hsla,
    InteractiveElement as _, IntoElement, KeyDownEvent, ParentElement, RenderOnce, Role,
    ScrollHandle, SharedString, StatefulInteractiveElement as _, Styled, Transformation, Window,
    div, percentage, prelude::FluentBuilder as _, px, svg,
};
use gpui_base::{
    DialogBackdrop, DialogPopup, DialogTitle, Scrollbar, ScrollbarMode, h_flex, v_flex,
};

use super::data::state_look;
use crate::{Button, Icon, IconName, Status, theme, tokens, tokens::Type as _};

/// The key context that makes Escape close a dialog.
pub(crate) const DIALOG: &str = "FactoryDialog";

/// Turns while something is under way; still when the system asks for less
/// motion.
#[derive(IntoElement, Default)]
pub struct Spinner {
    color: Option<Hsla>,
}

impl Spinner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn color(mut self, color: Hsla) -> Self {
        self.color = Some(color);
        self
    }
}

impl RenderOnce for Spinner {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let icon = svg()
            .path(IconName::Spinner.path())
            .flex_none()
            .size(tokens::icon::S)
            .text_color(self.color.unwrap_or(theme::colors(cx).muted));
        if cx.reduce_motion() {
            return icon.into_any_element();
        }
        icon.with_animation(
            "spin",
            Animation::new(tokens::SPIN).repeat(),
            |icon, turn| icon.with_transformation(Transformation::rotate(percentage(turn))),
        )
        .into_any_element()
    }
}

/// What a screen shows when there is nothing to list.
#[derive(IntoElement)]
pub struct EmptyState {
    icon: IconName,
    title: SharedString,
    note: SharedString,
    action: Option<AnyElement>,
}

impl EmptyState {
    pub fn new(
        icon: IconName,
        title: impl Into<SharedString>,
        note: impl Into<SharedString>,
    ) -> Self {
        Self {
            icon,
            title: title.into(),
            note: note.into(),
            action: None,
        }
    }

    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.action = Some(action.into_any_element());
        self
    }
}

impl RenderOnce for EmptyState {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(tokens::space::S)
            .p(tokens::space::XXL)
            .child(Icon::new(self.icon).large().color(c.muted))
            .child(div().heading().child(self.title))
            .child(div().body().text_color(c.muted).child(self.note))
            .when_some(self.action, |this, action| {
                this.child(div().pt(tokens::space::S).child(action))
            })
    }
}

/// Something went wrong: what, and if possible what to press.
#[derive(IntoElement)]
pub struct ErrorNote {
    text: SharedString,
    action: Option<AnyElement>,
}

impl ErrorNote {
    pub fn new(text: impl Into<SharedString>) -> Self {
        Self {
            text: crate::visible(&text.into()),
            action: None,
        }
    }

    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.action = Some(action.into_any_element());
        self
    }
}

impl RenderOnce for ErrorNote {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let ground = theme::solid(c.surface);
        h_flex()
            .flex_none()
            .w_full()
            .gap(tokens::space::M)
            .p(tokens::space::M)
            .rounded(tokens::radius::L)
            .border_1()
            .border_color(c.blocked)
            .bg(ground)
            .body()
            .text_color(theme::readable(c.foreground, ground, c.foreground))
            .child(Icon::new(IconName::Alert).color(theme::readable(
                c.blocked,
                ground,
                c.foreground,
            )))
            .child(div().flex_1().min_w_0().child(self.text))
            .children(self.action)
    }
}

/// The keys that scroll a box from anything focused inside it. A field or a
/// list in there takes them first.
fn scroll_keys(box_: ScrollHandle) -> impl Fn(&KeyDownEvent, &mut Window, &mut App) + 'static {
    move |event, window, _| {
        let page = box_.bounds().size.height;
        let by = match event.keystroke.key.as_str() {
            "up" => -tokens::space::XXL,
            "down" => tokens::space::XXL,
            "pageup" => -page,
            "pagedown" => page,
            "home" => -box_.max_offset().y,
            "end" => box_.max_offset().y,
            _ => return,
        };
        let mut offset = box_.offset();
        offset.y = (offset.y - by).min(px(0.)).max(-box_.max_offset().y);
        box_.set_offset(offset);
        window.refresh();
    }
}

/// Up to this many letters of good news, the buttons may stand beside it.
const BESIDE: usize = 120;

/// The one place a run stops for a person: the question, the exact commit and
/// every fact there is to know before deciding. It draws all of them, each in
/// words with an icon, and shortens none. Where they do not fit, the facts and
/// the buttons scroll as one, the buttons after the last fact, so that whoever
/// goes to them passes every fact.
///
/// Put it straight into the panel's column, so that it can give way.
#[derive(IntoElement)]
pub struct DecisionBar {
    question: SharedString,
    commit: Option<SharedString>,
    /// Without a status a fact is a hint: to be known, but nothing failed.
    facts: Vec<(Option<Status>, SharedString)>,
    actions: Vec<AnyElement>,
    stopped: bool,
    of: SharedString,
}

impl DecisionBar {
    pub fn new(question: impl Into<SharedString>) -> Self {
        Self {
            question: crate::visible(&question.into()),
            commit: None,
            facts: Vec::new(),
            actions: Vec::new(),
            stopped: false,
            of: SharedString::default(),
        }
    }

    /// What the decision is about, such as a run and its attempt.
    pub fn of(mut self, of: impl Into<SharedString>) -> Self {
        self.of = of.into();
        self
    }

    /// Everything the bar says, in one: where it was scrolled to belongs to
    /// this and to nothing else.
    fn said(&self) -> String {
        let facts: Vec<&str> = self.facts.iter().map(|(_, t)| t.as_ref()).collect();
        let commit = self.commit.as_deref().unwrap_or_default();
        format!("{}\n{commit}\n{}", self.of, facts.join("\n"))
    }

    /// The run has stopped and needs a person: the edge says so, and is never
    /// the colour of a decision that waits.
    pub fn stopped(mut self) -> Self {
        self.stopped = true;
        self
    }

    pub fn commit(mut self, commit: impl Into<SharedString>) -> Self {
        self.commit = Some(crate::visible_line(&commit.into()));
        self
    }

    /// What was found: `status` gives the icon and colour, `text` has to say
    /// it in words.
    pub fn fact(mut self, status: Status, text: impl Into<SharedString>) -> Self {
        self.facts
            .push((Some(status), crate::visible(&text.into())));
        self
    }

    /// Something to know before deciding that is no failure: a warning in the
    /// text's own colour.
    pub fn hint(mut self, text: impl Into<SharedString>) -> Self {
        self.facts.push((None, crate::visible(&text.into())));
        self
    }

    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.actions.push(action.into_any_element());
        self
    }

    /// Whether the buttons may stand beside the facts: only where all is well
    /// and short, so that nothing is left to be passed on the way to them.
    fn beside(&self) -> bool {
        self.facts.iter().all(|(s, _)| *s == Some(Status::Done))
            && self.facts.iter().map(|(_, t)| t.len()).sum::<usize>() <= BESIDE
    }
}

impl RenderOnce for DecisionBar {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        // A bar that says anything new starts at its top again, so that
        // nobody finds themself past a fact they have not passed.
        let scroll = window
            .use_keyed_state(SharedString::from(self.said()), cx, |_, _| {
                ScrollHandle::new()
            })
            .read(cx)
            .clone();
        let beside = self.beside();
        let ground = theme::solid(c.raised);
        let ink = move |color| theme::readable(color, ground, c.foreground);
        let facts = self
            .facts
            .into_iter()
            .enumerate()
            .map(|(i, (status, text))| {
                let (color, icon) = match status {
                    Some(status) => state_look(status, &c),
                    None => (c.foreground, Some(IconName::Alert)),
                };
                let color = ink(color);
                div()
                    .id(i)
                    .role(Role::ListItem)
                    .aria_label(text.clone())
                    .debug_selector(move || format!("decision-fact-{i}"))
                    .flex()
                    .flex_none()
                    .items_start()
                    .max_w_full()
                    .gap(tokens::space::XS)
                    .text_color(color)
                    .child(match icon {
                        Some(icon) => Icon::new(icon).small().color(color).into_any_element(),
                        None => Spinner::new().color(color).into_any_element(),
                    })
                    .child(div().min_w_0().child(text))
            });
        let facts = div()
            .flex()
            .flex_wrap()
            .min_w_0()
            .gap_x(tokens::space::L)
            .gap_y(tokens::space::XS)
            .small()
            .children(facts);
        let actions = h_flex()
            .flex_none()
            .justify_end()
            .gap(tokens::space::S)
            .children(self.actions);
        let content = div()
            .id("decision-scroll")
            .debug_selector(|| "decision-scroll".into())
            .flex()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&scroll)
            // Room for the focus ring, and beside it for the scrollbar.
            .p(tokens::space::XS)
            .pr(tokens::space::M)
            .gap(tokens::space::M);
        let content = if beside {
            // Buttons that would squeeze the facts go under them.
            content
                .flex_row()
                .flex_wrap()
                .items_center()
                .child(facts.flex_grow(1.).flex_basis(tokens::layout::HEADER_TITLE))
                .child(actions.ml_auto())
        } else {
            content.flex_col().child(facts.flex_none()).child(actions)
        };
        v_flex()
            .id("decision")
            .role(Role::Group)
            .aria_label(self.question.clone())
            .debug_selector(|| "decision".into())
            .on_key_down(scroll_keys(scroll.clone()))
            .w_full()
            // Good news alone is as tall as it is.
            .when(!beside, |bar| bar.min_h(tokens::layout::BAR_MIN))
            .max_h(window.viewport_size().height * tokens::layout::BAR_SHARE)
            .gap(tokens::space::XXS)
            .py(tokens::space::S)
            .px(tokens::space::M)
            .rounded(tokens::radius::L)
            .border_1()
            .border_color(if self.stopped { c.blocked } else { c.waiting })
            .bg(ground)
            .text_color(ink(c.foreground))
            .child(
                div()
                    .flex_none()
                    .px(tokens::space::XS)
                    .body()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(self.question),
            )
            .children(self.commit.map(|commit| {
                div()
                    .flex_none()
                    .px(tokens::space::XS)
                    .mono()
                    .small()
                    .text_color(ink(c.muted))
                    .child(commit)
            }))
            .child(
                v_flex()
                    .relative()
                    .min_h_0()
                    .child(content)
                    .child(Scrollbar::vertical(&scroll).mode(ScrollbarMode::Always)),
            )
    }
}

type Close = Rc<dyn Fn(&mut Window, &mut App)>;

/// A box over a dimmed window. Escape, the close button and a click outside
/// all call `on_close`; Enter presses whatever button has focus.
#[derive(IntoElement)]
pub struct Dialog {
    id: ElementId,
    title: SharedString,
    open: bool,
    body: Vec<AnyElement>,
    actions: Vec<AnyElement>,
    first_focus: Option<FocusHandle>,
    on_close: Close,
}

impl Dialog {
    pub fn new(
        id: impl Into<ElementId>,
        title: impl Into<SharedString>,
        open: bool,
        on_close: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            open,
            body: Vec::new(),
            actions: Vec::new(),
            first_focus: None,
            on_close: Rc::new(on_close),
        }
    }

    /// What has the keyboard when the dialog opens; the dialog itself if unset.
    pub fn first_focus(mut self, handle: FocusHandle) -> Self {
        self.first_focus = Some(handle);
        self
    }

    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.actions.push(action.into_any_element());
        self
    }
}

impl ParentElement for Dialog {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.body.extend(elements);
    }
}

impl RenderOnce for Dialog {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let state = window.use_keyed_state(self.id.clone(), cx, |_, cx| (cx.focus_handle(), false));
        let (focus, was_open) = state.read(cx).clone();
        // Keys are bound inside the box, so the focus starts inside it.
        let inner = window
            .use_keyed_state((self.id.clone(), "inner"), cx, |_, cx| cx.focus_handle())
            .read(cx)
            .clone();
        if was_open != self.open {
            state.update(cx, |state, _| state.1 = self.open);
            if self.open {
                let first = self.first_focus.unwrap_or_else(|| inner.clone());
                window.defer(cx, move |window, cx| first.focus(window, cx));
            }
        }

        let scroll = window
            .use_keyed_state((self.id.clone(), "scroll"), cx, |_, _| ScrollHandle::new())
            .read(cx)
            .clone();
        let keys = scroll.clone();
        let close = self.on_close.clone();
        let ground = theme::solid(c.popover);
        gpui_base::Dialog::new(cx)
            .open(self.open)
            .focus_handle(focus)
            // Its built-in keys would take Enter away from the focused button.
            .close_on_escape(false)
            .on_open_change(move |open, _, window, cx| {
                if !open {
                    close(window, cx);
                }
            })
            .backdrop(
                DialogBackdrop::new()
                    .absolute()
                    .inset_0()
                    .bg(gpui::black().opacity(0.55)),
            )
            .popup(
                DialogPopup::new().child(
                    v_flex()
                        .id(self.id)
                        .key_context(DIALOG)
                        .track_focus(&inner)
                        .on_key_down(scroll_keys(keys))
                        .occlude()
                        .w(tokens::layout::DIALOG)
                        .gap(tokens::space::L)
                        .p(tokens::space::XL)
                        .rounded(tokens::radius::XL)
                        .border_1()
                        .border_color(c.border)
                        .bg(ground)
                        .text_color(theme::readable(c.foreground, ground, c.foreground))
                        .shadow_lg()
                        .child(
                            h_flex()
                                .justify_between()
                                .gap(tokens::space::M)
                                .child(DialogTitle::new().heading().child(self.title))
                                .child(
                                    Button::icon_only("dialog-x", IconName::Close, "Close")
                                        .on_click({
                                            let close = self.on_close.clone();
                                            move |_, window, cx| close(window, cx)
                                        }),
                                ),
                        )
                        // What does not fit a small window scrolls; the
                        // question and its answers stay.
                        .child(
                            div()
                                .relative()
                                .child(
                                    v_flex()
                                        .id("dialog-body")
                                        .debug_selector(|| "dialog-body".into())
                                        .max_h(
                                            window.viewport_size().height
                                                - tokens::layout::DIALOG_FRAME,
                                        )
                                        .overflow_y_scroll()
                                        .track_scroll(&scroll)
                                        .pr(tokens::space::L)
                                        .gap(tokens::space::L)
                                        .children(self.body),
                                )
                                .child(Scrollbar::vertical(&scroll).mode(ScrollbarMode::Always)),
                        )
                        .when(!self.actions.is_empty(), |this| {
                            this.child(
                                h_flex()
                                    .justify_end()
                                    .gap(tokens::space::S)
                                    .children(self.actions),
                            )
                        }),
                ),
            )
    }
}
