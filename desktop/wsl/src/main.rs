//! `hyperfactory-wsl`: what the Windows app will do, from a command line. Beta.

use std::io::BufRead;
use std::path::Path;
use std::process::ExitCode;
use std::time::Instant;

use factory_client::{Action, Auth, Change, Run, RunState, Selection, ToolId};
use hyperfactory_wsl::{BOUNDARY, Places, Setup};

const NOTICE: &str =
    "Hyperfactory for Windows, beta: never tried on an ordinary Windows 11 computer.";
const NO_RUNS: &str = "Runs are not available yet.";
const USAGE: &str = "hyperfactory-wsl setup [--agree] [--delete-runs] | demo <project folder> [branch [check ...]] | stop | remove";

/// 3: the person has to agree first (to changes of Windows, or to deleting runs); 4: the computer has to be restarted;
/// 5: a new system waits until the runs in the old one are finished.
fn main() -> ExitCode {
    println!("{NOTICE}");
    if !cfg!(feature = "test-runs") {
        println!("{NO_RUNS}");
    }
    if !cfg!(windows) {
        eprintln!("This program is for Windows.");
        return ExitCode::FAILURE;
    }
    match act(std::env::args().skip(1).collect()) {
        Ok(code) => code.into(),
        Err(why) => {
            eprintln!("{why}");
            ExitCode::FAILURE
        }
    }
}

fn act(arguments: Vec<String>) -> Result<u8, String> {
    let places = Places::standard()?;
    let words: Vec<&str> = arguments.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["setup", rest @ ..] => {
            if rest
                .iter()
                .any(|w| !["--agree", "--delete-runs"].contains(w))
            {
                return Err(USAGE.into());
            }
            println!("{BOUNDARY}");
            let started = Instant::now();
            let say = |line: &str| println!("{line}");
            match places.setup(
                rest.contains(&"--agree"),
                rest.contains(&"--delete-runs"),
                &say,
            )? {
                Setup::Ready => println!("Set up in {} s.", started.elapsed().as_secs()),
                Setup::NeedsAgreement(why) => {
                    println!("{why}\nNothing was changed. To agree: setup --agree");
                    return Ok(3);
                }
                Setup::RunsInTheWay(why) => {
                    println!("{why}\nTo agree: setup --delete-runs");
                    return Ok(3);
                }
                Setup::RunsUnfinished(why) => {
                    println!("{why}");
                    return Ok(5);
                }
                Setup::NeedsRestart(why) => {
                    println!("{why}");
                    return Ok(4);
                }
            }
        }
        ["demo", folder] => demo(&places, Path::new(folder), "main", &[])?,
        ["demo", folder, branch, checks @ ..] => demo(&places, Path::new(folder), branch, checks)?,
        ["stop"] => places.stop()?,
        ["remove"] => {
            places.remove()?;
            println!("Removed our Linux system and our files. WSL stays installed.");
        }
        _ => return Err(USAGE.into()),
    }
    Ok(0)
}

/// A whole run with the demo tool. Each check is a command, its words separated by spaces.
fn demo(places: &Places, folder: &Path, branch: &str, checks: &[&str]) -> Result<(), String> {
    let mut checks: Vec<Vec<String>> = checks
        .iter()
        .map(|check| check.split_whitespace().map(str::to_string).collect())
        .collect();
    if checks.is_empty() {
        checks.push(vec!["node".into(), "--test".into()]);
    }
    let started = Instant::now();
    let step = |what: &str| println!("[{:>6} ms] {what}", started.elapsed().as_millis());
    let (project, base) = places.send(folder, branch, &checks)?;
    step("the project is in");
    let running = places.start(&project)?;
    step("the service is ready");
    let client = running.service.client();
    let said = |e: factory_client::Error| match running.exited() {
        Some(why) => why,
        None => e.to_string(),
    };
    client
        .select(Selection {
            tool: ToolId::Demo,
            auth: Auth::None,
            provider: None,
            model: None,
        })
        .map_err(said)?;
    // Listened before anything is asked, so that no change is missed.
    let mut events = client.events().map_err(said)?;
    let run = client
        .create("Demo run", "A demo request from Hyperfactory on Windows.")
        .map_err(said)?;
    step("the run is asked for");
    let mut wait = |wanted: RunState| -> Result<Run, String> {
        loop {
            let detail = client.run(&run.id).map_err(said)?;
            if detail.run.state == wanted {
                return Ok(detail.run);
            }
            if matches!(
                detail.run.state,
                RunState::NeedsAttention | RunState::Cancelled
            ) {
                return Err(detail
                    .run
                    .reason
                    .unwrap_or_else(|| "the run stopped".into()));
            }
            loop {
                match events.next() {
                    Some(Change::Run(id)) if id == run.id => break,
                    Some(_) => {}
                    None => {
                        return Err(running
                            .exited()
                            .unwrap_or_else(|| "the service stopped answering".into()));
                    }
                }
            }
        }
    };
    let waiting = wait(RunState::AwaitingApproval)?;
    step("the run is waiting for approval");
    // The one commit id shown to the person, approved and brought out. It is not asked for again.
    let shown = waiting.head_sha.ok_or("the run has no commit")?;
    println!("{}", client.diff(&run.id).map_err(said)?);
    println!("Commit {shown}. Type yes to approve it.");
    let mut answer = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut answer)
        .map_err(|e| e.to_string())?;
    if answer.trim() != "yes" {
        return Err("Not approved. Nothing was changed in your project.".into());
    }
    client
        .act(&run.id, Action::Approve { sha: shown.clone() })
        .map_err(said)?;
    wait(RunState::Done)?;
    step("approved");
    let made = places.bring(&project, folder, &run.id, &base, &shown)?;
    step(&format!("the branch {made} is in your project, at {shown}"));
    drop(events);
    drop(running);
    places.stop()?;
    step("stopped");
    Ok(())
}
