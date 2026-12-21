[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$cpu = Get-CimInstance Win32_Processor -Property Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed
$board = Get-CimInstance Win32_BaseBoard -Property Manufacturer,Product | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem -Property Caption
$disks = @(Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object {
    @{ name = $_.FriendlyName; media = $_.MediaType.ToString(); size = [uint64]$_.Size }
})
if (!$disks.Count) {
    $disks = @(Get-CimInstance Win32_DiskDrive -Property Model,MediaType,Size | ForEach-Object {
        @{ name = $_.Model; media = $_.MediaType; size = [uint64]$_.Size }
    })
}
@{
    cpu = (($cpu.Name | ForEach-Object { $_.Trim() } | Select-Object -Unique) -join ' / ')
    cores = ($cpu | Measure-Object NumberOfCores -Sum).Sum
    threads = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
    maxMhz = ($cpu | Measure-Object MaxClockSpeed -Maximum).Maximum
    board = ("$($board.Manufacturer) $($board.Product)").Trim()
    os = $os.Caption
    disks = $disks
} | ConvertTo-Json -Depth 4 -Compress
