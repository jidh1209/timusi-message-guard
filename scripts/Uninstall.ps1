param([switch]$Preview)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -notin @('Desktop','Core')) { throw 'PowerShell is required.' }
$programsRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs'))
$installDir = [IO.Path]::GetFullPath((Join-Path $programsRoot 'TimusiMessageGuard'))
$startMenuRoot = [IO.Path]::GetFullPath([Environment]::GetFolderPath('Programs'))
$startMenu = [IO.Path]::GetFullPath((Join-Path $startMenuRoot 'Timusi Message Guard'))
if ($installDir -ne (Join-Path $programsRoot 'TimusiMessageGuard') -or $startMenu -ne (Join-Path $startMenuRoot 'Timusi Message Guard')) { throw 'Unexpected uninstall paths.' }
Write-Output 'The following program files would be removed. Your message history will be kept.'
$targets = @($installDir, $startMenu)
foreach ($target in $targets) {
    if (Test-Path -LiteralPath $target) { Get-ChildItem -LiteralPath $target -Force | Select-Object FullName, Mode }
}
if ($Preview) { return }
$answer = Read-Host 'Type UNINSTALL to remove these program files, or press Enter to cancel'
if ($answer -cne 'UNINSTALL') { Write-Output 'Cancelled.'; return }
$exe = Join-Path $installDir 'TimusiMessageGuard.exe'
if (Test-Path -LiteralPath $exe) {
    Start-Process -FilePath $exe -ArgumentList '--quit' -WindowStyle Hidden -Wait | Out-Null
    Start-Process -FilePath $exe -ArgumentList @('--quit','--demo') -WindowStyle Hidden -Wait | Out-Null
    foreach ($modeData in @((Join-Path $env:LOCALAPPDATA 'TimusiMessageGuard'), (Join-Path $env:LOCALAPPDATA 'TimusiMessageGuard-demo'))) {
        $sessionFile = Join-Path $modeData 'session.json'
        if (Test-Path -LiteralPath $sessionFile) {
            try {
                $sessionInfo = Get-Content -LiteralPath $sessionFile -Raw | ConvertFrom-Json
                $parsedPid = 0
                if ($null -ne $sessionInfo -and [Int32]::TryParse([string]$sessionInfo.pid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                    $coreProcess = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                    if ($coreProcess -and $coreProcess.Path -eq (Join-Path $installDir 'runtime\node.exe')) {
                        if (-not $coreProcess.WaitForExit(20000)) { throw 'Message Guard is still stopping. Retry uninstall after it exits.' }
                    }
                }
            } catch {
                if ($_.Exception.Message -like 'Message Guard is still stopping*') { throw }
            }
        }
    }
}
Remove-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'TimusiMessageGuard' -ErrorAction SilentlyContinue
Remove-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TimusiMessageGuard' -ErrorAction SilentlyContinue
# Leave installDir before removing files so Windows never blocks deletion due to an active CWD.
Set-Location -LiteralPath $env:TEMP
# Inspect exact absolute files, reject junctions, and delete in small batches using
# only native PowerShell. Never recurse through an unverified/reparse target.
foreach ($target in $targets) {
    if (-not (Test-Path -LiteralPath $target)) { continue }
    $queue = New-Object 'System.Collections.Generic.Queue[string]'
    $queue.Enqueue($target)
    $collected = New-Object 'System.Collections.Generic.List[System.IO.FileSystemInfo]'
    while ($queue.Count -gt 0) {
        $directory = $queue.Dequeue()
        if ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A junction/symlink was found; remove this installation manually.' }
        foreach ($child in Get-ChildItem -LiteralPath $directory -Force) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A junction/symlink was found; remove this installation manually.' }
            $collected.Add($child)
            if ($child.PSIsContainer) { $queue.Enqueue($child.FullName) }
        }
    }
    $entries = @($collected.ToArray())
    foreach ($entry in $entries) {
        $resolved = [IO.Path]::GetFullPath($entry.FullName)
        if (-not $resolved.StartsWith($target + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Path escaped the uninstall target.' }
    }
    $files = @($entries | Where-Object { -not $_.PSIsContainer })
    for ($offset=0; $offset -lt $files.Count; $offset+=50) {
        $files | Select-Object -Skip $offset -First 50 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
    }
    $entries | Where-Object PSIsContainer | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
    Remove-Item -LiteralPath $target
}
Write-Output ('Uninstalled. History retained at: ' + (Join-Path $env:LOCALAPPDATA 'TimusiMessageGuard'))
