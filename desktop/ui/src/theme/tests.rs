use super::*;

#[test]
fn a_bad_colour_names_the_file_and_key() {
    for (text, key) in [
        (r##"{"background":"#12"}"##, "background"),
        (r##"{"colors":{"muted":"blue"}}"##, "colors.muted"),
        (
            r##"{"colors":{"future_key":"#zzzzzz"}}"##,
            "colors.future_key",
        ),
        (r##"{"ansi":["#000"]}"##, "ansi"),
        (r##"{"cursor":7}"##, "cursor"),
    ] {
        let error = Theme::parse("mine", text).unwrap_err();
        assert!(
            error.starts_with("mine.json: ") && error.contains(key),
            "{error}"
        );
    }
}

#[test]
fn all_three_colour_forms_load() {
    assert_eq!(parse_color("#abc"), parse_color("#aabbccff"));
    assert_eq!(parse_color("#aabbcc"), parse_color("#aabbccff"));
    assert_eq!(parse_color("aabbcc"), None);
    assert_eq!(parse_color("#+1234a"), None);
}

#[test]
fn missing_colours_come_from_the_built_in_theme_of_that_appearance() {
    // But for the two colours that follow the accent.
    let following = |mut c: Colors| {
        (c.waiting, c.waiting_foreground) = (c.accent, c.accent_foreground);
        c
    };
    let dark = Theme::parse("d", "{}").unwrap();
    assert_eq!(dark.colors, following(builtin_base(Appearance::Dark)));
    let light = Theme::parse(
        "l",
        r##"{"appearance":"light","colors":{"accent":"#f00"}}"##,
    )
    .unwrap();
    let mut expected = builtin_base(Appearance::Light);
    expected.accent = parse_color("#f00").unwrap();
    assert_eq!(light.colors, following(expected));
}

#[test]
fn a_hyperox_palette_file_keeps_its_own_look() {
    let theme = Library::shipped().get("atom-one-dark").unwrap().clone();
    assert_eq!(theme.appearance, Appearance::Dark);
    assert_eq!(theme.colors.surface, parse_color("#21252b").unwrap());
    assert_eq!(theme.colors.accent, parse_color("#61afef").unwrap());
}

#[test]
fn the_built_in_files_name_every_colour() {
    for text in [DARK, LIGHT] {
        let raw: Value = serde_json::from_str(text).unwrap();
        for key in Colors::KEYS {
            let given = raw["colors"].get(key).is_some()
                || matches!(*key, "code_foreground" | "selection" | "cursor");
            assert!(given, "{key}");
        }
    }
}

#[test]
fn unknown_keys_survive_a_save() {
    let text = r##"{"name":"Mine","later":{"a":1},"colors":{"glow":"#123456"}}"##;
    let saved = Theme::parse("mine", text).unwrap().to_json();
    let saved: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(saved, serde_json::from_str::<Value>(text).unwrap());
}

#[test]
fn the_setting_picks_by_appearance_and_survives_a_missing_theme() {
    let library = Library::shipped();
    let mut choice = Choice {
        light: "soft-pop".into(),
        dark: "gone".into(),
        ..Choice::default()
    };
    assert_eq!(library.pick(&choice, Appearance::Light).id, "soft-pop");
    assert_eq!(
        library.pick(&choice, Appearance::Dark).id,
        brand::DEFAULT_DARK_THEME
    );
    choice.follow_system = false;
    choice.fixed = "voltage".into();
    assert_eq!(library.pick(&choice, Appearance::Light).id, "voltage");
}

#[test]
fn a_users_file_cannot_replace_a_built_in_theme() {
    let folder = std::env::temp_dir().join(format!("factory-themes-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    for (name, text) in [("factory-dark", "{}"), ("mine", "{}"), ("broken", "[")] {
        std::fs::write(folder.join(format!("{name}.json")), text).unwrap();
    }
    let mut library = Library::shipped();
    let errors = library.load_folder(&folder);
    std::fs::remove_dir_all(&folder).unwrap();
    assert!(library.get("mine").is_some() && library.get("broken").is_none());
    assert_eq!(errors.len(), 2, "{errors:?}");
}

/// Every ground text is drawn on: the frame and its parts, a chosen row,
/// code, and a diff's added and removed rows (drawn as in `code.rs`).
fn grounds(c: &Colors) -> [(&'static str, Hsla); 9] {
    [
        ("chrome", c.chrome),
        ("canvas", c.canvas),
        ("surface", c.surface),
        ("raised", c.raised),
        ("popover", c.popover),
        ("selected", c.selected),
        ("code", c.background),
        ("added row", mix(c.background, c.ansi[2], 0.18)),
        ("removed row", mix(c.background, c.ansi[1], 0.18)),
    ]
}

#[test]
fn our_two_themes_are_readable() {
    let library = Library::shipped();
    for id in [brand::DEFAULT_DARK_THEME, brand::DEFAULT_LIGHT_THEME] {
        let c = library.get(id).unwrap().colors;
        let check = |what: &str, on: &str, colour: Hsla, under: Hsla, needs: f32| {
            let ratio = contrast(colour, under);
            assert!(ratio >= needs, "{id} {what} on {on}: {ratio:.2}");
        };
        for (on, under) in grounds(&c) {
            for (what, text) in [
                ("foreground", c.foreground),
                ("code", c.code_foreground),
                ("muted", c.muted),
                ("dim", c.dim),
                ("accent", c.accent),
                ("waiting", c.waiting),
                ("working", c.working),
                ("blocked", c.blocked),
                ("done", c.done),
                ("idle", c.idle),
                ("unknown", c.unknown),
            ] {
                check(what, on, text, under, 4.5);
            }
            check("control edge", on, c.input, under, 3.0);
        }
        check("text", "accent", c.accent_foreground, c.accent, 4.5);
        check("text", "state pill", c.waiting_foreground, c.waiting, 4.5);
        check("text", "solid", c.solid_foreground, c.solid, 4.5);
        for (on, under) in [
            ("chrome", c.chrome),
            ("canvas", c.canvas),
            ("surface", c.surface),
        ] {
            check("focus ring", on, c.ring, under, 3.0);
        }
    }
}

/// A theme file a person made before `waiting` was a colour: every colour it
/// names is the one used, and what waits looks as it did, in its accent.
#[test]
fn a_file_from_before_the_new_keys_looks_the_same() {
    let old = r##"{
        "name": "Mine", "appearance": "dark",
        "background": "#0f1012", "foreground": "#d4d6db",
        "selection": "#2f4a78", "cursor": "#ececef",
        "colors": {
            "background": "#0f1012", "foreground": "#ececef", "surface": "#1b1d21",
            "canvas": "#141518", "chrome": "#0f1012", "popover": "#222429",
            "raised": "#26282e", "hover": "#ffffff10", "selected": "#ffffff1a",
            "border": "#30333a", "input": "#6a6f7a", "muted": "#a3a7b0", "dim": "#6c707a",
            "accent": "#8ab0ff", "accent_foreground": "#0e1220", "solid": "#ececef",
            "solid_foreground": "#141518", "ring": "#8ab0ff", "working": "#e5c07b",
            "blocked": "#f0837a", "done": "#7fcf8f", "idle": "#8b909a", "unknown": "#8b909a"
        }
    }"##;
    let c = Theme::parse("mine", old).unwrap().colors;
    let raw: Value = serde_json::from_str(old).unwrap();
    let mut expected = c;
    for (key, value) in raw["colors"].as_object().unwrap() {
        expected.set(key, parse_color(value.as_str().unwrap()).unwrap());
    }
    assert_eq!(c, expected);
    assert_eq!(c.code_foreground, parse_color("#d4d6db").unwrap());
    assert_eq!(c.waiting, parse_color("#8ab0ff").unwrap());
    assert_eq!(c.waiting_foreground, parse_color("#0e1220").unwrap());

    let new = old.replace(r##""dim""##, r##""waiting": "#ffc95c", "dim""##);
    let c = Theme::parse("mine", &new).unwrap().colors;
    assert_eq!(c.waiting, parse_color("#ffc95c").unwrap());
}

/// The HyperOx files are loaded unchanged, so their faint secondary colours
/// are theirs. Their body text still has to be readable.
#[test]
fn every_shipped_theme_has_readable_body_text() {
    for theme in Library::shipped().all() {
        let c = theme.colors;
        for (ground, under) in [
            ("canvas", c.canvas),
            ("surface", c.surface),
            ("chrome", c.chrome),
        ] {
            let ratio = contrast(c.foreground, under);
            assert!(ratio >= 4.5, "{} {ground}: {ratio:.2}", theme.id);
        }
    }
}

#[test]
fn only_small_regular_files_are_read_as_themes() {
    let folder = std::env::temp_dir().join(format!("factory-theme-files-{}", std::process::id()));
    std::fs::create_dir_all(folder.join("folder.json")).unwrap();
    std::fs::write(folder.join("huge.json"), " ".repeat((1 << 20) + 1)).unwrap();
    let mut library = Library::shipped();
    let shipped = library.all().len();
    let errors = library.load_folder(&folder);
    std::fs::remove_dir_all(&folder).unwrap();
    assert_eq!(library.all().len(), shipped);
    assert_eq!(
        errors,
        [
            "folder.json: not a regular file",
            "huge.json: larger than 1 MB"
        ]
    );
}

/// Whatever a theme file says, what is read before a decision can be read.
#[test]
fn what_decides_is_readable_in_every_theme() {
    let one = "#26282e";
    let keys: Vec<String> = Colors::KEYS
        .iter()
        .map(|key| format!("\"{key}\":\"{one}\""))
        .collect();
    let hostile = format!(
        "{{\"appearance\":\"dark\",\"colors\":{{{}}}}}",
        keys.join(",")
    );
    let mut themes = vec![Theme::parse("hostile", &hostile).expect("it loads")];
    themes.extend(Library::shipped().all().iter().cloned());
    for theme in themes {
        let c = theme.colors;
        for (ink, ground) in [
            (c.foreground, c.raised),
            (c.blocked, c.raised),
            (c.done, c.raised),
            (c.muted, c.raised),
            (c.foreground, c.surface),
            (c.blocked, c.surface),
            (c.foreground, c.popover),
            (c.muted, c.popover),
            (c.accent_foreground, c.accent),
        ] {
            let ground = solid(ground);
            let seen = contrast(readable(ink, ground, c.foreground), ground);
            assert!(seen >= 4.5, "{}: {seen:.2}", theme.id);
            // What could be read is left as the theme has it.
            if contrast(ink, ground) >= 4.5 {
                assert_eq!(readable(ink, ground, c.foreground), ink);
            }
        }
    }
}
