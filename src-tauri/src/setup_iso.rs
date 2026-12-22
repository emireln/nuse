use std::{ffi::OsStr, io::Write, mem::ManuallyDrop, os::windows::ffi::OsStrExt, path::Path};

use windows::{
    core::{Interface, BSTR, PCWSTR},
    Win32::{
        Foundation::VARIANT_FALSE,
        Storage::Imapi::{
            BootOptions, EmulationNone, FsiFileSystemUDF, IBootOptions, IFileSystemImage2,
            MsftFileSystemImage, PlatformEFI, PlatformX86,
        },
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch, IStream,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, SAFEARRAY, STGM_READ,
                STGM_SHARE_DENY_WRITE,
            },
            Ole::{SafeArrayCreateVector, SafeArrayDestroy, SafeArrayPutElement},
            Variant::{VariantClear, VARIANT, VT_DISPATCH, VT_VARIANT},
        },
        UI::Shell::SHCreateStreamOnFileEx,
    },
};

struct Apartment;

impl Apartment {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        }
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

struct BootEntries(*mut SAFEARRAY);

impl Drop for BootEntries {
    fn drop(&mut self) {
        let _ = unsafe { SafeArrayDestroy(self.0) };
    }
}

fn utf16(path: &OsStr) -> Vec<u16> {
    path.encode_wide().chain(Some(0)).collect()
}

fn copy_stream(
    stream: &IStream,
    output: &mut dyn Write,
    mut length: u64,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut buffer = vec![0u8; 1024 * 1024];
    while length > 0 {
        let count = length.min(buffer.len() as u64) as u32;
        let mut read = 0;
        unsafe {
            stream
                .Read(buffer.as_mut_ptr().cast(), count, Some(&mut read))
                .ok()?;
        }
        if read == 0 || read > count {
            return Err("IMAPI returned an incomplete ISO stream".into());
        }
        output.write_all(&buffer[..read as usize])?;
        length -= u64::from(read);
    }
    Ok(())
}

pub(crate) fn write_iso(
    stage: &Path,
    destination: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let _com = Apartment::new()?;
    let image: IFileSystemImage2 =
        unsafe { CoCreateInstance(&MsftFileSystemImage, None, CLSCTX_INPROC_SERVER)? };
    let entries = BootEntries(unsafe { SafeArrayCreateVector(VT_VARIANT, 0, 2) });
    if entries.0.is_null() {
        return Err("Could not allocate the ISO boot catalog".into());
    }
    let mut boot_streams = Vec::new();
    for (index, (path, platform)) in [
        (r"boot\etfsboot.com", PlatformX86),
        (r"efi\microsoft\boot\efisys.bin", PlatformEFI),
    ]
    .into_iter()
    .enumerate()
    {
        let path = utf16(stage.join(path).as_os_str());
        let stream = unsafe {
            SHCreateStreamOnFileEx(
                PCWSTR(path.as_ptr()),
                (STGM_READ | STGM_SHARE_DENY_WRITE).0,
                0,
                false,
                None,
            )?
        };
        let boot: IBootOptions =
            unsafe { CoCreateInstance(&BootOptions, None, CLSCTX_INPROC_SERVER)? };
        unsafe {
            boot.AssignBootImage(&stream)?;
            boot.SetEmulation(EmulationNone)?;
            boot.SetPlatformId(platform)?;
        }
        let dispatch: IDispatch = boot.cast()?;
        let mut variant = VARIANT::default();
        unsafe {
            let payload = &mut *variant.Anonymous.Anonymous;
            payload.vt = VT_DISPATCH;
            payload.Anonymous.pdispVal = ManuallyDrop::new(Some(dispatch));
            let inserted = SafeArrayPutElement(
                entries.0,
                &(index as i32),
                (&variant as *const VARIANT).cast(),
            );
            VariantClear(&mut variant)?;
            inserted?;
        }
        boot_streams.push(stream);
    }
    let result = unsafe {
        image.SetFileSystemsToCreate(FsiFileSystemUDF)?;
        image.SetUDFRevision(0x102)?;
        image.SetFreeMediaBlocks(0)?;
        image.SetVolumeName(&BSTR::from("NUSE_WINDOWS"))?;
        image.SetBootImageOptionsArray(entries.0)?;
        let root: Vec<u16> = stage.as_os_str().encode_wide().collect();
        image
            .Root()?
            .AddTree(&BSTR::from_wide(&root), VARIANT_FALSE)?;
        image.CreateResultImage()?
    };
    let (stream, bytes) = unsafe {
        let blocks = result.TotalBlocks()?;
        let block_size = result.BlockSize()?;
        if blocks <= 0 || block_size <= 0 {
            return Err("IMAPI returned an invalid ISO size".into());
        }
        (result.ImageStream()?, blocks as u64 * block_size as u64)
    };
    let mut file =
        tempfile::NamedTempFile::new_in(destination.parent().ok_or("Missing output folder")?)?;
    copy_stream(&stream, &mut file, bytes)?;
    file.as_file().sync_all()?;
    file.persist_noclobber(destination)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn windows_mastering_writes_bios_and_efi_boot_catalog_entries() {
        let temp = tempfile::tempdir().unwrap();
        let stage = temp.path().join("stage");
        fs::create_dir_all(stage.join("boot")).unwrap();
        fs::create_dir_all(stage.join(r"efi\microsoft\boot")).unwrap();
        fs::write(stage.join(r"boot\etfsboot.com"), vec![0; 2048]).unwrap();
        fs::write(
            stage.join(r"efi\microsoft\boot\efisys.bin"),
            vec![0; 1_474_560],
        )
        .unwrap();
        fs::write(stage.join("marker.txt"), "NUSE").unwrap();
        let output = temp.path().join("setup.iso");
        write_iso(&stage, &output).unwrap();
        let bytes = fs::read(output).unwrap();
        let boot = bytes
            .chunks_exact(2048)
            .skip(16)
            .take(16)
            .find(|block| {
                block[0] == 0
                    && &block[1..6] == b"CD001"
                    && &block[7..30] == b"EL TORITO SPECIFICATION"
            })
            .expect("El Torito boot record");
        let offset = u32::from_le_bytes(boot[71..75].try_into().unwrap()) as usize * 2048;
        let catalog = &bytes[offset..offset + 2048];
        assert_eq!(catalog[1], 0, "BIOS platform ID");
        assert_eq!(catalog[32], 0x88, "BIOS bootable entry");
        assert_eq!(catalog[65], 0xef, "EFI platform ID");
        assert_eq!(catalog[96], 0x88, "EFI bootable entry");
    }
}
