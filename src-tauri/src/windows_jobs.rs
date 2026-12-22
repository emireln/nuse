use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fs::File,
    io::Write,
    os::windows::{ffi::OsStrExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    ptr,
};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use windows_sys::core::GUID;
use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED},
    System::{
        Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED},
        SystemInformation::GetSystemDirectoryW,
        Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
    },
    UI::{
        Shell::{
            FOLDERID_ProgramData, IsUserAnAdmin, SHGetKnownFolderPath, ShellExecuteExW,
            SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
        },
        WindowsAndMessaging::SW_HIDE,
    },
};

const WORKER: &str = "--nuse-elevated-job";
const SCRIPT: &str = include_str!("windows_jobs.ps1");

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegistryChange {
    path: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    value: String,
    default: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ServiceChange {
    name: String,
    value: String,
    default: String,
}

#[derive(Default, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Settings {
    registry: Vec<RegistryChange>,
    services: Vec<ServiceChange>,
    features: Vec<String>,
    package: Option<String>,
    pub(crate) store: Option<String>,
    panel: Option<String>,
    operation: Option<String>,
    admin: bool,
    dns: Option<Vec<String>>,
    choice: Option<String>,
}

impl Settings {
    fn requires_admin(&self) -> bool {
        self.admin
            || !self.services.is_empty()
            || !self.features.is_empty()
            || self.registry.iter().any(|change| !current_user(change))
    }

    fn has_current_user_phase(&self) -> bool {
        self.panel.is_some()
            || self.package.is_some()
            || !self.requires_admin()
            || self.registry.iter().any(current_user)
    }

    fn reversible(&self) -> bool {
        (!self.registry.is_empty() || !self.services.is_empty() || !self.features.is_empty())
            && self.registry.iter().all(|change| change.default.is_some())
            && matches!(self.operation.as_deref(), None | Some("hibernate"))
    }
}

fn current_user(change: &RegistryChange) -> bool {
    change.path.starts_with("HKCU:\\")
}

pub(crate) fn validate(
    ids: &[String],
    action: &str,
) -> Result<Vec<&'static crate::CatalogEntry>, String> {
    if matches!(action, "upgrade" | "choco-all") && ids.is_empty() {
        return Ok(Vec::new());
    }
    if ids.is_empty() || ids.len() > crate::catalog().len() {
        return Err("selection".into());
    }
    let mut seen = HashSet::new();
    let mut choices = HashSet::new();
    let mut writes = HashMap::new();
    ids.iter()
        .map(|id| {
            if !seen.insert(id) {
                return Err("selection".into());
            }
            let entry = crate::catalog()
                .iter()
                .find(|entry| &entry.id == id)
                .ok_or("selection")?;
            let settings = &entry.settings;
            match action {
                "apply" => {}
                "undo" if settings.reversible() => {}
                "uninstall" | "upgrade-selected"
                    if entry.section == "apps" && entry.winget.is_some() => {}
                "choco-install" | "choco-uninstall" | "choco-upgrade"
                    if entry.section == "apps" && entry.choco.is_some() => {}
                "reinstall" if settings.store.is_some() => {}
                "deprovision" if settings.package.is_some() => {}
                _ => return Err("selection".into()),
            }
            if let Some(choice) = &settings.choice {
                if !choices.insert(choice) {
                    return Err("jobConflict".into());
                }
            }
            for change in &settings.registry {
                let key = (
                    change.path.to_ascii_lowercase(),
                    change.name.to_ascii_lowercase(),
                );
                let value = if action == "undo" {
                    change.default.as_deref().ok_or("selection")?
                } else {
                    &change.value
                };
                if writes.insert(key, value).is_some_and(|old| old != value) {
                    return Err("jobConflict".into());
                }
            }
            Ok(entry)
        })
        .collect()
}

fn system_directory() -> PathBuf {
    let mut units = [0u16; 260];
    let length = unsafe { GetSystemDirectoryW(units.as_mut_ptr(), units.len() as u32) } as usize;
    assert!(length > 0 && length < units.len());
    PathBuf::from(String::from_utf16_lossy(&units[..length]))
}

pub(crate) fn trusted_powershell() -> Command {
    let system = system_directory();
    let ps = system.join("WindowsPowerShell").join("v1.0");
    let mut command = Command::new(ps.join("powershell.exe"));
    command
        .creation_flags(crate::NO_WINDOW)
        .current_dir(&system)
        .env("SystemRoot", system.parent().expect("Windows directory"))
        .env("PATH", &system)
        .env("PSModulePath", ps.join("Modules"))
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); & ([scriptblock]::Create([Console]::In.ReadToEnd()))",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

#[derive(Serialize)]
struct Step {
    id: String,
    #[serde(flatten)]
    settings: Settings,
}

fn execute_powershell(action: &str, steps: &[Step]) -> Result<Output, String> {
    let input = serde_json::to_string(steps).map_err(|_| "engine")?;
    // JSON is single line and comes from the embedded catalog. No imported data is executable.
    let script =
        format!("$action = '{action}'\n$entries = ConvertFrom-Json @'\n{input}\n'@\n{SCRIPT}");
    powershell_script(&script)
}

pub(crate) fn powershell_script(script: &str) -> Result<Output, String> {
    let mut process = trusted_powershell().spawn().map_err(|_| "engine")?;
    let wrote = process
        .stdin
        .take()
        .ok_or("engine")?
        .write_all(script.as_bytes());
    let output = process.wait_with_output().map_err(|_| "job")?;
    wrote.map_err(|_| "engine")?;
    Ok(output)
}

fn phases(entries: &[&crate::CatalogEntry], admin: bool) -> Vec<Step> {
    let mut steps: Vec<_> = entries
        .iter()
        .filter(|entry| {
            entry.section != "apps"
                && if admin {
                    entry.settings.requires_admin()
                } else {
                    entry.settings.has_current_user_phase() && entry.settings.panel.is_none()
                }
        })
        .map(|entry| {
            let mut settings = entry.settings.clone();
            settings
                .registry
                .retain(|change| current_user(change) != admin);
            if !admin {
                if settings.requires_admin() {
                    settings.operation = None;
                }
                settings.services.clear();
                settings.features.clear();
            }
            Step {
                id: entry.id.clone(),
                settings,
            }
        })
        .collect();
    // A requested restore point must succeed before the first write.
    steps.sort_by_key(|step| step.settings.operation.as_deref() != Some("restorePoint"));
    steps
}

fn utf16(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

fn elevate(action: &str, steps: &[Step]) -> Result<(u32, usize), String> {
    let exe = std::env::current_exe().map_err(|_| "engine")?;
    let mut arguments = format!("{WORKER} {action}");
    for step in steps {
        if !step
            .id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
        {
            return Err("selection".into());
        }
        arguments.push(' ');
        arguments.push_str(&step.id);
    }
    launch_elevated(&exe, &arguments).map(|code| (code, steps.len()))
}

pub(crate) fn launch_elevated(exe: &Path, arguments: &str) -> Result<u32, String> {
    let file = utf16(exe.as_os_str());
    let parameters = utf16(OsStr::new(arguments));
    let directory = utf16(system_directory().as_os_str());
    let verb = utf16(OsStr::new("runas"));
    let mut request = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpParameters: parameters.as_ptr(),
        lpDirectory: directory.as_ptr(),
        nShow: SW_HIDE,
        ..Default::default()
    };
    let (launched, error) = unsafe {
        let com = CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let launched = ShellExecuteExW(&mut request);
        let error = if launched == 0 { GetLastError() } else { 0 };
        if com >= 0 {
            CoUninitialize();
        }
        (launched, error)
    };
    if launched == 0 {
        return Err(if error == ERROR_CANCELLED {
            "adminCancelled"
        } else {
            "engine"
        }
        .into());
    }
    if request.hProcess == ptr::null_mut() {
        return Err("engine".into());
    }
    let mut code = 0;
    let finished = unsafe {
        let waited = WaitForSingleObject(request.hProcess, INFINITE);
        let read = GetExitCodeProcess(request.hProcess, &mut code);
        CloseHandle(request.hProcess);
        waited == 0 && read != 0
    };
    if !finished {
        return Err("engine".into());
    }
    Ok(code)
}

pub(crate) fn known_folder(folder: &GUID) -> Result<PathBuf, String> {
    let mut raw = ptr::null_mut();
    if unsafe { SHGetKnownFolderPath(folder, 0, ptr::null_mut(), &mut raw) } < 0 || raw.is_null() {
        return Err("file".into());
    }
    let path = unsafe {
        let length = (0..)
            .find(|index| *raw.add(*index) == 0)
            .expect("terminated Windows folder path");
        let path = String::from_utf16_lossy(std::slice::from_raw_parts(raw, length));
        CoTaskMemFree(raw.cast());
        PathBuf::from(path)
    };
    Ok(path)
}

pub(crate) fn program_data() -> Result<PathBuf, String> {
    known_folder(&FOLDERID_ProgramData).map_err(|_| "chocoMissing".into())
}

pub(crate) fn admin() -> bool {
    unsafe { IsUserAnAdmin() != 0 }
}

pub(crate) fn handle_worker() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(WORKER) {
        return;
    }
    let run = || -> Result<i32, String> {
        if unsafe { IsUserAnAdmin() } == 0 {
            return Err("engine".into());
        }
        let action = args.next().ok_or("selection")?;
        if !matches!(action.as_str(), "apply" | "undo" | "deprovision") {
            return Err("selection".into());
        }
        let ids: Vec<_> = args.collect();
        let entries = validate(&ids, &action)?;
        if action != "deprovision" && entries.iter().any(|entry| !entry.settings.requires_admin()) {
            return Err("selection".into());
        }
        let steps = if action == "deprovision" {
            store_steps(&entries)
        } else {
            phases(&entries, true)
        };
        let output = execute_powershell(&action, &steps)?;
        Ok(output.status.code().unwrap_or(1))
    };
    std::process::exit(run().unwrap_or(1));
}

fn store_steps(entries: &[&crate::CatalogEntry]) -> Vec<Step> {
    entries
        .iter()
        .map(|entry| Step {
            id: entry.id.clone(),
            settings: Settings {
                package: entry.settings.package.clone(),
                ..Settings::default()
            },
        })
        .collect()
}

fn open_panel(target: &str) -> Result<(), String> {
    let system = system_directory();
    let mut command = if target == "Microsoft.UserAccounts" {
        let mut command = Command::new(system.join("control.exe"));
        command.args(["/name", target]);
        command
    } else if target == "rstrui.exe" {
        let mut command = Command::new(system.parent().ok_or("link")?.join("explorer.exe"));
        command.arg(system.join(target));
        command
    } else if target.ends_with(".cpl") {
        let mut command = Command::new(system.join("control.exe"));
        command.arg(system.join(target));
        command
    } else if target.ends_with(".msc") || target.ends_with(".exe") {
        let launcher = if target.ends_with(".msc") {
            "mmc.exe"
        } else {
            target
        };
        let mut command = Command::new(system.join(launcher));
        if target.ends_with(".msc") {
            command.arg(system.join(target));
        }
        command
    } else {
        let mut command = Command::new(system.parent().ok_or("link")?.join("explorer.exe"));
        command.arg(target);
        command
    };
    command.spawn().map_err(|_| "link")?;
    Ok(())
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JobResult {
    pub(crate) restart_required: bool,
}

fn save_output(log: &mut File, output: &Output) {
    for bytes in [&output.stdout, &output.stderr] {
        let _ = log.write_all(&bytes[..bytes.len().min(96_000)]);
    }
}

pub(crate) fn run(
    app: Option<&AppHandle>,
    action: &str,
    entries: &[&crate::CatalogEntry],
) -> Result<JobResult, String> {
    let mut outcome = JobResult::default();
    match action {
        "upgrade" => outcome.restart_required = crate::packages::upgrade_all()?,
        "deprovision" => {
            let mut log = crate::packages::log_file("store")?;
            let (code, count) = elevate(action, &store_steps(entries))?;
            let _ = writeln!(log, "{action}: {count} Store apps, exit {code}");
            for entry in entries {
                let _ = writeln!(log, "{}", entry.id);
            }
            if !matches!(code, 0 | 42) {
                return Err("job".into());
            }
            outcome.restart_required = code == 42;
        }
        "choco-install" | "choco-uninstall" | "choco-upgrade" | "choco-all" => {
            outcome.restart_required = crate::packages::chocolatey(action, entries)?;
        }
        "uninstall" | "upgrade-selected" | "reinstall" => {
            outcome.restart_required = crate::packages::run(app, entries, action)?;
        }
        "apply" | "undo" => {
            let admin = phases(entries, true);
            let user = phases(entries, false);
            if !admin.is_empty() || !user.is_empty() {
                let mut log = crate::packages::log_file("windows")?;
                let mut failed = false;
                if !admin.is_empty() {
                    let code = if app.is_none() {
                        if !self::admin() {
                            return Err("deployAdmin".into());
                        }
                        let output = execute_powershell(action, &admin)?;
                        save_output(&mut log, &output);
                        output.status.code().unwrap_or(1) as u32
                    } else {
                        elevate(action, &admin)?.0
                    };
                    let _ = writeln!(
                        log,
                        "{action}: {} administrator steps, exit {code}",
                        admin.len()
                    );
                    for step in &admin {
                        let _ = writeln!(log, "{}", step.id);
                    }
                    if code == 3 {
                        return Err("restoreFailed".into());
                    }
                    failed = !matches!(code, 0 | 42);
                    outcome.restart_required = code == 42;
                }
                if !user.is_empty() {
                    let output = execute_powershell(action, &user)?;
                    save_output(&mut log, &output);
                    let code = output.status.code().unwrap_or(1);
                    failed |= !matches!(code, 0 | 42);
                    outcome.restart_required |= code == 42;
                }
                if failed {
                    return Err("job".into());
                }
            }
            for target in entries
                .iter()
                .filter_map(|entry| entry.settings.panel.as_deref())
            {
                open_panel(target)?;
            }
            let apps: Vec<_> = entries
                .iter()
                .copied()
                .filter(|entry| entry.section == "apps")
                .collect();
            outcome.restart_required |= crate::packages::run(app, &apps, "install")?;
        }
        _ => return Err("selection".into()),
    }
    Ok(outcome)
}

pub(crate) fn status(section: &str) -> Result<Vec<String>, String> {
    if section == "apps" {
        return crate::packages::installed();
    }
    if !matches!(section, "tweaks" | "appx") {
        return Err("selection".into());
    }
    let steps: Vec<_> = crate::catalog()
        .iter()
        .filter(|entry| entry.section == section)
        .map(|entry| Step {
            id: entry.id.clone(),
            settings: entry.settings.clone(),
        })
        .collect();
    let output = execute_powershell("status", &steps)?;
    if !output.status.success() {
        return Err("scanFailed".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "scanFailed".into())
}

pub(crate) fn setup_registry_commands(ids: &[String]) -> Result<Vec<String>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    validate(ids, "apply")?
        .iter()
        .flat_map(|item| {
            if item.section != "tweaks"
                || item.settings.operation.is_some()
                || !item.settings.services.is_empty()
                || item.settings.registry.is_empty()
                || item
                    .settings
                    .registry
                    .iter()
                    .any(|change| !current_user(change))
            {
                return vec![Err("selection".into())];
            }
            item.settings
                .registry
                .iter()
                .filter(|change| change.value != "<RemoveEntry>")
                .map(|change| {
                    let key = change.path.replacen("HKCU:\\", "HKCU\\", 1);
                    let kind = match change.kind.as_str() {
                        "DWord" => "REG_DWORD",
                        "QWord" => "REG_QWORD",
                        "String" => "REG_SZ",
                        _ => return Err("selection".into()),
                    };
                    if [&key, &change.name, &change.value].iter().any(|value| {
                        value.contains(['"', '%', '\r', '\n']) || value.ends_with('\\')
                    }) {
                        return Err("selection".into());
                    }
                    let property = if change.name.is_empty() {
                        "/ve".to_owned()
                    } else {
                        format!(r#"/v "{}""#, change.name)
                    };
                    let command = format!(
                        r#"reg.exe add "{key}" {property} /t {kind} /d "{}" /f"#,
                        change.value
                    );
                    if command.encode_utf16().count() > 1024 {
                        return Err("selection".into());
                    }
                    Ok(command)
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[derive(Default, Serialize)]
pub(crate) struct OfflineSettings {
    packages: Vec<String>,
    features: Vec<String>,
    registry: Vec<RegistryChange>,
}

pub(crate) fn offline_settings(ids: &[String]) -> Result<OfflineSettings, String> {
    if ids.is_empty() {
        return Ok(OfflineSettings::default());
    }
    let mut result = OfflineSettings::default();
    for entry in validate(ids, "apply")? {
        let settings = &entry.settings;
        if let Some(package) = &settings.package {
            result.packages.push(package.clone());
        } else if !settings.features.is_empty() {
            for feature in &settings.features {
                if !result.features.contains(feature) {
                    result.features.push(feature.clone());
                }
            }
        } else if !entry.local_only
            && settings.operation.is_none()
            && settings.services.is_empty()
            && !settings.registry.is_empty()
            && settings.registry.iter().all(|change| {
                current_user(change)
                    || change
                        .path
                        .to_ascii_uppercase()
                        .starts_with("HKLM:\\SOFTWARE\\")
            })
        {
            result.registry.extend_from_slice(&settings.registry);
        } else {
            return Err("selection".into());
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_duplicate_conflicting_and_wrong_action_ids() {
        let ipv6 = "WPFTweaksDisableIPv6".to_owned();
        assert!(validate(&["unlisted".into()], "apply").is_err());
        assert!(validate(&[ipv6.clone(), ipv6.clone()], "apply").is_err());
        assert!(validate(&[ipv6.clone(), "WPFTweaksTeredo".into()], "apply").is_err());
        assert!(validate(&[ipv6], "uninstall").is_err());
        assert!(validate(&["WPFTweaksRestorePoint".into()], "undo").is_err());
        assert!(validate(&[], "upgrade").is_ok());
    }

    #[test]
    fn kept_user_settings_out_of_the_elevated_worker() {
        let entries = validate(
            &["WPFTweaksTelemetry".into(), "WPFTweaksRestorePoint".into()],
            "apply",
        )
        .unwrap();
        let machine = phases(&entries, true);
        assert_eq!(machine[0].id, "WPFTweaksRestorePoint");
        assert!(machine
            .iter()
            .flat_map(|step| &step.settings.registry)
            .all(|change| !current_user(change)));
        let user = phases(&entries, false);
        assert_eq!(user.len(), 1);
        assert!(user[0].settings.registry.iter().all(current_user));
        assert!(user[0].settings.services.is_empty());
    }

    #[test]
    fn scans_windows_without_writing_settings() {
        assert!(status("tweaks").is_ok(), "failed to read registry settings");
        assert!(status("appx").is_ok(), "failed to read AppX inventory");
    }

    #[test]
    fn registry_defaults_restore_values_and_remove_catalog_overrides() {
        let temporary = tempfile::tempdir().unwrap();
        let name = temporary.path().file_name().unwrap().to_str().unwrap();
        let path = format!("HKCU:\\Software\\Nuse-Test-{name}");
        let cleanup =
            format!("if (Test-Path -LiteralPath '{path}') {{ Remove-Item -LiteralPath '{path}' }}");
        let outcome = std::panic::catch_unwind(|| {
            let steps = [Step {
                id: "verify".into(),
                settings: Settings {
                    registry: vec![
                        RegistryChange {
                            path: path.clone(),
                            name: "Number".into(),
                            kind: "DWord".into(),
                            value: u32::MAX.to_string(),
                            default: Some("<RemoveEntry>".into()),
                        },
                        RegistryChange {
                            path: path.clone(),
                            name: "Label".into(),
                            kind: "String".into(),
                            value: "changed".into(),
                            default: Some("original".into()),
                        },
                    ],
                    ..Settings::default()
                },
            }];
            for action in ["apply", "undo", "undo"] {
                let output = execute_powershell(action, &steps).unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            let output = powershell_script(&format!(r#"
                $key = Get-Item -LiteralPath '{path}'
                if ($null -ne $key.GetValue('Number') -or $key.GetValue('Label') -ne 'original') {{ exit 1 }}
                exit 0
            "#)).unwrap();
            assert!(output.status.success());
        });
        assert!(powershell_script(&cleanup).unwrap().status.success());
        if let Err(error) = outcome {
            std::panic::resume_unwind(error);
        }
    }
}
