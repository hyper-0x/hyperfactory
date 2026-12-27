//! Which tool does the work, and how it signs in.

use factory_client::{Connections, PaperclipInstall, PaperclipState, SignIn, ToolId, ToolStatus};
use factory_ui::{
    Block, Button, ButtonKind, ErrorNote, KeyValue, PanelHead, Spinner, StatePill, Status, Tabs,
    TextInput, brand, h_flex, theme, tokens, tokens::Type as _, v_flex,
};
use gpui::{
    AnyElement, Context, Div, IntoElement, ParentElement as _, SharedString, Styled as _, canvas,
    div, prelude::FluentBuilder as _,
};

use super::{failed, loading, on, page};
use crate::{
    app::{App, Ask, PROVIDERS},
    model,
};

impl App {
    pub(super) fn connections_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        if let Some(blocked) = self.without_service("Connections", cx) {
            return blocked;
        }
        let header = PanelHead::new("Connections");
        let all = match &self.connections {
            None => return loading(header, "Looking for tools"),
            Some(Err(error)) => {
                return page(
                    "connections-error",
                    header,
                    vec![failed(&cx.entity(), error)],
                );
            }
            Some(Ok(all)) => all,
        };
        let header = header.note(match &all.selected {
            Some(s) => format!("In use: {}", model::tool_name(s.tool)),
            None => "No tool is chosen yet.".to_owned(),
        });
        let mut body = Vec::new();
        if let Some(error) = self.failures.get(&self.screen) {
            body.push(ErrorNote::new(error.to_owned()).into_any_element());
        }
        body.extend(all.tools.iter().map(|tool| self.tool(tool, all, cx)));
        body.push(self.key_card(all, cx));
        body.push(self.paperclip_card(cx));
        page("connections", header, body)
    }

    fn tool(&self, tool: &ToolStatus, all: &Connections, cx: &mut Context<Self>) -> AnyElement {
        let me = cx.entity();
        let id = tool.id;
        let selected = all.selected.as_ref().filter(|s| s.tool == id);
        let demo = id == ToolId::Demo;
        let mut card = Block::new().title(tool.name.clone());
        if let Some(selected) = selected {
            let how = match (selected.provider, demo) {
                (_, true) => "In use".to_owned(),
                (Some(p), _) => format!("In use with an API key from {}", model::provider_name(p)),
                (None, _) => "In use with its own sign-in".to_owned(),
            };
            let how = match &selected.model {
                Some(model) => format!("{how}, model {model}"),
                None => how,
            };
            card = card.child(h_flex().child(StatePill::new(Status::Done, how)));
        }
        if !demo {
            card = card.child(
                KeyValue::new(
                    "Path",
                    tool.path.clone().unwrap_or_else(|| "not found".to_owned()),
                )
                .mono(),
            );
        }
        if tool.path.is_some() {
            let signed = match tool.sign_in {
                SignIn::In => "signed in",
                SignIn::Out => "not signed in",
                SignIn::NotNeeded => "not needed",
                SignIn::Unsupported => "signed in in a way that cannot be used yet",
                SignIn::Unknown => "not known",
            };
            card = card
                .child(KeyValue::new(
                    "Version",
                    tool.version
                        .clone()
                        .unwrap_or_else(|| "did not answer".to_owned()),
                ))
                .child(KeyValue::new("Sign-in", signed))
                .child(KeyValue::new("Billing", model::billing_word(tool.billing)));
        }
        if let Some(note) = &tool.detail {
            card = card.child(KeyValue::new("Note", note.clone()));
        }
        if demo {
            card = card.child(KeyValue::new(
                "Note",
                "Writes one small file, and its review finds nothing. For trying things out.",
            ));
        }

        let mut actions = h_flex().flex_wrap().gap(tokens::space::S);
        if let Some(install) = tool
            .install
            .as_ref()
            .filter(|install| install.offered || tool.path.is_none())
        {
            if install.running {
                card = card.child(
                    h_flex()
                        .gap(tokens::space::S)
                        .child(Spinner::new())
                        .child("Installing"),
                );
            } else {
                actions = actions.child(
                    Button::new(("install", id as usize), "Install…")
                        .on_click(on(&me, move |app, window, cx| {
                            app.ask(Ask::Install(id), window, cx)
                        })),
                );
            }
            if let Some(error) = &install.error {
                card = card.child(ErrorNote::new(error.clone()));
            }
        }
        let key_only = model::key_only(id);
        if !demo && !key_only && tool.path.is_some() {
            actions = actions.child(
                Button::new(("sign-in", id as usize), "Sign in…")
                    .on_click(on(&me, move |app, _, cx| app.sign_in(id, cx))),
            );
            card = card.child(div().child(
                "Sign in opens a Terminal window with the tool's own sign-in. Come back here when it is done.",
            ));
        }

        let draft = self.drafts[id as usize];
        let key = key_only || draft.key;
        if !demo && !tool.providers.is_empty() && !key_only {
            let me = me.clone();
            card = card.child(Tabs::new(
                SharedString::from(format!("auth-{}", id as usize)),
                ["Own sign-in", "API key"],
                usize::from(draft.key),
                move |i, _, cx| {
                    me.update(cx, |app, cx| {
                        app.drafts[id as usize].key = i == 1;
                        cx.notify();
                    })
                },
            ));
        }
        if !demo && key && !tool.providers.is_empty() {
            let me = me.clone();
            card = card
                .child(KeyValue::new("Provider", "whose key to use"))
                .child(Tabs::new(
                    SharedString::from(format!("provider-{}", id as usize)),
                    tool.providers.iter().map(|p| model::provider_name(*p)),
                    draft.provider,
                    move |i, _, cx| {
                        me.update(cx, |app, cx| {
                            app.drafts[id as usize].provider = i;
                            cx.notify();
                        })
                    },
                ));
        }
        if !demo && let Some(field) = self.models.get(id as usize) {
            card = card.child(TextInput::new("Model", field));
        }
        // Nothing to do where the card asks for what is already in use.
        let change = all.selected.as_ref() != Some(&self.wanted(id, cx));
        let usable = change && (demo || tool.path.is_some());
        actions = actions.child(
            Button::new(
                ("use", id as usize),
                if demo {
                    "Use the demo"
                } else {
                    "Use this tool"
                },
            )
            .kind(ButtonKind::Primary)
            .busy(self.busy)
            .disabled(!usable)
            .on_click(on(&me, move |app, _, cx| app.choose(id, cx))),
        );
        card.child(actions).into_any_element()
    }

    fn paperclip_card(&self, cx: &mut Context<Self>) -> AnyElement {
        let me = cx.entity();
        // Nothing to do with it here: one quiet line.
        if matches!(&self.paperclip, Some(Ok(s)) if s.state == PaperclipState::Missing
            && s.install.is_none())
        {
            return div()
                .small()
                .text_color(theme::colors(cx).muted)
                .child("Paperclip is not installed, so it cannot be used yet.")
                .into_any_element();
        }
        let mut card = Block::new()
            .title("Paperclip")
            .child(div().child(
                format!("Assign a task to {} in Paperclip and it becomes a run here. Only you can approve it, here.", brand::SHORT_NAME),
            ))
            .child(div().child(
                "While it is on, other programs on this computer can use Paperclip too, and could ask for runs.",
            ));
        // Why what was asked for here was not done.
        if let Some(why) = &self.paperclip_refused {
            card = card.child(self.revealed(why));
        }
        let status = match &self.paperclip {
            None => {
                return card
                    .child(h_flex().child(Spinner::new()))
                    .into_any_element();
            }
            Some(Err(error)) => {
                return card.child(failed(&me, error)).into_any_element();
            }
            Some(Ok(status)) => status,
        };
        if let Some(install) = &status.install {
            return self.paperclip_install(card, install, cx);
        }
        let (badge, word) = model::paperclip_word(status.state);
        let mut card = card.child(h_flex().child(StatePill::new(badge, word)));
        if let Some(version) = &status.version {
            card = card.child(KeyValue::new("Version", version.clone()));
        }
        if let Some(detail) = &status.detail {
            card = if status.state == PaperclipState::Failed {
                card.child(ErrorNote::new(detail.clone()))
            } else {
                card.child(KeyValue::new("Note", detail.clone()))
            };
        }
        let switches = model::paperclip_switches(status.state);
        let removable = model::paperclip_removable(status);
        if switches.is_empty() {
            return card.into_any_element();
        }
        let mut actions = h_flex().flex_wrap().gap(tokens::space::S);
        for &(label, press) in switches {
            let mut switch = Button::new(label, label).disabled(press.is_none());
            if let Some(turn_on) = press {
                switch = switch
                    .busy(self.busy)
                    .on_click(on(&me, move |app, _, cx| app.switch_paperclip(turn_on, cx)));
                if turn_on {
                    switch = switch.kind(ButtonKind::Primary);
                }
            }
            actions = actions.child(switch);
        }
        if removable {
            actions = actions.child(
                Button::new("paperclip-remove", "Remove…")
                    .kind(ButtonKind::Danger)
                    .busy(self.busy)
                    .on_click(on(&me, |app, window, cx| {
                        app.ask(Ask::RemovePaperclip, window, cx)
                    })),
            );
        }
        let url = status.url.clone().filter(|url| model::local_url(url));
        if let Some(url) = url.filter(|_| status.state == PaperclipState::On) {
            actions = actions.child(
                Button::new("paperclip-open", "Open Paperclip")
                    .kind(ButtonKind::Primary)
                    .on_click(move |_, _, cx| cx.open_url(&url)),
            );
        }
        card.child(actions).into_any_element()
    }

    /// The Paperclip card while Paperclip is not installed.
    fn paperclip_install(
        &self,
        card: Block,
        install: &PaperclipInstall,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let me = cx.entity();
        if install.running {
            return card
                .child(h_flex().gap(tokens::space::S).child(Spinner::new()).child(
                    if self.cancelling {
                        "Cancelling"
                    } else {
                        "Installing. This may take several minutes."
                    },
                ))
                .child(
                    h_flex().child(
                        Button::new("paperclip-cancel", "Cancel")
                            .busy(self.busy)
                            .disabled(self.cancelling)
                            .on_click(on(&me, |app, _, cx| app.cancel_paperclip_install(cx))),
                    ),
                )
                .into_any_element();
        }
        let (mut card, label) = match &install.error {
            Some(error) => {
                let card = match model::unsaid(error, self.paperclip_refused.as_deref()) {
                    Some(error) => card.child(self.revealed(error)),
                    None => card,
                };
                (card, "Install again…")
            }
            None => {
                let (badge, word) = model::paperclip_word(PaperclipState::Missing);
                (
                    card.child(h_flex().child(StatePill::new(badge, word))),
                    "Install…",
                )
            }
        };
        card = card.child(
            h_flex().child(
                Button::new("paperclip-install", label)
                    .kind(ButtonKind::Primary)
                    .busy(self.busy)
                    .on_click(on(&me, |app, window, cx| {
                        app.ask(Ask::InstallPaperclip, window, cx)
                    })),
            ),
        );
        card.into_any_element()
    }

    /// An error note that is scrolled to when `reveal_refusal` is set.
    fn revealed(&self, why: &str) -> Div {
        let reveal = self.reveal_refusal.clone();
        let shown = canvas(
            move |bounds, window, _| {
                if reveal.take() {
                    window.request_autoscroll(bounds);
                }
            },
            |_, _, _, _| {},
        );
        div()
            .relative()
            .flex_none()
            .w_full()
            .child(ErrorNote::new(why.to_owned()))
            .child(shown.absolute().inset_0())
    }

    fn key_card(&self, all: &Connections, cx: &mut Context<Self>) -> AnyElement {
        let me = cx.entity();
        let rows = all.providers.iter().filter_map(|provider| {
            let id = provider.id;
            let field = self.key_field(id)?;
            let number = PROVIDERS.iter().position(|p| *p == id)?;
            let typed = !field.read(cx).value().is_empty();
            Some(
                v_flex()
                    .w_full()
                    .gap(tokens::space::S)
                    .child(KeyValue::new(
                        provider.name.clone(),
                        match &provider.problem {
                            Some(problem) => problem.clone(),
                            None if provider.has_key => {
                                "A key is saved. It is not shown again.".into()
                            }
                            None => "No key saved.".into(),
                        },
                    ))
                    .child(TextInput::new("New key", field))
                    .child(
                        h_flex()
                            .gap(tokens::space::S)
                            .child(
                                Button::new(("save-key", number), "Save key")
                                    .busy(self.busy)
                                    .disabled(!typed)
                                    .on_click(on(&me, move |app, window, cx| {
                                        app.save_key(id, window, cx)
                                    })),
                            )
                            .when(provider.has_key, |row| {
                                row.child(
                                    Button::new(("delete-key", number), "Delete…")
                                        .kind(ButtonKind::Danger)
                                        .on_click(on(&me, move |app, window, cx| {
                                            app.ask(Ask::DeleteKey(id), window, cx)
                                        })),
                                )
                            }),
                    ),
            )
        });
        Block::new()
            .title("API keys")
            .child("Keys are kept in this computer's key store.")
            .children(rows.collect::<Vec<_>>())
            .into_any_element()
    }
}
