param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -notin @('Desktop', 'Core')) { throw 'PowerShell is required.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $projectRoot 'release\TimusiMessageGuard' }
$nodeExe = (Get-Command node.exe).Source
$nodeVersion = (& $nodeExe -v).Trim()
if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw "Node.js 24+ is required for packaging (found: $nodeVersion)." }
$packageRoot = [IO.Path]::GetFullPath($OutputDirectory)
$rootPath = [IO.Path]::GetPathRoot($packageRoot)
if ($packageRoot -eq $rootPath -or $packageRoot -eq [IO.Path]::GetFullPath($projectRoot)) { throw 'Refusing to package into a drive root or project root.' }
if (Test-Path -LiteralPath $packageRoot) {
    if ((Get-Item -LiteralPath $packageRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing to package into a junction/symlink.' }
    foreach ($folder in @('dist','web','docs','runtime','native','scripts','licenses','node_modules')) {
        $sub = Join-Path $packageRoot $folder
        if (Test-Path -LiteralPath $sub) {
            if ((Get-Item -LiteralPath $sub -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Refusing to remove junction/symlink: $sub" }
            Remove-Item -LiteralPath $sub -Recurse -Force
        }
    }
}
New-Item -ItemType Directory -Path $packageRoot -Force | Out-Null
foreach ($folder in @('runtime','native','scripts','licenses','dist','node_modules')) {
    New-Item -ItemType Directory -Path (Join-Path $packageRoot $folder) -Force | Out-Null
}
Copy-Item -LiteralPath (Join-Path $projectRoot 'dist\src') -Destination (Join-Path $packageRoot 'dist') -Recurse -Force
Get-ChildItem -LiteralPath (Join-Path $packageRoot 'dist') -Filter '*.js.map' -Recurse -File | Remove-Item -Force
Copy-Item -LiteralPath (Join-Path $projectRoot 'web') -Destination $packageRoot -Recurse -Force
Copy-Item -LiteralPath (Join-Path $projectRoot 'docs') -Destination $packageRoot -Recurse -Force
Copy-Item -LiteralPath (Join-Path $projectRoot 'node_modules\libzaungast') -Destination (Join-Path $packageRoot 'node_modules') -Recurse -Force
Copy-Item -LiteralPath (Join-Path $projectRoot 'node_modules\entities') -Destination (Join-Path $packageRoot 'node_modules') -Recurse -Force
Copy-Item -LiteralPath (Join-Path $projectRoot 'package.json') -Destination $packageRoot -Force
Copy-Item -LiteralPath $nodeExe -Destination (Join-Path $packageRoot 'runtime\node.exe') -Force
foreach ($file in @('Install.ps1','Uninstall.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $packageRoot 'scripts') -Force
}
foreach ($file in @('Install.cmd','Start.cmd','Demo.cmd','README.md','SECURITY.md','LICENSE','THIRD-PARTY-NOTICES.md','UI-preview.png')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $file) -Destination $packageRoot -Force
}
foreach ($licenseFile in Get-ChildItem -LiteralPath (Join-Path $projectRoot 'licenses') -File) {
    Copy-Item -LiteralPath $licenseFile.FullName -Destination (Join-Path $packageRoot 'licenses') -Force
}
$bundledNodeLicense = Join-Path (Split-Path -Parent $nodeExe) 'LICENSE'
$targetNodeLicense = Join-Path $packageRoot 'licenses\Node.js-LICENSE.txt'
if (Test-Path -LiteralPath $bundledNodeLicense) {
    Copy-Item -LiteralPath $bundledNodeLicense -Destination $targetNodeLicense -Force
} elseif (-not (Test-Path -LiteralPath $targetNodeLicense)) {
    throw 'Node.js LICENSE file not found for bundled runtime.'
}
# Generate the simple native shield icon using Windows drawing APIs; no remote asset.
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object Drawing.Bitmap 64,64
$graphics = [Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([Drawing.Color]::FromArgb(40,99,81))
$pen = New-Object Drawing.Pen ([Drawing.Color]::White), 4
$points = @((New-Object Drawing.PointF 32,10),(New-Object Drawing.PointF 49,18),(New-Object Drawing.PointF 47,37),(New-Object Drawing.PointF 32,53),(New-Object Drawing.PointF 17,37),(New-Object Drawing.PointF 15,18))
$graphics.DrawPolygon($pen, [Drawing.PointF[]]$points)
$graphics.DrawLines($pen, [Drawing.PointF[]]@((New-Object Drawing.PointF 23,31),(New-Object Drawing.PointF 30,38),(New-Object Drawing.PointF 42,24)))
$icon = [Drawing.Icon]::FromHandle($bitmap.GetHicon())
$iconPath = Join-Path $packageRoot 'native\guard.ico'
$iconStream = [IO.File]::Create($iconPath)
try { $icon.Save($iconStream) } finally { $iconStream.Dispose(); $icon.Dispose(); $pen.Dispose(); $graphics.Dispose(); $bitmap.Dispose() }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'The Windows .NET Framework C# compiler is missing.' }
$exePath = Join-Path $packageRoot 'TimusiMessageGuard.exe'
& $compiler /nologo /target:winexe /platform:x64 /optimize+ "/out:$exePath" "/win32icon:$iconPath" /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll (Join-Path $projectRoot 'native\TrayApp.cs')
if ($LASTEXITCODE -ne 0) { throw 'Native tray compilation failed.' }
$selfTest = Start-Process -FilePath $exePath -ArgumentList '--self-test' -Wait -PassThru -WindowStyle Hidden
if ($selfTest.ExitCode -ne 0) { throw 'Packaged native launcher self-test failed.' }
Write-Output "Built: $packageRoot"
