<#
Installs or updates the UniDash agent on this Windows machine, from UniDash
itself: the setup for the CPU (amd64 or arm64), checked against UniDash's
manifest, run silently.

  powershell -ExecutionPolicy Bypass -File install-agent.ps1                 # https://192.168.0.57
  powershell -ExecutionPolicy Bypass -File install-agent.ps1 -Url https://other
  powershell -ExecutionPolicy Bypass -File install-agent.ps1 -Code <code>    # with an enrolment code
  ... -DownloadOnly    # fetch and check the setup, install nothing

No flags are needed: the setup carries UniDash's address and turns activity
on. A code is only for a machine UniDash cannot match by its own address
(agent/README.md, Install). Re-running it updates the agent. Works in
Windows PowerShell 5.1 and PowerShell 7, as a GPO / Intune / SCCM script too.

TLS is verified against the UniDash Internal CA below, the one the agent
itself carries (agent/unidash-ca.pem): the server's chain must end in it and
name the address asked for. Nothing is fetched unverified.
#>
param(
    [string]$Url = 'https://192.168.0.57',
    [string]$Code = '',
    [switch]$DownloadOnly
)
$ErrorActionPreference = 'Stop'
$Url = $Url.TrimEnd('/')

if (-not $DownloadOnly) {
    $me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'install-agent: run it from an elevated PowerShell (Run as administrator)'
    }
}

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    'AMD64' { 'amd64' }
    'ARM64' { 'arm64' }
    default { throw "install-agent: no agent build for $env:PROCESSOR_ARCHITECTURE" }
}

$caPem = @'
-----BEGIN CERTIFICATE-----
MIIEVjCCAr6gAwIBAgIUB4NABlI7HEdy4i8uUuCUOYheE2UwDQYJKoZIhvcNAQEL
BQAwMTEcMBoGA1UEAwwTVW5pRGFzaCBJbnRlcm5hbCBDQTERMA8GA1UECgwIQ3Jp
bXNvbmkwHhcNMjYxMDAxMTE1NzA0WhcNMzYwOTI4MTE1NzA0WjAxMRwwGgYDVQQD
DBNVbmlEYXNoIEludGVybmFsIENBMREwDwYDVQQKDAhDcmltc29uaTCCAaIwDQYJ
KoZIhvcNAQEBBQADggGPADCCAYoCggGBALEOsM9dpO2H1GF0qQt+bvc0CzJ2YcZM
xUQx+5mAw3USDeF4uZVyqX1p2L13budmXQsIwFrBCV3QwIkRf4BRQc4MaPvnrd/P
LdosGbXBWwSYkjBs5wOMag/xAx6qqIzmFxvL4mjZeisV7tOoBBYJPQa5kB0IJtag
Dh5jxqDtoJnO2IvclRTOPFrUWAnLvNDFxiC+Acd2VeLtI9OjDUTlX+MDnsVNHaLk
vt2KSKEki8mmmFGB0LKOW2PCHy1J8yQFUuojdBY4Myb4tOBVe5xc4b/2XvR67omW
KdgiNnPOGrNBHS5E6GO9WEHQ36jWQiwNob06pFmPyvMYG4JZ8UNdYn2+cZP0pq4B
JrY9wJ5pPP7d2tH8y5zFo5uuyUjaDQf/53mlLivgNHZFfiPx9KjEsgriCmdGiVBZ
YzLiWAxYBE3EeSzkArIFKVGsHasZa8g0vfIJ6f1KoK8I32HzY5YI2jH9SHmeZazt
jZcUjOxc7GpE0F4DrUsoIyZdKR/hiSiNDwIDAQABo2YwZDAdBgNVHQ4EFgQU22dI
tQ5GHIjzLZXV+RH9F8yKEzAwHwYDVR0jBBgwFoAU22dItQ5GHIjzLZXV+RH9F8yK
EzAwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcN
AQELBQADggGBACNxWFabcbL1YioWvLf0Z6XvU/YRUfuP8N2fflhH7HNzCWfyfHqx
QvHSsLG4RXlSNH0MUG0h0u1hOKmDn1wLDc8jnsbPn1MzkE9wcG+kIi2wyS2g+Dw9
9zI5OAjxjmueqHtBZhF+pOlij+Guba+jlpiigWa3/fD4fjP/DRzY3TO6WU9FufKZ
SdGWXsw2kzogvH4jVcp4PhnZCHeDXkwyyYVQM0wqDbpPYQBGmSvZkeloWlyn04K3
pdBk2111QSTry7JDR4PoUCgyJDmMrNakmcrgyNBV+wDAVei/osUayy/cnOh2/sj/
U9rubQbzz0T/AXRHDJnWx/7s1cBMMDkvyU2LsasRSJetb8sGh+PoskMDneAjrZJZ
WM7BBTsg7j2aeiYqi20n5jKZCfjuOhGnWPMl0NKDYco+E0db4ygaBHBmGdF2sXi6
rpl7/bVz53f1JBrQ+sDtHTvo8EjXsWH2cRYzriDVGQ1F+ZxX9rjqIdE+UwIqUgBM
oJbiDALyaPkD3A==
-----END CERTIFICATE-----
'@

# Trust exactly the UniDash Internal CA for these downloads. Compiled, not a
# script block: PowerShell 7 calls the validator on threads with no runspace.
if (-not ('UniDashCaPin' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class UniDashCaPin {
    public static X509Certificate2 Ca;
    public static bool Check(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        if ((errors & (SslPolicyErrors.RemoteCertificateNameMismatch | SslPolicyErrors.RemoteCertificateNotAvailable)) != 0) return false;
        var c = new X509Chain();
        c.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
        c.ChainPolicy.VerificationFlags = X509VerificationFlags.AllowUnknownCertificateAuthority;
        c.ChainPolicy.ExtraStore.Add(Ca);
        if (!c.Build(new X509Certificate2(cert))) return false;
        var root = c.ChainElements[c.ChainElements.Count - 1].Certificate;
        return root.Thumbprint == Ca.Thumbprint;
    }
}
'@
}
$der = [Convert]::FromBase64String(($caPem -replace '-----[^-]+-----', '' -replace '\s', ''))
[UniDashCaPin]::Ca = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (, $der)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::ServerCertificateValidationCallback = [Delegate]::CreateDelegate(
    [Net.Security.RemoteCertificateValidationCallback], [UniDashCaPin].GetMethod('Check'))

try {
    $web = New-Object Net.WebClient
    try {
        $manifest = $web.DownloadString("$Url/api/agent/updates/stable/manifest.txt")
    } catch {
        throw "install-agent: cannot reach $Url - is the address right, and does this machine resolve and reach it? ($($_.Exception.InnerException.Message))"
    }
    $line = ($manifest -split "`n") | Where-Object { $_ -match "^file unidash_agent \S+ windows-$arch-setup " } | Select-Object -First 1
    if (-not $line) { throw "install-agent: UniDash offers no windows-$arch setup" }
    $f = $line.Trim() -split ' '
    $version, $name, $sha = $f[2], $f[4], $f[5]

    Write-Host "install-agent: UniDash agent $version, $name"
    $setup = Join-Path $env:TEMP $name
    $web.DownloadFile("$Url/api/agent/updates/files/$name", $setup)
    if ((Get-FileHash -Algorithm SHA256 $setup).Hash -ne $sha) {
        Remove-Item $setup -Force
        throw "install-agent: $name does not match the manifest's checksum"
    }
} finally {
    [Net.ServicePointManager]::ServerCertificateValidationCallback = $null
}

if ($DownloadOnly) {
    Write-Host "install-agent: $setup checked against the manifest; not installed (-DownloadOnly)"
    return
}

$p = Start-Process -FilePath $setup -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
Remove-Item $setup -Force -ErrorAction SilentlyContinue
if ($p.ExitCode -ne 0) { throw "install-agent: setup exited with $($p.ExitCode); see C:\ProgramData\UniDash\agent.log" }

$exe = Join-Path $env:ProgramFiles 'UniDash\unidash-agent.exe'
$key = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{C404CB54-6BE6-417C-98DB-1E2145D37573}_is1'
$loc = (Get-ItemProperty $key -ErrorAction SilentlyContinue).InstallLocation
if ($loc) { $exe = Join-Path $loc 'unidash-agent.exe' }
if ($Code) { & $exe install --code $Code | Out-Null }
Write-Host "install-agent: $(& $exe version) installed and running"
