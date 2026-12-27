//! Running a program with a time limit, and keeping only so much of what it says.

use std::fs::File;
use std::io::{Read, Write};
use std::process::{ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// What is kept of each of a program's two outputs.
const KEPT: u64 = 4 << 20;

pub enum Input {
    None,
    Bytes(Vec<u8>),
    File(File),
    Pipe(ChildStdout),
}

pub struct Done {
    pub code: Option<i32>,
    pub out: Vec<u8>,
    pub err: Vec<u8>,
}

impl Done {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
    /// What it said, as text. NUL characters are left out: some of Windows' programs write two bytes a letter.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.out).replace('\0', "")
    }
    /// Both outputs, the last lines of them, for an error.
    pub fn said(&self) -> String {
        let all =
            format!("{}\n{}", self.text(), String::from_utf8_lossy(&self.err)).replace('\0', "");
        let lines: Vec<&str> = all
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        lines[lines.len().saturating_sub(6)..].join(" / ")
    }
}

/// A command that opens no console window.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    command
}

pub fn run(command: &mut Command, input: Input, limit: Duration) -> Result<Done, String> {
    let mut kept = Vec::new();
    let done = stream(command, input, &mut kept, KEPT, limit)?;
    Ok(Done { out: kept, ..done })
}

/// Like `run`, with standard output written to `to`. More than `most` bytes of it ends the program.
pub fn stream(
    command: &mut Command,
    input: Input,
    to: &mut (impl Write + Send),
    most: u64,
    limit: Duration,
) -> Result<Done, String> {
    let name = command.get_program().to_string_lossy().into_owned();
    let failed = |e: std::io::Error| format!("cannot run {name}: {e}");
    let (stdin, bytes) = match input {
        Input::None => (Stdio::null(), None),
        Input::Bytes(bytes) => (Stdio::piped(), Some(bytes)),
        Input::File(file) => (file.into(), None),
        Input::Pipe(pipe) => (pipe.into(), None),
    };
    command
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(failed)?;
    // The command keeps its own end of a pipe it was given; without this the writer never learns that nobody reads.
    command.stdin(Stdio::null());
    if let (Some(mut pipe), Some(bytes)) = (child.stdin.take(), bytes) {
        thread::spawn(move || pipe.write_all(&bytes));
    }
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let over = AtomicBool::new(false);
    let (code, err) = thread::scope(|scope| {
        let errors = scope.spawn(move || {
            let mut kept = Vec::new();
            let mut stderr = stderr;
            let _ = (&mut stderr).take(KEPT).read_to_end(&mut kept);
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            kept
        });
        scope.spawn(|| {
            let copied = std::io::copy(&mut (&mut stdout).take(most + 1), to);
            if !matches!(copied, Ok(n) if n <= most) {
                over.store(true, Ordering::SeqCst);
            }
            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
        });
        let deadline = Instant::now() + limit;
        let code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status.code()),
                Ok(None) if Instant::now() < deadline && !over.load(Ordering::SeqCst) => {
                    thread::sleep(Duration::from_millis(20));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!("{name} did not finish in time"));
                }
            }
        };
        (code, errors.join().unwrap_or_default())
    });
    if over.load(Ordering::SeqCst) {
        return Err(format!(
            "{name} gave more than {most} bytes, or they could not be written"
        ));
    }
    Ok(Done {
        code: code?,
        out: Vec::new(),
        err,
    })
}
