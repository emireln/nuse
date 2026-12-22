use std::{
    fmt::Write as _,
    fs::File,
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
};

const WORKER: &str = "--nuse-offline-worker";
const MAX_PAYLOAD: usize = 10_000;
const MAX_DIAGNOSTIC: u64 = 65_536;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageOptions {
    source: String,
    image_index: u16,
    driver_folder: Option<String>,
    include_system_drivers: bool,
    updates: Vec<String>,
    ids: Vec<String>,
    cleanup: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    options: ImageOptions,
    port: u16,
    token: String,
    esd: bool,
}

pub(crate) fn image_path(name: &str) -> Result<PathBuf, String> {
    crate::setup_media::local_path(name, "wim")
        .or_else(|_| crate::setup_media::local_path(name, "esd"))
}

fn validate(options: &ImageOptions) -> Result<crate::windows_jobs::OfflineSettings, String> {
    let source = image_path(&options.source)?;
    if options.image_index == 0 || File::open(source).is_err() || options.updates.len() > 20 {
        return Err("offlineInput".into());
    }
    if let Some(drivers) = &options.driver_folder {
        // A sentinel path validates the folder's volume and components using
        // the same drive-local rules as the other media inputs.
        let sentinel = Path::new(drivers).join("nuse.inf");
        let sentinel = sentinel.to_str().ok_or("offlineInput")?;
        crate::setup_media::local_path(sentinel, "inf")?;
        if !Path::new(drivers).is_dir() {
            return Err("offlineInput".into());
        }
    }
    for update in &options.updates {
        let path = crate::setup_media::local_path(update, "msu")
            .or_else(|_| crate::setup_media::local_path(update, "cab"))?;
        if File::open(path).is_err() {
            return Err("offlineInput".into());
        }
    }
    crate::windows_jobs::offline_settings(&options.ids)
}

fn hex(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut output, "{byte:02x}").expect("write to string");
    }
    output
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    let result = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if result < 0 {
        return Err("engine".into());
    }
    Ok(hex(&bytes))
}

fn decode(encoded: &str) -> Result<Request, String> {
    if encoded.is_empty() || encoded.len() > MAX_PAYLOAD * 2 || encoded.len() % 2 != 0 {
        return Err("offlineInput".into());
    }
    let bytes: Vec<_> = (0..encoded.len())
        .step_by(2)
        .map(|index| {
            let byte = encoded.get(index..index + 2).ok_or("offlineInput")?;
            u8::from_str_radix(byte, 16).map_err(|_| "offlineInput")
        })
        .collect::<Result<_, _>>()?;
    let request: Request = serde_json::from_slice(&bytes).map_err(|_| "offlineInput")?;
    if request.port == 0
        || request.token.len() != 48
        || !request.token.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("offlineInput".into());
    }
    Ok(request)
}

fn send_result(encoded: &str) -> Result<i32, String> {
    if !crate::windows_jobs::admin() {
        return Err("deployAdmin".into());
    }
    let request = decode(encoded)?;
    let settings = validate(&request.options)?;
    let request = serde_json::to_string(&request).map_err(|_| "offlineInput")?;
    let settings = serde_json::to_string(&settings).map_err(|_| "offlineInput")?;
    let script = format!(
        "$request = ConvertFrom-Json @'\n{request}\n'@\n$settings = ConvertFrom-Json @'\n{settings}\n'@\n{}",
        include_str!("offline_image.ps1")
    );
    let out = crate::windows_jobs::powershell_script(&script)?;
    Ok(out.status.code().unwrap_or(1))
}

pub(crate) fn handle_worker() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(WORKER) {
        return;
    }
    let status = match (args.next(), args.next()) {
        (Some(encoded), None) => send_result(&encoded).unwrap_or(1),
        _ => 1,
    };
    std::process::exit(status);
}

fn accept(
    listener: &TcpListener,
    token: &str,
    worker: &thread::JoinHandle<Result<u32, String>>,
) -> Result<Option<TcpStream>, String> {
    loop {
        match listener.accept() {
            Ok((mut client, _)) => {
                // Winsock inherits the listener's nonblocking mode. DISM may
                // take several minutes between the greeting and image data.
                client.set_nonblocking(false).map_err(|_| "offlineFailed")?;
                client
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .map_err(|_| "offlineFailed")?;
                let mut greeting = [0u8; 48];
                if client.read_exact(&mut greeting).is_ok() && greeting == token.as_bytes() {
                    client.set_read_timeout(None).map_err(|_| "offlineFailed")?;
                    return Ok(Some(client));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if worker.is_finished() {
                    return Ok(None);
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(_) => return Err("offlineFailed".into()),
        }
    }
}

#[tauri::command]
pub(crate) async fn service_image(
    options: ImageOptions,
    destination: String,
) -> Result<(), String> {
    let destination = image_path(&destination)?;
    if destination.exists() {
        return Err("mediaExists".into());
    }
    let _ = validate(&options)?;
    let job = crate::Job::start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| "offlineFailed")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "offlineFailed")?;
        let request = Request {
            options,
            port: listener.local_addr().map_err(|_| "offlineFailed")?.port(),
            token: token()?,
            esd: destination
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("esd")),
        };
        let payload = serde_json::to_vec(&request).map_err(|_| "offlineInput")?;
        if payload.len() > MAX_PAYLOAD {
            return Err("offlineInput".into());
        }
        let mut file = tempfile::NamedTempFile::new_in(destination.parent().ok_or("mediaPath")?)
            .map_err(|_| "file")?;
        let mut log = crate::packages::log_file("offline_image")?;
        let executable = std::env::current_exe().map_err(|_| "engine")?;
        let worker = thread::spawn(move || {
            let encoded = hex(&payload);
            if crate::windows_jobs::admin() {
                return send_result(&encoded).map(|code| code as u32);
            }
            crate::windows_jobs::launch_elevated(&executable, &format!("{WORKER} {encoded}"))
        });
        let received = accept(&listener, &request.token, &worker)?
            .map(|mut client| -> Result<bool, String> {
                let mut header = [0u8; 9];
                client
                    .read_exact(&mut header)
                    .map_err(|_| "offlineFailed")?;
                let size =
                    u64::from_le_bytes(header[1..].try_into().expect("transfer header size"));
                let mut input = client.take(if header[0] == 0 {
                    size
                } else {
                    size.min(MAX_DIAGNOSTIC)
                });
                if header[0] == 0 && size > 0 {
                    let copied = io::copy(&mut input, &mut file).map_err(|_| "file")?;
                    Ok(copied == size)
                } else {
                    let _ = io::copy(&mut input, &mut log);
                    Ok(false)
                }
            })
            .transpose();
        let result = worker.join().map_err(|_| "offlineFailed")??;
        if received? != Some(true) || result != 0 {
            let _ = writeln!(log, "Offline worker exit {result}");
            return Err("offlineFailed".into());
        }
        file.as_file().sync_all().map_err(|_| "file")?;
        file.persist_noclobber(destination).map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                "mediaExists"
            } else {
                "file"
            }
            .to_owned()
        })?;
        Ok(())
    })
    .await
    .map_err(|_| "offlineFailed".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_typed_local_image_and_catalog_inputs() {
        assert!(image_path(r"C:\media\install.esd").is_ok());
        assert!(image_path(r"\\host\share\install.wim").is_err());
        assert!(image_path(r"C:\media\install.cmd").is_err());
        assert!(decode("冒").is_err());
        assert!(crate::windows_jobs::offline_settings(&["WPFFeaturewsl".into()]).is_ok());
        assert!(crate::windows_jobs::offline_settings(&["WPFTweaksRestorePoint".into()]).is_err());
        assert!(crate::windows_jobs::offline_settings(&["WPFInstall7zip".into()]).is_err());
    }

    #[test]
    fn image_connection_waits_for_the_worker_after_the_greeting() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = listener.local_addr().unwrap();
        let key = "100010001000100010001000100010001000100010001000";
        let (send_acknowledgement, wait_for_acknowledgement) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let mut stream = TcpStream::connect(endpoint).unwrap();
            stream.write_all(key.as_bytes()).unwrap();
            wait_for_acknowledgement
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
            thread::sleep(Duration::from_millis(100));
            stream.write_all(b"image").unwrap();
            Ok(0)
        });
        let mut stream = accept(&listener, key, &worker).unwrap().unwrap();
        send_acknowledgement.send(()).unwrap();
        let mut bytes = [0; 5];
        stream.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"image");
        assert_eq!(worker.join().unwrap().unwrap(), 0);
    }

    #[test]
    #[ignore = "requires an elevated Windows test environment"]
    fn services_a_disposable_wim_image() {
        assert!(
            crate::windows_jobs::admin(),
            "DISM integration test requires elevation"
        );
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.wim");
        let destination = directory.path().join("result.wim");
        let files = directory.path().join("source");
        std::fs::create_dir(&files).unwrap();
        std::fs::write(files.join("marker.txt"), b"offline test").unwrap();
        let data = serde_json::json!({"source":source,"files":files});
        let output = crate::windows_jobs::powershell_script(&format!(
            "$data=ConvertFrom-Json @'\n{data}\n'@\n$ErrorActionPreference='Stop'\nNew-WindowsImage -ImagePath $data.source -CapturePath $data.files -Name 'Nuse Test' -CompressionType Max -CheckIntegrity | Out-Null"
        )).unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let options = ImageOptions {
            source: source.to_str().unwrap().into(),
            image_index: 1,
            driver_folder: None,
            include_system_drivers: false,
            updates: Vec::new(),
            ids: Vec::new(),
            cleanup: false,
        };
        tauri::async_runtime::block_on(service_image(
            options,
            destination.to_str().unwrap().into(),
        ))
        .unwrap();
        let mut magic = [0u8; 8];
        File::open(destination)
            .unwrap()
            .read_exact(&mut magic)
            .unwrap();
        assert_eq!(&magic, b"MSWIM\0\0\0");
        assert!(source.is_file());
    }
}
