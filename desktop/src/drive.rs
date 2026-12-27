//! Runs the window from a script, for proof without a display. The steps call
//! what the buttons call; `click`, `scroll` and `drag` send real input events.
//! `FACTORY_DRIVE` names the script, `FACTORY_SHOTS` the folder for pictures.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use factory_client::{Action, ProviderId, ToolId};
use factory_ui::TextSelection;
use gpui::{
    Entity, Keystroke, Modifiers, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    PlatformInput, Point, ScrollDelta, ScrollWheelEvent, Window, point,
};

use crate::{
    app::{App, Ask, Link, Screen, Tab},
    model,
    open::Then,
};

fn at(x: &str, y: &str) -> Point<gpui::Pixels> {
    let number = |v: &str| v.parse::<f32>().expect("a number");
    point(number(x).into(), number(y).into())
}

fn tool(name: &str) -> ToolId {
    match name {
        "demo" => ToolId::Demo,
        "claude" => ToolId::Claude,
        "codex" => ToolId::Codex,
        "opencode" => ToolId::Opencode,
        _ => ToolId::Pi,
    }
}

fn run_id(app: &App, title: &str) -> Option<String> {
    let state = app.state.as_ref()?.as_ref().ok()?;
    state
        .runs
        .iter()
        .find(|r| r.title == title)
        .map(|r| r.id.clone())
}

/// Whether what a `until` step waits for is there.
fn met(app: &App, what: &str) -> bool {
    let (what, rest) = what.split_once(' ').unwrap_or((what, ""));
    match what {
        "up" => matches!(app.link, Link::Up(_)) && app.state.is_some() && app.connections.is_some(),
        "down" => matches!(app.link, Link::Down(_)),
        "missing" => matches!(app.link, Link::Missing(_)),
        "welcome" => matches!(app.link, Link::NoProject),
        "gone" => matches!(app.link, Link::Gone(_)),
        "form" => app.form.is_some() && !app.looking,
        "refused" => app.refused.is_some(),
        "asked" => app.ask.is_some(),
        // `project <folder name>`
        "project" => app
            .project
            .as_ref()
            .is_some_and(|p| p.folder.ends_with(rest)),
        "detail" => app.detail.is_some(),
        "idle" => !app.busy,
        "selected" => matches!(&app.connections, Some(Ok(c)) if c.selected.is_some()),
        // `state <word>/<title>`
        "state" => {
            let (word, title) = rest.split_once('/').expect("state word/title");
            app.state
                .as_ref()
                .and_then(|s| s.as_ref().ok())
                .is_some_and(|s| {
                    s.runs
                        .iter()
                        .any(|r| r.title == title && model::state_word(r.state).1 == word)
                })
        }
        // The open run has reached this state.
        "open" => {
            matches!(&app.detail, Some(Ok((d, _))) if model::state_word(d.run.state).1 == rest)
        }
        _ => panic!("unknown wait: {what}"),
    }
}

fn send(input: PlatformInput, window: &mut Window, cx: &mut gpui::App) {
    window.draw(cx).clear(cx);
    window.dispatch_event(input, cx);
}

fn step(app: &Entity<App>, line: &str, shots: &Path, window: &mut Window, cx: &mut gpui::App) {
    let (verb, rest) = line.split_once(' ').unwrap_or((line, ""));
    let words: Vec<&str> = rest.split(' ').collect();
    match verb {
        "shot" => factory_ui::shots::take(&shots.join(format!("{rest}.png")), window, cx),
        "click" => {
            let position = at(words[0], words[1]);
            let modifiers = Modifiers::default();
            send(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position,
                    pressed_button: None,
                    modifiers,
                }),
                window,
                cx,
            );
            send(
                PlatformInput::MouseDown(MouseDownEvent {
                    position,
                    button: MouseButton::Left,
                    modifiers,
                    click_count: 1,
                    first_mouse: false,
                }),
                window,
                cx,
            );
            send(
                PlatformInput::MouseUp(MouseUpEvent {
                    position,
                    button: MouseButton::Left,
                    modifiers,
                    click_count: 1,
                }),
                window,
                cx,
            );
        }
        "drag" => {
            let (from, to) = (at(words[0], words[1]), at(words[2], words[3]));
            let modifiers = Modifiers::default();
            send(
                PlatformInput::MouseDown(MouseDownEvent {
                    position: from,
                    button: MouseButton::Left,
                    modifiers,
                    click_count: 1,
                    first_mouse: false,
                }),
                window,
                cx,
            );
            send(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position: to,
                    pressed_button: Some(MouseButton::Left),
                    modifiers,
                }),
                window,
                cx,
            );
            send(
                PlatformInput::MouseUp(MouseUpEvent {
                    position: to,
                    button: MouseButton::Left,
                    modifiers,
                    click_count: 1,
                }),
                window,
                cx,
            );
            window.draw(cx).clear(cx);
        }
        "key" | "type" => {
            let keys: Vec<String> = if verb == "key" {
                vec![rest.to_owned()]
            } else {
                rest.chars()
                    .map(|c| {
                        if c == ' ' {
                            "space".to_owned()
                        } else {
                            c.to_string()
                        }
                    })
                    .collect()
            };
            for key in keys {
                window.draw(cx).clear(cx);
                let mut stroke = Keystroke::parse(&key).expect("a key");
                if verb == "type" {
                    stroke.key_char = Some(if key == "space" { " ".into() } else { key });
                }
                window.dispatch_keystroke(stroke, cx);
            }
            window.draw(cx).clear(cx);
        }
        // The button held while the pointer is elsewhere.
        "press" | "move" | "release" => {
            let position = at(words[0], words[1]);
            let modifiers = Modifiers::default();
            let button = MouseButton::Left;
            let input = match verb {
                "press" => PlatformInput::MouseDown(MouseDownEvent {
                    position,
                    button,
                    modifiers,
                    click_count: 1,
                    first_mouse: false,
                }),
                "move" => PlatformInput::MouseMove(MouseMoveEvent {
                    position,
                    pressed_button: Some(button),
                    modifiers,
                }),
                _ => PlatformInput::MouseUp(MouseUpEvent {
                    position,
                    button,
                    modifiers,
                    click_count: 1,
                }),
            };
            send(input, window, cx);
            window.draw(cx).clear(cx);
        }
        // How the screen stands, for a script to check.
        "report" => {
            let app = app.read(cx);
            println!(
                "REPORT ask={} error={:?} refused={:?} project={:?} screen={}",
                app.ask.is_some(),
                app.error.as_deref().or(app.failures.get(&app.screen)),
                app.refused.as_ref().map(|r| &r.why),
                app.project.as_ref().map(|p| &p.folder),
                match &app.screen {
                    Screen::Run(id) => id.as_str(),
                    Screen::Runs => "runs",
                    Screen::Connections => "connections",
                    Screen::Settings => "settings",
                    Screen::Licences => "licences",
                    Screen::Project => "project",
                }
            );
        }
        // Printed, not put on the clipboard: that is the person's.
        "selected" => println!("SELECTED<<{}>>", TextSelection::selected_text(window, cx)),
        "scroll" => {
            let by: f32 = words[2].parse().expect("a number");
            send(
                PlatformInput::ScrollWheel(ScrollWheelEvent {
                    position: at(words[0], words[1]),
                    delta: ScrollDelta::Pixels(point(0f32.into(), by.into())),
                    ..Default::default()
                }),
                window,
                cx,
            );
        }
        // `size <width> <height>`, as a person's drag would.
        "size" => {
            let to = at(words[0], words[1]);
            window.resize(gpui::size(to.x, to.y));
        }
        _ => app.update(cx, |app, cx| match verb {
            "screen" => app.go(
                match rest {
                    "runs" => Screen::Runs,
                    "connections" => Screen::Connections,
                    "settings" => Screen::Settings,
                    _ => Screen::Licences,
                },
                cx,
            ),
            "open" => {
                let id = run_id(app, rest).expect("a run with that title");
                app.go(Screen::Run(id), cx)
            }
            "theme" => {
                let mut choice = app.choice.clone();
                choice.follow_system = false;
                choice.fixed = rest.to_owned();
                app.set_choice(choice, window, cx)
            }
            "ask" => {
                let detail = app.detail.as_ref().and_then(|d| d.as_ref().ok());
                let ask = match (words[0], detail) {
                    ("new", _) => return app.new_request(cx),
                    ("approve", Some((d, _))) => Ask::Approve {
                        run: d.run.id.clone(),
                        sha: d.run.head_sha.clone().expect("a commit"),
                    },
                    ("reject", Some((d, _))) => Ask::Reject(d.run.id.clone()),
                    ("cancel", Some((d, _))) => Ask::Cancel(d.run.id.clone()),
                    ("install", _) => Ask::Install(tool(words[1])),
                    ("install-paperclip", _) => Ask::InstallPaperclip,
                    ("remove-paperclip", _) => Ask::RemovePaperclip,
                    _ => panic!("cannot ask {rest}"),
                };
                app.ask(ask, window, cx)
            }
            // The first line of the request, and a line under it.
            "title" => app
                .request_text
                .update(cx, |s, cx| s.set_value(rest.to_owned(), window, cx)),
            "description" => app.request_text.update(cx, |s, cx| {
                let typed = format!("{}\n{}", s.value(), rest.replace("\\n", "\n"));
                s.set_value(typed, window, cx)
            }),
            "tab" => {
                app.tab = Tab::ALL
                    .into_iter()
                    .find(|tab| format!("{tab:?}").eq_ignore_ascii_case(rest));
                cx.notify();
            }
            "comment" => app
                .comment
                .update(cx, |s, cx| s.set_value(rest.to_owned(), window, cx)),
            "secret" => app.keys[0].update(cx, |s, cx| s.set_value(rest.to_owned(), window, cx)),
            "save-key" => app.save_key(ProviderId::Anthropic, window, cx),
            "confirm" if app.ask.is_none() => app.send(cx),
            "confirm" => app.confirm(cx),
            // What the system's folder dialog answers with.
            "choose" => app.look(rest.to_owned(), false, window, cx),
            "change-checks" => {
                let folder = app.project.as_ref().expect("a project").folder.clone();
                app.look(folder, true, window, cx)
            }
            "check" => {
                let (at, text) = rest.split_once(' ').unwrap_or((rest, ""));
                let at: usize = at.parse().expect("a number");
                let field = app.form.as_ref().expect("the form").checks[at].clone();
                field.update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
                cx.notify();
            }
            "add-check" => app.add_check(window, cx),
            // What the window's close button asks before it closes.
            "close-button" => {
                if app.may_quit(cx) {
                    window.remove_window();
                }
            }
            "protected" => app
                .protected
                .update(cx, |s, cx| s.set_value(rest.to_owned(), window, cx)),
            "save" => app.switch_or_ask(Then::Save, cx),
            "open-known" => {
                let found = app.known.iter().find(|p| p.folder.ends_with(rest));
                let folder = found.expect("a known project").folder.clone();
                app.look(folder, false, window, cx)
            }
            "close" => app.dismiss(cx),
            "retry" => {
                let Some(Ok((d, _))) = &app.detail else {
                    panic!("no run open")
                };
                let id = d.run.id.clone();
                app.act(id, Action::Retry, cx)
            }
            "use" => app.choose(tool(rest), cx),
            "auth-key" => {
                app.drafts[tool(rest) as usize].key = true;
                cx.notify();
            }
            _ => panic!("unknown step: {line}"),
        }),
    }
}

pub fn start(app: Entity<App>, window: &mut Window, cx: &mut gpui::App) {
    let Some(script) = std::env::var_os("FACTORY_DRIVE") else {
        return;
    };
    let script = std::fs::read_to_string(script).expect("the drive script");
    let shots = PathBuf::from(std::env::var_os("FACTORY_SHOTS").unwrap_or_else(|| ".".into()));
    window
        .spawn(cx, async move |cx| {
            let pause = |cx: &gpui::AsyncWindowContext, ms| {
                cx.background_executor().timer(Duration::from_millis(ms))
            };
            for line in script.lines().map(str::trim) {
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                println!("STEP {line}");
                if let Some(ms) = line.strip_prefix("wait ") {
                    pause(cx, ms.parse().expect("milliseconds")).await;
                } else if let Some(what) = line.strip_prefix("until ") {
                    let mut tries = 0;
                    while !app.read_with(cx, |app, _| met(app, what)) {
                        tries += 1;
                        if tries > 600 {
                            println!("GAVE UP {line}");
                            break;
                        }
                        pause(cx, 100).await;
                    }
                } else if line == "shut" {
                    // The window's close button.
                    let _ = cx.update(|window, _| window.remove_window());
                } else if line == "quit" {
                    let _ = cx.update(|_, cx| cx.quit());
                } else {
                    pause(cx, 250).await;
                    let _ = cx.update(|window, cx| step(&app, line, &shots, window, cx));
                }
            }
        })
        .detach();
}
