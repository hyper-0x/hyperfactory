//! One run: where it stands, what was made, and what a person can do.

use factory_client::{RunDetail, RunEvent, RunState, Severity};
use factory_ui::{
    Badge, Button, ButtonKind, Card, CodeBlock, DiffView, ErrorNote, IconName, KeyValue,
    PageHeader, RightToLeftTag, Status, StatusBadge, h_flex, right_to_left, theme,
    tokens::{self, Type as _},
    v_flex, visible, visible_line,
};
use gpui::{
    AnyElement, ClipboardItem, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, Styled as _, div, prelude::FluentBuilder as _,
};

use super::{failed, loading, on, page};
use crate::{
    app::{App, Ask, Screen},
    model,
};

/// A part of a card: a heading line and what belongs to it.
fn part() -> gpui::Div {
    v_flex().w_full().gap(tokens::space::XS)
}

/// Named, so that a test can find it.
fn marked(name: &'static str, child: impl IntoElement) -> AnyElement {
    div()
        .flex_none()
        .w_full()
        .debug_selector(move || name.to_owned())
        .child(child)
        .into_any_element()
}

impl App {
    pub(super) fn run(&self, id: &str, cx: &mut Context<Self>) -> AnyElement {
        if let Some(blocked) = self.without_service("Run", cx) {
            return blocked;
        }
        let me = cx.entity();
        let back = Button::icon_only("back", IconName::Back, "Back to runs")
            .on_click(on(&me, |app, _, cx| app.go(Screen::Runs, cx)));
        let (detail, diff) = match &self.detail {
            None => return loading(PageHeader::new("Run").back(back), "Loading the run"),
            Some(Err(error)) => {
                // The list still knows the run, so it can be given up.
                let mut header = PageHeader::new("Run").back(back);
                if let Some(Ok(state)) = &self.state
                    && state
                        .runs
                        .iter()
                        .any(|run| run.id == id && model::offer(run.state).cancel)
                {
                    let id = id.to_owned();
                    header = header.action(marked(
                        "cancel-run",
                        Button::new("cancel-run", "Cancel run")
                            .kind(ButtonKind::Quiet)
                            .busy(self.busy)
                            .on_click(on(&me, move |app, window, cx| {
                                app.ask(Ask::Cancel(id.clone()), window, cx)
                            })),
                    ));
                }
                let mut body = vec![failed(&me, error)];
                if let Some(error) = self.failures.get(&self.screen) {
                    body.push(ErrorNote::new(error.to_owned()).into_any_element());
                }
                return page("run-error", header, body);
            }
            Some(Ok(both)) => both,
        };
        let run = &detail.run;
        let offer = model::offer(run.state);
        // The branch below has the whole id.
        let mut header = PageHeader::new(run.title.clone())
            .note(format!(
                "Run {} · updated {}",
                run.id,
                model::when(&run.updated_at)
            ))
            .one_line()
            .back(back);
        let ask = |button: Button, ask: Ask| {
            // Named, so that a test can find it.
            let name = match &ask {
                Ask::Cancel(_) => "cancel-run",
                Ask::Reject(_) => "reject",
                _ => "approve",
            };
            div().debug_selector(move || name.into()).child(
                button
                    .busy(self.busy)
                    .on_click(on(&me, move |app, window, cx| {
                        app.ask(ask.clone(), window, cx)
                    })),
            )
        };
        if offer.cancel {
            header = header.action(ask(
                Button::new("cancel-run", "Cancel run").kind(ButtonKind::Quiet),
                Ask::Cancel(id.to_owned()),
            ));
        }
        if offer.retry {
            let run = id.to_owned();
            header = header.action(
                Button::new("retry", "Retry")
                    .kind(if model::needs_new_run(detail.run.reason.as_deref()) {
                        ButtonKind::Plain
                    } else {
                        ButtonKind::Primary
                    })
                    .busy(self.busy)
                    .on_click(on(&me, move |app, _, cx| {
                        app.act(run.clone(), factory_client::Action::Retry, cx)
                    })),
            );
        }
        if offer.decide {
            header = header.action(ask(
                Button::new("reject", "Reject").kind(ButtonKind::Danger),
                Ask::Reject(id.to_owned()),
            ));
            if let Some(sha) = &run.head_sha {
                header = header.action(ask(
                    Button::new("approve", "Approve")
                        .kind(ButtonKind::Primary)
                        .icon(IconName::Approve),
                    Ask::Approve {
                        run: id.to_owned(),
                        sha: sha.clone(),
                    },
                ));
            }
        }

        let mut body = Vec::new();
        if let Some(error) = self.failures.get(&self.screen) {
            body.push(ErrorNote::new(error.to_owned()).into_any_element());
        }
        let (status, word) = model::state_word(run.state);
        let mut about = Card::new().child(
            h_flex()
                .flex_wrap()
                .gap(tokens::space::S)
                .child(StatusBadge::new(status, word))
                .children(model::stages(detail).map(|(name, status, word)| {
                    StatusBadge::new(status, format!("{name}: {word}"))
                })),
        );
        if let Some(label) = model::from_paperclip(run) {
            about = about.child(KeyValue::new("From Paperclip", visible_line(label)));
        }
        if let Some(reason) = &run.reason {
            about = about.child(KeyValue::new("Reason", model::reason(reason)));
        }
        if let Some(feedback) = &run.feedback {
            about = about.child(KeyValue::new("To be fixed", feedback.clone()));
        }
        if !run.description.is_empty() {
            about = about.child(KeyValue::new("Request", run.description.clone()));
        }
        if let Some(branch) = &run.branch {
            about = about.child(KeyValue::new("Branch", branch.clone()).mono());
        }
        if let Some(sha) = &run.head_sha {
            about = about.child(KeyValue::new("Change id", sha.clone()).mono());
        }
        if run.state == RunState::AwaitingApproval {
            if let Some(Err(error)) = &self.state {
                // Some warnings come from the state, so their absence says nothing.
                body.push(marked("run-unknown", failed(&me, error)));
            }
            if let Some(note) = self.packages_untried(detail) {
                body.push(ErrorNote::new(note).into_any_element());
            }
            if diff.is_empty()
                && let Some(warning) = model::not_shown(detail, diff)
            {
                body.push(marked("run-not-shown", ErrorNote::new(warning)));
            }
        }
        if model::needs_connections(detail) {
            body.push(
                ErrorNote::new("The tool could not work. Choose or set up one, then retry.")
                    .action(
                        Button::new("run-connections", "Open Connections")
                            .on_click(on(&me, |app, _, cx| app.go(Screen::Connections, cx))),
                    )
                    .into_any_element(),
            );
        }
        if run.state == RunState::Done
            && let Some(branch) = &run.branch
        {
            // No commands to paste before the base branch is known.
            let next = match &self.state {
                Some(Ok(state)) => Some(model::next_step(&state.config.base_branch, branch)),
                _ => None,
            };
            let name = branch.clone();
            body.push(
                Card::new()
                    .title("Published")
                    .child(
                        h_flex()
                            .gap(tokens::space::M)
                            .child(div().min_w_0().mono().child(visible_line(branch)))
                            .child(Button::new("copy-branch", "Copy name").on_click(
                                move |_, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(name.clone()))
                                },
                            )),
                    )
                    .children(next)
                    .into_any_element(),
            );
        }
        body.push(about.into_any_element());

        body.extend(self.checks(detail, cx));
        body.extend(review(detail, cx));
        // Drawn behind a question, a change is not seen.
        body.extend(changes(detail, diff, self.ask.is_none().then_some(&me)));
        body.extend(agents(detail));
        body.extend(model::accepted(detail).next().map(|_| events(detail, cx)));
        page(SharedString::from(format!("run-{id}")), header, body)
    }

    pub(super) fn packages_untried(&self, detail: &RunDetail) -> Option<String> {
        let state = self.state.as_ref()?.as_ref().ok()?;
        model::packages_untried(detail, &state.config.check_folders)
    }

    fn checks(&self, detail: &RunDetail, cx: &mut Context<Self>) -> Option<AnyElement> {
        let results = model::check_results(detail)?;
        let me = cx.entity();
        let c = theme::colors(cx);
        let rows = results.iter().enumerate().map(|(number, result)| {
            let passed = result.exit_code == Some(0);
            let open = self.open_logs.contains(&result.name) || !passed;
            let name = result.name.clone();
            part()
                .child(
                    h_flex()
                        .gap(tokens::space::S)
                        .child(StatusBadge::new(
                            if passed {
                                Status::Done
                            } else {
                                Status::NeedsPerson
                            },
                            if passed { "Passed" } else { "Failed" },
                        ))
                        .child(clipped().flex_1().child(visible_line(&result.name)))
                        .child(div().flex_none().small().text_color(c.muted).child(format!(
                            "{} · {:.1} s",
                            model::exit(result.exit_code),
                            result.duration_ms / 1000.
                        )))
                        .when(passed, |row| {
                            row.child(
                                Button::new(
                                    ("log", number),
                                    if open { "Hide log" } else { "Show log" },
                                )
                                .kind(ButtonKind::Quiet)
                                .on_click(on(&me, move |app, _, cx| {
                                    app.toggle_log(name.clone(), cx)
                                })),
                            )
                        }),
                )
                .when(open, |row| {
                    let log = if result.log.is_empty() {
                        "(no output)".to_owned()
                    } else {
                        result.log.clone()
                    };
                    row.child(CodeBlock::new(("check-log", number), log))
                })
        });
        Some(
            Card::new()
                .title("Checks")
                .children(rows.collect::<Vec<_>>())
                .into_any_element(),
        )
    }
}

fn review(detail: &RunDetail, cx: &mut Context<App>) -> Option<AnyElement> {
    let review = model::review(detail)?;
    let c = theme::colors(cx);
    let card = Card::new().title("Review");
    let card = match review {
        None => card.child("The reviewer's answer could not be read."),
        Some(review) => {
            let card = card.child(clipped().child(visible(&review.summary)));
            if review.findings.is_empty() {
                card.child(div().text_color(c.muted).child("No findings."))
            } else {
                card.children(review.findings.iter().map(|finding| {
                    let kind = match finding.severity {
                        Severity::Blocking => "Blocking",
                        Severity::Advice => "Advice",
                        Severity::Other => "Note",
                    };
                    h_flex()
                        .items_start()
                        .gap(tokens::space::S)
                        .child(Badge::new(kind))
                        .children(
                            finding
                                .file
                                .as_deref()
                                .filter(|file| right_to_left(file))
                                .map(|_| RightToLeftTag),
                        )
                        .child(clipped().flex_1().child(match &finding.file {
                            Some(file) => {
                                format!("{}: {}", visible_line(file), visible(&finding.message))
                            }
                            None => visible(&finding.message).to_string(),
                        }))
                }))
            }
        }
    };
    Some(card.into_any_element())
}

/// Keeps stacked accents in an agent's text from drawing over what is around it.
fn clipped() -> gpui::Div {
    div().min_w_0().overflow_hidden()
}

fn changes(detail: &RunDetail, diff: &str, app: Option<&Entity<App>>) -> Option<AnyElement> {
    let files = model::changed_files(detail);
    if diff.is_empty() && files.is_empty() {
        return None;
    }
    let mut card = Card::new().title("Changes");
    if let Some(warning) = model::left_out(diff, detail.run.branch.as_deref()) {
        card = card.child(ErrorNote::new(warning));
    }
    if !files.is_empty() {
        card = card.child(v_flex().mono().small().gap(tokens::space::XXS).children(
            files.iter().map(|f| {
                h_flex()
                    .gap(tokens::space::S)
                    .child(clipped().child(visible_line(f)))
                    .when(right_to_left(f), |row| row.child(RightToLeftTag))
            }),
        ));
    }
    if !diff.is_empty() {
        // Its own state, scroll position included, for each commit.
        let commit = detail.run.head_sha.clone().unwrap_or_default();
        let id = SharedString::from(format!("diff-{}-{commit}", detail.run.id));
        let mut view = DiffView::new(id, diff.to_owned());
        if let Some(app) = app.cloned() {
            view =
                view.on_end(move |_, cx| app.update(cx, |app, cx| app.saw_end(commit.clone(), cx)));
        }
        card = card.child(view);
    }
    Some(card.into_any_element())
}

/// Which tool did each build and review, on what, and with how much.
fn agents(detail: &RunDetail) -> Option<AnyElement> {
    let rows: Vec<_> = model::accepted(detail)
        .filter_map(|e| {
            let (stage, attempt, tool) = match &e.event {
                RunEvent::WorkerExit { attempt, r#use, .. } => ("Build", attempt, r#use),
                RunEvent::ReviewDone { attempt, r#use, .. } => ("Review", attempt, r#use),
                _ => return None,
            };
            let used = tool
                .as_ref()
                .map_or_else(|| "No tool ran".to_owned(), model::used);
            Some(KeyValue::new(format!("{stage} {attempt}"), used))
        })
        .collect();
    (!rows.is_empty()).then(|| {
        Card::new()
            .title("Agents")
            .children(rows)
            .into_any_element()
    })
}

fn events(detail: &RunDetail, cx: &mut Context<App>) -> AnyElement {
    let c = theme::colors(cx);
    Card::new()
        .title("Events")
        .children(model::accepted(detail).map(|stored| {
            let (what, note) = model::event(stored);
            part()
                .child(what)
                .child(div().small().text_color(c.muted).child(visible(&note)))
        }))
        .into_any_element()
}
