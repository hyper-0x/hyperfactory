//! What the app itself remembers, in its data folder.

use std::{
    io,
    path::{Path, PathBuf},
};

use factory_ui::{brand, theme::Choice};
use serde_json::{Map, Value};

/// `FACTORY_APP_DATA`, or the system's place for an app's data.
pub fn folder() -> PathBuf {
    let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
    if let Some(set) = var("FACTORY_APP_DATA") {
        return set.into();
    }
    let home = PathBuf::from(var("HOME").unwrap_or_default());
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else if cfg!(windows) {
        var("APPDATA").map_or(home, PathBuf::from)
    } else {
        var("XDG_CONFIG_HOME").map_or_else(|| home.join(".config"), PathBuf::from)
    };
    base.join(brand::BUNDLE_ID)
}

const FILE: &str = "settings.json";

/// What the file holds; nothing if there is none. A file that is there and is
/// not a JSON object is an error: it is the person's to repair, not ours to
/// replace.
fn read(folder: &Path) -> io::Result<Map<String, Value>> {
    let path = folder.join(FILE);
    let damaged = |why: String| io::Error::other(format!("{} {why}", path.display()));
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| damaged(format!("is damaged: {e}"))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(damaged(format!("cannot be read: {e}"))),
    }
}

/// The chosen theme, and what is wrong with the file if it could not be read.
pub fn theme(folder: &Path) -> (Choice, Option<String>) {
    match read(folder) {
        Ok(mut all) => {
            let theme = all.remove("theme").unwrap_or_default();
            (serde_json::from_value(theme).unwrap_or_default(), None)
        }
        Err(error) => (Choice::default(), Some(error.to_string())),
    }
}

/// The project folder that was open last.
pub fn project(folder: &Path) -> Option<String> {
    Some(read(folder).ok()?.get("project")?.as_str()?.to_owned())
}

/// Whether the person is to be told when a run waits for them: yes, unless
/// the file says `false`.
#[cfg_attr(not(test), expect(dead_code))] // Nothing posts alerts yet.
pub fn alerts(folder: &Path) -> bool {
    let said = read(folder)
        .ok()
        .and_then(|all| all.get("alerts")?.as_bool());
    said.unwrap_or(true)
}

#[cfg_attr(not(test), expect(dead_code))] // Nothing switches them yet.
pub fn save_alerts(folder: &Path, on: bool) -> io::Result<()> {
    save(folder, "alerts", on.into())
}

pub fn save_theme(folder: &Path, choice: &Choice) -> io::Result<()> {
    save(folder, "theme", serde_json::to_value(choice)?)
}

pub fn save_project(folder: &Path, project: &str) -> io::Result<()> {
    save(folder, "project", project.into())
}

/// Keys this version does not know stay in the file. Written beside it first
/// and then moved over it, so the file is never half there.
fn save(folder: &Path, key: &str, value: Value) -> io::Result<()> {
    let mut all = read(folder)?;
    all.insert(key.to_owned(), value);
    std::fs::create_dir_all(folder)?;
    let new = folder.join(format!("{FILE}.{}.new", std::process::id()));
    std::fs::write(&new, format!("{:#}\n", Value::Object(all)))?;
    std::fs::rename(&new, folder.join(FILE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_file_is_reported_and_left_alone() {
        let folder = std::env::temp_dir().join(format!("factory-settings-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join(FILE);

        let choice = Choice {
            follow_system: false,
            ..Default::default()
        };
        std::fs::write(&file, "{\"other\": 1}").unwrap();
        assert_eq!(project(&folder), None);
        save_theme(&folder, &choice).unwrap();
        save_project(&folder, "/a \"b\"").unwrap();
        assert_eq!(project(&folder).as_deref(), Some("/a \"b\""));
        let saved = std::fs::read_to_string(&file).unwrap();
        assert!(saved.contains("\"other\": 1"), "{saved}");
        assert!(theme(&folder) == (choice.clone(), None));

        std::fs::write(&file, "{\"theme\": ").unwrap();
        assert!(theme(&folder).1.unwrap().contains("is damaged"));
        assert!(save_theme(&folder, &choice).is_err());
        assert!(save_project(&folder, "/a").is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"theme\": ");
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn alerts_are_on_unless_the_file_says_off() {
        let folder = std::env::temp_dir().join(format!("factory-alerts-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join(FILE);

        assert!(alerts(&folder), "no file");
        for said in [
            "{}",
            "{\"alerts\": \"false\"}",
            "{\"alerts\": 0}",
            "{\"alerts\": null}",
        ] {
            std::fs::write(&file, said).unwrap();
            assert!(alerts(&folder), "{said}");
        }
        std::fs::write(&file, "{\"other\": 1, \"project\": \"/a\"}").unwrap();
        save_alerts(&folder, false).unwrap();
        assert!(!alerts(&folder));
        assert_eq!(project(&folder).as_deref(), Some("/a"));
        let saved = std::fs::read_to_string(&file).unwrap();
        assert!(saved.contains("\"other\": 1"), "{saved}");
        save_alerts(&folder, true).unwrap();
        assert!(alerts(&folder));

        std::fs::write(&file, "{\"alerts\": fal").unwrap();
        assert!(alerts(&folder));
        assert!(save_alerts(&folder, false).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"alerts\": fal");
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
