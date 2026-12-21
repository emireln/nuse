use std::{
    collections::HashSet,
    fs::{self, File},
    io::Write,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::CatalogEntry;

#[derive(Debug, PartialEq, Eq)]
struct Package {
    catalog_id: String,
    source: &'static str,
    id: String,
}

#[derive(Clone, Serialize)]
struct Progress {
    id: String,
    index: usize,
    total: usize,
}

fn package_plan(entries: &[&CatalogEntry], uninstall: bool) -> Result<Vec<Package>, String> {
    let mut seen = HashSet::new();
    let mut packages = Vec::new();
    for entry in entries {
        if entry.section != "apps" {
            return Err("selection".into());
        }
        let raw = entry.winget.as_deref().ok_or("selection")?;
        let ids: Vec<_> = raw.split(';').map(str::trim).collect();
        let ids = if uninstall {
            &ids[ids.len() - 1..]
        } else {
            &ids[..]
        };
        for raw_id in ids {
            let (source, id) = match raw_id.strip_prefix("msstore:") {
                Some(id) => ("msstore", id),
                None => ("winget", *raw_id),
            };
            if !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
            {
                return Err("selection".into());
            }
            if seen.insert((source, id.to_ascii_lowercase())) {
                packages.push(Package {
                    catalog_id: entry.id.clone(),
                    source,
                    id: id.into(),
                });
            }
        }
    }
    Ok(packages)
}

fn successful(code: Option<i32>) -> bool {
    matches!(
        code,
        Some(0 | 1641 | 3010 | -1978334967 | -1978334965 | -1978335135 | -1978335189)
    )
}

fn log_file() -> Result<File, String> {
    let root = std::env::var_os("LOCALAPPDATA").ok_or("file")?;
    let dir = PathBuf::from(root).join("winutil").join("logs");
    fs::create_dir_all(&dir).map_err(|_| "file")?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "file")?
        .as_millis();
    File::create(dir.join(format!("nuse_packages_{stamp}.log"))).map_err(|_| "file".into())
}

// WinGet runs as the current user so it can manage user-scoped packages.
pub(crate) fn run(
    app: &AppHandle,
    entries: &[&CatalogEntry],
    uninstall: bool,
) -> Result<(), String> {
    let packages = package_plan(entries, uninstall)?;
    if packages.is_empty() {
        return Ok(());
    }
    let mut log = log_file()?;
    let mut failed = false;
    for (index, package) in packages.iter().enumerate() {
        let _ = app.emit(
            "nuse-package-progress",
            Progress {
                id: package.catalog_id.clone(),
                index: index + 1,
                total: packages.len(),
            },
        );
        let action = if uninstall { "uninstall" } else { "install" };
        let result = crate::windows_command("winget.exe")
            .args([
                action,
                "--id",
                &package.id,
                "--exact",
                "--source",
                package.source,
                "--accept-source-agreements",
                "--disable-interactivity",
                "--silent",
            ])
            .args(if uninstall {
                &[][..]
            } else {
                &["--accept-package-agreements"][..]
            })
            .output();
        match result {
            Ok(output) => {
                let code = output.status.code();
                let _ = writeln!(
                    log,
                    "{action} {} ({}) exit {code:?}",
                    package.id, package.source
                );
                for bytes in [&output.stdout, &output.stderr] {
                    let _ = writeln!(
                        log,
                        "{}",
                        String::from_utf8_lossy(&bytes[..bytes.len().min(16384)])
                    );
                }
                failed |= !successful(code);
            }
            Err(error) => {
                let _ = writeln!(log, "{action} {}: {error}", package.id);
                return Err("winget".into());
            }
        }
    }
    if failed {
        Err("packageFailed".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(id: &str, winget: &str) -> CatalogEntry {
        CatalogEntry {
            id: id.into(),
            section: "apps".into(),
            kind: "Selection".into(),
            winget: Some(winget.into()),
        }
    }

    #[test]
    fn plans_store_dependencies_and_uninstalls_only_the_main_package() {
        let first = app("WPFInstallA", "Example.Dependency; msstore:123ABC");
        let second = app("WPFInstallB", "Example.Dependency");
        let plan = package_plan(&[&first, &second], false).unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!((plan[1].source, plan[1].id.as_str()), ("msstore", "123ABC"));
        let removal = package_plan(&[&first], true).unwrap();
        assert_eq!(
            (removal[0].source, removal[0].id.as_str()),
            ("msstore", "123ABC")
        );
    }

    #[test]
    fn rejects_invalid_package_ids_and_checks_exit_codes() {
        assert!(package_plan(&[&app("bad", "--other-option")], false).is_err());
        assert!(package_plan(&[&app("bad", "Example & command")], false).is_err());
        assert!(successful(Some(0)) && successful(Some(3010)) && successful(Some(-1978335135)));
        assert!(!successful(Some(-1978335107)) && !successful(None));
    }

    #[test]
    fn every_catalog_app_has_a_valid_install_and_removal_plan() {
        let apps: Vec<_> = crate::catalog()
            .iter()
            .filter(|item| item.section == "apps")
            .collect();
        assert!(!apps.is_empty());
        assert!(package_plan(&apps, false).is_ok());
        assert!(package_plan(&apps, true).is_ok());
    }
}
