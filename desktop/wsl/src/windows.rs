//! What is Windows' own: its programs, the checked files, WSL itself and its "Virtual Machine Platform".

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::time::Duration;

use crate::run::{Input, TOO_LONG, command, run};

/// The oldest WSL we use: the only one tried. An older one is not updated by us.
const MINIMUM: [u32; 3] = [3, 0, 5];
/// Microsoft's own installer of that version, and its SHA-256.
const MSI: (&str, &str) = if cfg!(target_arch = "aarch64") {
    (
        "https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.arm64.msi",
        "0596d4e3f4df1d7c78eed39ac83576863a9fd663c90fac35f76ba7d2c8d79157",
    )
} else {
    (
        "https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi",
        "2313efc5873e3f8552f42e77f950fabd913c0289078fa89d2100f3421a525eaa",
    )
};
const QUICK: Duration = Duration::from_secs(120);
/// An installer may wait for the person at Windows' own question.
const INSTALL: Duration = Duration::from_secs(1800);

pub fn windows_folder() -> PathBuf {
    std::env::var_os("SystemRoot").map_or_else(|| r"C:\Windows".into(), PathBuf::from)
}

pub fn system32(name: &str) -> PathBuf {
    windows_folder().join("System32").join(name)
}

/// Where WSL's installer puts it.
pub fn wsl_program() -> PathBuf {
    std::env::var_os("ProgramW6432")
        .or_else(|| std::env::var_os("ProgramFiles"))
        .map_or_else(|| r"C:\Program Files".into(), PathBuf::from)
        .join("WSL")
        .join("wsl.exe")
}

/// Runs a script of ours in Windows PowerShell. What varies goes in by variables, never into the script.
pub fn powershell(
    script: &str,
    values: &[(&str, &str)],
    limit: Duration,
) -> Result<String, String> {
    let mut powershell = command(system32(r"WindowsPowerShell\v1.0\powershell.exe"));
    let script = format!(
        "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; \
         [Console]::OutputEncoding=[Text.Encoding]::UTF8; {script}"
    );
    powershell
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        // Started from PowerShell 7, Windows PowerShell would look for its commands in the wrong place.
        .env_remove("PSModulePath")
        .envs(values.iter().copied());
    let done = run(&mut powershell, Input::None, limit)?;
    if done.ok() {
        Ok(done.text().trim().to_string())
    } else {
        Err(done.said())
    }
}

/// A file that no program can change, delete, rename or move while this lives, the elevated ones
/// included: Windows refuses that to everyone while the file is open and shared for reading only.
/// `path` has no links in it, so no name on the way can be pointed somewhere else.
pub struct Held {
    /// Open as long as this lives, so that nobody can change or swap it meanwhile.
    pub _file: File,
    pub path: PathBuf,
}

pub fn hold(path: &Path) -> Result<Held, String> {
    let failed = |e: std::io::Error| format!("cannot open {}: {e}", path.display());
    let real = fs::canonicalize(path).map_err(failed)?;
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 1); // read only
    let file = options.open(&real).map_err(failed)?;
    // `\\?\C:\...` is not understood by msiexec and wsl.exe.
    let path = match real.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC") => plain.into(),
        _ => real.clone(),
    };
    Ok(Held { _file: file, path })
}

/// The file, held, if it has this SHA-256.
pub fn pinned(path: &Path, sha256: &str) -> Result<Held, String> {
    let held = hold(path)?;
    let found = powershell(
        "(Get-FileHash -LiteralPath $env:HF_FILE -Algorithm SHA256).Hash",
        &[("HF_FILE", &held.path.to_string_lossy())],
        QUICK,
    )?;
    if found.eq_ignore_ascii_case(sha256) {
        Ok(held)
    } else {
        Err(format!(
            "{} does not have the expected checksum, so it is not used",
            path.display()
        ))
    }
}

/// The installer file, held, if it has the checksum and Microsoft's signature. Otherwise it is deleted.
pub fn microsofts(path: &Path, sha256: &str) -> Result<Held, String> {
    let checked = pinned(path, sha256).and_then(|held| {
        let signed = powershell(
            "$s = Get-AuthenticodeSignature -LiteralPath $env:HF_FILE; \
             if ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -cmatch '(^|, )O=Microsoft Corporation(,|$)') { 'yes' }",
            &[("HF_FILE", &held.path.to_string_lossy())],
            QUICK,
        )?;
        if signed == "yes" {
            Ok(held)
        } else {
            Err(format!("{} is not signed by Microsoft Corporation", path.display()))
        }
    });
    checked.map_err(|why| {
        let _ = fs::remove_file(path);
        format!("{why}. It was deleted and not run.")
    })
}

/// What to say when the step run as administrator gave no exit code.
fn elevation_failed(why: &str) -> String {
    if why.contains(TOO_LONG) {
        format!(
            "It is not known whether the step run as administrator ran: after {} minutes Windows had given no answer, and it may still be waiting or working. Before you try again, look for Windows' question on the screen, for \"Windows Subsystem for Linux\" under Installed apps, and for \"Virtual Machine Platform\" under \"Turn Windows features on or off\".",
            INSTALL.as_secs() / 60
        )
    } else {
        format!("Windows asked for an administrator's permission, and the step did not run: {why}")
    }
}

/// Runs a program as administrator: Windows asks the person first. Its exit code.
pub fn elevated(program: &Path, arguments: &str) -> Result<i32, String> {
    let code = powershell(
        "(Start-Process -FilePath $env:HF_PROGRAM -ArgumentList $env:HF_ARGUMENTS -Verb RunAs -PassThru -Wait).ExitCode",
        &[("HF_PROGRAM", &program.to_string_lossy()), ("HF_ARGUMENTS", arguments)],
        INSTALL,
    )
    .map_err(|why| elevation_failed(&why))?;
    code.parse()
        .map_err(|_| format!("the step run as administrator gave no result: {code}"))
}

/// The installed WSL's version, if WSL's own installer has put one there.
pub fn wsl_version() -> Result<Option<[u32; 3]>, String> {
    let program = wsl_program();
    if !program.is_file() {
        return Ok(None);
    }
    let text = powershell(
        "(Get-Item -LiteralPath $env:HF_FILE).VersionInfo.ProductVersion",
        &[("HF_FILE", &program.to_string_lossy())],
        QUICK,
    )?;
    let mut parts = text.split('.').map(str::parse);
    match (parts.next(), parts.next(), parts.next()) {
        (Some(Ok(a)), Some(Ok(b)), Some(Ok(c))) => Ok(Some([a, b, c])),
        _ => Err(format!("cannot read the version of WSL: {text}")),
    }
}

pub const WSL_NEEDED: &str = "Microsoft's Windows Subsystem for Linux (WSL) 3.0.5 is not installed. It is downloaded from Microsoft (about 370 MB) and installed, which takes an administrator's permission. It stays when Hyperfactory is removed.";

/// Whether WSL has to be installed. An installed one is used as it is when it is new enough, and
/// otherwise left alone. `others`: Linux systems of the person are registered.
pub fn wsl_missing(others: bool, say: &dyn Fn(&str)) -> Result<bool, String> {
    let [a, b, c] = MINIMUM;
    if let Some(found) = wsl_version()? {
        let [x, y, z] = found;
        say(&format!("WSL {x}.{y}.{z} is installed."));
        return if found >= MINIMUM {
            Ok(false)
        } else {
            Err(format!(
                "WSL {x}.{y}.{z} is installed, and {a}.{b}.{c} or newer is needed. We do not update it: WSL is shared with your other Linux systems. If you update it yourself (\"wsl --update\"), that affects them too. Nothing was changed."
            ))
        };
    }
    if others {
        return Err(format!(
            "An older WSL, the one built into Windows, is here with your Linux systems, and {a}.{b}.{c} or newer is needed. We do not update it. If you update it yourself (\"wsl --update\"), that affects your Linux systems too. Nothing was changed."
        ));
    }
    Ok(true)
}

/// Downloads Microsoft's installer into `data`, checks it and runs it. Only after the person agreed.
pub fn install_wsl(data: &Path, say: &dyn Fn(&str)) -> Result<(), String> {
    say("Downloading WSL from Microsoft (about 370 MB).");
    let file = data.join("wsl.msi");
    let _ = fs::remove_file(&file);
    let mut curl = command(system32("curl.exe"));
    curl.args([
        "-sSfL",
        "--proto",
        "=https",
        "--retry",
        "2",
        "--max-time",
        "1500",
        "-o",
    ])
    .arg(&file)
    .arg(MSI.0);
    let fetched = run(&mut curl, Input::None, INSTALL)?;
    if !fetched.ok() {
        let _ = fs::remove_file(&file);
        return Err(format!(
            "WSL could not be downloaded, and nothing was installed: {}",
            fetched.said()
        ));
    }
    let held = microsofts(&file, MSI.1)?;
    say("Installing WSL. Windows asks you for permission.");
    let code = elevated(
        &system32("msiexec.exe"),
        &format!("/i \"{}\" /quiet /norestart", held.path.display()),
    );
    drop(held);
    let _ = fs::remove_file(&file);
    let code = code?;
    // 3010: done, and Windows wants a restart.
    if (code != 0 && code != 3010) || wsl_version()?.is_none() {
        return Err(format!(
            "installing WSL did not work (msiexec ended with {code})"
        ));
    }
    Ok(())
}

pub const PLATFORM_NEEDED: &str = "The Windows feature \"Virtual Machine Platform\" is off, and Linux inside Windows needs it. Turning it on takes an administrator's permission and then a restart of the computer, which you do yourself. Some other virtual machine programs may run slower afterwards.";
pub const RESTART_NEEDED: &str = "Restart the computer yourself, then start this again: the Windows feature \"Virtual Machine Platform\" starts working after a restart.";

#[derive(Clone, Copy, PartialEq)]
pub enum Platform {
    Ready,
    Off,
    Restart,
}

pub fn platform() -> Result<Platform, String> {
    let state = powershell(
        "$f = (Get-CimInstance Win32_OptionalFeature -Filter 'Name=''VirtualMachinePlatform''').InstallState; \
         \"$f $([bool](Get-Service vmcompute -ErrorAction SilentlyContinue))\"",
        &[],
        QUICK,
    )?;
    Ok(match state.split_once(' ') {
        Some(("1", "True")) => Platform::Ready,
        Some(("1", _)) => Platform::Restart,
        _ => Platform::Off,
    })
}

/// Whether the firmware has virtualization off. Only a clear answer counts: with a hypervisor running,
/// Windows says nothing true about the firmware.
pub fn virtualization_off() -> Result<bool, String> {
    // On ARM computers the firmware's flag is not known to mean this; WSL's own answer decides there.
    if cfg!(target_arch = "aarch64") {
        return Ok(false);
    }
    let off = powershell(
        "$p = @(Get-CimInstance Win32_Processor); \
         if ((Get-CimInstance Win32_ComputerSystem).HypervisorPresent -eq $false -and $p.Count -gt 0 -and \
         -not ($p | Where-Object { $_.VirtualizationFirmwareEnabled -ne $false })) { 'off' }",
        &[],
        QUICK,
    )?;
    Ok(off == "off")
}

/// Turns "Virtual Machine Platform" on. Only after the person agreed. We never restart the computer.
pub fn turn_platform_on() -> Result<(), String> {
    let code = elevated(
        &system32("dism.exe"),
        "/online /enable-feature /featurename:VirtualMachinePlatform /all /norestart",
    )?;
    if code == 0 || code == 3010 {
        Ok(())
    } else {
        Err(format!(
            "Windows could not turn the feature on (dism ended with {code})"
        ))
    }
}

/// Watches the disk that has `path` while our system runs, and stops our system, and only it, when less
/// than `low` bytes are free: a disk that fills up under it left a system that did not start again.
/// It says one line before it does. Ends by itself when this program does.
pub fn watch_disk(path: &Path, low: u64, system: &str) -> Result<Child, String> {
    let script = "$drive = New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($env:HF_FILE)); \
         while (Get-Process -Id $env:HF_PARENT -ErrorAction SilentlyContinue) { \
         if ($drive.AvailableFreeSpace -lt [long]$env:HF_LOW) { 'low'; & $env:HF_WSL --terminate $env:HF_SYSTEM; exit }; \
         Start-Sleep -Milliseconds 300 }";
    command(system32(r"WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env_remove("PSModulePath")
        .env("HF_FILE", path)
        .env("HF_LOW", low.to_string())
        .env("HF_SYSTEM", system)
        .env("HF_WSL", wsl_program())
        .env("HF_PARENT", std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot watch the free space of the disk: {e}"))
}

/// Free bytes on the disk that has `path`.
pub fn free(path: &Path) -> Result<u64, String> {
    let bytes = powershell(
        "(New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($env:HF_FILE))).AvailableFreeSpace",
        &[("HF_FILE", &path.to_string_lossy())],
        QUICK,
    )?;
    bytes
        .parse()
        .map_err(|_| format!("cannot read the free space of the disk: {bytes}"))
}

#[cfg(test)]
mod said {
    use super::*;

    #[test]
    fn a_step_that_gave_no_answer_in_time_is_not_said_to_have_not_run() {
        let late = elevation_failed(&format!("powershell.exe {TOO_LONG}"));
        assert!(
            late.starts_with("It is not known") && !late.contains("did not run"),
            "{late}"
        );
        assert!(
            elevation_failed("The operation was canceled by the user.").contains("did not run")
        );
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hf-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("in")).unwrap();
        fs::canonicalize(&dir)
            .map(|d| crate::plain_path(d.to_str().unwrap()).into())
            .unwrap()
    }

    /// Tries, from an elevated process of its own, to swap the file in every way. How many worked.
    fn swaps(dir: &Path) -> i32 {
        let script = dir.join("swap.cmd");
        let (inside, file) = (dir.join("in"), dir.join("in").join("file.msi"));
        fs::write(
            &script,
            format!(
                "@echo off\r\nset n=0\r\n\
                 echo other> \"{f}\" && set /a n+=1\r\n\
                 copy /y \"%~f0\" \"{f}\" >nul && set /a n+=1\r\n\
                 ren \"{f}\" moved.msi && set /a n+=1 && ren \"{i}\\moved.msi\" file.msi\r\n\
                 ren \"{i}\" away && set /a n+=1 && ren \"{d}\\away\" in\r\n\
                 del /f /q \"{f}\" 2>nul\r\nif not exist \"{f}\" set /a n+=1\r\n\
                 exit /b %n%\r\n",
                f = file.display(),
                i = inside.display(),
                d = dir.display(),
            ),
        )
        .unwrap();
        elevated(
            &system32("cmd.exe"),
            &format!("/d /c \"{}\"", script.display()),
        )
        .unwrap()
    }

    #[test]
    fn a_held_file_cannot_be_swapped_also_by_an_elevated_process() {
        let dir = folder("held");
        let file = dir.join("in").join("file.msi");
        fs::write(&file, "the checked one").unwrap();
        let held = hold(&file).unwrap();
        assert_eq!(held.path, file);
        assert_eq!(swaps(&dir), 0);
        assert!(fs::write(&file, "x").is_err() && fs::remove_file(&file).is_err());
        assert!(fs::rename(dir.join("in"), dir.join("away")).is_err());
        // It can still be read, as the installer must.
        let code = elevated(
            &system32("cmd.exe"),
            &format!("/d /c findstr checked \"{}\"", file.display()),
        );
        assert_eq!(code.unwrap(), 0);
        assert_eq!(fs::read_to_string(&file).unwrap(), "the checked one");
        drop(held);
        assert!(
            swaps(&dir) > 0,
            "the control: the same acts work when it is not held"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn only_a_file_with_the_checksum_and_microsofts_signature_stays() {
        let dir = folder("signed");
        let file = dir.join("file.exe");
        let sha = |path: &Path| {
            powershell(
                "(Get-FileHash -LiteralPath $env:HF_FILE).Hash",
                &[("HF_FILE", &path.to_string_lossy())],
                QUICK,
            )
            .unwrap()
        };
        fs::copy(system32("cmd.exe"), &file).unwrap();
        assert!(microsofts(&file, &sha(&file)).is_ok(), "the control");
        assert!(microsofts(&file, &"0".repeat(64)).is_err());
        assert!(!file.exists(), "wrong checksum: deleted");
        // The test program itself: no signature at all.
        fs::copy(std::env::current_exe().unwrap(), &file).unwrap();
        assert!(microsofts(&file, &sha(&file)).is_err());
        assert!(!file.exists(), "not Microsoft's: deleted");
        let _ = fs::remove_dir_all(dir);
    }
}
