//! One run: where it stands, what was made, and what a person can do.

use factory_client::{PaperclipState, RunDetail, RunEvent, RunState, Severity};
use factory_ui::{
    Block, Button, ButtonKind, Chip, CodeBlock, DecisionBar, DiffView, ErrorNote, IconName,
    KeyValue, PanelHead, RightToLeftTag, ScrollArea, StageTrack, StatePill, Status, Tabs,
    TimelineLine, h_flex, right_to_left, theme,
    tokens::{self, Type as _},
    v_flex, visible, visible_line,
};
use gpui::{
    AnyElement, App as App_, ClipboardItem, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, Styled as _, div, prelude::FluentBuilder as _,
};

use super::{failed, loading, on, page};
use crate::{
    app::{App, Ask, Screen, Tab, seen_key},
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

/// What a view says while it has nothing to show.
fn nothing(words: &'static str, cx: &App_) -> AnyElement {
    div()
        .flex_none()
        .text_color(theme::colors(cx).muted)
        .child(words)
        .into_any_element()
}

impl App {
    /// A run: its head, its views and, while it needs a person, the bar.
    pub(super) fn run(&self, id: &str, cx: &mut Context<Self>) -> AnyElement {
        if let Some(blocked) = self.without_service("Run", cx) {
            return blocked;
        }
        let me = cx.entity();
        let back = Button::icon_only("back", IconName::Back, "Back to runs")
            .on_click(on(&me, |app, _, cx| app.go(Screen::Runs, cx)));
        let (detail, diff) = match &self.detail {
            None => return loading(PanelHead::new("Run").back(back), "Loading the run"),
            Some(Err(error)) => {
                // The list still knows the run, so it can be given up.
                let mut header = PanelHead::new("Run").back(back);
                let known = match &self.state {
                    Some(Ok(state)) => state.runs.iter().find(|run| run.id == id),
                    _ => None,
                };
                let mut body = vec![failed(&me, error)];
                if let Some(run) = known {
                    if model::offer(run.state).cancel {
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
                    if model::offer(run.state).decide {
                        body.push(marked(
                            "change-unknown",
                            ErrorNote::new(
                                "The change is not loaded, so it cannot be approved. \
                                 What you should know about it is not known.",
                            ),
                        ));
                    }
                }
                if let Some(error) = self.failures.get(&self.screen) {
                    body.push(ErrorNote::new(error.to_owned()).into_any_element());
                }
                return page("run-error", header, body);
            }
            Some(Ok(both)) => both,
        };
        let c = theme::colors(cx);
        let run = &detail.run;
        let offer = model::offer(run.state);
        let tab = self.tab.unwrap_or(Tab::Overview);
        let (status, word) = model::state_word(run.state);
        let track = model::stages(detail)
            .into_iter()
            .fold(StageTrack::new("track"), |track, (name, status, word)| {
                track.stage(name, status, word)
            });
        let cancel = offer.cancel.then(|| {
            let run = id.to_owned();
            div().ml_auto().debug_selector(|| "cancel".into()).child(
                Button::new("cancel-run", "Cancel run")
                    .kind(ButtonKind::Quiet)
                    .busy(self.busy)
                    .on_click(on(&me, move |app, window, cx| {
                        app.ask(Ask::Cancel(run.clone()), window, cx)
                    })),
            )
        });
        let head = v_flex()
            .flex_none()
            .gap(tokens::space::XS)
            .px(tokens::space::L)
            .pt(tokens::space::M)
            .child(
                h_flex()
                    .flex_wrap()
                    .gap(tokens::space::M)
                    .child(back)
                    .child(
                        // One line: the whole title is in Overview.
                        div()
                            .debug_selector(|| "run-title".into())
                            .min_w_0()
                            .flex_1()
                            .flex_basis(tokens::layout::TITLE_MIN)
                            .truncate()
                            .title()
                            .child(visible_line(&run.title)),
                    )
                    .children(
                        model::from_paperclip(run)
                            .filter(|task| !task.is_empty())
                            .map(|task| {
                                h_flex()
                                    .min_w_0()
                                    .debug_selector(|| "run-task".into())
                                    .child(Chip::new(task.to_owned()).one_line())
                            }),
                    )
                    .child(
                        div()
                            .flex_none()
                            .debug_selector(|| "run-state".into())
                            .child(StatePill::new(status, word)),
                    )
                    .child(track)
                    .children(cancel),
            )
            .when(run.state == RunState::Publishing, |head| {
                head.child(
                    div()
                        .debug_selector(|| "publishing-why".into())
                        .small()
                        .text_color(c.muted)
                        .child(model::NO_CANCEL_WHILE_PUBLISHING),
                )
            });

        let counts = model::tab_counts(detail);
        let chosen = me.clone();
        let tabs = Tabs::new(
            "run-tabs",
            Tab::ALL.map(|tab| format!("{tab:?}")),
            Tab::ALL.iter().position(|t| *t == tab).unwrap_or(0),
            move |i, _, cx| {
                chosen.update(cx, |app, cx| {
                    app.tab = Tab::ALL.get(i).copied();
                    cx.notify();
                })
            },
        )
        .counts(counts)
        .end(div().mono().caption().text_color(c.dim).child(format!(
            "run {}",
            run.id.chars().take(8).collect::<String>()
        )));

        // As long as whoever refused likes, so it scrolls with the view and
        // takes no height from the bar.
        let failure = self.failures.get(&self.screen).map(|error| {
            div()
                .flex_none()
                .debug_selector(|| "run-failure".into())
                .child(ErrorNote::new(error.to_owned()))
                .into_any_element()
        });
        let failed = self.failures.number(&self.screen);
        let content = match tab {
            Tab::Overview => self.overview(detail, cx),
            Tab::Checks => vec![
                self.checks(detail, cx)
                    .unwrap_or_else(|| nothing("No checks have run yet.", cx)),
            ],
            Tab::Review => vec![review(detail, cx)],
            // Drawn behind a question, a change is not seen.
            Tab::Changes => vec![changes(detail, diff, self.ask.is_none().then_some(&me), cx)],
            Tab::Events => vec![events(detail, cx)],
        };
        // Its own place in each view of each run, and at the top again each time
        // something has gone wrong, so that it is seen.
        let view = SharedString::from(format!("run-{id}-{tab:?}-{failed:?}"));

        v_flex()
            .size_full()
            .child(head)
            .child(
                v_flex()
                    .track_focus(&self.areas[1])
                    .flex_none()
                    .px(tokens::space::L)
                    .py(tokens::space::XS)
                    .child(tabs),
            )
            .child(
                v_flex()
                    .debug_selector(|| "run-content".into())
                    .track_focus(&self.areas[2])
                    .flex_1()
                    .min_h(tokens::layout::CONTENT_MIN)
                    .child(ScrollArea::new(view).children(failure).children(content)),
            )
            .children(self.bar(detail, diff, cx).map(|bar| {
                v_flex()
                    .debug_selector(|| "run-bar".into())
                    .track_focus(&self.areas[3])
                    .min_h_0()
                    .p(tokens::space::M)
                    .child(bar)
            }))
            .into_any_element()
    }

    /// The one place the run stops for a person, on every view: a decision
    /// that waits, or a run that needs attention.
    fn bar(&self, detail: &RunDetail, diff: &str, cx: &mut Context<Self>) -> Option<DecisionBar> {
        let me = cx.entity();
        let run = &detail.run;
        let offer = model::offer(run.state);
        let id = run.id.clone();
        if offer.retry {
            let kind = if model::needs_new_run(run.reason.as_deref()) {
                ButtonKind::Plain
            } else {
                ButtonKind::Primary
            };
            let reason = run
                .reason
                .as_deref()
                .map_or_else(|| "No reason was given.".to_owned(), model::reason);
            let retry = Button::new("retry", "Retry")
                .kind(kind)
                .busy(self.busy)
                .on_click(on(&me, move |app, _, cx| {
                    app.act(id.clone(), factory_client::Action::Retry, cx)
                }));
            return Some(
                DecisionBar::new("This run needs attention")
                    .stopped()
                    .of(format!("{}/{}", run.id, run.attempt))
                    .fact(Status::NeedsPerson, reason)
                    .action(div().debug_selector(|| "retry".into()).child(retry)),
            );
        }
        if !offer.decide {
            return None;
        }
        let folders = match &self.state {
            Some(Ok(state)) => state.config.check_folders.as_slice(),
            _ => &[],
        };
        let seen = run
            .head_sha
            .as_deref()
            .is_some_and(|sha| self.end_seen(run, sha));
        let mut bar = model::facts(detail, diff, seen, folders).into_iter().fold(
            DecisionBar::new("Approve exactly this commit?"),
            |bar, (status, text)| match status {
                Some(status) => bar.fact(status, text),
                None => bar.hint(text),
            },
        );
        bar = bar.of(format!("{}/{}", run.id, run.attempt));
        let reject = {
            let id = id.clone();
            Button::new("reject", "Reject")
                .kind(ButtonKind::Danger)
                .busy(self.busy)
                .on_click(on(&me, move |app, window, cx| {
                    app.ask(Ask::Reject(id.clone()), window, cx)
                }))
        };
        bar = bar.action(div().debug_selector(|| "reject".into()).child(reject));
        // Some warnings come from the state: without it their absence says
        // nothing, so there is nothing to approve.
        let known = matches!(self.state, Some(Ok(_)));
        if !known {
            let again = Button::new("load-again", "Load again").on_click(on(&me, |app, _, cx| {
                app.refresh(cx);
                cx.notify();
            }));
            bar = bar
                .fact(
                    Status::NeedsPerson,
                    "The project's state is not loaded, so this cannot be approved. \
                     What you should know about it is not known.",
                )
                .action(div().debug_selector(|| "run-unknown".into()).child(again));
        }
        // The commit in the bar is the one the question will be about.
        if let Some(sha) = run.head_sha.clone() {
            bar = bar.commit(sha.clone());
        }
        if let Some(sha) = run.head_sha.clone().filter(|_| known) {
            // A button of this commit alone: a press that began on another's
            // is no click on it.
            let key = SharedString::from(format!("approve-{}-{sha}", run.attempt));
            let approve = Button::new(key, "Approve")
                .kind(ButtonKind::Primary)
                .icon(IconName::Approve)
                .busy(self.busy)
                .on_click(on(&me, move |app, window, cx| {
                    let ask = Ask::Approve {
                        run: id.clone(),
                        sha: sha.clone(),
                    };
                    app.ask(ask, window, cx)
                }));
            bar = bar.action(div().debug_selector(|| "approve".into()).child(approve));
        }
        Some(bar)
    }

    fn overview(&self, detail: &RunDetail, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let me = cx.entity();
        let run = &detail.run;
        let mut body = Vec::new();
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
        if run.state == RunState::AwaitingApproval
            && let Some(note) = self.packages_untried(detail)
        {
            body.push(ErrorNote::new(note).into_any_element());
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
                Block::new()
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
        let mut about =
            Block::new()
                .child(h_flex().flex_wrap().gap(tokens::space::S).children(
                    model::stages(detail).map(|(name, status, word)| {
                        StatePill::new(status, format!("{name}: {word}"))
                    }),
                ))
                .child(KeyValue::new("Title", run.title.clone()))
                .child(KeyValue::new("Run id", run.id.clone()).mono())
                .child(KeyValue::new("Updated", model::when(&run.updated_at)));
        if let Some(label) = model::from_paperclip(run) {
            about = about.child(KeyValue::new("From Paperclip", visible_line(label)));
            // Only while it is on: the address is its own, as it said it.
            let board = match &self.paperclip {
                Some(Ok(status)) if self.up() && status.state == PaperclipState::On => {
                    status.url.as_deref()
                }
                _ => None,
            };
            if let Some(url) = board.and_then(|board| model::task_url(board, label)) {
                about = about.child(
                    h_flex().child(
                        div().debug_selector(|| "open-task".into()).child(
                            Button::new("open-task", "Open in Paperclip")
                                .on_click(move |_, _, cx| cx.open_url(&url)),
                        ),
                    ),
                );
            }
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
        body.push(about.into_any_element());
        body.extend(agents(detail));
        body
    }

    pub(crate) fn packages_untried(&self, detail: &RunDetail) -> Option<String> {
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
                        .child(StatePill::new(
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
            Block::new()
                .title("Checks")
                .children(rows.collect::<Vec<_>>())
                .into_any_element(),
        )
    }
}

fn review(detail: &RunDetail, cx: &mut Context<App>) -> AnyElement {
    let Some(review) = model::review(detail) else {
        return nothing("No review yet.", cx);
    };
    let c = theme::colors(cx);
    let card = Block::new().title("Review");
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
                        .child(Chip::new(kind))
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
    card.into_any_element()
}

/// Keeps stacked accents in an agent's text from drawing over what is around it.
fn clipped() -> gpui::Div {
    div().min_w_0().overflow_hidden()
}

fn changes(
    detail: &RunDetail,
    diff: &str,
    app: Option<&Entity<App>>,
    cx: &mut Context<App>,
) -> AnyElement {
    let files = model::changed_files(detail);
    // A run that waits for approval always has something to say about it.
    let waits = detail.run.state == RunState::AwaitingApproval;
    if diff.is_empty() && files.is_empty() && !waits {
        return nothing("No change yet.", cx);
    }
    let mut about = v_flex().w_full().gap(tokens::space::S).px(tokens::space::L);
    if let Some(warning) = model::not_shown(detail, diff).filter(|_| waits || !diff.is_empty()) {
        about = about.child(marked("run-not-shown", ErrorNote::new(warning)));
    }
    if !files.is_empty() {
        about = about.child(v_flex().mono().small().gap(tokens::space::XXS).children(
            files.iter().map(|f| {
                h_flex()
                    .gap(tokens::space::S)
                    .child(clipped().child(visible_line(f)))
                    .when(right_to_left(f), |row| row.child(RightToLeftTag))
            }),
        ));
    }
    let mut block = Block::new().title("Changes").flush().child(about);
    if !diff.is_empty() {
        // Its own state, scroll position included, for each attempt's commit.
        let (run, attempt) = (&detail.run.id, detail.run.attempt);
        let commit = detail.run.head_sha.clone().unwrap_or_default();
        let change = seen_key(run, attempt, &commit);
        // And for each length: a change that grew is read from its top.
        let id = SharedString::from(format!("diff-{change}-{}", diff.len()));
        let mut view = DiffView::new(id, diff.to_owned()).bare();
        if let Some(app) = app.cloned() {
            view =
                view.on_end(move |_, cx| app.update(cx, |app, cx| app.saw_end(change.clone(), cx)));
        }
        block = block.child(view);
    }
    block.into_any_element()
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
        Block::new()
            .title("Agents")
            .children(rows)
            .into_any_element()
    })
}

fn events(detail: &RunDetail, cx: &mut Context<App>) -> AnyElement {
    let accepted: Vec<_> = model::accepted(detail).collect();
    if accepted.is_empty() {
        return nothing("Nothing has happened yet.", cx);
    }
    let last = accepted.len() - 1;
    Block::new()
        .title("Events")
        .child(
            v_flex()
                .w_full()
                .children(accepted.iter().enumerate().map(|(i, stored)| {
                    let (time, words) = model::event(stored);
                    TimelineLine::new(time, words).first(i == 0).last(i == last)
                })),
        )
        .into_any_element()
}
