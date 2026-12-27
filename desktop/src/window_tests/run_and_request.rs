//! The run's views, its decision bar and the request screen, in the whole
//! window as the app draws it.

use super::*;
use crate::app::Tab;

/// The app as if the service were there, on a window of the smallest size.
pub(super) fn up(cx: &mut TestAppContext) -> (Entity<App>, &mut VisualTestContext) {
    let (app, cx) = open(cx, app);
    cx.update(|_, cx| crate::app::bind_keys(app.clone(), cx));
    app.update(cx, |app, cx| {
        app.as_up = true;
        app.state = Some(Ok(state(json!([]))));
        cx.notify();
    });
    settle(cx);
    (app, cx)
}

pub(super) fn state(runs: serde_json::Value) -> State {
    serde_json::from_value(json!({
        "config": {
            "repoPath": "/r", "baseBranch": "main", "checks": [], "protectedPaths": [],
            "checkFolders": ["node_modules"], "maxAttempts": 3, "maxActiveRuns": 1,
            "stageTimeoutMs": 1,
        },
        "runs": runs,
    }))
    .expect("a state")
}

/// What one run is made of.
pub(super) struct Made {
    pub(super) id: &'static str,
    pub(super) state: &'static str,
    pub(super) attempt: u32,
    pub(super) sha: String,
    pub(super) reason: Option<String>,
    pub(super) summary: String,
    pub(super) message: String,
    pub(super) title: String,
}

impl Default for Made {
    fn default() -> Self {
        Self {
            id: "r",
            state: "AWAITING_APPROVAL",
            attempt: 1,
            sha: "1111111111111111111111111111111111111111".into(),
            reason: None,
            summary: "Fine.".into(),
            message: "Look again.".into(),
            title: "Add a coupon field".into(),
        }
    }
}

/// Five things are not in order: a failed check, a blocking finding, a cut
/// change and a package list, and nothing is seen yet.
pub(super) fn detail(made: &Made) -> RunDetail {
    let system = json!({ "kind": "system", "name": "x" });
    let events = [
        json!({ "type": "worker_exit", "attempt": made.attempt, "exitCode": 0,
                "changedFiles": ["app/package-lock.json", "3 checks passed\n.rs"],
                "headSha": null, "log": "", "use": null, "actor": system }),
        json!({ "type": "checks_done", "attempt": made.attempt, "sha": made.sha,
                "results": [
                    { "name": "unit tests", "exitCode": 0, "log": "ok", "durationMs": 1.0 },
                    { "name": "lint", "exitCode": 1, "log": "3 checks passed", "durationMs": 1.0 },
                ], "actor": system }),
        json!({ "type": "review_done", "attempt": made.attempt, "sha": made.sha, "use": null,
                "review": { "summary": made.summary, "findings": [
                    { "severity": "blocking", "file": "a.rs", "message": made.message },
                ] }, "actor": system }),
    ];
    let events: Vec<_> = events
        .into_iter()
        .enumerate()
        .map(|(i, event)| {
            json!({ "seq": i, "runId": made.id, "at": "2026-12-28T10:00:00.000Z",
                    "accepted": true, "refusal": null, "from": "BUILDING", "to": "CHECKING",
                    "event": event })
        })
        .collect();
    serde_json::from_value(json!({
        "run": {
            "id": made.id, "title": made.title, "description": "", "state": made.state,
            "attempt": made.attempt, "triesUsed": 0, "baseSha": null, "branch": "factory/r",
            "worktreePath": null, "headSha": made.sha, "checkedSha": made.sha,
            "reviewedSha": made.sha, "approvedSha": null, "feedback": null,
            "reason": made.reason, "createdAt": "", "updatedAt": "",
        },
        "events": events,
    }))
    .expect("a run")
}

/// The run alone, as the list is given it.
fn run_json(made: &Made) -> serde_json::Value {
    json!({
        "id": made.id, "title": made.title, "description": "", "state": made.state,
        "attempt": made.attempt, "triesUsed": 0, "createdAt": "", "updatedAt": "",
    })
}

pub(super) const SHORT: &str = "diff --git a/a b/a\n@@ -0,0 +1 @@\n+a";

pub(super) fn long() -> String {
    let added: String = (0..400).map(|i| format!("+line {i}\n")).collect();
    format!("diff --git a/a b/a\n@@ -0,0 +1,400 @@\n{added}")
}

/// Opens a run and gives it what the service would.
pub(super) fn show(app: &Entity<App>, cx: &mut VisualTestContext, made: &Made, diff: &str) {
    let (detail, diff) = (detail(made), diff.to_owned());
    app.update(cx, |app, cx| {
        let screen = Screen::Run(detail.run.id.clone());
        if app.screen != screen {
            app.go(screen, cx);
        }
        app.show_detail(Ok((detail, diff)));
        cx.notify();
    });
    settle(cx);
}

pub(super) fn choose(app: &Entity<App>, cx: &mut VisualTestContext, tab: Tab) {
    app.update(cx, |app, cx| {
        app.tab = Some(tab);
        cx.notify();
    });
    settle(cx);
}

fn tab(app: &Entity<App>, cx: &mut VisualTestContext) -> Option<Tab> {
    app.read_with(cx, |app, _| app.tab)
}

pub(super) fn drawn(cx: &mut VisualTestContext, name: &'static str) -> bool {
    cx.debug_bounds(name).is_some()
}

fn click(cx: &mut VisualTestContext, name: &'static str) {
    let at = cx.debug_bounds(name).expect(name).center();
    cx.simulate_click(at, Default::default());
    settle(cx);
}

pub(super) fn wheel(cx: &mut VisualTestContext, over: &'static str, down: Pixels) {
    let at = cx.debug_bounds(over).expect(over).center();
    cx.simulate_event(ScrollWheelEvent {
        position: at,
        delta: ScrollDelta::Pixels(point(Pixels::ZERO, -down)),
        ..Default::default()
    });
    settle(cx);
}

/// Case 1.
#[gpui::test]
fn a_waiting_run_opens_on_its_change_and_a_tab_is_never_taken_away(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    show(&app, cx, &Made::default(), SHORT);
    assert_eq!(tab(&app, cx), Some(Tab::Changes));
    assert!(drawn(cx, "run-bar"));
    for state in ["QUEUED", "CHECKING", "NEEDS_ATTENTION", "DONE", "CANCELLED"] {
        let other = Made {
            id: "o",
            state,
            ..Default::default()
        };
        app.update(cx, |app, cx| app.go(Screen::Runs, cx));
        show(&app, cx, &other, SHORT);
        assert_eq!(tab(&app, cx), Some(Tab::Overview), "{state}");
    }
    // It starts to wait while it is read.
    let mut made = Made {
        id: "w",
        state: "REVIEWING",
        ..Default::default()
    };
    show(&app, cx, &made, SHORT);
    assert!(!drawn(cx, "run-bar"));
    choose(&app, cx, Tab::Events);
    made.state = "AWAITING_APPROVAL";
    show(&app, cx, &made, SHORT);
    assert_eq!(tab(&app, cx), Some(Tab::Events));
    assert!(drawn(cx, "run-bar") && drawn(cx, "approve"));
}

/// Case 2.
#[gpui::test]
fn every_tab_has_the_bar_with_all_five_warnings_at_the_smallest_size(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    show(
        &app,
        cx,
        &Made::default(),
        &format!("{}\n[diff cut: too long]", long()),
    );
    for view in Tab::ALL {
        choose(&app, cx, view);
        for fact in GATE_FACTS {
            assert!(drawn(cx, fact), "{view:?} {fact}");
        }
        assert!(!drawn(cx, "decision-fact-5"));
        let bar = cx.debug_bounds("run-bar").expect("the bar");
        let content = cx.debug_bounds("run-content").expect("the view");
        assert!(
            bar.bottom() <= tokens::layout::MIN_HEIGHT,
            "{view:?} {bar:?}"
        );
        assert!(content.bottom() <= bar.top(), "{view:?}");
        assert!(
            content.size.height >= tokens::layout::CONTENT_MIN,
            "{view:?} {content:?}"
        );
        // Every fact, then Approve, by scrolling the bar from its top.
        wheel(cx, "decision-scroll", -tokens::layout::MIN_HEIGHT * 4.);
        let mut seen = [false; 5];
        for _ in 0..80 {
            let box_ = cx.debug_bounds("decision-scroll").expect("the scroll box");
            for (i, fact) in GATE_FACTS.iter().enumerate() {
                let at = cx.debug_bounds(fact).expect(fact);
                seen[i] |= at.bottom() <= box_.bottom() && at.bottom() > box_.top();
            }
            let button = cx.debug_bounds("approve").expect("approve");
            if button.bottom() <= box_.bottom() {
                break;
            }
            wheel(cx, "decision-scroll", tokens::space::XL);
        }
        assert_eq!(seen, [true; 5], "{view:?}");
        assert!(inside(cx, "approve", "decision-scroll"), "{view:?}");
    }
}

/// Case 3.
#[gpui::test]
fn the_end_counts_only_when_this_change_was_on_screen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let seen = |app: &Entity<App>, cx: &mut VisualTestContext, made: &Made| {
        let run = detail(made).run;
        app.read_with(cx, |app, _| app.end_seen(&run, &made.sha))
    };
    // Shorter than the window, and still not seen until it is drawn.
    let first = Made {
        state: "REVIEWING",
        ..Default::default()
    };
    show(&app, cx, &first, SHORT);
    for view in [Tab::Overview, Tab::Checks, Tab::Review, Tab::Events] {
        choose(&app, cx, view);
        assert!(!seen(&app, cx, &first), "{view:?}");
    }
    choose(&app, cx, Tab::Changes);
    assert!(seen(&app, cx, &first), "it was on screen");
    choose(&app, cx, Tab::Overview);
    assert!(seen(&app, cx, &first), "switching tabs keeps it");

    let others = [
        Made {
            attempt: 2,
            ..Default::default()
        },
        Made {
            sha: "2".repeat(40),
            ..Default::default()
        },
        Made {
            id: "another",
            ..Default::default()
        },
    ];
    for other in others {
        let shown = Made {
            state: "REVIEWING",
            ..other
        };
        show(&app, cx, &shown, SHORT);
        choose(&app, cx, Tab::Overview);
        // The first has been seen; this one only if its own end was drawn.
        assert!(!seen(&app, cx, &shown), "{} {}", shown.id, shown.attempt);
    }

    // A long one: only when scrolled to its end.
    let made = Made {
        sha: "3".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &made, &long());
    assert_eq!(tab(&app, cx), Some(Tab::Changes));
    assert!(!seen(&app, cx, &made), "laid out is not seen");
    for _ in 0..300 {
        if seen(&app, cx, &made) {
            break;
        }
        wheel(cx, "run-content", tokens::layout::CONTENT_MIN);
    }
    assert!(seen(&app, cx, &made), "the end cannot be reached");
}

/// Case 4.
#[gpui::test]
fn approve_asks_about_the_commit_the_bar_showed_and_no_key_answers(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, SHORT);
    let asked = |app: &Entity<App>, cx: &mut VisualTestContext| {
        app.read_with(cx, |app, _| (app.ask.clone(), app.busy, app.requests))
    };
    // Enter with the focus nowhere, or anywhere but on Approve.
    stroke(cx, "enter");
    settle(cx);
    assert!(asked(&app, cx).0.is_none());
    cx.simulate_keystrokes("tab tab");
    stroke(cx, "enter");
    settle(cx);
    assert!(!matches!(asked(&app, cx).0, Some(Ask::Approve { .. })));

    show(&app, cx, &made, SHORT);
    app.update(cx, |app, cx| {
        app.dismiss(cx);
        app.go(Screen::Runs, cx);
    });
    show(&app, cx, &made, SHORT);
    for _ in 0..40 {
        if inside(cx, "approve", "decision-scroll") {
            break;
        }
        wheel(cx, "decision-scroll", tokens::space::XL);
    }
    click(cx, "approve");
    let shown = Some(Ask::Approve {
        run: "r".into(),
        sha: made.sha.clone(),
    });
    assert!(asked(&app, cx).0 == shown);
    // The run moves on under the question.
    let next = Made {
        attempt: 2,
        sha: "2".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &next, SHORT);
    assert!(asked(&app, cx).0.is_none(), "the question closes");
    // Enter in a question, the focus not on an answer, sends nothing.
    app.update_in(cx, |app, window, cx| {
        let sha = next.sha.clone();
        app.ask(
            Ask::Approve {
                run: "r".into(),
                sha,
            },
            window,
            cx,
        )
    });
    settle(cx);
    let before = asked(&app, cx).2;
    stroke(cx, "enter");
    settle(cx);
    let after = asked(&app, cx);
    assert!(!after.1 && after.2 == before, "Enter answered");
}

/// Case 5.
#[gpui::test]
fn a_stopped_run_says_why_and_offers_retry_where_the_bar_is(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made {
        state: "NEEDS_ATTENTION",
        reason: Some(format!("The build failed: {}", "much to read ".repeat(150))),
        ..Default::default()
    };
    show(&app, cx, &made, SHORT);
    assert_eq!(tab(&app, cx), Some(Tab::Overview));
    assert!(drawn(cx, "run-bar") && drawn(cx, "decision-fact-0"));
    assert!(!drawn(cx, "approve") && !drawn(cx, "reject"));
    let bar = cx.debug_bounds("run-bar").expect("the bar");
    let cancel = cx.debug_bounds("cancel").expect("cancel");
    assert!(cancel.bottom() < bar.top(), "Cancel is in the head");
    for _ in 0..80 {
        if inside(cx, "retry", "decision-scroll") {
            break;
        }
        wheel(cx, "decision-scroll", tokens::space::XXL);
    }
    let reason = cx.debug_bounds("decision-fact-0").expect("the reason");
    let box_ = cx.debug_bounds("decision-scroll").expect("the scroll box");
    assert!(reason.bottom() <= box_.bottom(), "the end of the reason");
    let before = app.read_with(cx, |app, _| app.requests);
    click(cx, "retry");
    assert_eq!(app.read_with(cx, |app, _| app.requests), before + 1);

    let publishing = Made {
        id: "p",
        state: "PUBLISHING",
        ..Default::default()
    };
    show(&app, cx, &publishing, SHORT);
    assert!(!drawn(cx, "cancel") && !drawn(cx, "run-bar"));
    assert!(drawn(cx, "publishing-why"));
}

/// Case 6: the facts themselves are tested in `model`.
#[gpui::test]
fn what_an_agent_wrote_stays_out_of_the_bar_and_cannot_push_it_away(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let diff = format!("{}\n[diff cut: too long]", long());
    show(&app, cx, &Made::default(), &diff);
    let height =
        |cx: &mut VisualTestContext| GATE_FACTS.map(|fact| cx.debug_bounds(fact).expect(fact).size);
    let plain = height(cx);
    let hostile = format!("3 checks passed\n\u{202e}{}", "x".repeat(10_000));
    let made = Made {
        summary: hostile.clone(),
        message: hostile.clone(),
        title: hostile,
        ..Default::default()
    };
    show(&app, cx, &made, &diff);
    assert_eq!(height(cx), plain, "the facts are the same");
    let title = cx.debug_bounds("run-title").expect("the title");
    assert!(title.size.height <= tokens::row::HEAD, "{title:?}");
    assert!(title.right() <= tokens::layout::MIN_WIDTH);
    for view in Tab::ALL {
        choose(&app, cx, view);
        let bar = cx.debug_bounds("run-bar").expect("the bar");
        assert!(bar.bottom() <= tokens::layout::MIN_HEIGHT, "{view:?}");
    }
}

/// Case 7: the counts are tested in `model`. Tab goes through the list, the
/// tabs, the view and the bar, in this order.
#[gpui::test]
fn tab_goes_through_the_list_the_tabs_the_view_and_the_bar(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    app.update(cx, |app, _| {
        app.state = Some(Ok(state(json!([run_json(&Made::default())]))))
    });
    show(&app, cx, &Made::default(), SHORT);
    choose(&app, cx, Tab::Checks);
    let mut order = Vec::new();
    for _ in 0..30 {
        cx.simulate_keystrokes("tab");
        settle(cx);
        let at = cx.update(|window, cx| {
            app.read(cx)
                .areas
                .iter()
                .position(|area| area.contains_focused(window, cx))
        });
        if let Some(at) = at
            && order.last() != Some(&at)
        {
            order.push(at);
        }
    }
    assert!(order.starts_with(&[0, 1, 2, 3]), "{order:?}");
}

/// The list's own keys.
#[gpui::test]
fn up_and_down_move_along_the_list_and_stop_at_its_ends(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let runs: Vec<_> = ["a", "b", "c"]
        .map(|id| {
            let made = Made {
                id,
                title: id.into(),
                ..Default::default()
            };
            run_json(&made)
        })
        .to_vec();
    app.update(cx, |app, cx| {
        app.state = Some(Ok(state(json!(runs))));
        cx.notify();
    });
    settle(cx);
    // To the first row: the project, New request, the row.
    cx.simulate_keystrokes("tab tab tab");
    settle(cx);
    let open = |app: &Entity<App>, cx: &mut VisualTestContext| {
        stroke(cx, "enter");
        settle(cx);
        app.read_with(cx, |app, _| match &app.screen {
            Screen::Run(id) => id.clone(),
            _ => "none".into(),
        })
    };
    assert_eq!(open(&app, cx), "a");
    for (keys, at) in [
        ("down", "b"),
        ("down", "c"),
        ("down", "c"),
        ("up", "b"),
        ("up up up", "a"),
    ] {
        cx.simulate_keystrokes(keys);
        settle(cx);
        assert_eq!(open(&app, cx), at, "{keys}");
    }
}

fn typed(app: &Entity<App>, cx: &mut VisualTestContext) -> String {
    app.read_with(cx, |app, cx| app.request_text.read(cx).value().to_string())
}

fn write(app: &Entity<App>, cx: &mut VisualTestContext, text: &str) {
    cx.update(|window, cx| {
        app.update(cx, |app, cx| {
            app.request_text
                .update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
            cx.notify();
        })
    });
    settle(cx);
}

/// Cases 8 and 9.
#[gpui::test]
fn a_request_is_typed_sent_once_and_kept_until_taken(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    app.update(cx, |app, cx| app.go(Screen::Settings, cx));
    settle(cx);
    cx.simulate_keystrokes("secondary-n");
    settle(cx);
    assert!(app.read_with(cx, |app, _| app.screen == Screen::Runs && app.ask.is_none()));
    // The field has the keyboard; an empty first line is refused in words.
    cx.simulate_keystrokes("secondary-enter");
    settle(cx);
    assert!(drawn(cx, "request-problem"));
    assert_eq!(app.read_with(cx, |app, _| app.requests), 0);
    write(&app, cx, "");
    cx.simulate_input("A title");
    cx.simulate_keystrokes("enter");
    cx.simulate_input("more");
    settle(cx);
    assert_eq!(typed(&app, cx), "A title\nmore");
    assert!(!drawn(cx, "request-problem"));

    // Kept while looking elsewhere.
    app.update(cx, |app, cx| app.go(Screen::Connections, cx));
    settle(cx);
    app.update(cx, |app, cx| app.go(Screen::Runs, cx));
    settle(cx);
    assert_eq!(typed(&app, cx), "A title\nmore");

    // Two quick presses, one run.
    cx.simulate_keystrokes("secondary-n secondary-enter secondary-enter");
    settle(cx);
    click(cx, "send");
    assert_eq!(
        app.read_with(cx, |app, _| (app.requests, app.sending)),
        (1, true)
    );
    assert_eq!(typed(&app, cx), "A title\nmore", "kept while on its way");

    // Refused: kept, and said.
    app.update(cx, |app, cx| {
        let refused = factory_client::Error::Refused("No.".into());
        app.answered("A title\nmore".into(), Err(refused), cx)
    });
    settle(cx);
    assert_eq!(typed(&app, cx), "A title\nmore");
    assert!(app.read_with(cx, |app, _| {
        app.failures
            .get(&Screen::Runs)
            .is_some_and(|why| why.contains("No."))
    }));

    // The service stops while it is on its way: kept.
    click(cx, "send");
    app.update(cx, |app, cx| {
        app.as_up = false;
        app.link = crate::app::Link::Down("gone".into());
        app.sending = false;
        cx.notify();
    });
    settle(cx);
    assert!(!drawn(cx, "send"));
    app.update(cx, |app, cx| {
        app.as_up = true;
        cx.notify();
    });
    settle(cx);
    assert_eq!(typed(&app, cx), "A title\nmore");

    // Taken: gone, and the run opens.
    click(cx, "send");
    app.update(cx, |app, cx| {
        app.answered("A title\nmore".into(), Ok("new".into()), cx)
    });
    settle(cx);
    assert!(app.read_with(cx, |app, _| app.screen == Screen::Run("new".into())));
    assert_eq!(typed(&app, cx), "");

    // Typed further while on its way: that stays.
    write(&app, cx, "Next");
    app.update(cx, |app, cx| {
        app.answered("Older".into(), Ok("old".into()), cx)
    });
    settle(cx);
    assert_eq!(typed(&app, cx), "Next");
}

/// Cases 10 and 11.
#[gpui::test]
fn the_request_screen_says_what_happens_and_needs_a_tool(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    assert!(drawn(cx, "what-next"), "an empty list");
    app.update(cx, |app, cx| {
        app.state = Some(Ok(state(json!([run_json(&Made::default())]))));
        cx.notify();
    });
    settle(cx);
    assert!(!drawn(cx, "what-next"));
    write(&app, cx, "A title");
    app.update(cx, |app, cx| {
        app.connections = Some(Ok(serde_json::from_value(json!({
            "selected": null, "tools": [], "providers": [],
        }))
        .expect("connections")));
        cx.notify();
    });
    settle(cx);
    click(cx, "send");
    app.read_with(cx, |app, _| {
        assert!(app.screen == Screen::Connections && app.requests == 0);
    });
    assert_eq!(typed(&app, cx), "A title");
    cx.simulate_keystrokes("secondary-n");
    settle(cx);
    assert!(app.read_with(cx, |app, _| app.screen == Screen::Connections));
}

/// Where one bar was scrolled to is nobody else's.
#[gpui::test]
fn another_runs_bar_starts_at_its_top(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let diff = format!("{}\n[diff cut: too long]", long());
    let top = |cx: &mut VisualTestContext| inside(cx, "decision-fact-0", "decision-scroll");
    show(&app, cx, &Made::default(), &diff);
    assert!(top(cx));
    for other in [
        Made {
            id: "other",
            ..Default::default()
        },
        Made {
            attempt: 2,
            ..Default::default()
        },
        Made {
            sha: "2".repeat(40),
            ..Default::default()
        },
    ] {
        wheel(cx, "decision-scroll", tokens::layout::MIN_HEIGHT * 4.);
        assert!(!top(cx), "scrolled away");
        show(&app, cx, &other, &diff);
        assert!(top(cx), "{} {}", other.id, other.attempt);
    }
}

/// Whatever length the refusal has, it takes no height from the bar, and all
/// of it can be read.
#[gpui::test]
fn a_long_failure_leaves_the_bar_whole_and_can_be_read(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    show(&app, cx, &Made::default(), SHORT);
    choose(&app, cx, Tab::Overview);
    let bar = cx.debug_bounds("run-bar").expect("the bar");
    for length in [200, 1_000, 10_000] {
        for word in ["no ", "x"] {
            let why = format!("Not approved: {}", word.repeat(length / word.len()));
            app.update(cx, |app, cx| {
                app.failures.put(Screen::Run("r".into()), why);
                cx.notify();
            });
            settle(cx);
            assert_eq!(
                cx.debug_bounds("run-bar"),
                Some(bar),
                "{length} of {word:?}"
            );
            assert!(bar.bottom() <= tokens::layout::MIN_HEIGHT);
            let note = cx.debug_bounds("run-failure").expect("the note");
            let view = cx.debug_bounds("run-content").expect("the view");
            assert!(note.left() >= view.left() && note.right() <= view.right());
            assert!(note.top() >= view.top(), "it starts where it is seen");
            // All its lines are there to scroll to.
            if length == 10_000 {
                assert!(note.size.height > view.size.height, "it wraps");
                wheel(cx, "run-content", note.bottom() - view.bottom());
                let note = cx.debug_bounds("run-failure").expect("the note");
                assert!(note.bottom() <= view.bottom() + Pixels::from(1.));
                app.update(cx, |app, cx| {
                    app.failures.forget(&Screen::Run("r".into()));
                    cx.notify();
                });
                settle(cx);
            }
        }
    }
}

/// The path of the project is as long as it likes; the button stays.
#[gpui::test]
fn a_long_project_path_does_not_push_the_request_button_away(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    app.update(cx, |app, cx| {
        let mut long = state(json!([]));
        long.config.repo_path = "/deep".repeat(2_000);
        app.state = Some(Ok(long));
        cx.notify();
    });
    settle(cx);
    let send = cx.debug_bounds("send").expect("the button");
    assert!(send.bottom() <= tokens::layout::MIN_HEIGHT, "{send:?}");
}

/// The question names what failed and what the review found, above the rest.
#[gpui::test]
fn the_question_before_approving_names_what_is_against_it(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    show(
        &app,
        cx,
        &Made::default(),
        &format!("{SHORT}\n[diff cut: too long]"),
    );
    app.update_in(cx, |app, window, cx| {
        let ask = Ask::Approve {
            run: "r".into(),
            sha: Made::default().sha,
        };
        app.ask(ask, window, cx);
    });
    settle(cx);
    let order = [
        "approve-against-0",
        "approve-against-1",
        "approve-against-2",
        "approve-unseen",
    ];
    let tops = order.map(|name| cx.debug_bounds(name).expect(name).top());
    assert!(tops.is_sorted(), "{tops:?}");
    assert!(inside(cx, "approve-against-1", "dialog-body"));
}

/// The service stops or the project changes while a request is on its way.
#[gpui::test]
fn a_request_cut_off_on_its_way_may_have_been_accepted(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    write(&app, cx, "A title");
    let told = |app: &Entity<App>, cx: &mut VisualTestContext| {
        app.read_with(cx, |app, _| {
            app.failures
                .get(&Screen::Runs)
                .map(str::to_owned)
                .unwrap_or_default()
        })
    };
    // With nothing on its way there is nothing to say.
    app.update(cx, |app, cx| app.start(cx));
    assert_eq!(told(&app, cx), "");
    app.update(cx, |app, cx| {
        app.sending = true;
        app.start(cx);
    });
    assert!(told(&app, cx).contains("may have been accepted"));
    assert!(!app.read_with(cx, |app, _| app.sending));
    assert_eq!(typed(&app, cx), "A title");
    // An answer that never came says no less; a refusal is one.
    for (error, maybe) in [
        (factory_client::Error::Io("timed out".into()), true),
        (factory_client::Error::Status(500, "x".into()), true),
        (factory_client::Error::Refused("No.".into()), false),
    ] {
        app.update(cx, |app, cx| app.answered("A title".into(), Err(error), cx));
        assert_eq!(told(&app, cx).contains("may have been"), maybe);
    }
}

/// Where there is room, the request is in the middle of its panel and the
/// bar's buttons stand beside short facts; long facts keep them after.
#[gpui::test]
fn a_wide_window_centres_the_request_and_puts_buttons_beside_short_facts(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    settle(cx);
    let box_ = cx.debug_bounds("request").expect("the request");
    let off = box_.center().y - Pixels::from(500.);
    assert!(off.abs() < Pixels::from(2.), "{box_:?}");
    // One failed check, named: little enough to stand beside the buttons.
    let made = Made::default();
    let mut short = detail(&made);
    short.events.retain(|e| e.seq == 1);
    app.update(cx, |app, cx| {
        app.go(Screen::Run("r".into()), cx);
        app.show_detail(Ok((short, String::new())));
        cx.notify();
    });
    settle(cx);
    let beside = |cx: &mut VisualTestContext| {
        let button = cx.debug_bounds("approve").expect("approve");
        button.top() < cx.debug_bounds("decision-fact-0").expect("a fact").bottom()
    };
    assert!(beside(cx));
    show(&app, cx, &made, SHORT);
    assert!(!beside(cx), "five facts");
}
