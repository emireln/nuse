function Get-UsbVolume([char]$Letter) {
    $partition = Get-Partition -DriveLetter $Letter -ErrorAction SilentlyContinue
    if (!$partition -or $partition.IsBoot -or $partition.IsSystem -or $partition.IsReadOnly) { return }
    $disk = Get-Disk -Number $partition.DiskNumber
    if ($disk.BusType -ne 'USB' -or $disk.PartitionStyle -ne 'GPT' -or $disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly) { return }
    # Windows Setup must be able to rediscover the media after WinPE starts.
    # EFI system partitions can boot but Windows leaves them without a letter.
    $type = [guid]::Empty
    if (![guid]::TryParse([string]$partition.GptType, [ref]$type) -or
        $type -ne [guid]'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7') { return }
    $volume = Get-Volume -DriveLetter $Letter
    if ($volume.FileSystem -eq 'FAT32') { $volume }
}
