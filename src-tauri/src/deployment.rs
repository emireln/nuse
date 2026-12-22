use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    ptr,
};

use serde::{Deserialize, Serialize};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
    System::Console::{AttachConsole, ATTACH_PARENT_PROCESS},
    UI::Shell::FOLDERID_LocalAppData,
};

const MAX_FILE_SIZE: u64 = 65_536;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    name: String,
    version: String,
    ids: Vec<String>,
}

fn approval_name(name: &str) -> Result<&str, String> {
    if name.len() > 48
        || !name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        || matches!(
            name,
            "con"
                | "nul"
                | "prn"
                | "aux"
                | "com1"
                | "com2"
                | "com3"
                | "com4"
                | "com5"
                | "com6"
                | "com7"
                | "com8"
                | "com9"
                | "lpt1"
                | "lpt2"
                | "lpt3"
                | "lpt4"
                | "lpt5"
                | "lpt6"
                | "lpt7"
                | "lpt8"
                | "lpt9"
        )
    {
        return Err("deployName".into());
    }
    Ok(name)
}

fn directory() -> Result<PathBuf, String> {
    Ok(crate::windows_jobs::known_folder(&FOLDERID_LocalAppData)?
        .join("Nuse")
        .join("deployments"))
}

fn filename(directory: &Path, name: &str) -> Result<PathBuf, String> {
    Ok(directory.join(format!("{}.plan", approval_name(name)?)))
}

fn protect(bytes: &[u8], seal: bool) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let context = b"Nuse approved deployment v1";
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: context.len() as u32,
        pbData: context.as_ptr().cast_mut(),
    };
    let ok = unsafe {
        if seal {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("deployMissing".into());
    }
    let bytes = unsafe {
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        bytes
    };
    Ok(bytes)
}

fn entries(ids: &[String]) -> Result<Vec<&'static crate::CatalogEntry>, String> {
    let entries = crate::windows_jobs::validate(ids, "apply")?;
    if entries.iter().any(|entry| entry.local_only) {
        return Err("selection".into());
    }
    Ok(entries)
}

fn save(directory: &Path, name: String, ids: Vec<String>) -> Result<(), String> {
    let path = filename(directory, &name)?;
    entries(&ids)?;
    let approval = Approval {
        name,
        version: crate::app_version().into(),
        ids,
    };
    let data = serde_json::to_vec(&approval).map_err(|_| "file")?;
    let token = protect(&data, true)?;
    fs::create_dir_all(directory).map_err(|_| "file")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "deployExists"
            } else {
                "file"
            }
        })?;
    if file
        .write_all(&token)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err("file".into());
    }
    Ok(())
}

fn load(directory: &Path, name: &str) -> Result<Approval, String> {
    let file = File::open(filename(directory, name)?).map_err(|_| "deployMissing")?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE_SIZE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "deployMissing")?;
    if bytes.len() as u64 > MAX_FILE_SIZE {
        return Err("deployMissing".into());
    }
    let data = protect(&bytes, false)?;
    let approval: Approval = serde_json::from_slice(&data).map_err(|_| "deployMissing")?;
    if approval.name != name {
        return Err("deployMissing".into());
    }
    if approval.version != crate::app_version() {
        return Err("deployVersion".into());
    }
    entries(&approval.ids)?;
    Ok(approval)
}

#[tauri::command]
pub(crate) fn approve_deployment(name: String, ids: Vec<String>) -> Result<(), String> {
    save(&directory()?, name, ids)
}

#[tauri::command]
pub(crate) fn list_deployments() -> Result<Vec<String>, String> {
    let directory = directory()?;
    let items = match fs::read_dir(directory) {
        Ok(items) => items,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("file".into()),
    };
    let mut plans: Vec<_> = items
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()?.to_str()? != "plan" {
                return None;
            }
            approval_name(path.file_stem()?.to_str()?)
                .ok()
                .map(str::to_owned)
        })
        .collect();
    plans.sort_unstable();
    Ok(plans)
}

#[tauri::command]
pub(crate) fn revoke_deployment(name: String) -> Result<(), String> {
    fs::remove_file(filename(&directory()?, &name)?).map_err(|_| "deployMissing".into())
}

pub(crate) fn handle_command() {
    let mut args = std::env::args().skip(1);
    let command = args.next();
    if !matches!(command.as_deref(), Some("--deploy" | "--check-deployment")) {
        return;
    }
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    let result = (|| {
        let name = args.next().ok_or("deployName")?;
        if args.next().is_some() {
            return Err("deployName".into());
        }
        let approval = load(&directory()?, &name)?;
        if command.as_deref() == Some("--check-deployment") {
            return Ok(false);
        }
        let entries = entries(&approval.ids)?;
        let _job = crate::Job::start()?;
        let result = crate::windows_jobs::run(None, "apply", &entries)?;
        Ok(result.restart_required)
    })();
    let (state, code) = match result {
        Ok(false) => ("done".to_owned(), 0),
        Ok(true) => ("restartRequired".to_owned(), 3010),
        Err(state) => (state, 1),
    };
    // Machine-readable status key for deployment systems and redirected output.
    let _ = writeln!(
        std::io::stdout(),
        "{}",
        serde_json::json!({ "status":state, "exitCode":code })
    );
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silent_deployment_requires_a_local_approval_for_eligible_catalog_ids() {
        let directory = tempfile::tempdir().unwrap();
        let directory = directory.path();
        let ids = vec!["WPFToggleDarkMode".to_owned()];
        assert!(load(directory, "approved").is_err());
        assert!(save(directory, "con".into(), ids.clone()).is_err());
        assert!(save(directory, "..".into(), ids.clone()).is_err());
        assert!(save(
            directory,
            "restore".into(),
            vec!["WPFTweaksRestorePoint".into()]
        )
        .is_err());
        save(directory, "approved".into(), ids.clone()).unwrap();
        assert_eq!(load(directory, "approved").unwrap().ids, ids);
        assert!(save(directory, "approved".into(), ids).is_err());
        fs::copy(
            filename(directory, "approved").unwrap(),
            filename(directory, "renamed").unwrap(),
        )
        .unwrap();
        assert!(load(directory, "renamed").is_err());
        fs::write(filename(directory, "approved").unwrap(), b"{\"ids\":[]}").unwrap();
        assert!(load(directory, "approved").is_err());
    }
}
