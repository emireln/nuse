$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$restart = $false

function Invoke-Native([string]$Name, [string[]]$Arguments) {
    & (Join-Path ([Environment]::SystemDirectory) $Name) @Arguments
    switch ($LASTEXITCODE) {
        0 {}
        3010 { $script:restart = $true }
        default { throw "$Name exited with code $LASTEXITCODE" }
    }
}

function Get-RegistryValue($Change) {
    if (-not (Test-Path -LiteralPath $Change.path)) { return $null }
    $key = Get-Item -LiteralPath $Change.path
    $key.GetValue($Change.name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}

function Set-RegistryValue($Change, $Value) {
    if ($Change.path.StartsWith('HKCU:\')) {
        $hive = [Microsoft.Win32.Registry]::CurrentUser
        $path = $Change.path.Substring(6)
    } elseif ($Change.path.StartsWith('HKLM:\')) {
        $hive = [Microsoft.Win32.Registry]::LocalMachine
        $path = $Change.path.Substring(6)
    } else {
        $hive = [Microsoft.Win32.Registry]::Users
        $path = $Change.path.Substring('Registry::HKEY_USERS\'.Length)
    }
    if ($Value -eq '<RemoveEntry>') {
        $key = $hive.OpenSubKey($path, $true)
        if ($key) {
            try { $key.DeleteValue($Change.name, $false) } finally { $key.Dispose() }
        }
        return
    }
    $key = $hive.CreateSubKey($path)
    try {
        if ($Change.type -eq 'DWord') {
            $Value = [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$Value), 0)
        } elseif ($Change.type -eq 'QWord') {
            $Value = [BitConverter]::ToInt64([BitConverter]::GetBytes([uint64]$Value), 0)
        }
        $key.SetValue($Change.name, $Value, [Microsoft.Win32.RegistryValueKind]$Change.type)
    } finally { $key.Dispose() }
}

function Set-DnsProfile([string[]]$Servers) {
    $adapters = @(Get-NetAdapter -Physical | Where-Object Status -eq Up)
    if (!$adapters.Count) { throw 'No active physical network adapter' }
    foreach ($adapter in $adapters) {
        if ($Servers.Count) {
            Set-DnsClientServerAddress -InterfaceIndex $adapter.ifIndex -ServerAddresses $Servers
        } else {
            Set-DnsClientServerAddress -InterfaceIndex $adapter.ifIndex -ResetServerAddresses
        }
    }
    Clear-DnsClientCache
}

function Measure-DnsServer([string]$Address) {
    $times = @(1..3 | ForEach-Object {
        $client = [Net.Sockets.TcpClient]::new()
        try {
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $connection = $client.ConnectAsync($Address, 53)
            if ($connection.Wait(900) -and $client.Connected) { $timer.Elapsed.TotalMilliseconds }
        } catch {
            # Unreachable candidates are excluded.
        } finally { $client.Dispose() }
    })
    if ($times.Count) { ($times | Measure-Object -Average).Average } else { [double]::PositiveInfinity }
}

function Invoke-Operation($Item) {
    switch ($Item.operation) {
        'hibernate' {
            $mode = if ($action -eq 'undo') { 'on' } else { 'off' }
            Invoke-Native 'powercfg.exe' @('/hibernate', $mode)
        }
        'restorePoint' {
            $before = @(Get-ComputerRestorePoint | Select-Object -ExpandProperty SequenceNumber)
            Checkpoint-Computer -Description 'Nuse' -RestorePointType MODIFY_SETTINGS
            $created = @(Get-ComputerRestorePoint | Where-Object { $_.SequenceNumber -notin $before })
            if (!$created.Count) { throw 'Windows did not create a new restore point' }
        }
        'componentCleanup' { Invoke-Native 'dism.exe' @('/Online','/Cleanup-Image','/StartComponentCleanup','/NoRestart') }
        'tempCleanup' {
            $temp = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp'
            $root = Get-Item -LiteralPath $temp -Force
            if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'TEMP is a reparse point' }
            $cutoff = [DateTime]::UtcNow.AddDays(-7)
            Get-ChildItem -LiteralPath $root.FullName -File -Force |
                Where-Object { $_.LastWriteTimeUtc -lt $cutoff -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
                Remove-Item -Force -ErrorAction Continue
        }
        'removeWidgets' {
            Get-AppxPackage -Name 'MicrosoftWindows.Client.WebExperience' |
                ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName }
        }
        'networkReset' {
            Invoke-Native 'netsh.exe' @('winsock','reset')
            Invoke-Native 'netsh.exe' @('int','ip','reset')
            $script:restart = $true
        }
        'resetUpdate' {
            $running = @(Get-Service wuauserv,bits | Where-Object Status -eq Running)
            try {
                Stop-Service -Name bits,wuauserv
                $folder = Join-Path (Split-Path ([Environment]::SystemDirectory)) 'SoftwareDistribution\Download'
                if (Test-Path -LiteralPath $folder) {
                    Rename-Item -LiteralPath $folder -NewName ('Download.Nuse.' + [guid]::NewGuid().ToString('N'))
                }
            } finally { $running | Start-Service }
        }
        'repair' {
            Invoke-Native 'dism.exe' @('/Online','/Cleanup-Image','/RestoreHealth','/NoRestart')
            Invoke-Native 'sfc.exe' @('/scannow')
        }
        'ntp' {
            Start-Service W32Time
            Invoke-Native 'w32tm.exe' @('/config','/manualpeerlist:pool.ntp.org,0x8','/syncfromflags:manual','/update')
            Invoke-Native 'w32tm.exe' @('/resync')
        }
        'ssh' {
            $capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'
            if ($capability.State -ne 'Installed') {
                $result = Add-WindowsCapability -Online -Name $capability.Name
                if ($result.RestartNeeded) { $script:restart = $true; return }
            }
            Set-Service -Name sshd -StartupType Automatic
            Start-Service -Name sshd
        }
        'regBackup' {
            Set-RegistryValue @{path='HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Configuration Manager';name='EnablePeriodicBackup';type='DWord'} '1'
            $task = New-ScheduledTaskAction -Execute (Join-Path ([Environment]::SystemDirectory) 'schtasks.exe') -Argument '/run /tn "\Microsoft\Windows\Registry\RegIdleBackup"'
            $trigger = New-ScheduledTaskTrigger -Daily -At ([DateTime]::Today.AddMinutes(30))
            Register-ScheduledTask -TaskName 'Nuse Registry Backup' -Action $task -Trigger $trigger -User 'SYSTEM' -Force | Out-Null
        }
        'legacyBoot' { Invoke-Native 'bcdedit.exe' @('/set','{current}','bootmenupolicy','legacy') }
        'standardBoot' { Invoke-Native 'bcdedit.exe' @('/set','{current}','bootmenupolicy','standard') }
        'balanced' { Invoke-Native 'powercfg.exe' @('/setactive','SCHEME_BALANCED') }
        'ultimate' {
            $source = 'e9a42b02-d5df-448d-aa00-03f14749eb61'
            $plan = '72129f28-4668-4d1e-86e6-000000000001'
            $schemes = Invoke-Native 'powercfg.exe' @('/list')
            if ($schemes -notmatch $plan) { Invoke-Native 'powercfg.exe' @('/duplicatescheme',$source,$plan) }
            Invoke-Native 'powercfg.exe' @('/setactive',$plan)
        }
        'dns' { Set-DnsProfile $Item.dns }
        'dnsFastest' {
            $google = Measure-DnsServer '8.8.8.8'
            $cloudflare = Measure-DnsServer '1.1.1.1'
            if ([double]::IsPositiveInfinity([math]::Min($google,$cloudflare))) { throw 'Neither DNS server answered' }
            if ($google -lt $cloudflare) {
                Set-DnsProfile @('8.8.8.8','8.8.4.4','2001:4860:4860::8888','2001:4860:4860::8844')
            } else {
                Set-DnsProfile @('1.1.1.1','1.0.0.1','2606:4700:4700::1111','2606:4700:4700::1001')
            }
        }
        default { throw 'Unsupported Windows operation' }
    }
}

if ($action -eq 'status') {
    $installed = @(Get-AppxPackage | Select-Object -ExpandProperty Name)
    $detected = foreach ($item in $entries) {
        if ($item.package) {
            if ($item.package -in $installed) { $item.id }
        } elseif ($item.registry.Count -and !$item.operation -and !$item.services) {
            $matched = $true
            foreach ($change in $item.registry) {
                $actual = Get-RegistryValue $change
                if ($change.value -eq '<RemoveEntry>') {
                    $matched = $matched -and $null -eq $actual
                } else {
                    $matched = $matched -and $null -ne $actual -and [string]$actual -eq $change.value
                }
            }
            if ($matched) { $item.id }
        }
    }
    ConvertTo-Json -Compress -InputObject @($detected | Where-Object { $_ })
    exit 0
}

$failed = $false
foreach ($item in $entries) {
    try {
        if ($item.package) {
            if ($action -eq 'deprovision') {
                $installed = @(Get-AppxPackage -AllUsers -Name $item.package -PackageTypeFilter Bundle |
                    Where-Object Name -eq $item.package)
                if (!$installed.Count) {
                    $installed = @(Get-AppxPackage -AllUsers -Name $item.package -PackageTypeFilter Main |
                        Where-Object Name -eq $item.package)
                }
                foreach ($package in $installed) { Remove-AppxPackage -Package $package.PackageFullName -AllUsers }
                Get-AppxProvisionedPackage -Online | Where-Object DisplayName -eq $item.package |
                    ForEach-Object {
                        $result = Remove-AppxProvisionedPackage -Online -PackageName $_.PackageName
                        if ($result.RestartNeeded) { $restart = $true }
                    }
            } else {
                Get-AppxPackage -Name $item.package | Where-Object Name -eq $item.package |
                    ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName }
            }
        }
        foreach ($feature in $item.features) {
            $result = if ($action -eq 'undo') {
                Disable-WindowsOptionalFeature -Online -FeatureName $feature -NoRestart
            } else {
                Enable-WindowsOptionalFeature -Online -FeatureName $feature -All -NoRestart
            }
            if ($result.RestartNeeded) { $restart = $true }
        }
        if ($action -eq 'apply' -and $item.operation -eq 'hibernate') { Invoke-Operation $item }
        foreach ($change in $item.registry) {
            $value = if ($action -eq 'undo') { $change.default } else { $change.value }
            Set-RegistryValue $change $value
        }
        foreach ($service in $item.services) {
            if (Get-Service -Name $service.name -ErrorAction SilentlyContinue) {
                $startup = if ($action -eq 'undo') { $service.default } else { $service.value }
                Set-Service -Name $service.name -StartupType $startup
            }
        }
        if ($item.operation -and !($item.operation -eq 'hibernate' -and $action -eq 'apply')) {
            Invoke-Operation $item
        }
        Write-Output "$($item.id): OK"
    } catch {
        [Console]::Error.WriteLine("$($item.id): $($_.Exception.Message)")
        if ($item.operation -eq 'restorePoint') { exit 3 }
        $failed = $true
    }
}
if ($failed) { exit 1 }
if ($restart) { exit 42 }
exit 0
