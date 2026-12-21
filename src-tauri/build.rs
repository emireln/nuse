fn main() {
    println!("cargo:rerun-if-env-changed=NUSE_RELEASE_VERSION");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let config: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string("tauri.conf.json").expect("read Tauri configuration"),
    )
    .expect("parse Tauri configuration");
    let overlay = std::env::var("TAURI_CONFIG").ok().map(|value| {
        serde_json::from_str::<serde_json::Value>(&value).expect("parse Tauri overlay")
    });
    let version = std::env::var("NUSE_RELEASE_VERSION")
        .ok()
        .or_else(|| {
            overlay
                .as_ref()
                .and_then(|value| value["version"].as_str())
                .map(str::to_owned)
        })
        .or_else(|| config["version"].as_str().map(str::to_owned))
        .expect("missing app version");
    let parts: Vec<_> = version.split('.').collect();
    assert!(
        parts.len() == 3
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())),
        "invalid app version"
    );
    println!("cargo:rustc-env=NUSE_APP_VERSION={version}");
    tauri_build::build();
}
