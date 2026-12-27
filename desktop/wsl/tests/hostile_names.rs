//! On real Windows, a branch with `.git` under another spelling is refused.
//! Area 2 (the way out), on real Windows: a branch whose tree holds a `.git` entry under one of the spellings
//! Windows treats as `.git` (case, 8.3, trailing dot or space, an alternate data stream). `project::take` must
//! refuse every one, so nothing a later checkout does can write into the project's own git folder. The builder's
//! own test covers only the plain `.git`, and its suite runs on Linux, where `core.protectNTFS` is off by default;
//! `take` runs on the person's Windows git, where that default is on. This confirms the default is really engaged.
#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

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

fn folder() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("hf-names-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir)
        .map(|d| d.to_string_lossy().trim_start_matches(r"\\?\").into())
        .unwrap()
}

/// A commit whose root tree has one entry, named `name`, pointing at a blob. Raw, so any name goes in.
fn commit_with_entry(inside: &Path, dir: &Path, base: &str, name: &str) -> String {
    let blob_file = dir.join("blob.txt");
    fs::write(&blob_file, "x\n").unwrap();
    let blob = git(inside, &["hash-object", "-w", &blob_file.to_string_lossy()]);
    let raw: Vec<u8> = [
        format!("100644 {name}\0").into_bytes(),
        (0..20)
            .map(|i| u8::from_str_radix(&blob[i * 2..i * 2 + 2], 16).unwrap())
            .collect(),
    ]
    .concat();
    let tree_file = dir.join("tree.bin");
    fs::write(&tree_file, raw).unwrap();
    let tree = git(
        inside,
        &[
            "hash-object",
            "-t",
            "tree",
            "-w",
            "--literally",
            &tree_file.to_string_lossy(),
        ],
    );
    git(inside, &["commit-tree", &tree, "-p", base, "-m", "bad"])
}

fn bundle_abc(inside: &Path, file: &Path, base: &str) {
    let file = file.to_string_lossy();
    let not = format!("^{base}");
    git(
        inside,
        &[
            "bundle",
            "create",
            "-q",
            &file,
            "refs/heads/factory/abc",
            &not,
        ],
    );
}

#[test]
fn windows_dotgit_spellings_in_a_tree_are_refused() {
    let dir = folder();
    let project = dir.join("project");
    fs::create_dir(&project).unwrap();
    git(&project, &["init", "-q", "-b", "main"]);
    fs::write(project.join("a"), "1\n").unwrap();
    git(&project, &["add", "a"]);
    git(&project, &["commit", "-qm", "first"]);
    let base = git(&project, &["rev-parse", "HEAD"]);

    let inside = dir.join("inside");
    git(&dir, &["clone", "-q", &project.to_string_lossy(), "inside"]);
    git(&inside, &["checkout", "-qb", "factory/abc"]);
    fs::write(inside.join("b"), "2\n").unwrap();
    git(&inside, &["add", "b"]);
    git(&inside, &["commit", "-qm", "run"]);
    let good = git(&inside, &["rev-parse", "HEAD"]);

    let file = dir.join("out.bundle");
    let branches = |p: &Path| git(p, &["for-each-ref", "--format=%(refname)"]);
    let before = branches(&project);

    // Every spelling of `.git` that Windows resolves to the real git folder.
    let spellings = [
        ".git",
        ".GIT",
        ".Git",
        "git~1",
        "GIT~1",
        ".git.",
        ".git ",
        ".git::$INDEX_ALLOCATION",
    ];
    let mut leaked = Vec::new();
    for name in spellings {
        let bad = commit_with_entry(&inside, &dir, &base, name);
        git(&inside, &["update-ref", "refs/heads/factory/abc", &bad]);
        bundle_abc(&inside, &file, &base);
        let got = take(&project, &file, "factory/abc", &base, &bad, &dir);
        if got.is_ok() {
            leaked.push(name);
            // Put the project back so the next spelling is judged on its own.
            let _ = git(&project, &["update-ref", "-d", "refs/heads/factory/abc"]);
        }
        assert_eq!(
            branches(&project),
            before,
            "the project's refs must be untouched after {name:?}"
        );
    }
    assert!(
        leaked.is_empty(),
        "a tree entry named like .git was accepted into the project (would write into .git at checkout): {leaked:?}"
    );

    // Control: the honest branch, at the approved commit, is taken.
    git(&inside, &["update-ref", "refs/heads/factory/abc", &good]);
    bundle_abc(&inside, &file, &base);
    take(&project, &file, "factory/abc", &base, &good, &dir).expect("the honest branch is taken");
    assert_eq!(git(&project, &["rev-parse", "factory/abc"]), good);

    let _ = fs::remove_dir_all(dir);
}
