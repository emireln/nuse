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

pub(crate) fn log_file(kind: &str) -> Result<File, String> {
    let root = std::env::var_os("LOCALAPPDATA").ok_or("file")?;
    let dir = PathBuf::from(root).join("Nuse").join("logs");
    fs::create_dir_all(&dir).map_err(|_| "file")?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "file")?
        .as_millis();
    File::create(dir.join(format!("nuse_{kind}_{stamp}.log"))).map_err(|_| "file".into())
}

pub(crate) fn upgrade_all() -> Result<bool, String> {
    let mut log = log_file("packages")?;
    let output = crate::windows_command("winget.exe")
        .args([
            "upgrade",
            "--all",
            "--accept-package-agreements",
            "--accept-source-agreements",
            "--disable-interactivity",
            "--silent",
        ])
        .output()
        .map_err(|_| "winget")?;
    log.write_all(&output.stdout).map_err(|_| "file")?;
    log.write_all(&output.stderr).map_err(|_| "file")?;
    let code = output.status.code();
    successful(code)
        .then_some(matches!(code, Some(1641 | 3010)))
        .ok_or_else(|| "packageFailed".into())
}

pub(crate) fn chocolatey(action: &str, entries: &[&CatalogEntry]) -> Result<bool, String> {
    let command = match action {
        "choco-install" => "install",
        "choco-uninstall" => "uninstall",
        "choco-upgrade" | "choco-all" => "upgrade",
        _ => return Err("selection".into()),
    };
    let mut ids = std::collections::BTreeSet::new();
    for entry in entries {
        let id = entry.choco.as_deref().ok_or("selection")?;
        if id.eq_ignore_ascii_case("all")
            || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        {
            return Err("selection".into());
        }
        ids.insert(id);
    }
    if action == "choco-all" {
        ids.insert("all");
    }
    let exe = crate::windows_jobs::program_data()?.join("chocolatey/bin/choco.exe");
    if !exe.is_file() {
        return Err("chocoMissing".into());
    }
    let packages = ids.into_iter().collect::<Vec<_>>().join(" ");
    let installed_only = if action == "choco-upgrade" {
        " --skip-if-not-installed"
    } else {
        ""
    };
    let args = format!("{command} {packages} --yes --no-progress{installed_only}");
    let mut log = log_file("chocolatey")?;
    let code = crate::windows_jobs::launch_elevated(&exe, &args)?;
    let _ = writeln!(
        log,
        "{action} {packages}: {code} (Chocolatey also keeps its own logs)"
    );
    match code {
        0 | 2 => Ok(false),
        1641 | 3010 => Ok(true),
        _ => Err("packageFailed".into()),
    }
}

pub(crate) fn installed() -> Result<Vec<String>, String> {
    let directory = tempfile::tempdir().map_err(|_| "file")?;
    let path = directory.path().join("apps.json");
    let status = crate::windows_command("winget.exe")
        .args(["export", "--output"])
        .arg(&path)
        .args(["--accept-source-agreements", "--disable-interactivity"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| "winget")?;
    if !status.success() {
        return Err("scanFailed".into());
    }
    let source = fs::read_to_string(path).map_err(|_| "scanFailed")?;
    let data: serde_json::Value =
        serde_json::from_str(source.trim_start_matches('\u{feff}')).map_err(|_| "scanFailed")?;
    let sources = data["Sources"].as_array().ok_or("scanFailed")?;
    let mut installed = HashSet::new();
    for source in sources {
        if let Some(packages) = source["Packages"].as_array() {
            installed.extend(packages.iter().filter_map(|package| {
                package["PackageIdentifier"]
                    .as_str()
                    .map(str::to_ascii_lowercase)
            }));
        }
    }
    Ok(crate::catalog()
        .iter()
        .filter(|entry| entry.section == "apps")
        .filter(|entry| {
            entry
                .winget
                .as_deref()
                .and_then(|ids| ids.rsplit(';').next())
                .map(str::trim)
                .map(|id| id.strip_prefix("msstore:").unwrap_or(id))
                .is_some_and(|id| installed.contains(&id.to_ascii_lowercase()))
        })
        .map(|entry| entry.id.clone())
        .collect())
}

// WinGet runs as the current user so it can manage user-scoped packages.
pub(crate) fn run(
    app: Option<&AppHandle>,
    entries: &[&CatalogEntry],
    requested: &str,
) -> Result<bool, String> {
    let uninstall = requested == "uninstall";
    let packages = if requested == "reinstall" {
        entries
            .iter()
            .map(|entry| {
                let id = entry.settings.store.as_ref().ok_or("selection")?;
                Ok(Package {
                    catalog_id: entry.id.clone(),
                    source: "msstore",
                    id: id.clone(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?
    } else {
        package_plan(entries, uninstall || requested == "upgrade-selected")?
    };
    if packages.is_empty() {
        return Ok(false);
    }
    let mut log = log_file("packages")?;
    let mut failed = false;
    let mut restart = false;
    for (index, package) in packages.iter().enumerate() {
        if let Some(app) = app {
            let _ = app.emit(
                "nuse-package-progress",
                Progress {
                    id: package.catalog_id.clone(),
                    index: index + 1,
                    total: packages.len(),
                },
            );
        }
        let action = match requested {
            "uninstall" => "uninstall",
            "upgrade-selected" => "upgrade",
            _ => "install",
        };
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
                restart |= matches!(code, Some(1641 | 3010));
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
        Ok(restart)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(id: &str, winget: &str) -> CatalogEntry {
        CatalogEntry {
            id: id.into(),
            section: "apps".into(),
            settings: Default::default(),
            winget: Some(winget.into()),
            choco: None,
            local_only: false,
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
