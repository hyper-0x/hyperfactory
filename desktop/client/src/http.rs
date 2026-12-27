//! Just enough HTTP for our own service on this computer. We speak HTTP/1.0, so the server
//! never chunks a reply and the body simply ends when the connection does.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde::de::DeserializeOwned;

use crate::{
    Action, Connections, Error, PaperclipStatus, ProviderId, Run, RunDetail, Selection, State,
    ToolId,
};

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_REPLY: u64 = 64 << 20;
const MAX_LINE: u64 = 64 << 10;
/// What a build that is handed out answers to anything that would start a run on Windows.
pub const RUNS_NOT_YET: &str = "runs are not available on Windows yet";

/// How the service is reached: its port on this computer, or for each request a program of our
/// own whose input and output lead to it (on Windows, `wsl.exe`), so that there is no port.
#[derive(Clone)]
enum Way {
    Port(SocketAddr),
    Relay(Arc<dyn Fn() -> Command + Send + Sync>),
}

#[derive(Clone)]
pub struct Client {
    way: Way,
    token: Arc<str>,
    timeout: Duration,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let addr = match &self.way {
            Way::Port(addr) => Some(addr),
            Way::Relay(_) => None,
        };
        f.debug_struct("Client")
            .field("addr", &addr)
            .finish_non_exhaustive()
    }
}

/// A relay for one request. A pipe has no time limit of its own, so a thread ends the relay.
struct Relay {
    child: Arc<Mutex<Child>>,
    /// Held open until the reply is read: its end closes the connection.
    stdin: ChildStdin,
    stdout: ChildStdout,
    expired: Arc<AtomicBool>,
    /// Dropped: there is no time limit any more.
    timer: Option<Sender<()>>,
}

impl Relay {
    fn start(mut command: Command, limit: Duration) -> std::io::Result<Relay> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = child.stdout.take().expect("stdout is piped");
        let child = Arc::new(Mutex::new(child));
        let expired = Arc::new(AtomicBool::new(false));
        let (timer, stopped) = channel::<()>();
        let (watched, late) = (child.clone(), expired.clone());
        thread::spawn(move || {
            if stopped.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
                late.store(true, Ordering::SeqCst);
                let _ = watched.lock().unwrap_or_else(|p| p.into_inner()).kill();
            }
        });
        Ok(Relay {
            child,
            stdin,
            stdout,
            expired,
            timer: Some(timer),
        })
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.timer = None;
        let mut child = self.child.lock().unwrap_or_else(|p| p.into_inner());
        let _ = child.kill();
        let _ = child.wait();
    }
}

enum Stream {
    Socket(TcpStream),
    Relay(Relay),
}

/// A stream whose reads all have to finish before one deadline.
struct Timed {
    stream: Stream,
    deadline: Option<Instant>,
}

impl Read for Timed {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let late = || std::io::ErrorKind::TimedOut.into();
        match &mut self.stream {
            Stream::Socket(stream) => {
                if let Some(deadline) = self.deadline {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Err(late());
                    }
                    stream.set_read_timeout(Some(left))?;
                }
                stream.read(buf)
            }
            Stream::Relay(relay) => match relay.stdout.read(buf) {
                _ if relay.expired.load(Ordering::SeqCst) => Err(late()),
                read => read,
            },
        }
    }
}

fn io(error: std::io::Error) -> Error {
    match error.kind() {
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => {
            Error::Io("no answer in time".into())
        }
        _ => Error::Io(error.to_string()),
    }
}

impl Client {
    pub(crate) fn new(addr: SocketAddr, token: String) -> Client {
        Client::by(Way::Port(addr), token)
    }

    /// A client whose every request goes through a new `relay()`.
    pub(crate) fn relayed(
        relay: impl Fn() -> Command + Send + Sync + 'static,
        token: String,
    ) -> Client {
        Client::by(Way::Relay(Arc::new(relay)), token)
    }

    fn by(way: Way, token: String) -> Client {
        Client {
            way,
            token: token.into(),
            timeout: TIMEOUT,
        }
    }

    /// The same client with another limit for ordinary calls (15 s unless set).
    pub fn with_timeout(mut self, timeout: Duration) -> Client {
        self.timeout = timeout;
        self
    }

    pub fn state(&self) -> Result<State, Error> {
        self.call("GET", "/api/state", None)
    }

    pub fn run(&self, id: &str) -> Result<RunDetail, Error> {
        self.call("GET", &run_path(id, "")?, None)
    }

    pub fn diff(&self, id: &str) -> Result<String, Error> {
        #[derive(Deserialize)]
        struct Reply {
            diff: String,
        }
        Ok(self
            .call::<Reply>("GET", &run_path(id, "/diff")?, None)?
            .diff)
    }

    pub fn create(&self, title: &str, description: &str) -> Result<Run, Error> {
        let body = serde_json::json!({ "title": title, "description": description }).to_string();
        Ok(self.call::<RunReply>("POST", "/api/runs", Some(body))?.run)
    }

    pub fn act(&self, id: &str, action: Action) -> Result<Run, Error> {
        let body = serde_json::to_string(&action).map_err(|e| Error::Protocol(e.to_string()))?;
        Ok(self
            .call::<RunReply>("POST", &run_path(id, "/actions")?, Some(body))?
            .run)
    }

    pub fn connections(&self) -> Result<Connections, Error> {
        self.call("GET", "/api/connections", None)
    }

    pub fn select(&self, selection: Selection) -> Result<Connections, Error> {
        self.post("/api/connections/select", &selection)
    }

    /// The key is sent once and not kept.
    pub fn save_key(&self, provider: ProviderId, key: &str) -> Result<Connections, Error> {
        let result = self.post(
            "/api/connections/keys",
            &serde_json::json!({ "provider": provider, "key": key }),
        );
        // Should the service ever quote it back, it stops here.
        result.map_err(|error| match error {
            Error::Refused(m) => Error::Refused(without(m, key)),
            Error::Status(code, m) => Error::Status(code, without(m, key)),
            Error::Protocol(_) => Error::Protocol("bad reply to saving a key".into()),
            other => other,
        })
    }

    pub fn delete_key(&self, provider: ProviderId) -> Result<Connections, Error> {
        self.post(
            "/api/connections/keys/delete",
            &serde_json::json!({ "provider": provider }),
        )
    }

    /// Returns at once; `Change::Connections` says when it has ended.
    pub fn install(&self, tool: ToolId) -> Result<Connections, Error> {
        self.post(
            "/api/connections/install",
            &serde_json::json!({ "tool": tool }),
        )
    }

    pub fn sign_in(&self, tool: ToolId) -> Result<Connections, Error> {
        self.post(
            "/api/connections/sign-in",
            &serde_json::json!({ "tool": tool }),
        )
    }

    pub fn paperclip(&self) -> Result<PaperclipStatus, Error> {
        self.call("GET", "/api/paperclip", None)
    }

    /// Returns at once; `Change::Paperclip` says when the state has moved on.
    pub fn paperclip_on(&self) -> Result<PaperclipStatus, Error> {
        self.post("/api/paperclip/on", &serde_json::json!({}))
    }

    pub fn paperclip_off(&self) -> Result<PaperclipStatus, Error> {
        self.post("/api/paperclip/off", &serde_json::json!({}))
    }

    /// Returns at once, as `paperclip_on` does.
    pub fn paperclip_install(&self) -> Result<PaperclipStatus, Error> {
        self.post("/api/paperclip/install", &serde_json::json!({}))
    }

    pub fn paperclip_cancel_install(&self) -> Result<PaperclipStatus, Error> {
        self.post("/api/paperclip/install/cancel", &serde_json::json!({}))
    }

    /// Deletes the program, never Paperclip's data.
    pub fn paperclip_remove(&self) -> Result<PaperclipStatus, Error> {
        self.post("/api/paperclip/remove", &serde_json::json!({}))
    }

    /// What changes. Ends when the connection does; call again to reconnect,
    /// then read the state again, because changes in between are not repeated.
    pub fn events(&self) -> Result<Events, Error> {
        let mut reader = self.send("GET", "/api/events", None)?;
        reader.get_mut().deadline = None;
        match &mut reader.get_mut().stream {
            Stream::Socket(stream) => stream.set_read_timeout(None).map_err(io)?,
            Stream::Relay(relay) => relay.timer = None,
        }
        Ok(Events {
            reader: Some(reader),
        })
    }

    fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl serde::Serialize,
    ) -> Result<T, Error> {
        let body = serde_json::to_string(body).map_err(|e| Error::Protocol(e.to_string()))?;
        self.call("POST", path, Some(body))
    }

    fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<T, Error> {
        let mut reply = Vec::new();
        self.send(method, path, body)?
            .take(MAX_REPLY)
            .read_to_end(&mut reply)
            .map_err(io)?;
        serde_json::from_slice(&reply).map_err(|e| Error::Protocol(self.clean(e.to_string())))
    }

    /// Sends a request and reads up to the body. An error status becomes an `Error`.
    fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<BufReader<Timed>, Error> {
        let deadline = Instant::now() + self.timeout;
        let (mut stream, host) = match &self.way {
            Way::Port(addr) => {
                let stream = TcpStream::connect_timeout(addr, self.timeout).map_err(io)?;
                stream.set_write_timeout(Some(self.timeout)).map_err(io)?;
                (Stream::Socket(stream), addr.to_string())
            }
            Way::Relay(relay) => {
                // Refused here and not on a screen: a build handed out cannot ask for a run at all.
                if method == "POST" && path.starts_with("/api/runs") && !cfg!(feature = "test-runs")
                {
                    return Err(Error::Refused(RUNS_NOT_YET.into()));
                }
                let relay = Relay::start(relay(), self.timeout).map_err(io)?;
                (Stream::Relay(relay), "localhost".to_string())
            }
        };
        let mut request = format!(
            "{method} {path} HTTP/1.0\r\nHost: {host}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n",
            self.token
        );
        if let Some(body) = &body {
            request += &format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                body.len()
            );
        }
        request += "\r\n";
        request += body.as_deref().unwrap_or("");
        match &mut stream {
            Stream::Socket(stream) => stream.write_all(request.as_bytes()),
            Stream::Relay(relay) => relay.stdin.write_all(request.as_bytes()),
        }
        .map_err(io)?;

        let mut reader = BufReader::new(Timed {
            stream,
            deadline: Some(deadline),
        });
        let status = line(&mut reader)?;
        let code: u16 = status
            .split(' ')
            .nth(1)
            .and_then(|code| code.parse().ok())
            .ok_or_else(|| Error::Protocol("not an HTTP reply".into()))?;
        loop {
            let header = line(&mut reader)?.to_ascii_lowercase();
            if header.is_empty() {
                break;
            }
            if header.starts_with("transfer-encoding:") {
                return Err(Error::Protocol(
                    "chunked reply to an HTTP/1.0 request".into(),
                ));
            }
        }
        if (200..300).contains(&code) {
            return Ok(reader);
        }
        if code == 401 {
            return Err(Error::Unauthorized);
        }
        #[derive(Deserialize)]
        struct Reply {
            error: String,
        }
        let mut reply = Vec::new();
        reader.take(MAX_LINE).read_to_end(&mut reply).map_err(io)?;
        let message = serde_json::from_slice::<Reply>(&reply)
            .map(|r| self.clean(r.error))
            .unwrap_or_default();
        Err(if code == 400 || code == 409 {
            Error::Refused(message)
        } else {
            Error::Status(code, message)
        })
    }

    /// Whatever the service says, our token is not repeated.
    fn clean(&self, text: String) -> String {
        text.replace(&*self.token, "[token]")
    }
}

#[derive(Deserialize)]
struct RunReply {
    run: Run,
}

fn without(text: String, secret: &str) -> String {
    if secret.is_empty() {
        text
    } else {
        text.replace(secret, "[key]")
    }
}

/// Ids go into the request line, so only plain characters are let through.
fn run_path(id: &str, rest: &str) -> Result<String, Error> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Error::Status(404, "Unknown run".into()));
    }
    Ok(format!("/api/runs/{id}{rest}"))
}

fn line(reader: &mut BufReader<Timed>) -> Result<String, Error> {
    let mut line = String::new();
    reader.take(MAX_LINE).read_line(&mut line).map_err(io)?;
    if !line.ends_with('\n') {
        return Err(Error::Io("the connection ended early".into()));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// This run changed.
    Run(String),
    /// The selection changed or an install ended.
    Connections,
    /// Paperclip's status changed.
    Paperclip,
}

pub struct Events {
    reader: Option<BufReader<Timed>>,
}

impl Iterator for Events {
    type Item = Change;

    fn next(&mut self) -> Option<Change> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Data {
            run_id: Option<String>,
            connections: Option<bool>,
            paperclip: Option<bool>,
        }
        loop {
            let Ok(line) = line(self.reader.as_mut()?) else {
                self.reader = None;
                return None;
            };
            // Comments, other fields and messages about other things are skipped.
            let data = line
                .strip_prefix("data:")
                .and_then(|d| serde_json::from_str::<Data>(d.trim_start()).ok());
            match data {
                Some(Data {
                    run_id: Some(id), ..
                }) => return Some(Change::Run(id)),
                Some(Data {
                    connections: Some(true),
                    ..
                }) => return Some(Change::Connections),
                Some(Data {
                    paperclip: Some(true),
                    ..
                }) => return Some(Change::Paperclip),
                _ => {}
            }
        }
    }
}
