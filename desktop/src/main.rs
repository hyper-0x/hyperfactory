//! Factory desktop: the window of the factory service.
//!
//! The person chooses a project folder in the window. `FACTORY_CONFIG` names a
//! config instead (`FACTORY_DATA` its data folder). Outside an app bundle,
//! `FACTORY_SERVICE_DIR` says where the service is (a development build knows).

mod alerts;
mod app;
#[cfg(feature = "shots")]
mod drive;
mod model;
mod open;
mod projects;
mod screens;
mod settings;
#[cfg(test)]
mod window_tests;

use factory_ui::{Assets, Copy, Cut, Paste, SelectAll, brand, tokens};
use gpui::{
    AppContext as _, KeyBinding, Menu, MenuItem, OsAction, TitlebarOptions, WindowBounds,
    WindowOptions, actions, size,
};

actions!(
    factory,
    [
        About,
        Settings,
        CloseWindow,
        Minimize,
        Zoom,
        Hide,
        HideOthers,
        ShowAll,
        Quit
    ]
);

/// As the window's close button does, which ends the service first.
fn close_windows(cx: &mut gpui::App) {
    let windows = cx.windows();
    if windows.is_empty() {
        cx.quit();
    }
    for window in windows {
        let _ = window.update(cx, |_, window, _| window.remove_window());
    }
}

fn on_windows(cx: &mut gpui::App, act: fn(&mut gpui::Window)) {
    cx.defer(move |cx| {
        for window in cx.windows() {
            let _ = window.update(cx, |_, window, _| act(window));
        }
    });
}

/// A scripted window (drive.rs) stays off the screen.
fn scripted() -> bool {
    cfg!(feature = "shots") && std::env::var_os("FACTORY_DRIVE").is_some()
}

/// The menu bar and its keys.
fn menus(app: gpui::Entity<app::App>, cx: &mut gpui::App) {
    let about = app.clone();
    cx.on_action(move |_: &About, cx| {
        about.update(cx, |app, cx| app.go(app::Screen::Settings, cx));
    });
    let settings = app.clone();
    cx.on_action(move |_: &Settings, cx| {
        settings.update(cx, |app, cx| app.go(app::Screen::Settings, cx));
    });
    // The one window closed is the app quit, so both ask the same.
    // Later: the window that sent this is busy now.
    let ask_then_close = |app: gpui::Entity<app::App>, cx: &mut gpui::App| {
        cx.defer(move |cx| {
            if app.update(cx, |app, cx| app.may_quit(cx)) {
                close_windows(cx);
            } else {
                // The question must be seen.
                if scripted() {
                    return;
                }
                for window in cx.windows() {
                    let _ = window.update(cx, |_, window, _| window.activate_window());
                }
                cx.activate(true);
            }
        })
    };
    let quit = app.clone();
    cx.on_action(move |_: &Quit, cx| ask_then_close(quit.clone(), cx));
    let close = app.clone();
    cx.on_action(move |_: &CloseWindow, cx| ask_then_close(close.clone(), cx));
    cx.on_action(|_: &Minimize, cx| on_windows(cx, |window| window.minimize_window()));
    cx.on_action(|_: &Zoom, cx| on_windows(cx, |window| window.zoom_window()));
    cx.on_action(|_: &Hide, cx| cx.hide());
    cx.on_action(|_: &HideOthers, cx| cx.hide_other_apps());
    cx.on_action(|_: &ShowAll, cx| cx.unhide_other_apps());
    // Logging out and the Dock's Quit do not close the window first.
    cx.on_app_quit(move |cx| {
        drop(app.update(cx, |app, _| app.stop()));
        async {}
    })
    .detach();
    cx.bind_keys([
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-w", CloseWindow, None),
        KeyBinding::new("cmd-m", Minimize, None),
        KeyBinding::new("cmd-h", Hide, None),
        KeyBinding::new("cmd-alt-h", HideOthers, None),
        KeyBinding::new("cmd-,", Settings, None),
    ]);
    let menu = |name: String, items| Menu {
        name: name.into(),
        items,
        disabled: false,
    };
    cx.set_menus([
        menu(
            brand::NAME.to_owned(),
            vec![
                MenuItem::action(format!("About {}", brand::NAME), About),
                MenuItem::action("Settings…", Settings),
                MenuItem::separator(),
                MenuItem::action(format!("Hide {}", brand::NAME), Hide),
                MenuItem::action("Hide Others", HideOthers),
                MenuItem::action("Show All", ShowAll),
                MenuItem::separator(),
                MenuItem::action(format!("Quit {}", brand::NAME), Quit),
            ],
        ),
        menu(
            "Edit".to_owned(),
            vec![
                MenuItem::os_action("Cut", Cut, OsAction::Cut),
                MenuItem::os_action("Copy", Copy, OsAction::Copy),
                MenuItem::os_action("Paste", Paste, OsAction::Paste),
                MenuItem::os_action("Select All", SelectAll, OsAction::SelectAll),
            ],
        ),
        // Named so that macOS adds what it adds to a Window menu.
        menu(
            "Window".to_owned(),
            vec![
                MenuItem::action("Minimize", Minimize),
                MenuItem::action("Zoom", Zoom),
                MenuItem::action("Close Window", CloseWindow),
            ],
        ),
    ]);
}

fn main() {
    gpui_platform::application()
        .with_assets(Assets)
        .run(|cx: &mut gpui::App| {
            factory_ui::init(cx);
            let bounds = size(tokens::layout::WINDOW_WIDTH, tokens::layout::WINDOW_HEIGHT);
            let options = WindowOptions {
                show: !scripted(),
                focus: !scripted(),
                window_bounds: Some(WindowBounds::centered(bounds, cx)),
                titlebar: Some(TitlebarOptions {
                    title: Some(brand::NAME.into()),
                    ..Default::default()
                }),
                app_id: Some(brand::BUNDLE_ID.into()),
                window_min_size: Some(size(tokens::layout::MIN_WIDTH, tokens::layout::MIN_HEIGHT)),
                ..Default::default()
            };
            let mut app = None;
            cx.open_window(options, |window, cx| {
                let view = cx.new(|cx| app::App::new(window, cx));
                #[cfg(feature = "shots")]
                drive::start(view.clone(), window, cx);
                app = Some(view.clone());
                let asked = view.clone();
                window.on_window_should_close(cx, move |_, cx| {
                    asked.update(cx, |app, cx| app.may_quit(cx))
                });
                factory_ui::window_root(view, window, cx)
            })
            .expect("cannot open the window");
            let app = app.expect("the window has its view");
            menus(app.clone(), cx);
            app::bind_keys(app.clone(), cx);
            // The window goes first; ending the service can take seconds.
            cx.on_window_closed(move |cx, _| {
                if !cx.windows().is_empty() {
                    return;
                }
                let service = app.update(cx, |app, _| app.stop());
                cx.spawn(async move |cx| {
                    let ended = cx.background_executor().spawn(async move { drop(service) });
                    ended.await;
                    cx.update(|cx| cx.quit());
                })
                .detach();
            })
            .detach();
            if !scripted() {
                cx.activate(true);
            }
        });
}
