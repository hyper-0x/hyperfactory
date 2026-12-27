//! The questions asked before something is done.

use factory_ui::{Button, ButtonKind, Dialog, ErrorNote, KeyValue, TextArea, TextInput};
use gpui::{
    AnyElement, Context, Focusable as _, InteractiveElement as _, IntoElement, ParentElement as _,
    Styled as _, div,
};

use super::on;
use crate::{
    app::{App, Ask},
    model,
};

/// Named, so that a test can see where it is drawn.
fn marked(name: &'static str, child: impl IntoElement) -> impl IntoElement {
    div()
        .flex_none()
        .w_full()
        .debug_selector(move || name.to_owned())
        .child(child)
}

impl App {
    pub(super) fn dialog(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let ask = self.ask.as_ref()?;
        let me = cx.entity();
        let (title, yes, kind) = match ask {
            Ask::NewRequest => ("New request".to_owned(), "Start", ButtonKind::Primary),
            Ask::Approve { .. } => (
                "Approve and publish?".to_owned(),
                "Approve",
                ButtonKind::Primary,
            ),
            Ask::Reject(_) => ("Reject".to_owned(), "Reject", ButtonKind::Danger),
            Ask::Cancel(_) => (
                "Cancel this run?".to_owned(),
                "Cancel run",
                ButtonKind::Danger,
            ),
            Ask::Install(tool) => (
                format!("Install {}?", model::tool_name(*tool)),
                "Install",
                ButtonKind::Primary,
            ),
            Ask::InstallPaperclip => (
                "Install Paperclip?".to_owned(),
                "Install",
                ButtonKind::Primary,
            ),
            Ask::RemovePaperclip => ("Remove Paperclip?".to_owned(), "Remove", ButtonKind::Danger),
            Ask::Switch(_) => (
                "Switch while a run is working?".to_owned(),
                "Switch",
                ButtonKind::Danger,
            ),
            Ask::Quit => (
                "Quit while a run is working?".to_owned(),
                "Quit",
                ButtonKind::Danger,
            ),
            Ask::DeleteKey(provider) => (
                format!("Delete the {} key?", model::provider_name(*provider)),
                "Delete key",
                ButtonKind::Danger,
            ),
        };
        let close = me.clone();
        // Each question is a new box, which takes the focus.
        let mut dialog = Dialog::new(("ask", self.asked), title, true, move |_, cx| {
            close.update(cx, |app, cx| app.dismiss(cx))
        });
        match ask {
            Ask::NewRequest => {
                dialog = dialog
                    .first_focus(self.title.read(cx).focus_handle(cx))
                    .child(TextInput::new("Title", &self.title))
                    .child(TextArea::new("Description", &self.description));
            }
            Ask::Approve { run, sha } => {
                if let Some((detail, diff)) = self.loaded(run, sha) {
                    let branch = detail.run.branch.as_deref();
                    // What must be known first, so that it is seen without scrolling.
                    if !diff.is_empty() && !self.seen_end.contains(sha) {
                        dialog = dialog.child(marked(
                            "approve-unseen",
                            "You have not scrolled to the end of the change.",
                        ));
                    }
                    if let Some(warning) = model::not_shown(detail, diff) {
                        dialog = dialog.child(marked("approve-cut", ErrorNote::new(warning)));
                    }
                    if let Some(note) = self.packages_untried(detail) {
                        dialog = dialog.child(marked("approve-packages", ErrorNote::new(note)));
                    }
                    dialog = dialog
                        .child(model::approving(branch))
                        .child(KeyValue::new("Change id", sha.clone()).mono());
                } else {
                    dialog = dialog.child(marked(
                        "approve-unknown",
                        ErrorNote::new(
                            "The change is not loaded, so it cannot be approved. \
                             What you should know about it is not known.",
                        )
                        .action(
                            Button::new("approve-load", "Load again").on_click(on(
                                &me,
                                |app, _, cx| {
                                    app.refresh(cx);
                                    cx.notify();
                                },
                            )),
                        ),
                    ));
                }
            }
            Ask::Reject(run) => {
                if let (Some(Ok(state)), Some(Ok((detail, _)))) = (&self.state, &self.detail)
                    && detail.run.id == *run
                {
                    dialog = dialog.child(model::rejecting(
                        detail.run.tries_used,
                        state.config.max_attempts,
                    ));
                }
                dialog = dialog
                    .first_focus(self.comment.read(cx).focus_handle(cx))
                    .child(TextArea::new("Comment (required)", &self.comment));
            }
            Ask::Cancel(_) => {
                dialog = dialog.child("Its work stops. The branch is kept.");
            }
            Ask::Install(tool) => {
                let install = match &self.connections {
                    Some(Ok(all)) => all
                        .tools
                        .iter()
                        .find(|t| t.id == *tool)
                        .and_then(|t| t.install.as_ref()),
                    _ => None,
                };
                if let Some(install) = install {
                    dialog = dialog
                        .child(KeyValue::new("Package", install.package.clone()).mono())
                        .child(KeyValue::new("Version", install.version.clone()).mono())
                        .child(KeyValue::new("Folder", install.folder.clone()).mono());
                }
            }
            Ask::InstallPaperclip => {
                if let Some(Ok(status)) = &self.paperclip
                    && let Some(install) = &status.install
                {
                    dialog = dialog
                        .child("It is downloaded from npm, over the internet.")
                        .child(KeyValue::new("Name", "Paperclip"))
                        .child(KeyValue::new("Version", install.version.clone()).mono())
                        .child(KeyValue::new("Folder", install.folder.clone()).mono())
                        .child(KeyValue::new(
                            "Disk space",
                            format!("about {:.0} MB", install.megabytes),
                        ));
                }
            }
            Ask::RemovePaperclip => {
                dialog = dialog.child(
                    "Paperclip is removed for all your projects. \
                     Their Paperclip tasks and data stay.",
                );
            }
            Ask::Switch(_) | Ask::Quit => {
                dialog = dialog.child(
                    "Work stops. Runs that are working now are marked \"Needs attention\", \
                     and you can retry them.",
                );
            }
            Ask::DeleteKey(_) => {
                dialog = dialog.child("It is removed from this computer's key store.");
            }
        }
        if let Some(error) = &self.error {
            dialog = dialog.child(ErrorNote::new(error.clone()));
        }
        let no = match ask {
            Ask::Cancel(_) => "Keep it",
            Ask::Switch(_) | Ask::Quit => "Stay",
            _ => "Cancel",
        };
        Some(
            dialog
                .action(Button::new("ask-no", no).on_click(on(&me, |app, _, cx| app.dismiss(cx))))
                .action(
                    Button::new("ask-yes", yes)
                        .kind(kind)
                        .busy(self.busy && !matches!(ask, Ask::Quit))
                        .disabled(!self.ready(cx))
                        .on_click(on(&me, |app, _, cx| app.confirm(cx))),
                )
                .into_any_element(),
        )
    }
}
