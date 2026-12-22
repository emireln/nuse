use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Component, Path, PathBuf, Prefix},
};

use serde::Deserialize;

const COMPONENT: &str = r#"processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS""#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupOptions {
    locale: String,
    computer_name: String,
    image_index: Option<u16>,
    time_zone: String,
    #[serde(default)]
    tweaks: Vec<String>,
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn answer_file(options: &SetupOptions) -> Result<String, String> {
    let input = match options.locale.as_str() {
        "en-US" => "0409:00000409",
        "pt-BR" => "0416:00010416",
        _ => return Err("mediaOptions".into()),
    };
    let name = options.computer_name.as_str();
    if !name.is_empty()
        && (name.len() > 15
            || name.starts_with('-')
            || name.ends_with('-')
            || !name.bytes().any(|b| b.is_ascii_alphabetic())
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    {
        return Err("mediaOptions".into());
    }
    let time_zone = match options.time_zone.as_str() {
        ""
        | "UTC"
        | "E. South America Standard Time"
        | "Pacific Standard Time"
        | "Eastern Standard Time" => options.time_zone.as_str(),
        _ => return Err("mediaOptions".into()),
    };
    if options.image_index == Some(0) {
        return Err("mediaOptions".into());
    }
    let image = if let Some(index) = options.image_index {
        format!(
            r#"
  <settings pass="windowsPE">
    <component name="Microsoft-Windows-Setup" {COMPONENT}>
      <ImageInstall><OSImage><InstallFrom>
        <MetaData wcm:action="add"><Key>/IMAGE/INDEX</Key><Value>{index}</Value></MetaData>
      </InstallFrom><WillShowUI>OnError</WillShowUI></OSImage></ImageInstall>
    </component>
  </settings>"#
        )
    } else {
        String::new()
    };
    let mut shell_settings = String::new();
    if !name.is_empty() {
        shell_settings.push_str(&format!("\n      <ComputerName>{name}</ComputerName>"));
    }
    if !time_zone.is_empty() {
        shell_settings.push_str(&format!("\n      <TimeZone>{time_zone}</TimeZone>"));
    }
    let shell = if shell_settings.is_empty() {
        String::new()
    } else {
        format!(
            r#"
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" {COMPONENT}>{shell_settings}
    </component>
  </settings>"#
        )
    };
    let locale = &options.locale;
    let mut logon_commands = String::new();
    let commands = crate::windows_jobs::setup_registry_commands(&options.tweaks)?;
    if !commands.is_empty() {
        logon_commands.push_str(&format!(
            "\n    <component name=\"Microsoft-Windows-Shell-Setup\" {COMPONENT}>\n      <FirstLogonCommands>"
        ));
        for (index, command) in commands.iter().enumerate() {
            let order = index + 1;
            let command = escape_xml(command);
            logon_commands.push_str(&format!(
                "\n        <SynchronousCommand wcm:action=\"add\"><Order>{order}</Order><CommandLine>{command}</CommandLine></SynchronousCommand>"
            ));
        }
        logon_commands.push_str("\n      </FirstLogonCommands>\n    </component>");
    }
    Ok(format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">{image}{shell}
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" {COMPONENT}>
      <InputLocale>{input}</InputLocale>
      <SystemLocale>{locale}</SystemLocale>
      <UILanguage>{locale}</UILanguage>
      <UserLocale>{locale}</UserLocale>
    </component>{logon_commands}
  </settings>
</unattend>
"#
    ))
}

pub(crate) fn local_path(value: &str, extension: &str) -> Result<PathBuf, String> {
    let path = Path::new(value.trim());
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case(extension))
        || path.components().skip(1).any(|part| {
            part.as_os_str()
                .to_string_lossy()
                .contains([':', '"', '\r', '\n'])
        })
    {
        return Err("mediaPath".into());
    }
    Ok(path.to_owned())
}

fn new_file(path: &Path, content: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "mediaExists"
            } else {
                "file"
            }
        })?;
    if file
        .write_all(content)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err("file".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn save_answer_file(
    options: SetupOptions,
    destination: String,
) -> Result<(), String> {
    let xml = answer_file(&options)?;
    let path = local_path(&destination, "xml")?;
    tauri::async_runtime::spawn_blocking(move || new_file(&path, xml.as_bytes()))
        .await
        .map_err(|_| "file".to_owned())?
}

#[tauri::command]
pub(crate) async fn build_setup_media(
    options: SetupOptions,
    source: String,
    destination: String,
    usb: bool,
    image_override: Option<String>,
) -> Result<(), String> {
    let xml = answer_file(&options)?;
    let source = local_path(&source, "iso")?;
    let image_override = image_override
        .as_deref()
        .map(crate::offline_image::image_path)
        .transpose()?;
    if image_override
        .as_ref()
        .is_some_and(|image| !image.is_file())
    {
        return Err("offlineInput".into());
    }
    let destination = if usb {
        let destination = destination.trim().as_bytes();
        if !(2..=3).contains(&destination.len())
            || !destination[0].is_ascii_alphabetic()
            || destination[1] != b':'
            || (destination.len() == 3 && destination[2] != b'\\')
        {
            return Err("mediaPath".into());
        }
        format!("{}:", destination[0].to_ascii_uppercase() as char)
    } else {
        local_path(&destination, "iso")?
            .to_str()
            .ok_or("mediaPath")?
            .to_owned()
    };
    let job = crate::Job::start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        if !source.is_file() {
            return Err("mediaPath".into());
        }
        if !usb && Path::new(&destination).exists() {
            return Err("mediaExists".into());
        }
        let work = tempfile::tempdir().map_err(|_| "file")?;
        let answer = work.path().join("autounattend.xml");
        new_file(&answer, xml.as_bytes())?;
        let data = serde_json::json!({
            "source": source,
            "destination": destination,
            "usb": usb,
            "work": work.path(),
            "imageOverride": image_override,
        });
        // Serialize paths as JSON data. PowerShell never interprets them as source.
        let script = format!(
            "$data = ConvertFrom-Json @'\n{data}\n'@\n{}\n{}",
            include_str!("setup_usb_target.ps1"),
            include_str!("setup_media.ps1")
        );
        let mut log = crate::packages::log_file("setup_media")?;
        let result = crate::windows_jobs::powershell_script(&script)?;
        let _ = log.write_all(&result.stdout);
        let _ = log.write_all(&result.stderr);
        match result.status.code() {
            Some(0) if usb => Ok(()),
            Some(0) => {
                crate::setup_iso::write_iso(&work.path().join("media"), Path::new(&destination))
                    .map_err(|error| {
                        let _ = writeln!(log, "{error}");
                        "mediaFailed".into()
                    })
            }
            Some(11) => Err("mediaUsb".into()),
            Some(12) => Err("mediaSource".into()),
            Some(13) => Err("mediaExists".into()),
            Some(14) => Err("mediaImageSize".into()),
            _ => Err("mediaFailed".into()),
        }
    })
    .await
    .map_err(|_| "mediaFailed".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_answer_file_parameters_and_preserves_setup_prompts() {
        let mut options = SetupOptions {
            locale: "pt-BR".into(),
            computer_name: "NUSE-PC".into(),
            image_index: Some(6),
            time_zone: "E. South America Standard Time".into(),
            tweaks: vec!["WPFToggleDarkMode".into()],
        };
        let xml = answer_file(&options).unwrap();
        assert!(xml.contains("<ComputerName>NUSE-PC</ComputerName>"));
        assert!(xml.contains("<UILanguage>pt-BR</UILanguage>"));
        assert!(xml.contains("<FirstLogonCommands>") && xml.contains("AppsUseLightTheme"));
        assert!(!xml.contains("DiskConfiguration") && !xml.contains("UserAccounts"));
        options.tweaks = vec!["WPFTweaksRestorePoint".into()];
        assert!(answer_file(&options).is_err());
        options.tweaks.clear();
        options.computer_name = "X</ComputerName>".into();
        assert!(answer_file(&options).is_err());
        assert!(local_path(r"\\host\share\input.iso", "iso").is_err());
        assert!(local_path(r"C:\images\setup.iso", "iso").is_ok());
    }

    #[test]
    fn usb_target_requires_a_fat32_basic_data_partition() {
        let probe = format!(
            "{}\n{}",
            include_str!("setup_usb_target.ps1"),
            r#"
            $ErrorActionPreference = 'Stop'
            function Get-Partition($DriveLetter) {
                @{ DiskNumber = 2; GptType = $type }
            }
            function Get-Disk($Number) {
                @{ BusType = 'USB'; PartitionStyle = 'GPT' }
            }
            function Get-Volume($DriveLetter) {
                @{ FileSystem = 'FAT32'; UniqueId = 'test' }
            }
            $type = '{C12A7328-F81F-11D2-BA4B-00A0C93EC93B}'
            if (Get-UsbVolume 'E') { exit 1 }
            $type = 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7'
            if ((Get-UsbVolume 'E').UniqueId -ne 'test') { exit 2 }
            exit 0
            "#
        );
        let output = crate::windows_jobs::powershell_script(&probe).unwrap();
        assert!(
            output.status.success(),
            "{:?} {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    #[ignore = "requires a Microsoft Windows ISO and a fresh destination"]
    fn builds_real_setup_iso() {
        let source = std::env::var("NUSE_BOOT_INPUT").expect("set NUSE_BOOT_INPUT");
        let destination = std::env::var("NUSE_BOOT_OUTPUT").expect("set NUSE_BOOT_OUTPUT");
        let options = SetupOptions {
            locale: "en-US".into(),
            computer_name: "".into(),
            image_index: None,
            time_zone: "".into(),
            tweaks: Vec::new(),
        };
        tauri::async_runtime::block_on(build_setup_media(
            options,
            source,
            destination,
            false,
            None,
        ))
        .unwrap();
    }
}
