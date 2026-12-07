# 消融矩阵跑批（吸收清单 P0-2 评测 lift）：
# 同一数据集跑 基线 / 无规则 / 无模板 / 无特征 四变体 → `runs ablation` 出可复算对照表。
# 命中规则准确率（人工金标）/ 叙述 token / 步数不在 RunRecord 数据面——评测侧外补，
# 表内留「待人工金标 / 待补」占位（未核验数字如实标注，不虚构）。
#
# 用法:
#   scripts\ablation-matrix.ps1 -VersionDir packages\aml\1.0.0 -Scenario SCN-AML-FIND-CLUES -Data examples\aml-run.json [-Root <workspaceDir>] [-OutDir <dir>]
param(
  [Parameter(Mandatory = $true)][string]$VersionDir,
  [Parameter(Mandatory = $true)][string]$Scenario,
  [Parameter(Mandatory = $true)][string]$Data,
  [string]$Root = '',
  [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'
# node 输出恒 UTF-8；PS 5.1 管道/读文件默认 ANSI 会把中文 JSON 解析坏——显式对齐 UTF-8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$repo = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $repo 'core\dist\cli.js'
if (-not (Test-Path $cli)) { throw "core 未构建：先 cd core && pnpm run build（缺 $cli）" }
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
  $argList = @('run', $VersionDir, $Scenario, '--data', $Data, '--out', $outFile) + $v.Ab
  if ($Root -ne '') { $argList += @('--root', $Root) }
  & node $cli @argList
  # 审计未过 exit 3 是合法消融结果（如无规则零命中）；其余非零 = 用法/运行错误，终止
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3) { throw "run $($v.Name) 失败（exit $LASTEXITCODE）" }
  $result = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($outFile, [System.Text.Encoding]::UTF8))
  if (-not $result.runId) { throw "run $($v.Name) 未产出 runId（run record 未落盘？加 -Root 指定工作区）" }
  $runIds += $result.runId
  Write-Host ("{0,-12} runId={1}" -f $v.Name, $result.runId)
}

# 可复算对照表（buildAblationTable 纯投影：按传入顺序，首行基线）
$abArgs = @('runs', 'ablation') + $runIds
if ($Root -ne '') { $abArgs += @('--root', $Root) }
$rows = (ConvertFrom-Json -InputObject (node $cli @abArgs | Out-String)).table

$md = @()
$md += '| runId | 变体 | 候选 | 命中规则 | 排除 | 待核实 | 审计 | 命中规则准确率（人工金标） | 叙述 token | 步数 |'
$md += '|---|---|---|---|---|---|---|---|---|---|'
foreach ($r in $rows) {
  $audit = if ($r.auditPassed) { '过' } else { '未过' }
  $md += "| $($r.runId) | $($r.axis):$($r.variant) | $($r.candidateCount) | $($r.hitRuleCount) | $($r.excludedCount) | $($r.pendingCheckCount) | $audit | 待人工金标 | 待补 | 待补 |"
}
$mdPath = Join-Path $OutDir 'ablation-table.md'
($md -join "`n") + "`n" | Set-Content -Path $mdPath -Encoding UTF8
Write-Host ''
$md | ForEach-Object { Write-Host $_ }
Write-Host ''
Write-Host "表已落盘: $mdPath"
