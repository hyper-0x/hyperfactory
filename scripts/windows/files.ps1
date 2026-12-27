# Puts the program and the files beside it into one folder, as the installer will. For GitHub's machines.
#   files.ps1 <program.exe> <folder> <x64|arm64>
param($program, $folder, $arch)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$pins = @{
    x64 = @('Debian_WSL_AMD64_v1.26.0.0.wsl', '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f',
        'e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb')
    arm64 = @('Debian_WSL_ARM64_v1.26.0.0.wsl', '09120df4fadc36fb2a0f7298e197785e6f599f12aaf95d43cba07a8ac7fb316b',
        '974e6f0332fb26179b34d49c57f35339e089a89faf8b82a81e44c0e1164b7923')
}[$arch]
New-Item -ItemType Directory -Force "$folder/files/service" | Out-Null
Copy-Item $program $folder
Copy-Item -Recurse -Force src, package.json "$folder/files/service"
# Downloaded once for both folders.
$cache = New-Item -ItemType Directory -Force (Join-Path $env:RUNNER_TEMP 'downloads')
foreach ($file in @(
        @('debian.wsl', "https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/$($pins[0])", $pins[1]),
        @('node.tar.xz', "https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-$arch.tar.xz", $pins[2]))) {
    $kept = Join-Path $cache $file[0]
    if (-not (Test-Path $kept)) { curl.exe -sSfL --proto =https --retry 3 --max-time 900 -o $kept $file[1] }
    if ((Get-FileHash $kept).Hash -ne $file[2]) { throw "$($file[0]): wrong checksum" }
    Copy-Item $kept "$folder/files/$($file[0])"
}
