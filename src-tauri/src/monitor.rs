use std::{
    collections::HashMap,
    mem::{size_of, zeroed},
    ptr::{null, null_mut},
    sync::{Mutex, OnceLock},
};

use serde::Serialize;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
};
use windows_sys::Win32::{
    Foundation::FILETIME,
    Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    },
    System::{
        Performance::*,
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::GetSystemTimes,
    },
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Gpu {
    id: String,
    name: String,
    dedicated_total: u64,
    shared_total: u64,
    utilization: Option<f64>,
    dedicated_used: Option<f64>,
    shared_used: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Volume {
    drive: String,
    name: String,
    total: u64,
    free: u64,
    active: Option<f64>,
    read_rate: Option<f64>,
    write_rate: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sample {
    cpu: Option<f64>,
    cpu_mhz: Option<f64>,
    memory_total: u64,
    memory_available: u64,
    gpus: Vec<Gpu>,
    volumes: Vec<Volume>,
    receive_rate: Option<f64>,
    send_rate: Option<f64>,
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn from_wide(value: &[u16]) -> String {
    String::from_utf16_lossy(&value[..value.iter().position(|&c| c == 0).unwrap_or(value.len())])
}

fn adapters() -> Vec<Gpu> {
    let mut result = Vec::new();
    // DXGI owns the adapter interfaces and releases them when their wrappers are dropped.
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
            return result;
        };
        for index in 0..64 {
            let adapter = match factory.EnumAdapters1(index) {
                Ok(adapter) => adapter,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(_) => continue,
            };
            let Ok(desc) = adapter.GetDesc1() else {
                continue;
            };
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            result.push(Gpu {
                id: format!(
                    "luid_0x{:08x}_0x{:08x}",
                    desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart
                ),
                name: from_wide(&desc.Description),
                dedicated_total: desc.DedicatedVideoMemory as u64,
                shared_total: desc.SharedSystemMemory as u64,
                utilization: None,
                dedicated_used: None,
                shared_used: None,
            });
        }
    }
    result
}

struct Counters {
    query: PDH_HQUERY,
    handles: HashMap<&'static str, PDH_HCOUNTER>,
}

// PDH queries can be collected from different threads when access is serialized.
unsafe impl Send for Counters {}

impl Counters {
    fn new() -> Self {
        let mut query = null_mut();
        let mut handles = HashMap::new();
        unsafe {
            if PdhOpenQueryW(null(), 0, &mut query) != 0 {
                return Self {
                    query: null_mut(),
                    handles,
                };
            }
            for (key, path) in [
                ("gpu", r"\GPU Engine(*)\Utilization Percentage"),
                ("dedicated", r"\GPU Adapter Memory(*)\Dedicated Usage"),
                ("shared", r"\GPU Adapter Memory(*)\Shared Usage"),
                ("read", r"\LogicalDisk(*)\Disk Read Bytes/sec"),
                ("write", r"\LogicalDisk(*)\Disk Write Bytes/sec"),
                ("disk", r"\LogicalDisk(*)\% Disk Time"),
                ("receive", r"\Network Interface(*)\Bytes Received/sec"),
                ("send", r"\Network Interface(*)\Bytes Sent/sec"),
                ("cpu", r"\Processor Information(_Total)\% Processor Time"),
                ("mhz", r"\Processor Information(_Total)\Processor Frequency"),
            ] {
                let mut handle = null_mut();
                if PdhAddEnglishCounterW(query, wide(path).as_ptr(), 0, &mut handle) == 0 {
                    handles.insert(key, handle);
                }
            }
            PdhCollectQueryData(query);
        }
        Self { query, handles }
    }

    fn collect(&self) -> bool {
        !self.query.is_null() && unsafe { PdhCollectQueryData(self.query) == 0 }
    }

    fn array(&self, key: &str) -> Vec<(String, f64)> {
        let Some(&handle) = self.handles.get(key) else {
            return Vec::new();
        };
        let (mut bytes, mut count) = (0, 0);
        unsafe {
            if PdhGetFormattedCounterArrayW(
                handle,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                null_mut(),
            ) != PDH_MORE_DATA
                || bytes == 0
                || bytes > 64 * 1024 * 1024
            {
                return Vec::new();
            }
            // u64 storage supplies the alignment required by the formatted values.
            let mut buffer = vec![0u64; (bytes as usize).div_ceil(8)];
            let items = buffer.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            if PdhGetFormattedCounterArrayW(handle, PDH_FMT_DOUBLE, &mut bytes, &mut count, items)
                != 0
                || count as usize * size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() > buffer.len() * 8
            {
                return Vec::new();
            }
            std::slice::from_raw_parts(items, count as usize)
                .iter()
                .filter_map(|item| {
                    if item.szName.is_null() || item.FmtValue.CStatus > PDH_CSTATUS_NEW_DATA {
                        return None;
                    }
                    let value = item.FmtValue.Anonymous.doubleValue;
                    if !value.is_finite() || value < 0.0 {
                        return None;
                    }
                    let mut len = 0;
                    while len < 2048 && *item.szName.add(len) != 0 {
                        len += 1;
                    }
                    Some((
                        String::from_utf16_lossy(std::slice::from_raw_parts(item.szName, len)),
                        value,
                    ))
                })
                .collect()
        }
    }

    fn scalar(&self, key: &str) -> Option<f64> {
        let &handle = self.handles.get(key)?;
        let mut value = PDH_FMT_COUNTERVALUE::default();
        unsafe {
            if PdhGetFormattedCounterValue(handle, PDH_FMT_DOUBLE, null_mut(), &mut value) == 0
                && value.CStatus <= PDH_CSTATUS_NEW_DATA
            {
                let number = value.Anonymous.doubleValue;
                return (number.is_finite() && number >= 0.0).then_some(number);
            }
        }
        None
    }
}

impl Drop for Counters {
    fn drop(&mut self) {
        if !self.query.is_null() {
            unsafe {
                PdhCloseQuery(self.query);
            }
        }
    }
}

fn luid(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let start = lower.find("luid_")?;
    let mut parts = lower[start + 5..].split('_');
    let high = u32::from_str_radix(parts.next()?.strip_prefix("0x")?, 16).ok()?;
    let low = u32::from_str_radix(parts.next()?.strip_prefix("0x")?, 16).ok()?;
    Some(format!("luid_0x{high:08x}_0x{low:08x}"))
}

fn gpu_usage(engines: &[(String, f64)]) -> HashMap<String, f64> {
    let mut per_engine: HashMap<(String, String), f64> = HashMap::new();
    for (name, value) in engines {
        let Some(id) = luid(name) else { continue };
        let lower = name.to_ascii_lowercase();
        let Some((_, physical)) = lower.split_once("_phys_") else {
            continue;
        };
        let Some((engine, _)) = physical.split_once("_engtype_") else {
            continue;
        };
        *per_engine.entry((id, engine.to_owned())).or_default() += value;
    }
    let mut busiest: HashMap<String, f64> = HashMap::new();
    for ((id, _), value) in per_engine {
        let current = busiest.entry(id).or_default();
        *current = current.max(value.min(100.0));
    }
    busiest
}

fn gpu_memory(values: &[(String, f64)]) -> HashMap<String, f64> {
    let mut result = HashMap::new();
    for (name, value) in values {
        if let Some(id) = luid(name) {
            *result.entry(id).or_default() += value;
        }
    }
    result
}

fn file_time(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn cpu_times() -> Option<(u64, u64)> {
    unsafe {
        let (mut idle, mut kernel, mut user): (FILETIME, FILETIME, FILETIME) =
            (zeroed(), zeroed(), zeroed());
        (GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0).then(|| {
            (
                file_time(idle),
                file_time(kernel).saturating_add(file_time(user)),
            )
        })
    }
}

fn volumes(
    read: &[(String, f64)],
    write: &[(String, f64)],
    active: &[(String, f64)],
) -> Vec<Volume> {
    let lookup = |values: &[(String, f64)], drive: &str| {
        values
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(drive))
            .map(|(_, value)| *value)
    };
    let mut result = Vec::new();
    unsafe {
        let drives = GetLogicalDrives();
        for letter in b'A'..=b'Z' {
            if drives & (1 << (letter - b'A')) == 0 {
                continue;
            }
            let root = wide(&format!("{}:\\", letter as char));
            if GetDriveTypeW(root.as_ptr()) != 3 {
                continue;
            }
            let (mut available, mut total, mut free) = (0, 0, 0);
            if GetDiskFreeSpaceExW(root.as_ptr(), &mut available, &mut total, &mut free) == 0
                || total == 0
            {
                continue;
            }
            let mut name = [0u16; 261];
            GetVolumeInformationW(
                root.as_ptr(),
                name.as_mut_ptr(),
                name.len() as u32,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                0,
            );
            let drive = format!("{}:", letter as char);
            result.push(Volume {
                name: from_wide(&name),
                total,
                free,
                active: lookup(active, &drive).map(|value| value.min(100.0)),
                read_rate: lookup(read, &drive),
                write_rate: lookup(write, &drive),
                drive,
            });
        }
    }
    result
}

struct Monitor {
    counters: Counters,
    previous_cpu: Option<(u64, u64)>,
    gpus: Vec<Gpu>,
}

impl Monitor {
    fn new() -> Self {
        Self {
            counters: Counters::new(),
            previous_cpu: cpu_times(),
            gpus: adapters(),
        }
    }

    fn sample(&mut self) -> Result<Sample, String> {
        let current = cpu_times();
        let fallback_cpu =
            self.previous_cpu
                .zip(current)
                .and_then(|((old_idle, old_total), (idle, total))| {
                    let elapsed = total.checked_sub(old_total)?;
                    let idle = idle.checked_sub(old_idle)?;
                    (elapsed > 0).then(|| 100.0 * (1.0 - idle.min(elapsed) as f64 / elapsed as f64))
                });
        self.previous_cpu = current;
        let mut memory = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 {
            return Err("monitorFailed".into());
        }
        let valid = self.counters.collect();
        let cpu = if valid {
            self.counters
                .scalar("cpu")
                .map(|value| value.min(100.0))
                .or(fallback_cpu)
        } else {
            fallback_cpu
        };
        let (gpu, dedicated, shared, read, write, disk, receive, send) = if valid {
            (
                gpu_usage(&self.counters.array("gpu")),
                gpu_memory(&self.counters.array("dedicated")),
                gpu_memory(&self.counters.array("shared")),
                self.counters.array("read"),
                self.counters.array("write"),
                self.counters.array("disk"),
                self.counters.array("receive"),
                self.counters.array("send"),
            )
        } else {
            Default::default()
        };
        let gpus = self
            .gpus
            .iter()
            .cloned()
            .map(|mut adapter| {
                adapter.utilization = gpu.get(&adapter.id).copied();
                adapter.dedicated_used = dedicated.get(&adapter.id).copied();
                adapter.shared_used = shared.get(&adapter.id).copied();
                adapter
            })
            .collect();
        let network = |values: &[(String, f64)]| {
            let mut valid = values
                .iter()
                .filter(|(name, _)| name != "_Total")
                .peekable();
            valid
                .peek()
                .is_some()
                .then(|| valid.map(|(_, value)| value).sum())
        };
        Ok(Sample {
            cpu,
            cpu_mhz: if valid {
                self.counters.scalar("mhz")
            } else {
                None
            },
            memory_total: memory.ullTotalPhys,
            memory_available: memory.ullAvailPhys,
            gpus,
            volumes: volumes(&read, &write, &disk),
            receive_rate: network(&receive),
            send_rate: network(&send),
        })
    }
}

static MONITOR: OnceLock<Mutex<Option<Monitor>>> = OnceLock::new();

#[tauri::command]
pub(crate) async fn monitor_sample() -> Result<Sample, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut monitor = MONITOR
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "monitorFailed")?;
        monitor.get_or_insert_with(Monitor::new).sample()
    })
    .await
    .map_err(|_| "monitorFailed")?
}

#[tauri::command]
pub(crate) async fn monitor_stop() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        *MONITOR
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "monitorFailed")? = None;
        Ok(())
    })
    .await
    .map_err(|_| "monitorFailed")?
}

fn inventory() -> Result<serde_json::Value, String> {
    let output = crate::powershell()?
        .args([
            "-NonInteractive",
            "-Command",
            include_str!("monitor_inventory.ps1"),
        ])
        .output()
        .map_err(|_| "monitorFailed")?;
    if !output.status.success() {
        return Err("monitorFailed".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "monitorFailed".into())
}

#[tauri::command]
pub(crate) async fn monitor_inventory() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(inventory)
        .await
        .map_err(|_| "monitorFailed")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_gpu_processes_by_adapter_and_busiest_engine() {
        let prefix = "luid_0x00000000_0x00001234";
        let values = vec![
            (format!("pid_1_{prefix}_phys_0_eng_0_engtype_3D"), 25.0),
            (format!("pid_2_{prefix}_phys_0_eng_0_engtype_3D"), 30.0),
            (format!("pid_3_{prefix}_phys_0_eng_1_engtype_Copy"), 12.0),
        ];
        assert_eq!(gpu_usage(&values).get(prefix), Some(&55.0));
    }

    #[test]
    fn samples_windows_without_changing_system_settings() {
        let mut monitor = Monitor::new();
        monitor.sample().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let sample = monitor.sample().unwrap();
        assert!(sample.memory_total > 0);
        assert!(sample.memory_available <= sample.memory_total);
        assert!(sample.cpu.is_some_and(|v| (0.0..=100.0).contains(&v)));
        println!(
            "GPU adapters: {}, GPU counters: {}, volumes: {}, network counter: {}",
            sample.gpus.len(),
            sample
                .gpus
                .iter()
                .filter(|gpu| gpu.utilization.is_some())
                .count(),
            sample.volumes.len(),
            sample.receive_rate.is_some()
        );
    }

    #[test]
    fn reads_hardware_inventory_without_identifiers() {
        let data = inventory().unwrap();
        assert!(data["cpu"].as_str().is_some_and(|name| !name.is_empty()));
        assert!(data["disks"].is_array());
    }
}
