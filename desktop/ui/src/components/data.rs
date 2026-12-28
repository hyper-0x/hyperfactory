use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext as _, ElementId, Hsla, InteractiveElement as _, IntoElement,
    ParentElement, Pixels, RenderOnce, Role, SharedString, StatefulInteractiveElement as _, Styled,
    Window, div, prelude::FluentBuilder as _,
};
use gpui_base::{h_flex, v_flex};

use super::layout::Hint;
use crate::{Icon, IconName, Spinner, theme, tokens, tokens::Type as _, visible, visible_line};

/// A fact about something, read only: a tool, a branch, a number of checks.
#[derive(IntoElement)]
pub struct Chip {
    text: SharedString,
    one_line: bool,
}

impl Chip {
    pub fn new(text: impl Into<SharedString>) -> Self {
        Self {
            text: visible(&text.into()),
            one_line: false,
        }
    }

    /// For what another program named: line breaks written out, and cut with a
    /// mark where it is long.
    pub fn one_line(mut self) -> Self {
        self.text = visible_line(&self.text);
        self.one_line = true;
        self
    }
}

impl RenderOnce for Chip {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        div()
            .max_w_full()
            .px(tokens::space::S)
            .py(tokens::space::XXS)
            .rounded(tokens::radius::S)
            .bg(c.raised)
            .text_color(c.muted)
            .mono()
            .caption()
            .when(self.one_line, |chip| {
                chip.min_w_0().max_w(tokens::layout::CHIP_MAX).truncate()
            })
            .child(self.text)
    }
}

/// What stands for a task whose name is not a short name.
pub const UNNAMED_TASK: &str = "Paperclip task";

/// What a state means to the person looking.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Working,
    NeedsPerson,
    WaitingApproval,
    Done,
    Idle,
    Cancelled,
}

/// A state's colour, and its icon; work under way has a spinner for one.
pub(crate) fn state_look(status: Status, c: &theme::Colors) -> (Hsla, Option<IconName>) {
    match status {
        Status::Working => (c.working, None),
        Status::NeedsPerson => (c.blocked, Some(IconName::Alert)),
        Status::WaitingApproval => (c.waiting, Some(IconName::Clock)),
        Status::Done => (c.done, Some(IconName::Approve)),
        Status::Idle => (c.idle, Some(IconName::Clock)),
        Status::Cancelled => (c.idle, Some(IconName::Cancelled)),
    }
}

/// An icon with the state's word, in the state's colour: never colour alone.
/// Waiting for approval, and only that, is a filled pill.
#[derive(IntoElement)]
pub struct StatePill {
    status: Status,
    word: SharedString,
}

impl StatePill {
    pub fn new(status: Status, word: impl Into<SharedString>) -> Self {
        Self {
            status,
            word: word.into(),
        }
    }
}

impl RenderOnce for StatePill {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let (color, icon) = state_look(self.status, &c);
        let filled = self.status == Status::WaitingApproval;
        let ink = if filled { c.waiting_foreground } else { color };
        h_flex()
            .flex_none()
            .gap(tokens::space::XS)
            .h(tokens::row::LINE)
            .when(filled, |pill| {
                pill.px(tokens::space::S)
                    .rounded_full()
                    .bg(color)
                    .font_weight(gpui::FontWeight::SEMIBOLD)
            })
            .text_color(ink)
            .small()
            .child(match icon {
                Some(icon) => Icon::new(icon).small().color(ink).into_any_element(),
                None => Spinner::new().color(ink).into_any_element(),
            })
            .child(self.word)
    }
}

/// A block on a panel: a heading line with what it is about, and its content.
#[derive(IntoElement, Default)]
pub struct Block {
    title: Option<SharedString>,
    info: Option<SharedString>,
    end: Option<AnyElement>,
    flush: bool,
    children: Vec<AnyElement>,
}

impl Block {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn title(mut self, title: impl Into<SharedString>) -> Self {
        self.title = Some(title.into());
        self
    }

    /// Counts and names beside the title, in fixed-width type.
    pub fn info(mut self, info: impl Into<SharedString>) -> Self {
        self.info = Some(visible(&info.into()));
        self
    }

    /// At the far end of the heading: a state, a figure, a button.
    pub fn end(mut self, end: impl IntoElement) -> Self {
        self.end = Some(end.into_any_element());
        self
    }

    /// The content reaches the block's edges, as code does.
    pub fn flush(mut self) -> Self {
        self.flush = true;
        self
    }
}

impl ParentElement for Block {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.children.extend(elements);
    }
}

impl RenderOnce for Block {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let headed = self.title.is_some() || self.info.is_some() || self.end.is_some();
        let empty = self.children.is_empty();
        v_flex()
            .flex_none()
            .w_full()
            .rounded(tokens::radius::L)
            .border_1()
            .border_color(c.border)
            .bg(c.surface)
            .when(headed, |block| {
                block.child(
                    h_flex()
                        .flex_wrap()
                        .gap(tokens::space::S)
                        .min_h(tokens::row::HEAD)
                        .px(tokens::space::L)
                        .py(tokens::space::XS)
                        .children(self.title.map(|title| {
                            div()
                                .body()
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .child(title)
                        }))
                        .children(self.info.map(|info| {
                            div()
                                .min_w_0()
                                .mono()
                                .caption()
                                .text_color(c.dim)
                                .child(info)
                        }))
                        .children(self.end.map(|end| div().ml_auto().child(end))),
                )
            })
            .when(!empty, |block| {
                block.child(
                    v_flex()
                        .w_full()
                        .when(!self.flush, |body| {
                            body.gap(tokens::space::M)
                                .p(tokens::space::L)
                                .when(headed, |body| body.pt(tokens::space::XXS))
                        })
                        .children(self.children),
                )
            })
    }
}

type Press = Rc<dyn Fn(&mut Window, &mut App)>;

/// One line of a list: a title, a smaller line under it, something at the
/// end. The whole row is the button.
#[derive(IntoElement)]
pub struct ListRow {
    id: ElementId,
    title: SharedString,
    note: Option<SharedString>,
    under: Option<AnyElement>,
    start: Option<AnyElement>,
    end: Option<AnyElement>,
    said: Option<SharedString>,
    min_height: Option<Pixels>,
    selected: bool,
    on_click: Option<Press>,
}

impl RunRow {
    fn row_said(&self) -> ListRow {
        let mut row = ListRow::new(self.row.id.clone(), "");
        row.title = self.row.title.clone();
        row.said = Some(self.said());
        row.selected = self.row.selected;
        row.on_click = self.row.on_click.clone();
        row
    }
}

impl ListRow {
    pub fn new(id: impl Into<ElementId>, title: impl Into<SharedString>) -> Self {
        Self {
            id: id.into(),
            title: visible_line(&title.into()),
            note: None,
            under: None,
            start: None,
            end: None,
            said: None,
            min_height: None,
            selected: false,
            on_click: None,
        }
    }

    pub fn note(mut self, note: impl Into<SharedString>) -> Self {
        self.note = Some(visible(&note.into()));
        self
    }

    /// A mark before the title.
    pub fn start(mut self, start: impl IntoElement) -> Self {
        self.start = Some(start.into_any_element());
        self
    }

    pub fn end(mut self, end: impl IntoElement) -> Self {
        self.end = Some(end.into_any_element());
        self
    }

    pub fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }

    pub fn on_click(mut self, handler: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.on_click = Some(Rc::new(handler));
        self
    }
}

impl RenderOnce for ListRow {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let name = self.said.unwrap_or_else(|| self.title.clone());
        let group: SharedString = format!("row-{}", self.id).into();
        let edge = if self.selected {
            c.accent
        } else {
            gpui::transparent_black()
        };
        gpui_base::Button::new(self.id)
            .selected(self.selected)
            .accessibility_label(name)
            .when_some(self.on_click, |b, handler| {
                b.on_click(move |_, window, cx| handler(window, cx))
            })
            .group(group.clone())
            .flex()
            .flex_none()
            .w_full()
            // The ring, a gap, and then the row with its own edge.
            .p(tokens::ring::GAP)
            .rounded(tokens::radius::L)
            .border_2()
            .border_color(gpui::transparent_black())
            .cursor_pointer()
            .focus_visible(|s| s.border_color(c.ring))
            .child(
                h_flex()
                    .id("face")
                    .flex_1()
                    .min_w_0()
                    .justify_between()
                    .gap(tokens::space::M)
                    .px(tokens::space::M)
                    .py(tokens::space::S)
                    .when_some(self.min_height, |row, height| row.min_h(height))
                    .rounded(tokens::radius::M)
                    .border_1()
                    .border_color(edge)
                    .when(self.selected, |row| row.bg(c.selected))
                    .when(!self.selected, |row| {
                        row.group_hover(group.clone(), |s| s.bg(c.hover))
                    })
                    .group_active(group, |s| s.bg(c.selected))
                    .children(self.start)
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .items_start()
                            .gap(tokens::space::XXS)
                            .line_height(gpui::relative(1.4))
                            .child(div().w_full().truncate().body().child(self.title))
                            .when_some(self.note, |this, note| {
                                this.child(
                                    div()
                                        .w_full()
                                        .truncate()
                                        .small()
                                        .text_color(c.muted)
                                        .child(note),
                                )
                            })
                            .children(self.under),
                    )
                    .children(self.end),
            )
    }
}

/// A run in the list at the left: its title, where it stands and when.
#[derive(IntoElement)]
pub struct RunRow {
    row: ListRow,
    task: Option<SharedString>,
    status: Status,
    word: SharedString,
    time: SharedString,
}

impl RunRow {
    pub fn new(
        id: impl Into<ElementId>,
        title: impl Into<SharedString>,
        status: Status,
        word: impl Into<SharedString>,
        time: impl Into<SharedString>,
    ) -> Self {
        Self {
            row: ListRow::new(id, title),
            task: None,
            status,
            word: word.into(),
            time: time.into(),
        }
    }

    pub fn selected(mut self, selected: bool) -> Self {
        self.row = self.row.selected(selected);
        self
    }

    pub fn on_click(mut self, handler: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.row = self.row.on_click(handler);
        self
    }

    /// The short name of the Paperclip task the run was asked for in, or
    /// [`UNNAMED_TASK`].
    pub fn task(mut self, task: Option<&str>) -> Self {
        self.task = task.filter(|t| !t.is_empty()).map(visible_line);
        self
    }

    /// What a screen reader hears: all that is on the row. The task is named as
    /// one, so that no name of it is taken for a state.
    fn said(&self) -> SharedString {
        let task = self.task.as_ref();
        let task = task.map_or_else(String::new, |t| match t.as_ref() {
            UNNAMED_TASK => format!(", {t}"),
            _ => format!(", {UNNAMED_TASK} {t}"),
        });
        format!("{}, {}{task}, {}", self.row.title, self.word, self.time).into()
    }
}

impl RenderOnce for RunRow {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let mut row = self.row_said();
        row.min_height = Some(tokens::row::RUN);
        let task = self.task;
        let tasked = task.is_some();
        row.under = Some(
            h_flex()
                .w_full()
                .flex_wrap()
                // The state keeps its room. A task's name that does not fit
                // beside it goes to the next line, with the time.
                .when(!tasked, |line| line.justify_between())
                .gap(tokens::space::S)
                .child(
                    div()
                        .flex_none()
                        .debug_selector(|| "row-state".into())
                        .child(StatePill::new(self.status, self.word)),
                )
                .children(task.map(|task| {
                    h_flex()
                        .min_w_0()
                        .debug_selector(|| "row-task".into())
                        .child(Chip::new(task).one_line())
                }))
                .child(
                    div()
                        .flex_none()
                        .when(tasked, |time| time.ml_auto())
                        .mono()
                        .caption()
                        .text_color(c.dim)
                        .child(self.time),
                )
                .into_any_element(),
        );
        row
    }
}

/// The caption over a group of rows, with how many it holds.
#[derive(IntoElement)]
pub struct GroupHeading {
    text: SharedString,
}

impl GroupHeading {
    pub fn new(name: impl Into<SharedString>, count: usize) -> Self {
        Self {
            text: format!("{} {count}", name.into()).into(),
        }
    }
}

impl RenderOnce for GroupHeading {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        div()
            .id(self.text.clone())
            .role(Role::Heading)
            .aria_label(self.text.clone())
            .flex_none()
            .px(tokens::space::M)
            .pt(tokens::space::M)
            .pb(tokens::space::XS)
            .mono()
            .caption()
            .text_color(theme::colors(cx).dim)
            .child(self.text)
    }
}

/// One event: its time, and what happened, on a line that joins the events.
#[derive(IntoElement)]
pub struct TimelineLine {
    time: SharedString,
    text: SharedString,
    first: bool,
    last: bool,
}

impl TimelineLine {
    pub fn new(time: impl Into<SharedString>, text: impl Into<SharedString>) -> Self {
        Self {
            time: visible_line(&time.into()),
            text: visible(&text.into()),
            first: false,
            last: false,
        }
    }

    /// No line reaches it from above.
    pub fn first(mut self, first: bool) -> Self {
        self.first = first;
        self
    }

    /// No line leaves it below.
    pub fn last(mut self, last: bool) -> Self {
        self.last = last;
        self
    }
}

impl RenderOnce for TimelineLine {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let joint = |drawn: bool| div().w_px().when(drawn, |line| line.bg(c.border));
        div()
            .flex()
            .flex_none()
            .w_full()
            .min_h(tokens::row::LINE)
            .gap(tokens::space::S)
            .line_height(tokens::row::LINE)
            .child(
                div()
                    .flex_none()
                    .w(tokens::layout::TIME)
                    .mono()
                    .caption()
                    .text_color(c.dim)
                    .child(self.time),
            )
            .child(
                v_flex()
                    .flex_none()
                    .items_center()
                    .w(tokens::mark::DOT)
                    .child(joint(!self.first).h((tokens::row::LINE - tokens::mark::DOT) / 2.))
                    .child(
                        div()
                            .flex_none()
                            .size(tokens::mark::DOT)
                            .rounded(tokens::mark::DOT_RADIUS)
                            .bg(c.input),
                    )
                    .child(joint(!self.last).flex_1()),
            )
            .child(div().flex_1().min_w_0().body().child(self.text))
    }
}

/// The stages of a run as small marks, always beside the state's word. Each
/// says its stage and how it stands, on hover and to a screen reader.
#[derive(IntoElement)]
pub struct StageTrack {
    id: ElementId,
    stages: Vec<(Status, SharedString)>,
}

impl StageTrack {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self {
            id: id.into(),
            stages: Vec::new(),
        }
    }

    pub fn stage(
        mut self,
        name: impl Into<SharedString>,
        status: Status,
        word: impl Into<SharedString>,
    ) -> Self {
        let said = format!("{}: {}", name.into(), word.into());
        self.stages.push((status, visible_line(&said)));
        self
    }
}

impl RenderOnce for StageTrack {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let all: Vec<&str> = self.stages.iter().map(|(_, said)| said.as_ref()).collect();
        let all: SharedString = all.join(", ").into();
        h_flex()
            .id(self.id)
            .role(Role::Group)
            .aria_label(all)
            .flex_none()
            .gap(tokens::space::XS)
            .children(
                self.stages
                    .into_iter()
                    .enumerate()
                    .map(|(i, (status, said))| {
                        let (color, _) = state_look(status, &c);
                        let hint = said.clone();
                        let mark = div()
                            .id(i)
                            .role(Role::Image)
                            .aria_label(said)
                            .tooltip(move |_, cx| cx.new(|_| Hint(hint.clone())).into())
                            .flex()
                            .flex_none()
                            .items_center()
                            .justify_center()
                            .size(tokens::mark::SIZE)
                            .rounded(tokens::mark::RADIUS)
                            .border_1()
                            .border_color(color);
                        // The shapes differ too: filled, a dot, a thick edge, empty.
                        match status {
                            Status::Done | Status::WaitingApproval => mark.bg(color),
                            Status::Working => mark.child(
                                div()
                                    .size(tokens::mark::DOT)
                                    .rounded(tokens::mark::DOT_RADIUS)
                                    .bg(color),
                            ),
                            Status::NeedsPerson => mark.border_2(),
                            Status::Idle | Status::Cancelled => mark.border_color(c.input),
                        }
                    }),
            )
    }
}

/// A name and its value on one line; the value wraps.
#[derive(IntoElement)]
pub struct KeyValue {
    key: SharedString,
    value: SharedString,
    mono: bool,
    on: Option<gpui::Hsla>,
}

impl KeyValue {
    pub fn new(key: impl Into<SharedString>, value: impl Into<SharedString>) -> Self {
        Self {
            key: key.into(),
            value: visible(&value.into()),
            mono: false,
            on: None,
        }
    }

    /// For commits, paths and other things compared character by character.
    pub fn mono(mut self) -> Self {
        self.mono = true;
        self
    }

    /// The ground it stands on, where the label must be read in any theme.
    pub fn on(mut self, ground: gpui::Hsla) -> Self {
        self.on = Some(ground);
        self
    }
}

impl RenderOnce for KeyValue {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = theme::colors(cx);
        let label = self.on.map_or(c.muted, |ground| {
            theme::readable(c.muted, theme::solid(ground), c.foreground)
        });
        h_flex()
            .w_full()
            .items_start()
            .gap(tokens::space::M)
            .body()
            .child(
                div()
                    .flex_none()
                    .w(tokens::layout::LABEL)
                    .text_color(label)
                    .child(self.key),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .when(self.mono, |d| d.mono().small())
                    .child(self.value),
            )
    }
}

/// Said beside text that reads differently from how it is stored.
#[derive(IntoElement)]
pub struct RightToLeftTag;

impl RenderOnce for RightToLeftTag {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        div()
            .flex_none()
            .px(tokens::space::XS)
            .rounded(tokens::radius::S)
            .bg(theme::colors(cx).blocked.opacity(0.35))
            .caption()
            .child("right-to-left")
    }
}

#[cfg(test)]
mod tests {
    use super::{Chip, KeyValue, ListRow, RunRow, Status, TimelineLine};

    /// A title or a description can come from another program.
    #[test]
    fn rows_and_values_write_out_hidden_characters() {
        let row = ListRow::new("r", "a\u{202E}b\nc");
        assert_eq!(row.title.as_ref(), "a\\u{202E}b\\u{000A}c");
        let value = KeyValue::new("Request", "a\u{202E}b\nc");
        assert_eq!(value.value.as_ref(), "a\\u{202E}b\nc");
        let run = RunRow::new("r", "a\u{202E}b", Status::Working, "Building", "21:40");
        assert_eq!(run.said().as_ref(), "a\\u{202E}b, Building, 21:40");
        let event = TimelineLine::new("21:40", "a\u{202E}b");
        assert_eq!(event.text.as_ref(), "a\\u{202E}b");
    }
    /// A task's short name is another program's word.
    #[test]
    fn a_task_s_name_is_one_line_and_said_to_be_a_task() {
        let chip = Chip::new("H\n\tY\u{202E}P").one_line();
        assert_eq!(chip.text.as_ref(), "H\\u{000A}\\u{0009}Y\\u{202E}P");
        let run = RunRow::new("r", "t", Status::Working, "Building", "21:40");
        let run = run.task(Some("Published\n"));
        assert_eq!(
            run.said().as_ref(),
            "t, Building, Paperclip task Published\\u{000A}, 21:40"
        );
        let unnamed =
            RunRow::new("r", "t", Status::Idle, "Queued", "21:40").task(Some(super::UNNAMED_TASK));
        assert_eq!(unnamed.said().as_ref(), "t, Queued, Paperclip task, 21:40");
        let none = RunRow::new("r", "t", Status::Idle, "Queued", "21:40").task(Some(""));
        assert!(none.task.is_none());
    }
}
