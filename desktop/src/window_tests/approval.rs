//! What the approval question and the run's page say when something is not
//! known or not there.

use super::*;

const SHA: &str = "1111111111111111111111111111111111111111";
const SHORT: &str = "diff --git a/a b/a\n@@ -0,0 +1 @@\n+a";

fn detail() -> RunDetail {
    serde_json::from_value(json!({
        "run": {
            "id": "r", "title": "t", "description": "", "state": "AWAITING_APPROVAL",
            "attempt": 1, "triesUsed": 0, "baseSha": null, "branch": "factory/r",
            "worktreePath": null, "headSha": SHA, "checkedSha": SHA,
            "reviewedSha": SHA, "approvedSha": null, "feedback": null, "reason": null,
            "createdAt": "", "updatedAt": "",
        },
        "events": [{
            "seq": 1, "runId": "r", "at": "", "accepted": true, "refusal": null,
            "from": "building", "to": "checking",
            "event": { "type": "worker_exit", "attempt": 1, "exitCode": 0,
                       "changedFiles": ["package-lock.json"], "headSha": null, "log": "",
                       "use": null, "actor": { "kind": "system", "name": "x" } },
        }],
    }))
    .unwrap()
}

fn state() -> State {
    serde_json::from_value(json!({
        "config": {
            "repoPath": "/r", "baseBranch": "main", "checks": [], "protectedPaths": [],
            "checkFolders": ["node_modules"], "maxAttempts": 3, "maxActiveRuns": 1,
            "stageTimeoutMs": 1,
        },
        "runs": [],
    }))
    .unwrap()
}

/// The run's page with what the service said, on a window tall enough for all.
fn up<'a>(cx: &'a mut TestAppContext, diff: &str) -> (Entity<App>, &'a mut VisualTestContext) {
    let (app, cx) = open(cx, app);
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(2000.)));
    let diff = diff.to_owned();
    app.update(cx, |app, cx| {
        app.as_up = true;
        app.screen = Screen::Run("r".into());
        app.tab = Some(crate::app::Tab::Changes);
        app.state = Some(Ok(state()));
        app.detail = Some(Ok((detail(), diff)));
        cx.notify();
    });
    settle(cx);
    (app, cx)
}

fn ask(app: &Entity<App>, cx: &mut VisualTestContext, ask: Ask) {
    app.update_in(cx, |app, window, cx| app.ask(ask, window, cx));
    settle(cx);
}

fn approve() -> Ask {
    Ask::Approve {
        run: "r".into(),
        sha: SHA.into(),
    }
}

fn answerable(app: &Entity<App>, cx: &mut VisualTestContext) -> bool {
    app.read_with(cx, |app, cx| app.ready(cx))
}

fn drawn(cx: &mut VisualTestContext, name: &'static str) -> bool {
    cx.debug_bounds(name).is_some()
}

#[gpui::test]
fn a_failed_reload_of_the_run_leaves_nothing_to_approve(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    ask(&app, cx, approve());
    assert!(answerable(&app, cx) && drawn(cx, "approve-packages"));
    app.update(cx, |app, cx| {
        app.detail = Some(Err("the service did not answer".into()));
        cx.notify();
    });
    settle(cx);
    assert!(!answerable(&app, cx), "Approve can still be pressed");
    assert!(drawn(cx, "approve-unknown"));
}

#[gpui::test]
fn a_failed_reload_of_the_state_leaves_nothing_to_approve(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    app.update(cx, |app, cx| {
        app.state = Some(Err("timed out".into()));
        cx.notify();
    });
    settle(cx);
    assert!(drawn(cx, "run-unknown"), "the page does not say it");
    ask(&app, cx, approve());
    assert!(!answerable(&app, cx), "Approve can still be pressed");
    assert!(drawn(cx, "approve-unknown"));
}

#[gpui::test]
fn another_commit_than_the_one_asked_about_is_not_approved(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    ask(&app, cx, approve());
    app.update(cx, |app, cx| {
        let mut next = detail();
        next.run.head_sha = Some("2".repeat(40));
        app.detail = Some(Ok((next, SHORT.into())));
        cx.notify();
    });
    settle(cx);
    assert!(!answerable(&app, cx));
}

#[gpui::test]
fn an_empty_diff_of_changed_files_is_said_twice(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, "");
    assert!(drawn(cx, "run-not-shown"), "not on the page");
    ask(&app, cx, approve());
    assert!(drawn(cx, "approve-cut"), "not in the question");
}

#[gpui::test]
fn a_change_behind_a_question_is_not_seen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, "");
    ask(&app, cx, Ask::Cancel("r".into()));
    app.update(cx, |app, cx| {
        app.detail = Some(Ok((detail(), SHORT.into())));
        cx.notify();
    });
    settle(cx);
    let seen = |app: &Entity<App>, cx: &mut VisualTestContext| {
        app.read_with(cx, |app, _| {
            app.seen_end.contains(&crate::app::seen_key("r", 1, SHA))
        })
    };
    assert!(!seen(&app, cx), "seen behind the question");
    app.update(cx, |app, cx| app.dismiss(cx));
    settle(cx);
    assert!(seen(&app, cx), "not seen once the question is gone");
}

/// Wrapped in the smallest window, and dragged over from the column of the
/// first line: what is copied is the text as it was, signs and all.
#[gpui::test]
fn wrapped_and_tabbed_lines_are_copied_as_they_were(cx: &mut TestAppContext) {
    let lines: Vec<String> = (0..30)
        .map(|n| format!("+{}\t+ return deny();", "x ".repeat(20 + n)))
        .collect();
    let diff = format!(
        "diff --git a/a b/a\n@@ -0,0 +1,30 @@\n{}\n",
        lines.join("\n")
    );
    let (_, cx) = up(cx, &diff);
    cx.simulate_resize(size(tokens::layout::MIN_WIDTH, Pixels::from(4000.)));
    settle(cx);
    let first = cx.debug_bounds("text-2").expect("the first added line");
    let last = cx.debug_bounds("text-31").expect("the last");
    assert!(last.size.height > Pixels::from(30.), "nothing wrapped");
    let from = first.origin + gpui::point(Pixels::from(2.), Pixels::from(2.));
    let to = last.bottom_right() - gpui::point(Pixels::from(1.), Pixels::from(1.));
    let held = gpui::MouseButton::Left;
    cx.simulate_mouse_down(from, held, Default::default());
    settle(cx);
    cx.simulate_mouse_move(to, held, Default::default());
    settle(cx);
    cx.simulate_mouse_up(to, held, Default::default());
    settle(cx);
    cx.simulate_keystrokes(if cfg!(target_os = "macos") {
        "cmd-c"
    } else {
        "ctrl-c"
    });
    let copied = cx.read_from_clipboard().and_then(|item| item.text());
    assert_eq!(copied, Some(lines.join("\n")));
}

#[gpui::test]
fn an_empty_diff_without_the_builds_event_is_said_too(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    app.update(cx, |app, cx| {
        let mut bare = detail();
        bare.events.clear();
        app.detail = Some(Ok((bare, String::new())));
        cx.notify();
    });
    settle(cx);
    ask(&app, cx, approve());
    assert!(
        !answerable(&app, cx) || drawn(cx, "approve-cut"),
        "no change, no list of files, no word about it, and Approve can be pressed"
    );
}

#[gpui::test]
fn a_run_that_cannot_be_read_can_still_be_cancelled(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    let waiting = |run_state: &str| {
        let mut known = state();
        let mut run = detail().run;
        run.state = serde_json::from_value(json!(run_state)).unwrap();
        known.runs.push(run);
        known
    };
    for (run_state, offered) in [("AWAITING_APPROVAL", true), ("PUBLISHING", false)] {
        app.update(cx, |app, cx| {
            app.state = Some(Ok(waiting(run_state)));
            app.detail = Some(Err("a reply that cannot be read".into()));
            cx.notify();
        });
        cx.update(|window, _| window.refresh());
        settle(cx);
        assert_eq!(drawn(cx, "cancel-run"), offered, "{run_state}");
        assert!(!drawn(cx, "approve") && !drawn(cx, "reject"));
    }
    ask(&app, cx, Ask::Cancel("r".into()));
    assert!(answerable(&app, cx));
}

#[gpui::test]
fn any_order_of_failing_and_late_answers(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, "+a\n[diff cut: too long]");
    app.update(cx, |app, _| app.seen_end.clear());
    let next = || {
        let mut d = detail();
        d.run.head_sha = Some("2".repeat(40));
        d
    };
    let mut n = 7u32;
    ask(&app, cx, approve());
    app.update(cx, |app, _| app.seen_end.clear());
    for _ in 0..400 {
        n = n.wrapping_mul(1103515245).wrapping_add(12345);
        let which = (n >> 16) % 8;
        app.update(cx, |app, cx| {
            let good = "+a\n[diff cut: too long]".to_owned();
            match which {
                0 => app.detail = Some(Err("late".into())),
                1 => app.detail = None,
                2 => app.detail = Some(Ok((next(), good))),
                3 | 4 => app.detail = Some(Ok((detail(), good))),
                5 => app.state = Some(Err("late".into())),
                6 => app.state = None,
                _ => app.state = Some(Ok(state())),
            }
            cx.notify();
        });
        cx.update(|window, _| window.refresh());
        cx.run_until_parked();
        let warned = ["approve-unseen", "approve-cut", "approve-packages"]
            .iter()
            .all(|w| cx.debug_bounds(w).is_some());
        assert_eq!(answerable(&app, cx), warned, "step {which}");
    }
}

/// Reject and Cancel do not need what Approve needs.
#[gpui::test]
fn open_questions_to_reject_or_cancel_survive_failed_reloads(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    for question in [Ask::Reject("r".into()), Ask::Cancel("r".into())] {
        ask(&app, cx, question);
        app.update_in(cx, |app, window, cx| {
            app.comment
                .update(cx, |s, cx| s.set_value("no", window, cx));
            app.state = Some(Err("late".into()));
            app.detail = Some(Err("late".into()));
            cx.notify();
        });
        settle(cx);
        assert!(answerable(&app, cx));
        app.update(cx, |app, cx| app.dismiss(cx));
        assert!(app.read_with(cx, |app, _| app.ask.is_none()));
    }
}

#[gpui::test]
fn a_line_of_10_mb_is_drawn(cx: &mut TestAppContext) {
    let diff = format!("@@ -0,0 +1 @@\n+{}\n", "x".repeat(10_000_000));
    let at = std::time::Instant::now();
    let (app, cx) = up(cx, &diff);
    eprintln!("10 MB drawn in {:?}", at.elapsed());
    assert!(drawn(cx, "text-1"));
    ask(&app, cx, approve());
    assert!(drawn(cx, "approve-unseen"));
}

#[gpui::test]
fn a_change_that_grew_under_its_commit_is_not_seen(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    let added = "+x\n".repeat(400);
    let long = format!("diff --git a/a b/a\n@@ -0,0 +1,400 @@\n{added}");
    cx.simulate_resize(size(Pixels::from(1400.), Pixels::from(600.)));
    app.update(cx, |app, cx| {
        app.show_detail(Ok((detail(), long)));
        cx.notify();
    });
    settle(cx);
    ask(&app, cx, approve());
    assert!(
        drawn(cx, "approve-unseen"),
        "400 lines nobody saw count as seen"
    );
}

#[gpui::test]
fn without_the_state_no_view_offers_approve_and_each_offers_a_new_load(cx: &mut TestAppContext) {
    let (app, cx) = up(cx, SHORT);
    assert!(drawn(cx, "approve"));
    app.update(cx, |app, cx| {
        app.state = Some(Err("timed out".into()));
        cx.notify();
    });
    for tab in crate::app::Tab::ALL {
        app.update(cx, |app, cx| {
            app.tab = Some(tab);
            cx.notify();
        });
        settle(cx);
        assert!(drawn(cx, "run-unknown"), "{tab:?}: no way to load again");
        assert!(!drawn(cx, "approve"), "{tab:?}: Approve is offered");
    }
}
