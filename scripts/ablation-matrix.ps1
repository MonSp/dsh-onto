# 消融矩阵跑批（吸收清单 P0-2 评测 lift）：
# 同一数据集跑 基线 / 无规则 / 无模板 / 无特征 四变体 → `runs ablation` 出可复算对照表。
# 步数 / token / 评测元数据 digest 优先 RunRecord.eval、缺席取评测台账后报（缺省 null 如实
# 标「—」不补 0）。准确率由 `runs judge` 金标判定台账聚合（缺数非错答不进分母），无判定
# 如实标「未判定」（不虚构）。
#
# 数字链路（可选，评测编排自报）：
#   -EvalDir <dir>            每变体 <variant>.eval.json（EvalAttachment）→ `runs eval` 报步数/token
#   -JudgeGolden <goldenId>   每变体 <variant>.observed.json（{records?,missing?}）→ `runs judge` 判定留痕
#   -JudgeDir <dir>           observed 文件目录（缺省 = <OutDir>）
#
# 用法:
#   scripts\ablation-matrix.ps1 -VersionDir packages\aml\1.0.0 -Scenario SCN-AML-FIND-CLUES -Data examples\aml-run.json [-Root <workspaceDir>] [-OutDir <dir>] [-EvalDir <dir>] [-JudgeGolden <id>] [-JudgeDir <dir>]
param(
  [Parameter(Mandatory = $true)][string]$VersionDir,
  [Parameter(Mandatory = $true)][string]$Scenario,
  [Parameter(Mandatory = $true)][string]$Data,
  [string]$Root = '',
  [string]$OutDir = '',
  [string]$EvalDir = '',
  [string]$JudgeGolden = '',
  [string]$JudgeDir = ''
)
$ErrorActionPreference = 'Stop'
# node 输出恒 UTF-8；PS 5.1 管道/读文件默认 ANSI 会把中文 JSON 解析坏——显式对齐 UTF-8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$repo = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $repo 'core\dist\cli.js'
if (-not (Test-Path $cli)) { throw "core 未构建：先 cd core && pnpm run build（缺 $cli）" }
# 同一根：run 落盘根与 runs ablation 读取根必须一致——run 缺省按 versionDir 上溯、runs 缺省
# ./workspace，两者不一致会 NOT_FOUND。统一显式传 --root（缺省 = versionDir 上溯的 workspace 根：
# <ws>/packages/<name>/<version> → <ws>，与 core workspaceRootOfVersionDir 同口径）。
if ($Root -eq '') {
  $ws = (Resolve-Path $VersionDir).Path
  foreach ($i in 1..3) { $ws = Split-Path -Parent $ws }
  $Root = $ws
}
$Root = (Resolve-Path $Root).Path
if ($OutDir -eq '') { $OutDir = Join-Path (Get-Location) ('ablation-out-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# 三轴内存消融 + --ablation 标记（RunRecord 留痕）；基线不落标记 = baseline
$variants = @(
  @{ Name = 'baseline'; Ab = @() },
  @{ Name = 'no-rules'; Ab = @('--no-rules', '--ablation', 'rules:no-rules') },
  @{ Name = 'no-skills'; Ab = @('--no-skills', '--ablation', 'skills:no-skills') },
  @{ Name = 'no-features'; Ab = @('--no-features', '--ablation', 'features:no-features') }
)

$runIds = @()
foreach ($v in $variants) {
  $outFile = Join-Path $OutDir ($v.Name + '.json')
  $argList = @('run', $VersionDir, $Scenario, '--data', $Data, '--out', $outFile, '--root', $Root) + $v.Ab
  & node $cli @argList
  # 审计未过 exit 3 是合法消融结果（如无规则零命中）；其余非零 = 用法/运行错误，终止
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3) { throw "run $($v.Name) 失败（exit $LASTEXITCODE）" }
  $result = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($outFile, [System.Text.Encoding]::UTF8))
  if (-not $result.runId) { throw "run $($v.Name) 未产出 runId（run record 未落盘？加 -Root 指定工作区）" }
  $runIds += $result.runId
  Write-Host ("{0,-12} runId={1}" -f $v.Name, $result.runId)
}

# 数字链路（可选，评测编排自报）：-EvalDir 报步数/token、-JudgeGolden 判定留痕
$variantNames = @($variants | ForEach-Object { $_.Name })
if ($EvalDir -ne '') {
  for ($i = 0; $i -lt $runIds.Count; $i++) {
    $mFile = Join-Path $EvalDir ($variantNames[$i] + '.eval.json')
    if (Test-Path $mFile) {
      & node $cli @('runs', 'eval', $runIds[$i], '--metrics', $mFile, '--root', $Root)
      if ($LASTEXITCODE -ne 0) { throw "runs eval $($variantNames[$i]) 失败（exit $LASTEXITCODE）" }
    }
  }
}
if ($JudgeGolden -ne '') {
  if ($JudgeDir -eq '') { $JudgeDir = $OutDir }
  for ($i = 0; $i -lt $runIds.Count; $i++) {
    $oFile = Join-Path $JudgeDir ($variantNames[$i] + '.observed.json')
    if (Test-Path $oFile) {
      & node $cli @('runs', 'judge', $runIds[$i], $JudgeGolden, '--by', 'ablation-matrix', '--observed', $oFile, '--root', $Root)
      if ($LASTEXITCODE -ne 0) { throw "runs judge $($variantNames[$i]) 失败（exit $LASTEXITCODE）" }
    }
  }
}

# 可复算对照表（buildAblationTable 纯投影：按传入顺序，首行基线）
$abArgs = @('runs', 'ablation') + $runIds + @('--root', $Root)
$rows = (ConvertFrom-Json -InputObject (node $cli @abArgs | Out-String)).table

$md = @()
$md += '| runId | 变体 | 候选 | 命中规则 | 排除 | 待核实 | 审计 | 步数 | token | 评测元数据 digest | 命中规则准确率（人工金标） |'
$md += '|---|---|---|---|---|---|---|---|---|---|---|'
foreach ($r in $rows) {
  $audit = if ($r.auditPassed) { '过' } else { '未过' }
  $steps = if ($null -eq $r.steps) { '—' } else { $r.steps }
  $tokens = if ($null -eq $r.tokens) { '—' } else { $r.tokens }
  $digest = if ($null -eq $r.evalMetaDigest) { '—' } else { $r.evalMetaDigest.Substring(0, [Math]::Min(12, $r.evalMetaDigest.Length)) }
  # 准确率（judgeRun 判定台账聚合）：缺数不进分母；无判定如实「未判定」
  if ($null -eq $r.accuracy) {
    $acc = '未判定'
  } elseif ($null -eq $r.accuracy.rate) {
    $acc = ('全部缺数（{0}）' -f $r.accuracy.cannotAnswer)
  } else {
    $acc = ('{0}%（{1}/{2}，缺数{3}）' -f [Math]::Round($r.accuracy.rate * 100, 1), $r.accuracy.satisfied, $r.accuracy.answered, $r.accuracy.cannotAnswer)
  }
  $md += "| $($r.runId) | $($r.axis):$($r.variant) | $($r.candidateCount) | $($r.hitRuleCount) | $($r.excludedCount) | $($r.pendingCheckCount) | $audit | $steps | $tokens | $digest | $acc |"
}
$mdPath = Join-Path $OutDir 'ablation-table.md'
($md -join "`n") + "`n" | Set-Content -Path $mdPath -Encoding UTF8
Write-Host ''
$md | ForEach-Object { Write-Host $_ }
Write-Host ''
Write-Host "表已落盘: $mdPath"
