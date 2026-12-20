# Builds the mainnet website, packs the project (without .env), uploads it to the droplet and runs
# scripts/droplet.sh there. The same command sets the droplet up the first time and updates it later.
# In PowerShell, in d:\Ai\projects\talon:
#   powershell -ExecutionPolicy Bypass -File scripts\droplet-upload.ps1 -Ip 1.2.3.4 -Domain yourdomain.com
param(
  [Parameter(Mandatory = $true)][string]$Ip,
  [string]$Domain = ""
)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

Write-Host "== Building the mainnet website" -ForegroundColor Cyan
npm run build:mainnet
if ($LASTEXITCODE -ne 0) { throw "The website build failed." }

Write-Host "== Packing the project (no .env, no node_modules)" -ForegroundColor Cyan
$pkg = Join-Path $env:TEMP "talon.tgz"
if (Test-Path $pkg) { Remove-Item $pkg -Force }
# Windows' own tar (bsdtar): Git's GNU tar would read "C:" as a remote host.
& "$env:SystemRoot\System32\tar.exe" --exclude=node_modules --exclude=.env --exclude=.git --exclude=.claude `
  --exclude=artifacts --exclude=cache --exclude=build --exclude=design -czf $pkg .
if ($LASTEXITCODE -ne 0) { throw "Packing failed." }
$secret = & "$env:SystemRoot\System32\tar.exe" -tzf $pkg | Where-Object { $_ -match '(^|/)\.env$' }
if ($secret) { Remove-Item $pkg -Force; throw "The package contains a .env ($secret). Stopped, nothing uploaded." }
Write-Host ("   {0:N1} MB" -f ((Get-Item $pkg).Length / 1MB))

Write-Host "== Uploading to root@$Ip" -ForegroundColor Cyan
scp $pkg scripts/droplet.sh "root@${Ip}:/root/"
if ($LASTEXITCODE -ne 0) { throw "Upload failed. Can you log in with: ssh root@$Ip ?" }

Write-Host "== Running droplet.sh on the droplet" -ForegroundColor Cyan
# Strip Windows line endings first, in case git checked the script out with CRLF.
ssh -t "root@$Ip" "sed -i 's/\r$//' /root/droplet.sh && bash /root/droplet.sh $Domain"
if ($LASTEXITCODE -ne 0) { throw "droplet.sh stopped with an error (see above)." }
