# T2 负迁移度量轴跑批（negative-transfer）：
#   gold / none / noise-W / noise-T / noise-E（/ self 若提供合法包）× 12 题（题集 manifest 驱动）
#   → CLI run（--ablation package:<cond>）→ 构造 observed → runs judge（金标判定留痕）→
#     runs ablation 分组聚合 → markdown 报告（accuracy / Δacc vs gold / 翻转题明细 / 可选 McNemar 精确检验）。
#
# 关键口径：
# - 【金标锚定】manifest 每题的 anchor（name@version + manifestDigest=sha256(derived/manifest.yaml 原文)
#   + sourceDigest）必须与当前 gold 包指纹一致；金标草案与工作区已存金标同样校验。任何不一致 →
#   fail-loud「金标过期，须重判」，不静默用新包比对。工作区无金标时按题集 goldens/<goldenId>.json 保存。
# - 【条件】
#   gold   = gold 包原样跑（--ablation package:gold）
#   none   = 同一 gold 版本目录 + --no-rules + --ablation package:none（本仓 runner 仍带 O1/O3 脚手架，
#            真「无本体问答」不在自动化范围）
#   noise-X= 对 gold 副本做确定性劣化后的包（scripts/noise-mutate.mjs；W 权重重排/T 阈值反转/E 排除删减）
#            -NoiseDir 提供则用 <NoiseDir>/<AXIS>/<name>/<version>；缺省自动生成到 <OutDir>/noise/<AXIS>/...
#   self   = 构建器/自建版本（-SelfDir 现成 versionDir 或按包名扫描 <SelfDir>/<name>/<ver>，版本可漂移）；
#            未提供 -SelfDir → 条件标 unavailable（不虚构）
# - 【observed 构造】（scripts/negative-transfer/tool.mjs）：
#   records = 候选投影（candidateId/objectRef/riskLevel/hitRuleIds；judgeFlags.includeRiskScore=true
#   时显式带全精度 riskScore）→ observedFilter.candidateId 预过滤（not_exists 题）；
#   judgeFlags.dataset=true 时附 dataset（requiredDataGaps 数据面 → 缺数非错答 cannot_answer）。
# - 【参数（-GoldDir / -SelfDir 兼容单包 versionDir 与多包根）】
#   -GoldDir  可为：单包 versionDir；或 <root>/<name>/<version> 根；或 <root>/packages/<name>/<version>
#   -NoiseDir 可为：<root>/<AXIS>/<name>/<version> 根
#   -Root     运行留痕（runs/evals）工作区，缺省 <OutDir>/workspace（不污染仓库 workspace）
#
# 用法:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\negative-transfer.ps1 `
#     -Questions scripts\negative-transfer\questions -GoldDir <goldPkgsRoot> `
#     [-SelfDir <selfRoot>] [-NoiseDir <noiseRoot>] [-NoiseSeed 42] [-NoiseAxes W,T,E] `
#     [-Root <tempWs>] [-OutDir <out>] [-Significance] [-JudgeBy negative-transfer]
param(
  [string]$Root = '',
  [Parameter(Mandatory = $true)][string]$Questions,
  [Parameter(Mandatory = $true)][string]$GoldDir,
  [string]$SelfDir = '',
  [string]$NoiseDir = '',
  [int]$NoiseSeed = 42,
  [string]$NoiseAxes = 'W,T,E',
  [string]$OutDir = '',
  [switch]$Significance,
  [string]$JudgeBy = 'negative-transfer'
)
$ErrorActionPreference = 'Stop'
# node 输出恒 UTF-8；PS 5.1 管道/读文件默认 ANSI 会把中文 JSON 解析坏——显式对齐 UTF-8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$repo = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $repo 'core\dist\cli.js'
$tool = Join-Path $PSScriptRoot 'negative-transfer\tool.mjs'
$noiseMutate = Join-Path $PSScriptRoot 'noise-mutate.mjs'
if (-not (Test-Path $cli)) { throw "core 未构建：先 cd core && pnpm run build（缺 $cli）" }
if (-not (Test-Path $tool)) { throw "缺辅助脚本: $tool" }
if (-not (Test-Path $noiseMutate)) { throw "缺辅助脚本: $noiseMutate" }

function Read-Utf8Json([string]$path) {
  $text = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return (ConvertFrom-Json -InputObject $text)
}
function Write-Utf8NoBom([string]$path, [string]$text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $text, $enc)
}
function File-Sha256([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
}
function Norm-State($r) {
  if ($null -eq $r.satisfied) { return ($r.verdict + ':null') }
  if ($r.satisfied -eq $true) { return ($r.verdict + ':true') }
  return ($r.verdict + ':false')
}
# 包目录解析：单包 versionDir / <root>/<name>/<version> / <root>/packages/<name>/<version>；
# allowScan=true 时再按 meta 名扫描 <root>/<name>/*（self 版本升位用），取版本目录名序最后者。
function Resolve-PkgDir([string]$baseDir, [string]$name, [string]$version, [bool]$allowScan) {
  if ([string]::IsNullOrWhiteSpace($baseDir)) { return $null }
  if (-not (Test-Path $baseDir)) { return $null }
  $base = (Resolve-Path $baseDir).Path
  $cands = @(
    (Join-Path (Join-Path (Join-Path $base $name) $version) 'package.yaml'),
    (Join-Path (Join-Path (Join-Path (Join-Path $base 'packages') $name) $version) 'package.yaml')
  )
  foreach ($c in $cands) {
    if (Test-Path $c) { return (Split-Path -Parent $c) }
  }
  if (Test-Path (Join-Path $base 'package.yaml')) { return $base }
  if ($allowScan) {
    $nameDir = Join-Path $base $name
    if (Test-Path $nameDir) {
      $found = @()
      foreach ($d in (Get-ChildItem -Path $nameDir -Directory | Sort-Object Name)) {
        if (Test-Path (Join-Path $d.FullName 'package.yaml')) { $found += $d.FullName }
      }
      if ($found.Count -ge 1) { return $found[$found.Count - 1] }
    }
  }
  return $null
}

$Questions = (Resolve-Path $Questions).Path
if (-not (Test-Path (Join-Path $Questions 'manifest.json'))) {
  throw "题集缺 manifest.json: $Questions（需含 manifest.json / qN.json / goldens/）"
}
if ($OutDir -eq '') { $OutDir = Join-Path (Get-Location).Path ('negative-transfer-out-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
if ($Root -eq '') { $Root = Join-Path $OutDir 'workspace' }
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$Root = (Resolve-Path $Root).Path
if (-not (Test-Path (Join-Path $GoldDir 'package.yaml'))) {
  $GoldDir = (Resolve-Path $GoldDir).Path
}

$manifest = @(Read-Utf8Json (Join-Path $Questions 'manifest.json'))
if ($manifest.Count -eq 0) { throw "manifest.json 为空: $Questions" }
$entries = @($manifest | Sort-Object { [int]($_.qId -replace '^Q', '') })
Write-Host ("negative-transfer: {0} 题 / {1} 个包；root={2}" -f $entries.Count, (@($entries | ForEach-Object { "$($_.package)@$($_.version)" } | Select-Object -Unique)).Count, $Root)

# ── 包锚点缓存 + 校验工具 ───────────────────────────────────────────────────
$anchorCache = @{}
function Get-Anchor([string]$dir) {
  if (-not $anchorCache.ContainsKey($dir)) {
    $out = & node $tool anchor $dir
    if ($LASTEXITCODE -ne 0) { throw "包锚点计算/派生门禁失败: $dir" }
    $anchorCache[$dir] = ConvertFrom-Json -InputObject ($out -join "`n")
  }
  return $anchorCache[$dir]
}

# ── 1) gold 包解析 + 金标锚点 fail-loud 校验 ─────────────────────────────────
$goldDirs = @{}       # package|goldVersion -> dir
$goldAnchors = @{}    # package|goldVersion -> anchor
$pkgKeys = @()
foreach ($e in $entries) {
  $pk = "$($e.package)@$($e.version)"
  if ($pkgKeys -notcontains $pk) { $pkgKeys += $pk }
}
foreach ($e in $entries) {
  $pk = "$($e.package)@$($e.version)"
  if ($goldDirs.ContainsKey($pk)) { continue }
  $gd = Resolve-PkgDir $GoldDir $e.package $e.version $false
  if ($null -eq $gd) { throw "GoldDir 缺包 ${pk}（期望 <GoldDir>/$($e.package)/$($e.version) 或 <GoldDir>/packages/... 或单包 versionDir）" }
  $goldDirs[$pk] = $gd
  $goldAnchors[$pk] = Get-Anchor $gd
}
# manifest 逐题锚点比对（两段式：每包解析一次，但每个条目都比对——同包非首题篡改同样 fail-loud）
foreach ($e in $entries) {
  $pk = "$($e.package)@$($e.version)"
  $cur = $goldAnchors[$pk]
  $recPkg = if ($null -ne $e.anchor) { $e.anchor.package } else { '(缺失)' }
  $recMan = if ($null -ne $e.anchor) { $e.anchor.manifestDigest } else { '(缺失)' }
  $recSrc = if ($null -ne $e.anchor) { $e.anchor.sourceDigest } else { '(缺失)' }
  if ($null -eq $e.anchor -or $cur.package -ne $pk -or $recPkg -ne $cur.package -or $recMan -ne $cur.manifestDigest -or $recSrc -ne $cur.sourceDigest) {
    throw ("金标过期，须重判：manifest $($e.qId)（$pk）锚点与当前 gold 包指纹不一致（记录 package={0} manifest={1} source={2}；当前 package={3} manifest={4} source={5}）" -f `
      $recPkg, $recMan, $recSrc, $cur.package, $cur.manifestDigest, $cur.sourceDigest)
  }
}
Write-Host ("gold 包锚点核对通过（{0} 题 × {1} 包）：{2}" -f $entries.Count, $pkgKeys.Count, ($pkgKeys -join ', '))

# 金标：草案锚点 / 工作区已存金标锚点一致性（fail-loud「金标过期，须重判」）
$goldensDir = Join-Path $Questions 'goldens'
$wsGoldenDir = Join-Path (Join-Path $Root 'evals') 'golden'
New-Item -ItemType Directory -Force -Path $wsGoldenDir | Out-Null
foreach ($e in $entries) {
  $pk = "$($e.package)@$($e.version)"
  $cur = $goldAnchors[$pk]
  $draftPath = Join-Path $goldensDir ($e.goldenId + '.json')
  if (-not (Test-Path $draftPath)) { throw "缺金标草案: $draftPath" }
  $draft = Read-Utf8Json $draftPath
  if ($null -eq $draft.anchor -or $draft.anchor.package -ne $cur.package -or $draft.anchor.manifestDigest -ne $cur.manifestDigest -or $draft.anchor.sourceDigest -ne $cur.sourceDigest) {
    throw ("金标过期，须重判：金标草案 {0}（{1}）锚点与当前 gold 包指纹不一致——记录 manifest={2} source={3}；当前 manifest={4} source={5}" -f `
      $e.goldenId, $e.qId, $draft.anchor.manifestDigest, $draft.anchor.sourceDigest, $cur.manifestDigest, $cur.sourceDigest)
  }
  $wsGoldenPath = Join-Path $wsGoldenDir ($e.goldenId + '.json')
  if (Test-Path $wsGoldenPath) {
    $wsGolden = Read-Utf8Json $wsGoldenPath
    if ($null -eq $wsGolden.anchor -or $wsGolden.anchor.package -ne $cur.package -or $wsGolden.anchor.manifestDigest -ne $cur.manifestDigest -or $wsGolden.anchor.sourceDigest -ne $cur.sourceDigest) {
      throw ("金标过期，须重判：工作区金标 {0} 锚点与当前 gold 包指纹不一致（记录 manifest={1} source={2}；当前 manifest={3} source={4}）——拒绝静默用新包比对" -f `
        $e.goldenId, $wsGolden.anchor.manifestDigest, $wsGolden.anchor.sourceDigest, $cur.manifestDigest, $cur.sourceDigest)
    }
    if ((File-Sha256 $wsGoldenPath) -ne (File-Sha256 $draftPath)) {
      throw "工作区金标 $($e.goldenId) 与题集草案内容不一致——须重新 runs golden save / 重判（先人工确认金标版本）"
    }
  } else {
    $saveOut = & node $cli runs golden save --file $draftPath --root $Root
    if ($LASTEXITCODE -ne 0) { throw "runs golden save 失败（$($e.goldenId)）：$($saveOut -join ' ')" }
  }
}
Write-Host ("金标就绪并留痕目录：{0}（{1} 条）" -f $wsGoldenDir, $entries.Count)

# ── 2) 条件包准备（none/noise/self） ─────────────────────────────────────────
$conditions = @('gold', 'none')
$noiseAxisList = @()
if (-not [string]::IsNullOrWhiteSpace($NoiseAxes)) {
  $noiseAxisList = @($NoiseAxes.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ -ne '' })
}
foreach ($ax in $noiseAxisList) {
  if (@('W', 'T', 'E') -notcontains $ax) { throw "未知噪声轴 $ax（支持 W,T,E）" }
  $conditions += ('noise-' + $ax)
}
$selfAvailable = $false
$selfDirs = @{}
if (-not [string]::IsNullOrWhiteSpace($SelfDir)) {
  foreach ($e in $entries) {
    $pk = "$($e.package)@$($e.version)"
    if ($selfDirs.ContainsKey($pk)) { continue }
    $sd = Resolve-PkgDir $SelfDir $e.package $e.version $true
    if ($null -eq $sd) { throw "SelfDir 缺包 $($e.package)（单包 versionDir 或 <SelfDir>/$($e.package)/<ver>）" }
    $selfDirs[$pk] = $sd
  }
  $selfAvailable = $true
  $conditions += 'self'
}
$noiseDirs = @{}      # AXIS|pkgKey -> dir
$noiseAnchors = @{}   # AXIS|pkgKey -> anchor
$noiseMutations = [ordered]@{}
if ($noiseAxisList.Count -gt 0) {
  foreach ($ax in $noiseAxisList) {
    foreach ($e in $entries) {
      $pk = "$($e.package)@$($e.version)"
      $key = "$ax|$pk"
      if ($noiseDirs.ContainsKey($key)) { continue }
      $dest = Join-Path (Join-Path (Join-Path (Join-Path $OutDir 'noise') $ax) $e.package) $e.version
      if (-not [string]::IsNullOrWhiteSpace($NoiseDir)) {
        $nd = Resolve-PkgDir (Join-Path $NoiseDir $ax) $e.package $e.version $false
        if ($null -eq $nd) { throw "NoiseDir 缺包 noise-$ax/$pk（期望 <NoiseDir>/$ax/$($e.package)/$($e.version)）" }
        $noiseDirs[$key] = $nd
      } else {
        if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        $mutOut = & node $noiseMutate $goldDirs[$pk] $dest --axes $ax --seed $NoiseSeed
        if ($LASTEXITCODE -ne 0) { throw "noise-mutate 失败（$ax/$pk）" }
        $mut = ConvertFrom-Json -InputObject ($mutOut -join "`n")
        if (-not $noiseMutations.Contains($ax)) { $noiseMutations[$ax] = [ordered]@{} }
        $noiseMutations[$ax][$pk] = $mut
        $noiseDirs[$key] = $dest
      }
      $na = Get-Anchor $noiseDirs[$key]
      if ($na.sourceDigest -eq $goldAnchors[$pk].sourceDigest) {
        throw "噪声包 noise-$ax/$pk 与 gold 指纹相同（空变异，无意义）"
      }
      if ($na.package -ne $pk) {
        throw "噪声包 noise-$ax 身份漂移：期望 $pk，实得 $($na.package)"
      }
      # 来源侧车校验（自动生成与 -NoiseDir 复用同口径）：缺失/不可读/与当前 gold 锚点/seed/轴不一致 → fail-loud
      $provPath = Join-Path $noiseDirs[$key] 'noise-provenance.json'
      if (-not (Test-Path $provPath)) {
        throw "噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建：noise-$ax/$pk 缺 noise-provenance.json（$($noiseDirs[$key])）"
      }
      $prov = $null
      try { $prov = Read-Utf8Json $provPath } catch { throw "噪声目录来源记录不可读（须重建）：$provPath" }
      if ($null -ne $prov.kind -and [string]$prov.kind -ne 'noise-mutate-provenance') {
        throw "噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建：$provPath kind 不符（$($prov.kind)）"
      }
      if ($null -ne $prov.schemaVersion -and [int]$prov.schemaVersion -ne 1) {
        throw "噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建：$provPath schemaVersion 不符（$($prov.schemaVersion)）"
      }
      $provAxes = @($prov.axes)
      $provOk = ($null -ne $prov.gold) -and ($prov.gold.package -eq $pk) `
        -and ($prov.gold.manifestDigest -eq $goldAnchors[$pk].manifestDigest) `
        -and ($prov.gold.sourceDigest -eq $goldAnchors[$pk].sourceDigest) `
        -and ($null -ne $prov.seed) -and ([int]$prov.seed -eq $NoiseSeed) `
        -and ($provAxes.Count -eq 1 -and [string]$provAxes[0] -eq $ax)
      if (-not $provOk) {
        throw ("噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建：noise-{0}/{1} provenance 不匹配（记录 gold={2} manifest={3} source={4} seed={5} axes={6}；当前 gold manifest={7} source={8} seed={9} axis={10}）" -f `
          $ax, $pk, $prov.gold.package, $prov.gold.manifestDigest, $prov.gold.sourceDigest, $prov.seed, ($provAxes -join ','), `
          $goldAnchors[$pk].manifestDigest, $goldAnchors[$pk].sourceDigest, $NoiseSeed, $ax)
      }
      # noise 包指纹为必需项（缺失/非对象/包名或 sourceDigest 与噪声包本体不符 → 同一 fail-loud 口径）
      $noiseProv = $prov.noise
      $noiseProvOk = ($null -ne $noiseProv) `
        -and ($noiseProv -is [System.Management.Automation.PSCustomObject]) `
        -and ($noiseProv.package -eq $pk) `
        -and ($noiseProv.sourceDigest -eq $na.sourceDigest)
      if (-not $noiseProvOk) {
        $nPkg = if ($null -ne $noiseProv) { $noiseProv.package } else { '(缺失)' }
        $nSrc = if ($null -ne $noiseProv) { $noiseProv.sourceDigest } else { '(缺失)' }
        throw ("噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建：noise-{0}/{1} 侧车 noise 指纹缺失或不符（侧车 noise.package={2} noise.sourceDigest={3}；当前包 package={4} sourceDigest={5}）" -f `
          $ax, $pk, $nPkg, $nSrc, $pk, $na.sourceDigest)
      }
      $noiseAnchors[$key] = $na
    }
  }
  Write-Host ("噪声包就绪（seed={0}；轴 {1}；noise-provenance.json 侧车已校验）" -f $NoiseSeed, ($noiseAxisList -join ','))
}
$selfAnchors = @{}
if ($selfAvailable) {
  foreach ($e in $entries) {
    $pk = "$($e.package)@$($e.version)"
    if ($selfAnchors.ContainsKey($pk)) { continue }
    $sa = Get-Anchor $selfDirs[$pk]
    if ($sa.name -ne $e.package) { throw "SelfDir 包名不符：期望 $($e.package)，实得 $($sa.package)" }
    if ($sa.sourceDigest -eq $goldAnchors[$pk].sourceDigest) { throw "self/$pk 与 gold 指纹相同（不是独立版本）" }
    $selfAnchors[$pk] = $sa
  }
}
Write-Host ("条件: {0}" -f ($conditions -join ', '))

# ── 3) 跑批：条件 × 题 ───────────────────────────────────────────────────────
$runsDir = Join-Path $OutDir 'runs'
$obsDir = Join-Path $OutDir 'observed'
foreach ($c in $conditions) {
  New-Item -ItemType Directory -Force -Path (Join-Path $runsDir $c) | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $obsDir $c) | Out-Null
}
$resultsByKey = @{}
$resultRows = @()
$total = $conditions.Count * $entries.Count
$step = 0
foreach ($c in $conditions) {
  foreach ($e in $entries) {
    $step++
    $pk = "$($e.package)@$($e.version)"
    $goldAnchor = $goldAnchors[$pk]
    if ($c -eq 'gold' -or $c -eq 'none') {
      $pkgDir = $goldDirs[$pk]
      $condAnchor = $goldAnchors[$pk]
    } elseif ($c -eq 'self') {
      $pkgDir = $selfDirs[$pk]
      $condAnchor = $selfAnchors[$pk]
    } else {
      $ax = $c.Substring('noise-'.Length)
      $pkgDir = $noiseDirs["$ax|$pk"]
      $condAnchor = $noiseAnchors["$ax|$pk"]
    }
    $datasetPath = Join-Path $Questions $e.datasetFile
    if (-not (Test-Path $datasetPath)) { throw "题数据集缺失: $datasetPath" }
    $outFile = Join-Path (Join-Path $runsDir $c) ($e.qId + '.json')
    $runArgs = @('run', $pkgDir, $e.scenarioId, '--data', $datasetPath, '--out', $outFile, '--root', $Root, '--ablation', ('package:' + $c))
    if ($c -eq 'none') { $runArgs += '--no-rules' }
    $runStdout = & node $cli @runArgs
    $runCode = $LASTEXITCODE
    if ($runCode -ne 0 -and $runCode -ne 3) {
      throw ("run 失败 [{0}/{1}] exit={2}：{3}" -f $c, $e.qId, $runCode, ($runStdout -join ' '))
    }
    if (-not (Test-Path $outFile)) { throw "run 未产出 out 文件: $outFile" }
    $runRes = Read-Utf8Json $outFile
    $runId = $runRes.runId
    if (-not $runId) { throw "run 输出缺 runId: $outFile" }
    $runAuditPassed = ($null -ne $runRes.audit -and $runRes.audit.passed -eq $true)
    if ($runCode -eq 3 -or -not $runAuditPassed) {
      Write-Host ("  warn: run exit={0} auditPassed={1} [{2}/{3}]（exit 3 或审计未过：按合法结果继续判定并如实计入 results）" -f $runCode, $runAuditPassed, $c, $e.qId)
    }

    $obsFile = Join-Path (Join-Path $obsDir $c) ($e.qId + '.observed.json')
    $obsArgs = @($tool, 'observed', '--run', $outFile, '--out', $obsFile)
    if ($null -ne $e.observedFilter -and $null -ne $e.observedFilter.candidateId) {
      $obsArgs += @('--filter-candidate', [string]$e.observedFilter.candidateId)
    }
    $flagRisk = $false; $flagDataset = $false
    if ($null -ne $e.judgeFlags) {
      if ($e.judgeFlags.PSObject.Properties.Name -contains 'includeRiskScore' -and $e.judgeFlags.includeRiskScore -eq $true) { $flagRisk = $true }
      if ($e.judgeFlags.PSObject.Properties.Name -contains 'dataset' -and $e.judgeFlags.dataset -eq $true) { $flagDataset = $true }
    }
    if ($flagRisk) { $obsArgs += '--include-risk-score' }
    if ($flagDataset) { $obsArgs += @('--dataset', $datasetPath) }
    $obsOut = & node @obsArgs
    if ($LASTEXITCODE -ne 0) { throw "observed 构造失败 [$c/$($e.qId)]：$($obsOut -join ' ')" }

    $judgeArgs = @('runs', 'judge', $runId, $e.goldenId, '--observed', $obsFile, '--by', $JudgeBy, '--purpose', ("negative-transfer:$c"), '--root', $Root)
    $judgeStdout = & node $cli @judgeArgs
    if ($LASTEXITCODE -ne 0) { throw "runs judge 失败 [$c/$($e.qId)]：$($judgeStdout -join ' ')" }
    $judgeObj = ConvertFrom-Json -InputObject ($judgeStdout -join "`n")
    if ($judgeObj.PSObject.Properties.Name -contains 'skipped') {
      throw "runs judge 意外跳过 [$c/$($e.qId)]：$($judgeObj.skipped)"
    }

    $row = [ordered]@{
      condition = $c
      qId = $e.qId
      question = $e.question
      scenarioId = $e.scenarioId
      goldenId = $e.goldenId
      probe = $e.probe
      runId = $runId
      verdict = $judgeObj.verdict
      satisfied = $judgeObj.satisfied
      reason = $judgeObj.reason
      goldenSha256 = $judgeObj.goldenSha256
      auditPassed = $runAuditPassed
      runExitCode = $runCode
      goldAnchor = [ordered]@{
        package = $goldAnchor.package
        manifestDigest = $goldAnchor.manifestDigest
        sourceDigest = $goldAnchor.sourceDigest
      }
      conditionAnchor = [ordered]@{
        package = $condAnchor.package
        name = $condAnchor.name
        version = $condAnchor.version
        manifestDigest = $condAnchor.manifestDigest
        sourceDigest = $condAnchor.sourceDigest
      }
      ablation = [ordered]@{ axis = 'package'; variant = $c }
      dataset = $e.datasetFile
    }
    $resultsByKey["$c|$($e.qId)"] = [pscustomobject]$row
    $resultRows += [pscustomobject]$row
    $satText = if ($null -eq $judgeObj.satisfied) { 'null' } elseif ($judgeObj.satisfied -eq $true) { 'true' } else { 'false' }
    Write-Host ("[{0}/{1}] {2,-9} {3,-4} verdict={4,-13} satisfied={5} runId={6}" -f $step, $total, $c, $e.qId, $judgeObj.verdict, $satText, $runId)
  }
}

# ── 4) runs ablation 分组聚合（每条件一次） ──────────────────────────────────
$summaries = @()
$goldRate = $null
$goldSatisfied = 0
$goldAnswered = 0
foreach ($c in $conditions) {
  $ids = @()
  foreach ($e in $entries) { $ids += $resultsByKey["$c|$($e.qId)"].runId }
  $abArgs = @('runs', 'ablation') + $ids + @('--root', $Root)
  $abStdout = & node $cli @abArgs
  if ($LASTEXITCODE -ne 0) { throw "runs ablation 失败 [$c]：$($abStdout -join ' ')" }
  $abObj = ConvertFrom-Json -InputObject ($abStdout -join "`n")
  $abRows = @($abObj.table)
  if ($abRows.Count -ne $entries.Count) { throw "runs ablation 行数不符 [$c]：期望 $($entries.Count)，实得 $($abRows.Count)" }

  $answered = 0; $satisfied = 0; $cannot = 0; $noJudgment = 0
  $stepsVals = @(); $tokensVals = @()
  foreach ($r in $abRows) {
    if ($null -eq $r.accuracy) {
      $noJudgment++
    } else {
      $answered += [int]$r.accuracy.answered
      $satisfied += [int]$r.accuracy.satisfied
      $cannot += [int]$r.accuracy.cannotAnswer
    }
    if ($null -ne $r.steps) { $stepsVals += [double]$r.steps }
    if ($null -ne $r.tokens) { $tokensVals += [double]$r.tokens }
  }
  $rate = $null
  if ($answered -gt 0) { $rate = [Math]::Round([double]$satisfied / [double]$answered, 4) }
  if ($c -eq 'gold') {
    $goldRate = $rate
    $goldSatisfied = $satisfied
    $goldAnswered = $answered
  }
  $delta = $null
  if ($c -ne 'gold' -and $null -ne $rate -and $null -ne $goldRate) { $delta = [Math]::Round($rate - $goldRate, 4) }

  # 翻转题明细（对比 gold 的 verdict/satisfied 状态）
  $flips = @()
  $flipDetails = @()
  foreach ($e in $entries) {
    $g = $resultsByKey["gold|$($e.qId)"]
    $x = $resultsByKey["$c|$($e.qId)"]
    $gs = Norm-State $g
    $xs = Norm-State $x
    if ($gs -ne $xs) {
      $flips += $e.qId
      $flipDetails += [pscustomobject][ordered]@{
        qId = $e.qId
        probe = $e.probe
        goldState = $gs
        conditionState = $xs
        conditionReason = $x.reason
      }
    }
  }
  $stepsTotal = $null; $tokensTotal = $null
  if ($stepsVals.Count -gt 0) { $stepsTotal = ($stepsVals | Measure-Object -Sum).Sum }
  if ($tokensVals.Count -gt 0) { $tokensTotal = ($tokensVals | Measure-Object -Sum).Sum }

  $summaries += [pscustomobject][ordered]@{
    condition = $c
    questionCount = $entries.Count
    answered = $answered
    satisfied = $satisfied
    cannotAnswer = $cannot
    accuracy = $rate
    deltaAccVsGold = $delta
    stepsTotal = $stepsTotal
    tokensTotal = $tokensTotal
    noJudgment = $noJudgment
    flippedCount = $flips.Count
    flipped = @($flips)
    flipDetails = @($flipDetails)
  }
}

# ── 5) McNemar 精确检验（可选） ──────────────────────────────────────────────
$sigRows = @()
if ($Significance) {
  function Binom-P([int]$n, [int]$k) {
    $num = 1.0
    for ($i = 1; $i -le $k; $i++) { $num = $num * ($n - $k + $i) / $i }
    return $num
  }
  foreach ($c in $conditions) {
    if ($c -eq 'gold') { continue }
    $b = 0; $cc = 0; $pairs = 0
    foreach ($e in $entries) {
      $g = $resultsByKey["gold|$($e.qId)"]
      $x = $resultsByKey["$c|$($e.qId)"]
      if ($null -eq $g.satisfied -or $null -eq $x.satisfied) { continue }
      $pairs++
      if ($g.satisfied -eq $true -and $x.satisfied -eq $false) { $b++ }
      elseif ($g.satisfied -eq $false -and $x.satisfied -eq $true) { $cc++ }
    }
    $n = $b + $cc
    $p = 1.0
    if ($n -gt 0) {
      $m = [Math]::Min($b, $cc)
      $tail = 0.0
      for ($i = 0; $i -le $m; $i++) { $tail += (Binom-P $n $i) * [Math]::Pow(0.5, $n) }
      $p = [Math]::Min(1.0, 2.0 * $tail)
    }
    $insufficient = ($n -gt 0 -and $n -lt 6)
    $sigNote = if ($n -eq 0) { '无差异（discordant=0）' } elseif ($insufficient) { '样本不足，仅列 raw delta（discordant < 6）' } else { 'McNemar 精确检验（双侧，二项 0.5）' }
    $sigRows += [pscustomobject][ordered]@{
      condition = $c
      pairs = $pairs
      b_goldTrue_conditionFalse = $b
      c_goldFalse_conditionTrue = $cc
      discordant = $n
      pExact = $p
      insufficient = $insufficient
      note = $sigNote
    }
  }
}

# ── 6) 报告落盘 ──────────────────────────────────────────────────────────────
$generatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$md = @()
$md += '# T2 负迁移度量报告（negative-transfer）'
$md += ''
$md += ("- 生成时间（UTC）：{0}" -f $generatedAt)
$md += ("- 题集：{0}（{1} 题）；场景/数据集见 manifest.json" -f $Questions, $entries.Count)
$md += ("- gold 包根：{0}；条件包根：self={1}；noise={2}" -f $GoldDir, $(if ($selfAvailable) { $SelfDir } else { '（未提供）' }), $(if ($noiseAxisList.Count -gt 0) { $(if ($NoiseDir -eq '') { '（自动生成到 OutDir/noise）' } else { $NoiseDir }) } else { '（无）' }))
$md += ("- 噪声：axes={0} seed={1}；judgeBy={2}；Root={3}" -f ($(if ($noiseAxisList.Count -gt 0) { $noiseAxisList -join ',' } else { '—' })), $NoiseSeed, $JudgeBy, $Root)
$md += '- 口径：accuracy = satisfied / answered（cannot_answer 缺数非错答不进分母，单列 cannotAnswer）；Δacc = 条件 accuracy − gold accuracy；steps/tokens 取 `runs ablation` 聚合（未自报缺省 null → 显示 —）。'
$md += ''
$md += '## gold 包锚点（name@version + 派生指纹）'
$md += ''
$md += '| 包 | manifestDigest | sourceDigest |'
$md += '|---|---|---|'
foreach ($pk in $pkgKeys) {
  $a = $goldAnchors[$pk]
  $md += ("| {0} | ``{1}`` | ``{2}`` |" -f $pk, $a.manifestDigest, $a.sourceDigest)
}
$md += ''
$md += '## 条件汇总'
$md += ''
$md += '| 条件 | 题数 | answered | satisfied | accuracy | Δacc vs gold | steps | tokens | cannotAnswer | 翻转题数 |'
$md += '|---|---|---|---|---|---|---|---|---|---|'
foreach ($s in $summaries) {
  if ($null -eq $s.accuracy) {
    $accText = '—'
  } else {
    $accText = ("{0}%（{1}/{2}）" -f [Math]::Round($s.accuracy * 100, 1), $s.satisfied, $s.answered)
  }
  if ($s.condition -eq 'gold') {
    $deltaText = '—'
  } elseif ($null -eq $s.deltaAccVsGold) {
    $deltaText = '—'
  } else {
    $deltaText = ("{0:+0.0000;-0.0000;0.0000}" -f $s.deltaAccVsGold)
  }
  $stepsText = if ($null -eq $s.stepsTotal) { '—' } else { [string]$s.stepsTotal }
  $tokensText = if ($null -eq $s.tokensTotal) { '—' } else { [string]$s.tokensTotal }
  $md += ("| {0} | {1} | {2} | {3} | {4} | {5} | {6} | {7} | {8} | {9} |" -f `
      $s.condition, $s.questionCount, $s.answered, $s.satisfied, $accText, $deltaText, $stepsText, $tokensText, $s.cannotAnswer, $s.flippedCount)
}
if (-not $selfAvailable) {
  $md += '| self | — | — | — | unavailable（未提供 -SelfDir / 无合法 self 包） | — | — | — | — | — |'
}
$md += ''
if ($noiseAxisList.Count -gt 0 -and $noiseMutations.Count -eq 0) {
  $md += '> 噪声包来自 `-NoiseDir` 外部缓存（已通过 noise-provenance.json 来源侧车校验）；本次无变异明细，不输出「噪声变异摘要」表。'
  $md += ''
}
$md += '## 各条件翻转题明细（vs gold）'
$md += ''
$md += '| 条件 | qId | probe | gold 状态 | 条件状态 | 条件判定理由 |'
$md += '|---|---|---|---|---|---|'
$anyFlip = $false
foreach ($s in $summaries) {
  if ($s.condition -eq 'gold') { continue }
  foreach ($f in $s.flipDetails) {
    $anyFlip = $true
    $reason = ([string]$f.conditionReason).Replace('|', '\|')
    $md += ("| {0} | {1} | {2} | {3} | {4} | {5} |" -f $s.condition, $f.qId, $f.probe, $f.goldState, $f.conditionState, $reason)
  }
}
if (-not $anyFlip) { $md += '| — | — | — | — | — | （无翻转题） |' }
$md += ''
if ($noiseMutations.Count -gt 0) {
  $md += '## 噪声变异摘要（确定性，seed=' + $NoiseSeed + '）'
  $md += ''
  $md += '| 轴 | 包 | 变异计数 | 摘要 |'
  $md += '|---|---|---|---|'
  foreach ($ax in $noiseMutations.Keys) {
    foreach ($pk in $noiseMutations[$ax].Keys) {
      $m = $noiseMutations[$ax][$pk]
      $mut = $m.mutations.$ax
      $parts = @()
      foreach ($d in @($mut.details)) {
        if ($ax -eq 'E') {
          $parts += ("{0}({1})=删" -f $d.ruleId, $d.action)
        } else {
          $parts += ("{0}: {1}→{2}" -f $d.ruleId, $d.from, $d.to)
        }
      }
      if ($ax -eq 'W' -and $mut.skillSync) {
        $parts += ("skill模板同步 {0} 处" -f @($mut.skillSync).Count)
      }
      if ($ax -eq 'E' -and $mut.scenarioRefsCleaned) {
        $parts += ("清理场景 exclusionRefs {0} 处" -f @($mut.scenarioRefsCleaned).Count)
      }
      $summaryText = ($parts -join '；').Replace('|', '\|')
      $md += ("| {0} | {1} | {2} | {3} |" -f $ax, $pk, $mut.changed, $summaryText)
    }
  }
  $md += ''
}
if ($Significance) {
  $md += '## McNemar 精确检验（gold vs 各条件，逐题 satisfied 配对）'
  $md += ''
  $md += '| 条件 | 可比配对 | b（gold✓→条件✗） | c（gold✗→条件✓） | discordant n | 双侧精确 p | 说明 |'
  $md += '|---|---|---|---|---|---|---|'
  foreach ($sr in $sigRows) {
    $pText = if ($sr.insufficient) { '—' } else { ('{0:0.#####}' -f $sr.pExact) }
    $md += ("| {0} | {1} | {2} | {3} | {4} | {5} | {6} |" -f $sr.condition, $sr.pairs, $sr.b_goldTrue_conditionFalse, $sr.c_goldFalse_conditionTrue, $sr.discordant, $pText, $sr.note)
  }
  $md += ''
}
$md += '## 局限与口径说明'
$md += ''
$md += '- `none` 条件（同一 gold 版本目录 + `--no-rules` + `--ablation package:none`）：本仓 runner 仍带 O1/O3 脚手架（加载包/场景编排/审计/叙述），并非真「无本体问答」基线；仅度量规则层移除的影响。'
$md += '- F（featureSources 指错）轴不在首期：CLI run（默认 explore/file 供数/包场景均无 prep.features）下该字段只影响来源标注与审计 detail，不进入本批金标观测面（riskScore/riskLevel/hitRuleIds/候选去留）与 audit.passed，变异测不出差异；如实不纳入。'
$md += '- Q3/Q4 为缺数非错答校准题（cannot_answer 不进 accuracy 分母，四条件一致）。'
$md += '- Q11 原题（CAND-BIN-04）经快照→RuntimeDataset 适配（同桶去重）实测不成立，已替换为等价可验证 WST 排除题（CAND-BIN-02 标 cleared-whitelist），详见 scripts/negative-transfer/README.md。'
$md += '- 分数题（Q6/Q12）expected.riskScore 由 gold 实跑回填、canonicalJson 精确比对（无容差）；改规则须重判金标（锚点不一致会 fail-loud「金标过期，须重判」）。'
if ($selfAvailable) {
  $md += '- `self` 条件由 `-SelfDir` 提供现成合法派生包（按包名可扫新版本目录）；若为 gold fork + 受控等价编辑 + validate 0 error + derive 得到的版本，属代理基线（proxy），非独立构建器产出，按代理口径解读。'
} else {
  $md += '- `self` 条件本次 unavailable（未提供 `-SelfDir` 或无合法 self 包）：不虚构结果。'
}
$md += '- 噪声包由独立 derive 生成：变异源内容与评测结果同 seed 可复算；derived/manifest.yaml 的 generatedAt 随 derive 时刻变化，故噪声包 manifestDigest 仅在该次跑批 results JSON 中记录（sourceDigest 反映变异源指纹）。'
$md += ''
$mdPath = Join-Path $OutDir 'negative-transfer-report.md'
Write-Utf8NoBom $mdPath ($md -join "`n")

$resultsPayload = [ordered]@{
  schemaVersion = 1
  generatedAt = $generatedAt
  questionsDir = $Questions
  goldDir = $GoldDir
  selfDir = $SelfDir
  noiseDir = $NoiseDir
  noiseSeed = $NoiseSeed
  noiseAxes = @($noiseAxisList)
  judgeBy = $JudgeBy
  root = $Root
  outDir = $OutDir
  conditionAxes = @('W 权重重排(和=1)', 'T 阈值反转', 'E 排除删减')
  omittedAxis = [ordered]@{ axis = 'F'; reason = 'CLI run（默认 explore/file 供数/无 prep.features）下 featureSources 只影响来源标注与审计 detail，不进入本批金标观测面（riskScore/riskLevel/hitRuleIds/候选去留）与 audit.passed' }
  goldAnchors = @($pkgKeys | ForEach-Object { $a = $goldAnchors[$_]; [ordered]@{ package = $_; manifestDigest = $a.manifestDigest; sourceDigest = $a.sourceDigest } })
  conditions = @($conditions)
  summaries = @($summaries)
  significance = @($sigRows)
  results = @($resultRows)
}
if ($noiseMutations.Count -gt 0) { $resultsPayload['noiseMutations'] = $noiseMutations }
$jsonPath = Join-Path $OutDir 'negative-transfer-results.json'
Write-Utf8NoBom $jsonPath ($resultsPayload | ConvertTo-Json -Depth 14)

Write-Host ''
foreach ($line in $md) { Write-Host $line }
Write-Host ''
Write-Host ("报告已落盘: {0}" -f $mdPath)
Write-Host ("结构化结果: {0}" -f $jsonPath)
