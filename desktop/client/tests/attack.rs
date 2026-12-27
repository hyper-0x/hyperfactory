//! The service's real replies (test/attack-surrogate.test.ts with OUT) as the client reads them.
use factory_client::{RunDetail, State};

#[test]
#[ignore = "needs OUT: the folder that test/attack-surrogate.test.ts wrote its replies to"]
fn real_replies_can_be_read() {
    let folder = std::env::var("OUT").expect("OUT");
    let mut bad = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        let mut text = std::fs::read(&path).unwrap();
        text.truncate(64 << 20); // http.rs: MAX_REPLY
        let error = if path.extension().unwrap() == "run" {
            serde_json::from_slice::<RunDetail>(&text).err()
        } else {
            serde_json::from_slice::<State>(&text).err()
        };
        bad.extend(error.map(|e| format!("{}: {e}", path.file_name().unwrap().display())));
    }
    assert!(bad.is_empty(), "{bad:#?}");
}
