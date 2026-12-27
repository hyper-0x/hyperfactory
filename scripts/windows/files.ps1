# Puts the program and the files beside it into one folder, as the installer will. For GitHub's machines.
#   files.ps1 <program.exe> <folder> <system file> [its notices]
# The program must have been built with that file's SHA-256 in HF_SYSTEM_SHA256.
param($program, $folder, $system, $notices)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force "$folder/files/service" | Out-Null
Copy-Item $program $folder
Copy-Item -Recurse -Force src, package.json "$folder/files/service"
Copy-Item $system "$folder/files/system.tar.xz"
if ($notices) { Copy-Item $notices "$folder/files" }
