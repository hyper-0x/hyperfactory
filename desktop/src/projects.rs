//! The projects the person has set up, as `src/project.ts` saved them.

use std::{
    io,
    path::{Path, PathBuf},
};

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct Project {
    pub folder: String,
    pub config: PathBuf,
}

impl Project {
    /// The service's data is beside the config.
    pub fn data(&self) -> PathBuf {
        self.config.with_file_name("data")
    }
}

/// Every `<app data>/projects/*/config.json` that names a folder, by folder.
pub fn known(app_data: &Path) -> Vec<Project> {
    let Ok(entries) = std::fs::read_dir(app_data.join("projects")) else {
        return Vec::new();
    };
    let mut known: Vec<Project> = entries
        .flatten()
        .filter_map(|entry| {
            let config = entry.path().join("config.json");
            let value: Value = serde_json::from_slice(&std::fs::read(&config).ok()?).ok()?;
            let folder = value.get("repoPath")?.as_str()?.to_owned();
            Some(Project { folder, config })
        })
        .collect();
    known.sort_by(|a, b| a.folder.cmp(&b.folder));
    known
}

/// What `look` and `save` say.
#[derive(Debug, Default, PartialEq)]
pub struct Reply {
    pub folder: String,
    pub branches: Vec<String>,
    pub branch: String,
    pub checks: Vec<String>,
    pub protected: Vec<String>,
    /// The folders the checks need.
    pub folders: Vec<String>,
    /// Something to do first, which does not stand in the way.
    pub advice: Option<String>,
    /// The config that can be opened as it is.
    pub config: Option<PathBuf>,
    pub note: Option<String>,
}

/// Why not, in a sentence, and the folder to choose instead.
#[derive(Debug, PartialEq)]
pub struct Refusal {
    pub why: String,
    pub top: Option<String>,
    /// The number of the check it is about, among those sent.
    pub check: Option<usize>,
}

pub fn refusal(why: impl ToString) -> Refusal {
    Refusal {
        why: why.to_string(),
        top: None,
        check: None,
    }
}

pub fn reply(line: &str) -> Result<Reply, Refusal> {
    let value: Value = serde_json::from_str(line)
        .map_err(|e| refusal(io::Error::other(format!("unreadable reply: {e}"))))?;
    let text = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_owned);
    let list = |name: &str| -> Vec<String> {
        let items = value.get(name).and_then(Value::as_array);
        items
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    };
    if value.get("ok") != Some(&Value::Bool(true)) {
        return Err(Refusal {
            why: text("why").unwrap_or_else(|| "The folder could not be used.".into()),
            top: text("top"),
            check: value
                .get("check")
                .and_then(Value::as_u64)
                .map(|n| n as usize),
        });
    }
    Ok(Reply {
        folder: text("folder").unwrap_or_default(),
        branches: list("branches"),
        branch: text("branch").unwrap_or_default(),
        checks: list("checks"),
        protected: list("protectedPaths"),
        folders: list("checkFolders"),
        advice: text("advice"),
        // `look` calls it `saved`, `save` calls it `config`.
        config: text("saved").or_else(|| text("config")).map(PathBuf::from),
        note: text("note"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_projects_are_those_with_a_readable_config() {
        let data = std::env::temp_dir().join(format!("factory-known-{}", std::process::id()));
        for (name, text) in [
            ("b", r#"{"repoPath":"/b b"}"#),
            ("a", r#"{"repoPath":"/a"}"#),
            ("half", "{"),
            ("other", "[]"),
        ] {
            let folder = data.join("projects").join(name);
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("config.json"), text).unwrap();
        }
        let found = known(&data);
        let folders: Vec<&str> = found.iter().map(|p| p.folder.as_str()).collect();
        assert_eq!(folders, ["/a", "/b b"]);
        assert_eq!(found[0].data(), data.join("projects/a/data"));
        std::fs::remove_dir_all(&data).unwrap();
        assert!(known(&data).is_empty());
    }

    #[test]
    fn a_reply_is_a_setup_or_a_reason() {
        let seen = reply(
            r#"{"ok":true,"folder":"/p","branches":["main"],"branch":"main","checks":["npm test"],"saved":null}"#,
        )
        .unwrap();
        assert_eq!((seen.folder.as_str(), seen.config), ("/p", None));
        assert_eq!(seen.checks, ["npm test"]);
        assert_eq!(
            reply(r#"{"ok":false,"why":"No.","top":"/p","check":1}"#),
            Err(Refusal {
                why: "No.".into(),
                top: Some("/p".into()),
                check: Some(1)
            })
        );
        assert!(reply("nonsense").is_err());
    }
}
