use gpui::px;

use super::{CHUNK, CONTINUED, Colors, Diff, Kind, Row, copied, keeps_wheel, rows};
use crate::theme::{self, Library, Theme, contrast};

fn diff_rows(text: &str) -> Vec<Row> {
    let mut diff = Diff::default();
    rows(text, |line| diff.kind(line))
}

fn all(rows: &[Row]) -> String {
    copied(
        rows,
        ((0, 0), (rows.len() - 1, rows[rows.len() - 1].text.len())),
    )
}

#[test]
fn plus_and_minus_runs_inside_a_hunk_are_changes_not_headers() {
    use Kind::{Added, Context, Header, Hunk, Removed, Text};
    let text = "diff --git a/a.c b/a.c\nindex 1..2 100644\n--- a/a.c\n+++ b/a.c\n\
                @@ -1,3 +1,3 @@ int main\n x\n--- counter;\n+++ counter;\n y\n\
                \\ No newline at end of file\n\
                diff --git a/b b/b\nnew file mode 100644\n--- /dev/null\n+++ b/b\n\
                @@ -0,0 +1 @@\n+++i;\n";
    let kinds: Vec<Kind> = diff_rows(text).iter().map(|r| r.kind).collect();
    assert_eq!(
        kinds,
        [
            Header, Header, Header, Header, Hunk, Context, Removed, Added, Context, Text, Header,
            Header, Header, Header, Hunk, Added
        ]
    );
}

#[test]
fn a_long_diff_is_all_there() {
    let mut text = "diff --git a/a b/a\n@@ -0,0 +1,3000 @@\n".to_owned();
    for n in 0..3000 {
        text.push_str(&format!("+line {n}\n"));
    }
    let rows = diff_rows(&text);
    assert_eq!(rows.len(), 3002);
    assert!(rows[2..].iter().all(|r| r.kind == Kind::Added));
    assert_eq!(all(&rows) + "\n", text);
}

#[test]
fn an_enormous_line_is_drawn_in_parts_and_copied_as_one() {
    let line = format!("+{}é中{}", "a".repeat(CHUNK * 2), "hidden();");
    let text = format!("@@ -0,0 +1 @@\n{line}\n");
    let rows = diff_rows(&text);
    assert_eq!(rows.len(), 4);
    assert!(rows[1..].iter().all(|r| r.kind == Kind::Added));
    assert_eq!(all(&rows) + "\n", text);
}

#[test]
fn a_part_of_the_text_is_copied_as_it_is_shown() {
    let rows = rows("one\n\ttwo\u{202E}\nthree", |_| Kind::Text);
    assert_eq!(copied(&rows, ((0, 1), (2, 3))), "ne\n\ttwo\\u{202E}\nthr");
}

#[test]
fn lines_with_right_to_left_letters_are_marked() {
    let rows = rows("a = 1\nb = \u{05D0}", |_| Kind::Text);
    let marked: Vec<bool> = rows.iter().map(|r| r.right_to_left).collect();
    assert_eq!(marked, [false, true]);
}

#[test]
fn the_services_cut_marker_stands_out() {
    let rows = diff_rows("@@ -1,9 +1,9 @@\n a\n[diff cut: only the first 9 characters are shown]");
    assert_eq!(rows[2].kind, Kind::Warning);
}

#[test]
fn the_box_keeps_the_wheel_until_its_end_is_drawn() {
    let (down, up) = (px(-40.), px(40.));
    // At what looks like the bottom, but the end has not been drawn.
    assert!(keeps_wheel(down, px(90_000.), false));
    assert!(!keeps_wheel(down, px(90_000.), true));
    assert!(keeps_wheel(up, px(10.), true));
    assert!(!keeps_wheel(up, px(0.), false));
}

/// Attack: a line broken into rows at a fixed length lets the agent choose what
/// the next row starts with, and that row is drawn as a line of its own.
#[test]
fn x1_the_rest_of_a_long_line_does_not_look_like_a_line_of_its_own() {
    let gate = "+    if (!isAdmin(user)) deny();";
    let forged = format!("+// {}{gate}", "licence ".repeat(CHUNK / 8 + 1));
    let forged = format!("{}{gate}", &forged[..CHUNK]);
    let forged = diff_rows(&format!("@@ -0,0 +1 @@\n{forged}\n"));
    let honest = diff_rows(&format!("@@ -0,0 +1 @@\n{gate}\n"));
    let (rest, own) = (&forged[2], &honest[1]);
    assert!(rest.joins, "it is the end of a comment");
    // The column, then the text.
    let drawn = |r: &Row| (r.mark(0), r.text[r.sign_len()..].to_owned());
    assert_eq!(drawn(own), ("+", gate[1..].to_owned()));
    assert_eq!(drawn(rest), (CONTINUED, gate.to_owned()));
}

#[test]
fn x3_two_unreadable_bytes_are_not_drawn_alike() {
    // What the service makes of the bytes FF and FE.
    let rows = diff_rows("@@ -1 +1 @@\n-k = \u{FFFD}\n+k = \u{FFFD}\n");
    assert!(!rows[1].escapes.is_empty(), "U+FFFD is not marked");
}

#[test]
fn only_the_first_row_of_a_line_has_its_sign() {
    let long = "x".repeat(10_000_000);
    let text =
        format!("@@ -1,2 +1,3 @@\n \tkept\n-\t+not added\n+\u{05D0} -not removed\n+{long}\n");
    let rows = diff_rows(&text);
    let drawn: Vec<(&str, &str)> = rows[1..5]
        .iter()
        .map(|r| (r.mark(0), &r.text[r.sign_len()..]))
        .collect();
    assert_eq!(
        drawn,
        [
            ("", "\tkept"),
            ("-", "\t+not added"),
            ("+", "\u{05D0} -not removed"),
            ("+", &long[..CHUNK - 1]),
        ]
    );
    for row in &rows[1..] {
        assert_eq!(row.mark(1), CONTINUED);
    }
    assert!(
        rows[5..]
            .iter()
            .all(|r| r.mark(0) == CONTINUED && r.sign_len() == 0)
    );
    assert_eq!(all(&rows) + "\n", text);
}

#[test]
fn a_log_keeps_its_first_character() {
    let rows = rows(" indented\n+plus", |_| Kind::Text);
    assert!(
        rows.iter()
            .all(|r| r.sign_len() == 0 && r.mark(0).is_empty())
    );
}

/// A theme of the user's own may give text and ground one colour. The change
/// and the log are read all the same, and a shipped theme is left as it is.
#[test]
fn no_theme_hides_a_row() {
    let kinds = [
        Kind::Text,
        Kind::Header,
        Kind::Hunk,
        Kind::Added,
        Kind::Removed,
        Kind::Context,
        Kind::Warning,
    ];
    let one = r##"{"appearance":"dark","background":"#0f1012","foreground":"#0f1012"}"##;
    let mine = Theme::parse("mine", one).expect("it loads");
    let shipped = Library::shipped();
    let mut ours = 0;
    for theme in std::iter::once(&mine).chain(shipped.all()) {
        let c = theme.colors;
        let our = theme.id.starts_with("factory-");
        ours += usize::from(our);
        let colors = Colors::of(&c, c.selection);
        for kind in kinds {
            let under = colors.under(kind);
            let marked = under.blend(colors.mark);
            for ground in [under, marked] {
                let ratio = contrast(colors.ink(ground), ground);
                assert!(ratio >= 4.5, "{} {kind:?}: {ratio:.2}", theme.id);
                // A mark on the warning's own red is the one pair of ours that
                // falls short (4.17 in the dark theme), and is mended too.
                if our && !(kind == Kind::Warning && ground == marked) {
                    assert_eq!(
                        colors.ink(ground),
                        c.code_foreground,
                        "{} {kind:?}",
                        theme.id
                    );
                }
            }
        }
        if our {
            let end = theme::solid(c.background).blend(c.surface);
            assert_eq!(
                theme::readable(c.muted, end, c.foreground),
                c.muted,
                "{}",
                theme.id
            );
            assert_eq!(colors.ground, c.background, "{}", theme.id);
        }
    }
    assert_eq!(ours, 2);
}
