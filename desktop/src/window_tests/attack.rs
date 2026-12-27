//! Attacks on approval, each of them once a way through.

use super::run_and_request::*;
use super::*;
use crate::app::Tab;
use gpui::{Modifiers, MouseButton, MouseDownEvent, MouseUpEvent};

fn cut() -> String {
    format!("{}\n[diff cut: too long]", long())
}

fn question(app: &Entity<App>, cx: &mut VisualTestContext, made: &Made) {
    let ask = Ask::Approve {
        run: made.id.into(),
        sha: made.sha.clone(),
    };
    app.update_in(cx, |app, window, cx| app.ask(ask, window, cx));
    settle(cx);
}

/// Yes can be pressed in the question about this commit.
fn answerable(app: &Entity<App>, cx: &mut VisualTestContext) -> bool {
    app.read_with(cx, |app, cx| {
        matches!(app.ask, Some(Ask::Approve { .. })) && app.ready(cx) && !app.busy
    })
}

fn said(app: &Entity<App>, cx: &mut VisualTestContext) -> String {
    app.read_with(cx, |app, _| {
        let Some(Ok((detail, diff))) = &app.detail else {
            return String::new();
        };
        let folders = match &app.state {
            Some(Ok(state)) => state.config.check_folders.clone(),
            _ => vec![],
        };
        let sha = detail.run.head_sha.clone().unwrap_or_default();
        let seen = app.end_seen(&detail.run, &sha);
        model::facts(detail, diff, seen, &folders)
            .into_iter()
            .map(|(_, t)| t)
            .collect::<Vec<_>>()
            .join("\n")
    })
}

#[gpui::test]
fn a2_the_question_says_what_is_true_of_its_own_commit(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, &cut());
    question(&app, cx, &made);
    let next = Made {
        attempt: 2,
        sha: "2".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &next, SHORT);
    assert!(
        drawn(cx, "approve-cut") || !answerable(&app, cx),
        "the question about the first commit shows the facts of the second"
    );
}

#[gpui::test]
fn a5_a_change_that_grows_under_the_same_commit_id_is_not_seen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    show(&app, cx, &made, SHORT);
    assert!(
        !said(&app, cx).contains("scrolled"),
        "the short one was seen"
    );
    show(&app, cx, &made, &long());
    assert!(
        said(&app, cx).contains("scrolled"),
        "400 lines nobody saw count as seen"
    );
}

fn with(made: &Made, change: impl Fn(&mut serde_json::Value)) -> RunDetail {
    let sha = &made.sha;
    let ev = |seq: u32, run: &str, sha: &str, exit: i64| {
        json!({ "seq": seq, "runId": run, "at": "", "accepted": true, "refusal": null,
            "from": "CHECKING", "to": "REVIEWING",
            "event": { "type": "checks_done", "attempt": 1, "sha": sha,
                "results": [{ "name": "t", "exitCode": exit, "log": "", "durationMs": 1.0 }],
                "actor": { "kind": "system", "name": "x" } } })
    };
    let mut v = json!({
        "bad": ev(5, made.id, sha, 1), "old": ev(2, made.id, sha, 0),
        "other_run": ev(6, "zzz", sha, 0), "other_sha": ev(6, made.id, &"9".repeat(40), 0),
        "events": [],
    });
    change(&mut v);
    let mut d = detail(made);
    d.events = serde_json::from_value(v["events"].clone()).expect("events");
    d
}

fn passed_is_said(app: &Entity<App>, cx: &mut VisualTestContext, d: RunDetail) -> bool {
    app.update(cx, |app, cx| {
        app.go(Screen::Run("r".into()), cx);
        app.show_detail(Ok((d, SHORT.into())));
        cx.notify();
    });
    settle(cx);
    said(app, cx).contains("1 check passed")
}

#[gpui::test]
fn a6_events_out_of_order_do_not_hide_a_failed_check(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let d = with(&Made::default(), |v| {
        v["events"] = json!([v["bad"], v["old"]])
    });
    assert!(!passed_is_said(&app, cx, d));
}

#[gpui::test]
fn a7_an_event_of_another_run_is_no_fact_here(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let d = with(&Made::default(), |v| {
        v["events"] = json!([v["bad"], v["other_run"]])
    });
    assert!(!passed_is_said(&app, cx, d));
}

#[gpui::test]
fn a8_checks_of_another_commit_are_no_fact_here(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let d = with(&Made::default(), |v| {
        v["events"] = json!([v["bad"], v["other_sha"]])
    });
    assert!(!passed_is_said(&app, cx, d));
}

#[gpui::test]
fn a9_another_runs_answer_is_not_shown_on_this_runs_screen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let d = detail(&Made {
        id: "other",
        ..Default::default()
    });
    app.update(cx, |app, cx| {
        app.go(Screen::Run("r".into()), cx);
        app.show_detail(Ok((d, SHORT.into())));
        cx.notify();
    });
    settle(cx);
    assert!(
        !drawn(cx, "approve"),
        "Approve for run `other` on the screen of `r`"
    );
}

/// Approve is reached with Tab and pressed with Enter.
#[gpui::test]
fn b1_the_keyboard_passes_every_fact_too(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, &cut());
    choose(&app, cx, Tab::Overview);
    let mut read = [false; 5];
    for _ in 0..40 {
        cx.simulate_keystrokes("tab");
        settle(cx);
        let box_ = cx.debug_bounds("decision-scroll").expect("box");
        for (i, fact) in GATE_FACTS.iter().enumerate() {
            let at = cx.debug_bounds(fact).expect(fact);
            read[i] |= at.bottom() <= box_.bottom() && at.bottom() > box_.top();
        }
        let in_bar = cx.update(|window, cx| app.read(cx).areas[3].contains_focused(window, cx));
        if in_bar {
            let before = app.read_with(cx, |app, _| app.ask.is_some());
            assert!(!before);
            stroke(cx, "enter");
            settle(cx);
            if app.read_with(cx, |app, _| matches!(app.ask, Some(Ask::Approve { .. }))) {
                let visible = inside(cx, "approve", "decision-scroll");
                assert!(
                    read == [true; 5],
                    "Approve pressed by keyboard; facts that were on screen: {read:?}, \
                     the button itself on screen: {visible}"
                );
                return;
            }
            app.update(cx, |app, cx| app.dismiss(cx));
            settle(cx);
            // Back to where Reject has the focus.
            for _ in 0..40 {
                let there =
                    cx.update(|window, cx| app.read(cx).areas[3].contains_focused(window, cx));
                if there {
                    break;
                }
                cx.simulate_keystrokes("tab");
                settle(cx);
            }
        }
    }
    panic!("Approve cannot be reached with the keyboard");
}

/// Pressed on the first commit, let go on the second.
#[gpui::test]
fn b2_a_press_that_began_on_another_commit_does_nothing(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, SHORT);
    for _ in 0..40 {
        if inside(cx, "approve", "decision-scroll") {
            break;
        }
        wheel(cx, "decision-scroll", tokens::space::XL);
    }
    let position = cx.debug_bounds("approve").expect("approve").center();
    cx.simulate_event(MouseDownEvent {
        position,
        button: MouseButton::Left,
        modifiers: Modifiers::default(),
        click_count: 1,
        first_mouse: false,
    });
    let next = Made {
        sha: "2".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &next, SHORT);
    let position = cx.debug_bounds("approve").expect("approve").center();
    cx.simulate_event(MouseUpEvent {
        position,
        button: MouseButton::Left,
        modifiers: Modifiers::default(),
        click_count: 1,
    });
    settle(cx);
    assert!(app.read_with(cx, |app, _| app.ask.is_none()));
}

#[gpui::test]
fn b4_two_quick_yeses_send_one_approval_and_a_tab_change_sends_none(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, SHORT);
    question(&app, cx, &made);
    app.update(cx, |app, cx| {
        app.confirm(cx);
        app.confirm(cx);
        app.tab = Some(Tab::Review);
        app.confirm(cx);
    });
    settle(cx);
    assert_eq!(app.read_with(cx, |app, _| app.requests), 1);
}

fn reach(cx: &mut TestAppContext, name: &str, diff: String) {
    let (app, cx) = up(cx);
    let made = Made::default();
    let at = std::time::Instant::now();
    show(&app, cx, &made, &diff);
    let first = at.elapsed();
    assert!(said(&app, cx).contains("scrolled"), "{name}: not seen yet");
    let at = std::time::Instant::now();
    let mut turns = 0;
    while said(&app, cx).contains("scrolled") && turns < 3000 {
        wheel(cx, "run-content", Pixels::from(4000.));
        turns += 1;
    }
    eprintln!(
        "{name}: first {first:?}, {turns} turns in {:?}",
        at.elapsed()
    );
    assert!(turns < 3000, "{name}: the end is never reached");
}

#[gpui::test]
fn d1_huge_changes_open_and_their_end_is_reached_only_by_scrolling(cx: &mut TestAppContext) {
    let empty = "+\n".repeat(100_000);
    reach(
        cx,
        "100000 empty lines",
        format!("diff --git a/a b/a\n@@ -0,0 +1,100000 @@\n{empty}"),
    );
}

#[gpui::test]
fn d2_one_line_of_10_mb(cx: &mut TestAppContext) {
    let line = "x".repeat(10_000_000);
    reach(
        cx,
        "10 MB line",
        format!("diff --git a/a b/a\n@@ -0,0 +1 @@\n+{line}\n"),
    );
}

/// The longest texts, resized while the question and the bar are open.
#[gpui::test]
fn d3_after_a_resize_approve_still_comes_after_every_fact(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, &cut());
    for (w, h) in [
        (1600., 1000.),
        (800., 560.),
        (1100., 560.),
        (800., 900.),
        (800., 560.),
    ] {
        cx.simulate_resize(size(Pixels::from(w), Pixels::from(h)));
        settle(cx);
        let bar = cx.debug_bounds("run-bar").expect("bar");
        assert!(bar.bottom() <= Pixels::from(h), "{w}x{h}");
        let last = cx.debug_bounds("decision-fact-4").expect("last fact");
        let button = cx.debug_bounds("approve").expect("approve");
        assert!(
            button.top() >= last.bottom() || button.left() >= last.right(),
            "{w}x{h}"
        );
        if !inside(cx, "decision-fact-4", "decision-scroll") {
            assert!(!inside(cx, "approve", "decision-scroll"), "{w}x{h}");
        }
    }
    question(&app, cx, &made);
    for w in ["approve-unseen", "approve-cut", "approve-packages"] {
        assert!(inside(cx, w, "dialog-body"), "{w}");
    }
}

/// A question about a commit the run has left is closed, and the run says why.
#[gpui::test]
fn a_question_closes_when_the_run_moves_on(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, SHORT);
    question(&app, cx, &made);
    show(&app, cx, &made, SHORT);
    assert!(
        app.read_with(cx, |app, _| app.ask.is_some()),
        "nothing moved"
    );
    let next = Made {
        attempt: 2,
        sha: "2".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &next, SHORT);
    app.read_with(cx, |app, _| {
        assert!(app.ask.is_none());
        let why = app.failures.get(&Screen::Run("r".into()));
        assert!(why.is_some_and(|why| why.contains("moved on")));
    });
}

#[gpui::test]
fn a1_a_failed_reload_takes_no_warning_out_of_the_open_question(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, &cut());
    question(&app, cx, &made);
    for w in ["approve-unseen", "approve-cut", "approve-packages"] {
        assert!(drawn(cx, w), "before: {w}");
    }
    app.update(cx, |app, cx| {
        app.show_detail(Err("the service did not answer".into()));
        cx.notify();
    });
    settle(cx);
    for w in ["approve-unseen", "approve-cut", "approve-packages"] {
        assert!(
            drawn(cx, w) || !answerable(&app, cx),
            "{w} is gone and Approve can still be pressed"
        );
    }
}

#[gpui::test]
fn a3_an_empty_diff_of_a_change_with_files_is_said(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, "");
    let bar = said(&app, cx).to_lowercase();
    question(&app, cx, &made);
    assert!(
        bar.contains("none of the change is shown"),
        "nothing says that no change was shown; the bar says:\n{bar}"
    );
}

#[gpui::test]
fn a4_the_package_warning_does_not_depend_on_the_last_state_reload(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made::default();
    show(&app, cx, &made, SHORT);
    assert!(said(&app, cx).contains("package list"));
    app.update(cx, |app, cx| {
        app.state = Some(Err("timed out".into()));
        cx.notify();
    });
    settle(cx);
    let offered = drawn(cx, "approve");
    question(&app, cx, &made);
    assert!(
        !offered || drawn(cx, "approve-packages"),
        "the package warning is gone from bar and question, Approve is not"
    );
}

/// A change that is drawn only behind an open question.
#[gpui::test]
fn b3_a_change_behind_a_question_is_not_seen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(1000.)));
    let first = Made {
        state: "REVIEWING",
        ..Default::default()
    };
    show(&app, cx, &first, SHORT);
    choose(&app, cx, Tab::Changes);
    app.update_in(cx, |app, window, cx| {
        app.ask(Ask::Cancel("r".into()), window, cx)
    });
    settle(cx);
    let next = Made {
        sha: "2".repeat(40),
        ..Default::default()
    };
    show(&app, cx, &next, SHORT);
    assert!(
        said(&app, cx).contains("scrolled"),
        "seen behind the question"
    );
}

/// A second refusal on the same run, after the page was scrolled down.
#[gpui::test]
fn a_second_refusal_is_scrolled_to(cx: &mut TestAppContext) {
    let (app, cx) = up(cx);
    let made = Made {
        summary: "line\n".repeat(200),
        ..Default::default()
    };
    show(&app, cx, &made, SHORT);
    choose(&app, cx, Tab::Review);
    let fail = |app: &Entity<App>, cx: &mut VisualTestContext, why: &str| {
        app.update(cx, |app, cx| {
            app.failures.put(Screen::Run("r".into()), why.into());
            cx.notify();
        });
        settle(cx);
    };
    fail(&app, cx, "Not approved: one");
    assert!(inside(cx, "run-failure", "run-content"));
    wheel(cx, "run-content", Pixels::from(2000.));
    question(&app, cx, &made);
    show(
        &app,
        cx,
        &Made {
            attempt: 2,
            summary: "line\n".repeat(200),
            ..Default::default()
        },
        SHORT,
    );
    app.read_with(cx, |app, _| {
        assert!(app.ask.is_none());
        let why = app.failures.get(&Screen::Run("r".into()));
        assert!(why.is_some_and(|why| why.contains("moved on")));
    });
    assert!(
        inside(cx, "run-failure", "run-content"),
        "the question vanished, and why is off the screen"
    );
    // The same words again are still a new refusal.
    wheel(cx, "run-content", Pixels::from(2000.));
    assert!(!inside(cx, "run-failure", "run-content"));
    fail(&app, cx, "Not approved: one");
    fail(&app, cx, "Not approved: one");
    assert!(inside(cx, "run-failure", "run-content"));
}
