param(
    [string]$Library = $env:PAPERLINK_LIBRARY,
    [int]$Port = 41743,
    [switch]$InstallShortcut,
    [switch]$ChooseLibrary
)

$ErrorActionPreference = 'Stop'
$workspace = Split-Path -Parent $PSScriptRoot
$settingsDirectory = Join-Path $env:LOCALAPPDATA 'PaperLink'
$lastLibraryFile = Join-Path $settingsDirectory 'last-library.json'
function Test-Library([string]$Path) {
    if (-not $Path) { return $false }
    return ((Test-Path -LiteralPath (Join-Path $Path 'library.yaml') -PathType Leaf) -or
        (Test-Path -LiteralPath (Join-Path $Path 'papers.csv') -PathType Leaf))
}
if (-not $Library -and -not $ChooseLibrary) {
    if (Test-Path -LiteralPath $lastLibraryFile -PathType Leaf) {
        try {
            $saved = Get-Content -LiteralPath $lastLibraryFile -Encoding UTF8 -Raw | ConvertFrom-Json
            if (Test-Library $saved.library) {
                $Library = $saved.library
                if (-not $PSBoundParameters.ContainsKey('Port') -and $saved.port -in (41743..41748)) {
                    $Port = $saved.port
                }
            }
        } catch {
            Write-Warning 'PaperLink could not read the last library setting.'
        }
    }
    $documents = [Environment]::GetFolderPath('MyDocuments')
    $defaultLibrary = Join-Path $documents 'PaperLink\My Library'
    if (-not $Library -and (Test-Library $defaultLibrary)) { $Library = $defaultLibrary }
}
if ($ChooseLibrary -or -not $Library) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $dialog = New-Object System.Windows.Forms.Form
    $dialog.Text = 'PaperLink'
    $dialog.StartPosition = 'CenterScreen'
    $dialog.FormBorderStyle = 'FixedDialog'
    $dialog.MaximizeBox = $false
    $dialog.MinimizeBox = $false
    $dialog.ClientSize = New-Object System.Drawing.Size(448, 128)
    $panel = New-Object System.Windows.Forms.FlowLayoutPanel
    $panel.Dock = 'Fill'
    $panel.Padding = New-Object System.Windows.Forms.Padding(16)
    $label = New-Object System.Windows.Forms.Label
    $label.Text = '选择要使用的文献库'
    $label.Size = New-Object System.Drawing.Size(400, 32)
    $panel.Controls.Add($label)
    $panel.SetFlowBreak($label, $true)
    foreach ($action in @(@{ Text = '新建文献库'; Result = 'Yes' },
        @{ Text = '打开已有库'; Result = 'No' }, @{ Text = '体验示例库'; Result = 'Ignore' })) {
        $button = New-Object System.Windows.Forms.Button
        $button.Text = $action.Text
        $button.DialogResult = $action.Result
        $button.Size = New-Object System.Drawing.Size(126, 40)
        $panel.Controls.Add($button)
    }
    $dialog.Controls.Add($panel)
    $choice = $dialog.ShowDialog()
    $dialog.Dispose()
    if ($choice -eq 'Ignore') {
        $Library = Join-Path $settingsDirectory 'Demo Library'
        [void][IO.Directory]::CreateDirectory($Library)
        foreach ($name in @('example.pdf', 'library.yaml')) {
            $destination = Join-Path $Library $name
            if (-not (Test-Path -LiteralPath $destination)) {
                [IO.File]::Copy((Join-Path $workspace "examples\demo-library\$name"), $destination)
            }
        }
    } elseif ($choice -eq 'Yes' -or $choice -eq 'No') {
        $picker = New-Object System.Windows.Forms.FolderBrowserDialog
        $picker.ShowNewFolderButton = $choice -eq 'Yes'
        $picker.Description = if ($choice -eq 'Yes') { '请选择或新建一个空文件夹' } else { '请选择包含 library.yaml 或 papers.csv 的文件夹' }
        $selection = $picker.ShowDialog()
        $Library = $picker.SelectedPath
        $picker.Dispose()
        if ($selection -ne 'OK') { return }
        if ($choice -eq 'Yes') {
            if (Get-ChildItem -LiteralPath $Library -Force | Select-Object -First 1) {
                throw "请选择空文件夹：$Library"
            }
            $copy = [System.Windows.Forms.MessageBox]::Show(
                '是否把导入的 PDF 复制到文献库同级的 all_pdf 文件夹？选择“否”会关联原文件。',
                'PDF 存放方式', 'YesNoCancel', 'Question')
            if ($copy -eq 'Cancel') { return }
            $storage = if ($copy -eq 'Yes') { 'archive' } else { 'link' }
            $libraryFile = Join-Path $Library 'library.yaml'
            $content = @"
version: 1
pdf_storage: $storage
papers: []
"@
            $stream = [IO.File]::Open($libraryFile, 'CreateNew', 'Write', 'None')
            try {
                $bytes = [Text.Encoding]::UTF8.GetBytes($content + "`n")
                $stream.Write($bytes, 0, $bytes.Length)
            } finally { $stream.Dispose() }
        }
    } else { return }
    $ChooseLibrary = $true
}
if (-not (Test-Library $Library)) {
    throw "PaperLink library not found: $Library"
}
$Library = (Resolve-Path -LiteralPath $Library).Path
$launcher = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$launchArguments = '-NoProfile -WindowStyle Hidden -File "' + $PSCommandPath +
    '" -Library "' + $Library + '" -Port ' + $Port
$taskbarIcon = (Join-Path $PSScriptRoot 'web\paperlink.ico') + ',0'
if ($InstallShortcut) {
    $programs = [Environment]::GetFolderPath('Programs')
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $programs 'PaperLink.lnk'))
    $shortcut.TargetPath = $launcher
    $shortcut.Arguments = $launchArguments
    $shortcut.WorkingDirectory = $workspace
    $shortcut.Description = 'PaperLink'
    $shortcut.IconLocation = $taskbarIcon
    $shortcut.Save()
    return
}

$url = "http://127.0.0.1:$Port"
function Get-RunningLibrary {
    try {
        (Invoke-RestMethod "$url/api/health" -TimeoutSec 2).directory
    } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) {
            try { (Invoke-RestMethod "$url/api/library" -TimeoutSec 2).directory } catch { $null }
        }
    }
}
$running = Get-RunningLibrary
if ($ChooseLibrary -and -not $PSBoundParameters.ContainsKey('Port') -and $running -ne $Library) {
    $available = if (-not $running) { $Port }
    foreach ($candidate in 41744..41748) {
        $url = "http://127.0.0.1:$candidate"
        $running = Get-RunningLibrary
        if ($running -eq $Library) {
            $Port = $candidate
            break
        }
        if (-not $running -and -not $available) { $available = $candidate }
    }
    if ($running -ne $Library -and $available) {
        $Port = $available
        $url = "http://127.0.0.1:$Port"
        $running = Get-RunningLibrary
    }
    $launchArguments = '-NoProfile -WindowStyle Hidden -File "' + $PSCommandPath +
        '" -Library "' + $Library + '" -Port ' + $Port
}
if ($ChooseLibrary -and $running -and $running -ne $Library) {
    throw '当前端口已打开其他文献库。请用 PaperLink.cmd -ChooseLibrary -Port 41750 打开独立窗口。'
}
if (-not $running) {
    $env:PAPERLINK_LIBRARY = $Library
    $env:PAPERLINK_PORT = [string]$Port
    $server = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'prototype/server.mjs' `
        -WorkingDirectory $workspace -WindowStyle Hidden -PassThru
    for ($attempt = 0; $attempt -lt 40 -and -not $running; $attempt++) {
        Start-Sleep -Milliseconds 250
        $running = Get-RunningLibrary
        if ($server.HasExited -and -not $running) { break }
    }
}
if ($running -ne $Library) { throw "PaperLink could not open this library on port ${Port}: $Library" }
if ($ChooseLibrary -and $choice -ne 'Ignore' -and -not $PSBoundParameters.ContainsKey('Port')) {
    [void][IO.Directory]::CreateDirectory($settingsDirectory)
    $settings = @{ library = $Library; port = $Port } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($lastLibraryFile, $settings)
}
$browser = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe')
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe')
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
$homeUrl = "$url/"
if ($browser) {
    $browserName = [IO.Path]::GetFileNameWithoutExtension($browser)
    try {
        Add-Type -Path (Join-Path $PSScriptRoot 'windows-taskbar.cs')
        $existingWindows = [PaperLinkTaskbar]::FindWindows($browserName)
    } catch {
        Write-Warning "PaperLink taskbar setup is unavailable: $_"
        $existingWindows = $null
    }
    if ((Split-Path -Leaf $browser) -eq 'msedge.exe') {
        $profile = Join-Path $env:LOCALAPPDATA 'PaperLink\Edge'
        $defaultProfile = Join-Path $profile 'Default'
        $preferences = Join-Path $defaultProfile 'Preferences'
        if (-not (Test-Path -LiteralPath $preferences)) {
            [void][IO.Directory]::CreateDirectory($defaultProfile)
            $settings = @{
                edge_quick_search = @{ show_mini_menu = $false; PDF_show_mini_menu = $false }
                edge_mouse_gesture = @{ enabled = $false }
            }
            [IO.File]::WriteAllText($preferences, ($settings | ConvertTo-Json -Compress))
        }
        Start-Process -FilePath $browser -ArgumentList @(
            "--app=$homeUrl", '--start-maximized', ('--user-data-dir="' + $profile + '"'), '--no-first-run',
            '--disable-features=msEdgeMouseGestureSupported,msEdgeMouseGestureDefaultEnabled'
        )
    } else {
        Start-Process -FilePath $browser -ArgumentList @("--app=$homeUrl", '--start-maximized')
    }
    if ($null -ne $existingWindows) {
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            $window = [PaperLinkTaskbar]::FindWindows($browserName) |
                Where-Object { $_ -notin $existingWindows } | Select-Object -First 1
            if ($window) {
                try {
                    [PaperLinkTaskbar]::Register($window, "PaperLink.Reader.$Port",
                        ('"' + $launcher + '" ' + $launchArguments), $taskbarIcon)
                } catch {
                    Write-Warning "PaperLink taskbar icon could not be set: $_"
                }
                break
            }
            Start-Sleep -Milliseconds 250
        }
    }
} else {
    Start-Process $homeUrl
}
