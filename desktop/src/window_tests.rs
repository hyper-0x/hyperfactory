//! The window at its smallest, drawn without a screen.

use factory_client::{Options, PaperclipStatus, RunDetail, State};
use factory_ui::{
    Button, CodeBlock, DecisionBar, Dialog, Panel, PanelHead, ScrollArea, Shell, StatePill, Status,
    Tabs, TextArea, TextareaState, tokens,
    tokens::layout::{Place, width_of},
    v_flex, window_root,
};
use gpui::{
    AnyView, AppContext as _, Context, Entity, InteractiveElement as _, IntoElement, KeyDownEvent,
    KeyUpEvent, Keystroke, ParentElement as _, Pixels, Render, ScrollDelta, ScrollWheelEvent,
    Styled as _, TestAppContext, VisualTestContext, Window, div, point, size,
};
use serde_json::json;

use crate::{
    app::{App, Ask, Screen},
    model,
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

/// The frame with a decision bar that has every warning at once, at its
/// longest.
struct Gate;

/// How many facts the gate has.
const GATE_FACTS: [&str; 5] = [
    "decision-fact-0",
    "decision-fact-1",
    "decision-fact-2",
    "decision-fact-3",
    "decision-fact-4",
];

impl Render for Gate {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let cut = model::left_out(
            "+a\n[diff cut: too long]",
            Some(&format!("factory/{}", "very-long-name-".repeat(8))),
        )
        .unwrap();
        let packages = format!(
            "This change edits {0}, {0} and 2 more package lists. The checks ran with the \
             packages that are installed now, not with changed ones.",
            "packages/storefro\u{2026}checkout-widgets/package-lock.json"
        );
        let bar = [
            "1 of 12 checks failed: integration tests of the checkout".to_owned(),
            "Review found 2 problems that have to be looked at".to_owned(),
            cut,
            "You have not scrolled to the end of the change.".to_owned(),
            packages,
        ]
        .into_iter()
        .enumerate()
        .fold(
            DecisionBar::new("Approve exactly this commit?").commit("7c1e4a90".repeat(8)),
            |bar, (i, fact)| match i {
                0..3 => bar.fact(Status::NeedsPerson, fact),
                _ => bar.hint(fact),
            },
        )
        .action(Button::new("reject", "Reject"))
        .action(approve());
        frame(bar)
    }
}

/// The approve button, findable in the picture.
fn approve() -> impl IntoElement {
    div()
        .debug_selector(|| "approve".into())
        .child(Button::new("approve", "Approve"))
}

/// A run panel as the run screen makes it: a head, what there is to read, and
/// the bar.
fn frame(bar: DecisionBar) -> Shell {
    let tabs = Tabs::new(
        "views",
        ["Overview", "Checks", "Review", "Changes", "Events"],
        0,
        |_, _, _| {},
    )
    .counts([None, Some(3), Some(1), Some(3), Some(5)])
    .end(div().debug_selector(|| "run-id".into()).child("run 0f3c9a"));
    let head = v_flex()
        .flex_none()
        .p(tokens::space::M)
        .gap(tokens::space::M)
        .child(
            div()
                .debug_selector(|| "state".into())
                .child(StatePill::new(
                    Status::WaitingApproval,
                    "Waiting for approval",
                )),
        )
        .child(tabs);
    Shell::new().place(Place::Runs, div()).place(
        Place::Run,
        Panel::new()
            .child(head)
            .child(div().flex_1().min_h_0())
            .child(v_flex().min_h_0().p(tokens::space::M).child(bar)),
    )
}

/// Facts far longer than any the app writes.
struct Endless;

impl Render for Endless {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let long = |i: usize| format!("fact {i}: {}", "much to read ".repeat(154));
        frame(
            DecisionBar::new("Approve exactly this commit?")
                .commit("7c1e4a90".repeat(5))
                .fact(Status::NeedsPerson, long(0))
                .fact(Status::Done, long(1))
                .hint(long(2))
                .action(approve()),
        )
    }
}

#[gpui::test]
fn no_fact_is_clipped_and_approve_comes_after_the_last(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, |_, _| Endless);
    settle(cx);
    // The id gives way in this window; the state does not.
    let bar = cx.debug_bounds("decision").expect("the bar");
    assert!(bar.bottom() <= tokens::layout::MIN_HEIGHT, "{bar:?}");
    assert!(cx.debug_bounds("state").expect("the state").bottom() <= bar.top());
    let mut seen = [[false; 2]; 3];
    let mut offered = false;
    for _ in 0..200 {
        let view = cx.debug_bounds("decision-scroll").expect("the scroll box");
        assert!(view.size.height > tokens::space::XXL * 2., "{view:?}");
        let within = |y| y >= view.top() && y <= view.bottom();
        for (i, fact) in GATE_FACTS.iter().take(3).enumerate() {
            let at = cx.debug_bounds(fact).expect(fact);
            assert!(
                at.left() >= view.left() && at.right() <= view.right(),
                "{at:?}"
            );
            seen[i][0] |= within(at.top());
            seen[i][1] |= within(at.bottom());
        }
        let button = cx.debug_bounds("approve").expect("the button");
        if button.top() < view.bottom() && button.bottom() > view.top() {
            assert!(seen[2][1], "Approve is on screen before the last fact was");
            offered = true;
        }
        cx.simulate_event(ScrollWheelEvent {
            position: view.center(),
            delta: ScrollDelta::Pixels(point(Pixels::ZERO, -tokens::space::XXL)),
            ..Default::default()
        });
        settle(cx);
    }
    assert_eq!(seen, [[true; 2]; 3], "a fact cannot be reached");
    assert!(offered, "Approve cannot be reached");
}

#[gpui::test]
fn a_narrow_window_leaves_out_the_run_id_before_anything_else(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, |_, _| Gate);
    settle(cx);
    let tabs_bottom = cx.debug_bounds("decision").expect("the bar").top();
    let state = cx.debug_bounds("state").expect("the state");
    let id = cx.debug_bounds("run-id").expect("the id");
    assert!(state.bottom() < tabs_bottom);
    // Wrapped under the tabs, where the row does not draw.
    assert!(
        id.top() >= state.bottom() + tokens::space::M + tokens::row::TAB,
        "{id:?}"
    );
    cx.simulate_resize(size(
        tokens::layout::WINDOW_WIDTH,
        tokens::layout::WINDOW_HEIGHT,
    ));
    settle(cx);
    let state = cx.debug_bounds("state").expect("the state");
    let id = cx.debug_bounds("run-id").expect("the id");
    assert!(
        id.top() < state.bottom() + tokens::space::M + tokens::row::TAB,
        "{id:?}"
    );
}

#[gpui::test]
fn the_decision_bar_shows_every_fact_in_the_smallest_window(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, |_, _| Gate);
    settle(cx);
    let list = cx.debug_bounds("shell-Runs").expect("the list");
    let run = cx.debug_bounds("shell-Run").expect("the run");
    assert_eq!(
        Some(list.size.width),
        width_of(Place::Runs, tokens::layout::MIN_WIDTH)
    );
    assert!(list.right() < run.left() && run.right() <= tokens::layout::MIN_WIDTH);
    let bar = cx.debug_bounds("decision").expect("the bar");
    assert!(
        bar.left() >= run.left()
            && bar.right() <= run.right()
            && bar.top() >= run.top()
            && bar.bottom() <= run.bottom(),
        "{bar:?} is not within {run:?}"
    );
    let mut below = bar.top();
    for fact in GATE_FACTS {
        let at = cx.debug_bounds(fact).expect(fact);
        assert!(
            at.left() >= bar.left() && at.right() <= bar.right() && at.bottom() <= bar.bottom(),
            "{fact}: {at:?} is not within {bar:?}"
        );
        // None is drawn over another.
        assert!(at.top() >= below || at.left() > bar.left(), "{fact}");
        assert!(at.size.height > tokens::space::S, "{fact} has no height");
        below = at.top();
    }
    // The long warning about the cut wraps onto more lines than the short one
    // under it: it is not cut to one.
    let height = |cx: &mut VisualTestContext, fact| cx.debug_bounds(fact).expect(fact).size.height;
    assert!(height(cx, GATE_FACTS[2]) > height(cx, GATE_FACTS[3]));
}

/// A page whose action stands at the right of its title.
struct Titled;

impl Render for Titled {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .child(PanelHead::new("Runs").action(Button::new("new", "New request")))
    }
}

/// A button is as wide as what it shows, so nothing beside it is covered and
/// it does not reach out of the window.
#[gpui::test]
fn a_button_at_the_right_stays_in_the_window(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, |_, _| Titled);
    settle(cx);
    let face = cx.debug_bounds("button-face").expect("the button");
    assert!(face.size.width > tokens::space::XXL * 2., "{face:?}");
    assert!(
        face.right() <= tokens::layout::MIN_WIDTH - tokens::space::L,
        "{face:?}"
    );
}

struct Views(usize);

impl Render for Views {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let me = cx.entity();
        Tabs::new("views", ["Overview", "Checks"], self.0, move |i, _, cx| {
            me.update(cx, |views, cx| {
                views.0 = i;
                cx.notify();
            })
        })
    }
}

/// Presses and releases a key: a focused control acts on the release.
fn stroke(cx: &mut VisualTestContext, key: &str) {
    let keystroke = Keystroke::parse(key).expect("a key");
    cx.simulate_event(KeyDownEvent {
        keystroke: keystroke.clone(),
        is_held: false,
        prefer_character_input: false,
    });
    cx.simulate_event(KeyUpEvent { keystroke });
}

#[gpui::test]
fn a_tab_is_reached_and_chosen_from_the_keyboard(cx: &mut TestAppContext) {
    let (views, cx) = open(cx, |_, _| Views(0));
    settle(cx);
    cx.simulate_keystrokes("tab tab");
    stroke(cx, "enter");
    settle(cx);
    assert_eq!(views.read_with(cx, |views, _| views.0), 1);
    cx.simulate_keystrokes("shift-tab");
    stroke(cx, "space");
    settle(cx);
    assert_eq!(views.read_with(cx, |views, _| views.0), 0);
    for (key, chosen) in [("right", 1), ("right", 0), ("left", 1), ("left", 0)] {
        cx.simulate_keystrokes(key);
        settle(cx);
        assert_eq!(views.read_with(cx, |views, _| views.0), chosen, "{key}");
    }
    // The focus went along: Enter chooses the tab it is on.
    cx.simulate_keystrokes("right tab");
    cx.simulate_keystrokes("shift-tab");
    stroke(cx, "enter");
    settle(cx);
    assert_eq!(views.read_with(cx, |views, _| views.0), 1);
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
mod attack;
mod paperclip;
mod run_and_request;
