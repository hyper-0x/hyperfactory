//! The first screen, the form for a project's setup, and the project's card
//! under Settings.

use factory_ui::{
    Block, Button, ButtonKind, ErrorNote, IconName, KeyValue, ListRow, Logo, PanelHead, ScrollArea,
    Spinner, TextArea, TextInput, h_flex, theme, tokens, tokens::Type as _, v_flex, visible_line,
};
use gpui::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, canvas, div,
};

use super::{on, page};
use crate::{
    app::{App, Link, Screen},
    open::Then,
};

impl App {
    /// The reason a folder was not taken.
    pub(super) fn refusal(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let refused = self.refused.as_ref()?;
        let mut note = ErrorNote::new(refused.why.clone());
        if let Some(top) = refused.top.clone() {
            note = note.action(
                Button::new("use-top", "Use the top folder")
                    .on_click(on(&cx.entity(), move |app, window, cx| {
                        app.look(top.clone(), false, window, cx)
                    })),
            );
        }
        Some(note.into_any_element())
    }

    fn choose_button(&self, kind: ButtonKind, cx: &mut Context<Self>) -> Button {
        Button::new("choose-folder", "Choose a project folder")
            .kind(kind)
            .busy(self.looking)
            .on_click(on(&cx.entity(), |app, window, cx| {
                app.choose_folder(window, cx)
            }))
    }

    /// The projects set up before, without the open one.
    fn other_projects(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let me = cx.entity();
        self.known
            .iter()
            .filter(|p| Some(*p) != self.project.as_ref())
            .map(|p| {
                let (me, found) = (me.clone(), p.clone());
                let name = p.folder.rsplit('/').next().unwrap_or(&p.folder);
                ListRow::new(
                    SharedString::from(format!("project-{}", p.folder)),
                    name.to_owned(),
                )
                .note(visible_line(&p.folder))
                // Looked at first: its folder or branch may be gone.
                .on_click(move |window, cx| {
                    let folder = found.folder.clone();
                    me.update(cx, |app, cx| app.look(folder, false, window, cx))
                })
                .into_any_element()
            })
            .collect()
    }

    /// What the window shows while there is no project.
    pub(super) fn welcome(&self, cx: &mut Context<Self>) -> AnyElement {
        let c = theme::colors(cx);
        let mut column =
            v_flex()
                .w_full()
                .max_w(tokens::layout::DIALOG)
                .flex_none()
                .items_center()
                .gap(tokens::space::L)
                .child(Logo)
                .child(div().body().text_color(c.muted).child(
                    "Ask for a change to your code, and approve it before it is published.",
                ));
        if let Link::Gone(folder) = &self.link {
            column = column.child(ErrorNote::new(format!(
                "The project folder is not there any more: {folder}. \
                 Put it back, or choose a folder."
            )));
        }
        column = column.child(self.choose_button(ButtonKind::Primary, cx));
        column = column.children(self.refusal(cx));
        let others = self.other_projects(cx);
        if !others.is_empty() {
            column = column.child(
                Block::new()
                    .title("Your projects")
                    .child(v_flex().gap(tokens::space::XXS).children(others)),
            );
        }
        v_flex()
            .id("welcome")
            .size_full()
            .overflow_y_scroll()
            .items_center()
            .p(tokens::space::XXL)
            .child(div().flex_1())
            .child(column)
            .child(div().flex_1())
            .into_any_element()
    }

    /// The folder, the base branch, the checks and the protected paths.
    pub(super) fn project_form(&self, cx: &mut Context<Self>) -> AnyElement {
        let me = cx.entity();
        let c = theme::colors(cx);
        let Some(form) = &self.form else {
            return v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .child(Spinner::new())
                .into_any_element();
        };
        let hint = |text: &'static str| div().small().text_color(c.muted).child(text);

        let mut branch = Block::new()
            .title("Base branch")
            .child(hint("Changes start from this branch."));
        if form.choosing {
            let rows = form.branches.iter().map(|name| {
                let (me, chosen) = (me.clone(), name.clone());
                let row = ListRow::new(SharedString::from(format!("branch-{name}")), name.clone())
                    .selected(*name == form.branch)
                    .on_click(move |_, cx| {
                        let chosen = chosen.clone();
                        me.update(cx, |app, cx| {
                            if let Some(form) = &mut app.form {
                                form.branch = chosen;
                                form.choosing = false;
                            }
                            app.look_at_branch(cx);
                            cx.notify();
                        })
                    });
                if *name == form.branch {
                    row.end(factory_ui::Icon::new(IconName::Check))
                } else {
                    row
                }
            });
            branch = branch.child(v_flex().gap(tokens::space::XXS).children(rows));
        } else {
            let mut row = h_flex()
                .gap(tokens::space::M)
                .child(div().flex_1().min_w_0().child(visible_line(&form.branch)));
            if form.branches.len() > 1 {
                row = row.child(Button::new("other-branch", "Change").on_click(on(
                    &me,
                    |app, _, cx| {
                        if let Some(form) = &mut app.form {
                            form.choosing = true;
                        }
                        cx.notify();
                    },
                )));
            }
            branch = branch.child(row);
        }

        let many = form.checks.len() > 1;
        // A refusal about one check is said under its field. Empty ones are
        // not counted: they are not sent.
        let about = self.refused.as_ref().and_then(|r| {
            let typed = form.checks.iter().enumerate();
            let mut typed = typed.filter(|(_, c)| !c.read(cx).value().trim().is_empty());
            Some((typed.nth(r.check?)?.0, r.why.clone()))
        });
        let fields = form.checks.iter().enumerate().map(|(i, field)| {
            let row = h_flex().items_end().gap(tokens::space::S).child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(TextInput::new(format!("Check {}", i + 1), field)),
            );
            let row = if many {
                row.child(
                    Button::icon_only(
                        SharedString::from(format!("remove-check-{i}")),
                        IconName::Close,
                        "Remove this check",
                    )
                    .on_click(on(&me, move |app, _, cx| {
                        if let Some(form) = &mut app.form
                            && i < form.checks.len()
                        {
                            form.checks.remove(i);
                        }
                        cx.notify();
                    })),
                )
            } else {
                row
            };
            let why = about.as_ref().filter(|(at, _)| *at == i);
            let reveal = self.reveal_refusal.clone();
            let refused_here = why.is_some();
            v_flex()
                .debug_selector(move || match refused_here {
                    true => "refused-check".to_owned(),
                    false => format!("check-{i}"),
                })
                .relative()
                .w_full()
                .gap(tokens::space::XS)
                .child(row)
                .children(why.map(|(_, why)| ErrorNote::new(why.clone())))
                // Lies over the field and its note, to scroll to both.
                .children(why.map(|_| {
                    let shown = canvas(
                        move |bounds, window, _| {
                            if reveal.take() {
                                window.request_autoscroll(bounds);
                            }
                        },
                        |_, _, _, _| {},
                    );
                    shown.absolute().inset_0()
                }))
        });
        let checks = Block::new()
            .title("Checks")
            .child(hint(
                "Commands that must succeed before you are asked to approve a change. \
                 At least one.",
            ))
            .children(fields)
            .child(
                h_flex().child(
                    Button::new("add-check", "Add a check")
                        .icon(IconName::Plus)
                        .on_click(on(&me, |app, window, cx| app.add_check(window, cx))),
                ),
            );

        let folders = Block::new()
            .title("Folders the checks need")
            .child(hint(
                "Copied for the checks, never part of the change. Usually the installed packages.",
            ))
            .child(TextArea::new("One per line", &self.folders));

        let protected = Block::new()
            .title("Protected files (optional)")
            .child(hint("A change that touches these is not accepted."))
            .child(TextArea::new("Files and folders", &self.protected));

        let mut body = Vec::new();
        if let Some(note) = &form.note {
            body.push(ErrorNote::new(note.clone()).into_any_element());
        }
        if let Some(advice) = &form.advice {
            body.push(Block::new().child(advice.clone()).into_any_element());
        }
        body.push(branch.into_any_element());
        body.push(checks.into_any_element());
        body.push(folders.into_any_element());
        body.push(protected.into_any_element());
        // Outside what scrolls, so that Save and why it did not are in view.
        let refused = match &about {
            Some((at, _)) => Some(
                ErrorNote::new(format!("Not saved. See the note under check {}.", at + 1))
                    .into_any_element(),
            ),
            None => self.refusal(cx),
        };
        let footer = v_flex()
            .flex_none()
            .w_full()
            .gap(tokens::space::M)
            .px(tokens::space::XL)
            .py(tokens::space::M)
            .border_t_1()
            .border_color(c.border)
            .children(refused)
            .child(
                h_flex()
                    .justify_end()
                    .gap(tokens::space::S)
                    .child(
                        Button::new("form-cancel", "Cancel").on_click(on(&me, |app, _, cx| {
                            let back =
                                if app.project.is_some() && !matches!(app.link, Link::Gone(_)) {
                                    Screen::Settings
                                } else {
                                    Screen::Runs
                                };
                            app.go(back, cx)
                        })),
                    )
                    .child(
                        Button::new("form-save", "Save and open")
                            .kind(ButtonKind::Primary)
                            .busy(self.looking)
                            .disabled(!self.form_ready(cx))
                            .on_click(on(&me, |app, _, cx| app.switch_or_ask(Then::Save, cx))),
                    ),
            );
        let header = PanelHead::new("Set up the project").note(form.folder.clone());
        v_flex()
            .size_full()
            .child(header)
            .child(ScrollArea::new("project-form").children(body))
            .child(footer)
            .into_any_element()
    }

    /// Settings: the open project, another one, and its checks.
    pub(super) fn project_cards(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut current = Block::new().title("Project");
        if let Some(p) = &self.project {
            current = current.child(KeyValue::new("Folder", p.folder.clone()).mono());
            if let Some(Ok(state)) = &self.state {
                current = current.child(KeyValue::new(
                    "Base branch",
                    state.config.base_branch.clone(),
                ));
                let checks: Vec<&str> = state.config.checks.iter().map(|c| &*c.name).collect();
                current = current.child(KeyValue::new("Checks", checks.join("\n")).mono());
            }
            let folder = p.folder.clone();
            current = current.child(
                h_flex().child(
                    Button::new("change-checks", "Change checks")
                        .on_click(on(&cx.entity(), move |app, window, cx| {
                            app.look(folder.clone(), true, window, cx)
                        })),
                ),
            );
        } else {
            current = current.child("No project is open.");
        }
        let others = self.other_projects(cx);
        let mut another = Block::new().title("Open another project");
        if !others.is_empty() {
            another = another.child(v_flex().gap(tokens::space::XXS).children(others));
        }
        let another = another.child(h_flex().child(self.choose_button(ButtonKind::Plain, cx)));
        let mut cards = vec![current.into_any_element()];
        cards.extend(self.refusal(cx));
        cards.push(another.into_any_element());
        cards
    }

    /// No service because no project is open.
    pub(super) fn without_project(&self, header: PanelHead, cx: &mut Context<Self>) -> AnyElement {
        let open = Button::new("to-start", "Choose a project folder")
            .on_click(on(&cx.entity(), |app, _, cx| app.go(Screen::Runs, cx)));
        page(
            "no-project",
            header,
            vec![
                ErrorNote::new("No project is open.")
                    .action(open)
                    .into_any_element(),
            ],
        )
    }
}
