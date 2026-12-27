//! Running a program with a time limit, and keeping only so much of what it says.

use std::fs::File;
use std::io::{Read, Write};
use std::process::{ChildStdout, Command, Stdio};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::thread;
use std::time::{Duration, Instant};

/// How long after a program has ended its output is still read, when nothing more comes.
const AFTER: Duration = Duration::from_secs(3);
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
    to: &mut impl Write,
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
    // Read on threads of their own, which are never waited for: a program that our program started may
    // hold the pipes open long after it is gone.
    let (send, pieces) = sync_channel(16);
    reader(
        child.stdout.take().expect("stdout is piped"),
        true,
        send.clone(),
    );
    reader(child.stderr.take().expect("stderr is piped"), false, send);
    let deadline = Instant::now() + limit;
    let (mut err, mut written, mut over) = (Vec::new(), 0, false);
    let mut code = None;
    let mut heard = Instant::now();
    loop {
        let closed = match pieces.recv_timeout(Duration::from_millis(20)) {
            Ok((out, bytes)) => {
                heard = Instant::now();
                if !out {
                    let room = (KEPT as usize).saturating_sub(err.len());
                    err.extend_from_slice(&bytes[..bytes.len().min(room)]);
                } else if !over {
                    written += bytes.len() as u64;
                    over = written > most || to.write_all(&bytes).is_err();
                }
                false
            }
            Err(RecvTimeoutError::Timeout) => false,
            Err(RecvTimeoutError::Disconnected) => true,
        };
        if code.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    code = Some(Ok(status.code()));
                    heard = Instant::now();
                }
                Ok(None) if Instant::now() < deadline && !over => {
                    if closed {
                        thread::sleep(Duration::from_millis(20));
                    }
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    code = Some(Err(format!("{name} did not finish in time")));
                    heard = Instant::now();
                }
            }
        } else if closed || heard.elapsed() > AFTER || Instant::now() > deadline + AFTER {
            break;
        }
    }
    if over {
        return Err(format!(
            "{name} gave more than {most} bytes, or they could not be written"
        ));
    }
    Ok(Done {
        code: code.expect("the loop ends only with it")?,
        out: Vec::new(),
        err,
    })
}

fn reader(mut from: impl Read + Send + 'static, out: bool, send: SyncSender<(bool, Vec<u8>)>) {
    thread::spawn(move || {
        let mut block = vec![0; 1 << 16];
        while let Ok(n @ 1..) = from.read(&mut block) {
            if send.send((out, block[..n].to_vec())).is_err() {
                break;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_left_holding_the_pipes_is_not_waited_for() {
        let mut shell = if cfg!(windows) {
            let mut cmd = command("cmd");
            cmd.args(["/c", "echo said& start /b ping -n 60 127.0.0.1"]);
            cmd
        } else {
            let mut sh = command("sh");
            sh.args(["-c", "echo said; sleep 60 &"]);
            sh
        };
        let started = Instant::now();
        let done = run(&mut shell, Input::None, Duration::from_secs(30)).unwrap();
        assert!(
            done.ok() && done.text().starts_with("said"),
            "{}",
            done.said()
        );
        assert!(started.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn more_than_is_kept_ends_the_program() {
        let mut shell = command(if cfg!(windows) { "cmd" } else { "sh" });
        shell.args([
            if cfg!(windows) { "/c" } else { "-c" },
            "echo much too much",
        ]);
        assert!(
            stream(
                &mut shell,
                Input::None,
                &mut Vec::new(),
                4,
                Duration::from_secs(30)
            )
            .is_err()
        );
    }
}
