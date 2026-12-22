$ErrorActionPreference = 'Stop'
$system = [Environment]::SystemDirectory
$work = Join-Path (Join-Path (Split-Path $system) 'Temp') ('NuseOffline-' + [guid]::NewGuid().ToString('N'))
$access = [Security.AccessControl.DirectorySecurity]::new()
$access.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)')
$mounted = $false
$created = $false
$client = $null
$stream = $null
$mount = Join-Path $work 'mount'

function Send-Header([byte]$Status, [long]$Size) {
    $stream.WriteByte($Status)
    $length = [BitConverter]::GetBytes($Size)
    $stream.Write($length, 0, $length.Length)
}

function Set-OfflineRegistry([string]$Mount, $Settings) {
    $tag = 'NuseOffline' + [guid]::NewGuid().ToString('N')
    $hives = [ordered]@{
        'HKLM' = @{
            Root = [Microsoft.Win32.Registry]::LocalMachine
            File = Join-Path $Mount 'Windows\System32\config\SOFTWARE'
            Changes = @($Settings | Where-Object path -like 'HKLM:\SOFTWARE\*')
        }
        'HKU' = @{
            Root = [Microsoft.Win32.Registry]::Users
            File = Join-Path $Mount 'Users\Default\NTUSER.DAT'
            Changes = @($Settings | Where-Object path -like 'HKCU:\*')
        }
    }
    $reg = Join-Path $system 'reg.exe'
    foreach ($scope in $hives.Keys) {
        $hive = $hives[$scope]
        if (!$hive.Changes.Count) { continue }
        & $reg load "$scope\$tag" $hive.File
        if ($LASTEXITCODE -ne 0) { throw "Could not load the offline $scope hive" }
        try {
            foreach ($change in $hive.Changes) {
                $prefix = if ($scope -eq 'HKLM') { 'HKLM:\SOFTWARE\' } else { 'HKCU:\' }
                $path = "$tag\" + $change.path.Substring($prefix.Length)
                if ($change.value -eq '<RemoveEntry>') {
                    $key = $hive.Root.OpenSubKey($path, $true)
                    if ($key) {
                        try { $key.DeleteValue($change.name, $false) } finally { $key.Dispose() }
                    }
                } else {
                    $key = $hive.Root.CreateSubKey($path)
                    try {
                        $value = switch ($change.type) {
                            'DWord' { [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$change.value), 0) }
                            'QWord' { [BitConverter]::ToInt64([BitConverter]::GetBytes([uint64]$change.value), 0) }
                            'String' { [string]$change.value }
                            default { throw 'Unsupported offline registry type' }
                        }
                        $key.SetValue($change.name, $value, [Microsoft.Win32.RegistryValueKind]$change.type)
                    } finally { $key.Dispose() }
                }
            }
        } finally {
            & $reg unload "$scope\$tag"
            if ($LASTEXITCODE -ne 0) { throw "Could not unload the offline $scope hive" }
        }
    }
}

try {
    $client = [Net.Sockets.TcpClient]::new('127.0.0.1', [int]$request.port)
    $stream = $client.GetStream()
    $greeting = [Text.Encoding]::ASCII.GetBytes($request.token)
    $stream.Write($greeting, 0, $greeting.Length)

    if ([IO.Directory]::Exists($work)) { throw 'Offline working directory already exists' }
    $null = [IO.Directory]::CreateDirectory($work, $access)
    $created = $true
    $scratch = Join-Path $work 'scratch'
    $null = New-Item -Path $mount,$scratch -ItemType Directory
    $dismLog = Join-Path $work 'dism.log'
    $workingImage = Join-Path $work 'service.wim'
    $dism = @{ LogPath = $dismLog; ScratchDirectory = $scratch }
    $options = $request.options
    Export-WindowsImage -SourceImagePath $options.source -SourceIndex $options.imageIndex -DestinationImagePath $workingImage -CompressionType Max -CheckIntegrity @dism | Out-Null
    Mount-WindowsImage -ImagePath $workingImage -Index 1 -Path $mount -CheckIntegrity @dism | Out-Null
    $mounted = $true
    if ($settings.packages.Count) {
        Get-AppxProvisionedPackage -Path $mount @dism |
            Where-Object DisplayName -in $settings.packages |
            ForEach-Object { Remove-AppxProvisionedPackage -Path $mount -PackageName $_.PackageName @dism | Out-Null }
    }
    foreach ($feature in $settings.features) {
        Enable-WindowsOptionalFeature -Path $mount -FeatureName $feature -All -LimitAccess @dism | Out-Null
    }
    if ($options.driverFolder) {
        Add-WindowsDriver -Path $mount -Driver $options.driverFolder -Recurse @dism | Out-Null
    }
    if ($options.includeSystemDrivers) {
        $driverExport = Join-Path $work 'drivers'
        $null = New-Item -Path $driverExport -ItemType Directory
        $exported = @(Export-WindowsDriver -Online -Destination $driverExport @dism)
        if ($exported.Count) {
            Add-WindowsDriver -Path $mount -Driver $driverExport -Recurse @dism | Out-Null
        }
    }
    foreach ($update in $options.updates) {
        Add-WindowsPackage -Path $mount -PackagePath $update -PreventPending @dism | Out-Null
    }
    if ($settings.registry.Count) { Set-OfflineRegistry $mount $settings.registry }
    if ($options.cleanup) {
        & (Join-Path $system 'dism.exe') "/Image:$mount" /Cleanup-Image /StartComponentCleanup "/LogPath:$dismLog" "/ScratchDir:$scratch"
        if ($LASTEXITCODE -ne 0) { throw "Offline component cleanup exited with code $LASTEXITCODE" }
    }
    Dismount-WindowsImage -Path $mount -Save -CheckIntegrity @dism | Out-Null
    $mounted = $false
    if ($request.esd) {
        $output = Join-Path $work 'install.esd'
        Export-WindowsImage -SourceImagePath $workingImage -SourceIndex 1 -DestinationImagePath $output -CompressionType Recovery -CheckIntegrity @dism | Out-Null
    } else { $output = $workingImage }
    $file = [IO.File]::OpenRead($output)
    try {
        Send-Header 0 $file.Length
        $file.CopyTo($stream, 1MB)
    } finally { $file.Dispose() }
} catch {
    if ($stream) {
        try {
            $summary = $_.Exception.Message
            if ($dismLog -and (Test-Path -LiteralPath $dismLog)) {
                $summary += [Environment]::NewLine + ((Get-Content -LiteralPath $dismLog -Tail 24 -ErrorAction SilentlyContinue) -join [Environment]::NewLine)
            }
            $message = [Text.Encoding]::UTF8.GetBytes($summary)
            Send-Header 1 $message.Length
            $stream.Write($message, 0, $message.Length)
        } catch {}
    }
    exit 1
} finally {
    if ($client) { $client.Dispose() }
    if ($mounted) {
        try {
            Dismount-WindowsImage -Path $mount -Discard @dism | Out-Null
            $mounted = $false
        } catch {}
    }
    if ($created -and !$mounted) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
exit 0
