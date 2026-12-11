<#
  Outbound.AI — run the backend on this Windows PC.

  Double-click start-local.cmd (repo root), or run:
      powershell -ExecutionPolicy Bypass -File scripts\windows\start-local.ps1

  What it does, every time:
    1. Checks Node.js (installs nothing silently — tells you what to do).
    2. Creates .env on first run with random secrets (Excel database by default).
    3. Makes sure Redis is running (existing Redis → Docker → portable Redis
       for Windows downloaded into .local\redis).
    4. Installs packages / rebuilds when the code changed (after git pull).
    5. Starts the backend on http://localhost:3000 and restarts it if it
       stops (e.g. after you switch database in Settings). Ctrl+C to stop.

  Your data: data\outbound-db.xlsx (Excel mode), data\sales-leads.xlsx,
  data\job-applicants.xlsx.
#>
param(
  [int]$Port = 3000,
  [switch]$NoBuild,
  # Give this PC's backend a public https address so Claude (phone/web) and
  # anything off this PC can reach it. Quick tunnel = random address that
  # changes on every start; for a fixed one use -TunnelToken + -PublicUrl.
  [switch]$Tunnel,
  # Cloudflare named tunnel (Zero Trust -> Networks -> Tunnels -> token) and
  # the hostname you routed to http://localhost:3000, e.g. https://portal.sparkentechnologies.com
  [string]$TunnelToken = "",
  [string]$PublicUrl = ""
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
$LocalDir = Join-Path $Root ".local"
New-Item -ItemType Directory -Force -Path $LocalDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Root "data") | Out-Null

function Say($msg, $color = "Cyan") { Write-Host "[outbound] $msg" -ForegroundColor $color }

# ---------------------------------------------------------------- 1. Node --
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Say "Node.js is not installed. Install the LTS version from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS), then run this again." "Red"
  Read-Host "Press Enter to close"; exit 1
}
$nodeMajor = [int]((node -v).TrimStart("v").Split(".")[0])
if ($nodeMajor -lt 20) {
  Say "Node.js $(node -v) is too old; version 20 or newer is needed (https://nodejs.org)." "Red"
  Read-Host "Press Enter to close"; exit 1
}

# ----------------------------------------------------------------- 2. .env --
$EnvFile = Join-Path $Root ".env"
function New-Secret([int]$bytes = 32) {
  $b = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return ([Convert]::ToBase64String($b) -replace '[+/=]', '')
}
if (-not (Test-Path $EnvFile)) {
  Say "First run: creating .env (Excel database, secrets generated for you)"
  @"
# Created by start-local. Edit freely; restart to apply.
NODE_ENV=production
PORT=$Port
APP_URL=http://localhost:$Port

# Database: excel (default, data/outbound-db.xlsx) | local | server
# Leave empty to choose in the portal (Settings -> Where your data lives).
STORAGE_MODE=
# Needed only for STORAGE_MODE=server:
DATABASE_URL=
# If the server database is down at start-up, run on the Excel file instead.
STORAGE_FALLBACK_TO_EXCEL=true

REDIS_URL=redis://127.0.0.1:6379
JWT_SECRET=$(New-Secret)
ENCRYPTION_KEY=$(New-Secret)

# The portal frontend on Vercel (comma-separated; * allowed in the host).
CORS_ORIGINS=https://*.vercel.app

# Shown in the footer of every email (required by anti-spam law).
SENDER_COMPANY_NAME=Sparken Technologies
SENDER_POSTAL_ADDRESS=Ahmedabad, Gujarat, India

# AI for writing emails (pick one, add its key):
AI_PROVIDER=groq
GROQ_API_KEY=
GEMINI_API_KEY=

# Job applicants: Apps Script link (see docs/LOCAL_AND_VERCEL.md) — or set it in Settings.
APPLICANTS_SHEET_URL=

LOG_LEVEL=info
"@ | Set-Content -Path $EnvFile -Encoding UTF8
}

function Get-EnvValue($name) {
  $line = Get-Content $EnvFile | Where-Object { $_ -match "^\s*$name\s*=" } | Select-Object -First 1
  if ($line) { return ($line -split "=", 2)[1].Trim() } else { return "" }
}

# ---------------------------------------------------------------- 3. Redis --
function Test-Port($hostName, $port) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $iar = $c.BeginConnect($hostName, $port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(800) -and $c.Connected
    $c.Close(); return $ok
  } catch { return $false }
}

$redisUrl = Get-EnvValue "REDIS_URL"
$redisIsLocal = ($redisUrl -eq "") -or ($redisUrl -match "127\.0\.0\.1|localhost")
if ($redisIsLocal -and -not (Test-Port "127.0.0.1" 6379)) {
  $started = $false
  $docker = Get-Command docker -ErrorAction SilentlyContinue
  if ($docker) {
    Say "Starting Redis in Docker..."
    # Native commands: judge by exit code (Windows PowerShell turns their
    # stderr output into errors otherwise).
    $prevEap = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $exists = (docker ps -a --filter "name=^outbound-redis$" --format "{{.Names}}" 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -eq 0) {
      if ($exists -match "outbound-redis") { docker start outbound-redis 2>&1 | Out-Null }
      else { docker run -d --name outbound-redis -p 6379:6379 --restart unless-stopped redis:7-alpine 2>&1 | Out-Null }
      if ($LASTEXITCODE -eq 0) { $started = $true }
    }
    $ErrorActionPreference = $prevEap
    if (-not $started) { Say "Docker is installed but not running; trying portable Redis instead." "Yellow" }
  }
  if (-not $started) {
    $RedisDir = Join-Path $LocalDir "redis"
    $exe = Get-ChildItem -Path $RedisDir -Recurse -Filter "redis-server.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $exe) {
      Say "Downloading portable Redis for Windows (one time)..."
      try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/redis-windows/redis-windows/releases/latest" -Headers @{ "User-Agent" = "outbound-start-local" }
        $asset = $rel.assets | Where-Object { $_.name -match "\.zip$" -and $_.name -match "msys2" -and $_.name -notmatch "service" } | Select-Object -First 1
        if (-not $asset) { $asset = $rel.assets | Where-Object { $_.name -match "\.zip$" } | Select-Object -First 1 }
        $zip = Join-Path $LocalDir "redis.zip"
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip
        Expand-Archive -Path $zip -DestinationPath $RedisDir -Force
        Remove-Item $zip -Force
        $exe = Get-ChildItem -Path $RedisDir -Recurse -Filter "redis-server.exe" | Select-Object -First 1
      } catch {
        Say "Could not download Redis automatically: $($_.Exception.Message)" "Red"
      }
    }
    if ($exe) {
      Say "Starting portable Redis ($($exe.FullName))"
      $redisData = Join-Path $LocalDir "redis-data"
      New-Item -ItemType Directory -Force -Path $redisData | Out-Null
      Start-Process -FilePath $exe.FullName -ArgumentList @("--port", "6379", "--bind", "127.0.0.1", "--dir", "`"$redisData`"") -WindowStyle Minimized
      $started = $true
    }
  }
  $waited = 0
  while (-not (Test-Port "127.0.0.1" 6379) -and $waited -lt 20) { Start-Sleep -Seconds 1; $waited++ }
  if (-not (Test-Port "127.0.0.1" 6379)) {
    Say "Redis is not running. Install Docker Desktop or Memurai (https://www.memurai.com), or put a Redis address in REDIS_URL in .env." "Red"
    Read-Host "Press Enter to close"; exit 1
  }
}
Say "Redis OK"

# ------------------------------------------------------- 4. install/build --
$ErrorActionPreference = "Continue"   # npm/node print warnings on stderr; use exit codes
$stamp = Join-Path $LocalDir "build.stamp"
$lockHash = (Get-FileHash (Join-Path $Root "package-lock.json")).Hash
$srcStamp = (Get-ChildItem -Path @("server", "src", "server.ts", "index.html", "vite.config.ts", "package.json") -Recurse -File |
  Measure-Object -Property LastWriteTimeUtc -Maximum).Maximum.Ticks
$want = "$lockHash|$srcStamp"
$have = if (Test-Path $stamp) { Get-Content $stamp -Raw } else { "" }

if (-not (Test-Path (Join-Path $Root "node_modules")) -or -not $have.StartsWith($lockHash)) {
  Say "Installing packages (npm ci)..."
  npm ci --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Say "npm ci failed" "Red"; Read-Host "Press Enter to close"; exit 1 }
}
if (-not $NoBuild -and ($have.Trim() -ne $want -or -not (Test-Path (Join-Path $Root "dist\server.cjs")))) {
  Say "Building..."
  npm run build
  if ($LASTEXITCODE -ne 0) { Say "Build failed" "Red"; Read-Host "Press Enter to close"; exit 1 }
  Set-Content -Path $stamp -Value $want -NoNewline
}

# ---------------------------------------------------- 4b. optional tunnel --
if ($Tunnel -or $TunnelToken) {
  $cf = Join-Path $LocalDir "cloudflared.exe"
  if (-not (Test-Path $cf)) {
    Say "Downloading cloudflared (one time)..."
    Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $cf
  }
  $cfLog = Join-Path $LocalDir "cloudflared.log"
  if (Test-Path $cfLog) { Remove-Item $cfLog -Force }
  if ($TunnelToken) {
    if (-not $PublicUrl) { Say "-TunnelToken needs -PublicUrl (the https hostname you routed to localhost:$Port)" "Red"; exit 1 }
    Start-Process -FilePath $cf -ArgumentList @("tunnel", "--no-autoupdate", "--logfile", "`"$cfLog`"", "run", "--token", $TunnelToken) -WindowStyle Minimized
  } else {
    Start-Process -FilePath $cf -ArgumentList @("tunnel", "--no-autoupdate", "--logfile", "`"$cfLog`"", "--url", "http://localhost:$Port") -WindowStyle Minimized
    $waited = 0
    while (-not $PublicUrl -and $waited -lt 40) {
      Start-Sleep -Seconds 1; $waited++
      if (Test-Path $cfLog) {
        $m = Select-String -Path $cfLog -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" | Select-Object -First 1
        if ($m) { $PublicUrl = $m.Matches[0].Value }
      }
    }
    if (-not $PublicUrl) { Say "Tunnel did not start (see $cfLog). Continuing without it." "Yellow" }
  }
  if ($PublicUrl) {
    $env:MCP_PUBLIC_URL = $PublicUrl
    Say "Public address: $PublicUrl" "Green"
    Say "Claude connector URL: $PublicUrl/mcp" "Green"
    if (-not $TunnelToken) { Say "(Quick tunnel: this address changes every time you start. Use -TunnelToken/-PublicUrl for a fixed one.)" "Yellow" }
  }
}

# ------------------------------------------------------------- 5. run loop --
$env:NODE_ENV = "production"
$env:PORT = "$Port"
Say "Backend starting on http://localhost:$Port  (Ctrl+C to stop)" "Green"
Say "Open your Vercel portal (or http://localhost:$Port) and pick 'This computer' as the backend." "Green"
$crashes = @()
while ($true) {
  $t0 = Get-Date
  node dist/server.cjs
  $code = $LASTEXITCODE
  if (((Get-Date) - $t0).TotalSeconds -lt 15) { $crashes += (Get-Date) } else { $crashes = @() }
  if ($crashes.Count -ge 5) {
    Say "The backend keeps stopping right after start (exit code $code). Check the messages above." "Red"
    Read-Host "Press Enter to close"; exit 1
  }
  Say "Backend stopped (exit code $code) - restarting in 2s..." "Yellow"
  Start-Sleep -Seconds 2
}
