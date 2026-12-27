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
pub use windows::{PLATFORM_NEEDED, RESTART_NEEDED};

const NAME: &str = "hyperfactory";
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

pub const DISK_FULL: &str = "The disk is almost full, so Hyperfactory stopped its Linux system before it could be damaged. Free some space, then start again.";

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
    /// Nothing was changed: the person has to see this and agree first.
    NeedsAgreement(&'static str),
    NeedsRestart(&'static str),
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
    Foreign,
}

/// A system of our name is ours only if its disk is in our folder and it is the one we wrote down,
/// or we were in the middle of making one.
fn judge(systems: &[System], disk: &str, note: &str) -> Owner {
    let Some(system) = systems.iter().find(|s| s.name.eq_ignore_ascii_case(NAME)) else {
        return Owner::Nobody;
    };
    let plain = |path: &str| {
        path.trim_start_matches(r"\\?\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    if plain(&system.base) == plain(disk) && (note == system.id || note == "making") {
        Owner::Ours
    } else {
        Owner::Foreign
    }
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
                base: parts.next()?.into(),
            })
        })
        .collect())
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
        judge(systems, &self.disk().to_string_lossy(), note.trim())
    }

    /// Stops unless a system of our name, if there is one, is ours.
    fn ours(&self) -> Result<bool, String> {
        match self.owner(&systems()?) {
            Owner::Ours => Ok(true),
            Owner::Nobody => Ok(false),
            Owner::Foreign => Err(format!(
                "A Linux system called \"{NAME}\" exists on this computer and was not made by Hyperfactory. Nothing was touched. Rename or remove it yourself to use Hyperfactory."
            )),
        }
    }

    fn room(&self, needed: u64) -> Result<(), String> {
        if windows::free(&self.data)? >= needed {
            return Ok(());
        }
        Err(format!(
            "Less than {} MB of the disk with {} is free. Free some space, then try again.",
            needed >> 20,
            self.data.display()
        ))
    }

    /// Everything up to a system that is ready. `agreed`: the person agreed to turning the Windows feature on.
    pub fn setup(&self, agreed: bool, say: &dyn Fn(&str)) -> Result<Setup, String> {
        let others = systems()?;
        let owner = self.owner(&others);
        if owner == Owner::Foreign {
            self.ours()?;
        }
        fs::create_dir_all(&self.data)
            .map_err(|e| format!("cannot make {}: {e}", self.data.display()))?;
        if owner == Owner::Nobody {
            self.room(SETUP_NEEDS)?;
        }
        let theirs = others.iter().any(|s| !s.name.eq_ignore_ascii_case(NAME));
        windows::ensure_wsl(&self.data, theirs, say)?;
        match windows::platform()? {
            windows::Platform::Ready => {}
            windows::Platform::Restart => return Ok(Setup::NeedsRestart(RESTART_NEEDED)),
            windows::Platform::Off if !agreed => return Ok(Setup::NeedsAgreement(PLATFORM_NEEDED)),
            windows::Platform::Off => {
                windows::turn_platform_on()?;
                return Ok(Setup::NeedsRestart(RESTART_NEEDED));
            }
        }
        // Kept when it is whole; an app that is newer only brings its service along.
        if self.ours()? && self.whole()? {
            self.service_files()?;
        } else {
            self.make(say)?;
        }
        run(&mut wsl(&["--terminate", NAME]), Input::None, QUICK)?;
        Ok(Setup::Ready)
    }

    /// Whether our system was set up to the end. A start that fails says nothing about that.
    fn whole(&self) -> Result<bool, String> {
        let test = || {
            run(
                &mut inside("root", &["test", "-f", "/opt/hyperfactory/ready"]),
                Input::None,
                QUICK,
            )
        };
        let mut done = test()?;
        if !done.ok() && done.code != Some(1) {
            done = test()?;
        }
        match done.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(start_failure(&done.said())),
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
        fs::write(self.note(), &system.id).map_err(|e| e.to_string())?;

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
        put("root", "/opt/hyperfactory/ready", b"ready\n")
    }

    fn service_files(&self) -> Result<(), String> {
        let packed = self.data.join("service.tar");
        let mut tar = command(windows::system32("tar.exe"));
        tar.arg("-cf")
            .arg(&packed)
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
        let file = fs::File::open(&packed).map_err(|e| e.to_string())?;
        does(
            "root",
            &["tar", "--no-same-owner", "-xf", "-", "-C", service],
            Input::File(file),
            "copying the service in",
        )?;
        let _ = fs::remove_file(packed);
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
        if self.ours()? {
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
        let folder = PathBuf::from(folder.to_string_lossy().trim_start_matches(r"\\?\"));
        let id = id_of(&folder.to_string_lossy());
        let bundle = self.data.join("in.bundle");
        let base = project::bundle(&folder, branch, &bundle)?;
        let home = format!("/home/factory/projects/{id}");
        let repo = format!("{home}/repo.git");
        let packed = format!("{home}/in.bundle");
        does(
            "factory",
            &["mkdir", "-p", &home],
            Input::None,
            "sending the project",
        )?;
        let file = fs::File::open(&bundle).map_err(|e| e.to_string())?;
        // dd reads what it is handed; the file is not opened again by name inside.
        let into = format!("of={packed}");
        does(
            "factory",
            &["dd", &into, "status=none"],
            Input::File(file),
            "sending the project",
        )?;
        let _ = fs::remove_file(bundle);
        does(
            "factory",
            &["git", "init", "-q", "--bare", "-b", branch, &repo],
            Input::None,
            "sending the project",
        )?;
        let spec = format!("+refs/heads/{branch}:refs/heads/{branch}");
        does(
            "factory",
            &["git", "-C", &repo, "fetch", "-q", &packed, &spec],
            Input::None,
            "sending the project",
        )?;
        does(
            "factory",
            &["rm", &packed],
            Input::None,
            "sending the project",
        )?;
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
        // A first start that fails is tried once more, then said.
        let service = start().or_else(|_| start()).map_err(|error| match error {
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
        let bundle = self.data.join("out.bundle");
        let mut file = fs::File::create(&bundle).map_err(|e| e.to_string())?;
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
        let taken = project::take(folder, &bundle, &name, base, approved, &self.data);
        let _ = fs::remove_file(bundle);
        taken.map(|()| name)
    }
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

    #[test]
    fn a_system_of_our_name_is_ours_only_with_our_folder_and_our_note() {
        let disk = r"C:\Users\a\AppData\Local\Hyperfactory\linux\disk";
        let system = |name: &str, base: &str| {
            [System {
                id: "{1}".into(),
                name: name.into(),
                base: base.into(),
            }]
        };
        let judged = |name: &str, base: &str, note: &str| judge(&system(name, base), disk, note);
        assert_eq!(judge(&[], disk, "{1}"), Owner::Nobody);
        assert_eq!(judged("Ubuntu", disk, "{1}"), Owner::Nobody);
        assert_eq!(judged(NAME, &format!(r"\\?\{disk}"), "{1}"), Owner::Ours);
        assert_eq!(judged(NAME, disk, "making"), Owner::Ours);
        assert_eq!(judged("HyperFactory", disk, "{2}"), Owner::Foreign);
        assert_eq!(judged(NAME, disk, ""), Owner::Foreign);
        assert_eq!(judged(NAME, r"D:\mine", "{1}"), Owner::Foreign);
        assert_eq!(judged(NAME, r"D:\mine", "making"), Owner::Foreign);
    }
}
