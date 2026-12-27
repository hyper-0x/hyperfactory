//! The window at its smallest, drawn without a screen.

use factory_client::{Options, PaperclipStatus, RunDetail, State};
use factory_ui::{
    Button, CodeBlock, Dialog, ScrollArea, TextArea, TextareaState, tokens, v_flex, window_root,
};
use gpui::{
    AnyView, AppContext as _, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, Pixels, Render, Styled as _, TestAppContext, VisualTestContext, Window,
    div, size,
};
use serde_json::json;

use crate::{
    app::{App, Ask, Screen},
    open::Form,
    projects::refusal,
};

/// A window of the smallest size around `build`'s view.
fn open<V: Render>(
    cx: &mut TestAppContext,
    build: impl FnOnce(&mut Window, &mut Context<V>) -> V + 'static,
) -> (Entity<V>, &mut VisualTestContext) {
    let mut view = None;
    let handle = cx.update(|cx| {
        factory_ui::init(cx);
        cx.open_window(Default::default(), |window, cx| {
            let made = cx.new(|cx| build(window, cx));
            view = Some(made.clone());
            window_root(AnyView::from(made), window, cx)
        })
        .unwrap()
    });
    let cx = VisualTestContext::from_window(handle.into(), cx).into_mut();
    cx.simulate_resize(size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT));
    cx.run_until_parked();
    (view.unwrap(), cx)
}

fn app(window: &mut Window, cx: &mut Context<App>) -> App {
    // With no service folder, nothing is started.
    let data = std::env::temp_dir().join(format!("factory-window-{}", std::process::id()));
    App::with(Options::default(), data, None, window, cx)
}

/// Draws again, for what a draw asks of the next one.
fn settle(cx: &mut VisualTestContext) {
    for _ in 0..3 {
        cx.update(|window, _| window.refresh());
        cx.run_until_parked();
    }
}

/// Whether the whole of `inner` is drawn inside `outer`.
fn inside(cx: &mut VisualTestContext, inner: &'static str, outer: &'static str) -> bool {
    let inner = cx.debug_bounds(inner).expect(inner);
    let outer = cx.debug_bounds(outer).expect(outer);
    inner.top() >= outer.top() && inner.bottom() <= outer.bottom()
}

fn lines(n: usize) -> String {
    (0..n).map(|i| format!("line {i}\n")).collect()
}

#[gpui::test]
fn approving_shows_what_must_be_known_without_scrolling(cx: &mut TestAppContext) {
    let (app, cx) = open(cx, app);
    let branch = format!("factory/{}", "very-long-name-".repeat(8));
    let files: Vec<String> = ["a", "b", "c"]
        .map(|name| format!("{}/package-lock.json", name.repeat(200)))
        .to_vec();
    let detail: RunDetail = serde_json::from_value(json!({
        "run": {
            "id": "r", "title": "t", "description": "", "state": "awaiting_approval",
            "attempt": 1, "triesUsed": 0, "baseSha": null, "branch": branch,
            "worktreePath": null, "headSha": "s", "checkedSha": "s",
            "reviewedSha": "s", "approvedSha": null, "feedback": null, "reason": null,
            "createdAt": "", "updatedAt": "",
        },
        "events": [{
            "seq": 1, "runId": "r", "at": "", "accepted": true, "refusal": null,
            "from": "building", "to": "checking",
            "event": { "type": "worker_exit", "attempt": 1, "exitCode": 0,
                       "changedFiles": files, "headSha": null, "log": "", "use": null,
                       "actor": { "kind": "system", "name": "x" } },
        }],
    }))
    .unwrap();
    let state: State = serde_json::from_value(json!({
        "config": {
            "repoPath": "/r", "baseBranch": "main", "checks": [], "protectedPaths": [],
            "checkFolders": ["node_modules"], "maxAttempts": 3, "maxActiveRuns": 1,
            "stageTimeoutMs": 1,
        },
        "runs": [],
    }))
    .unwrap();
    app.update_in(cx, |app, window, cx| {
        app.state = Some(Ok(state));
        app.detail = Some(Ok((detail, "+a\n[diff cut: too long]".into())));
        app.ask(
            Ask::Approve {
                run: "r".into(),
                sha: "s".into(),
            },
            window,
            cx,
        );
    });
    settle(cx);
    for line in ["approve-unseen", "approve-cut", "approve-packages"] {
        assert!(inside(cx, line, "dialog-body"), "{line} is not in view");
    }
}

/// A page with a button and a text box far down, and a long diff after them.
struct Page {
    text: Entity<TextareaState>,
}

impl Render for Page {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let spacer = div().flex_none().h(tokens::layout::MIN_HEIGHT);
        v_flex().size_full().debug_selector(|| "page".into()).child(
            ScrollArea::new("page")
                .child(spacer)
                .child(
                    div()
                        .flex_none()
                        .debug_selector(|| "show-log".into())
                        .child(Button::new("show-log", "Show log")),
                )
                .child(TextArea::new("Comment", &self.text))
                .child(CodeBlock::new("log", lines(400))),
        )
    }
}

#[gpui::test]
fn tab_scrolls_to_what_it_reaches_and_leaves_a_text_box(cx: &mut TestAppContext) {
    let (page, cx) = open(cx, |window, cx| Page {
        text: cx.new(|cx| TextareaState::new(window, cx)),
    });
    assert!(!inside(cx, "show-log", "page"));
    cx.simulate_keystrokes("tab");
    settle(cx);
    assert!(inside(cx, "show-log", "page"), "Tab did not scroll there");

    cx.simulate_keystrokes("tab");
    settle(cx);
    let typing = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| {
            use gpui::Focusable as _;
            page.read(cx).text.focus_handle(cx).is_focused(window)
        })
    };
    assert!(typing(cx));
    cx.simulate_keystrokes("tab");
    settle(cx);
    assert!(!typing(cx), "Tab stayed in the text box");
    assert_eq!(cx.update(|_, cx| page.read(cx).text.read(cx).value()), "");
}

struct Long;

impl Render for Long {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Dialog::new("long", "Long", true, |_, _| {})
            .child(div().flex_none().child(lines(100)))
            .child(
                div()
                    .flex_none()
                    .debug_selector(|| "last".into())
                    .child("End"),
            )
    }
}

#[gpui::test]
fn a_long_dialog_scrolls_by_keyboard(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, |_, _| Long);
    settle(cx);
    assert!(!inside(cx, "last", "dialog-body"));
    cx.simulate_keystrokes("end");
    settle(cx);
    assert!(inside(cx, "last", "dialog-body"));
    cx.simulate_keystrokes("home");
    settle(cx);
    assert!(!inside(cx, "last", "dialog-body"));
}

#[gpui::test]
fn a_refused_save_scrolls_to_its_note(cx: &mut TestAppContext) {
    let (app, cx) = open(cx, app);
    app.update_in(cx, |app, window, cx| {
        app.screen = Screen::Project;
        let checks = (0..9)
            .map(|i| {
                let field = cx.new(|cx| factory_ui::InputState::new(window, cx));
                field.update(cx, |s, cx| s.set_value(format!("check {i}"), window, cx));
                field
            })
            .collect();
        app.form = Some(Form {
            folder: "/r".into(),
            branches: vec!["main".into()],
            branch: "main".into(),
            choosing: false,
            checks,
            note: None,
            advice: None,
        });
        cx.notify();
    });
    settle(cx);
    app.update(cx, |app, cx| {
        let mut refused = refusal("This command was not found.");
        refused.check = Some(8);
        app.refused = Some(refused);
        app.reveal_refusal.set(true);
        cx.notify();
    });
    settle(cx);
    assert!(
        inside(cx, "refused-check", "scroll-area"),
        "the note is not in view"
    );
}

/// Paperclip as the service says it while it is not installed.
fn paperclip(running: bool, error: Option<&str>) -> Result<PaperclipStatus, String> {
    Ok(serde_json::from_value(json!({
        "state": "missing", "url": null, "version": null, "detail": null,
        "install": { "version": "1", "folder": "/f", "megabytes": 1,
                     "running": running, "error": error },
    }))
    .unwrap())
}

#[gpui::test]
fn what_changes_about_paperclip_is_followed(cx: &mut TestAppContext) {
    let (app, cx) = open(cx, app);
    app.update_in(cx, |app, window, cx| {
        app.paperclip_is(paperclip(false, None));
        app.ask(Ask::InstallPaperclip, window, cx);
        app.paperclip_is(paperclip(false, None));
        assert!(app.ask.is_some(), "nothing changed");
        app.paperclip_is(paperclip(true, None));
        assert!(app.ask.is_none(), "the question is out of date");

        app.cancelling = true;
        app.paperclip_is(paperclip(true, None));
        assert!(app.cancelling, "npm is still ending");
        app.paperclip_is(paperclip(false, None));
        assert!(!app.cancelling);

        app.paperclip_is(paperclip(true, None));
        assert!(!app.reveal_refusal.get());
        app.paperclip_is(paperclip(false, Some("Too little free disk space.")));
        assert!(app.reveal_refusal.get(), "the failure is not scrolled to");
    });
}

mod approval;
