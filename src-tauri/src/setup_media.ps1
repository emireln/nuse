$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$system = [Environment]::SystemDirectory
$mounted = $false

function Get-UsbVolume([char]$Letter) {
    $partition = Get-Partition -DriveLetter $Letter -ErrorAction SilentlyContinue
    if (!$partition -or $partition.IsBoot -or $partition.IsSystem -or $partition.IsReadOnly) { return }
    $disk = Get-Disk -Number $partition.DiskNumber
    if ($disk.BusType -ne 'USB' -or $disk.PartitionStyle -ne 'GPT' -or $disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly) { return }
    $volume = Get-Volume -DriveLetter $Letter
    if ($volume.FileSystem -eq 'FAT32') { $volume }
}

function Split-SetupWim([string]$Source, [string]$Destination, [string]$Scratch) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class NuseWim {
    [DllImport("wimgapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr WIMCreateFile(string path, uint access, uint disposition,
        uint flags, uint compression, IntPtr result);
    [DllImport("wimgapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool WIMSetTemporaryPath(IntPtr image, string path);
    [DllImport("wimgapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool WIMSplitFile(IntPtr image, string path, ref long size, uint flags);
    [DllImport("wimgapi.dll", ExactSpelling = true)]
    private static extern bool WIMCloseHandle(IntPtr image);

    public static void Split(string input, string output, string scratch) {
        const uint readAccess = 0x80000000;
        const uint openExisting = 3;
        IntPtr image = WIMCreateFile(input, readAccess, openExisting, 0, 0, IntPtr.Zero);
        if (image == IntPtr.Zero || image == new IntPtr(-1)) throw new Win32Exception();
        try {
            long size = 3800L * 1024 * 1024;
            if (!WIMSetTemporaryPath(image, scratch) || !WIMSplitFile(image, output, ref size, 0))
                throw new Win32Exception();
        } finally {
            WIMCloseHandle(image);
        }
    }
}
'@
    [NuseWim]::Split($Source, $Destination, $Scratch)
}

try {
    if ($data.usb) {
        $usb = Get-UsbVolume $data.destination[0]
        if (!$usb) { exit 11 }
        $usbRoot = $data.destination + '\'
        $existing = @(Get-ChildItem -LiteralPath $usbRoot -Force | Where-Object Name -notin 'System Volume Information','$RECYCLE.BIN')
        if ($existing.Count) { exit 11 }
    } else {
        $kits = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\Assessment and Deployment Kit\Deployment Tools'
        $oscdimg = Join-Path $kits 'amd64\Oscdimg\oscdimg.exe'
        if (!(Test-Path -LiteralPath $oscdimg -PathType Leaf)) { exit 10 }
        if (Test-Path -LiteralPath $data.destination) { exit 13 }
    }

    $image = Get-DiskImage -ImagePath $data.source
    if (!$image.Attached) {
        $image = Mount-DiskImage -ImagePath $data.source -StorageType ISO -Access ReadOnly -PassThru
        $mounted = $true
    }
    $volumes = @($image | Get-Volume | Where-Object DriveLetter)
    if ($volumes.Count -ne 1) { exit 12 }
    $iso = $volumes[0].DriveLetter + ':\'
    $setup = Join-Path $iso 'setup.exe'
    $wim = Join-Path $iso 'sources\install.wim'
    $esd = Join-Path $iso 'sources\install.esd'
    if (!(Test-Path -LiteralPath $setup) -or (!(Test-Path -LiteralPath $wim) -and !(Test-Path -LiteralPath $esd))) { exit 12 }
    $signature = Get-AuthenticodeSignature -LiteralPath $setup
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)O=Microsoft Corporation(?:,|$)') { exit 12 }

    $stage = Join-Path $data.work 'media'
    $null = New-Item -ItemType Directory -Path $stage
    & (Join-Path $system 'robocopy.exe') $iso $stage /E /XJ /R:0 /W:0 /NFL /NDL /NP
    if ($LASTEXITCODE -ge 8) { throw "Robocopy exited with code $LASTEXITCODE" }
    Copy-Item -LiteralPath (Join-Path $data.work 'autounattend.xml') -Destination $stage

    if ($data.usb) {
        $large = @(Get-ChildItem -LiteralPath $stage -File -Recurse | Where-Object Length -ge 4GB)
        if ($large.Count) {
            if ($large.Count -ne 1 -or $large[0].FullName -ne (Join-Path $stage 'sources\install.wim')) { exit 14 }
            $swm = Join-Path $stage 'sources\install.swm'
            try { Split-SetupWim $large[0].FullName $swm $data.work }
            catch { [Console]::Error.WriteLine($_.Exception.Message); exit 14 }
            $parts = @(Get-ChildItem -LiteralPath (Split-Path $swm) -Filter 'install*.swm' -File)
            if (!$parts.Count -or @($parts | Where-Object Length -ge 4GB).Count -or !(Test-Path -LiteralPath $swm)) { exit 14 }
            Remove-Item -LiteralPath $large[0].FullName
        }
        if (!(Test-Path -LiteralPath (Join-Path $stage 'efi\boot\bootx64.efi'))) { exit 12 }
        $total = (Get-ChildItem -LiteralPath $stage -File -Recurse | Measure-Object -Property Length -Sum).Sum
        $current = Get-UsbVolume $data.destination[0]
        if (!$current -or !$current.UniqueId -or $current.UniqueId -ne $usb.UniqueId -or $current.SizeRemaining -lt $total) { exit 11 }
        $existing = @(Get-ChildItem -LiteralPath $usbRoot -Force | Where-Object Name -notin 'System Volume Information','$RECYCLE.BIN')
        if ($existing.Count) { exit 11 }
        & (Join-Path $system 'robocopy.exe') $stage $usbRoot /E /XJ /R:0 /W:0 /NFL /NDL /NP
        if ($LASTEXITCODE -ge 8) { throw "USB copy exited with code $LASTEXITCODE" }
    } else {
        Push-Location -LiteralPath $stage
        try {
            if (!(Test-Path -LiteralPath 'boot\etfsboot.com') -or !(Test-Path -LiteralPath 'efi\microsoft\boot\efisys.bin')) { exit 12 }
            $output = Join-Path $data.work 'nuse.iso'
            & $oscdimg '-bootdata:2#p0,e,bboot\etfsboot.com#pEF,e,befi\microsoft\boot\efisys.bin' -m -o -u2 -udfver102 '.' $output
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $output)) { throw "Oscdimg exited with code $LASTEXITCODE" }
            [IO.File]::Copy($output, $data.destination, $false)
        } finally { Pop-Location }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($mounted) { Dismount-DiskImage -ImagePath $data.source -ErrorAction Continue | Out-Null }
}
exit 0
