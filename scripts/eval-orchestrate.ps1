# 评测编排报点（断链① 还账）：采集 agent 会话转写的「工具调用数与 LLM 用量」（运行面，
# 深对比 §四·判断1）→ 评测台账报点（runstore steps/token 的采集端生产者）→ 可选金标判定
# （runs judge，缺数非错答；同金标同版本幂等跳过，重跑不灌水 accuracy）→ 消融表出真数
# （runs ablation：accuracy/steps/token）。口径：「lift 是诊断证据，不翻转门禁」——
# 表只出对照，不设阈值放行。
#
# 用法:
#   scripts\eval-orchestrate.ps1 -Root <workspaceDir> (-Session <id> | -Latest) [-JudgeGolden <goldenId>] [-By <actor>] [-OutDir <dir>] [-SessionsRoot <dir>]
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$Session = '',
  [switch]$Latest,
  [string]$JudgeGolden = '',
  [string]$By = 'eval-orchestrate',
  [string]$OutDir = '',
  [string]$SessionsRoot = ''
)
$ErrorActionPreference = 'Stop'
# node 输出恒 UTF-8；PS 5.1 管道默认 ANSI 会把中文 JSON 解析坏——显式对齐 UTF-8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$repo = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $repo 'core\dist\cli.js'
$collect = Join-Path $repo 'runtime\dist\eval-collect.js'
if (-not (Test-Path $cli)) { throw "core 未构建：先 cd core && pnpm run build（缺 $cli）" }
if (-not (Test-Path $collect)) { throw "runtime 未构建：先 cd runtime && pnpm run build（缺 $collect）" }
$Root = (Resolve-Path $Root).Path
if ($OutDir -eq '') { $OutDir = Join-Path (Get-Location) ('eval-out-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# 1. 采集报点（steps/token 采集端生产者）：会话转写 → reportEvalMetrics 台账（重复报点去重）
$srcArgs = @('--report', '--root', $Root)
if ($SessionsRoot -ne '') { $srcArgs += @('--sessions-root', $SessionsRoot) }
if ($Session -ne '') {
  $srcArgs += @('--session', $Session)
} elseif ($Latest) {
  $srcArgs += '--latest'
} else {
  throw '须给 -Session <sessionId> 或 -Latest'
}
$collectJson = (node $collect @srcArgs | Out-String)
$collectCode = $LASTEXITCODE
if ($collectCode -eq 2) { throw "eval-collect 用法错误：`n$collectJson" }
try {
  $payload = ConvertFrom-Json -InputObject $collectJson
} catch {
  # 受控拒绝（如「拒绝（NOT_FOUND）：…」）非 JSON 输出——如实报退出码与原文，
  # 不让 ConvertFrom-Json 的解析错误盖过真因
  throw "eval-collect 失败（exit $collectCode）：$($collectJson.Trim())"
}
if ($collectCode -ne 0 -and @($payload.failed).Count -eq 0) {
  throw "eval-collect 失败（exit $collectCode）：$($collectJson.Trim())"
}
if (($payload.PSObject.Properties.Name -contains 'diagnostics') -and @($payload.diagnostics).Count -gt 0) {
  Write-Warning ('采集诊断：' + (@($payload.diagnostics) -join '；'))
}
$failed = @($payload.failed)
if ($failed.Count -gt 0) {
  # 悬空 runId（转写提及但无运行记录）拒收不进台账，如实上墙
  Write-Warning ('悬空 runId 拒收（不进台账）：' + (($failed | ForEach-Object { $_.runId }) -join ', '))
  if (@($payload.reported).Count -eq 0 -and @($payload.skipped).Count -eq 0) {
    throw '全部报点悬空，无可用 run'
  }
}
$runIds = @($payload.reported) + @($payload.skipped)
if ($runIds.Count -eq 0) {
  throw "会话 $($payload.sessionId) 没有产 run 的工具调用（无可编表的 runId）"
}
Write-Host ('会话 {0}：产 run 报点 {1} 个（新报 {2} / 已报去重 {3}）' -f $payload.sessionId, $runIds.Count, @($payload.reported).Count, @($payload.skipped).Count)

# 2. 可选金标判定（缺数非错答；同金标同版本幂等跳过，--force 可在 CLI 侧重判）
if ($JudgeGolden -ne '') {
  foreach ($runId in $runIds) {
    & node $cli @('runs', 'judge', $runId, $JudgeGolden, '--by', $By, '--root', $Root)
    if ($LASTEXITCODE -ne 0) { throw "runs judge $runId 失败（exit $LASTEXITCODE）" }
  }
}

# 3. 消融表出真数（accuracy/steps/token；无判定如实「未判定」，缺数不进分母）
$abArgs = @('runs', 'ablation') + $runIds + @('--root', $Root)
$rows = (ConvertFrom-Json -InputObject (node $cli @abArgs | Out-String)).table

$md = @()
$md += '| runId | 变体 | 候选 | 命中规则 | 排除 | 待核实 | 审计 | 步数 | token | 评测元数据 digest | 命中规则准确率（金标判定） |'
$md += '|---|---|---|---|---|---|---|---|---|---|---|'
foreach ($r in $rows) {
  $audit = if ($r.auditPassed) { '过' } else { '未过' }
  $steps = if ($null -eq $r.steps) { '—' } else { $r.steps }
  $tokens = if ($null -eq $r.tokens) { '—' } else { $r.tokens }
  $digest = if ($null -eq $r.evalMetaDigest) { '—' } else { $r.evalMetaDigest.Substring(0, [Math]::Min(12, $r.evalMetaDigest.Length)) }
  if ($null -eq $r.accuracy) {
    $acc = '未判定'
  } elseif ($null -eq $r.accuracy.rate) {
    $acc = ('全部缺数（{0}）' -f $r.accuracy.cannotAnswer)
  } else {
    $acc = ('{0}%（{1}/{2}，缺数{3}）' -f [Math]::Round($r.accuracy.rate * 100, 1), $r.accuracy.satisfied, $r.accuracy.answered, $r.accuracy.cannotAnswer)
  }
  $md += "| $($r.runId) | $($r.axis):$($r.variant) | $($r.candidateCount) | $($r.hitRuleCount) | $($r.excludedCount) | $($r.pendingCheckCount) | $audit | $steps | $tokens | $digest | $acc |"
}
$md += ''
$md += 'lift 是诊断证据，不翻转门禁（Auto Ontology BENCHMARK 纪律）：本表只出对照，不设阈值放行。'
$mdPath = Join-Path $OutDir 'eval-orchestrate-table.md'
($md -join "`n") + "`n" | Set-Content -Path $mdPath -Encoding UTF8
$collectJson | Set-Content -Path (Join-Path $OutDir 'eval-collect.json') -Encoding UTF8
Write-Host ''
$md | ForEach-Object { Write-Host $_ }
Write-Host ''
Write-Host "表已落盘: $mdPath"
