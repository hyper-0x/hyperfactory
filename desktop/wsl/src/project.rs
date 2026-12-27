//! The person's project: a git bundle of it goes in, and one branch comes out, treated as hostile.
//! Git here is the person's own, on Windows.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::run::{Done, Input, command, run};

/// The most the branch that comes out may weigh.
pub const BUNDLE_LIMIT: u64 = 512 << 20;
const LIMIT: Duration = Duration::from_secs(600);
const NOWHERE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// git in `folder`: no hooks, no watcher, nothing fetched on its own, and no variable that names another repository.
fn git(folder: &Path) -> Command {
    let mut git = command("git");
    git.current_dir(folder)
        .args([
            "-c",
            &format!("core.hooksPath={NOWHERE}"),
            "-c",
            "core.fsmonitor=false",
        ])
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
    ] {
        git.env_remove(name);
    }
    git
}

fn must(mut git: Command, input: Input, what: &str) -> Result<Done, String> {
    let done = run(&mut git, input, LIMIT)
        .map_err(|e| format!("{e}; Git for Windows is needed (git-scm.com)"))?;
    if done.ok() {
        Ok(done)
    } else {
        Err(format!("git could not {what}: {}", done.said()))
    }
}

fn ask(folder: &Path, args: &[&str], what: &str) -> Result<String, String> {
    let mut git = git(folder);
    git.args(args);
    Ok(must(git, Input::None, what)?.text().trim().to_string())
}

/// A branch name we pass on: the plain ones only, for now.
pub fn plain_branch(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '/', '.'])
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
}

fn commit(id: &str) -> bool {
    id.len() == 40 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Writes `branch` of the project into `file` and returns its commit.
pub fn bundle(project: &Path, branch: &str, file: &Path) -> Result<String, String> {
    if !plain_branch(branch) {
        return Err(format!(
            "the branch name {branch} has characters that are not supported yet"
        ));
    }
    let file = file.to_string_lossy();
    let full = format!("refs/heads/{branch}");
    ask(
        project,
        &["bundle", "create", "-q", &file, &full],
        "pack the project",
    )?;
    let heads = ask(
        project,
        &["bundle", "list-heads", &file],
        "read its own bundle",
    )?;
    heads
        .split_whitespace()
        .next()
        .filter(|id| commit(id))
        .map(str::to_string)
        .ok_or_else(|| "this project's kind of git repository is not supported yet".into())
}

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Makes `refs/heads/<name>` in the project from a bundle that nothing is believed about. `approved` is the
/// commit the person was shown and approved, and `base` the commit that went in; both are ours, not the bundle's.
/// Nothing is checked out, no hook runs, and no branch there is is changed.
pub fn take(
    project: &Path,
    bundle: &Path,
    name: &str,
    base: &str,
    approved: &str,
    work: &Path,
) -> Result<(), String> {
    let ours = name.strip_prefix("factory/").is_some_and(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if !ours || !commit(base) || !commit(approved) {
        return Err("this is not a branch of ours".into());
    }
    let size = fs::metadata(bundle)
        .map_err(|e| format!("cannot read the branch: {e}"))?
        .len();
    if size > BUNDLE_LIMIT {
        return Err("the branch is too large to be taken out".into());
    }
    let full = format!("refs/heads/{name}");
    let file = bundle.to_string_lossy();
    let heads = ask(project, &["bundle", "list-heads", &file], "read the branch")?;
    if heads != format!("{approved} {full}") {
        return Err(
            "what came out is not the one branch at the approved commit; nothing was changed"
                .into(),
        );
    }
    // By name without regard to case: on Windows two such names are one file.
    let branches = ask(
        project,
        &["for-each-ref", "--format=%(refname)", "refs/heads"],
        "list the branches",
    )?;
    if branches.lines().any(|b| b.eq_ignore_ascii_case(&full)) {
        return Err(format!(
            "the project already has a branch {name}; nothing was changed"
        ));
    }

    let common = PathBuf::from(ask(
        project,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        "find the project's git folder",
    )?);
    let objects = common.join("objects");
    // A repository of our own takes the bundle first; it may read the project's objects, never write them.
    let aside = work.join("aside.git");
    // Gone again however this ends, so that what was refused does not stay on the disk.
    let _gone = Scratch(aside.clone());
    let _ = fs::remove_dir_all(&aside);
    fs::create_dir_all(&aside).map_err(|e| e.to_string())?;
    ask(
        &aside,
        &["init", "-q", "--bare", "--template="],
        "make a repository",
    )?;
    let alternate = objects.to_string_lossy().replace('\\', "/");
    fs::write(
        aside.join("objects/info/alternates"),
        format!("{alternate}\n"),
    )
    .map_err(|e| e.to_string())?;
    let spec = format!("{full}:{full}");
    ask(
        &aside,
        &["fetch", "-q", "--no-tags", &file, &spec],
        "read the branch",
    )?;
    if ask(&aside, &["rev-parse", &full], "read the branch")? != approved {
        return Err("the branch is not at the approved commit; nothing was changed".into());
    }

    // Only the new objects, each one checked, into the project's own objects.
    fs::write(aside.join("wanted"), format!("{approved}\n^{base}\n")).map_err(|e| e.to_string())?;
    let mut pack = git(&aside);
    pack.args(["pack-objects", "--revs", "--stdout", "-q", "--thin"])
        .stdin(File::open(aside.join("wanted")).map_err(|e| e.to_string())?)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut packing = pack.spawn().map_err(|e| format!("cannot run git: {e}"))?;
    let packed = packing.stdout.take().expect("stdout is piped");
    let mut index = git(&aside);
    index
        .args([
            "index-pack",
            "--stdin",
            "--fix-thin",
            "--strict=zeroPaddedFilemode=ignore,badFilemode=ignore",
        ])
        .env("GIT_OBJECT_DIRECTORY", &objects);
    let checked = must(index, Input::Pipe(packed), "check what came out");
    if checked.is_err() {
        let _ = packing.kill();
    }
    let packing = packing.wait().map_err(|e| e.to_string())?;
    checked?;
    if !packing.success() {
        return Err("git could not pack what came out".into());
    }
    // The empty old value: only if there is no such branch.
    ask(
        project,
        &["update-ref", "--no-deref", &full, approved, ""],
        "make the branch",
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hf-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn g(at: &Path, args: &[&str]) -> String {
        let mut git = git(at);
        git.args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(args);
        must(git, Input::None, "test")
            .unwrap()
            .text()
            .trim()
            .to_string()
    }

    /// The person's project, and a copy of it as the Linux side has it, with a run's commit on `factory/abc`.
    fn pair(name: &str) -> (PathBuf, PathBuf, PathBuf, String, String) {
        let dir = folder(name);
        let project = dir.join("project");
        fs::create_dir(&project).unwrap();
        g(&project, &["init", "-q", "-b", "main"]);
        fs::write(project.join("a"), "1\n").unwrap();
        g(&project, &["add", "a"]);
        g(&project, &["commit", "-qm", "first"]);
        let base = g(&project, &["rev-parse", "HEAD"]);
        let inside = dir.join("inside");
        g(&dir, &["clone", "-q", &project.to_string_lossy(), "inside"]);
        g(&inside, &["checkout", "-qb", "factory/abc"]);
        fs::write(inside.join("b"), "2\n").unwrap();
        g(&inside, &["add", "b"]);
        g(&inside, &["commit", "-qm", "run"]);
        let approved = g(&inside, &["rev-parse", "HEAD"]);
        (dir, project, inside, base, approved)
    }

    fn pack(inside: &Path, file: &Path, base: &str, refs: &[&str]) {
        let file = file.to_string_lossy();
        let not = format!("^{base}");
        let mut args = vec!["bundle", "create", "-q", &file];
        args.extend_from_slice(refs);
        args.push(&not);
        g(inside, &args);
    }

    fn branches(project: &Path) -> String {
        g(
            project,
            &["for-each-ref", "--format=%(refname) %(objectname)"],
        )
    }

    #[test]
    fn the_approved_branch_comes_out_once_and_runs_no_hook() {
        let (dir, project, inside, base, approved) = pair("out");
        let hook = project.join(".git/hooks/reference-transaction");
        fs::write(&hook, "#!/bin/sh\necho ran >> ran\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let file = dir.join("out.bundle");
        pack(&inside, &file, &base, &["refs/heads/factory/abc"]);
        take(&project, &file, "factory/abc", &base, &approved, &dir).unwrap();
        assert_eq!(g(&project, &["rev-parse", "factory/abc"]), approved);
        assert_eq!(g(&project, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert!(!project.join("b").exists() && !project.join("ran").exists());
        g(&project, &["fsck", "--strict"]);
        // A second time, and over a branch of the person's: nothing is changed.
        let before = branches(&project);
        assert!(take(&project, &file, "factory/abc", &base, &approved, &dir).is_err());
        assert_eq!(branches(&project), before);
        g(&project, &["update-ref", "refs/heads/factory/abc", &base]);
        let why = take(&project, &file, "factory/abc", &base, &approved, &dir).unwrap_err();
        assert!(why.contains("already has a branch"), "{why}");
        assert_eq!(g(&project, &["rev-parse", "factory/abc"]), base);
        // The same name in other letters, also when git keeps it packed, where it would not see the clash itself.
        g(&project, &["update-ref", "-d", "refs/heads/factory/abc"]);
        g(&project, &["update-ref", "refs/heads/Factory/ABC", &base]);
        g(&project, &["pack-refs", "--all"]);
        let why = take(&project, &file, "factory/abc", &base, &approved, &dir).unwrap_err();
        assert!(why.contains("already has a branch"), "{why}");
        assert_eq!(g(&project, &["rev-parse", "Factory/ABC"]), base);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn what_is_not_the_approved_branch_alone_is_refused() {
        let (dir, project, inside, base, approved) = pair("hostile");
        let before = branches(&project);
        let file = dir.join("out.bundle");
        let refused = |name: &str, approved: &str, what: &str| {
            assert!(
                take(&project, &file, name, &base, approved, &dir).is_err(),
                "{what}"
            );
            assert_eq!(branches(&project), before, "{what}");
        };

        g(&inside, &["branch", "main2"]);
        pack(
            &inside,
            &file,
            &base,
            &["refs/heads/factory/abc", "refs/heads/main2"],
        );
        refused("factory/abc", &approved, "two refs");
        pack(&inside, &file, &base, &["refs/heads/main2"]);
        refused("factory/abc", &approved, "another ref");
        refused("main2", &approved, "a name that is not ours");
        refused("factory/../main", &approved, "a name that climbs");

        // The commit changed after it was shown.
        fs::write(inside.join("b"), "other\n").unwrap();
        g(&inside, &["commit", "-qam", "swapped"]);
        pack(&inside, &file, &base, &["refs/heads/factory/abc"]);
        refused(
            "factory/abc",
            &approved,
            "another commit than the approved one",
        );

        // A tree with an entry that would write into the git folder at a checkout.
        let blob = g(&inside, &["rev-parse", "HEAD:b"]);
        let id: Vec<u8> = (0..20)
            .map(|i| u8::from_str_radix(&blob[i * 2..i * 2 + 2], 16).unwrap())
            .collect();
        fs::write(dir.join("tree"), [b"100644 .git\0".to_vec(), id].concat()).unwrap();
        let tree = g(
            &inside,
            &[
                "hash-object",
                "-t",
                "tree",
                "-w",
                "--literally",
                &dir.join("tree").to_string_lossy(),
            ],
        );
        let bad = g(&inside, &["commit-tree", &tree, "-p", &base, "-m", "bad"]);
        g(&inside, &["update-ref", "refs/heads/factory/abc", &bad]);
        pack(&inside, &file, &base, &["refs/heads/factory/abc"]);
        refused("factory/abc", &bad, "a broken object");

        g(
            &inside,
            &["update-ref", "refs/heads/factory/abc", &approved],
        );
        pack(&inside, &file, &base, &["refs/heads/factory/abc"]);
        let whole = fs::read(&file).unwrap();
        fs::write(&file, &whole[..whole.len() - 30]).unwrap();
        refused("factory/abc", &approved, "cut short");
        fs::write(&file, "not a bundle").unwrap();
        refused("factory/abc", &approved, "not a bundle");
        File::create(&file)
            .unwrap()
            .set_len(BUNDLE_LIMIT + 1)
            .unwrap();
        refused("factory/abc", &approved, "too large");
        let _ = fs::remove_dir_all(dir);
    }
}
