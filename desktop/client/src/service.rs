//! The service as our child process.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::{Client, Error};

const START_LIMIT: Duration = Duration::from_secs(30);
const VERSION_LIMIT: Duration = Duration::from_secs(10);
const STOP_LIMIT: Duration = Duration::from_secs(5);
/// For one question about a project folder; git has its own shorter limit inside.
const PROJECT_LIMIT: Duration = Duration::from_secs(60);
const PROJECT_REPLY: u64 = 1_000_000;
/// Where the programs a check or an AI tool needs usually are. An app started
/// from Finder has only the system's folders in PATH.
const MORE_PATH: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];
const HOME_PATH: [&str; 2] = [".local/bin", ".cargo/bin"];
const NODE_MAJOR: u32 = 26;
const KEPT_LINES: usize = 100;
const MAX_LINE: u64 = 4096;
const PASSED_ON: [&str; 12] = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "CARGO_HOME",
    "RUSTUP_HOME",
];
/// Linux: the way to the key store and to a terminal window (DESKTOP in src/connections/signin.ts).
#[cfg(not(windows))]
const DESKTOP: [&str; 9] = [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_TYPE",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
];
/// Windows programs cannot open a connection or make random numbers without SystemRoot.
#[cfg(windows)]
const PASSED_ON_WINDOWS: [&str; 7] = [
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
];
/// Ways of signing Claude Code in that we do not pass on. The service is told which are set, by name only.
const CLAUDE_ENV: [&str; 8] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID",
];

#[derive(Debug, Clone, Default)]
pub struct Options {
    /// The folder that holds `src/main.ts`.
    pub service_dir: PathBuf,
    pub config: PathBuf,
    /// Empty: the service's own default.
    pub data_dir: PathBuf,
    /// Where installed programs go, shared by all projects. Empty: the
    /// service's own default, inside its data folder.
    pub tools_dir: PathBuf,
    pub node: Option<PathBuf>,
}

/// Where an installed app keeps its service, Node and licences:
/// `X.app/Contents/Resources`, when the program lies in `X.app/Contents/MacOS/`;
/// on Linux the program's own folder, when that is the package's `lib/hyperfactory`.
pub fn bundle_resources(program: &Path) -> Option<PathBuf> {
    let programs = program.parent()?;
    let contents = programs.parent()?;
    let app = contents.parent()?;
    let is = |path: &Path, name: &str| path.file_name().is_some_and(|n| n == name);
    if cfg!(target_os = "linux") && is(programs, "hyperfactory") && is(contents, "lib") {
        return Some(programs.to_path_buf());
    }
    let bundle = is(programs, "MacOS")
        && is(contents, "Contents")
        && app.extension().is_some_and(|e| e == "app");
    bundle.then(|| contents.join("Resources"))
}

impl Options {
    /// `from_env` for the program at `program`: in an app bundle the service
    /// and Node are the bundle's own, whatever the environment says.
    pub fn for_program(program: &Path) -> Options {
        let mut options = Options::from_env();
        if let Some(resources) = bundle_resources(program) {
            options.service_dir = resources.join("service");
            options.node = Some(resources.join("node/bin/node"));
        }
        options
    }

    /// Reads FACTORY_SERVICE_DIR, FACTORY_CONFIG, FACTORY_DATA and FACTORY_NODE.
    /// A missing one is left empty; `Service::start` says which it needs.
    pub fn from_env() -> Options {
        let path = |name| {
            std::env::var_os(name)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        Options {
            service_dir: path("FACTORY_SERVICE_DIR").unwrap_or_default(),
            config: path("FACTORY_CONFIG").unwrap_or_default(),
            data_dir: path("FACTORY_DATA").unwrap_or_default(),
            // The app's to choose, never taken from the environment.
            tools_dir: PathBuf::new(),
            node: path("FACTORY_NODE"),
        }
    }
}

/// The last lines of the service's stderr.
type Lines = Arc<Mutex<VecDeque<String>>>;

pub struct Service {
    child: Mutex<Child>,
    lines: Lines,
    /// Disconnects when stderr is closed.
    stderr_done: Mutex<Receiver<()>>,
    client: Option<Client>,
    token: String,
}

impl std::fmt::Debug for Service {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Service")
            .field("client", &self.client)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct Ready {
    factory: u32,
    url: String,
    token: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Service {
    pub fn start(options: Options) -> Result<Service, Error> {
        Service::start_within(options, START_LIMIT)
    }

    /// `start` with another limit for the service's first line.
    pub fn start_within(options: Options, limit: Duration) -> Result<Service, Error> {
        // The service runs in its own folder, so relative paths are settled here.
        let absolute = |path: &Path, name: &str| {
            std::path::absolute(path).map_err(|_| Error::Start(format!("{name} is not set")))
        };
        let service_dir = absolute(&options.service_dir, "FACTORY_SERVICE_DIR")?;
        let config = absolute(&options.config, "FACTORY_CONFIG")?;
        if !service_dir.join("src/main.ts").is_file() {
            return Err(Error::Start(format!(
                "no src/main.ts in {}",
                service_dir.display()
            )));
        }
        let node = find_node(options.node.as_deref())?;

        let mut command = node_command(&node, &service_dir, "src/main.ts");
        command
            .env("PORT", "0")
            .env("FACTORY_PARENT", "1")
            .env("FACTORY_CONFIG", config);
        if !options.data_dir.as_os_str().is_empty() {
            command.env("FACTORY_DATA", absolute(&options.data_dir, "FACTORY_DATA")?);
        }
        if !options.tools_dir.as_os_str().is_empty() {
            let tools = absolute(&options.tools_dir, "FACTORY_TOOLS")?;
            command.env("FACTORY_TOOLS", tools);
        }
        Service::launch(command, limit, |line| {
            read_ready(line).map(|(addr, token)| (Client::new(addr, token.clone()), token))
        })
    }

    /// A service that `command` runs somewhere with no port, on a socket file there. `relay`
    /// makes the program that joins its own input and output to that file.
    pub fn over(
        command: Command,
        limit: Duration,
        relay: impl Fn(&str) -> Command + Send + Sync + 'static,
    ) -> Result<Service, Error> {
        Service::launch(command, limit, |line| {
            let (socket, token) = read_socket(line)?;
            let client = Client::relayed(move || relay(&socket), token.clone());
            Some((client, token))
        })
    }

    fn launch(
        mut command: Command,
        limit: Duration,
        ready_line: impl FnOnce(&[u8]) -> Option<(Client, String)>,
    ) -> Result<Service, Error> {
        let program = command.get_program().to_string_lossy().into_owned();
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| Error::Start(format!("cannot run {program}: {e}")))?;

        let lines = Lines::default();
        let (done, stderr_done) = channel::<()>();
        let stderr = child.stderr.take().expect("stderr is piped");
        let kept = lines.clone();
        thread::spawn(move || {
            let _done = done;
            keep_lines(stderr, &kept);
        });
        let (first, ready) = channel();
        let stdout = child.stdout.take().expect("stdout is piped");
        thread::spawn(move || {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            let _ = (&mut stdout).take(MAX_LINE).read_until(b'\n', &mut line);
            let _ = first.send(line);
            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
        });

        let mut service = Service {
            child: Mutex::new(child),
            lines,
            stderr_done: Mutex::new(stderr_done),
            client: None,
            token: String::new(),
        };
        // The line itself is never quoted in an error: it may hold the token.
        let problem = match ready.recv_timeout(limit) {
            Err(RecvTimeoutError::Timeout) => format!("the service was not ready within {limit:?}"),
            Ok(line) if line.ends_with(b"\n") => match ready_line(&line) {
                Some((client, token)) => {
                    service.client = Some(client);
                    service.token = token;
                    return Ok(service);
                }
                None => "the service's first line was not the expected one".into(),
            },
            _ => "the service stopped before it was ready".into(),
        };
        // It gets no time to stop by itself: it never became usable.
        let _ = lock(&service.child).kill();
        let _ = lock(&service.child).wait();
        Err(Error::Start(format!("{problem}{}", service.tail())))
    }

    pub fn client(&self) -> Client {
        self.client.clone().expect("a started service has one")
    }

    /// Why the service is no longer running, or None while it is.
    pub fn exited(&self) -> Option<String> {
        let status = match lock(&self.child).try_wait() {
            Ok(None) => return None,
            Ok(Some(status)) => status.to_string(),
            Err(e) => e.to_string(),
        };
        Some(format!("the service stopped ({status}){}", self.tail()))
    }

    /// The end of stderr, for an error message.
    fn tail(&self) -> String {
        // Let the reader catch up. Bounded: a grandchild may still hold the pipe.
        let _ = lock(&self.stderr_done).recv_timeout(Duration::from_millis(500));
        let lines = lock(&self.lines);
        if lines.is_empty() {
            return String::new();
        }
        let mut text = String::from(":");
        for line in lines.iter() {
            text.push('\n');
            text.push_str(&without_secrets(line, &self.token));
        }
        text
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        let child = self
            .child
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        drop(child.stdin.take()); // the service stops when this closes
        let deadline = Instant::now() + STOP_LIMIT;
        while Instant::now() < deadline {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Node running one of the service's files, with the short environment.
fn node_command(node: &Path, service_dir: &Path, script: &str) -> Command {
    let mut command = Command::new(node);
    command.arg(script).current_dir(service_dir).env_clear();
    for (name, value) in std::env::vars_os() {
        if name.to_str().is_some_and(passed_on) {
            command.env(name, value);
        }
    }
    command.env(
        "PATH",
        service_path(
            std::env::var_os("PATH").unwrap_or_default(),
            std::env::var_os("HOME").filter(|home| !home.is_empty()),
            node,
        ),
    );
    // Set to nothing, "0" or "false" means off, as the service reads it.
    let set = CLAUDE_ENV.iter().filter(|name| {
        std::env::var_os(name).is_some_and(|v| !matches!(v.to_str(), Some("" | "0" | "false")))
    });
    command.env(
        "FACTORY_CLAUDE_ENV",
        set.copied().collect::<Vec<_>>().join(","),
    );
    command
}

/// The given PATH with Homebrew's folders before the system's, as in a terminal
/// (a newer git than Apple's is found there), then the person's own, then our
/// Node's folder.
fn service_path(given: OsString, home: Option<OsString>, node: &Path) -> OsString {
    let home = home.map(PathBuf::from);
    let mut own: Vec<PathBuf> = std::env::split_paths(&given).collect();
    let at = own
        .iter()
        .position(|folder| folder == Path::new("/usr/bin"));
    let system = own.split_off(at.unwrap_or(own.len()));
    let folders = own
        .into_iter()
        .chain(MORE_PATH.map(PathBuf::from))
        .chain(system)
        .chain(
            home.iter()
                .flat_map(|home| HOME_PATH.map(|folder| home.join(folder))),
        )
        .chain(node.parent().map(Path::to_path_buf))
        .filter(|folder| !folder.as_os_str().is_empty());
    let mut all: Vec<PathBuf> = Vec::new();
    for folder in folders {
        if !all.contains(&folder) {
            all.push(folder);
        }
    }
    std::env::join_paths(all).unwrap_or(given)
}

/// Asks `src/project.ts` about a project folder, or has it save one, and
/// returns the line it prints.
pub fn project(
    options: &Options,
    app_data: &Path,
    args: &[&str],
    input: &str,
) -> Result<String, Error> {
    let failed = |e: std::io::Error| Error::Start(format!("cannot look at the folder: {e}"));
    let service_dir = std::path::absolute(&options.service_dir).map_err(failed)?;
    let node = find_node(options.node.as_deref())?;
    let mut child = node_command(&node, &service_dir, "src/project.ts")
        .args(args)
        .env(
            "FACTORY_APP_DATA",
            std::path::absolute(app_data).map_err(failed)?,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(failed)?;
    let lines = Lines::default();
    let (stderr, kept) = (child.stderr.take().expect("stderr is piped"), lines.clone());
    thread::spawn(move || keep_lines(stderr, &kept));
    let (send, reply) = channel();
    let stdout = child.stdout.take().expect("stdout is piped");
    thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout.take(PROJECT_REPLY)).read_line(&mut line);
        let _ = send.send(line);
    });
    if let Some(mut stdin) = child.stdin.take() {
        // It may end without reading; the reply says why.
        let _ = stdin.write_all(input.as_bytes());
    }
    let reply = reply.recv_timeout(PROJECT_LIMIT);
    let _ = child.kill();
    let _ = child.wait();
    match reply {
        Ok(line) if line.ends_with('\n') => Ok(line),
        Err(_) => Err(Error::Start("looking at the folder took too long".into())),
        Ok(_) => {
            let lines: Vec<String> = lock(&lines).iter().cloned().collect();
            Err(Error::Start(format!(
                "cannot look at the folder: {}",
                lines.join("\n")
            )))
        }
    }
}

/// Our token, and anything else that looks like one (64 or more hex digits), is blanked.
fn without_secrets(line: &str, token: &str) -> String {
    let line = if token.is_empty() {
        line.to_string()
    } else {
        line.replace(token, "[token]")
    };
    let mut out = String::new();
    let mut hex = String::new();
    for c in line.chars().map(Some).chain([None]) {
        match c {
            Some(c) if c.is_ascii_hexdigit() => hex.push(c),
            _ => {
                out.push_str(if hex.len() >= 64 { "[token]" } else { &hex });
                hex.clear();
                out.extend(c);
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn passed_on(name: &str) -> bool {
    PASSED_ON.contains(&name)
        || (name.starts_with("XDG_") && name.ends_with("_HOME"))
        || (cfg!(target_os = "linux") && DESKTOP.contains(&name))
}

/// Upper and lower case are the same in Windows names: its PATH is written `Path`.
#[cfg(windows)]
fn passed_on(name: &str) -> bool {
    PASSED_ON
        .iter()
        .chain(&PASSED_ON_WINDOWS)
        .any(|known| known.eq_ignore_ascii_case(name))
}

fn keep_lines(stderr: impl Read, lines: &Lines) {
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::new();
    loop {
        line.clear();
        // A very long line arrives in pieces.
        match (&mut reader).take(MAX_LINE).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let mut lines = lock(lines);
        if lines.len() == KEPT_LINES {
            lines.pop_front();
        }
        lines.push_back(String::from_utf8_lossy(&line).trim_end().to_string());
    }
}

/// The address and token, if this is the service's ready line and the address is on this computer.
fn read_ready(line: &[u8]) -> Option<(SocketAddr, String)> {
    let ready: Ready = serde_json::from_slice(line).ok()?;
    let addr: SocketAddr = ready.url.strip_prefix("http://")?.parse().ok()?;
    let plain = !ready.token.is_empty() && ready.token.bytes().all(|b| b.is_ascii_graphic());
    (ready.factory == 1 && addr.ip().is_loopback() && plain).then_some((addr, ready.token))
}

#[derive(Deserialize)]
struct OnSocket {
    factory: u32,
    socket: String,
    token: String,
}

/// The socket file and token, if this is the ready line of a service on a socket.
fn read_socket(line: &[u8]) -> Option<(String, String)> {
    let ready: OnSocket = serde_json::from_slice(line).ok()?;
    let plain =
        |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_graphic() && b != b'"');
    (ready.factory == 1
        && ready.socket.starts_with('/')
        && plain(&ready.socket)
        && plain(&ready.token))
    .then_some((ready.socket, ready.token))
}

fn find_node(chosen: Option<&Path>) -> Result<PathBuf, Error> {
    let node = match chosen {
        // A bare name is looked up in PATH by the system; a relative path must not move with the folder.
        Some(path) if path.components().count() > 1 => {
            std::path::absolute(path).map_err(|e| Error::Node(e.to_string()))?
        }
        Some(path) => path.to_path_buf(),
        None => std::env::var_os("PATH")
            .iter()
            .flat_map(std::env::split_paths)
            .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|path| path.is_file())
            .ok_or_else(|| {
                Error::Node(format!(
                    "Node {NODE_MAJOR} or newer is needed, and none was found"
                ))
            })?,
    };
    let version = version_of(&node, VERSION_LIMIT)?;
    let major = version
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok());
    if major.is_some_and(|m| m >= NODE_MAJOR) {
        Ok(node)
    } else {
        let found = if version.is_empty() {
            "no version"
        } else {
            &version
        };
        Err(Error::Node(format!(
            "Node {NODE_MAJOR} or newer is needed; {} reports {found}",
            node.display()
        )))
    }
}

/// What `node --version` prints, if it answers within `limit`.
fn version_of(node: &Path, limit: Duration) -> Result<String, Error> {
    let failed = |e: std::io::Error| Error::Node(format!("cannot run {}: {e}", node.display()));
    let mut child = Command::new(node)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(failed)?;
    let deadline = Instant::now() + limit;
    while child.try_wait().map_err(failed)?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::Node(format!(
                "{} did not say its version within {limit:?}",
                node.display()
            )));
        }
        thread::sleep(Duration::from_millis(10));
    }
    // It has ended: what it wrote is in the pipe. A version is short.
    let mut line = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        BufReader::new(stdout.take(MAX_LINE))
            .read_until(b'\n', &mut line)
            .map_err(failed)?;
    }
    Ok(String::from_utf8_lossy(&line).trim().to_string())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn the_service_and_node_of_a_bundle_are_found_beside_the_program() {
        let inside = Path::new("/Applications/My Apps/H.app/Contents/MacOS/hyperfactory");
        let resources = PathBuf::from("/Applications/My Apps/H.app/Contents/Resources");
        assert_eq!(bundle_resources(inside), Some(resources.clone()));
        if cfg!(target_os = "linux") {
            assert_eq!(
                bundle_resources(Path::new("/usr/lib/hyperfactory/hyperfactory")),
                Some(PathBuf::from("/usr/lib/hyperfactory")),
            );
        }
        let options = Options::for_program(inside);
        assert_eq!(options.service_dir, resources.join("service"));
        assert_eq!(options.node, Some(resources.join("node/bin/node")));
        for outside in [
            "/x/target/debug/hyperfactory",
            "/x/H.app/hyperfactory",
            "/x/H.app/Contents/hyperfactory",
            "/x/H/Contents/MacOS/hyperfactory",
            "hyperfactory",
        ] {
            assert_eq!(bundle_resources(Path::new(outside)), None, "{outside}");
        }
    }

    #[test]
    fn homebrew_comes_before_the_systems_folders_and_our_node_last() {
        let node = Path::new("/H.app/Contents/Resources/node/bin/node");
        let path = |given: &str| {
            let path = service_path(given.into(), Some("/Users/a b".into()), node);
            path.into_string().unwrap()
        };
        let home = "/Users/a b/.local/bin:/Users/a b/.cargo/bin";
        let own = "/H.app/Contents/Resources/node/bin";
        // As Finder gives it.
        assert_eq!(
            path("/usr/bin:/bin:/usr/sbin:/sbin"),
            format!("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:{home}:{own}")
        );
        // What a person put first stays first.
        assert_eq!(
            path("/mine:/usr/bin:/bin:/usr/local/bin"),
            format!("/mine:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:{home}:{own}")
        );
        let bare = service_path("".into(), None, Path::new("node"));
        assert_eq!(bare.to_str().unwrap(), "/opt/homebrew/bin:/usr/local/bin");
    }

    #[test]
    fn a_node_that_does_not_answer_is_given_up_on() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("factory-silent-node-{}", std::process::id()));
        std::fs::write(&path, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let started = Instant::now();
        let limit = Duration::from_millis(300);
        let result = version_of(&path, limit);
        std::fs::remove_file(&path).unwrap();
        let error = result.unwrap_err();
        assert!(
            error.to_string().contains("did not say its version"),
            "{error}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
