param(
    [Parameter(Mandatory)][ValidateSet('State', 'Window')][string]$Mode,
    [int]$ClientPid,
    [string]$Executable
)

# Read-only probes. The parent owns the installer, client and uninstaller handles.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not [Environment]::Is64BitProcess) { throw 'Expected native x64 PowerShell' }

if ($Mode -eq 'Window') {
    $client = [Diagnostics.Process]::GetProcessById($ClientPid)
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    $ready = 0
    do {
        Start-Sleep -Milliseconds 500
        $client.Refresh()
        if ($client.HasExited -or $client.MainModule.FileName -ne $Executable) {
            throw 'The installed process exited or its image path changed'
        }
        # Responding alone also returns true for a process without a main window.
        if ($client.MainWindowHandle -ne [IntPtr]::Zero -and $client.Responding) {
            $ready++
            if ($ready -ge 3) {
                @{pid = $ClientPid; samples = $ready; responding = $true} | ConvertTo-Json -Compress
                return
            }
        } else {
            $ready = 0
        }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'No responsive LifeDesk main window within 30 seconds'
}

$cu = [Microsoft.Win32.Registry]::CurrentUser
$lm = [Microsoft.Win32.Registry]::LocalMachine
$windows = 'Software\Microsoft\Windows\CurrentVersion'
$product = 'Software\lifedesk\LifeDesk'
$uninstall = "$windows\Uninstall"
$clientKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'

function Read-Value($Root, $Path, $Name) {
    $key = $Root.OpenSubKey($Path)
    if ($null -ne $key) {
        try {
            $value = $key.GetValue($Name)
            if ($Name -eq 'pv' -and $null -ne $value -and $key.GetValueKind($Name) -ne 'String') {
                throw 'Unexpected WebView2 pv registry type'
            }
            return $value
        } finally {
            $key.Dispose()
        }
    }
}

# The NSIS template can migrate an existing WiX installation or shortcut.
$conflict = [Diagnostics.Process]::GetProcessesByName('lifedesk').Length -gt 0
foreach ($hive in 'CurrentUser', 'LocalMachine') {
    foreach ($view in 'Registry32', 'Registry64') {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        $list = $base.OpenSubKey($uninstall)
        if ($null -ne $list) {
            foreach ($name in $list.GetSubKeyNames()) {
                if ($name -eq 'LifeDesk' -and $hive -eq 'CurrentUser') { continue }
                if ($name -eq 'LifeDesk' -or (Read-Value $list $name 'DisplayName') -eq 'LifeDesk') {
                    $conflict = $true
                }
            }
            $list.Dispose()
        }
        if ($hive -eq 'LocalMachine' -and $null -ne $base.OpenSubKey($product)) { $conflict = $true }
        $base.Dispose()
    }
}

foreach ($folder in 'DesktopDirectory', 'Programs', 'LocalApplicationData', 'ProgramFiles', 'ProgramFilesX86') {
    $path = [Environment]::GetFolderPath($folder)
    if (!$path) { continue }
    $name = if ($folder -in 'DesktopDirectory', 'Programs') { 'LifeDesk.lnk' } else { 'LifeDesk' }
    if (Test-Path -LiteralPath (Join-Path $path $name)) { $conflict = $true }
}
if ($null -ne (Read-Value $cu "$windows\Run" 'LifeDesk')) { $conflict = $true }

# Silent NSIS may ask Restart Manager to close processes that hold this file.
# Refuse a busy image even if the process with the handle has a different name.
if ($Executable) {
    $stream = [IO.File]::Open($Executable, 'Open', 'Read', 'None')
    $stream.Dispose()
}

# Match Tauri's x64 registry view and WebView2's machine/user lookup.
$key = "$uninstall\LifeDesk"
@{
    conflict = $conflict
    machine = Read-Value $lm "Software\WOW6432Node\$clientKey" 'pv'
    user = Read-Value $cu "Software\$clientKey" 'pv'
    registered = $null -ne $cu.OpenSubKey($key)
    remembered = $null -ne $cu.OpenSubKey($product)
    location = Read-Value $cu $product ''
    installLocation = Read-Value $cu $key 'InstallLocation'
    uninstallString = Read-Value $cu $key 'UninstallString'
    main = Read-Value $cu $key 'MainBinaryName'
    displayVersion = Read-Value $cu $key 'DisplayVersion'
} | ConvertTo-Json -Compress
