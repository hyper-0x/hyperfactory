//! Hyperfactory on Windows (beta): the unchanged Linux service in a private WSL 2 system of ours,
//! without Windows drives and Windows programs. See app/SPEC.md, "Windows".
//! Never tried on an ordinary Windows 11 computer.

pub mod project;
mod run;
mod windows;

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use factory_client::{Error, Service};

use run::{Done, Input, command, run, stream};
use windows::Platform;
pub use windows::{PLATFORM_NEEDED, RESTART_NEEDED};

const NAME: &str = "hyperfactory";
/// Said where the person sets up.
pub const BOUNDARY: &str = "Checks run your project's code in Hyperfactory's own sandbox. WSL itself is not a security barrier.";
/// Debian 13's official image, as Microsoft's list of systems names it, and Node, with their SHA-256.
/// Both are files beside the program.
const DEBIAN: &str = if cfg!(target_arch = "aarch64") {
    "09120df4fadc36fb2a0f7298e197785e6f599f12aaf95d43cba07a8ac7fb316b"
} else {
    "5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f"
};
const NODE: &str = if cfg!(target_arch = "aarch64") {
    "974e6f0332fb26179b34d49c57f35339e089a89faf8b82a81e44c0e1164b7923"
} else {
    "e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb"
};
const SOCKET: &str = "/home/factory/run/service.sock";
const QUICK: Duration = Duration::from_secs(120);
const LONG: Duration = Duration::from_secs(900);
const START: Duration = Duration::from_secs(90);
/// Free disk space needed to set up and to start, and what is left when we stop a running system.
const SETUP_NEEDS: u64 = 5 << 30;
const START_NEEDS: u64 = 3 << 30;
const STOP_BELOW: u64 = 2 << 30;

/// Said wherever the person is asked to free space.
macro_rules! does_not_shrink {
    () => {
        " Hyperfactory's own Linux disk does not get smaller by itself when files in it are deleted; removing Hyperfactory's Linux system gives that space back, and its runs are deleted with it."
    };
}
pub const DISK_FULL: &str = concat!(
    "The disk is almost full, so Hyperfactory stopped its Linux system before it could be damaged. Free some space, then start again.",
    does_not_shrink!()
);

/// The service while it runs, with the watch over the disk beside it.
pub struct Running {
    pub service: Service,
    watch: Child,
    /// The watch has said that it stops our system.
    full: Arc<AtomicBool>,
}

impl Running {
    /// Why the service is gone, or None while it runs.
    pub fn exited(&self) -> Option<String> {
        if self.full.load(Ordering::SeqCst) {
            Some(DISK_FULL.into())
        } else {
            self.service.exited()
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.watch.kill();
        let _ = self.watch.wait();
    }
}

pub const NO_VIRTUALIZATION: &str = "Virtualization is off on this computer, so Linux cannot run inside Windows. Turn it on in the computer's firmware (BIOS or UEFI) settings, then start this again.";

/// Where our things are.
pub struct Places {
    /// Ours alone: the system's disk and the note of which system is ours.
    pub data: PathBuf,
    /// The files beside the program: `debian.wsl`, `node.tar.xz` and `service/` (src and package.json).
    pub files: PathBuf,
}

pub enum Setup {
    Ready,
    /// Nothing was changed: the person has to see these changes to Windows and agree to them.
    NeedsAgreement(String),
    /// Our system holds runs and can only be made again, which deletes them: ask first.
    RunsInTheWay(&'static str),
    NeedsRestart(&'static str),
}

pub const RUNS_IN_THE_WAY: &str = "Hyperfactory's Linux system is damaged and has to be made again. It holds your runs, and making it again deletes them; your projects on Windows stay as they are. Nothing was deleted.";

/// What set-up finds out about Windows before it changes anything, and the two changes it can make.
trait Host {
    /// Whether Microsoft's installer has to be run. An error: a WSL is there that we do not touch.
    fn wsl_missing(&self) -> Result<bool, String>;
    fn platform(&self) -> Result<Platform, String>;
    fn virtualization_off(&self) -> Result<bool, String>;
    /// Free bytes where our system will be.
    fn free(&self) -> Result<u64, String>;
    fn install_wsl(&self) -> Result<(), String>;
    fn turn_platform_on(&self) -> Result<(), String>;
}

/// Looks at everything, then asks once for all of it, then changes it. `room`: a system has still to
/// be made. None: Windows is ready.
fn prepare(host: &dyn Host, room: bool, agreed: bool) -> Result<Option<Setup>, String> {
    let missing = host.wsl_missing()?;
    let platform = host.platform()?;
    if platform != Platform::Restart && host.virtualization_off()? {
        return Err(format!("{NO_VIRTUALIZATION} Nothing was changed."));
    }
    if room && host.free()? < SETUP_NEEDS {
        return Err(format!(
            "Setting up needs {} GB of free disk space. Free some space, then try again. Nothing was changed.",
            SETUP_NEEDS >> 30
        ));
    }
    let off = platform == Platform::Off;
    if (missing || off) && !agreed {
        let mut changes = vec![];
        if missing {
            changes.push(windows::WSL_NEEDED);
        }
        if off {
            changes.push(PLATFORM_NEEDED);
        }
        return Ok(Some(Setup::NeedsAgreement(format!(
            "Hyperfactory needs these changes to Windows:\n- {}",
            changes.join("\n- ")
        ))));
    }
    if missing {
        host.install_wsl()?;
    }
    if off {
        host.turn_platform_on().map_err(|why| {
            if missing {
                format!("Microsoft's WSL was installed and stays. {why}")
            } else {
                why
            }
        })?;
    }
    Ok((platform != Platform::Ready).then_some(Setup::NeedsRestart(RESTART_NEEDED)))
}

struct ThisComputer<'a> {
    data: &'a Path,
    /// Linux systems of the person are registered.
    others: bool,
    say: &'a dyn Fn(&str),
}

impl Host for ThisComputer<'_> {
    fn wsl_missing(&self) -> Result<bool, String> {
        windows::wsl_missing(self.others, self.say)
    }
    fn platform(&self) -> Result<Platform, String> {
        windows::platform()
    }
    fn virtualization_off(&self) -> Result<bool, String> {
        windows::virtualization_off()
    }
    fn free(&self) -> Result<u64, String> {
        windows::free(self.data)
    }
    fn install_wsl(&self) -> Result<(), String> {
        fs::create_dir_all(self.data)
            .map_err(|e| format!("cannot make {}: {e}", self.data.display()))?;
        windows::install_wsl(self.data, self.say)
    }
    fn turn_platform_on(&self) -> Result<(), String> {
        windows::turn_platform_on()
    }
}

/// A registered Linux system.
#[derive(Debug)]
struct System {
    id: String,
    name: String,
    base: String,
}

#[derive(Debug, PartialEq)]
enum Owner {
    Nobody,
    Ours,
    /// A system of our name that we did not make.
    Foreign,
    /// A system of this other name keeps its disk in our folder, so that clearing it would take its disk.
    InOurFolder(String),
}

/// A path as Windows writes it elsewhere: canonical names start with `\\?\`.
fn plain_path(path: &str) -> String {
    match path.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => path.strip_prefix(r"\\?\").unwrap_or(path).into(),
    }
}

/// A system is ours only if it has our name, its disk is in `data\disk`, and it is the one we wrote down
/// or we were in the middle of making one. Any other system in our folder stops us.
fn judge(systems: &[System], data: &str, note: &str) -> Owner {
    let plain = |path: &str| plain_path(path).trim_end_matches('\\').to_lowercase();
    let data = plain(data);
    let disk = format!(r"{data}\disk");
    let mut ours = Owner::Nobody;
    for system in systems {
        let base = plain(&system.base);
        if system.name.eq_ignore_ascii_case(NAME) {
            if base != disk || (note != system.id && note != "making") {
                return Owner::Foreign;
            }
            ours = Owner::Ours;
        } else if base == data || base.starts_with(&format!(r"{data}\")) {
            return Owner::InOurFolder(system.name.clone());
        }
    }
    ours
}

/// The registry entries of the person's Linux systems, read only.
fn systems() -> Result<Vec<System>, String> {
    let text = windows::powershell(
        "$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'; if (Test-Path $key) { \
         Get-ChildItem $key | ForEach-Object { $v = Get-ItemProperty $_.PSPath; \
         if ($v.DistributionName) { \"$($_.PSChildName)`t$($v.DistributionName)`t$($v.BasePath)\" } } }",
        &[],
        QUICK,
    )?;
    Ok(text
        .lines()
        .filter_map(|line| {
            let mut parts = line.trim_end().split('\t');
            Some(System {
                id: parts.next()?.into(),
                name: parts.next()?.into(),
                base: canonical(parts.next()?),
            })
        })
        .collect())
}

/// The one name of a folder that is there, however it was written.
fn canonical(path: &str) -> String {
    fs::canonicalize(path).map_or_else(|_| path.into(), |p| p.to_string_lossy().into_owned())
}

/// A file of ours that is gone again when this is, however the work ends.
struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// wsl.exe, with nothing of the Windows environment handed into Linux.
fn wsl(arguments: &[&str]) -> Command {
    let mut wsl = command(windows::wsl_program());
    wsl.args(arguments)
        .env("WSL_UTF8", "1")
        .env_remove("WSLENV");
    wsl
}

/// A program in our system, and in no other.
fn inside(user: &str, program: &[&str]) -> Command {
    let mut command = wsl(&["-d", NAME, "-u", user, "--cd", "/", "--exec"]);
    command.args(program);
    command
}

fn does(user: &str, program: &[&str], input: Input, what: &str) -> Result<Done, String> {
    let done = run(&mut inside(user, program), input, LONG)?;
    if done.ok() {
        Ok(done)
    } else {
        Err(format!("{what} did not work: {}", done.said()))
    }
}

/// Writes a file of ours in our system.
fn put(user: &str, path: &str, content: &[u8]) -> Result<(), String> {
    does(
        user,
        &["tee", path],
        Input::Bytes(content.to_vec()),
        "writing a file in Linux",
    )
    .map(drop)
}

fn virtualization_off(said: &str) -> bool {
    ["HCS_E_HYPERV_NOT_INSTALLED", "0x80370102"]
        .iter()
        .any(|code| said.contains(code))
}

impl Places {
    /// `%LOCALAPPDATA%\Hyperfactory\linux`, and `files` beside the program.
    pub fn standard() -> Result<Places, String> {
        let local = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is not set")?;
        let program = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(Places {
            data: PathBuf::from(local).join("Hyperfactory").join("linux"),
            files: program
                .parent()
                .ok_or("the program has no folder")?
                .join("files"),
        })
    }

    fn disk(&self) -> PathBuf {
        self.data.join("disk")
    }

    fn note(&self) -> PathBuf {
        self.data.join("system.txt")
    }

    fn owner(&self, systems: &[System]) -> Owner {
        let note = fs::read_to_string(self.note()).unwrap_or_default();
        judge(
            systems,
            &canonical(&self.data.to_string_lossy()),
            note.trim(),
        )
    }

    /// Stops unless every system of our name or in our folder is the one we made.
    fn ours(&self) -> Result<bool, String> {
        match self.owner(&systems()?) {
            Owner::Ours => Ok(true),
            Owner::Nobody => Ok(false),
            Owner::Foreign => Err(format!(
                "A Linux system called \"{NAME}\" exists on this computer and was not made by Hyperfactory. Nothing was touched. To use Hyperfactory, remove that system yourself; \"wsl --export\" keeps a copy of it first."
            )),
            Owner::InOurFolder(name) => Err(format!(
                "The Linux system \"{name}\" keeps its disk in Hyperfactory's folder, {}, and is not one Hyperfactory can tell as its own. Nothing was touched. To use Hyperfactory, move that system yourself: \"wsl --export\" it, \"wsl --unregister\" it, and import it somewhere else.",
                self.data.display()
            )),
        }
    }

    fn room(&self, needed: u64) -> Result<(), String> {
        if windows::free(&self.data)? >= needed {
            return Ok(());
        }
        Err(format!(
            "Less than {} MB of the disk with {} is free. Free some space, then try again.{}",
            needed >> 20,
            self.data.display(),
            does_not_shrink!()
        ))
    }

    /// Everything up to a system that is ready. `agreed`: the person agreed to the changes to Windows.
    /// `delete_runs`: and to deleting the runs of a system that has to be made again.
    pub fn setup(
        &self,
        agreed: bool,
        delete_runs: bool,
        say: &dyn Fn(&str),
    ) -> Result<Setup, String> {
        let others = systems()?;
        let owner = self.owner(&others);
        if !matches!(owner, Owner::Ours | Owner::Nobody) {
            self.ours()?;
        }
        let host = ThisComputer {
            data: &self.data,
            others: others.iter().any(|s| !s.name.eq_ignore_ascii_case(NAME)),
            say,
        };
        if let Some(stop) = prepare(&host, owner == Owner::Nobody, agreed)? {
            return Ok(stop);
        }
        fs::create_dir_all(&self.data)
            .map_err(|e| format!("cannot make {}: {e}", self.data.display()))?;
        let registered = self.ours()?;
        if registered && running()? {
            say(
                "Hyperfactory's Linux system is running. It is stopped for this, and so is any run in it.",
            );
        }
        // Kept when it is whole; an app that is newer only brings its service along.
        match if registered && !self.half_made() {
            self.holds()?
        } else {
            Holds::Unfinished
        } {
            Holds::Whole => self.service_files()?,
            Holds::Runs if !delete_runs => return Ok(Setup::RunsInTheWay(RUNS_IN_THE_WAY)),
            Holds::Runs | Holds::Unfinished => self.make(say)?,
        }
        run(&mut wsl(&["--terminate", NAME]), Input::None, QUICK)?;
        Ok(Setup::Ready)
    }

    /// The note says so from before the import until the last file of set-up is in.
    fn half_made(&self) -> bool {
        fs::read_to_string(self.note()).is_ok_and(|note| note.trim() == "making")
    }

    /// What our registered system holds. Nothing is deleted on an exit code: it has to say it.
    fn holds(&self) -> Result<Holds, String> {
        let script = "if [ -f /opt/hyperfactory/ready ]; then echo whole; \
                      elif [ -n \"$(ls -A /home/factory/projects 2>/dev/null)\" ]; then echo runs; \
                      else echo unfinished; fi";
        let ask = || {
            run(
                &mut inside("factory", &["sh", "-c", script]),
                Input::None,
                QUICK,
            )
        };
        let mut done = ask()?;
        if !done.ok() {
            done = ask()?;
        }
        match (done.ok(), done.text().trim()) {
            (true, "whole") => Ok(Holds::Whole),
            (true, "runs") => Ok(Holds::Runs),
            (true, "unfinished") => Ok(Holds::Unfinished),
            _ => Err(format!(
                "{} Nothing was deleted.",
                start_failure(&done.said())
            )),
        }
    }

    fn make(&self, say: &dyn Fn(&str)) -> Result<(), String> {
        let image = windows::pinned(&self.files.join("debian.wsl"), DEBIAN)?;
        let node = windows::pinned(&self.files.join("node.tar.xz"), NODE)?;
        say("Making our private Linux system.");
        let disk = self.disk();
        let mut tries = 0;
        loop {
            self.unregister()?;
            if disk.exists() {
                fs::remove_dir_all(&disk)
                    .map_err(|e| format!("cannot clear {}: {e}", disk.display()))?;
            }
            fs::write(self.note(), "making").map_err(|e| e.to_string())?;
            let mut import = wsl(&["--import", NAME]);
            import.arg(&disk).arg(&image.path).args(["--version", "2"]);
            let done = run(&mut import, Input::None, LONG)?;
            if done.ok() {
                break;
            }
            tries += 1;
            // One failed first start in fifteen was seen in trials: once more, then say it.
            if tries == 2 {
                let said = done.said();
                self.unregister()?;
                return Err(if virtualization_off(&said) {
                    NO_VIRTUALIZATION.into()
                } else {
                    format!(
                        "Linux inside Windows did not start. Restart the computer and try again. If that does not help, remove Hyperfactory's Linux system and set it up again; your projects on Windows stay as they are. ({said})"
                    )
                });
            }
        }
        let system = systems()?
            .into_iter()
            .find(|s| s.name.eq_ignore_ascii_case(NAME))
            .ok_or("WSL does not list the system it just made")?;
        // First of all: no Windows drives, no Windows programs, no graphics share. From the next start.
        put(
            "root",
            "/etc/wsl.conf",
            include_bytes!("../inside/wsl.conf"),
        )?;
        run(&mut wsl(&["--terminate", NAME]), Input::None, QUICK)?;
        say("Adding the programs checks need, from Debian (needs the internet).");
        let script = include_str!("../inside/provision.sh");
        does(
            "root",
            &["bash", "-s"],
            Input::Bytes(script.as_bytes().to_vec()),
            "installing Debian's packages",
        )?;
        let node_file = node.file.try_clone().map_err(|e| e.to_string())?;
        does(
            "root",
            &[
                "tar",
                "-xJf",
                "-",
                "-C",
                "/usr/local",
                "--strip-components=1",
            ],
            Input::File(node_file),
            "installing Node",
        )?;
        // A harmless Windows program, for the service to see at each start that it cannot run it.
        let probe = fs::read(windows::system32("hostname.exe")).map_err(|e| e.to_string())?;
        put("root", "/opt/hyperfactory/windows-probe.exe", &probe)?;
        does(
            "root",
            &["chmod", "755", "/opt/hyperfactory/windows-probe.exe"],
            Input::None,
            "set-up",
        )?;
        self.service_files()?;
        put("root", "/opt/hyperfactory/ready", b"ready\n")?;
        fs::write(self.note(), &system.id).map_err(|e| e.to_string())
    }

    fn service_files(&self) -> Result<(), String> {
        let temporary = Temporary(self.data.join("service.tar"));
        let packed = &temporary.0;
        let mut tar = command(windows::system32("tar.exe"));
        tar.arg("-cf")
            .arg(packed)
            .arg("-C")
            .arg(self.files.join("service"))
            .args(["src", "package.json"]);
        let done = run(&mut tar, Input::None, QUICK)?;
        if !done.ok() {
            return Err(format!("cannot pack the service: {}", done.said()));
        }
        let service = "/opt/hyperfactory/service";
        does("root", &["rm", "-rf", service], Input::None, "set-up")?;
        does("root", &["mkdir", "-p", service], Input::None, "set-up")?;
        let file = fs::File::open(packed).map_err(|e| e.to_string())?;
        does(
            "root",
            &["tar", "--no-same-owner", "-xf", "-", "-C", service],
            Input::File(file),
            "copying the service in",
        )?;
        put(
            "root",
            "/opt/hyperfactory/relay.js",
            include_bytes!("../inside/relay.js"),
        )
    }

    /// Takes our system out of WSL, if it is there and ours.
    fn unregister(&self) -> Result<(), String> {
        let mut said = String::new();
        // After a stop in the middle of an import WSL takes a moment before it can remove what is half there.
        for _ in 0..12 {
            if !self.ours()? {
                return Ok(());
            }
            let done = run(&mut wsl(&["--unregister", NAME]), Input::None, LONG)?;
            if done.ok() {
                return Ok(());
            }
            said = done.said();
            std::thread::sleep(Duration::from_secs(5));
        }
        Err(format!(
            "our Linux system could not be removed. Restart the computer and try again. ({said})"
        ))
    }

    /// Removes our system and our folder, and nothing else. WSL stays.
    pub fn remove(&self) -> Result<(), String> {
        if !self.data.exists() {
            return Ok(());
        }
        // Also without WSL: a registered system may still have its disk here.
        self.ours()?;
        if windows::wsl_program().is_file() {
            self.unregister()?;
        }
        fs::remove_dir_all(&self.data)
            .map_err(|e| format!("cannot remove {}: {e}", self.data.display()))
    }

    /// Stops our system, and no other.
    pub fn stop(&self) -> Result<(), String> {
        if self.ours()? {
            run(&mut wsl(&["--terminate", NAME]), Input::None, QUICK)?;
        }
        Ok(())
    }

    fn set_up(&self) -> Result<(), String> {
        if self.ours()? && !self.half_made() {
            Ok(())
        } else {
            Err("Hyperfactory is not set up yet. Run its set-up first.".into())
        }
    }

    /// Sends `branch` of the project at `folder` into our system. Its name there, and its commit.
    pub fn send(
        &self,
        folder: &Path,
        branch: &str,
        checks: &[Vec<String>],
    ) -> Result<(String, String), String> {
        self.set_up()?;
        self.room(START_NEEDS)?;
        let folder = fs::canonicalize(folder)
            .map_err(|e| format!("cannot open {}: {e}", folder.display()))?;
        let folder = PathBuf::from(plain_path(&folder.to_string_lossy()));
        let id = id_of(&folder.to_string_lossy());
        let bundle = Temporary(self.data.join("in.bundle"));
        let base = project::bundle(&folder, branch, &bundle.0)?;
        let home = format!("/home/factory/projects/{id}");
        let repo = format!("{home}/repo.git");
        let packed = format!("{home}/in.bundle");
        does(
            "factory",
            &["mkdir", "-p", &home],
            Input::None,
            "sending the project",
        )?;
        let file = fs::File::open(&bundle.0).map_err(|e| e.to_string())?;
        // dd reads what it is handed; the file is not opened again by name inside.
        let into = format!("of={packed}");
        let spec = format!("+refs/heads/{branch}:refs/heads/{branch}");
        let arrived = does(
            "factory",
            &["dd", &into, "status=none"],
            Input::File(file),
            "sending the project",
        )
        .and_then(|_| {
            does(
                "factory",
                &["git", "init", "-q", "--bare", "-b", branch, &repo],
                Input::None,
                "sending the project",
            )?;
            does(
                "factory",
                &["git", "-C", &repo, "fetch", "-q", &packed, &spec],
                Input::None,
                "sending the project",
            )
        });
        // The packed file goes, however that ended.
        does(
            "factory",
            &["rm", "-f", &packed],
            Input::None,
            "sending the project",
        )?;
        arrived?;
        let checks: Vec<_> = checks
            .iter()
            .map(|command| serde_json::json!({ "name": command.join(" "), "command": command }))
            .collect();
        let config = serde_json::json!({
            "repoPath": repo, "baseBranch": branch, "checks": checks, "protectedPaths": [],
            "maxAttempts": 3, "maxActiveRuns": 2, "stageTimeoutMs": 1_800_000,
        });
        put(
            "factory",
            &format!("{home}/config.json"),
            config.to_string().as_bytes(),
        )?;
        Ok((id, base))
    }

    /// Starts the service on project `id`. It lives as long as what this returns, and as this program.
    pub fn start(&self, id: &str) -> Result<Running, String> {
        self.set_up()?;
        self.room(START_NEEDS)?;
        let start = || {
            let home = format!("/home/factory/projects/{id}");
            let mut service = wsl(&[
                "-d",
                NAME,
                "-u",
                "factory",
                "--cd",
                "/opt/hyperfactory/service",
                "--exec",
            ]);
            service.args([
                "/usr/bin/env",
                "-i",
                "HOME=/home/factory",
                "USER=factory",
                "LOGNAME=factory",
                "PATH=/usr/local/bin:/usr/bin:/bin",
                "LANG=C.UTF-8",
                "FACTORY_PARENT=1",
                // The service refuses runs without it (SPEC.md, "Windows").
                if cfg!(feature = "test-runs") {
                    "FACTORY_TEST_RUNS=1"
                } else {
                    "FACTORY_TEST_RUNS=0"
                },
                &format!("FACTORY_SOCKET={SOCKET}"),
                &format!("FACTORY_CONFIG={home}/config.json"),
                &format!("FACTORY_DATA={home}/data"),
                "/usr/local/bin/node",
                "src/main.ts",
            ]);
            Service::over(service, START, |socket| {
                inside(
                    "factory",
                    &["/usr/local/bin/node", "/opt/hyperfactory/relay.js", socket],
                )
            })
        };
        // A first start that fails without a reason is tried once more, then said.
        let clear = |error: &Error| {
            matches!(error, Error::Start(said)
                if virtualization_off(said) || said.lines().any(|line| line.starts_with("factory: ")))
        };
        let first = start().or_else(|error| if clear(&error) { Err(error) } else { start() });
        let service = first.map_err(|error| match error {
            Error::Start(said) => start_failure(&said),
            other => other.to_string(),
        })?;
        let mut watch = windows::watch_disk(&self.data, STOP_BELOW, NAME)?;
        let full = Arc::new(AtomicBool::new(false));
        let (mut said, low) = (watch.stdout.take().expect("stdout is piped"), full.clone());
        std::thread::spawn(move || {
            if said.read(&mut [0]).is_ok_and(|n| n > 0) {
                low.store(true, Ordering::SeqCst);
            }
        });
        Ok(Running {
            service,
            watch,
            full,
        })
    }

    /// Takes the approved branch of run `run_id` out of project `id` into the project at `folder`.
    /// `base` is what `send` gave and `approved` what the person was shown and approved: neither is asked
    /// of the system again.
    pub fn bring(
        &self,
        id: &str,
        folder: &Path,
        run_id: &str,
        base: &str,
        approved: &str,
    ) -> Result<String, String> {
        self.set_up()?;
        let name = format!("factory/{run_id}");
        if !project::plain_branch(&name) || !project::plain_branch(base) {
            return Err("the service named a branch that is not ours".into());
        }
        let repo = format!("/home/factory/projects/{id}/repo.git");
        let bundle = Temporary(self.data.join("out.bundle"));
        let mut file = fs::File::create(&bundle.0).map_err(|e| e.to_string())?;
        let full = format!("refs/heads/{name}");
        let not = format!("^{base}");
        let done = stream(
            &mut inside(
                "factory",
                &[
                    "git", "-C", &repo, "bundle", "create", "-q", "-", &full, &not,
                ],
            ),
            Input::None,
            &mut file,
            project::BUNDLE_LIMIT,
            LONG,
        )?;
        drop(file);
        if !done.ok() {
            return Err(format!("the branch could not be packed: {}", done.said()));
        }
        project::take(folder, &bundle.0, &name, base, approved, &self.data).map(|()| name)
    }
}

#[derive(PartialEq)]
enum Holds {
    Whole,
    Unfinished,
    Runs,
}

/// Whether our system is up. Asking does not start it.
fn running() -> Result<bool, String> {
    let done = run(
        &mut wsl(&["--list", "--running", "--quiet"]),
        Input::None,
        QUICK,
    )?;
    Ok(done
        .text()
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case(NAME)))
}

/// The service's own sentence if it gave one.
fn start_failure(said: &str) -> String {
    if virtualization_off(said) {
        return NO_VIRTUALIZATION.into();
    }
    match said.lines().find_map(|line| line.strip_prefix("factory: ")) {
        Some(why) => format!("Hyperfactory did not start: {why}"),
        None => format!(
            "Linux inside Windows did not start. Restart the computer and try again. If that does not help, remove Hyperfactory's Linux system and set it up again; your projects on Windows stay as they are. ({said})"
        ),
    }
}

/// A short name for a project's folder (FNV-1a): the same folder gets the same name at every start.
fn id_of(folder: &str) -> String {
    let hash = folder
        .to_lowercase()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn a_system_of_our_name_is_ours_only_with_our_folder_and_our_note() {
        let data = r"C:\Users\a\AppData\Local\Hyperfactory\linux";
        let disk = format!(r"{data}\disk");
        let system = |name: &str, base: &str| System {
            id: "{1}".into(),
            name: name.into(),
            base: base.into(),
        };
        let judged = |name: &str, base: &str, note: &str| judge(&[system(name, base)], data, note);
        assert_eq!(judge(&[], data, "{1}"), Owner::Nobody);
        assert_eq!(judged("Ubuntu", r"C:\elsewhere", "{1}"), Owner::Nobody);
        assert_eq!(judged(NAME, &format!(r"\\?\{disk}"), "{1}"), Owner::Ours);
        assert_eq!(judged(NAME, &disk, "making"), Owner::Ours);
        assert_eq!(judged("HyperFactory", &disk, "{2}"), Owner::Foreign);
        assert_eq!(judged(NAME, &disk, ""), Owner::Foreign);
        assert_eq!(judged(NAME, r"D:\mine", "{1}"), Owner::Foreign);
        assert_eq!(judged(NAME, r"D:\mine", "making"), Owner::Foreign);
        // Renamed, or put there by the person: our folder is not cleared under it.
        let renamed = Owner::InOurFolder("mine".into());
        assert_eq!(judged("mine", &disk, "{1}"), renamed);
        assert_eq!(judged("mine", &data.to_uppercase(), "{1}"), renamed);
        assert_eq!(judged("mine", &format!(r"{disk}\deeper\"), ""), renamed);
        assert_eq!(
            judged("mine", &format!("{data}-beside"), "{1}"),
            Owner::Nobody
        );
        let both = [
            system(NAME, &disk),
            system("mine", &format!(r"{data}\other")),
        ];
        assert_eq!(judge(&both, data, "{1}"), renamed);
    }

    #[test]
    fn a_path_of_a_network_share_keeps_its_two_backslashes() {
        assert_eq!(
            plain_path(r"\\?\UNC\server\share\my project"),
            r"\\server\share\my project"
        );
        assert_eq!(plain_path(r"\\?\C:\Users\ø 100%"), r"C:\Users\ø 100%");
        assert_eq!(plain_path(r"C:\x"), r"C:\x");
    }

    /// Stands in for Windows: what it answers, what fails, and what was changed.
    struct Stand {
        missing: Result<bool, String>,
        platform: Platform,
        no_virtualization: bool,
        free: u64,
        fails: &'static str,
        changed: RefCell<Vec<&'static str>>,
    }

    impl Stand {
        fn change(&self, what: &'static str) -> Result<(), String> {
            if self.fails == what {
                return Err(format!("{what} did not work."));
            }
            self.changed.borrow_mut().push(what);
            Ok(())
        }
    }

    impl Host for Stand {
        fn wsl_missing(&self) -> Result<bool, String> {
            self.missing.clone()
        }
        fn platform(&self) -> Result<Platform, String> {
            Ok(self.platform)
        }
        fn virtualization_off(&self) -> Result<bool, String> {
            Ok(self.no_virtualization)
        }
        fn free(&self) -> Result<u64, String> {
            Ok(self.free)
        }
        fn install_wsl(&self) -> Result<(), String> {
            self.change("WSL")
        }
        fn turn_platform_on(&self) -> Result<(), String> {
            self.change("feature")
        }
    }

    fn bare() -> Stand {
        Stand {
            missing: Ok(true),
            platform: Platform::Off,
            no_virtualization: false,
            free: SETUP_NEEDS,
            fails: "",
            changed: RefCell::default(),
        }
    }

    #[test]
    fn everything_is_looked_at_then_asked_for_once_then_changed() {
        let host = bare();
        let Ok(Some(Setup::NeedsAgreement(all))) = prepare(&host, true, false) else {
            panic!("not asked");
        };
        assert!(all.contains(windows::WSL_NEEDED) && all.contains(PLATFORM_NEEDED));
        assert!(host.changed.borrow().is_empty());
        assert!(matches!(
            prepare(&host, true, true),
            Ok(Some(Setup::NeedsRestart(_)))
        ));
        assert_eq!(*host.changed.borrow(), ["WSL", "feature"]);

        // Whatever stands in the way is found before anything is changed, agreed or not.
        for host in [
            Stand {
                missing: Err("an older WSL".into()),
                ..bare()
            },
            Stand {
                no_virtualization: true,
                ..bare()
            },
            Stand {
                free: SETUP_NEEDS - 1,
                ..bare()
            },
        ] {
            assert!(prepare(&host, true, true).is_err() && prepare(&host, true, false).is_err());
            assert!(host.changed.borrow().is_empty());
        }

        // What is said after a failure is true about what was changed before it.
        let host = Stand {
            fails: "WSL",
            ..bare()
        };
        assert_eq!(
            prepare(&host, true, true).err().unwrap(),
            "WSL did not work."
        );
        assert!(host.changed.borrow().is_empty());
        let host = Stand {
            fails: "feature",
            ..bare()
        };
        let why = prepare(&host, true, true).err().unwrap();
        assert_eq!(
            why,
            "Microsoft's WSL was installed and stays. feature did not work."
        );
        let host = Stand {
            fails: "feature",
            missing: Ok(false),
            ..bare()
        };
        assert_eq!(
            prepare(&host, true, true).err().unwrap(),
            "feature did not work."
        );

        // Nothing to change: no question. A restart that is still to come is said.
        let ready = Stand {
            missing: Ok(false),
            platform: Platform::Ready,
            ..bare()
        };
        assert!(matches!(prepare(&ready, true, false), Ok(None)));
        let waiting = Stand {
            platform: Platform::Restart,
            ..ready
        };
        assert!(matches!(
            prepare(&waiting, true, false),
            Ok(Some(Setup::NeedsRestart(_)))
        ));
        assert!(waiting.changed.borrow().is_empty());
    }
}
