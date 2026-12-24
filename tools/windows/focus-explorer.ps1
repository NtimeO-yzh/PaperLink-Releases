param([Parameter(Mandatory)][string]$Target)

$ErrorActionPreference = 'Stop'
Add-Type -Name WindowFocus -Namespace PaperLink -MemberDefinition @'
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);

    public static bool Activate(IntPtr window, IntPtr source) {
        if (GetForegroundWindow() != source || SetForegroundWindow(window)) return true;
        // Windows releases its foreground lock on Alt. Wait for the reveal shortcut's
        // modifiers to be released before sending a single Alt tap.
        if (GetForegroundWindow() != source ||
            GetAsyncKeyState(0x10) < 0 || GetAsyncKeyState(0x11) < 0 || GetAsyncKeyState(0x12) < 0 ||
            GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0) return false;
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        SetForegroundWindow(window);
        return true;
    }
'@

$shell = New-Object -ComObject Shell.Application
$folder = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Target))
$filename = [IO.Path]::GetFileName($Target)
$source = [PaperLink.WindowFocus]::GetForegroundWindow()

function Find-FolderWindow {
    $match = [IntPtr]::Zero
    $foreground = [PaperLink.WindowFocus]::GetForegroundWindow()
    foreach ($window in $shell.Windows()) {
        try {
            $document = $window.Document
            if ($document.Folder.Self.Path.TrimEnd('\') -ne $folder.TrimEnd('\')) { continue }
            $candidate = [IntPtr]$window.HWND
            if ($candidate -eq [IntPtr]::Zero -or ($match -ne [IntPtr]::Zero -and $candidate -ne $foreground)) { continue }
            $item = $document.Folder.ParseName($filename)
            # Select, clear the previous selection, scroll into view, and focus the item.
            if ($null -ne $item) { $document.SelectItem($item, 29) }
            $match = $candidate
            if ($candidate -eq $foreground) { break }
        } catch {
            continue
        }
    }
    return $match
}

$handle = Find-FolderWindow
if ($handle -eq [IntPtr]::Zero) {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('/select,"' + $Target + '"')
    $wait = [Diagnostics.Stopwatch]::StartNew()
    while ($handle -eq [IntPtr]::Zero -and $wait.ElapsedMilliseconds -lt 3500) {
        Start-Sleep -Milliseconds 50
        $handle = Find-FolderWindow
    }
}
if ($handle -eq [IntPtr]::Zero) { exit 0 }

if ([PaperLink.WindowFocus]::IsIconic($handle)) {
    [void][PaperLink.WindowFocus]::ShowWindowAsync($handle, 9)
}
$wait = [Diagnostics.Stopwatch]::StartNew()
$activationAttempts = 0
do {
    $foreground = [PaperLink.WindowFocus]::GetForegroundWindow()
    if ($foreground -eq $handle) {
        Write-Output 'foreground'
        exit 0
    }
    if ($foreground -ne $source) { break }
    if ($activationAttempts -lt 2 -and [PaperLink.WindowFocus]::Activate($handle, $source)) {
        $activationAttempts++
    }
    Start-Sleep -Milliseconds 40
} while ($wait.ElapsedMilliseconds -lt 1000)
