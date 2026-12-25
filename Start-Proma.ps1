$env:PROMA_CONFIG_DIR = 'D:\.proma'
$promaDir = 'D:\PromaApp\apps\electron\out\win-unpacked'
$resources = Join-Path $promaDir 'resources'

# 全部落 D 盘：Electron userData、临时目录、缓存目录均指向 D:\.proma，禁止再写 C 盘
$userDataDir = 'D:\.proma\electron-user-data'
$tempDir = 'D:\.proma\temp'
$electronCacheDir = Join-Path $tempDir 'electron-cache'
foreach ($d in @($userDataDir, $tempDir, $electronCacheDir)) {
  if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d -Force }
}
$env:TEMP = $tempDir
$env:TMP = $tempDir
$env:ELECTRON_CACHE = $electronCacheDir

# pi 生态同样只落 D 盘：pi CLI 的 agent 目录、可执行目录、以及 pi install 触发 npm 时的缓存。
# Proma 内置终端继承这份环境，因此终端里直接 `pi` 可用，且 `pi install` 不会在 C 盘长目录。
# 注意：改这里只影响之后启动的 Proma，已在运行的实例仍用旧环境。
$piAgentDir = 'D:\.pi\agent'
$piBinDir = Join-Path $piAgentDir 'bin'
if (Test-Path -LiteralPath $piBinDir) {
  $env:PI_CODING_AGENT_DIR = $piAgentDir
  if (($env:Path -split ';') -notcontains $piBinDir) { $env:Path = "$piBinDir;$env:Path" }
  # 只有当 npm 缓存落在 C 盘（或未设置）时才改到 D，已指向 D 的配置保持不动。
  $npmCache = $env:npm_config_cache
  if (-not $npmCache -or $npmCache -like 'C:\*') {
    $env:npm_config_cache = 'D:\.npm-cache'
    if (-not (Test-Path -LiteralPath $env:npm_config_cache)) { $null = New-Item -ItemType Directory -Path $env:npm_config_cache -Force }
  }
}

# 延迟热更新：若存在带 .ok 标记的 app.asar.new（打包时已完成完整拷贝），
# 在 Proma 未运行（asar 未被占用）时原子替换；替换失败说明实例还在运行，跳过并保持旧版启动。
$newAsar = Join-Path $resources 'app.asar.new'
$okMark = Join-Path $resources 'app.asar.new.ok'
$backupAsar = Join-Path $resources 'app.asar.old'
$swapped = $false
if (Test-Path $okMark) {
  try {
    $oldAsar = Join-Path $resources 'app.asar'
    Remove-Item $backupAsar -Force -ErrorAction SilentlyContinue
    if (Test-Path $oldAsar) { Rename-Item $oldAsar 'app.asar.old' -ErrorAction Stop }
    Move-Item $newAsar $oldAsar -Force -ErrorAction Stop
    Remove-Item $okMark -Force
    $swapped = $true
    Write-Output 'Proma 更新已应用（app.asar 已替换）'
  } catch {
    # 回滚：新包尚未移入时把备份改回，保证旧版可启动
    if ((Test-Path $backupAsar) -and -not (Test-Path (Join-Path $resources 'app.asar'))) {
      Rename-Item $backupAsar 'app.asar' -ErrorAction SilentlyContinue
    }
    Write-Output 'Proma 正在运行，更新将在下次启动时自动应用'
  }
}

Start-Process -FilePath "$promaDir\Proma.exe" -WorkingDirectory $promaDir -ArgumentList "--user-data-dir=$userDataDir"

# 托盘说明：官方 Electron 托盘在 Electron 43.10.1 + 纯英文安装路径（D:\PromaApp）下已注册成功，
# 此前的自制 PromaTrayHelper 助手已退役，不再启动。

# 刚完成换包时：新进程存活满 10 秒视为启动成功，自动删除备份，目录只保留 app.asar；
# 若进程未能存活则保留 app.asar.old，便于排查或手动回滚。
if ($swapped) {
  Start-Sleep -Seconds 10
  if (Get-Process Proma -ErrorAction SilentlyContinue) {
    Remove-Item $backupAsar -Force -ErrorAction SilentlyContinue
    Write-Output '新版本启动成功，已自动删除备份 app.asar.old'
  } else {
    Write-Output '未能确认新版本启动成功，已保留备份 app.asar.old'
  }
}