//! Every component in every state, with a theme picker.
//!
//! `gallery [--theme ID] [--page N] [--dialog] [--narrow] [--facts]
//! [--shot FILE [--tab N]]`: the flags put it in a given state. `--narrow` is
//! the smallest window; `--facts` gives the decision bar on the last page every
//! warning there is, at its longest. `--shot` (with `--features shots`) saves the
//! window as a PNG and quits without showing it; `--tab` first presses Tab N
//! times.

use factory_ui::{
    Assets, Block, Button, ButtonKind, Chip, CodeBlock, ControlSize, DecisionBar, Dialog, DiffView,
    EmptyState, ErrorNote, GroupHeading, IconName, InputState, KeyValue, ListRow, Logo, Panel,
    PanelHead, RunRow, ScrollArea, Shell, Spinner, StageTrack, StatePill, Status, Switch, Tabs,
    TextArea, TextInput, TextareaState, TimelineLine, brand, h_flex,
    theme::{self, Library},
    tokens::{self, Type as _, layout::Place},
    v_flex,
};
use gpui::{
    App, AppContext as _, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, StatefulInteractiveElement as _, Styled as _, TitlebarOptions,
    Window, WindowBounds, WindowOptions, div, size,
};

/// Every state a run's row and pill can be in.
const STATES: [(Status, &str); 6] = [
    (Status::WaitingApproval, "Waiting for approval"),
    (Status::NeedsPerson, "Needs attention"),
    (Status::Working, "Building"),
    (Status::Done, "Published"),
    (Status::Idle, "Queued"),
    (Status::Cancelled, "Cancelled"),
];

const COMMIT: &str = "7c1e4a90b2d85f3361c0e7a94fb2d6581e0c93af";

/// What the bar says when all is well, and everything it can warn of at once,
/// each at about its longest. No status: a hint.
fn facts(all: bool) -> &'static [(Option<Status>, &'static str)] {
    if !all {
        return &[
            (Some(Status::Done), "3 checks passed"),
            (Some(Status::Done), "Review passed"),
        ];
    }
    &[
        (
            Some(Status::NeedsPerson),
            "1 of 12 checks failed: integration tests of the checkout",
        ),
        (
            Some(Status::NeedsPerson),
            "Review found 2 problems that have to be looked at",
        ),
        (
            Some(Status::NeedsPerson),
            "Not all of the change is shown: it is too long, so it was cut. Read the rest on \
             branch factory/add-a-coupon-field-to-the-checkout-and-the-order-mail before you \
             approve.",
        ),
        (None, "You have not scrolled to the end of the change."),
        (
            None,
            "This change edits packages/storefro…checkout-widgets/package.json, \
             packages/storefro…mail-templates/package-lock.json and 2 more package lists. The \
             checks ran with the packages that are installed now, not with changed ones.",
        ),
    ]
}

fn decision(all: bool) -> DecisionBar {
    facts(all)
        .iter()
        .fold(
            DecisionBar::new("Approve exactly this commit?").commit(COMMIT),
            |bar, &(status, text)| match status {
                Some(status) => bar.fact(status, text),
                None => bar.hint(text),
            },
        )
        .action(Button::new("reject", "Reject").kind(ButtonKind::Danger))
        .action(
            Button::new("approve-bar", "Approve")
                .kind(ButtonKind::Primary)
                .icon(IconName::Check),
        )
}

fn track(id: &'static str, stages: [(Status, &'static str); 5]) -> StageTrack {
    ["Build", "Checks", "Review", "You", "Published"]
        .into_iter()
        .zip(stages)
        .fold(StageTrack::new(id), |track, (name, (status, word))| {
            track.stage(name, status, word)
        })
}

const WAITING: [(Status, &str); 5] = [
    (Status::Done, "done"),
    (Status::Done, "done"),
    (Status::Done, "done"),
    (Status::WaitingApproval, "waiting"),
    (Status::Idle, "not yet"),
];

fn timeline() -> impl IntoElement {
    let events = [
        ("21:31", "Request made"),
        ("21:33", "Build finished: 3 files changed"),
        (
            "21:34",
            "All three checks passed, and a long line about one of them goes on to show that an event is wrapped where it does not fit and never cut off at its end",
        ),
        ("21:42", "Waiting for approval"),
    ];
    v_flex().children(events.iter().enumerate().map(|(i, &(time, text))| {
        TimelineLine::new(time, text)
            .first(i == 0)
            .last(i + 1 == events.len())
    }))
}

const PAGES: [(&str, IconName); 7] = [
    ("Controls", IconName::Settings),
    ("Data", IconName::Runs),
    ("Feedback", IconName::Alert),
    ("Themes", IconName::File),
    ("Run parts", IconName::Clock),
    ("Run blocks", IconName::Approve),
    ("Frame", IconName::Plug),
];

struct Gallery {
    library: Library,
    theme: String,
    page: usize,
    tab: usize,
    switch: bool,
    dialog: bool,
    facts: bool,
    empty: Entity<InputState>,
    filled: Entity<InputState>,
    long: Entity<TextareaState>,
}

impl Gallery {
    fn choose(&mut self, id: String, cx: &mut Context<Self>) {
        if let Some(theme) = self.library.get(&id) {
            theme::activate(theme, cx);
            self.theme = id;
            cx.notify();
        }
    }

    fn controls(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let me = cx.entity();
        let kinds = [
            ("Primary", ButtonKind::Primary),
            ("Plain", ButtonKind::Plain),
            ("Quiet", ButtonKind::Quiet),
            ("Danger", ButtonKind::Danger),
        ];
        let buttons = kinds.map(|(name, kind)| {
            h_flex()
                .gap(tokens::space::M)
                .child(Button::new((name, 0usize), name).kind(kind))
                .child(
                    Button::new((name, 1usize), "With icon")
                        .kind(kind)
                        .icon(IconName::Plus),
                )
                .child(Button::new((name, 2usize), "Busy").kind(kind).busy(true))
                .child(
                    Button::new((name, 3usize), "Disabled")
                        .kind(kind)
                        .disabled(true),
                )
        });
        let sizes = h_flex()
            .gap(tokens::space::M)
            .child(Button::new("small", "Small").size(ControlSize::Small))
            .child(Button::new("medium", "Medium"))
            .child(Button::new("large", "Large").size(ControlSize::Large))
            .child(Button::icon_only("icon-back", IconName::Back, "Back"))
            .child(Button::icon_only("icon-close", IconName::Close, "Close"));
        let toggle = me.clone();
        let switches = h_flex()
            .gap(tokens::space::XL)
            .child(Switch::new(
                "switch",
                "Follow the system",
                self.switch,
                move |on, _, cx| {
                    toggle.update(cx, |g, cx| {
                        g.switch = on;
                        cx.notify();
                    })
                },
            ))
            .child(Switch::new("switch-on", "Always on", true, |_, _, _| {}))
            .child(Switch::new("switch-off", "Always off", false, |_, _, _| {}));
        vec![
            Block::new()
                .title("Buttons")
                .children(buttons)
                .child(sizes)
                .into_any_element(),
            Block::new()
                .title("Fields")
                .child(TextInput::new("Title", &self.empty))
                .child(TextInput::new("Filled", &self.filled))
                .child(TextArea::new("Description", &self.long))
                .child(switches)
                .into_any_element(),
        ]
    }

    fn run_parts(&self) -> Vec<gpui::AnyElement> {
        let rows = STATES.iter().enumerate().map(|(i, &(status, word))| {
            RunRow::new(
                ("run", i),
                "Add a coupon field to the checkout",
                status,
                word,
                "21:42",
            )
            .selected(i == 1)
        });
        let pills = STATES.map(|(status, word)| StatePill::new(status, word));
        vec![
            Block::new()
                .title("State pills and chips")
                .child(h_flex().flex_wrap().gap(tokens::space::M).children(pills))
                .child(
                    h_flex()
                        .flex_wrap()
                        .gap(tokens::space::S)
                        .child(Chip::new("Claude Code"))
                        .child(Chip::new("from main"))
                        .child(Chip::new("3 checks"))
                        .child(Chip::new("run 0f3c9a")),
                )
                .into_any_element(),
            Block::new()
                .title("Stage track")
                .info("waiting, building, failed")
                .child(track("track-waiting", WAITING))
                .child(track(
                    "track-building",
                    [
                        (Status::Working, "working"),
                        (Status::Idle, "not yet"),
                        (Status::Idle, "not yet"),
                        (Status::Idle, "not yet"),
                        (Status::Idle, "not yet"),
                    ],
                ))
                .child(track(
                    "track-failed",
                    [
                        (Status::Done, "done"),
                        (Status::NeedsPerson, "failed"),
                        (Status::Idle, "not yet"),
                        (Status::Idle, "not yet"),
                        (Status::Idle, "not yet"),
                    ],
                ))
                .into_any_element(),
            Block::new()
                .title("Run rows")
                .info("the second is chosen")
                .child(
                    v_flex()
                        .child(GroupHeading::new("Waiting for you", 2))
                        .children(rows),
                )
                .into_any_element(),
        ]
    }

    fn run_blocks(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let tab = cx.entity();
        vec![
            Block::new()
                .title("Tabs with counts")
                .child(
                    Tabs::new(
                        "run-tabs",
                        ["Overview", "Checks", "Review", "Changes", "Events"],
                        self.tab,
                        move |i, _, cx| {
                            tab.update(cx, |g, cx| {
                                g.tab = i;
                                cx.notify();
                            })
                        },
                    )
                    .counts([None, Some(3), Some(1), Some(3), Some(5)]),
                )
                .into_any_element(),
            Block::new()
                .title("Timeline")
                .child(timeline())
                .into_any_element(),
            Block::new()
                .title("Changes")
                .info("3 files, Claude Code, attempt 1")
                .end(StatePill::new(Status::Done, "Passed"))
                .flush()
                .child(CodeBlock::new("flush-code", "$ npm test").bare())
                .into_any_element(),
            Block::new().title("A heading alone").into_any_element(),
            decision(false).into_any_element(),
            decision(true).into_any_element(),
        ]
    }

    /// The decided screen, put together from the parts alone.
    fn frame(&self, cx: &mut Context<Self>) -> Shell {
        let c = theme::colors(cx);
        let back = cx.entity();
        let tab = cx.entity();
        let row =
            |i: usize, title: &'static str, status, word: &'static str, time: &'static str| {
                RunRow::new(("frame-run", i), title, status, word, time).selected(i == 0)
            };
        let list = v_flex()
            .size_full()
            .gap(tokens::space::XXS)
            .child(div().px(tokens::space::M).py(tokens::space::S).child(Logo))
            .child(
                div().px(tokens::ring::GAP).child(
                    Button::new("new", "New request")
                        .start()
                        .icon(IconName::Plus)
                        .size(ControlSize::Large),
                ),
            )
            .child(
                v_flex()
                    .id("runs")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(GroupHeading::new("Waiting for you", 2))
                    .child(row(
                        0,
                        "Add a coupon field to the checkout",
                        Status::WaitingApproval,
                        "Waiting for approval",
                        "21:42",
                    ))
                    .child(row(
                        1,
                        "Update the date library",
                        Status::NeedsPerson,
                        "Needs attention",
                        "20:58",
                    ))
                    .child(GroupHeading::new("Working", 1))
                    .child(row(
                        2,
                        "Show the delivery date in the order email",
                        Status::Working,
                        "Building",
                        "21:40",
                    ))
                    .child(GroupHeading::new("Earlier", 2))
                    .child(row(
                        3,
                        "Sort search results by price",
                        Status::Done,
                        "Published",
                        "18:21",
                    ))
                    .child(row(
                        4,
                        "Remove the summer banner",
                        Status::Cancelled,
                        "Cancelled",
                        "17:05",
                    )),
            )
            .child(
                Button::new("leave", "Gallery")
                    .kind(ButtonKind::Quiet)
                    .icon(IconName::Back)
                    .on_click(move |_, _, cx| {
                        back.update(cx, |g, cx| {
                            g.page = 0;
                            cx.notify();
                        })
                    }),
            );
        let head = v_flex()
            .flex_none()
            .gap(tokens::space::M)
            .px(tokens::space::L)
            .py(tokens::space::M)
            .child(
                h_flex()
                    .flex_wrap()
                    .gap(tokens::space::M)
                    .child(div().title().child("Add a coupon field to the checkout"))
                    .child(StatePill::new(
                        Status::WaitingApproval,
                        "Waiting for approval",
                    ))
                    .child(track("frame-track", WAITING)),
            )
            .child(
                Tabs::new(
                    "frame-tabs",
                    ["Overview", "Checks", "Review", "Changes", "Events"],
                    self.tab,
                    move |i, _, cx| {
                        tab.update(cx, |g, cx| {
                            g.tab = i;
                            cx.notify();
                        })
                    },
                )
                .counts([None, Some(3), Some(1), Some(3), Some(5)])
                .end(div().mono().caption().text_color(c.dim).child("run 0f3c9a")),
            );
        let body = v_flex()
            .id("frame-body")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .px(tokens::space::M)
            .gap(tokens::space::S)
            .child(
                Block::new()
                    .title("Changes")
                    .info("3 files, Claude Code, attempt 1")
                    .flush()
                    .child(
                        DiffView::new(
                            "frame-diff",
                            "@@ -14,4 +14,5 @@
 export function total(cart: Cart): Money {
   const goods = sum(cart.lines.map(price));
-  return goods + shipping(cart);
+  const off = cart.coupon ? discount(cart.coupon, goods) : 0;
+  return Math.max(0, goods - off) + shipping(cart);
 }",
                        )
                        .bare(),
                    ),
            )
            .child(Block::new().title("Events").child(timeline()));
        Shell::new()
            .place(
                Place::Runs,
                div().size_full().text_color(c.foreground).child(list),
            )
            .place(
                Place::Run,
                Panel::new().child(head).child(body).child(
                    v_flex()
                        .min_h_0()
                        .p(tokens::space::M)
                        .child(decision(self.facts)),
                ),
            )
    }

    fn data(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let tab = cx.entity();
        let states = [
            (Status::Working, "Working"),
            (Status::NeedsPerson, "Needs you"),
            (Status::WaitingApproval, "Waiting for approval"),
            (Status::Done, "Published"),
            (Status::Idle, "Queued"),
            (Status::Cancelled, "Cancelled"),
        ];
        vec![
            Block::new()
                .title("Tabs, code and diff")
                .child(Tabs::new("tabs", ["Summary", "Checks", "Changes"], self.tab, move |i, _, cx| {
                    tab.update(cx, |g, cx| {
                        g.tab = i;
                        cx.notify();
                    })
                }))
                .child(CodeBlock::new("code", "$ npm test\n\u{2714} 128 tests passed (4.2 s)"))
                .child(DiffView::new("diff", 
                    "diff --git a/src/server.ts b/src/server.ts\n--- a/src/server.ts\n+++ b/src/server.ts\n@@ -10,4 +10,5 @@ export function route(req)\n   const url = new URL(req.url, base);\n-  if (url.pathname === '/') return home();\n+  if (url.pathname === '/') return home(req);\n+  if (url.pathname === '/health') return ok();\n\n   return notFound();\n+  // \u{202E} admins only\u{200B}",
                ))
                .into_any_element(),
            Block::new()
                .title("States and badges")
                .child(
                    h_flex()
                        .flex_wrap()
                        .gap(tokens::space::S)
                        .children(states.map(|(s, word)| StatePill::new(s, word)))
                        .child(Chip::new("3 files")),
                )
                .into_any_element(),
            Block::new()
                .title("List")
                .child(
                    v_flex()
                        .gap(tokens::space::XXS)
                        .child(
                            ListRow::new("row", "Add a health check endpoint")
                                .note("Updated 3 minutes ago")
                                .end(StatePill::new(Status::Working, "Working")),
                        )
                        .child(
                            ListRow::new("row-selected", "A selected row with a title far too long to fit on one line, so it is cut off with an ellipsis at the end")
                                .note("The note under it wraps where there is not enough room for all of it")
                                .selected(true)
                                .end(StatePill::new(Status::Done, "Published")),
                        ),
                )
                .into_any_element(),
            Block::new()
                .title("Names and values")
                .child(KeyValue::new("Branch", "factory/add-health-check"))
                .child(KeyValue::new("Commit", "9f2c4e1a7b0d3c5e8f1a2b4c6d8e0f1234567890").mono())
                .child(KeyValue::new(
                    "Reason",
                    "A long value wraps onto further lines instead of being cut off, because a \
                     person has to be able to read all of it before deciding anything.",
                ))
                .into_any_element(),
        ]
    }

    fn feedback(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let me = cx.entity();
        vec![
            ErrorNote::new("The service stopped: it exited with code 1.")
                .action(Button::new("restart", "Start again"))
                .into_any_element(),
            Block::new()
                .title("Working")
                .child(
                    h_flex()
                        .gap(tokens::space::S)
                        .body()
                        .child(Spinner::new())
                        .child("Loading runs"),
                )
                .into_any_element(),
            Block::new()
                .title("Nothing to show")
                .child(
                    EmptyState::new(
                        IconName::Runs,
                        "No runs yet",
                        "Ask for a change to start one.",
                    )
                    .action(Button::new("first", "New request").kind(ButtonKind::Primary)),
                )
                .into_any_element(),
            Block::new()
                .title("Dialog")
                .child(h_flex().child(Button::new("open", "Open dialog").on_click(
                    move |_, _, cx| {
                        me.update(cx, |g, cx| {
                            g.dialog = true;
                            cx.notify();
                        })
                    },
                )))
                .into_any_element(),
        ]
    }

    fn themes(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let me = cx.entity();
        let rows = self.library.all().iter().map(|t| {
            let (me, id) = (me.clone(), t.id.clone());
            let c = t.colors;
            let swatches = [
                c.canvas,
                c.surface,
                c.foreground,
                c.accent,
                c.done,
                c.blocked,
            ];
            ListRow::new(gpui::SharedString::from(t.id.clone()), t.name.clone())
                .selected(t.id == self.theme)
                .end(
                    h_flex()
                        .gap(tokens::space::XS)
                        .children(swatches.map(|color| {
                            div()
                                .size(tokens::icon::M)
                                .rounded(tokens::radius::S)
                                .border_1()
                                .border_color(theme::colors(cx).input)
                                .bg(color)
                        })),
                )
                .on_click(move |_, cx| me.update(cx, |g, cx| g.choose(id.clone(), cx)))
        });
        vec![
            Block::new()
                .title("Theme")
                .child(v_flex().gap(tokens::space::XXS).children(rows))
                .into_any_element(),
        ]
    }
}

impl Render for Gallery {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = theme::colors(cx);
        let me = cx.entity();
        if self.page == PAGES.len() - 1 {
            return div()
                .size_full()
                .font_family(tokens::FONT_UI)
                .body()
                .child(self.frame(cx))
                .into_any_element();
        }
        let pages = PAGES.into_iter().enumerate().map(|(i, (name, _))| {
            let me = me.clone();
            ListRow::new(name, name)
                .selected(i == self.page)
                .on_click(move |_, cx| {
                    me.update(cx, |g, cx| {
                        g.page = i;
                        cx.notify();
                    })
                })
        });
        let list = v_flex()
            .flex_none()
            .w(tokens::layout::GALLERY_LIST)
            .p(tokens::space::M)
            .gap(tokens::space::XS)
            .child(Logo)
            .children(pages);
        let body = match self.page {
            0 => self.controls(cx),
            1 => self.data(cx),
            2 => self.feedback(cx),
            3 => self.themes(cx),
            4 => self.run_parts(),
            _ => self.run_blocks(cx),
        };
        let theme_name = self
            .library
            .get(&self.theme)
            .map_or("", |t| t.name.as_str())
            .to_owned();
        let close = me.clone();
        h_flex()
            .size_full()
            .items_start()
            .bg(c.canvas)
            .text_color(c.foreground)
            .font_family(tokens::FONT_UI)
            .body()
            .child(list)
            .child(
                v_flex()
                    .flex_1()
                    .h_full()
                    .min_w_0()
                    .child(
                        PanelHead::new(PAGES[self.page].0)
                            .note(format!("Theme: {theme_name}"))
                            .action(
                                Button::new("header-action", "New request")
                                    .kind(ButtonKind::Primary)
                                    .icon(IconName::Plus),
                            ),
                    )
                    // A new id per page, so each starts at its top.
                    .child(ScrollArea::new(("page", self.page)).children(body)),
            )
            .child(
                Dialog::new(
                    "dialog",
                    "Approve and publish?",
                    self.dialog,
                    move |_, cx| {
                        close.update(cx, |g, cx| {
                            g.dialog = false;
                            cx.notify();
                        })
                    },
                )
                .child(KeyValue::new("Commit", "9f2c4e1a7b0d3c5e8f1a2b4c6d8e0f1234567890").mono())
                .child(TextInput::new("Note", &self.empty))
                .action(Button::new("cancel", "Cancel"))
                .action(Button::new("approve", "Approve this commit").kind(ButtonKind::Primary)),
            )
            .into_any_element()
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    gpui_platform::application().with_assets(Assets).run(move |cx: &mut App| {
        factory_ui::init(cx);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        // A picture is drawn by the app itself: its window stays off the screen.
        let hidden = cfg!(feature = "shots") && flag(&args, "--shot").is_some();
        let bounds = if args.iter().any(|a| a == "--narrow") {
            size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT)
        } else {
            size(tokens::layout::READING + tokens::layout::GALLERY_LIST, tokens::layout::READING)
        };
        let options = WindowOptions {
            show: !hidden,
            focus: !hidden,
            window_bounds: Some(WindowBounds::centered(bounds, cx)),
            titlebar: Some(TitlebarOptions { title: Some(brand::SHORT_NAME.into()), ..Default::default() }),
            ..Default::default()
        };
        cx.open_window(options, |window, cx| {
            let library = Library::shipped();
            let view = cx.new(|cx| {
                let input = |placeholder: &'static str, value: &'static str, window: &mut Window, cx: &mut Context<Gallery>| {
                    cx.new(|cx| {
                        InputState::new(window, cx).placeholder(placeholder).default_value(value)
                    })
                };
                let mut gallery = Gallery {
                    library,
                    theme: brand::DEFAULT_DARK_THEME.into(),
                    page: flag(&args, "--page").and_then(|p| p.parse().ok()).unwrap_or(0).min(PAGES.len() - 1),
                    tab: 0,
                    switch: true,
                    dialog: args.iter().any(|a| a == "--dialog"),
                    facts: args.iter().any(|a| a == "--facts"),
                    empty: input("What should change?", "", window, cx),
                    filled: input("", "Add a health check endpoint", window, cx),
                    long: cx.new(|cx| {
                        TextareaState::new(window, cx)
                            .default_value("The service should answer /health with 200.\nKeep it free of secrets.")
                    }),
                };
                gallery.choose(flag(&args, "--theme").unwrap_or_else(|| brand::DEFAULT_DARK_THEME.into()), cx);
                gallery
            });
            #[cfg(feature = "shots")]
            if let Some(path) = flag(&args, "--shot") {
                let presses = flag(&args, "--tab").and_then(|n| n.parse().ok()).unwrap_or(0);
                factory_ui::shots::save_and_quit(path.into(), presses, window, cx);
            }
            factory_ui::window_root(view, window, cx)
        })
        .expect("cannot open the window");
        if !hidden {
            cx.activate(true);
        }
    });
}
