//! The window: the run list, the screen that is chosen, and the open question.

mod connections;
mod dialogs;
mod project;
mod run;
mod runs;
mod settings;

use factory_ui::{
    Button, ButtonKind, EmptyState, ErrorNote, IconName, Panel, PanelHead, ScrollArea, Shell,
    Spinner, brand, h_flex,
    theme::{self},
    tokens::{self, Type as _, layout::Place},
    v_flex,
};
use gpui::{
    AnyElement, ClickEvent, Context, Entity, IntoElement, ParentElement as _, Render, Styled as _,
    Window, div,
};

use crate::{
    app::{App, Link, Screen},
    model,
};

/// A button handler that does `act` to the app.
fn on(
    app: &Entity<App>,
    act: impl Fn(&mut App, &mut Window, &mut Context<App>) + 'static,
) -> impl Fn(&ClickEvent, &mut Window, &mut gpui::App) + 'static {
    let app = app.clone();
    move |_, window, cx| app.update(cx, |app, cx| act(app, window, cx))
}

/// A header above a scrolling column.
fn page(id: impl Into<gpui::ElementId>, header: PanelHead, body: Vec<AnyElement>) -> AnyElement {
    v_flex()
        .size_full()
        .child(header)
        .child(ScrollArea::new(id).children(body))
        .into_any_element()
}

/// Why something could not be loaded, and the way to ask again.
fn failed(app: &Entity<App>, why: &str) -> AnyElement {
    let again = Button::new("try-again", "Try again").on_click(on(app, |app, _, cx| {
        app.refresh(cx);
        cx.notify();
    }));
    ErrorNote::new(why.to_owned())
        .action(again)
        .into_any_element()
}

/// A header above one thing in the middle.
fn whole(header: PanelHead, body: impl IntoElement) -> AnyElement {
    v_flex()
        .size_full()
        .child(header)
        .child(div().flex_1().min_h_0().child(body))
        .into_any_element()
}

fn loading(header: PanelHead, what: &'static str) -> AnyElement {
    whole(
        header,
        h_flex()
            .size_full()
            .justify_center()
            .gap(tokens::space::S)
            .child(Spinner::new())
            .child(what),
    )
}

impl App {
    /// Whether what the service last said is current.
    fn up(&self) -> bool {
        #[cfg(test)]
        if self.as_up {
            return true;
        }
        matches!(self.link, Link::Up(_))
    }

    /// What a screen that needs the service shows while there is none.
    fn without_service(&self, title: &'static str, cx: &mut Context<Self>) -> Option<AnyElement> {
        #[cfg(test)]
        if self.as_up {
            return None;
        }
        let header = PanelHead::new(title);
        match &self.link {
            Link::Up(_) => None,
            Link::NoProject | Link::Gone(_) => Some(self.without_project(header, cx)),
            Link::Starting => Some(loading(header, "Getting ready")),
            Link::Missing(missing) => Some(whole(
                header,
                EmptyState::new(
                    IconName::Alert,
                    format!("{} is not set up", brand::NAME),
                    missing.join("\n"),
                ),
            )),
            Link::Down(why) => {
                let (said, why) = model::stopped(why);
                let again = Button::new("start-again", "Start again")
                    .kind(ButtonKind::Primary)
                    .on_click(on(&cx.entity(), |app, window, cx| {
                        // A project is looked at first, for a way on if it no
                        // longer fits its setup.
                        match app.project.as_ref().map(|p| p.folder.clone()) {
                            Some(folder) => app.look(folder, false, window, cx),
                            None => app.start(cx),
                        }
                    }));
                let mut body = vec![ErrorNote::new(said).action(again).into_any_element()];
                body.extend(why.map(|why| {
                    factory_ui::CodeBlock::new("why", why.to_owned()).into_any_element()
                }));
                body.extend(self.refusal(cx));
                Some(page("stopped", header, body))
            }
        }
    }
}

impl Render for App {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.show_choice(window, cx);
        self.settle_request(window, cx);
        self.settle_question();
        let c = theme::colors(cx);
        let none = matches!(self.link, Link::NoProject | Link::Gone(_));
        // With no project there is nothing for a list to lead to.
        let alone = none && matches!(self.screen, Screen::Runs | Screen::Project);
        let body = match self.screen.clone() {
            Screen::Runs if none => self.welcome(cx),
            Screen::Runs => self.runs(cx),
            Screen::Run(id) => self.run(&id, cx),
            Screen::Connections => self.connections_screen(cx),
            Screen::Settings => self.settings(cx),
            Screen::Licences => self.licences(cx),
            Screen::Project => self.project_form(cx),
        };
        let content = if alone {
            body
        } else {
            Shell::new()
                .place(Place::Runs, self.run_list(cx))
                .place(Place::Run, Panel::new().child(body))
                .into_any_element()
        };
        div()
            .size_full()
            .bg(c.canvas)
            .text_color(c.foreground)
            .font_family(tokens::FONT_UI)
            .body()
            .child(content)
            .children(self.dialog(cx))
    }
}
