//! A run that was asked for in Paperclip: its task's name, Paperclip's state
//! from anywhere, and the way back to the task.

use super::run_and_request::*;
use super::*;
use crate::app::Tab;

const BOARD: &str = "http://127.0.0.1:3100";

fn source(label: &str) -> serde_json::Value {
    json!({ "kind": "paperclip", "taskId": "t", "label": label })
}

/// The list with this one run in it, asked for by the task `label`.
fn listed(app: &Entity<App>, cx: &mut VisualTestContext, made: &Made, label: Option<&str>) {
    let mut run = json!({
        "id": made.id, "title": made.title, "description": "", "state": made.state,
        "attempt": made.attempt, "triesUsed": 0, "createdAt": "", "updatedAt": "",
    });
    if let Some(label) = label {
        run["source"] = source(label);
    }
    app.update(cx, |app, cx| {
        app.state = Some(Ok(state(json!([run]))));
        cx.notify();
    });
    settle(cx);
}

/// The run open, with its task.
fn opened(app: &Entity<App>, cx: &mut VisualTestContext, made: &Made, label: &str) {
    listed(app, cx, made, Some(label));
    let mut detail = detail(made);
    detail.run.source = serde_json::from_value(source(label)).ok();
    app.update(cx, |app, cx| {
        let screen = Screen::Run(detail.run.id.clone());
        if app.screen != screen {
            app.go(screen, cx);
        }
        app.show_detail(Ok((detail, SHORT.into())));
        cx.notify();
    });
    settle(cx);
}

fn paperclip(app: &Entity<App>, cx: &mut VisualTestContext, state: &str) {
    let status = serde_json::from_value(json!(
        { "state": state, "url": BOARD, "version": null, "detail": null, "install": null }
    ))
    .expect("a status");
    app.update(cx, |app, cx| {
        app.paperclip_is(Ok(status));
        cx.notify();
    });
    settle(cx);
}

fn press(cx: &mut VisualTestContext, name: &'static str) {
    let at = cx.debug_bounds(name).expect(name).center();
    cx.simulate_click(at, Default::default());
    settle(cx);
}

#[gpui::test]
fn whatever_a_task_is_called_it_takes_one_short_line_beside_the_state(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT));
    let made = Made::default();
    listed(&app, cx, &made, None);
    assert!(!drawn(cx, "row-task"));
    let alone = cx.debug_bounds("row-state").expect("the state").size;
    opened(&app, cx, &made, "HYP-4");
    let short = cx.debug_bounds("row-task").expect("the task").size;
    let short_in_head = cx.debug_bounds("run-task").expect("the task").size;
    let in_head = cx.debug_bounds("run-state").expect("the state").size;
    // A short name is never cut to make room: it goes under the state.
    opened(&app, cx, &made, "HYP-4");
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    settle(cx);
    let wide = cx.debug_bounds("row-task").expect("the task").size.width;
    assert_eq!(short.width, wide, "cut in the smallest window");
    cx.simulate_resize(size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT));
    settle(cx);
    // Any other name is not shown in a chip: what stands for it has one size.
    opened(&app, cx, &made, "");
    let unnamed = cx.debug_bounds("row-task").expect("the task").size;
    let unnamed_in_head = cx.debug_bounds("run-task").expect("the task").size;
    let long = "HYP-".repeat(200);
    let breaks = "HYP\n\n4\nPublished";
    for label in [long.as_str(), breaks, "HYP-\u{202E}4", "Published", "hyp-4"] {
        opened(&app, cx, &made, label);
        for (state, size) in [("row-state", alone), ("run-state", in_head)] {
            assert_eq!(cx.debug_bounds(state).expect(state).size, size, "{label:?}");
        }
        for (name, unnamed) in [("row-task", unnamed), ("run-task", unnamed_in_head)] {
            let task = cx.debug_bounds(name).expect(name);
            assert_eq!(task.size, unnamed, "{name} {label:?}");
            assert_eq!(
                task.size.height,
                short.height.max(short_in_head.height).min(unnamed.height)
            );
            assert!(
                task.size.width <= tokens::layout::CHIP_MAX,
                "{name} {label:?}"
            );
            assert!(
                task.right() <= tokens::layout::MIN_WIDTH,
                "{name} {label:?}"
            );
        }
        assert!(
            cx.debug_bounds("row-task").unwrap().right()
                <= cx.debug_bounds("run-title").unwrap().left()
        );
    }
}

#[gpui::test]
fn the_list_says_what_an_installed_paperclip_does_and_leads_to_it(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    assert!(!drawn(cx, "nav-paperclip"), "not known yet");
    for (state, said) in [
        ("starting", true),
        ("on", true),
        ("failed", true),
        ("off", false),
        ("missing", false),
        ("stopping", false),
    ] {
        paperclip(&app, cx, state);
        assert_eq!(drawn(cx, "nav-paperclip"), said, "{state}");
    }
    paperclip(&app, cx, "failed");
    press(cx, "nav-paperclip");
    app.read_with(cx, |app, _| assert!(app.screen == Screen::Connections));
    app.update(cx, |app, cx| {
        app.paperclip_is(Err("late".into()));
        cx.notify();
    });
    settle(cx);
    assert!(!drawn(cx, "nav-paperclip"), "not known");
}

#[gpui::test]
fn the_task_is_opened_on_paperclips_board_only_while_it_is_on(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    let made = Made::default();
    opened(&app, cx, &made, "HYP-4");
    choose(&app, cx, Tab::Overview);
    assert!(!drawn(cx, "open-task"), "not known yet");
    for state in ["off", "starting", "failed", "missing"] {
        paperclip(&app, cx, state);
        assert!(!drawn(cx, "open-task"), "{state}");
    }
    paperclip(&app, cx, "on");
    press(cx, "open-task");
    assert_eq!(
        cx.opened_url().as_deref(),
        Some("http://127.0.0.1:3100/HYP/issues/HYP-4")
    );
    // A name that is no short name leads to the board and nowhere else.
    opened(&app, cx, &made, "../../x?token=1");
    press(cx, "open-task");
    assert_eq!(cx.opened_url().as_deref(), Some(BOARD));
}

/// The window's half of the whole way: the task's run is in the list with its
/// name, waits, is approved by the person alone, and keeps its name published.
#[gpui::test]
fn a_task_s_run_is_seen_waiting_approved_by_the_person_and_published(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    let made = Made::default();
    listed(&app, cx, &made, Some("HYP-4"));
    assert!(drawn(cx, "row-task"));
    opened(&app, cx, &made, "HYP-4");
    paperclip(&app, cx, "on");
    app.read_with(cx, |app, _| {
        assert_eq!(app.requests, 0, "nothing by itself")
    });
    press(cx, "approve");
    app.update(cx, |app, cx| app.confirm(cx));
    app.read_with(cx, |app, _| assert_eq!(app.requests, 1));
    let done = Made {
        state: "DONE",
        ..Default::default()
    };
    opened(&app, cx, &done, "HYP-4");
    assert!(drawn(cx, "row-task") && drawn(cx, "run-task") && !drawn(cx, "approve"));
}

/// All tabs, sizes and names: the state and the bar's buttons keep their place.
#[gpui::test]
fn no_name_moves_the_state_the_warnings_or_the_buttons(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made {
        title: "\u{FDFD}W".repeat(100),
        ..Default::default()
    };
    let tall = "\u{FDFD}".repeat(100);
    let zalgo = "e\u{0301}\u{0302}\u{0303}".repeat(25);
    for (w, h) in [(800., 560.), (1000., 600.), (1600., 1000.)] {
        cx.simulate_resize(size(Pixels::from(w), Pixels::from(h)));
        listed(&app, cx, &made, None);
        for state in [
            "AWAITING_APPROVAL",
            "NEEDS_ATTENTION",
            "PUBLISHING",
            "BUILDING",
        ] {
            let made = Made {
                state,
                title: made.title.clone(),
                reason: Some("why ".repeat(500)),
                ..Default::default()
            };
            for label in [
                "HYP-4",
                "W",
                &"W".repeat(100),
                &tall,
                &zalgo,
                "Waiting for approval",
                &"\u{202E}".repeat(100),
                &"\u{1F600}".repeat(50),
            ] {
                opened(&app, cx, &made, label);
                for tab in Tab::ALL {
                    choose(&app, cx, tab);
                    let state_at = cx.debug_bounds("run-state").expect("state");
                    assert!(
                        state_at.right() <= Pixels::from(w) && state_at.bottom() <= Pixels::from(h)
                    );
                    let content = cx.debug_bounds("run-content").expect("content");
                    assert!(
                        content.size.height >= tokens::layout::CONTENT_MIN,
                        "{w}x{h} {state} {label} {tab:?}: {content:?}"
                    );
                    if state == "AWAITING_APPROVAL" {
                        let bar = cx.debug_bounds("run-bar").expect("bar");
                        assert!(bar.bottom() <= Pixels::from(h), "{w}x{h} {label} {tab:?}");
                        for _ in 0..40 {
                            if inside(cx, "approve", "decision-scroll") {
                                break;
                            }
                            wheel(cx, "decision-scroll", tokens::space::XL);
                        }
                        assert!(
                            inside(cx, "approve", "decision-scroll")
                                && inside(cx, "reject", "decision-scroll"),
                            "{w}x{h} {label} {tab:?}"
                        );
                    }
                    for name in ["row-task", "row-state"] {
                        let at = cx.debug_bounds(name).expect(name);
                        assert!(
                            at.right() <= cx.debug_bounds("run-title").unwrap().left(),
                            "{name} {label}"
                        );
                    }
                }
            }
        }
    }
}

/// A name, however long, takes nothing from the warnings in the smallest window.
#[gpui::test]
fn a_name_takes_no_height_from_the_warnings(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT));
    let made = Made::default();
    let seen = ["", &"W".repeat(100)].map(|label| {
        opened(&app, cx, &made, label);
        choose(&app, cx, Tab::Changes);
        let facts = GATE_FACTS
            .iter()
            .filter(|f| drawn(cx, f) && inside(cx, f, "decision-scroll"))
            .count();
        let height =
            |cx: &mut VisualTestContext, name| cx.debug_bounds(name).expect(name).size.height;
        (
            facts,
            height(cx, "decision-scroll"),
            height(cx, "run-content"),
        )
    });
    assert_eq!(seen[0], seen[1]);
}
