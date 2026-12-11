<#
  Commit the Excel files in data\ and push them to GitHub.
  Refuses to push while the GitHub repository is public, so leads,
  applicants and mailbox settings never become visible to everyone.
      powershell -ExecutionPolicy Bypass -File scripts\windows\save-data-to-git.ps1
#>
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root

$remote = (git remote get-url origin).Trim()
if ($remote -match "github\.com[:/](.+?)(\.git)?$") {
  $slug = $Matches[1]
  $public = $false
  try {
    # Unauthenticated: a private repo answers 404, a public one 200.
    Invoke-RestMethod -Uri "https://api.github.com/repos/$slug" -Headers @{ "User-Agent" = "outbound-save-data" } | Out-Null
    $public = $true
  } catch { $public = $false }
  if ($public) {
    Write-Host "github.com/$slug is PUBLIC. Make it private first (GitHub -> Settings -> General -> Danger Zone -> Change visibility)." -ForegroundColor Red
    exit 1
  }
}

git add data/*.xlsx data/*.overflow.json 2>$null
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) { Write-Host "No data changes to save."; exit 0 }
git commit -m "data: update Excel workbooks ($(Get-Date -Format 'yyyy-MM-dd HH:mm'))"
git push
