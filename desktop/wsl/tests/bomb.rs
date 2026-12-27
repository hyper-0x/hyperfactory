//! What a small bundle that unpacks to much costs on the way out. Measured, on GitHub's Windows only:
//! `cargo test -p hyperfactory-wsl --test bomb -- --ignored --nocapture`.
#![cfg(windows)]

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use hyperfactory_wsl::project::take;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(args)
        .output()
        .expect("git runs");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn bytes(folder: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(folder) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => bytes(&e.path()),
            Ok(m) => m.len(),
            Err(_) => 0,
        })
        .sum()
}

/// The most memory any git process used until `stop` is there, in MB.
fn watch(stop: &Path) -> std::process::Child {
    let script = "$most = 0; while (-not (Test-Path $env:HF_STOP)) { foreach ($p in Get-Process git* -ErrorAction SilentlyContinue) \
                  { if ($p.PeakWorkingSet64 -gt $most) { $most = $p.PeakWorkingSet64 } }; Start-Sleep -Milliseconds 100 }; [int]($most / 1MB)";
    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env_remove("PSModulePath")
        .env("HF_STOP", stop)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

#[test]
#[ignore = "writes gigabytes; run by the windows workflow"]
fn a_small_bundle_that_unpacks_to_much() {
    let dir: PathBuf = std::env::temp_dir().join(format!("hf-bomb-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    // A file of zeros under an ordinary name, and under one that git reads whole to check it.
    for name in ["big", ".gitmodules"] {
        let project = dir.join(format!("project{name}"));
        fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        fs::write(project.join("a"), "1\n").unwrap();
        git(&project, &["add", "a"]);
        git(&project, &["commit", "-qm", "first"]);
        let base = git(&project, &["rev-parse", "HEAD"]);
        let inside = dir.join(format!("inside{name}"));
        git(
            &dir,
            &[
                "clone",
                "-q",
                &project.to_string_lossy(),
                &inside.to_string_lossy(),
            ],
        );
        git(&inside, &["checkout", "-qb", "factory/abc"]);
        File::create(inside.join(name))
            .unwrap()
            .set_len(1900 << 20)
            .unwrap();
        git(&inside, &["add", name]);
        git(&inside, &["commit", "-qm", "run"]);
        let approved = git(&inside, &["rev-parse", "HEAD"]);
        let file = dir.join("out.bundle");
        let not = format!("^{base}");
        git(
            &inside,
            &[
                "bundle",
                "create",
                "-q",
                &file.to_string_lossy(),
                "refs/heads/factory/abc",
                &not,
            ],
        );
        fs::remove_file(inside.join(name)).unwrap();

        let before = bytes(&project);
        let work = dir.join(format!("work{name}"));
        fs::create_dir(&work).unwrap();
        let stop = dir.join(format!("stop{name}"));
        let memory = watch(&stop);
        std::thread::sleep(Duration::from_secs(3));
        let started = Instant::now();
        let taken = take(&project, &file, "factory/abc", &base, &approved, &work);
        let took = started.elapsed();
        fs::write(&stop, "").unwrap();
        let memory = memory.wait_with_output().unwrap();
        println!(
            "{name}: 1900 MB in a bundle of {} KB: {} in {} s; most memory of a git {} MB; the project grew by {} KB, work left {} KB",
            fs::metadata(&file).unwrap().len() >> 10,
            match &taken {
                Ok(()) => "taken".to_string(),
                Err(why) => format!("refused ({why})"),
            },
            took.as_secs(),
            String::from_utf8_lossy(&memory.stdout).trim(),
            (bytes(&project) - before) >> 10,
            bytes(&work) >> 10,
        );
        assert!(
            took < Duration::from_secs(1500),
            "the time limit did not hold"
        );
    }
    let _ = fs::remove_dir_all(dir);
}
