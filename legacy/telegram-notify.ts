import type { InputRichMessageMedia } from '@mtcute/node'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { BotKeyboard, html, InputMedia, MemoryStorage, TelegramClient } from '@mtcute/node'

type Abi = 'arm64-v8a' | 'armeabi-v7a'
type Variant = 'full' | 'pluginless'
type PostMode = 'arch' | 'main'
type JobStatus = 'success' | 'failed' | 'cancelled' | 'skipped' | 'unknown'

interface ApkInfo {
  path: string
  fileName: string
  abi: Abi
  variant: Variant
  sizeBytes: number
  sizeMb: string
  sha256: string
}

interface PostedVariantRecord {
  fileName: string
  variant: Variant
  sizeMb: string
  url: string
}

interface PostedArchRecord {
  abi: Abi
  url: string
  variants: PostedVariantRecord[]
}

interface CommitEntry {
  hash: string
  subject: string
}

interface CommitList {
  entries: CommitEntry[]
  total: number
}

interface CommitBreakdown {
  upstream: CommitList
  fork: CommitList
}

interface RunContext {
  repo: string
  repoUrl: string
  sha: string
  shortSha: string
  commitUrl: string
  runId: string
  runNumber: string
  runUrl: string
  isRelease: boolean
  releasePublished: boolean
  releaseTag: string
  releaseUrl: string
  upstreamBase: string
  statusLine: string
  targetAbi: string
}

const ABI_BITS: Record<Abi, string> = {
  'arm64-v8a': '64-bit',
  'armeabi-v7a': '32-bit',
}

const POST_ORDER_ABIS: Abi[] = ['armeabi-v7a', 'arm64-v8a']
const SUMMARY_ORDER_ABIS: Abi[] = ['arm64-v8a', 'armeabi-v7a']
const STATUS_MARKS: Record<JobStatus, string> = {
  success: '✅',
  failed: '❌',
  cancelled: '⏹',
  skipped: '⏭',
  unknown: '❔',
}

function parseChatId(raw: string): number | string {
  return /^-?\d+$/.test(raw) ? Number(raw) : raw
}

function detectAbi(fileName: string): Abi {
  return fileName.includes('arm64-v8a') ? 'arm64-v8a' : 'armeabi-v7a'
}

function detectVariant(fileName: string): Variant {
  return fileName.includes('-pluginless-') ? 'pluginless' : 'full'
}

function variantLabel(variant: Variant): string {
  return variant === 'full' ? 'Full (Plugins)' : 'Pluginless'
}

function git(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

function isValidCommit(sha: string): boolean {
  return /^[0-9a-f]{40}$/i.test(sha) && !/^0+$/.test(sha) && git(['cat-file', '-e', `${sha}^{commit}`]) !== null
}

function isAncestor(ancestor: string, descendant: string): boolean {
  return git(['merge-base', '--is-ancestor', ancestor, descendant]) !== null
}

function isApkSigned(apkPath: string): boolean {
  try {
    const list = execFileSync('unzip', ['-l', apkPath, 'META-INF/*'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return /META-INF\/.*\.(?:RSA|DSA|EC)/i.test(list)
  } catch {
    return false
  }
}

async function computeSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

async function findApks(searchDirs: string[]): Promise<ApkInfo[]> {
  for (const dir of searchDirs) {
    const stat = await fs.stat(dir).catch(() => null)
    if (!stat?.isDirectory()) continue

    const entries = await fs.readdir(dir, { recursive: true })
    const candidates = entries
      .filter(f => f.endsWith('.apk') && !f.includes('unsigned'))
      .map(f => join(dir, f))
      .filter(isApkSigned)

    if (candidates.length === 0) continue

    const infos = await Promise.all(
      candidates.map(async (apkPath): Promise<ApkInfo> => {
        const fileName = basename(apkPath)
        const st = await fs.stat(apkPath)
        return {
          path: apkPath,
          fileName,
          abi: detectAbi(fileName),
          variant: detectVariant(fileName),
          sizeBytes: st.size,
          sizeMb: (st.size / 1048576).toFixed(1),
          sha256: await computeSha256(apkPath),
        }
      }),
    )

    return infos.sort((a, b) => {
      if (a.abi !== b.abi) return a.abi === 'armeabi-v7a' ? -1 : 1
      if (a.variant !== b.variant) return a.variant === 'full' ? -1 : 1
      return a.fileName.localeCompare(b.fileName)
    })
  }
  return []
}

async function loadPostedMetaDir(metaDir: string): Promise<PostedArchRecord[]> {
  const results: PostedArchRecord[] = []
  const stat = await fs.stat(metaDir).catch(() => null)
  if (!stat?.isDirectory()) return results

  const entries = (await fs.readdir(metaDir, { recursive: true }))
    .filter(f => f.endsWith('.json'))
    .sort()

  for (const rel of entries) {
    try {
      const parsed = JSON.parse(await fs.readFile(join(metaDir, rel), 'utf8')) as PostedArchRecord
      if (parsed && (parsed.abi === 'arm64-v8a' || parsed.abi === 'armeabi-v7a')) {
        results.push(parsed)
      }
    } catch {
      // ignore invalid metadata
    }
  }
  return results.sort((a, b) => SUMMARY_ORDER_ABIS.indexOf(a.abi) - SUMMARY_ORDER_ABIS.indexOf(b.abi))
}

async function fetchGitHubJson<T>(path: string, ghToken: string): Promise<T | null> {
  if (!ghToken) return null
  try {
    const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com'
    const res = await fetch(`${apiBase}${path}`, {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'inu-legacy-notify',
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    return await res.json() as T
  } catch {
    return null
  }
}

function mapConclusion(raw: string | null | undefined): JobStatus {
  switch (raw) {
    case 'success':
      return 'success'
    case 'failure':
    case 'timed_out':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'skipped':
      return 'skipped'
    default:
      return 'unknown'
  }
}

async function resolveStatusLine(
  repo: string,
  runId: string,
  ghToken: string,
  targetAbi: string,
  isRelease: boolean,
  releaseResult: string,
): Promise<string> {
  interface GhJob { name: string, conclusion: string | null, status: string }
  const data = await fetchGitHubJson<{ jobs: GhJob[] }>(
    `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    ghToken,
  )
  const jobMap = new Map<string, JobStatus>()
  for (const job of data?.jobs ?? []) {
    const stripped = job.name.replace(/^.* \/ /, '')
    jobMap.set(stripped, mapConclusion(job.conclusion ?? job.status))
  }

  const parts: string[] = []
  let problem = false
  const checkVariant = (label: string, jobName: string) => {
    const st = jobMap.get(jobName) ?? 'unknown'
    if (st !== 'success') problem = true
    parts.push(`${STATUS_MARKS[st]} ${label}: ${st}`)
  }

  if (targetAbi === 'all' || targetAbi === 'armeabi-v7a') {
    checkVariant('32b-Plugin', 'build (full, armeabi-v7a)')
    checkVariant('32b-Pluginless', 'build (pluginless, armeabi-v7a)')
  }
  if (targetAbi === 'all' || targetAbi === 'arm64-v8a') {
    checkVariant('64b-Plugin', 'build (full, arm64-v8a)')
    checkVariant('64b-Pluginless', 'build (pluginless, arm64-v8a)')
  }

  if (isRelease) {
    const relStatus = mapConclusion(releaseResult)
    if (relStatus !== 'success') problem = true
    parts.push(`${STATUS_MARKS[relStatus]} Release: ${relStatus === 'skipped' ? 'not run' : relStatus}`)
  }

  return problem ? parts.join(' • ') : ''
}

async function resolveUpstreamInfo(
  headSha: string,
  ghToken: string,
): Promise<{ tag: string, headSha: string }> {
  interface GhRelease { tag_name: string }
  const upstreamHeadSha = (() => {
    try {
      execFileSync('git', ['fetch', '--no-tags', '--quiet', 'https://github.com/teidesu/inugram.git', 'main'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 15000,
      })
      const fetched = git(['rev-parse', '-q', '--verify', 'FETCH_HEAD^{commit}']) ?? ''
      return fetched ? (git(['merge-base', fetched, headSha]) ?? '') : ''
    } catch {
      return ''
    }
  })()

  const changelogFiles = (git(['ls-tree', '--name-only', headSha, 'changelogs/']) ?? '')
    .split('\n')
    .map(f => Number(f.replace(/^changelogs\/(\d+)\.md$/, '$1')))
    .filter(n => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a)
  const maxBuild = changelogFiles[0]

  const releases = await fetchGitHubJson<GhRelease[]>('/repos/teidesu/inugram/releases?per_page=10', ghToken)
  const matchedTag = maxBuild ? releases?.find(r => r.tag_name.endsWith(`-${maxBuild}`))?.tag_name : undefined
  const releaseTag = matchedTag ?? releases?.[0]?.tag_name ?? ''
  return { tag: releaseTag || (maxBuild ? `Inugram #${maxBuild}` : ''), headSha: upstreamHeadSha }
}

async function resolveAnchorAndOldBase(
  repo: string,
  sha: string,
  runId: string,
  ghToken: string,
  isRelease: boolean,
  releaseTag: string,
): Promise<{ anchor: string, oldBase: string }> {
  const explicitBase = process.env.BASE_SHA || ''
  const validBase = isValidCommit(explicitBase) ? explicitBase : ''
  const fallbackRaw = process.env.FALLBACK_BASE_SHA || ''
  const fallback = isValidCommit(fallbackRaw) ? fallbackRaw : ''

  interface GhRun { id: number, conclusion: string | null, head_sha: string }
  const branch = process.env.GITHUB_REF_NAME || 'main'
  const runsData = await fetchGitHubJson<{ workflow_runs: GhRun[] }>(
    `/repos/${repo}/actions/workflows/legacy.yml/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=30`,
    ghToken,
  )
  const lastGreen = runsData?.workflow_runs
    ?.find(r => String(r.id) !== runId && r.conclusion === 'success' && r.head_sha !== sha && isValidCommit(r.head_sha) && isAncestor(r.head_sha, sha))
    ?.head_sha ?? ''

  const candidateOld = validBase || fallback
  if (candidateOld) {
    const anchor = isAncestor(candidateOld, sha) ? candidateOld : (git(['merge-base', candidateOld, sha]) ?? '')
    if (anchor) {
      const effectiveAnchor = lastGreen && isAncestor(lastGreen, anchor) ? lastGreen : anchor
      return { anchor: effectiveAnchor, oldBase: candidateOld }
    }
  }

  if (isRelease) {
    interface GhRelease { tag_name: string }
    const releases = await fetchGitHubJson<GhRelease[]>(`/repos/${repo}/releases?per_page=5`, ghToken)
    const prevTag = releases?.find(r => r.tag_name !== releaseTag)?.tag_name
    const prevSha = prevTag ? (git(['rev-parse', '-q', '--verify', `refs/tags/${prevTag}^{commit}`]) ?? '') : ''
    if (prevSha) {
      const anchor = isAncestor(prevSha, sha) ? prevSha : (git(['merge-base', prevSha, sha]) ?? '')
      if (anchor) return { anchor, oldBase: prevSha }
    }
  }

  return { anchor: lastGreen, oldBase: lastGreen }
}

function readCommitRange(
  range: string,
  excludeSubjects: Set<string>,
  rebasedFullShas: Set<string>,
  maxCommits = 25,
  maxSubject = 80,
): CommitList {
  const raw = git(['log', '--no-merges', '--format=%H%x09%h%x09%s', range]) ?? ''
  if (!raw) return { entries: [], total: 0 }

  const filtered = raw.split('\n').filter(Boolean).map((line) => {
    const [fullHash, shortHash, ...rest] = line.split('\t')
    return { fullHash, shortHash, subject: rest.join('\t') }
  }).filter(c => !rebasedFullShas.has(c.fullHash) && !excludeSubjects.has(c.subject.trim()))

  const entries = filtered.slice(0, maxCommits).map((c) => {
    const subject = c.subject.length > maxSubject ? `${c.subject.slice(0, maxSubject - 1)}…` : c.subject
    return { hash: c.shortHash, subject }
  })
  return { entries, total: filtered.length }
}

function getCommitBreakdown(
  anchor: string,
  oldBase: string,
  upstreamHeadSha: string,
  headSha: string,
): CommitBreakdown {
  if (!anchor || !isValidCommit(anchor)) {
    const fallbackRaw = git(['log', '-n', '1', '--abbrev=8', '--format=%h%x09%s', headSha]) ?? `${headSha.slice(0, 8)}\tcommit ${headSha.slice(0, 8)}`
    const [hash, ...rest] = fallbackRaw.split('\t')
    return {
      upstream: { entries: [], total: 0 },
      fork: { entries: [{ hash, subject: rest.join('\t') }], total: 1 },
    }
  }

  const rebasedFullShas = new Set<string>()
  const excludeSubjects = new Set<string>()
  const forkBase = upstreamHeadSha && isValidCommit(upstreamHeadSha) && isAncestor(anchor, upstreamHeadSha)
    ? upstreamHeadSha
    : anchor
  if (oldBase && isValidCommit(oldBase) && !isAncestor(oldBase, headSha)) {
    const cherryArgs = forkBase !== anchor ? ['cherry', oldBase, headSha, forkBase] : ['cherry', oldBase, headSha]
    const cherry = git(cherryArgs) ?? ''
    for (const line of cherry.split('\n')) {
      if (line.startsWith('- ')) rebasedFullShas.add(line.slice(2).trim())
    }
    const prevSubjects = git(['log', '--no-merges', '--format=%s', `${anchor}..${oldBase}`]) ?? ''
    for (const s of prevSubjects.split('\n')) {
      if (s.trim()) excludeSubjects.add(s.trim())
    }
  }

  return {
    upstream: forkBase !== anchor ? readCommitRange(`${anchor}..${forkBase}`, new Set(), new Set()) : { entries: [], total: 0 },
    fork: readCommitRange(`${forkBase}..${headSha}`, excludeSubjects, rebasedFullShas),
  }
}

async function resolveChannelBaseUrl(tg: TelegramClient | null, rawChatId: string, botToken?: string): Promise<string> {
  if (rawChatId.startsWith('@')) return `https://t.me/${rawChatId.slice(1)}`
  if (tg) {
    try {
      const chat = await tg.getChat(parseChatId(rawChatId))
      if (chat.username) return `https://t.me/${chat.username}`
    } catch {
      // private channel or uncached
    }
  } else if (botToken) {
    try {
      const apiBase = process.env.TELEGRAM_API_URL || 'https://api.telegram.org'
      const res = await fetch(`${apiBase}/bot${botToken}/getChat?chat_id=${encodeURIComponent(rawChatId)}`, {
        signal: AbortSignal.timeout(10000),
      })
      const json = await res.json() as { ok?: boolean, result?: { username?: string } }
      if (json.ok && json.result?.username) return `https://t.me/${json.result.username}`
    } catch {
      // ignore
    }
  }
  return rawChatId.startsWith('-100') ? `https://t.me/c/${rawChatId.slice(4)}` : ''
}

function buildMessageUrl(baseUrl: string, msgId: number): string {
  return baseUrl ? `${baseUrl}/${msgId}` : ''
}

function buildKeyboardRows(ctx: RunContext): Array<Array<{ text: string, url: string }>> {
  return ctx.releasePublished
    ? [
        [{ text: 'Release page', url: ctx.releaseUrl }, { text: 'Workflow Run', url: ctx.runUrl }],
        [{ text: 'Commit', url: ctx.commitUrl }, { text: 'Repository', url: ctx.repoUrl }],
      ]
    : [
        [{ text: 'Workflow Run', url: ctx.runUrl }, { text: 'Commit', url: ctx.commitUrl }],
        [{ text: 'Repository', url: ctx.repoUrl }],
      ]
}

function toMtcuteKeyboard(rows: Array<Array<{ text: string, url: string }>>) {
  return BotKeyboard.inline(rows.map(row => row.map(b => BotKeyboard.url(b.text, b.url))))
}

function variantEmoji(variant: ApkInfo['variant']): string {
  return variant === 'full' ? '⚡' : '🪶'
}

function formatArchPost(abi: Abi, apks: ApkInfo[], ctx: RunContext) {
  const runText = ctx.runNumber ? `#${ctx.runNumber}` : 'Workflow Run'
  const mdMeta = [`🧬 **Commit:** [${ctx.shortSha}](${ctx.commitUrl})`, `⚙️ **CI Run:** [${runText}](${ctx.runUrl})`]
  const htmlMeta = [`🧬 <b>Commit:</b> <a href="${ctx.commitUrl}">${ctx.shortSha}</a>`, `⚙️ <b>CI Run:</b> <a href="${ctx.runUrl}">${html.escape(runText)}</a>`]
  if (ctx.upstreamBase) {
    mdMeta.push(`🧩 **Inugram Base:** \`${ctx.upstreamBase}\``)
    htmlMeta.push(`🧩 <b>Inugram Base:</b> <code>${html.escape(ctx.upstreamBase)}</code>`)
  }

  const attachments: Record<string, InputRichMessageMedia> = {}
  const docLines: string[] = []
  for (let i = 0; i < apks.length; i++) {
    const apk = apks[i]
    const id = `apk${i}`
    // @ts-expect-error mtcute omits document from rich-media type
    attachments[id] = InputMedia.document(`file:${resolve(apk.path)}`, {
      fileName: apk.fileName,
      fileMime: 'application/vnd.android.package-archive',
    })
    docLines.push(`![](tg://document?id=${id} "SHA-256: ${apk.sha256}")`)
  }

  const mdReleaseTag = ctx.releaseTag
    ? (ctx.releasePublished ? ` [${ctx.releaseTag}](${ctx.releaseUrl})` : ` ${ctx.releaseTag}`)
    : ''
  const htmlReleaseTag = ctx.releaseTag
    ? (ctx.releasePublished ? ` <a href="${ctx.releaseUrl}">${html.escape(ctx.releaseTag)}</a>` : ` ${html.escape(ctx.releaseTag)}`)
    : ''
  const mdHeadline = ctx.isRelease
    ? `🚀 #Release${mdReleaseTag} • ${abi}`
    : `🛠️ #CI [${ctx.shortSha}](${ctx.commitUrl}) • ${abi}`
  const htmlHeadline = ctx.isRelease
    ? `🚀 <b>#Release</b>${htmlReleaseTag} • <code>${abi}</code>`
    : `🛠️ <b>#CI</b> <a href="${ctx.commitUrl}">${ctx.shortSha}</a> • <code>${abi}</code>`
  const mdMetaFinal = ctx.isRelease ? mdMeta : mdMeta.slice(1)
  const htmlMetaFinal = ctx.isRelease ? htmlMeta : htmlMeta.slice(1)

  return {
    markdown: [mdHeadline, ctx.statusLine, mdMetaFinal.join(' • '), ...docLines].filter(Boolean).join('\n\n'),
    html: [htmlHeadline, ctx.statusLine ? html.escape(ctx.statusLine) : '', htmlMetaFinal.join(' • ')].filter(Boolean).join('\n\n'),
    attachments,
  }
}

function formatCommitSection(
  title: string,
  list: CommitList,
  repoUrl: string,
): { md: string, html: string } {
  const mdLines = list.entries.map(c => `- [${c.hash}](${repoUrl}/commit/${c.hash}) • ${c.subject}`)
  const htmlLines = list.entries.map(c => `• <a href="${repoUrl}/commit/${c.hash}">${c.hash}</a> — ${html.escape(c.subject)}`)
  if (list.total > list.entries.length) {
    const more = list.total - list.entries.length
    mdLines.push(`- … and ${more} more`)
    htmlLines.push(`• … and ${more} more`)
  }
  return {
    md: `<details><summary>${title} (${list.total})</summary>\n\n${mdLines.join('\n')}\n</details>`,
    html: `<b>${title} (${list.total})</b>\n<blockquote expandable>${htmlLines.join('\n')}</blockquote>`,
  }
}

function formatMainPost(ctx: RunContext, postedArches: PostedArchRecord[], commits: CommitBreakdown) {
  const ordered = [...postedArches].sort((a, b) => SUMMARY_ORDER_ABIS.indexOf(a.abi) - SUMMARY_ORDER_ABIS.indexOf(b.abi))
  const runText = ctx.runNumber ? `#${ctx.runNumber}` : 'Workflow Run'
  const archNames = ordered.length > 0
    ? ordered.map(a => a.abi).join(', ')
    : (ctx.targetAbi === 'all' ? 'arm64-v8a, armeabi-v7a' : ctx.targetAbi)

  const mdMeta = [`⚙️ **CI Run:** [${runText}](${ctx.runUrl})`]
  const htmlMeta = [`⚙️ <b>CI Run:</b> <a href="${ctx.runUrl}">${html.escape(runText)}</a>`]
  if (ctx.isRelease) {
    mdMeta.unshift(`🧬 **Commit:** [${ctx.shortSha}](${ctx.commitUrl})`)
    htmlMeta.unshift(`🧬 <b>Commit:</b> <a href="${ctx.commitUrl}">${ctx.shortSha}</a>`)
  }
  if (ctx.upstreamBase) {
    mdMeta.push(`🧩 **Inugram Base:** \`${ctx.upstreamBase}\``)
    htmlMeta.push(`🧩 <b>Inugram Base:</b> <code>${html.escape(ctx.upstreamBase)}</code>`)
  }
  if (ordered.length === 0) {
    mdMeta.push(`🎯 **Targets:** \`${archNames}\``)
    htmlMeta.push(`🎯 <b>Targets:</b> <code>${html.escape(archNames)}</code>`)
  }

  let mdBuilds = ''
  let htmlBuilds = ''
  if (ordered.length > 0) {
    const mdBlocks = ordered.map((a) => {
      const lines = a.variants.map((v) => {
        const label = variantLabel(v.variant)
        const target = v.url || a.url
        return `> • ${variantEmoji(v.variant)} ${target ? `[${label}](${target})` : label} (\`${v.sizeMb} MB\`)`
      })
      return [`> 📱 **${a.abi}** (\`${ABI_BITS[a.abi]}\`)`, ...lines].join('\n')
    })
    const htmlBlocks = ordered.map((a) => {
      const lines = a.variants.map((v) => {
        const label = variantLabel(v.variant)
        const target = v.url || a.url
        return `• ${variantEmoji(v.variant)} ${target ? `<a href="${target}">${label}</a>` : label} (<code>${html.escape(v.sizeMb)} MB</code>)`
      })
      return `📱 <b>${a.abi}</b> (<code>${ABI_BITS[a.abi]}</code>)\n${lines.join('\n')}`
    })
    mdBuilds = `📦 **Builds**\n\n${mdBlocks.join('\n>\n')}`
    htmlBuilds = `📦 <b>Builds</b>\n<blockquote>${htmlBlocks.join('\n\n')}</blockquote>`
  }

  const sections: Array<{ md: string, html: string }> = []
  if (commits.upstream.total > 0) {
    sections.push(formatCommitSection('🔄 Synced from upstream', commits.upstream, ctx.repoUrl))
  }
  if (commits.fork.total > 0) {
    const label = commits.upstream.total > 0 ? '✨ Fork changes' : '📝 Commits'
    sections.push(formatCommitSection(label, commits.fork, ctx.repoUrl))
  }

  const mdHeadline = ctx.isRelease
    ? (ctx.releasePublished ? `🚀 #Release [${ctx.releaseTag}](${ctx.releaseUrl})` : `🚀 #Release${ctx.releaseTag ? ` ${ctx.releaseTag}` : ''}`)
    : `🛠️ #CI [${ctx.shortSha}](${ctx.commitUrl})`
  const htmlHeadline = ctx.isRelease
    ? (ctx.releasePublished ? `🚀 <b>#Release</b> <a href="${ctx.releaseUrl}">${html.escape(ctx.releaseTag)}</a>` : `🚀 <b>#Release${ctx.releaseTag ? ` ${html.escape(ctx.releaseTag)}` : ''}</b>`)
    : `🛠️ <b>#CI</b> <a href="${ctx.commitUrl}">${ctx.shortSha}</a>`

  return {
    markdown: [
      mdHeadline,
      ctx.statusLine ? `📢 **Status**\n\n${ctx.statusLine}` : '',
      mdMeta.join(' • '),
      mdBuilds,
      ...sections.map(s => s.md),
    ].filter(Boolean).join('\n\n'),
    html: [
      htmlHeadline,
      ctx.statusLine ? `📢 <b>Status</b>\n${html.escape(ctx.statusLine)}` : '',
      htmlMeta.join(' • '),
      htmlBuilds,
      ...sections.map(s => s.html),
    ].filter(Boolean).join('\n\n'),
  }
}

async function botApiRequest(botToken: string, method: string, body: Record<string, unknown> | FormData) {
  const apiBase = process.env.TELEGRAM_API_URL || 'https://api.telegram.org'
  const isForm = body instanceof FormData
  const res = await fetch(`${apiBase}/bot${botToken}/${method}`, {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(isForm ? 300000 : 30000),
  })
  return await res.json() as { ok?: boolean, description?: string, result?: { message_id?: number } }
}

async function sendArchBotApiFallback(
  botToken: string,
  chatId: string,
  buildsBaseUrl: string,
  abi: Abi,
  apks: ApkInfo[],
  ctx: RunContext,
  keyboardRows: Array<Array<{ text: string, url: string }>>,
): Promise<PostedArchRecord> {
  const formatted = formatArchPost(abi, apks, ctx)
  const msgResp = await botApiRequest(botToken, 'sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    text: formatted.html,
    reply_markup: { inline_keyboard: keyboardRows },
  })
  if (!msgResp.ok || !msgResp.result?.message_id) {
    throw new Error(`Bot API refused ${abi} post: ${msgResp.description ?? 'unknown error'}`)
  }

  const msgId = msgResp.result.message_id
  const archUrl = buildMessageUrl(buildsBaseUrl, msgId)
  const variants: PostedVariantRecord[] = []

  for (const apk of apks) {
    const form = new FormData()
    form.set('chat_id', chatId)
    form.set('reply_to_message_id', String(msgId))
    form.set('caption', `SHA-256: <code>${apk.sha256}</code>`)
    form.set('parse_mode', 'HTML')
    const bytes = await fs.readFile(apk.path)
    form.set('document', new Blob([bytes], { type: 'application/vnd.android.package-archive' }), apk.fileName)

    const docResp = await botApiRequest(botToken, 'sendDocument', form).catch(() => null)
    let variantUrl = archUrl
    if (docResp?.ok && docResp.result?.message_id) {
      variantUrl = buildMessageUrl(buildsBaseUrl, docResp.result.message_id) || archUrl
    } else if (ctx.releasePublished) {
      await botApiRequest(botToken, 'sendMessage', {
        chat_id: chatId,
        reply_to_message_id: msgId,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        text: `📦 <b>${html.escape(apk.fileName)}</b> (${apk.sizeMb} MB)\n⚠️ <i>Too large for the Bot API</i>\n📥 <a href="${ctx.repoUrl}/releases/download/${ctx.releaseTag}/${apk.fileName}">Direct download</a>`,
      }).catch(() => null)
    }
    variants.push({ fileName: apk.fileName, variant: apk.variant, sizeMb: apk.sizeMb, url: variantUrl })
  }

  return { abi, url: archUrl, variants }
}

async function writePostedMetaOut(outPath: string, records: PostedArchRecord[]): Promise<void> {
  if (!outPath || records.length === 0) return
  await fs.mkdir(dirname(outPath), { recursive: true })
  const payload = records.length === 1 ? records[0] : records[records.length - 1]
  await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1'
  const postMode: PostMode = (process.env.POST_MODE || 'main').toLowerCase() === 'arch' ? 'arch' : 'main'

  const botToken = process.env.TELEGRAM_BOT_TOKEN
  const rawMainChatId = process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHANNEL || '-1004364828439'
  const rawBuildsChatId = process.env.TELEGRAM_BUILDS_CHAT_ID || '-1005848763124'

  if (!dryRun && !botToken) {
    console.log('TELEGRAM_BOT_TOKEN is not set, skipping Telegram notification')
    return
  }

  const repo = process.env.GITHUB_REPOSITORY || 'ZG089/inu-legacy'
  const sha = process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']) || '0'.repeat(40)
  const runId = process.env.GITHUB_RUN_ID || '0'
  const runNumber = process.env.GITHUB_RUN_NUMBER || ''
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'
  const ghToken = process.env.GH_TOKEN || ''

  const releaseRequested = process.env.RELEASE_REQUESTED === 'true'
  const releaseResult = process.env.RELEASE_RESULT || 'skipped'
  let releaseTag = process.env.RELEASE_TAG || ''
  const isRelease = releaseRequested || Boolean(releaseTag)

  const apkDir = process.env.APK_DIR || 'apks'
  const postedMetaDir = process.env.POSTED_META_DIR || ''
  const postedMetaOut = process.env.POSTED_META_OUT || ''

  const apks = postMode === 'main' ? [] : await findApks([apkDir, 'signed', 'out', join(process.cwd(), 'apks')])
  if (isRelease && !releaseTag && apks.length > 0 && runNumber) {
    const verMatch = apks[0].fileName.match(/^inugram-legacy-([0-9.]+)-/)
    if (verMatch) releaseTag = `v${verMatch[1]}-legacy.${runNumber}`
  }

  const targetAbi = process.env.TARGET_ABI || 'all'
  const statusLine = postMode === 'arch'
    ? ''
    : await resolveStatusLine(repo, runId, ghToken, targetAbi, isRelease, releaseResult)

  const upstreamInfo = await resolveUpstreamInfo(sha, ghToken)

  const ctx: RunContext = {
    repo,
    repoUrl: `${serverUrl}/${repo}`,
    sha,
    shortSha: sha.slice(0, 8),
    commitUrl: `${serverUrl}/${repo}/commit/${sha}`,
    runId,
    runNumber,
    runUrl: `${serverUrl}/${repo}/actions/runs/${runId}`,
    isRelease,
    releasePublished: isRelease && releaseResult === 'success' && Boolean(releaseTag),
    releaseTag,
    releaseUrl: `${serverUrl}/${repo}/releases/tag/${releaseTag}`,
    upstreamBase: upstreamInfo.tag,
    statusLine,
    targetAbi,
  }

  const apksByAbi = new Map<Abi, ApkInfo[]>()
  for (const abi of POST_ORDER_ABIS) {
    const matching = apks.filter(a => a.abi === abi)
    if (matching.length > 0) apksByAbi.set(abi, matching)
  }

  const storedArches = postedMetaDir ? await loadPostedMetaDir(postedMetaDir) : []
  const commits: CommitBreakdown = postMode === 'arch'
    ? { upstream: { entries: [], total: 0 }, fork: { entries: [], total: 0 } }
    : await resolveAnchorAndOldBase(repo, sha, runId, ghToken, isRelease, releaseTag).then(({ anchor, oldBase }) =>
        getCommitBreakdown(anchor, oldBase, upstreamInfo.headSha, sha),
      )
  const keyboardRows = buildKeyboardRows(ctx)

  if (dryRun) {
    const buildsBaseUrl = await resolveChannelBaseUrl(null, rawBuildsChatId)
    const dryArches: PostedArchRecord[] = [...storedArches]
    let fakeMsgId = 101

    if (postMode === 'arch') {
      const demoAbis = apksByAbi.size > 0
        ? [...apksByAbi.entries()]
        : POST_ORDER_ABIS.filter(a => targetAbi === 'all' || targetAbi === a).map((abi): [Abi, ApkInfo[]] => [
            abi,
            [
              { path: '', fileName: `inugram-legacy-demo-${abi}.apk`, abi, variant: 'full', sizeBytes: 48 * 1048576, sizeMb: abi === 'arm64-v8a' ? '48.2' : '44.1', sha256: '0'.repeat(64) },
              { path: '', fileName: `inugram-legacy-demo-pluginless-${abi}.apk`, abi, variant: 'pluginless', sizeBytes: 41 * 1048576, sizeMb: abi === 'arm64-v8a' ? '41.5' : '38.0', sha256: '1'.repeat(64) },
            ],
          ])

      for (const [abi, abiApks] of demoAbis) {
        const postUrl = buildMessageUrl(buildsBaseUrl, fakeMsgId++)
        const { markdown } = formatArchPost(abi, abiApks, ctx)
        console.log(`\n=== [DRY RUN] Builds Channel (${rawBuildsChatId}) [${abi}] ===\n${markdown}`)
        dryArches.push({
          abi,
          url: postUrl,
          variants: abiApks.map(info => ({ fileName: info.fileName, variant: info.variant, sizeMb: info.sizeMb, url: postUrl })),
        })
      }
      await writePostedMetaOut(postedMetaOut, dryArches)
      return
    }

    const mainPost = formatMainPost(ctx, dryArches, commits)
    console.log(`\n=== [DRY RUN] Main Channel (${rawMainChatId}) ===\n${mainPost.markdown}`)
    return
  }

  const mainChatId = parseChatId(rawMainChatId)
  const buildsChatId = parseChatId(rawBuildsChatId)
  const apiId = Number(process.env.TELEGRAM_API_ID) || 2040
  const apiHash = process.env.TELEGRAM_API_HASH || 'b18441a1ff607e10a989891a5462e627'
  const cachedSession = process.env.MTPROTO_SESSION || undefined

  const tg = new TelegramClient({ apiId, apiHash, storage: new MemoryStorage() })
  const actionKb = toMtcuteKeyboard(keyboardRows)
  const postedArches: PostedArchRecord[] = [...storedArches]

  let mtprotoConnected = false
  try {
    if (cachedSession) {
      await tg.importSession(cachedSession, true)
      await tg.connect()
    } else {
      await tg.start({ botToken: botToken! })
    }
    mtprotoConnected = true

    const buildsBaseUrl = await resolveChannelBaseUrl(tg, rawBuildsChatId, botToken)
    if (postMode === 'arch') {
      for (const [abi, abiApks] of apksByAbi) {
        const formatted = formatArchPost(abi, abiApks, ctx)
        let record: PostedArchRecord | null = null
        try {
          const sentMsg = await tg.sendRichMessage(buildsChatId, {
            content: { type: 'markdown', content: formatted.markdown, attachments: formatted.attachments },
            replyMarkup: actionKb,
          })
          const archUrl = buildMessageUrl(buildsBaseUrl, sentMsg.id)
          record = {
            abi,
            url: archUrl,
            variants: abiApks.map(info => ({ fileName: info.fileName, variant: info.variant, sizeMb: info.sizeMb, url: archUrl })),
          }
        } catch (err: unknown) {
          console.warn(`sendRichMessage failed for ${abi}, falling back to sendText + sendMediaGroup:`, err instanceof Error ? err.message : err)
          const sentMsg = await tg.sendText(buildsChatId, html(formatted.html.replaceAll('\n', '<br>')), {
            replyMarkup: actionKb,
            disableWebPreview: true,
          })
          const archUrl = buildMessageUrl(buildsBaseUrl, sentMsg.id)
          const mediaGroup = abiApks.map(apk => InputMedia.document(`file:${resolve(apk.path)}`, {
            fileName: apk.fileName,
            fileMime: 'application/vnd.android.package-archive',
            caption: html(`SHA-256: <code>${apk.sha256}</code>`),
          }))
          const mediaMsgs = await tg.sendMediaGroup(buildsChatId, mediaGroup, { replyTo: sentMsg.id })
          record = {
            abi,
            url: archUrl,
            variants: abiApks.map((info, idx) => ({
              fileName: info.fileName,
              variant: info.variant,
              sizeMb: info.sizeMb,
              url: (mediaMsgs[idx]?.id ? buildMessageUrl(buildsBaseUrl, mediaMsgs[idx].id) : '') || archUrl,
            })),
          }
        }
        postedArches.push(record)
      }

      await writePostedMetaOut(postedMetaOut, postedArches)
      return
    }

    const mainPost = formatMainPost(ctx, postedArches, commits)
    try {
      const sent = await tg.sendRichMessage(mainChatId, {
        content: { type: 'markdown', content: mainPost.markdown },
        replyMarkup: actionKb,
      })
      console.log(`Main channel rich post sent (ID: ${sent.id})`)
    } catch (err: unknown) {
      console.warn('sendRichMessage failed for main channel, falling back to sendText HTML:', err instanceof Error ? err.message : err)
      const sent = await tg.sendText(mainChatId, html(mainPost.html.replaceAll('\n', '<br>')), {
        replyMarkup: actionKb,
        disableWebPreview: true,
      })
      console.log(`Main channel HTML post sent (ID: ${sent.id})`)
    }
  } catch (err: unknown) {
    console.warn('MTProto path failed, falling back to Bot API:', err instanceof Error ? err.message : err)
    const buildsBaseUrl = await resolveChannelBaseUrl(null, rawBuildsChatId, botToken)
    if (postMode === 'arch') {
      for (const [abi, abiApks] of apksByAbi) {
        if (postedArches.some(p => p.abi === abi)) continue
        postedArches.push(await sendArchBotApiFallback(botToken!, rawBuildsChatId, buildsBaseUrl, abi, abiApks, ctx, keyboardRows))
      }
      await writePostedMetaOut(postedMetaOut, postedArches)
      return
    }
    const mainPost = formatMainPost(ctx, postedArches, commits)
    const resp = await botApiRequest(botToken!, 'sendMessage', {
      chat_id: rawMainChatId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: mainPost.html,
      reply_markup: { inline_keyboard: keyboardRows },
    })
    if (!resp.ok) throw new Error(`Bot API refused main post: ${resp.description ?? 'unknown error'}`)
    console.log('Posted main summary via Bot API fallback')
  } finally {
    if (mtprotoConnected) {
      await Promise.race([tg.destroy(), new Promise(r => setTimeout(r, 3000))])
    }
  }
}

main().catch((err) => {
  console.error('Failed to post to Telegram:', err)
  process.exit(1)
})
