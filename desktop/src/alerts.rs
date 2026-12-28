//! What is news: from the list of runs as it was and as it is, the alerts that
//! are due and the ones that are over. Nothing is shown here.

// Nothing posts these yet.
#![cfg_attr(not(test), expect(dead_code))]

use factory_client::{Run, RunState};
use factory_ui::visible_line;

/// One time a run waits for the person. The same one never alerts twice.
#[derive(Debug, Clone, PartialEq)]
pub struct Wait {
    pub run: String,
    pub state: RunState,
    pub attempt: u32,
    /// The commit to approve; none for a run that needs attention.
    pub sha: Option<String>,
}

/// What one alert says and where it leads. It has no other action.
#[derive(Debug, Clone, PartialEq)]
pub enum Alert {
    /// Opens the run.
    Run {
        wait: Wait,
        title: &'static str,
        body: String,
    },
    /// Too many to tell one by one: opens the list.
    Many { waits: Vec<Wait>, title: String },
}

#[derive(Debug, Default, PartialEq)]
pub struct News {
    pub due: Vec<Alert>,
    /// Their alerts are to be taken back.
    pub over: Vec<Wait>,
}

/// More than this many due together are one alert.
const ONE_BY_ONE: usize = 3;
/// About as much of a run's title as an alert shows.
const BODY: usize = 120;

fn wait(run: &Run) -> Option<(Wait, &'static str)> {
    let (title, sha) = match run.state {
        RunState::AwaitingApproval => ("Waiting for your approval", run.head_sha.clone()),
        RunState::NeedsAttention => ("Needs your attention", None),
        _ => return None,
    };
    let wait = Wait {
        run: run.id.clone(),
        state: run.state,
        attempt: run.attempt,
        sha,
    };
    Some((wait, title))
}

/// The run's title on one line, with nothing in it that hides or reorders.
fn body(title: &str) -> String {
    let mut body = String::new();
    let mut length = 0;
    for c in title.chars() {
        // One character at a time, so that the cut never splits what is
        // written out for one.
        let shown = visible_line(c.encode_utf8(&mut [0; 4]));
        length += shown.chars().count();
        if length > BODY {
            body.push('…');
            break;
        }
        body.push_str(&shown);
    }
    body
}

/// `before` is the last list that was had, kept while the service cannot be
/// reached; none after a start or a change of project, when nothing is news.
pub fn news(before: Option<&[Run]>, now: &[Run]) -> News {
    let Some(before) = before else {
        return News::default();
    };
    let were: Vec<Wait> = before.iter().filter_map(wait).map(|w| w.0).collect();
    let are: Vec<(Wait, &'static str, &Run)> = now
        .iter()
        .filter_map(|run| wait(run).map(|(wait, title)| (wait, title, run)))
        .collect();
    let over = were
        .iter()
        .filter(|old| !are.iter().any(|(new, ..)| new == *old))
        .cloned()
        .collect();
    let new: Vec<_> = are.iter().filter(|(new, ..)| !were.contains(new)).collect();
    let due = if new.len() > ONE_BY_ONE {
        vec![Alert::Many {
            waits: new.iter().map(|(wait, ..)| wait.clone()).collect(),
            title: format!("{} runs are waiting for you", are.len()),
        }]
    } else {
        new.iter()
            .map(|(wait, title, run)| Alert::Run {
                wait: wait.clone(),
                title,
                body: body(&run.title),
            })
            .collect()
    };
    News { due, over }
}

#[cfg(test)]
mod tests {
    use super::*;
    use RunState::{AwaitingApproval as Approval, Building, NeedsAttention as Attention};
    use serde_json::json;

    fn run(id: &str, state: RunState) -> Run {
        let mut run: Run = serde_json::from_value(json!({
            "id": id, "title": "Do it", "description": "secret request", "state": "QUEUED",
            "attempt": 1, "triesUsed": 1, "baseSha": null, "branch": "factory/x",
            "worktreePath": "/secret/path", "headSha": "a", "checkedSha": null,
            "reviewedSha": null, "approvedSha": null, "feedback": "secret feedback",
            "reason": "secret reason", "createdAt": "", "updatedAt": "",
        }))
        .unwrap();
        run.state = state;
        run
    }

    fn step(before: &[Run], now: &[Run]) -> (usize, usize) {
        let news = news(Some(before), now);
        (news.due.len(), news.over.len())
    }

    #[test]
    fn the_first_list_is_no_news() {
        let now = [run("r", Approval), run("s", Attention)];
        assert_eq!(news(None, &now), News::default());
    }

    #[test]
    fn a_run_that_enters_a_wait_is_news_once() {
        let waiting = [run("r", Approval)];
        for before in [&[][..], &[run("r", Building)]] {
            assert_eq!(step(before, &waiting), (1, 0));
        }
        assert_eq!(step(&waiting, &waiting), (0, 0));
        // The service's other changes to a waiting run are none.
        let mut touched = run("r", Approval);
        touched.updated_at = "later".into();
        touched.reason = Some("other".into());
        assert_eq!(step(&waiting, &[touched]), (0, 0));
        for state in [
            RunState::Queued,
            Building,
            RunState::Checking,
            RunState::Reviewing,
            RunState::Publishing,
            RunState::Done,
            RunState::Cancelled,
            RunState::Other,
        ] {
            assert_eq!(step(&[], &[run("r", state)]), (0, 0), "{state:?}");
        }
    }

    #[test]
    fn rejected_and_waiting_again_is_a_second_alert() {
        let first = [run("r", Approval)];
        let rebuilt = [run("r", Building)];
        let mut again = run("r", Approval);
        again.attempt = 2;
        assert_eq!(step(&first, &rebuilt), (0, 1));
        assert_eq!(step(&rebuilt, &[again.clone()]), (1, 0));
        // Also when the list in between was never had.
        assert_eq!(step(&first, &[again]), (1, 1));
        let mut other_commit = run("r", Approval);
        other_commit.head_sha = Some("b".into());
        assert_eq!(step(&first, &[other_commit]), (1, 1));
        // A commit is no part of needing attention.
        let mut other_commit = run("r", Attention);
        other_commit.head_sha = Some("b".into());
        assert_eq!(step(&[run("r", Attention)], &[other_commit]), (0, 0));
    }

    #[test]
    fn a_wait_that_ended_or_whose_run_is_gone_is_over() {
        for state in [Approval, Attention] {
            let before = [run("r", state)];
            let over = news(Some(&before), &[]).over;
            assert_eq!(over, [wait(&before[0]).unwrap().0]);
            assert_eq!(step(&before, &[run("r", RunState::Cancelled)]), (0, 1));
        }
        assert_eq!(step(&[run("r", Approval)], &[run("r", Attention)]), (1, 1));
    }

    #[test]
    fn more_than_three_at_once_are_one_alert_that_says_how_many_wait() {
        let old = run("old", Attention);
        let mut now = vec![old.clone()];
        now.extend(["a", "b", "c"].map(|id| run(id, Approval)));
        assert_eq!(step(std::slice::from_ref(&old), &now), (3, 0));
        now.push(run("d", Attention));
        let due = news(Some(&[old]), &now).due;
        let [Alert::Many { waits, title }] = &due[..] else {
            panic!("{due:?}");
        };
        assert_eq!(waits.len(), 4);
        assert_eq!(title, "5 runs are waiting for you");
    }

    #[test]
    fn an_alert_says_our_sentence_and_the_runs_title_and_nothing_else() {
        for (state, sentence) in [
            (Approval, "Waiting for your approval"),
            (Attention, "Needs your attention"),
        ] {
            let due = news(Some(&[]), &[run("r", state)]).due;
            let [Alert::Run { wait, title, body }] = &due[..] else {
                panic!("{due:?}");
            };
            assert_eq!(
                (wait.run.as_str(), *title, body.as_str()),
                ("r", sentence, "Do it")
            );
            assert!(!format!("{due:?}").contains("secret"));
        }
    }

    #[test]
    fn a_hostile_title_stays_one_short_honest_line() {
        assert_eq!(
            body("a\nb\r\tc\u{2028}\u{202E}d\u{200B}"),
            "a\\u{000A}b\\u{000D}\\u{0009}c\\u{2028}\\u{202E}d\\u{200B}"
        );
        assert_eq!(body(&"é".repeat(120)), "é".repeat(120));
        assert_eq!(body(&"😀".repeat(10_000)), format!("{}…", "😀".repeat(120)));
        // What is written out for a character is there whole or not at all.
        let cut = body(&"\u{202E}".repeat(10_000));
        assert_eq!(cut, format!("{}…", "\\u{202E}".repeat(15)));
    }
}
