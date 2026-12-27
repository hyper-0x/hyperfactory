//! What the window knows and what its buttons do. Every call to the service
//! runs on a background thread.

use std::{
    cell::Cell,
    collections::HashSet,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
    time::Duration,
};

use factory_client::{
    Action, Change, Client, Connections, Error, Options, PaperclipStatus, ProviderId, Run,
    RunDetail, RunState, Selection, Service, State, ToolId, bundle_resources,
};
use factory_ui::{
    InputEvent, InputState, Status, TextareaState, brand,
    theme::{self, Appearance, Choice, Library},
};
use futures::{StreamExt as _, channel::mpsc};
use gpui::{
    AppContext as _, Context, Entity, FocusHandle, Focusable as _, KeyBinding, Task, Window,
    WindowAppearance,
};

use crate::{
    model,
    open::{Form, Then},
    projects::{Project, Refusal},
    settings,
};

#[derive(Clone, PartialEq)]
pub enum Screen {
    Runs,
    Run(String),
    Connections,
    Settings,
    Licences,
    /// The form for a project's setup.
    Project,
}

/// The service.
pub enum Link {
    /// What has to be set before it can be started.
    Missing(Vec<String>),
    /// No project has been chosen yet.
    NoProject,
    /// The folder of the project is not there any more.
    Gone(String),
    Starting,
    Up(Arc<Service>),
    Down(String),
}

gpui::actions!(hyperfactory, [NewRequest]);

/// Cmd+N opens the request screen from anywhere.
pub fn bind_keys(app: Entity<App>, cx: &mut gpui::App) {
    cx.bind_keys([KeyBinding::new("secondary-n", NewRequest, None)]);
    cx.on_action(move |_: &NewRequest, cx| app.update(cx, |app, cx| app.new_request(cx)));
}

/// The views of a run.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tab {
    Overview,
    Checks,
    Review,
    Changes,
    Events,
}

impl Tab {
    pub const ALL: [Tab; 5] = [
        Tab::Overview,
        Tab::Checks,
        Tab::Review,
        Tab::Changes,
        Tab::Events,
    ];
}

#[derive(Clone, PartialEq)]
pub enum Ask {
    /// The commit that was on screen when the question was asked.
    Approve {
        run: String,
        sha: String,
    },
    Reject(String),
    Cancel(String),
    Install(ToolId),
    InstallPaperclip,
    RemovePaperclip,
    DeleteKey(ProviderId),
    /// Stop the service while a run is working.
    Switch(Then),
    /// Quit while a run is working.
    Quit,
}

impl Ask {
    /// The answer is on its way: closing now would look like taking it back.
    fn held(&self, sending: bool) -> bool {
        sending && matches!(self, Ask::Approve { .. } | Ask::Reject(_) | Ask::Cancel(_))
    }
}

/// What the question before approving says of its commit, as it was when the
/// question was opened.
pub struct Asked {
    attempt: u32,
    pub branch: Option<String>,
    pub unseen: bool,
    pub against: Vec<(Option<Status>, String)>,
    /// Not all of the change is shown, or none of it.
    pub cut: Option<String>,
    pub packages: Option<String>,
}

/// How a tool is to be used, before it is chosen.
#[derive(Clone, Copy, Default)]
pub struct Draft {
    pub key: bool,
    pub provider: usize,
}

/// One load at a time; a change during it asks for one more.
#[derive(Default)]
struct Slot {
    loading: bool,
    again: bool,
}

pub const PROVIDERS: [ProviderId; 3] = [
    ProviderId::Anthropic,
    ProviderId::Openai,
    ProviderId::Openrouter,
];

pub struct App {
    pub(crate) options: Options,
    /// `FACTORY_CONFIG` names the config: there are no projects to choose.
    pub fixed: bool,
    pub project: Option<Project>,
    pub known: Vec<Project>,
    pub form: Option<Form>,
    pub protected: Entity<TextareaState>,
    /// The folders the checks need, one per line.
    pub folders: Entity<TextareaState>,
    /// A folder is being looked at or saved.
    pub looking: bool,
    /// Grows with each question, so late answers are dropped.
    pub(crate) looks: u64,
    pub refused: Option<Refusal>,
    /// The note of a refusal has arrived and is to be scrolled to.
    pub reveal_refusal: Rc<Cell<bool>>,
    /// The licence notices an app bundle carries.
    pub notices: Vec<(String, String)>,
    pub data: PathBuf,
    pub library: Library,
    pub choice: Choice,
    pub theme_errors: Vec<String>,
    pub link: Link,
    /// Grows with each start, so late replies from an older service are dropped.
    generation: u64,
    /// The last start. The next one waits for it, so there are never two.
    starting: Option<Task<()>>,
    pub screen: Screen,
    pub state: Option<Result<State, String>>,
    /// The run on screen and its diff.
    pub detail: Option<Result<(RunDetail, String), String>>,
    pub connections: Option<Result<Connections, String>>,
    pub paperclip: Option<Result<PaperclipStatus, String>>,
    /// Why the last thing asked of Paperclip was not done.
    pub paperclip_refused: Option<String>,
    /// Cancel was pressed, and the install has not ended yet.
    pub cancelling: bool,
    /// The choice the cards were last set to.
    shown_choice: Option<Selection>,
    pub ask: Option<Ask>,
    pub(crate) asked_about: Option<Asked>,
    /// Grows whenever a question opens or closes, so a late answer finds the
    /// one it belongs to, or none.
    pub(crate) asked: u64,
    pub busy: bool,
    /// What the service said no to, in the open question.
    pub error: Option<String>,
    pub failures: model::Failures,
    /// The changes that have been on screen to their end.
    pub seen_end: HashSet<String>,
    /// The view of the run on screen; none until the run has arrived.
    pub tab: Option<Tab>,
    /// What is typed for a new request. It stays until the service has taken it.
    pub request_text: Entity<TextareaState>,
    pub sending: bool,
    /// Sending was tried, so an empty text is answered.
    pub tried: bool,
    /// The text the service has taken, to be cleared on the next draw.
    pub(crate) taken: Option<String>,
    pub(crate) focus_request: bool,
    /// The parts of the window Tab goes through, in order.
    pub(crate) areas: [FocusHandle; 4],
    pub open_logs: HashSet<String>,
    /// Indexed by `ToolId as usize`.
    pub drafts: [Draft; 6],
    pub comment: Entity<TextareaState>,
    /// In the order of `PROVIDERS`.
    pub keys: [Entity<InputState>; 3],
    /// In the order of `ToolId`.
    pub models: [Entity<InputState>; 5],
    state_slot: Slot,
    detail_slot: Slot,
    connections_slot: Slot,
    paperclip_slot: Slot,
    /// A test draws the screens without a service.
    #[cfg(test)]
    pub(crate) as_up: bool,
    /// How often the service was to be changed: a request or an action.
    #[cfg(test)]
    pub(crate) requests: usize,
}

/// What `seen_end` holds: no other run, attempt or commit answers to it.
pub(crate) fn seen_key(run: &str, attempt: u32, sha: &str) -> String {
    format!("{run}/{attempt}/{sha}")
}

/// A run and its diff, of the same commit: they are two questions, and the run
/// can move on between them.
fn both(
    run: impl Fn() -> Result<RunDetail, Error>,
    diff: impl Fn() -> Result<String, Error>,
) -> Result<(RunDetail, String), Error> {
    let mut before = run()?;
    loop {
        let diff = diff()?;
        let after = run()?;
        if (after.run.attempt, &after.run.head_sha) == (before.run.attempt, &before.run.head_sha) {
            return Ok((after, diff));
        }
        before = after;
    }
}

/// The service's own words when it refuses; ours around them otherwise.
fn said(error: Error) -> String {
    match error {
        Error::Refused(reason) => reason,
        other => other.to_string(),
    }
}

fn missing(options: &Options, bundled: bool) -> Vec<String> {
    let mut missing = Vec::new();
    if bundled {
        // The service's own default is beside it, inside the app.
        if !options.config.as_os_str().is_empty() && options.data_dir.as_os_str().is_empty() {
            missing.push(format!(
                "FACTORY_CONFIG is set without FACTORY_DATA, and {} does not write into itself. \
                 Set FACTORY_DATA too, or unset FACTORY_CONFIG.",
                brand::NAME
            ));
        }
        let main = options.service_dir.join("src/main.ts");
        for file in [Some(&main), options.node.as_ref()].into_iter().flatten() {
            if !file.is_file() {
                missing.push(format!(
                    "This copy of {} is incomplete: {} is missing. Install it again.",
                    brand::NAME,
                    file.display()
                ));
            }
        }
    } else if options.service_dir.as_os_str().is_empty() {
        missing.push(
            "FACTORY_SERVICE_DIR is not set. Set it to the folder that holds src/main.ts."
                .to_owned(),
        );
    }
    missing
}

/// Every file in the bundle's licenses folder, by name.
fn notices(resources: &Path) -> Vec<(String, String)> {
    let Ok(entries) = std::fs::read_dir(resources.join("licenses")) else {
        return Vec::new();
    };
    let mut notices: Vec<(String, String)> = entries
        .flatten()
        .filter_map(|entry| {
            let text = String::from_utf8_lossy(&std::fs::read(entry.path()).ok()?).into_owned();
            Some((entry.file_name().to_string_lossy().into_owned(), text))
        })
        .collect();
    notices.sort();
    notices
}

impl App {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let program = std::env::current_exe().unwrap_or_default();
        let resources = bundle_resources(&program);
        let mut options = Options::for_program(&program);
        // A development build knows the service beside it.
        if cfg!(debug_assertions)
            && resources.is_none()
            && options.service_dir.as_os_str().is_empty()
        {
            options.service_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/..").into();
        }
        Self::with(options, settings::folder(), resources, window, cx)
    }

    /// `new` with its surroundings given, so that a test chooses them.
    pub(crate) fn with(
        options: Options,
        data: PathBuf,
        resources: Option<PathBuf>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut library = Library::shipped();
        let theme_errors = library.load_folder(&data.join("themes"));
        let (choice, damaged) = settings::theme(&data);
        let mut theme_errors = theme_errors;
        theme_errors.extend(damaged);

        let request_text = textarea(
            window,
            cx,
            "First line: the title. Then anything the tool should know.",
        );
        let comment = textarea(window, cx, "What has to be different");
        let protected = textarea(window, cx, "One per line, such as docs or src/keys.ts");
        let keys = PROVIDERS.map(|_| input(window, cx, "Paste a key", true));
        let models =
            std::array::from_fn(|_| input(window, cx, "Only if the tool asks for one", false));
        let folders = textarea(window, cx, "One per line, such as node_modules");
        cx.observe_window_appearance(window, |app, window, cx| app.apply_theme(window, cx))
            .detach();
        // Tools are installed and signed in to outside this window.
        cx.observe_window_activation(window, |app, window, cx| {
            if window.is_window_active() && app.screen == Screen::Connections {
                app.refresh_connections(cx);
                app.refresh_paperclip(cx);
            }
        })
        .detach();

        let missing = missing(&options, resources.is_some());
        let fixed = !options.config.as_os_str().is_empty();
        let mut app = Self {
            options,
            fixed,
            project: None,
            known: Vec::new(),
            form: None,
            protected,
            folders,
            looking: false,
            looks: 0,
            refused: None,
            reveal_refusal: Default::default(),
            notices: resources.as_deref().map(notices).unwrap_or_default(),
            data,
            library,
            choice,
            theme_errors,
            link: Link::Missing(missing.clone()),
            generation: 0,
            starting: None,
            screen: Screen::Runs,
            state: None,
            detail: None,
            connections: None,
            paperclip: None,
            paperclip_refused: None,
            cancelling: false,
            shown_choice: None,
            ask: None,
            asked_about: None,
            asked: 0,
            busy: false,
            error: None,
            failures: Default::default(),
            seen_end: HashSet::new(),
            open_logs: HashSet::new(),
            tab: None,
            request_text,
            sending: false,
            tried: false,
            taken: None,
            focus_request: false,
            areas: std::array::from_fn(|_| cx.focus_handle()),
            #[cfg(test)]
            as_up: false,
            #[cfg(test)]
            requests: 0,
            drafts: Default::default(),
            comment,
            keys,
            models,
            state_slot: Slot::default(),
            detail_slot: Slot::default(),
            connections_slot: Slot::default(),
            paperclip_slot: Slot::default(),
        };
        app.apply_theme(window, cx);
        if missing.is_empty() {
            if app.fixed {
                app.start(cx);
            } else {
                app.open_last(cx);
            }
        }
        app
    }

    fn apply_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let system = Appearance::from(window.appearance());
        let theme = self.library.pick(&self.choice, system);
        // The title bar is the system's: it is told the chosen theme's side.
        // Later, because telling it calls back into the window.
        let side = (!self.choice.follow_system).then_some(match theme.appearance {
            Appearance::Dark => WindowAppearance::Dark,
            Appearance::Light => WindowAppearance::Light,
        });
        cx.defer(move |cx| cx.set_window_appearance(side));
        theme::activate(theme, cx);
        cx.notify();
    }

    pub fn set_choice(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        self.choice = choice;
        if let Err(error) = settings::save_theme(&self.data, &self.choice) {
            self.theme_errors = vec![format!("The choice could not be saved: {error}")];
        }
        self.apply_theme(window, cx);
    }

    /// Starts the service, or starts it again.
    pub fn start(&mut self, cx: &mut Context<Self>) {
        self.generation += 1;
        let generation = self.generation;
        let old = match std::mem::replace(&mut self.link, Link::Starting) {
            Link::Up(old) => Some(old),
            _ => None,
        };
        self.state = None;
        self.detail = None;
        self.connections = None;
        self.paperclip = None;
        self.paperclip_refused = None;
        self.cancelling = false;
        self.shown_choice = None;
        self.close_question();
        self.busy = false;
        self.cut_off();
        self.error = None;
        self.state_slot = Slot::default();
        self.detail_slot = Slot::default();
        self.connections_slot = Slot::default();
        self.paperclip_slot = Slot::default();
        // The service would only fail on a folder that is not there.
        let gone = self
            .project
            .as_ref()
            .filter(|p| !Path::new(&p.folder).is_dir())
            .map(|p| p.folder.clone());
        let wanted = gone.is_none();
        if let Some(folder) = gone {
            self.link = Link::Gone(folder);
        }
        let options = self.options.clone();
        let before = self.starting.take();
        cx.notify();
        self.starting = Some(cx.spawn(async move |this, cx| {
            // The one before has ended what it started when it is done.
            if let Some(before) = before {
                before.await;
            }
            // Dropping a service waits for it to end.
            cx.background_executor()
                .spawn(async move { drop(old) })
                .await;
            let current = this.read_with(cx, |app, _| app.generation == generation);
            if !wanted || !matches!(current, Ok(true)) {
                return;
            }
            let started = cx
                .background_executor()
                .spawn(async move { Service::start(options).map(Arc::new) })
                .await;
            let unwanted = this.update(cx, |app, cx| {
                if app.generation != generation {
                    return Some(started);
                }
                match started {
                    Ok(service) => {
                        app.listen(&service, cx);
                        app.link = Link::Up(service);
                        app.refresh(cx);
                    }
                    Err(error) => app.link = Link::Down(error.to_string()),
                }
                cx.notify();
                None
            });
            cx.background_executor()
                .spawn(async move { drop(unwanted) })
                .await;
        }));
    }

    /// Follows the service's events, and notices when it stops.
    fn listen(&mut self, service: &Arc<Service>, cx: &mut Context<Self>) {
        enum Heard {
            Connected,
            Change(Change),
            Stopped(String),
        }
        let (send, mut heard) = mpsc::unbounded();
        let client = service.client();
        let service = Arc::downgrade(service);
        std::thread::spawn(move || {
            loop {
                if let Ok(events) = client.events() {
                    let _ = send.unbounded_send(Heard::Connected);
                    for change in events {
                        let _ = send.unbounded_send(Heard::Change(change));
                    }
                }
                // Gone: the app let go of it.
                let Some(service) = service.upgrade() else {
                    return;
                };
                if let Some(why) = service.exited() {
                    let _ = send.unbounded_send(Heard::Stopped(why));
                    return;
                }
                drop(service);
                std::thread::sleep(Duration::from_millis(500));
            }
        });
        let generation = self.generation;
        cx.spawn(async move |this, cx| {
            while let Some(heard) = heard.next().await {
                let current = this.update(cx, |app, cx| {
                    if app.generation != generation {
                        return false;
                    }
                    match heard {
                        // Changes made while not connected are not repeated.
                        Heard::Connected => app.refresh(cx),
                        Heard::Change(Change::Run(id)) => {
                            app.refresh_state(cx);
                            if app.screen == Screen::Run(id) {
                                app.refresh_run(cx);
                            }
                        }
                        Heard::Change(Change::Connections) => app.refresh_connections(cx),
                        Heard::Change(Change::Paperclip) => app.refresh_paperclip(cx),
                        Heard::Stopped(why) => {
                            app.link = Link::Down(why);
                            app.close_question();
                            app.busy = false;
                            app.cut_off();
                        }
                    }
                    cx.notify();
                    true
                });
                if !matches!(current, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }

    /// Lets go of the service, for the app to end it.
    pub fn stop(&mut self) -> Link {
        self.generation += 1;
        std::mem::replace(&mut self.link, Link::Starting)
    }

    fn close_question(&mut self) {
        self.ask = None;
        self.asked += 1;
    }

    fn client(&self) -> Option<Client> {
        match &self.link {
            Link::Up(service) => Some(service.client()),
            _ => None,
        }
    }

    fn request<T: Send + 'static>(
        &mut self,
        cx: &mut Context<Self>,
        work: impl FnOnce(Client) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Self, Result<T, String>, &mut Context<Self>) + 'static,
    ) {
        let Some(client) = self.client() else { return };
        let generation = self.generation;
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { work(client) })
                .await;
            let _ = this.update(cx, |app, cx| {
                if app.generation == generation {
                    done(app, result.map_err(said), cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.refresh_state(cx);
        self.refresh_connections(cx);
        self.refresh_paperclip(cx);
        if matches!(self.screen, Screen::Run(_)) {
            self.refresh_run(cx);
        }
    }

    fn refresh_state(&mut self, cx: &mut Context<Self>) {
        if self.state_slot.loading {
            self.state_slot.again = true;
            return;
        }
        self.state_slot.loading = true;
        self.request(
            cx,
            |client| client.state(),
            |app, result, cx| {
                app.state = Some(result);
                app.state_slot.loading = false;
                if std::mem::take(&mut app.state_slot.again) {
                    app.refresh_state(cx);
                }
            },
        );
    }

    fn refresh_run(&mut self, cx: &mut Context<Self>) {
        let Screen::Run(id) = self.screen.clone() else {
            return;
        };
        if self.detail_slot.loading {
            self.detail_slot.again = true;
            return;
        }
        self.detail_slot.loading = true;
        let asked = id.clone();
        self.request(
            cx,
            move |client| both(|| client.run(&id), || client.diff(&id)),
            move |app, result, cx| {
                app.detail_slot.loading = false;
                // The person may have moved on to another run meanwhile.
                let current = app.screen == Screen::Run(asked);
                if current {
                    app.show_detail(result);
                }
                if std::mem::take(&mut app.detail_slot.again) || !current {
                    app.refresh_run(cx);
                }
            },
        );
    }

    fn refresh_connections(&mut self, cx: &mut Context<Self>) {
        if self.connections_slot.loading {
            self.connections_slot.again = true;
            return;
        }
        self.connections_slot.loading = true;
        self.request(
            cx,
            |client| client.connections(),
            |app, result, cx| {
                app.connections = Some(result);
                app.connections_slot.loading = false;
                if std::mem::take(&mut app.connections_slot.again) {
                    app.refresh_connections(cx);
                }
            },
        );
    }

    fn refresh_paperclip(&mut self, cx: &mut Context<Self>) {
        if self.paperclip_slot.loading {
            self.paperclip_slot.again = true;
            return;
        }
        self.paperclip_slot.loading = true;
        self.request(
            cx,
            |client| client.paperclip(),
            |app, result, cx| {
                app.paperclip_is(result);
                app.paperclip_slot.loading = false;
                if std::mem::take(&mut app.paperclip_slot.again) {
                    app.refresh_paperclip(cx);
                }
            },
        );
    }

    pub(crate) fn paperclip_is(&mut self, now: Result<PaperclipStatus, String>) {
        // The install question was about what has changed since.
        if matches!(self.ask, Some(Ask::InstallPaperclip))
            && !self.busy
            && self.paperclip.as_ref() != Some(&now)
        {
            self.close_question();
        }
        if !matches!(&now, Ok(s) if s.install.as_ref().is_some_and(|i| i.running)) {
            self.cancelling = false;
        }
        // An install that was started can still fail: that is scrolled to.
        fn failure(status: &Result<PaperclipStatus, String>) -> Option<&String> {
            status.as_ref().ok()?.install.as_ref()?.error.as_ref()
        }
        if let Some(before) = &self.paperclip
            && failure(&now).is_some()
            && failure(&now) != failure(before)
        {
            self.reveal_refusal.set(true);
        }
        self.paperclip = Some(now);
    }

    /// Stops the install that is running.
    pub fn cancel_paperclip_install(&mut self, cx: &mut Context<Self>) {
        self.cancelling = true;
        self.change_paperclip(cx, "The install was not cancelled", |c| {
            c.paperclip_cancel_install()
        });
    }

    /// Switches Paperclip on or off.
    pub fn switch_paperclip(&mut self, on: bool, cx: &mut Context<Self>) {
        self.change_paperclip(cx, "Paperclip was not switched", move |client| {
            if on {
                client.paperclip_on()
            } else {
                client.paperclip_off()
            }
        });
    }

    pub fn change_paperclip(
        &mut self,
        cx: &mut Context<Self>,
        failed: &'static str,
        work: impl FnOnce(Client) -> Result<PaperclipStatus, Error> + Send + 'static,
    ) {
        let asked = self.asked;
        self.busy = true;
        self.error = None;
        self.paperclip_refused = None;
        self.request(cx, work, move |app, result, cx| {
            app.busy = false;
            if app.asked == asked {
                app.close_question();
            }
            match result {
                Ok(status) => app.paperclip_is(Ok(status)),
                Err(error) => {
                    app.cancelling = false;
                    app.paperclip_refused = Some(format!("{failed}: {error}"));
                    app.reveal_refusal.set(true);
                }
            }
            // It may have moved on since the reply was made.
            app.refresh_paperclip(cx);
        });
        cx.notify();
    }

    pub fn saw_end(&mut self, change: String, cx: &mut Context<Self>) {
        if self.seen_end.insert(change) {
            cx.notify();
        }
    }

    pub fn go(&mut self, screen: Screen, cx: &mut Context<Self>) {
        // A failure counts as told only where its screen could show it.
        let shown = matches!(self.link, Link::Up(_))
            && match self.screen {
                Screen::Runs => matches!(self.state, Some(Ok(_))),
                Screen::Run(_) => matches!(self.detail, Some(Ok(_))),
                Screen::Connections => matches!(self.connections, Some(Ok(_))),
                _ => true,
            };
        if shown && screen != self.screen {
            self.failures.forget(&self.screen);
        }
        if self.screen == Screen::Connections && screen != self.screen {
            self.paperclip_refused = None;
        }
        self.screen = screen;
        self.error = None;
        self.refused = None;
        if self.screen != Screen::Project {
            // What is still being looked at is no longer wanted.
            self.form = None;
            self.looking = false;
            self.looks += 1;
        }
        match self.screen {
            Screen::Run(_) => {
                self.detail = None;
                self.tab = None;
                self.open_logs.clear();
                self.refresh_run(cx);
            }
            // Tools may have been installed or signed in to meanwhile.
            Screen::Connections => {
                self.refresh_connections(cx);
                self.refresh_paperclip(cx);
            }
            // What failed before may work now.
            Screen::Runs => self.refresh_state(cx),
            _ => {}
        }
        cx.notify();
    }

    /// No tool is chosen, so nothing can be built.
    pub(crate) fn no_tool(&self) -> bool {
        matches!(&self.connections, Some(Ok(all)) if all.selected.is_none())
    }

    pub fn ask(&mut self, ask: Ask, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(ask, Ask::Reject(_)) {
            self.comment.update(cx, |s, cx| s.set_value("", window, cx));
        }
        self.ask = Some(ask);
        self.asked_about = None;
        self.settle_question();
        self.asked += 1;
        self.error = None;
        cx.notify();
    }

    pub fn dismiss(&mut self, cx: &mut Context<Self>) {
        if self.ask.as_ref().is_some_and(|ask| ask.held(self.busy)) {
            return;
        }
        self.close_question();
        self.error = None;
        cx.notify();
    }

    /// What the question about approving `sha` is answered from, or nothing:
    /// without it there is nothing to warn from, so nothing to approve.
    pub fn loaded(&self, run: &str, sha: &str) -> Option<(&RunDetail, &str)> {
        let (Some(Ok(_)), Some(Ok((detail, diff)))) = (&self.state, &self.detail) else {
            return None;
        };
        (detail.run.id == run && detail.run.head_sha.as_deref() == Some(sha))
            .then_some((detail, diff))
    }

    /// Takes what the question before approving says, once, as soon as all of
    /// it is loaded.
    pub(crate) fn settle_question(&mut self) {
        if self.asked_about.is_some() {
            return;
        }
        let Some(Ask::Approve { run, sha }) = &self.ask else {
            return;
        };
        let Some((detail, diff)) = self.loaded(run, sha) else {
            return;
        };
        let cut = model::not_shown(detail, diff);
        let mut against = model::against(detail, diff);
        against.retain(|(_, text)| Some(text) != cut.as_ref());
        self.asked_about = Some(Asked {
            attempt: detail.run.attempt,
            branch: detail.run.branch.clone(),
            unseen: !diff.is_empty() && !self.end_seen(&detail.run, sha),
            against,
            cut,
            packages: self.packages_untried(detail),
        });
    }

    /// The open question's answer can be sent.
    pub fn ready(&self, cx: &gpui::App) -> bool {
        match &self.ask {
            Some(Ask::Reject(_)) => !self.comment.read(cx).value().trim().is_empty(),
            Some(Ask::Approve { run, sha }) => {
                self.asked_about.is_some() && self.loaded(run, sha).is_some()
            }
            Some(_) => true,
            None => false,
        }
    }

    /// Yes to the open question.
    pub fn confirm(&mut self, cx: &mut Context<Self>) {
        // Whatever else is under way.
        if matches!(self.ask, Some(Ask::Quit)) {
            self.close_question();
            cx.defer(crate::close_windows);
            return;
        }
        if self.busy || !self.ready(cx) {
            return;
        }
        match self.ask.clone() {
            Some(Ask::Approve { run, sha }) => self.act(run, Action::Approve { sha }, cx),
            Some(Ask::Reject(run)) => {
                let comment = self.comment.read(cx).value().trim().to_owned();
                self.act(run, Action::Reject { comment }, cx)
            }
            Some(Ask::Cancel(run)) => self.act(run, Action::Cancel, cx),
            Some(Ask::Switch(then)) => {
                self.close_question();
                self.switch(then, cx);
            }
            Some(Ask::Install(tool)) => {
                self.change_connections(cx, "Not installed", move |c| c.install(tool))
            }
            Some(Ask::InstallPaperclip) => {
                self.change_paperclip(cx, "Paperclip was not installed", |c| c.paperclip_install())
            }
            Some(Ask::RemovePaperclip) => {
                self.change_paperclip(cx, "Paperclip was not removed", |c| c.paperclip_remove())
            }
            Some(Ask::DeleteKey(provider)) => {
                self.change_connections(cx, "The key was not deleted", move |c| {
                    c.delete_key(provider)
                })
            }
            Some(Ask::Quit) | None => {}
        }
    }

    /// Whether the window may close now; with a run working, it asks first.
    pub fn may_quit(&mut self, cx: &mut Context<Self>) -> bool {
        let working = self.run_working();
        if working {
            self.ask = Some(Ask::Quit);
            self.asked += 1;
            self.error = None;
            cx.notify();
        }
        !working
    }

    /// The request screen, ready to be typed in; with no tool, the way to
    /// choose one.
    pub fn new_request(&mut self, cx: &mut Context<Self>) {
        // A question is answered first.
        if self.ask.is_some() {
            return;
        }
        if self.no_tool() {
            self.go(Screen::Connections, cx);
            return;
        }
        self.go(Screen::Runs, cx);
        self.focus_request = true;
        cx.notify();
    }

    /// Asks the service for the typed change. One at a time: a second press
    /// while it is on its way does nothing.
    pub fn send(&mut self, cx: &mut Context<Self>) {
        if self.sending {
            return;
        }
        if self.no_tool() {
            self.go(Screen::Connections, cx);
            return;
        }
        self.tried = true;
        cx.notify();
        let typed = self.request_text.read(cx).value().to_string();
        let Ok((title, description)) = model::request(&typed) else {
            return;
        };
        self.sending = true;
        #[cfg(test)]
        {
            self.requests += 1;
        }
        self.failures.forget(&Screen::Runs);
        self.request(
            cx,
            // The error as it is: whether the request was taken depends on it.
            move |client| Ok(client.create(&title, &description)),
            move |app, result, cx| {
                let result = result.unwrap_or_else(|why| Err(Error::Io(why)));
                app.answered(typed, result.map(|run| run.id), cx)
            },
        );
    }

    /// The service's answer will not be heard: a request on its way may or may
    /// not have been taken.
    pub(crate) fn cut_off(&mut self) {
        if self.sending {
            self.sending = false;
            self.failures.put(
                Screen::Runs,
                "The connection or the project changed while a request was being sent. The \
                 request may have been accepted: look in the list of runs of the project it \
                 was sent to before starting it again."
                    .to_owned(),
            );
        }
    }

    /// The service's answer to a request.
    pub(crate) fn answered(
        &mut self,
        typed: String,
        result: Result<String, Error>,
        cx: &mut Context<Self>,
    ) {
        self.sending = false;
        match result {
            Ok(run) => {
                self.tried = false;
                self.taken = Some(typed);
                // Someone who has looked elsewhere stays there.
                if self.screen == Screen::Runs && self.ask.is_none() {
                    self.go(Screen::Run(run), cx);
                }
            }
            // Only these say that the service did not take it.
            Err(Error::Refused(why)) => self
                .failures
                .put(Screen::Runs, format!("The request was not started: {why}")),
            Err(error @ (Error::Unauthorized | Error::Node(_) | Error::Start(_))) => {
                self.failures.put(
                    Screen::Runs,
                    format!("The request was not started: {error}"),
                )
            }
            Err(error) => self.failures.put(
                Screen::Runs,
                format!(
                    "The request may have been accepted: {error}. Look in the list of runs \
                     before starting it again."
                ),
            ),
        }
        self.refresh_state(cx);
        cx.notify();
    }

    /// What the draw after a change has to do, as only it has the window.
    pub(crate) fn settle_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Typed further meanwhile, it stays.
        if let Some(taken) = self.taken.take()
            && self.request_text.read(cx).value() == taken.as_str()
        {
            self.request_text
                .update(cx, |s, cx| s.set_value("", window, cx));
        }
        if std::mem::take(&mut self.focus_request) {
            let field = self.request_text.focus_handle(cx);
            window.defer(cx, move |window, cx| field.focus(window, cx));
        }
    }

    /// The run on screen has arrived. The first time, it says which view opens:
    /// the change where it waits for approval. After that the person chooses.
    pub(crate) fn show_detail(&mut self, result: Result<(RunDetail, String), String>) {
        if let Ok((detail, diff)) = &result {
            // Another run's answer is no answer to this screen.
            if matches!(&self.screen, Screen::Run(id) if *id != detail.run.id) {
                return;
            }
            // A change that is not the one shown before has not been seen.
            if let Some(Ok((old, shown))) = &self.detail
                && old.run.id == detail.run.id
                && shown != diff
                && let Some(sha) = &detail.run.head_sha
            {
                self.seen_end
                    .remove(&seen_key(&detail.run.id, detail.run.attempt, sha));
            }
            self.close_if_moved(&detail.run);
        }
        if let Ok((detail, _)) = &result
            && self.tab.is_none()
        {
            self.tab = Some(if detail.run.state == RunState::AwaitingApproval {
                Tab::Changes
            } else {
                Tab::Overview
            });
        }
        self.detail = Some(result);
    }

    /// A question about a commit the run has left is not to be answered. One
    /// whose answer is on its way closes with the answer.
    fn close_if_moved(&mut self, run: &Run) {
        let Some(Ask::Approve { run: id, sha }) = &self.ask else {
            return;
        };
        let moved = run.head_sha.as_ref() != Some(sha)
            || run.state != RunState::AwaitingApproval
            || self
                .asked_about
                .as_ref()
                .is_some_and(|a| a.attempt != run.attempt);
        if !self.busy && *id == run.id && moved {
            self.close_question();
            self.failures.put(
                Screen::Run(run.id.clone()),
                "The run moved on while you were asked, so the question is closed. Look again \
                 before approving."
                    .to_owned(),
            );
        }
    }

    /// The end of this run's change, of this attempt and commit, has been on
    /// screen.
    pub(crate) fn end_seen(&self, run: &Run, sha: &str) -> bool {
        self.seen_end.contains(&seen_key(&run.id, run.attempt, sha))
    }

    pub fn act(&mut self, run: String, action: Action, cx: &mut Context<Self>) {
        let (asked, screen) = (self.asked, Screen::Run(run.clone()));
        let failed = match action {
            Action::Approve { .. } => "Not approved",
            Action::Reject { .. } => "Not rejected",
            Action::Cancel => "Not cancelled",
            Action::Retry => "Not retried",
        };
        self.busy = true;
        #[cfg(test)]
        {
            self.requests += 1;
        }
        self.error = None;
        self.failures.forget(&screen);
        self.request(
            cx,
            move |client| client.act(&run, action),
            move |app, result, cx| {
                app.busy = false;
                if app.asked == asked {
                    app.close_question();
                }
                // A refusal is about that run, not whatever is open now.
                if let Err(error) = result {
                    app.failures.put(screen, format!("{failed}: {error}"));
                }
                app.refresh_state(cx);
                app.refresh_run(cx);
            },
        );
        cx.notify();
    }

    fn change_connections(
        &mut self,
        cx: &mut Context<Self>,
        failed: &'static str,
        work: impl FnOnce(Client) -> Result<Connections, Error> + Send + 'static,
    ) {
        let asked = self.asked;
        self.busy = true;
        self.error = None;
        self.failures.forget(&Screen::Connections);
        self.request(cx, work, move |app, result, _| {
            app.busy = false;
            if app.asked == asked {
                app.close_question();
            }
            match result {
                Ok(connections) => app.connections = Some(Ok(connections)),
                Err(error) => app
                    .failures
                    .put(Screen::Connections, format!("{failed}: {error}")),
            }
        });
        cx.notify();
    }

    /// What the tool's card asks for, as it is set.
    pub fn wanted(&self, tool: ToolId, cx: &gpui::App) -> Selection {
        let providers = match &self.connections {
            Some(Ok(all)) => all.tools.iter().find(|t| t.id == tool),
            _ => None,
        }
        .map(|t| t.providers.as_slice())
        .unwrap_or_default();
        let model = self
            .models
            .get(tool as usize)
            .map(|m| m.read(cx).value().to_string())
            .unwrap_or_default();
        model::selection(tool, self.drafts[tool as usize], providers, &model)
    }

    /// Chooses a tool as its card is set. The service says if that is not valid.
    pub fn choose(&mut self, tool: ToolId, cx: &mut Context<Self>) {
        let selection = self.wanted(tool, cx);
        self.change_connections(cx, "The tool was not chosen", move |c| c.select(selection));
    }

    /// Sets the card of the tool in use to how it is used, when that changes:
    /// using it again must not change who pays.
    pub fn show_choice(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Ok(all)) = &self.connections else {
            return;
        };
        if self.shown_choice == all.selected {
            return;
        }
        self.shown_choice = all.selected.clone();
        let Some(selected) = self.shown_choice.clone() else {
            return;
        };
        let Some(tool) = all.tools.iter().find(|t| t.id == selected.tool) else {
            return;
        };
        self.drafts[selected.tool as usize] = model::draft(&selected, &tool.providers);
        if let Some(field) = self.models.get(selected.tool as usize) {
            let value = selected.model.unwrap_or_default();
            field.update(cx, |s, cx| s.set_value(value, window, cx));
        }
    }

    pub fn key_field(&self, provider: ProviderId) -> Option<&Entity<InputState>> {
        self.keys
            .get(PROVIDERS.iter().position(|p| *p == provider)?)
    }

    /// Sends the typed key once and empties the field.
    pub fn save_key(&mut self, provider: ProviderId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = self.key_field(provider) else {
            return;
        };
        let key = field.read(cx).value().to_string();
        if key.is_empty() || self.busy {
            return;
        }
        field.update(cx, |s, cx| s.set_value("", window, cx));
        self.change_connections(cx, "The key was not saved", move |c| {
            c.save_key(provider, &key)
        });
    }

    pub fn sign_in(&mut self, tool: ToolId, cx: &mut Context<Self>) {
        self.change_connections(cx, "Sign-in was not opened", move |c| c.sign_in(tool));
    }

    pub fn toggle_log(&mut self, name: String, cx: &mut Context<Self>) {
        if !self.open_logs.remove(&name) {
            self.open_logs.insert(name);
        }
        cx.notify();
    }
}

pub(crate) fn input(
    window: &mut Window,
    cx: &mut Context<App>,
    placeholder: &'static str,
    secret: bool,
) -> Entity<InputState> {
    let state = cx.new(|cx| {
        InputState::new(window, cx)
            .placeholder(placeholder)
            .masked(secret)
    });
    cx.subscribe(&state, |_, _, _: &InputEvent, cx| cx.notify())
        .detach();
    state
}

fn textarea(
    window: &mut Window,
    cx: &mut Context<App>,
    placeholder: &'static str,
) -> Entity<TextareaState> {
    let state = cx.new(|cx| TextareaState::new(window, cx).placeholder(placeholder));
    cx.subscribe(&state, |_, _, _: &InputEvent, cx| cx.notify())
        .detach();
    state
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A run that moves to another commit while its change is asked for, just
    /// before the answer or just after: the two returned are of one commit.
    #[test]
    fn a_run_and_its_change_are_of_one_commit() {
        for moves_first in [true, false] {
            let at = std::cell::Cell::new("a");
            let run = || {
                Ok(serde_json::from_value::<RunDetail>(serde_json::json!({
                    "run": {
                        "id": "r", "title": "t", "description": "", "state": "AWAITING_APPROVAL",
                        "attempt": 1, "triesUsed": 0, "headSha": at.get(),
                        "createdAt": "", "updatedAt": "",
                    },
                    "events": [],
                }))
                .expect("a run"))
            };
            let diff = || {
                if moves_first {
                    at.set("b");
                }
                let answer = at.get().to_owned();
                at.set("b");
                Ok(answer)
            };
            let (detail, diff) = both(run, diff).expect("both");
            assert_eq!(
                detail.run.head_sha,
                Some(diff),
                "moves first: {moves_first}"
            );
        }
    }

    #[test]
    fn an_answer_on_its_way_keeps_its_question_open() {
        let approve = Ask::Approve {
            run: "r".into(),
            sha: "s".into(),
        };
        assert!(approve.held(true));
        assert!(!approve.held(false));
        assert!(Ask::Reject("r".into()).held(true));
        assert!(Ask::Cancel("r".into()).held(true));
        assert!(!Ask::Quit.held(true));
    }

    #[test]
    fn a_bundle_is_never_given_a_config_without_a_data_folder() {
        let resources = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut options = Options {
            service_dir: resources.join(".."),
            node: Some(resources.join("Cargo.toml")),
            config: "/c.json".into(),
            ..Default::default()
        };
        let said = missing(&options, true);
        assert!(
            said.len() == 1 && said[0].contains("FACTORY_DATA"),
            "{said:?}"
        );
        assert!(missing(&options, false).is_empty());
        options.data_dir = "/d".into();
        assert!(missing(&options, true).is_empty());
    }
}
