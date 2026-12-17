param([switch]$NoStart, [switch]$NoAutoStart, [switch]$Preview)
$ErrorActionPreference = 'Stop'
$packageRoot = Split-Path -Parent $PSScriptRoot
$programsRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs'))
$installDir = [IO.Path]::GetFullPath((Join-Path $programsRoot 'TimusiMessageGuard'))
$startMenuRoot = [IO.Path]::GetFullPath([Environment]::GetFolderPath('Programs'))
$startMenu = [IO.Path]::GetFullPath((Join-Path $startMenuRoot 'Timusi Message Guard'))
$dataDir = Join-Path $env:LOCALAPPDATA 'TimusiMessageGuard'
function Assert-SafeDirectory([string]$dir) {
    if (-not (Test-Path -LiteralPath $dir)) { return }
    $rootItem = Get-Item -LiteralPath $dir -Force
    if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "A junction/symlink was found at: $dir" }
    $queue = New-Object 'System.Collections.Generic.Queue[string]'
    $queue.Enqueue($dir)
    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        foreach ($child in Get-ChildItem -LiteralPath $current -Force) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "A junction/symlink was found inside: $dir" }
            if ($child.PSIsContainer) { $queue.Enqueue($child.FullName) }
        }
    }
}
foreach ($checkDir in @($programsRoot, $installDir, $startMenuRoot, $startMenu)) {
    if (Test-Path -LiteralPath $checkDir) {
        if ((Get-Item -LiteralPath $checkDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Refusing to install through a junction/symlink: $checkDir" }
    }
}
Assert-SafeDirectory $installDir
Assert-SafeDirectory $startMenu
$sourceExe = Join-Path $packageRoot 'TimusiMessageGuard.exe'
if (-not (Test-Path -LiteralPath $sourceExe)) { throw 'Please run Install.cmd from the complete extracted release folder.' }
$probe = Start-Process -FilePath $sourceExe -ArgumentList '--self-test' -WindowStyle Hidden -Wait -PassThru
if ($probe.ExitCode -ne 0) { throw 'Package verification failed; installation was not started.' }
if ($Preview) {
    [pscustomobject]@{ Package=$packageRoot; InstallDirectory=$installDir; HistoryDirectory=$dataDir; LoginStartup=(-not $NoAutoStart); AdministratorRequired=$false }
    return
}
New-Item -ItemType Directory -Path $installDir -Force | Out-Null
$installedExe = Join-Path $installDir 'TimusiMessageGuard.exe'
if (Test-Path -LiteralPath $installedExe) {
    $stop = Start-Process -FilePath $installedExe -ArgumentList '--quit' -WindowStyle Hidden -Wait -PassThru
    Start-Process -FilePath $installedExe -ArgumentList @('--quit','--demo') -WindowStyle Hidden -Wait | Out-Null
    foreach ($modeData in @($dataDir, (Join-Path $env:LOCALAPPDATA 'TimusiMessageGuard-demo'))) {
        $sessionFile = Join-Path $modeData 'session.json'
        if (Test-Path -LiteralPath $sessionFile) {
            try {
                $sessionInfo = Get-Content -LiteralPath $sessionFile -Raw | ConvertFrom-Json
                $parsedPid = 0
                if ($null -ne $sessionInfo -and [Int32]::TryParse([string]$sessionInfo.pid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                    $coreProcess = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                    if ($coreProcess -and $coreProcess.Path -eq (Join-Path $installDir 'runtime\node.exe')) {
                        if (-not $coreProcess.WaitForExit(20000)) { throw 'Message Guard is still stopping. Retry installation after it exits.' }
                    }
                }
            } catch [System.InvalidOperationException] { throw } catch {
                if ($_.Exception.Message -like 'Message Guard is still stopping*') { throw }
            }
        }
    }
}
if ([IO.Path]::GetFullPath($packageRoot) -ne [IO.Path]::GetFullPath($installDir)) {
    Assert-SafeDirectory $installDir
    foreach ($existing in Get-ChildItem -LiteralPath $installDir -Force) {
        $resolved = [IO.Path]::GetFullPath($existing.FullName)
        if (-not $resolved.StartsWith($installDir + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Path escaped install directory.' }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
    foreach ($entry in Get-ChildItem -LiteralPath $packageRoot) { Copy-Item -LiteralPath $entry.FullName -Destination $installDir -Recurse -Force }
}
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not $NoAutoStart) {
    New-Item -Path $runKey -Force | Out-Null
    New-ItemProperty -Path $runKey -Name 'TimusiMessageGuard' -PropertyType String -Value ('"' + $installedExe + '" --background') -Force | Out-Null
}
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Timusi Message Guard'
New-Item -ItemType Directory -Path $startMenu -Force | Out-Null
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut((Join-Path $startMenu '提姆丝Message Guard.lnk'))
$shortcut.TargetPath = $installedExe
$shortcut.WorkingDirectory = $installDir
$shortcut.IconLocation = $installedExe
$shortcut.Save()
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TimusiMessageGuard'
New-Item -Path $uninstallKey -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name DisplayName -Value '提姆丝Message Guard' -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name DisplayVersion -Value '0.1.0' -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name Publisher -Value 'jidh1209 (open-source build)' -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name InstallLocation -Value $installDir -Force | Out-Null
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$uninstallCommand = '"' + $psExe + '" -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $installDir 'scripts\Uninstall.ps1') + '"'
New-ItemProperty -Path $uninstallKey -Name UninstallString -Value $uninstallCommand -Force | Out-Null
Write-Output "Installed: $installDir"
Write-Output "History:   $dataDir"
if (-not $NoStart) { Start-Process -FilePath $installedExe -WindowStyle Hidden | Out-Null }
