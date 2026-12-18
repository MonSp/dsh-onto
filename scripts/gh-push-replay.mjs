/**
 * 经 GitHub REST git data API 重放本地提交到远端分支（github.com git 端点不可达时的推送通道）。
 * 内容寻址：blob/tree/commit 按原文重建，SHA 与本地一致（作者/时间/消息逐字保留）。
 *
 * 用法：node scripts/gh-push-replay.mjs <branch> [baseSha]
 *   baseSha 缺省 = 本地 origin/master（fetch 受阻时是最后已知远端尖）。
 */
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const REPO = 'MonSp/dsh-onto'
const BRANCH = process.argv[2]
if (BRANCH === undefined) {
  console.error('usage: node scripts/gh-push-replay.mjs <branch> [baseSha]')
  process.exit(2)
}
const BASE = process.argv[3] ?? execSync('git rev-parse origin/master', { encoding: 'utf8' }).trim()

const TOKEN = execSync('gh auth token', { encoding: 'utf8' }).trim()

async function api(method, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'dsh-onto-push-replay',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`)
  }
  return text === '' ? {} : JSON.parse(text)
}

const git = (cmd) => execSync(`git ${cmd}`, { encoding: 'utf8' }).trim()

const commits = git(`rev-list --reverse ${BASE}..HEAD`).split('\n').filter(Boolean)
console.log(`replaying ${commits.length} commits onto ${BRANCH} (base ${BASE.slice(0, 10)})`)

let parent = BASE
let lastSha = null
for (const sha of commits) {
  const meta = git(`log -1 --format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B ${sha}`).split('\0')
  const [an, ae, aI, cn, ce, cI] = meta
  const message = meta.slice(6).join('\0').replace(/\0$/, '')
  const localTree = git(`log -1 --format=%T ${sha}`)

  const changes = git(`diff-tree --no-commit-id --name-status --no-renames -r ${sha}`).split('\n').filter(Boolean)
  const entries = []
  for (const line of changes) {
    const [status, path] = line.split('\t')
    if (status === 'D') {
      entries.push({ path, mode: '100644', type: 'blob', sha: null })
      continue
    }
    const mode = git(`ls-tree ${sha} -- ${path}`).split(' ')[0] || '100644'
    const content = execSync(`git show ${sha}:${path}`, { encoding: 'buffer' })
    const blob = await api('POST', `/repos/${REPO}/git/blobs`, {
      content: content.toString('base64'),
      encoding: 'base64',
    })
    entries.push({ path, mode, type: 'blob', sha: blob.sha })
  }
  const tree = await api('POST', `/repos/${REPO}/git/trees`, { base_tree: parent, tree: entries })
  const treeMatch = tree.sha === localTree ? '✓' : `✗ local=${localTree}`
  console.log(`tree ${tree.sha.slice(0, 10)} ${treeMatch} (${entries.length} entries)`)

  const commit = await api('POST', `/repos/${REPO}/git/commits`, {
    message,
    tree: tree.sha,
    parents: [parent],
    author: { name: an, email: ae, date: aI },
    committer: { name: cn, email: ce, date: cI },
  })
  const shaMatch = commit.sha === sha ? '✓ same sha' : `✗ new=${commit.sha.slice(0, 10)} local=${sha.slice(0, 10)}`
  console.log(`commit ${commit.sha.slice(0, 10)} ${shaMatch}`)
  parent = commit.sha
  lastSha = commit.sha
}

const ref = await api('POST', `/repos/${REPO}/git/refs`, {
  ref: `refs/heads/${BRANCH}`,
  sha: lastSha,
})
console.log(`ref ${ref.ref} → ${lastSha}`)
console.log('DONE')
