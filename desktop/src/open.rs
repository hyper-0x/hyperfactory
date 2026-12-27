//! Choosing a project folder, setting it up, and moving the service to it.

use std::path::Path;

use factory_client::{RunState, project};
use factory_ui::InputState;
use gpui::{Context, Entity, PathPromptOptions, Window};
use serde_json::json;

use crate::{
    app::{App, Ask, Link, Screen, input},
    projects::{self, Project, Reply, refusal},
    settings,
};

/// The setup of a folder, before it is saved. The protected paths are in
/// `App::protected`.
pub struct Form {
    pub folder: String,
    pub branches: Vec<String>,
    pub branch: String,
    /// The list of branches is open.
    pub choosing: bool,
    pub checks: Vec<Entity<InputState>>,
    pub note: Option<String>,
    pub advice: Option<String>,
}

/// What stops the service that is running.
#[derive(Clone, PartialEq)]
pub enum Then {
    Open(Project),
    /// Save the form and open it.
    Save,
}

fn check_field(window: &mut Window, cx: &mut Context<App>, value: &str) -> Entity<InputState> {
    let field = input(window, cx, "A command, such as npm test", false);
    field.update(cx, |s, cx| s.set_value(value.to_owned(), window, cx));
    field
}

impl App {
    /// The project that was open last, if it is still set up.
    pub(crate) fn open_last(&mut self, cx: &mut Context<Self>) {
        self.known = projects::known(&self.data);
        let last = settings::project(&self.data);
        match last.map(|folder| (self.known.iter().find(|p| p.folder == folder), folder)) {
            Some((Some(found), _)) => {
                let found = found.clone();
                self.open(found, cx);
            }
            Some((None, folder)) if !Path::new(&folder).is_dir() => self.link = Link::Gone(folder),
            _ => self.link = Link::NoProject,
        }
    }

    /// The system's folder dialog.
    pub fn choose_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(paths))) = chosen.await else {
                return;
            };
            let Some(folder) = paths.first() else { return };
            let folder = folder.to_string_lossy().into_owned();
            let _ = this.update_in(cx, |app, window, cx| app.look(folder, false, window, cx));
        })
        .detach();
    }

    /// Asks `src/project.ts` and gives `done` what it says.
    fn project_call(
        &mut self,
        args: Vec<String>,
        input: String,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Reply, Option<&mut Window>, &mut Context<Self>) + 'static,
    ) {
        self.looking = true;
        self.looks += 1;
        self.refused = None;
        let (asked, options, data) = (self.looks, self.options.clone(), self.data.clone());
        let work = cx.background_executor().spawn(async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            project(&options, &data, &args, &input)
                .map_err(refusal)
                .and_then(|line| projects::reply(&line))
        });
        let handle = window.map(|w| w.window_handle());
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let finish = |app: &mut Self, window: Option<&mut Window>, cx: &mut Context<Self>| {
                if app.looks != asked {
                    return;
                }
                app.looking = false;
                match result {
                    Ok(reply) => done(app, reply, window, cx),
                    Err(refused) => {
                        app.refused = Some(refused);
                        app.reveal_refusal.set(true);
                    }
                }
                cx.notify();
            };
            match handle {
                Some(handle) => {
                    let _ = handle.update(cx, |_, window, cx| {
                        let _ = this.update(cx, |app, cx| finish(app, Some(window), cx));
                    });
                }
                None => {
                    let _ = this.update(cx, |app, cx| finish(app, None, cx));
                }
            }
        })
        .detach();
        cx.notify();
    }

    /// A folder was chosen. One that is set up is opened; otherwise, or with
    /// `change`, its form is shown.
    pub fn look(
        &mut self,
        folder: String,
        change: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let args = vec!["look".to_owned(), folder];
        self.project_call(
            args,
            String::new(),
            Some(window),
            cx,
            move |app, reply, window, cx| {
                if let Some(config) = reply.config.clone()
                    && !change
                {
                    let folder = reply.folder;
                    app.switch_or_ask(Then::Open(Project { folder, config }), cx);
                    return;
                }
                let Some(window) = window else { return };
                app.show_form(reply, window, cx);
            },
        );
    }

    fn show_form(&mut self, reply: Reply, window: &mut Window, cx: &mut Context<Self>) {
        let mut checks: Vec<_> = reply
            .checks
            .iter()
            .map(|c| check_field(window, cx, c))
            .collect();
        if checks.is_empty() {
            checks.push(check_field(window, cx, ""));
        }
        let protected = reply.protected.join("\n");
        self.protected
            .update(cx, |s, cx| s.set_value(protected, window, cx));
        let folders = reply.folders.join("\n");
        self.folders
            .update(cx, |s, cx| s.set_value(folders, window, cx));
        self.go(Screen::Project, cx);
        self.form = Some(Form {
            folder: reply.folder,
            branches: reply.branches,
            branch: reply.branch,
            choosing: false,
            checks,
            note: reply.note,
            advice: reply.advice,
        });
    }

    /// The advice is about the base branch: asked again when another is chosen.
    pub fn look_at_branch(&mut self, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let args = vec!["look".to_owned(), form.folder.clone(), form.branch.clone()];
        self.project_call(args, String::new(), None, cx, |app, reply, _, _| {
            if let Some(form) = &mut app.form {
                form.advice = reply.advice;
            }
        });
    }

    pub fn add_check(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let field = check_field(window, cx, "");
        if let Some(form) = &mut self.form {
            field.update(cx, |s, cx| s.focus(window, cx));
            form.checks.push(field);
        }
        cx.notify();
    }

    /// Something has been typed as a check.
    pub fn form_ready(&self, cx: &gpui::App) -> bool {
        self.form.as_ref().is_some_and(|form| {
            form.checks
                .iter()
                .any(|c| !c.read(cx).value().trim().is_empty())
        })
    }

    /// A run is working, and would be marked as failed by a restart.
    pub(crate) fn run_working(&self) -> bool {
        matches!(self.link, Link::Up(_))
            && matches!(&self.state, Some(Ok(state)) if state.runs.iter().any(|r| matches!(
                r.state,
                RunState::Building | RunState::Checking | RunState::Reviewing | RunState::Publishing
            )))
    }

    pub fn switch_or_ask(&mut self, then: Then, cx: &mut Context<Self>) {
        let same = matches!(&then, Then::Open(p) if Some(p) == self.project.as_ref())
            && matches!(self.link, Link::Up(_) | Link::Starting);
        if same {
            self.go(Screen::Runs, cx);
        } else if self.run_working() {
            self.ask = Some(Ask::Switch(then));
            self.error = None;
            cx.notify();
        } else {
            self.switch(then, cx);
        }
    }

    pub(crate) fn switch(&mut self, then: Then, cx: &mut Context<Self>) {
        match then {
            Then::Open(found) => self.open(found, cx),
            Then::Save => self.save(cx),
        }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let checks: Vec<String> = form
            .checks
            .iter()
            .map(|c| c.read(cx).value().to_string())
            .collect();
        let protected = self.protected.read(cx).value().to_string();
        let folders = self.folders.read(cx).value().to_string();
        let choice = json!({
            "folder": form.folder,
            "baseBranch": form.branch,
            "checks": checks,
            "protectedPaths": protected.lines().collect::<Vec<_>>(),
            "checkFolders": folders.lines().collect::<Vec<_>>(),
        });
        self.project_call(
            vec!["save".to_owned()],
            choice.to_string(),
            None,
            cx,
            |app, reply, _, cx| {
                if let Some(config) = reply.config {
                    let folder = reply.folder;
                    app.open(Project { folder, config }, cx);
                }
            },
        );
    }

    /// Moves the service to a project and remembers it.
    fn open(&mut self, found: Project, cx: &mut Context<Self>) {
        self.options.config = found.config.clone();
        self.options.data_dir = found.data();
        // Installed once for all projects.
        self.options.tools_dir = self.data.join("tools");
        self.failures = Default::default();
        self.seen_end.clear();
        self.open_logs.clear();
        if let Err(error) = settings::save_project(&self.data, &found.folder) {
            self.failures.put(
                Screen::Runs,
                format!("This project will not be open next time: {error}"),
            );
        }
        self.project = Some(found);
        self.known = projects::known(&self.data);
        self.form = None;
        self.refused = None;
        self.looking = false;
        self.looks += 1;
        self.screen = Screen::Runs;
        self.start(cx);
    }
}
