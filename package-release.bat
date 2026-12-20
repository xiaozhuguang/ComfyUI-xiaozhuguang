@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
if not exist "dist\" mkdir "dist"
if not exist "dist\" exit /b 1
set "GIT_TERMINAL_PROMPT=0"
call :package <nul >"dist\package-release.log" 2>&1
exit /b %errorlevel%

:package
echo [%date% %time%] Packaging started.
where git.exe >nul 2>&1
if errorlevel 1 (
    echo Git is required. Run this script from the plugin's Git checkout.
    exit /b 1
)

powershell.exe -NoLogo -NoProfile -NonInteractive -Command ^
    "$ErrorActionPreference = 'Stop';" ^
    "if (-not (Test-Path -LiteralPath '.git')) { throw 'Run this from the plugin Git checkout.' };" ^
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8;" ^
    "$files = @(git.exe --no-pager -c core.quotepath=false ls-files --cached --others --exclude-standard);" ^
    "if ($LASTEXITCODE -ne 0) { throw 'Git could not list the release files.' };" ^
    "$files = @($files | Sort-Object -Unique | Where-Object {" ^
    "  $_ -notmatch '^(docs/|dist/|build/|work/|tmp[0-9a-z_]{8}/|package-release\.bat$)' -and" ^
    "  $_ -notmatch '(^|/)(\.git|\.github|\.agents|\.codex|\.aws|\.vscode|\.idea|\.qoder|\.playwright-cli|\.codebuddy-tmp|\.trae|tests?|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|[^/]+\.egg-info|node_modules|\.venv|tmp_buffer|xzg_batch_buffer|xzg_arrows)(/|$)' -and" ^
    "  $_ -notmatch '(^|/)(\.DS_Store|Thumbs\.db|desktop\.ini|\.coverage(\.[^/]*)?|python_paths\.json|xzg_shortcuts\.json|test_[^/]+\.py|[^/]+_test\.py)$|\.(pyc|pyo|swp|swo|bak(?:[-_.][^/]*)?|log|tmp|temp|safetensors|ckpt|onnx|gguf|pth|pt)$' -and" ^
    "  (Test-Path -LiteralPath $_ -PathType Leaf)" ^
    "});" ^
    "$launcher = -join ((0x4E00,0x952E,0x5B89,0x88C5,0x4F9D,0x8D56) | ForEach-Object { [char]$_ });" ^
    "foreach ($required in @('__init__.py', '_xzg_tool/__init__.py', '_xzg_tool/rebuild_fix.py', '_xzg_tool/execution_privacy.py', 'web/lib/xzg_encrypt_topology.js', 'web/xzg_compose_core.js', 'requirements.txt', 'installer/install.ps1', 'installer/engine.py', ($launcher + '.bat'))) {" ^
    "  if ($files -notcontains $required) { throw ('Missing release file: ' + $required) }" ^
    "};" ^
    "$outputDir = 'dist'; if ($env:XZG_RELEASE_OUTPUT) { $outputDir = $env:XZG_RELEASE_OUTPUT };" ^
    "New-Item -ItemType Directory -Path $outputDir -Force | Out-Null;" ^
    "$zipPath = Join-Path (Resolve-Path -LiteralPath $outputDir).Path 'ComfyUI-xiaozhuguang.zip';" ^
    "$tempPath = $zipPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp';" ^
    "$backupPath = $tempPath + '.bak';" ^
    "Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem;" ^
    "try {" ^
    "  $zip = [IO.Compression.ZipFile]::Open($tempPath, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8);" ^
    "  try {" ^
    "    foreach ($file in $files) {" ^
    "      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $PWD.Path $file), ('ComfyUI-xiaozhuguang/' + $file), [IO.Compression.CompressionLevel]::Optimal) | Out-Null" ^
    "    }" ^
    "  } finally { $zip.Dispose() };" ^
    "  $check = [IO.Compression.ZipFile]::OpenRead($tempPath);" ^
    "  try { if ($check.Entries.Count -ne $files.Count) { throw 'Incomplete ZIP archive.' } } finally { $check.Dispose() };" ^
    "  for ($attempt = 1; ; $attempt++) {" ^
    "    try {" ^
    "      if ([IO.File]::Exists($zipPath)) { [IO.File]::Replace($tempPath, $zipPath, $backupPath) }" ^
    "      else { [IO.File]::Move($tempPath, $zipPath) };" ^
    "      break" ^
    "    } catch [System.IO.IOException] {" ^
    "      if ($attempt -ge 5) { throw }; Start-Sleep -Milliseconds 500" ^
    "    }" ^
    "  };" ^
    "  [IO.File]::Delete($backupPath);" ^
    "} finally { [IO.File]::Delete($tempPath) };" ^
    "Write-Host ('Created: ' + $zipPath);"

set "package_result=%errorlevel%"
if not "%package_result%"=="0" echo Packaging failed.
echo [%date% %time%] Exit code %package_result%
exit /b %package_result%
