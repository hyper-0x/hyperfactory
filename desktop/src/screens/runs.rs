//! The run list at the left, and the request screen.

use factory_ui::{
    Button, ButtonKind, Chip, ControlSize, ErrorNote, GroupHeading, IconName, ListRow, PanelHead,
    RunRow, ScrollArea, Spinner, StageTrack, StatePill, Status, TextArea, brand, h_flex, theme,
    tokens::{self, Type as _},
    v_flex, visible_line,
};
use gpui::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, div, prelude::FluentBuilder as _, svg,
};

use super::{failed, loading, on, page};
use crate::{
    app::{App, Link, Screen},
    model,
};

/// The last part of a path, for the head of the list.
fn folder_name(path: &str) -> SharedString {
    let name = std::path::Path::new(path).file_name();
    name.map_or(path.to_owned(), |n| n.to_string_lossy().into_owned())
        .into()
}

impl App {
    /// The column at the left: the project, a new request, the runs in their
    /// groups, and the other screens.
    pub(super) fn run_list(&self, cx: &mut Context<Self>) -> AnyElement {
        let c = theme::colors(cx);
        let me = cx.entity();
        // What was heard before the service stopped is not shown as current.
        let state = match &self.state {
            Some(Ok(state)) if self.up() => Some(state),
            _ => None,
        };
        let go = |screen: Screen| on(&me, move |app, _, cx| app.go(screen.clone(), cx));

        let mark = svg()
            .path(brand::LOGO)
            .flex_none()
            .size(tokens::control::M)
            .text_color(c.foreground);
        let project = match state {
            Some(state) => ListRow::new("nav-runs", folder_name(&state.config.repo_path))
                .note(state.config.base_branch.clone()),
            None => ListRow::new("nav-runs", brand::SHORT_NAME),
        };
        let project = project
            .start(mark)
            .selected(self.screen == Screen::Runs)
            .on_click({
                let me = me.clone();
                move |_, cx| me.update(cx, |app, cx| app.go(Screen::Runs, cx))
            });
        let new = Button::new("new-run", "New request")
            .start()
            .size(ControlSize::Large)
            .icon(IconName::Plus)
            .disabled(state.is_none())
            .on_click(on(&me, |app, _, cx| app.new_request(cx)));

        let list = self.areas[0].clone();
        let within = list.clone();
        let mut runs = v_flex()
            .id("run-list")
            .track_focus(&list)
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            // Up and down move along the rows and stop at both ends.
            .on_key_down(move |event, window, cx| {
                let before = window.focused(cx);
                match event.keystroke.key.as_str() {
                    "up" => window.focus_prev(cx),
                    "down" => window.focus_next(cx),
                    _ => return,
                }
                if !within.contains_focused(window, cx)
                    && let Some(before) = before
                {
                    window.focus(&before, cx);
                }
                cx.stop_propagation();
            });
        match (&self.link, &self.state) {
            (Link::Up(_), None) => {
                runs = runs.child(
                    h_flex()
                        .p(tokens::space::M)
                        .gap(tokens::space::S)
                        .child(Spinner::new())
                        .child("Loading runs"),
                )
            }
            _ => {
                let groups = state.map(|state| model::run_groups(&state.runs));
                for (name, rows) in groups.into_iter().flatten() {
                    if rows.is_empty() {
                        continue;
                    }
                    runs = runs.child(GroupHeading::new(name, rows.len()));
                    runs = runs.children(rows.into_iter().map(|run| {
                        let (status, word) = model::state_word(run.state);
                        let screen = Screen::Run(run.id.clone());
                        let selected = self.screen == screen;
                        let me = me.clone();
                        RunRow::new(
                            SharedString::from(run.id.clone()),
                            run.title.clone(),
                            status,
                            word,
                            model::when(&run.updated_at),
                        )
                        .task(model::from_paperclip(run))
                        .selected(selected)
                        .on_click(move |_, cx| {
                            me.update(cx, |app, cx| {
                                // Opening the open run again would reload it.
                                if app.screen != screen {
                                    app.go(screen.clone(), cx)
                                }
                            })
                        })
                    }));
                }
            }
        }

        let nav = |id: &'static str, label: &'static str, icon, chosen, to| {
            Button::new(id, label)
                .kind(ButtonKind::Quiet)
                .start()
                .icon(icon)
                .chosen(chosen)
                .on_click(go(to))
        };
        // What an installed Paperclip is doing, as the service last said it.
        let paperclip = match &self.paperclip {
            Some(Ok(status)) if self.up() => model::paperclip_said(status.state),
            _ => None,
        };
        let connections = nav(
            "nav-connections",
            "Connections",
            IconName::Plug,
            self.screen == Screen::Connections,
            Screen::Connections,
        )
        .when_some(paperclip, |b, (_, said)| {
            b.name(format!("Connections. {said}"))
        });
        // Part of the same entry: a press on it leads to the same place.
        let paperclip = paperclip.map(|(status, said)| {
            div()
                .id("nav-paperclip")
                .debug_selector(|| "nav-paperclip".into())
                .flex()
                .px(tokens::space::M)
                .cursor_pointer()
                .on_click(go(Screen::Connections))
                .child(StatePill::new(status, said))
        });

        v_flex()
            .size_full()
            .min_h_0()
            .gap(tokens::space::S)
            .child(project)
            // Room for the ring.
            .child(div().flex().flex_col().px(tokens::ring::OUT).child(new))
            .child(runs)
            .child(
                v_flex()
                    .flex_none()
                    .gap(tokens::space::XS)
                    .p(tokens::ring::OUT)
                    .child(v_flex().child(connections).children(paperclip))
                    .child(nav(
                        "nav-settings",
                        "Settings",
                        IconName::Settings,
                        matches!(
                            self.screen,
                            Screen::Settings | Screen::Licences | Screen::Project
                        ),
                        Screen::Settings,
                    )),
            )
            .into_any_element()
    }

    /// The request screen: what is typed, what it will run with, and the way
    /// there is ahead of it.
    pub(super) fn runs(&self, cx: &mut Context<Self>) -> AnyElement {
        if let Some(blocked) = self.without_service("New request", cx) {
            return blocked;
        }
        let me = cx.entity();
        let c = theme::colors(cx);
        let header = PanelHead::new("New request");
        let state = match &self.state {
            None => return loading(header, "Loading runs"),
            Some(Err(error)) => {
                return page("runs-error", header, vec![failed(&me, error)]);
            }
            Some(Ok(state)) => state,
        };
        let mut notes = Vec::new();
        if let Some(error) = self.failures.get(&self.screen) {
            notes.push(ErrorNote::new(error.to_owned()).into_any_element());
        }
        if self.no_tool() {
            // Why queued runs wait is the same thing: one note.
            notes.push(
                ErrorNote::new("No tool is chosen, so nothing can be built. Choose one first.")
                    .action(
                        Button::new("to-connections", "Open Connections")
                            .on_click(on(&me, |app, _, cx| app.go(Screen::Connections, cx))),
                    )
                    .into_any_element(),
            );
        }
        if let Some(why) = model::waiting(state).filter(|_| !self.no_tool()) {
            notes.push(ErrorNote::new(why.to_owned()).into_any_element());
        }

        let typed = self.request_text.read(cx).value();
        let problem = (self.tried || !typed.is_empty())
            .then(|| model::request(&typed).err())
            .flatten();
        let tool = match &self.connections {
            Some(Ok(all)) => all.selected.as_ref().map(|s| model::tool_name(s.tool)),
            _ => None,
        };
        let checks = state.config.checks.len();
        let chips = [
            tool.map(str::to_owned),
            Some(format!("branch {}", state.config.base_branch)),
            Some(format!(
                "{checks} check{}",
                if checks == 1 { "" } else { "s" }
            )),
        ];
        let track = ["Build", "Checks", "Review", "Approval", "Publish"]
            .into_iter()
            .fold(StageTrack::new("request-track"), |track, name| {
                track.stage(name, Status::Idle, "not yet")
            });
        let submit = me.clone();
        // One line: a folder's name is as long as it likes.
        let question = format!(
            "What should change in {}?",
            visible_line(&folder_name(&state.config.repo_path))
        );
        let send = div().debug_selector(|| "send".into()).child(
            Button::new("send", "Start")
                .kind(ButtonKind::Primary)
                .busy(self.sending)
                .on_click(on(&me, |app, _, cx| app.send(cx))),
        );
        // In the middle of the panel; where it does not fit it starts at the
        // top and scrolls.
        let column = v_flex()
            .debug_selector(|| "request".into())
            .flex_none()
            .w_full()
            .max_w(tokens::layout::READING)
            .mx_auto()
            .my_auto()
            .gap(tokens::space::M)
            .children(notes)
            .child(
                div()
                    .w_full()
                    .text_center()
                    .truncate()
                    .title()
                    .child(question),
            )
            .child(
                TextArea::new("What should change?", &self.request_text)
                    .large()
                    .on_submit(move |_, cx| submit.update(cx, |app, cx| app.send(cx))),
            )
            .children(problem.map(|why| {
                div()
                    .debug_selector(|| "request-problem".into())
                    .text_color(c.blocked)
                    .child(why)
            }))
            .child(
                h_flex()
                    .flex_wrap()
                    .gap(tokens::space::S)
                    .children(chips.into_iter().flatten().map(Chip::new))
                    .child(div().ml_auto().child(send)),
            )
            .child(
                div()
                    .small()
                    .text_center()
                    .text_color(c.muted)
                    .child("The first line is the title. Cmd+Enter starts."),
            )
            .child(h_flex().justify_center().child(track))
            .when(state.runs.is_empty(), |column| {
                column.child(
                    div()
                        .debug_selector(|| "what-next".into())
                        .text_center()
                        .text_color(c.muted)
                        .child(
                            "When you start it, the tool builds the change, the checks and \
                                 a review run, and nothing is published until you approve it.",
                        ),
                )
            });
        ScrollArea::new("runs")
            .children([column])
            .into_any_element()
    }
}
