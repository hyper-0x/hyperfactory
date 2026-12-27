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
        app.read_with(cx, |app, _| app.seen_end.contains(SHA))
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
