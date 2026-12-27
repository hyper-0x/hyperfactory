//! The run list at the left, and the panel while no run is open.

use factory_ui::{
    Button, ButtonKind, Card, ControlSize, EmptyState, ErrorNote, GroupHeading, IconName, ListRow,
    PageHeader, RunRow, Spinner, brand, h_flex, theme, tokens, v_flex,
};
use gpui::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, Window, div, svg,
};

use super::{failed, loading, on, page, whole};
use crate::{
    app::{App, Ask, Link, Screen},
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
    pub(super) fn run_list(&self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = theme::colors(cx);
        let me = cx.entity();
        // What was heard before the service stopped is not shown as current.
        let state = match (&self.link, &self.state) {
            (Link::Up(_), Some(Ok(state))) => Some(state),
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
            .on_click(on(&me, |app, window, cx| {
                app.ask(Ask::NewRequest, window, cx)
            }));

        let list = window
            .use_keyed_state("run-list", cx, |_, cx| cx.focus_handle())
            .read(cx)
            .clone();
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
                    .child(nav(
                        "nav-connections",
                        "Connections",
                        IconName::Plug,
                        self.screen == Screen::Connections,
                        Screen::Connections,
                    ))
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

    pub(super) fn runs(&self, cx: &mut Context<Self>) -> AnyElement {
        if let Some(blocked) = self.without_service("Runs", cx) {
            return blocked;
        }
        let me = cx.entity();
        let header = PageHeader::new("Runs");
        let state = match &self.state {
            None => return loading(header, "Loading runs"),
            Some(Err(error)) => {
                return page("runs-error", header, vec![failed(&me, error)]);
            }
            Some(Ok(state)) => state,
        };
        let header = header.note(format!(
            "{} · branch {}",
            state.config.repo_path, state.config.base_branch
        ));

        let mut body = Vec::new();
        if let Some(error) = self.failures.get(&self.screen) {
            body.push(ErrorNote::new(error.to_owned()).into_any_element());
        }
        if self.no_tool() {
            // Why queued runs wait is the same thing: one note.
            body.push(
                ErrorNote::new("No tool is chosen, so nothing can be built. Choose one first.")
                    .action(
                        Button::new("to-connections", "Open Connections")
                            .on_click(on(&me, |app, _, cx| app.go(Screen::Connections, cx))),
                    )
                    .into_any_element(),
            );
        }
        if let Some(why) = model::waiting(state).filter(|_| !self.no_tool()) {
            body.push(ErrorNote::new(why.to_owned()).into_any_element());
        }
        let none = state.runs.is_empty();
        if body.is_empty() {
            let open = if none {
                EmptyState::new(
                    IconName::Runs,
                    "No runs yet",
                    "Ask for a change to start one.",
                )
                .action(
                    Button::new("first-run", "New request")
                        .kind(ButtonKind::Primary)
                        .icon(IconName::Plus)
                        .on_click(on(&me, |app, window, cx| {
                            app.ask(Ask::NewRequest, window, cx)
                        })),
                )
            } else {
                EmptyState::new(
                    IconName::Runs,
                    "No run is open",
                    "Choose one in the list, or ask for a change.",
                )
            };
            return whole(header, open);
        }
        let (title, say) = if none {
            ("No runs yet", "Choose a tool, then ask for a change.")
        } else {
            ("No run is open", "Choose one in the list.")
        };
        body.push(Card::new().title(title).child(say).into_any_element());
        page("runs", header, body)
    }
}
