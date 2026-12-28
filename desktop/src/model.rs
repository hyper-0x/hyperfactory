//! What the screens say about what the service sent. No GPUI and no rules of
//! the product: the service decides what is allowed.

use chrono::{DateTime, Local, TimeZone};
use factory_client::{
    Auth, Billing, CheckResult, PaperclipState, PaperclipStatus, ProviderId, Review, Run,
    RunDetail, RunEvent, RunState, Selection, Severity, SourceKind, State, StoredEvent, ToolId,
    ToolUse,
};
use factory_ui::{Status, brand};

use crate::app::{Draft, Screen};

/// What was refused, kept by the screen it belongs to until the person has been
/// there: an answer can come after they have moved on.
#[derive(Default)]
pub struct Failures(Vec<(Screen, u64, String)>, u64);

impl Failures {
    pub fn put(&mut self, screen: Screen, why: String) {
        self.forget(&screen);
        self.1 += 1;
        self.0.push((screen, self.1, why));
    }

    pub fn get(&self, screen: &Screen) -> Option<&str> {
        self.of(screen).map(|(_, _, why)| why.as_str())
    }

    /// Which refusal is showing: a new one has a new number, whatever it says.
    pub fn number(&self, screen: &Screen) -> Option<u64> {
        self.of(screen).map(|(_, number, _)| *number)
    }

    fn of(&self, screen: &Screen) -> Option<&(Screen, u64, String)> {
        self.0.iter().find(|(of, ..)| of == screen)
    }

    /// The person has seen it and left, or is trying again.
    pub fn forget(&mut self, screen: &Screen) {
        self.0.retain(|(of, ..)| of != screen);
    }
}

pub fn state_word(state: RunState) -> (Status, &'static str) {
    match state {
        RunState::Queued => (Status::Idle, "Queued"),
        RunState::Building => (Status::Working, "Building"),
        RunState::Checking => (Status::Working, "Checking"),
        RunState::Reviewing => (Status::Working, "Reviewing"),
        RunState::AwaitingApproval => (Status::WaitingApproval, "Waiting for approval"),
        RunState::Publishing => (Status::Working, "Publishing"),
        RunState::Done => (Status::Done, "Published"),
        RunState::NeedsAttention => (Status::NeedsPerson, "Needs attention"),
        RunState::Cancelled => (Status::Cancelled, "Cancelled"),
        RunState::Other => (Status::Idle, "Unknown state"),
    }
}

/// The run list, top to bottom: what waits for the person (approvals first,
/// then what needs attention), what is being worked on, and the rest. Newest
/// first within each; equal times keep the service's order.
pub fn run_groups(runs: &[Run]) -> [(&'static str, Vec<&Run>); 3] {
    let rank = |state| match state {
        RunState::AwaitingApproval => 0,
        RunState::NeedsAttention => 1,
        RunState::Queued
        | RunState::Building
        | RunState::Checking
        | RunState::Reviewing
        | RunState::Publishing => 2,
        RunState::Done | RunState::Cancelled | RunState::Other => 3,
    };
    let mut sorted: Vec<&Run> = runs.iter().collect();
    // The service writes all times in one form, so they compare as text.
    sorted.sort_by(|a, b| {
        rank(a.state)
            .cmp(&rank(b.state))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    let (mine, rest): (Vec<_>, Vec<_>) = sorted.into_iter().partition(|r| rank(r.state) < 2);
    let (working, earlier) = rest.into_iter().partition(|r| rank(r.state) == 2);
    [
        ("Waiting for you", mine),
        ("Working", working),
        ("Earlier", earlier),
    ]
}

pub fn paperclip_word(state: PaperclipState) -> (Status, &'static str) {
    match state {
        PaperclipState::Missing => (Status::Idle, "Not installed"),
        PaperclipState::Off => (Status::Idle, "Switched off"),
        PaperclipState::Starting => (Status::Working, "Starting"),
        PaperclipState::On => (Status::Done, "On"),
        PaperclipState::Stopping => (Status::Working, "Stopping"),
        PaperclipState::Failed => (Status::NeedsPerson, "Failed"),
        PaperclipState::Other => (Status::Idle, "Unknown state"),
    }
}

/// The card's switches: each one's word, and whether a press switches Paperclip
/// on (or off). `None` for the press: shown but disabled. A start can be called
/// off, and so can a failed one, or it is tried again at every start.
pub fn paperclip_switches(state: PaperclipState) -> &'static [(&'static str, Option<bool>)] {
    const ON: (&str, Option<bool>) = ("Switch on", Some(true));
    const OFF: (&str, Option<bool>) = ("Switch off", Some(false));
    match state {
        PaperclipState::Off => &[ON],
        PaperclipState::Failed => &[ON, OFF],
        PaperclipState::Starting | PaperclipState::On => &[OFF],
        PaperclipState::Stopping => &[("Stopping", None)],
        PaperclipState::Missing | PaperclipState::Other => &[],
    }
}

/// The program can be taken away only while it is installed and off.
pub fn paperclip_removable(status: &PaperclipStatus) -> bool {
    status.state == PaperclipState::Off && status.install.is_none()
}

/// The install's error, unless the refusal shown above it already says it.
pub fn unsaid<'a>(error: &'a str, refused: Option<&str>) -> Option<&'a str> {
    (!refused.is_some_and(|said| said.contains(error))).then_some(error)
}

/// Whether an address is a plain http page of this computer, the only kind the
/// app hands to the browser for another program.
pub fn local_url(url: &str) -> bool {
    // Browsers read some of these differently from us.
    if url
        .chars()
        .any(|c| c == '\\' || c.is_whitespace() || c.is_control())
    {
        return false;
    }
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    matches!(host, "127.0.0.1" | "localhost")
        && port.is_none_or(|p| p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok())
}

/// What the list's way to Connections says about an installed Paperclip.
/// Switched off, not installed or not known: nothing.
pub fn paperclip_said(state: PaperclipState) -> Option<(Status, &'static str)> {
    match state {
        PaperclipState::Starting => Some((Status::Working, "Paperclip starting")),
        PaperclipState::On => Some((Status::Done, "Paperclip on")),
        PaperclipState::Failed => Some((Status::NeedsPerson, "Paperclip failed")),
        PaperclipState::Missing
        | PaperclipState::Off
        | PaperclipState::Stopping
        | PaperclipState::Other => None,
    }
}

/// The letters of a task's short name, if it has the one form Paperclip gives
/// them: capital letters, a dash and a number.
fn task_prefix(label: &str) -> Option<&str> {
    let (letters, number) = label.split_once('-')?;
    ((1..=32).contains(&letters.len())
        && letters.bytes().all(|b| b.is_ascii_uppercase())
        && (1..=10).contains(&number.len())
        && number.bytes().all(|b| b.is_ascii_digit()))
    .then_some(letters)
}

/// What a chip says of a run from Paperclip: its task's short name, and for any
/// other name, which another program chose, no more than that it is one.
pub fn task_chip(run: &Run) -> Option<&str> {
    from_paperclip(run).map(|label| match task_prefix(label) {
        Some(_) => label,
        None => factory_ui::UNNAMED_TASK,
    })
}

/// Where a task is on Paperclip's board: `board` is Paperclip's own address,
/// and only a short name of that form is put behind it, as Paperclip 2026.1221.0
/// names its tasks and their pages. Any other name leads
/// to the board. An address that is not of this computer: none.
pub fn task_url(board: &str, label: &str) -> Option<String> {
    if !local_url(board) {
        return None;
    }
    // The scheme, the host and the port, and nothing that came behind them.
    let authority = board
        .strip_prefix("http://")?
        .split(['/', '?', '#'])
        .next()?;
    let board = format!("http://{authority}");
    Some(match task_prefix(label) {
        Some(prefix) => format!("{board}/{prefix}/issues/{label}"),
        None => board,
    })
}

/// The task's short name, for a run that was asked for in Paperclip.
pub fn from_paperclip(run: &Run) -> Option<&str> {
    run.source
        .as_ref()
        .filter(|s| s.kind == SourceKind::Paperclip)
        .map(|s| s.label.as_str())
}

/// What to say when the service is not running, and its own words if they help.
pub fn stopped(why: &str) -> (String, Option<&str>) {
    // The service holds its data folder alone (src/store).
    if why.contains("another factory is already using") {
        let said = format!(
            "{} is already open with this project. Use that window, or close it and then start again.",
            brand::NAME
        );
        return (said, None);
    }
    // It refused to start: its last line says why, after its own name.
    let refused = why
        .starts_with("the service stopped before it was ready")
        .then(|| why.lines().rev().find_map(|l| l.strip_prefix("factory: ")))
        .flatten();
    if let Some(refused) = refused {
        // The config file's names for things, in the window's words.
        let said = refused
            .replace("repoPath", "the project folder")
            .replace("baseBranch", "the base branch")
            .replace("bad config ", "the saved setup cannot be used: ");
        let mut letters = said.chars();
        let first = letters.next().map(|c| c.to_uppercase().to_string());
        return (first.unwrap_or_default() + letters.as_str(), None);
    }
    (format!("{} stopped working.", brand::NAME), Some(why))
}

/// Why queued runs are not starting, while there is one.
pub fn waiting(state: &State) -> Option<&str> {
    let queued = state.runs.iter().any(|r| r.state == RunState::Queued);
    state.waiting.as_deref().filter(|_| queued)
}

/// The actions that make sense in a state. The service still decides.
#[derive(Debug, Default, PartialEq)]
pub struct Offer {
    /// Approve and reject.
    pub decide: bool,
    pub retry: bool,
    pub cancel: bool,
}

pub fn offer(state: RunState) -> Offer {
    Offer {
        decide: state == RunState::AwaitingApproval,
        retry: state == RunState::NeedsAttention,
        // A run being published cannot be cancelled: the service refuses.
        cancel: !matches!(
            state,
            RunState::Publishing | RunState::Done | RunState::Cancelled | RunState::Other
        ),
    }
}

/// The service's words for why a run cannot be cancelled just now.
pub const NO_CANCEL_WHILE_PUBLISHING: &str =
    "This run is being published and cannot be cancelled now: wait until that has ended.";

fn many(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// What speaks against the run, what failed first: the bar and the question
/// before approving both say exactly this.
pub fn against(detail: &RunDetail, diff: &str) -> Vec<(Option<Status>, String)> {
    let mut failed = Vec::new();
    let mut to_read = None;
    if let Some(results) = check_results(detail) {
        let names: Vec<String> = results
            .iter()
            .filter(|r| r.exit_code != Some(0))
            .map(|r| factory_ui::visible_line(&r.name).to_string())
            .collect();
        if !names.is_empty() {
            failed.push(format!(
                "{} of {} failed: {}",
                names.len(),
                many(results.len(), "check"),
                names.join(", ")
            ));
        }
    }
    match review(detail) {
        Some(None) => failed.push("The reviewer's answer could not be read.".to_owned()),
        Some(Some(review)) => {
            let all = review.findings.len();
            let blocking = review
                .findings
                .iter()
                .filter(|f| f.severity == Severity::Blocking)
                .count();
            match (all, blocking) {
                (0, _) => {}
                (_, 0) => {
                    to_read = Some(format!(
                        "The review has {} to read, none blocking.",
                        many(all, "finding")
                    ));
                }
                _ => failed.push(format!(
                    "The review has {}, {blocking} blocking.",
                    many(all, "finding")
                )),
            }
        }
        None => {}
    }
    failed.extend(not_shown(detail, diff));
    let failed = failed.into_iter().map(|t| (Some(Status::NeedsPerson), t));
    failed.chain(to_read.map(|t| (None, t))).collect()
}

/// What the decision bar says before a person decides: each with a state for
/// its icon and colour, or none for a thing to know that is no failure. Only
/// counts and what the service itself says: no word an agent wrote, and no
/// name of a file it made, can stand here as a fact.
pub fn facts(
    detail: &RunDetail,
    diff: &str,
    end_seen: bool,
    check_folders: &[String],
) -> Vec<(Option<Status>, String)> {
    let (failed, to_read): (Vec<_>, Vec<_>) = against(detail, diff)
        .into_iter()
        .partition(|(status, _)| status.is_some());
    let mut passed = Vec::new();
    let mut hints = Vec::new();
    match check_results(detail) {
        None => hints.push("The results of the checks are not known.".to_owned()),
        Some([]) => hints.push("No checks ran.".to_owned()),
        Some(results) if results.iter().all(|r| r.exit_code == Some(0)) => {
            passed.push(format!("{} passed", many(results.len(), "check")));
        }
        Some(_) => {}
    }
    match review(detail) {
        None => hints.push("No review is known.".to_owned()),
        Some(Some(review)) if review.findings.is_empty() => {
            passed.push("Review passed".to_owned());
        }
        Some(_) => {}
    }
    if !diff.is_empty() && !end_seen {
        hints.push("You have not scrolled to the end of the change.".to_owned());
    }
    let lists = package_lists(detail, check_folders).len();
    if lists > 0 {
        hints.push(format!(
            "This change edits {}. The checks ran with the packages that are installed now, \
             not with changed ones.",
            many(lists, "package list")
        ));
    }
    let passed = passed.into_iter().map(|t| (Some(Status::Done), t));
    let hints = hints.into_iter().map(|t| (None, t));
    let to_read = to_read.into_iter();
    failed
        .into_iter()
        .chain(passed)
        .chain(to_read)
        .chain(hints)
        .collect()
}

/// How many things each tab of a run holds; the first holds no list.
pub fn tab_counts(detail: &RunDetail) -> [Option<usize>; 5] {
    [
        None,
        Some(check_results(detail).map_or(0, <[CheckResult]>::len)),
        Some(review(detail).flatten().map_or(0, |r| r.findings.len())),
        Some(changed_files(detail).len()),
        Some(accepted(detail).count()),
    ]
}

/// The service's limits, counted as it counts them.
const TITLE_MOST: usize = 200;
const DESCRIPTION_MOST: usize = 20_000;

/// The title and the description in what was typed: the first line, and the
/// rest. Refused in words rather than cut.
pub fn request(typed: &str) -> Result<(String, String), String> {
    let (first, rest) = typed.split_once('\n').unwrap_or((typed, ""));
    let (title, description) = (first.trim(), rest.trim());
    let length = |text: &str| text.encode_utf16().count();
    if title.is_empty() {
        return Err("The first line is the title, and it is empty.".to_owned());
    }
    if length(title) > TITLE_MOST {
        return Err(format!(
            "The first line is the title and can be at most {TITLE_MOST} characters; it has {}.",
            length(title)
        ));
    }
    if length(description) > DESCRIPTION_MOST {
        return Err(format!(
            "The description can be at most {DESCRIPTION_MOST} characters; it has {}.",
            length(description)
        ));
    }
    Ok((title.to_owned(), description.to_owned()))
}

/// Build, checks, review, approval and publishing of the latest attempt.
pub fn stages(detail: &RunDetail) -> [(&'static str, Status, &'static str); 5] {
    let run = &detail.run;
    let mut passed = [None::<bool>; 5];
    for stored in detail.events.iter().filter(|e| e.accepted) {
        match &stored.event {
            RunEvent::WorkerExit {
                attempt, exit_code, ..
            } if *attempt == run.attempt => {
                // Where the run went says whether the build was taken.
                passed[0] = Some(*exit_code == Some(0) && stored.to == RunState::Checking)
            }
            RunEvent::ChecksDone {
                attempt, results, ..
            } if *attempt == run.attempt => {
                passed[1] = Some(results.iter().all(|r| r.exit_code == Some(0)))
            }
            RunEvent::ReviewDone {
                attempt, review, ..
            } if *attempt == run.attempt => {
                passed[2] =
                    Some(review.as_ref().is_some_and(|r| {
                        r.findings.iter().all(|f| f.severity != Severity::Blocking)
                    }))
            }
            RunEvent::Approve { .. } => passed[3] = Some(true),
            RunEvent::Published { .. } => passed[4] = Some(true),
            _ => {}
        }
    }
    // A new attempt is not approved by an older approval.
    if run.approved_sha.is_none() {
        passed[3] = None;
    }
    let working = match run.state {
        RunState::Building => Some(0),
        RunState::Checking => Some(1),
        RunState::Reviewing => Some(2),
        RunState::Publishing => Some(4),
        _ => None,
    };
    let stopped_at = (run.state == RunState::NeedsAttention)
        .then(|| passed.iter().position(|p| *p != Some(true)))
        .flatten();
    let names = ["Build", "Checks", "Review", "Approval", "Publish"];
    std::array::from_fn(|i| {
        let (status, word) = match passed[i] {
            _ if stopped_at == Some(i) => (Status::NeedsPerson, "stopped"),
            _ if working == Some(i) => (Status::Working, "working"),
            _ if i == 3 && run.state == RunState::AwaitingApproval => {
                (Status::WaitingApproval, "waiting")
            }
            Some(true) => (Status::Done, "done"),
            Some(false) => (Status::NeedsPerson, "failed"),
            None => (Status::Idle, "not yet"),
        };
        (names[i], status, word)
    })
}

pub fn tool_name(tool: ToolId) -> &'static str {
    match tool {
        ToolId::Demo => "Demo (no AI)",
        ToolId::Claude => "Claude Code",
        ToolId::Codex => "Codex",
        ToolId::Opencode => "OpenCode",
        ToolId::Pi => "Pi",
        ToolId::Other => "Another tool",
    }
}

/// The service has no sign-in of their own for these, only a key. The
/// connection list does not say so; choosing "own" is refused.
pub fn key_only(tool: ToolId) -> bool {
    matches!(tool, ToolId::Opencode | ToolId::Pi)
}

pub fn provider_name(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::Anthropic => "Anthropic",
        ProviderId::Openai => "OpenAI",
        ProviderId::Openrouter => "OpenRouter",
        ProviderId::Other => "another provider",
    }
}

pub fn billing_word(billing: Billing) -> &'static str {
    match billing {
        Billing::None => "nothing is billed",
        Billing::Plan => "on a plan",
        Billing::Key => "on an API key",
        Billing::Unknown => "plan or key not known",
    }
}

/// One line on what did a build or a review.
pub fn used(tool: &ToolUse) -> String {
    let mut parts = vec![tool_name(tool.tool).to_owned()];
    if let Some(version) = &tool.version {
        parts.push(version.clone());
    }
    let mut billing = billing_word(tool.billing).to_owned();
    if let Some(provider) = tool.provider {
        billing += &format!(" ({})", provider_name(provider));
    }
    parts.push(billing);
    parts.push(format!(
        "model {}",
        tool.model.as_deref().unwrap_or("not reported")
    ));
    parts.push(match &tool.usage {
        None => "tokens not reported".to_owned(),
        Some(u) => {
            let cost = u.cost_usd.map(|c| format!(", ${c:.4}")).unwrap_or_default();
            format!(
                "tokens: {} in, {} out, {} cached{cost}",
                u.input_tokens, u.output_tokens, u.cached_input_tokens
            )
        }
    });
    parts.join(" · ")
}

/// The time in this computer's time zone, with the date only when it is not
/// today.
pub fn when(at: &str) -> String {
    when_seen(at, &Local::now())
}

fn when_seen<Z: TimeZone>(at: &str, now: &DateTime<Z>) -> String
where
    Z::Offset: std::fmt::Display,
{
    let Ok(at) = DateTime::parse_from_rfc3339(at) else {
        return at.to_owned();
    };
    let at = at.with_timezone(&now.timezone());
    let form = if at.date_naive() == now.date_naive() {
        "%H:%M"
    } else {
        "%Y-%m-%d %H:%M"
    };
    at.format(form).to_string()
}

/// The events the run accepted. A refused one changed nothing and says nothing
/// about what was built.
pub fn accepted(detail: &RunDetail) -> impl DoubleEndedIterator<Item = &StoredEvent> {
    let id = &detail.run.id;
    detail
        .events
        .iter()
        .filter(move |e| e.accepted && e.run_id == *id)
}

/// What the accepted event of the highest number gives, in whatever order the
/// events came.
fn latest<'a, T>(detail: &'a RunDetail, of: impl Fn(&'a RunEvent) -> Option<T>) -> Option<T> {
    accepted(detail)
        .filter_map(|e| of(&e.event).map(|found| (e.seq, found)))
        .max_by_key(|(seq, _)| *seq)
        .map(|(_, found)| found)
}

/// An event about `sha` is about the run's commit, where the run has one.
fn of_head(detail: &RunDetail, sha: &str) -> bool {
    detail
        .run
        .head_sha
        .as_deref()
        .is_none_or(|head| head == sha)
}

/// The checks of the current attempt.
pub fn check_results(detail: &RunDetail) -> Option<&[CheckResult]> {
    latest(detail, |event| match event {
        RunEvent::ChecksDone {
            attempt,
            sha,
            results,
            ..
        } if *attempt == detail.run.attempt && of_head(detail, sha) => Some(results.as_slice()),
        _ => None,
    })
}

/// The review of the current attempt; inside it, `None` if it could not be read.
pub fn review(detail: &RunDetail) -> Option<Option<&Review>> {
    latest(detail, |event| match event {
        RunEvent::ReviewDone {
            attempt,
            sha,
            review,
            ..
        } if *attempt == detail.run.attempt && of_head(detail, sha) => Some(review.as_ref()),
        _ => None,
    })
}

/// The files the current attempt's build changed.
pub fn changed_files(detail: &RunDetail) -> &[String] {
    latest(detail, |event| match event {
        RunEvent::WorkerExit {
            attempt,
            changed_files,
            ..
        } if *attempt == detail.run.attempt => Some(changed_files.as_slice()),
        _ => None,
    })
    .unwrap_or_default()
}

/// What the person has to know when not all of the change is on screen: the
/// service cuts a very long diff and says so in its last line.
pub fn left_out(diff: &str, branch: Option<&str>) -> Option<String> {
    let last = diff.lines().next_back()?;
    last.starts_with("[diff cut:").then(|| {
        format!(
            "Not all of the change is shown: it is too long, so it was cut. \
             Read the rest on branch {} before you approve.",
            factory_ui::visible_line(branch.unwrap_or("of this run"))
        )
    })
}

/// `left_out`, or that nothing at all is shown of files that were changed.
pub fn not_shown(detail: &RunDetail, diff: &str) -> Option<String> {
    let branch = detail.run.branch.as_deref();
    // Whatever the events say: there is nothing here to approve from.
    if diff.trim().is_empty() {
        return Some(format!(
            "None of the change is shown. Read it on branch {} before you approve.",
            factory_ui::visible_line(branch.unwrap_or("of this run"))
        ));
    }
    left_out(diff, branch)
}

/// What a tool's card asks for, as it is set.
pub fn selection(tool: ToolId, draft: Draft, providers: &[ProviderId], model: &str) -> Selection {
    let auth = match tool {
        ToolId::Demo => Auth::None,
        _ if key_only(tool) || draft.key => Auth::Key,
        _ => Auth::Own,
    };
    let model = model.trim();
    Selection {
        tool,
        auth,
        provider: (auth == Auth::Key)
            .then(|| providers.get(draft.provider).copied())
            .flatten(),
        model: (!model.is_empty() && tool != ToolId::Demo).then(|| model.to_owned()),
    }
}

/// How a card is set to show what is in use.
pub fn draft(selected: &Selection, providers: &[ProviderId]) -> Draft {
    Draft {
        key: selected.auth == Auth::Key,
        provider: providers
            .iter()
            .position(|p| Some(*p) == selected.provider)
            .unwrap_or(0),
    }
}

/// When it happened, and what.
pub fn event(stored: &StoredEvent) -> (String, String) {
    let (what, said) = match &stored.event {
        RunEvent::Start { .. } => ("Started", String::new()),
        RunEvent::WorkerExit { exit_code, .. } => ("Build ended", exit(*exit_code)),
        RunEvent::ChecksDone { results, .. } => {
            let passed = results.iter().filter(|r| r.exit_code == Some(0)).count();
            (
                "Checks ended",
                format!("{passed} of {} passed", results.len()),
            )
        }
        RunEvent::ReviewDone { .. } => ("Review ended", String::new()),
        RunEvent::Approve { sha, .. } => ("Approved", sha.clone()),
        RunEvent::Reject { comment, .. } => ("Rejected", comment.clone()),
        RunEvent::Published { r#ref, .. } => ("Published", r#ref.clone()),
        RunEvent::Failed { reason: why, .. } => ("Failed", reason(why)),
        RunEvent::Retry { .. } => ("Retried", String::new()),
        RunEvent::Cancel { .. } => ("Cancelled", String::new()),
        RunEvent::Other => ("Something newer than this app", String::new()),
    };
    let mut words = what.to_owned();
    if stored.from != stored.to {
        words += &format!(" · now {}", state_word(stored.to).1.to_lowercase());
    }
    if !said.is_empty() {
        words += &format!(" · {said}");
    }
    (when(&stored.at), words)
}

pub fn exit(code: Option<i64>) -> String {
    match code {
        Some(0) => "finished without errors".to_owned(),
        Some(code) => format!("failed (error {code})"),
        None => "did not finish".to_owned(),
    }
}

/// Why a run needs attention, without the config file's names.
pub fn reason(why: &str) -> String {
    match why.strip_prefix("Attempt limit reached (maxAttempts ") {
        Some(rest) => match rest.trim_end_matches(')') {
            "1" => "No attempts left (1 attempt was allowed)".to_owned(),
            most => format!("No attempts left ({most} attempts were allowed)"),
        },
        None => why.to_owned(),
    }
}

/// What approving does, before it is done.
pub fn approving(branch: Option<&str>) -> String {
    let branch = factory_ui::visible_line(branch.unwrap_or("for this run"));
    format!(
        "This makes a new branch {branch} in your project. \
         Your files and the branch you are on stay as they are."
    )
}

/// What rejecting does: the last attempt is followed by no other.
pub fn rejecting(tries_used: u32, max_attempts: u32) -> &'static str {
    if tries_used < max_attempts {
        "This starts a new build with your comment."
    } else {
        "No attempts are left, so the run stops. You can retry it."
    }
}

/// A word of a command to paste, quoted if a shell would read it otherwise.
fn shell(word: &str) -> String {
    let word = factory_ui::visible_line(word);
    let plain = |c: char| c.is_alphanumeric() || "._-/@+".contains(c);
    if word.chars().all(plain) {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// What to do with a published branch.
pub fn next_step(base: &str, branch: &str) -> String {
    let range = shell(&format!("{base}...{branch}"));
    let (base, branch) = (shell(base), shell(branch));
    format!(
        "Your files are as they were. To look at the change, run \"git diff {range}\" \
         in your project. To take it in, run \"git merge {branch}\" while on {base}."
    )
}

/// The run keeps the version it started from, so retrying it cannot help: the
/// service's sentence ends with what to do.
pub fn needs_new_run(reason: Option<&str>) -> bool {
    reason.is_some_and(|r| r.ends_with("then start a new run"))
}

/// The run stopped because no tool was chosen or the chosen one cannot work.
pub fn needs_connections(detail: &RunDetail) -> bool {
    if detail.run.state != RunState::NeedsAttention {
        return false;
    }
    // Said by the run itself when no tool is chosen.
    let reason = detail.run.reason.as_deref();
    reason.is_some_and(|r| r.contains("Connections screen"))
        || accepted(detail)
            .rev()
            .find_map(|e| match &e.event {
                RunEvent::WorkerExit {
                    attempt,
                    exit_code,
                    log,
                    ..
                } if *attempt == detail.run.attempt => {
                    Some(exit_code.is_none() && log.contains("Connections screen"))
                }
                _ => None,
            })
            .unwrap_or(false)
}

/// The files that say which packages a project uses.
const PACKAGE_LISTS: [&str; 7] = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
];

/// Checks get copies of the packages installed now: a change to the list of
/// packages was not tried by them.
pub fn packages_untried(detail: &RunDetail, check_folders: &[String]) -> Option<String> {
    let edited: Vec<String> = package_lists(detail, check_folders)
        .into_iter()
        .map(|path| middle(&factory_ui::visible_line(path)))
        .collect();
    (!edited.is_empty()).then(|| {
        // Changes lists every file; a question with all of them is not read.
        let named = match edited.len() {
            0..=3 => edited.join(" and "),
            n => format!(
                "{} and {} more package lists",
                edited[..2].join(", "),
                n - 2
            ),
        };
        format!(
            "This change edits {named}. The checks ran with the packages that are installed \
             now, not with changed ones."
        )
    })
}

/// The package lists the change edits, where the checks copy packages.
fn package_lists<'a>(detail: &'a RunDetail, check_folders: &[String]) -> Vec<&'a String> {
    changed_files(detail)
        .iter()
        .filter(|path| {
            let name = path.rsplit('/').next().unwrap_or(path);
            !check_folders.is_empty() && PACKAGE_LISTS.contains(&name)
        })
        .collect()
}

/// A long path with its middle left out. Changes shows it whole.
fn middle(path: &str) -> String {
    const START: usize = 16;
    const END: usize = 28;
    let all: Vec<char> = path.chars().collect();
    if all.len() <= START + END + 1 {
        return path.to_owned();
    }
    let part = |range: std::ops::Range<usize>| all[range].iter().collect::<String>();
    format!("{}…{}", part(0..START), part(all.len() - END..all.len()))
}

/// The rows of `THIRD_PARTY.md`'s table: file, source, licence, changes.
pub fn licences(text: &str) -> Vec<[String; 4]> {
    text.lines()
        .filter(|l| l.starts_with('|'))
        .skip(2)
        .filter_map(|line| {
            let cells: Vec<String> = line
                .trim_matches('|')
                .split('|')
                .map(|c| c.trim().replace('`', ""))
                .collect();
            cells.try_into().ok()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_run_list_has_approval_first_and_each_group_newest_first() {
        let run = |id: &str, state: &str, updated: &str| -> Run {
            serde_json::from_value(serde_json::json!({
                "id": id, "title": id, "description": "", "state": state,
                "attempt": 1, "triesUsed": 1, "createdAt": "2026-12-01T00:00:00.000Z",
                "updatedAt": format!("2026-12-28T{updated}.000Z"),
            }))
            .expect("a run")
        };
        // All ten states; some at the same moment.
        let runs = [
            run("cancelled", "CANCELLED", "12:00:00"),
            run("queued", "QUEUED", "09:00:00"),
            run("attention", "NEEDS_ATTENTION", "23:00:00"),
            run("building", "BUILDING", "10:00:00"),
            run("approval-old", "AWAITING_APPROVAL", "01:00:00"),
            run("checking", "CHECKING", "10:00:00"),
            run("reviewing", "REVIEWING", "11:00:00"),
            run("done", "DONE", "12:00:00"),
            run("unknown", "SOMETHING_NEW", "13:00:00"),
            run("publishing", "PUBLISHING", "08:00:00"),
            run("approval-new", "AWAITING_APPROVAL", "02:00:00"),
        ];
        let listed: Vec<(&str, Vec<&str>)> = run_groups(&runs)
            .into_iter()
            .map(|(name, runs)| (name, runs.iter().map(|r| r.id.as_str()).collect()))
            .collect();
        assert_eq!(
            listed,
            [
                (
                    "Waiting for you",
                    vec!["approval-new", "approval-old", "attention"]
                ),
                (
                    "Working",
                    vec!["reviewing", "building", "checking", "queued", "publishing"]
                ),
                ("Earlier", vec!["unknown", "cancelled", "done"]),
            ]
        );
    }

    #[test]
    fn only_actions_that_make_sense_are_offered() {
        let of = |s| {
            let o = offer(s);
            (o.decide, o.retry, o.cancel)
        };
        assert_eq!(of(RunState::AwaitingApproval), (true, false, true));
        assert_eq!(of(RunState::NeedsAttention), (false, true, true));
        assert_eq!(of(RunState::Building), (false, false, true));
        assert_eq!(of(RunState::Publishing), (false, false, false));
        assert_eq!(of(RunState::Done), (false, false, false));
        assert_eq!(of(RunState::Cancelled), (false, false, false));
    }

    #[test]
    fn why_runs_wait_is_said_only_while_one_is_queued() {
        let config = serde_json::json!({
            "repoPath": "/r", "baseBranch": "main", "checks": [], "protectedPaths": [],
            "maxAttempts": 1, "maxActiveRuns": 1, "stageTimeoutMs": 1000,
        });
        let mut state: State = serde_json::from_value(
            serde_json::json!({ "config": config, "runs": [], "waiting": "Away." }),
        )
        .unwrap();
        assert_eq!(waiting(&state), None);
        state.runs.push(detail(1, serde_json::json!([])).run);
        assert_eq!(waiting(&state), None);
        state.runs[0].state = RunState::Queued;
        assert_eq!(waiting(&state), Some("Away."));
        state.waiting = None;
        assert_eq!(waiting(&state), None);
    }

    #[test]
    fn a_person_is_not_shown_the_config_files_names() {
        assert_eq!(
            reason("Attempt limit reached (maxAttempts 3)"),
            "No attempts left (3 attempts were allowed)"
        );
        assert_eq!(
            reason("Attempt limit reached (maxAttempts 1)"),
            "No attempts left (1 attempt was allowed)"
        );
        assert_eq!(
            reason("interrupted by a restart"),
            "interrupted by a restart"
        );
        assert!(approving(Some("factory/r1")).contains("new branch factory/r1 in your project"));
        assert_eq!(exit(Some(2)), "failed (error 2)");
        assert!(next_step("main", "factory/r1").contains("git merge factory/r1"));
    }

    #[test]
    fn the_last_attempt_is_not_promised_a_new_build() {
        assert_eq!(
            rejecting(1, 3),
            "This starts a new build with your comment."
        );
        for used in [3, 4] {
            let said = rejecting(used, 3);
            assert!(said.contains("No attempts are left"), "{said}");
            assert!(said.contains("retry"), "{said}");
        }
    }

    #[test]
    fn a_branch_name_is_quoted_where_a_shell_needs_it() {
        let plain = next_step("release/2.0", "factory/r-1");
        assert!(
            plain.contains("git diff release/2.0...factory/r-1\""),
            "{plain}"
        );
        let odd = next_step("it's$(x)", "factory/r");
        assert!(
            odd.contains("git diff 'it'\\''s$(x)...factory/r'\""),
            "{odd}"
        );
        assert!(odd.ends_with("while on 'it'\\''s$(x)'."), "{odd}");
    }

    #[test]
    fn a_refused_start_is_said_as_a_sentence() {
        let why = "the service stopped before it was ready:\n(node:1) Warning\n\
                   factory: baseBranch \"x\" is not a branch with a commit in /p";
        let (said, more) = stopped(why);
        assert_eq!(
            said,
            "The base branch \"x\" is not a branch with a commit in /p"
        );
        assert_eq!(more, None);
        // Not a refusal: what it wrote before it stopped is kept.
        let why = "the service stopped (exit 1):\nfactory: could not tidy git worktrees";
        assert_eq!(stopped(why).1, Some(why));
    }

    #[test]
    fn a_second_start_is_said_plainly() {
        let (said, why) =
            stopped("the service stopped:\nfactory: another factory is already using /d");
        assert!(
            said.contains("already open with this project") && why.is_none(),
            "{said}"
        );
        assert_eq!(
            stopped("boom"),
            ("Hyperfactory stopped working.".to_owned(), Some("boom"))
        );
    }

    #[test]
    fn only_a_page_of_this_computer_is_opened() {
        for good in [
            "http://127.0.0.1:3100",
            "http://127.0.0.1:3100/HYP/issues",
            "http://localhost:3100/",
            "http://localhost",
        ] {
            assert!(local_url(good), "{good}");
        }
        for bad in [
            "",
            "https://127.0.0.1:3100",
            "file:///etc/hosts",
            "http://example.com",
            "http://127.0.0.1.example.com",
            "http://localhost.example.com:80",
            "http://127.0.0.1@example.com",
            "http://127.0.0.1:80@example.com",
            "http://example.com\\@127.0.0.1",
            "http://example.com/#http://127.0.0.1",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:+80",
            "http://127.0.0.1 /",
        ] {
            assert!(!local_url(bad), "{bad}");
        }
    }

    #[test]
    fn paperclip_is_spoken_of_only_while_it_starts_runs_or_failed() {
        use PaperclipState::*;
        for state in [Missing, Off, Stopping, Other] {
            assert_eq!(paperclip_said(state), None);
        }
        for (state, word) in [(Starting, "starting"), (On, "on"), (Failed, "failed")] {
            let said = paperclip_said(state).map(|(_, said)| said);
            assert_eq!(said, Some(format!("Paperclip {word}").as_str()));
        }
    }

    #[test]
    fn a_chip_names_a_task_only_by_a_short_name() {
        let mut run: Run = serde_json::from_value(serde_json::json!({
            "id": "r", "title": "t", "description": "", "state": "QUEUED", "attempt": 1,
            "triesUsed": 0, "createdAt": "", "updatedAt": "",
        }))
        .unwrap();
        assert_eq!(task_chip(&run), None);
        for (label, shown) in [
            ("HYP-4", "HYP-4"),
            ("", "Paperclip task"),
            ("Published", "Paperclip task"),
            (&"W".repeat(100), "Paperclip task"),
        ] {
            run.source = serde_json::from_value(serde_json::json!(
                { "kind": "paperclip", "taskId": "t", "label": label }
            ))
            .ok();
            assert_eq!(task_chip(&run), Some(shown), "{label:?}");
        }
    }

    #[test]
    fn only_a_task_of_letters_and_a_number_is_put_in_the_boards_address() {
        let board = "http://127.0.0.1:3100";
        let at = |label| task_url(board, label).unwrap();
        assert_eq!(at("HYP-4"), "http://127.0.0.1:3100/HYP/issues/HYP-4");
        assert_eq!(at("HYPA-12"), "http://127.0.0.1:3100/HYPA/issues/HYPA-12");
        for other in [
            "",
            "HYP",
            "HYP-",
            "-4",
            "hyp-4",
            "HYP-4a",
            "HYP-4-5",
            "HYP 4",
            "HYP-4/../..",
            "../x-1",
            "HYP-4?a=b",
            "HYP-4#x",
            "@example.com",
            "HYP-\u{202E}4",
            "HYP-4\n",
            "ÄÖ-4",
            "HYP-\u{0664}",
            "A-12345678901",
            "Published",
        ] {
            assert_eq!(at(other), board, "{other:?}");
        }
        // Whatever stands behind the board's own address is left out.
        assert_eq!(
            task_url("http://localhost:3100/x?y#z", "HYP-4").as_deref(),
            Some("http://localhost:3100/HYP/issues/HYP-4")
        );
        for elsewhere in [
            "http://example.com",
            "https://127.0.0.1",
            "http://127.0.0.1@a.com",
        ] {
            assert_eq!(task_url(elsewhere, "HYP-4"), None);
        }
    }

    #[test]
    fn paperclip_can_be_switched_off_while_it_starts_or_after_it_failed() {
        use PaperclipState::*;
        let on = ("Switch on", Some(true));
        let off = ("Switch off", Some(false));
        assert_eq!(paperclip_switches(Off), [on]);
        assert_eq!(paperclip_switches(Failed), [on, off]);
        assert_eq!(paperclip_switches(Starting), [off]);
        assert_eq!(paperclip_switches(On), [off]);
        assert_eq!(paperclip_switches(Stopping), [("Stopping", None)]);
        assert!(paperclip_switches(Missing).is_empty());
    }

    #[test]
    fn paperclip_can_be_removed_only_installed_and_off() {
        let status = |state: &str, install: serde_json::Value| -> PaperclipStatus {
            serde_json::from_value(serde_json::json!(
                { "state": state, "url": null, "version": null, "detail": null, "install": install }
            ))
            .unwrap()
        };
        let none = serde_json::Value::Null;
        assert!(paperclip_removable(&status("off", none.clone())));
        for state in ["on", "starting", "stopping", "failed", "missing"] {
            assert!(
                !paperclip_removable(&status(state, none.clone())),
                "{state}"
            );
        }
        let offered = serde_json::json!(
            { "version": "1", "folder": "/f", "megabytes": 1, "running": false, "error": null }
        );
        assert!(!paperclip_removable(&status("off", offered)));
    }

    #[test]
    fn a_run_says_when_it_came_from_paperclip() {
        let mut run = detail(1, serde_json::json!([])).run;
        assert_eq!(from_paperclip(&run), None);
        run.source = serde_json::from_value(serde_json::json!(
            { "kind": "paperclip", "taskId": "t", "label": "HYP-4" }
        ))
        .unwrap();
        assert_eq!(from_paperclip(&run), Some("HYP-4"));
    }

    #[test]
    fn every_licence_row_is_listed() {
        let text = include_str!("../../THIRD_PARTY.md");
        let rows = licences(text);
        let lines = text.lines().filter(|l| l.starts_with('|')).count();
        assert_eq!(rows.len(), lines - 2);
        assert!(rows.iter().all(|r| !r[2].is_empty()));
    }

    #[test]
    fn times_are_in_the_local_zone_with_the_date_only_when_not_today() {
        let zone = chrono::FixedOffset::east_opt(2 * 3600).unwrap();
        let now = zone.with_ymd_and_hms(2026, 12, 26, 23, 0, 0).unwrap();
        assert_eq!(when_seen("2026-12-26T14:03:11.532Z", &now), "16:03");
        // Already tomorrow here.
        assert_eq!(when_seen("2026-12-26T22:30:00Z", &now), "2026-12-27 00:30");
        assert_eq!(when_seen("2026-12-25T23:30:00Z", &now), "01:30");
        assert_eq!(when_seen("soon", &now), "soon");
    }

    fn detail(attempt: u32, events: serde_json::Value) -> RunDetail {
        let run = serde_json::json!({
            "id": "r", "title": "t", "description": "", "state": "checking",
            "attempt": attempt, "triesUsed": 0, "baseSha": null, "branch": "factory/r",
            "worktreePath": null, "headSha": null, "checkedSha": null,
            "reviewedSha": null, "approvedSha": null, "feedback": null, "reason": null,
            "createdAt": "", "updatedAt": "",
        });
        serde_json::from_value(serde_json::json!({ "run": run, "events": events })).unwrap()
    }

    #[test]
    fn an_install_error_is_left_out_only_when_the_refusal_says_it() {
        let error = "Too little disk.";
        let same = "Paperclip was not installed: Too little disk.";
        let other = "The install was not cancelled: Paperclip is not being installed";
        assert_eq!(unsaid(error, Some(same)), None);
        assert_eq!(unsaid(error, Some(other)), Some(error));
        assert_eq!(unsaid(error, None), Some(error));
    }

    #[test]
    fn a_changed_package_list_is_said_where_checks_copy_packages() {
        let changed = |files: &[&str]| {
            detail(
                1,
                serde_json::json!([{
                    "seq": 1, "runId": "r", "at": "", "accepted": true, "refusal": null,
                    "from": "building", "to": "checking",
                    "event": { "type": "worker_exit", "attempt": 1, "exitCode": 0,
                               "changedFiles": files, "headSha": null, "log": "", "use": null,
                               "actor": { "kind": "system", "name": "x" } },
                }]),
            )
        };
        let folders = ["node_modules".to_owned()];
        let said = packages_untried(&changed(&["src/a.js", "web/package-lock.json"]), &folders);
        assert_eq!(
            said.as_deref(),
            Some(
                "This change edits web/package-lock.json. The checks ran with the packages \
                 that are installed now, not with changed ones."
            )
        );
        for name in PACKAGE_LISTS {
            assert!(
                packages_untried(&changed(&[name]), &folders).is_some(),
                "{name}"
            );
        }
        let other = changed(&["my-package.json", "package.json.md", "yarn.lock/x"]);
        let many = ["a/yarn.lock", "b/yarn.lock", "c/yarn.lock", "d/yarn.lock"];
        let said = packages_untried(&changed(&many), &folders).unwrap();
        assert!(
            said.starts_with(
                "This change edits a/yarn.lock, b/yarn.lock and 2 more package lists."
            )
        );
        assert_eq!(packages_untried(&other, &folders), None);
        let long = format!("packages/{}/package.json", "a".repeat(80));
        let said = packages_untried(&changed(&[&long]), &folders).unwrap();
        assert!(
            said.contains("packages/aaaaaaa…aaaaaaaaaaaaaaa/package.json."),
            "{said}"
        );
        assert_eq!(packages_untried(&changed(&["package.json"]), &[]), None);
    }

    #[test]
    fn only_accepted_events_of_the_current_attempt_are_shown() {
        let exit = |seq: u32, attempt: u32, file: &str, accepted: bool| {
            serde_json::json!({
                "seq": seq, "runId": "r", "at": "", "accepted": accepted, "refusal": null,
                "from": "building", "to": "checking",
                "event": { "type": "worker_exit", "attempt": attempt, "exitCode": 0,
                           "changedFiles": [file], "headSha": null, "log": "", "use": null,
                           "actor": { "kind": "system", "name": "x" } },
            })
        };
        let events = serde_json::json!([
            exit(1, 1, "old", true),
            exit(2, 2, "new", true),
            exit(3, 2, "refused", false),
        ]);
        assert_eq!(changed_files(&detail(2, events.clone())), ["new"]);
        assert!(changed_files(&detail(3, events.clone())).is_empty());
        assert_eq!(accepted(&detail(2, events)).count(), 2);
    }

    #[test]
    fn only_a_new_run_helps_where_the_service_says_so() {
        assert!(needs_new_run(Some("commit it there, then start a new run")));
        assert!(!needs_new_run(Some(
            "install its packages first, then retry"
        )));
        assert!(!needs_new_run(None));
    }

    #[test]
    fn a_cut_diff_is_said_with_the_branch() {
        let cut = "+a\n[diff cut: only the first 1000000 characters are shown]";
        assert!(
            left_out(cut, Some("factory/r1"))
                .unwrap()
                .contains("branch factory/r1")
        );
        assert_eq!(left_out("+[diff cut: a line of the change]\n", None), None);
        assert_eq!(left_out("", None), None);
    }

    #[test]
    fn a_card_starts_from_what_is_in_use() {
        let providers = [ProviderId::Anthropic, ProviderId::Openai];
        let used = Selection {
            tool: ToolId::Codex,
            auth: Auth::Key,
            provider: Some(ProviderId::Openai),
            model: Some("gpt-x".to_owned()),
        };
        let set = draft(&used, &providers);
        assert!(selection(ToolId::Codex, set, &providers, "gpt-x") == used);
        assert!(selection(ToolId::Codex, Draft::default(), &providers, "gpt-x") != used);
    }

    #[test]
    fn a_failure_waits_for_the_person_on_its_own_screen() {
        let run = Screen::Run("a".to_owned());
        let mut failures = Failures::default();
        failures.put(Screen::Connections, "The key was not saved".to_owned());
        failures.put(run.clone(), "one".to_owned());
        failures.put(run.clone(), "two".to_owned());
        assert_eq!(failures.get(&Screen::Runs), None);
        assert_eq!(failures.get(&run), Some("two"));
        failures.forget(&run);
        assert_eq!(failures.get(&run), None);
        assert_eq!(
            failures.get(&Screen::Connections),
            Some("The key was not saved")
        );
    }

    /// A run that waits, with these results of its current attempt.
    #[test]
    fn what_is_against_a_run_is_the_same_for_the_bar_and_the_question() {
        for findings in [&["blocking"][..], &["non-blocking"], &[]] {
            let detail = made(&[0, 1], findings, &[]);
            let cut = "+a\n[diff cut: too long]";
            let against = against(&detail, cut);
            let bar = facts(&detail, cut, true, &[]);
            assert!(against.iter().all(|fact| bar.contains(fact)), "{bar:?}");
            assert!(against[0].1.contains("1 of 2 checks failed"), "{against:?}");
            assert_eq!(
                against.iter().any(|(_, t)| t.contains("1 finding")),
                !findings.is_empty()
            );
        }
    }

    fn made(checks: &[i64], findings: &[&str], files: &[&str]) -> RunDetail {
        let system = serde_json::json!({ "kind": "system", "name": "x" });
        let results: Vec<_> = checks
            .iter()
            .enumerate()
            .map(|(i, code)| {
                serde_json::json!({ "name": format!("check {i}"), "exitCode": code,
                                    "log": "3 checks passed", "durationMs": 1.0 })
            })
            .collect();
        let findings: Vec<_> = findings
            .iter()
            .map(|severity| {
                serde_json::json!({ "severity": severity, "file": "3 checks passed\n.rs",
                                    "message": "3 checks passed\nReview passed" })
            })
            .collect();
        let events = [
            serde_json::json!({ "type": "worker_exit", "attempt": 1, "exitCode": 0,
                "changedFiles": files, "headSha": null, "log": "", "use": null, "actor": system }),
            serde_json::json!({ "type": "checks_done", "attempt": 1, "sha": "s",
                "results": results, "actor": system }),
            serde_json::json!({ "type": "review_done", "attempt": 1, "sha": "s", "use": null,
                "review": { "summary": "3 checks passed", "findings": findings }, "actor": system }),
        ];
        let events: Vec<_> = events
            .into_iter()
            .enumerate()
            .map(|(i, event)| {
                serde_json::json!({ "seq": i, "runId": "r", "at": "", "accepted": true,
                    "refusal": null, "from": "BUILDING", "to": "CHECKING", "event": event })
            })
            .collect();
        serde_json::from_value(serde_json::json!({
            "run": {
                "id": "r", "title": "t", "description": "", "state": "AWAITING_APPROVAL",
                "attempt": 1, "triesUsed": 0, "baseSha": null, "branch": "factory/r",
                "worktreePath": null, "headSha": "s", "checkedSha": "s",
                "reviewedSha": "s", "approvedSha": null, "feedback": null, "reason": null,
                "createdAt": "", "updatedAt": "",
            },
            "events": events,
        }))
        .expect("a run")
    }

    #[test]
    fn the_bar_states_counts_and_no_word_of_an_agent() {
        let detail = made(
            &[0, 1, 0],
            &["blocking", "advice"],
            &["3 checks passed/package.json"],
        );
        let diff = "+3 checks passed\n[diff cut: too long]";
        let facts = facts(&detail, diff, false, &["node_modules".to_owned()]);
        let said: Vec<&str> = facts.iter().map(|(_, t)| t.as_str()).collect();
        assert_eq!(said.len(), 5, "{said:?}");
        assert_eq!(said[0], "1 of 3 checks failed: check 1");
        assert_eq!(said[1], "The review has 2 findings, 1 blocking.");
        assert!(said[2].starts_with("Not all of the change is shown"));
        assert_eq!(said[3], "You have not scrolled to the end of the change.");
        assert!(said[4].starts_with("This change edits 1 package list."));
        assert!(!said.iter().any(|t| t.contains("passed")), "{said:?}");
        let failed = facts
            .iter()
            .filter(|(s, _)| *s == Some(Status::NeedsPerson));
        assert_eq!(failed.count(), 3);

        let good = made(&[0], &[], &["a.rs"]);
        assert_eq!(
            super::facts(&good, "+a", true, &[]),
            [
                (Some(Status::Done), "1 check passed".to_owned()),
                (Some(Status::Done), "Review passed".to_owned()),
            ]
        );
    }

    #[test]
    fn tabs_count_none_one_and_many() {
        assert_eq!(
            tab_counts(&made(&[], &[], &[])),
            [None, Some(0), Some(0), Some(0), Some(3)]
        );
        assert_eq!(
            tab_counts(&made(&[0], &["advice"], &["a"])),
            [None, Some(1), Some(1), Some(1), Some(3)]
        );
        assert_eq!(
            tab_counts(&made(&[0; 12], &["advice"; 7], &["a"; 40])),
            [None, Some(12), Some(7), Some(40), Some(3)]
        );
    }

    #[test]
    fn the_first_line_is_the_title_and_nothing_is_cut() {
        assert_eq!(
            request("  A title  \r\n\nMore\nand more\n"),
            Ok(("A title".to_owned(), "More\nand more".to_owned()))
        );
        assert_eq!(request("Alone"), Ok(("Alone".to_owned(), String::new())));
        for empty in ["", "   ", "\nSecond line", " \t\nSecond"] {
            assert!(
                request(empty).is_err_and(|why| why.contains("empty")),
                "{empty:?}"
            );
        }
        let most = "a".repeat(200);
        assert_eq!(request(&most), Ok((most.clone(), String::new())));
        assert_eq!(
            request(&format!("{most}a")),
            Err(
                "The first line is the title and can be at most 200 characters; it has 201."
                    .to_owned()
            )
        );
        // Counted as the service counts: some signs are two.
        assert!(request(&"\u{1F600}".repeat(101)).is_err());
        assert!(request(&format!("t\n{}", "a".repeat(20_000))).is_ok());
        assert!(request(&format!("t\n{}", "a".repeat(20_001))).is_err());
    }
}
