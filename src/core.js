import { createHash } from 'node:crypto'

export const DEFAULT_API_BASE = 'https://api.github.com'
export const POLICY_VERSION = 'v1'
export const COMMENT_MARKER_PREFIX = 'dsh-github-watchdog'

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA = /^[0-9a-f]{7,64}$/i
const TOKEN_PATTERNS = [
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /Authorization:\s*\S+/gi,
]

export class PolicyError extends Error {}
export class MissingCredentialError extends Error {}
export class GitHubHttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function parseRepository(value) {
  if (typeof value !== 'string' || !REPOSITORY.test(value)) {
    throw new PolicyError('repository must be an explicit owner/name value')
  }
  return value
}

export function redact(value) {
  let text = String(value ?? '')
  for (const pattern of TOKEN_PATTERNS) text = text.replace(pattern, '[REDACTED]')
  return text
}

export function safeSha(value) {
  return SHA.test(String(value ?? '')) ? String(value).slice(0, 12) : 'unknown'
}

export function stableKey(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function commentMarker(key) {
  return `<!-- ${COMMENT_MARKER_PREFIX}:${POLICY_VERSION}:${key} -->`
}

function routeFor(repository, method, pathname) {
  const root = `/repos/${repository}`
  const pr = new RegExp(`^${root}/pulls/([1-9][0-9]*)$`)
  const issue = new RegExp(`^${root}/issues/([1-9][0-9]*)$`)
  const prFiles = new RegExp(`^${root}/pulls/([1-9][0-9]*)/files$`)
  const prComments = new RegExp(`^${root}/pulls/([1-9][0-9]*)/comments$`)
  const comments = new RegExp(`^${root}/issues/([1-9][0-9]*)/comments$`)

  if (method === 'GET') {
    if (pathname === root) return true
    if ([`${root}/pulls`, `${root}/issues`, `${root}/commits`, `${root}/actions/runs`].includes(pathname)) return true
    return pr.test(pathname) || issue.test(pathname) || prFiles.test(pathname) || prComments.test(pathname) || comments.test(pathname)
  }
  if (method === 'POST') return comments.test(pathname)
  return false
}

export function assertAllowedRequest(apiBase, repository, method, path) {
  const repo = parseRepository(repository)
  const base = new URL(apiBase)
  const request = new URL(path, base)
  if (base.protocol !== 'https:' || request.origin !== base.origin || request.username || request.password || request.hash) {
    throw new PolicyError('request origin is not allowed')
  }
  if (/%2f|%5c/i.test(request.pathname) || !routeFor(repo, method, request.pathname)) {
    throw new PolicyError(`forbidden GitHub route: ${method} ${request.pathname}`)
  }
  return request
}

export function assertCommentBody(body) {
  const text = String(body ?? '')
  if (!text || text.length > 6000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
    throw new PolicyError('comment body is invalid')
  }
  if (redact(text) !== text) throw new PolicyError('comment body may contain a credential')
  return text
}

export function buildFindings(snapshot) {
  const findings = []
  const failedRuns = (snapshot.workflows ?? []).filter((run) => (
    run.status === 'completed' && !['success', 'skipped', 'neutral'].includes(run.conclusion)
  ))
  for (const run of failedRuns.slice(0, 5)) {
    findings.push({
      code: 'CI_FAILURE',
      severity: 'high',
      subject: `run:${Number(run.id) || 0}`,
      summary: 'A recent CI workflow completed unsuccessfully; inspect the failed jobs before merging related changes.',
    })
  }

  for (const pull of (snapshot.pulls ?? []).slice(0, 25)) {
    const number = Number(pull.number)
    if (!Number.isInteger(number) || number < 1) continue
    const files = Array.isArray(pull.files) ? pull.files.map((file) => String(file.filename ?? '')) : []
    const sourceChanged = files.some((file) => /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php)$/i.test(file))
    const testsChanged = files.some((file) => /(^|\/)(?:test|tests|__tests__|spec)(\/|\.|$)|\.(?:test|spec)\./i.test(file))
    if (sourceChanged && !testsChanged) {
      findings.push({
        code: 'TEST_COVERAGE_GAP',
        severity: 'medium',
        subject: `pr:${number}`,
        summary: 'Source files changed without an accompanying test file; verify that coverage remains adequate.',
      })
    }
    if (files.some((file) => /(^|\/)\.github\/workflows\//i.test(file))) {
      findings.push({
        code: 'WORKFLOW_CHANGE',
        severity: 'high',
        subject: `pr:${number}`,
        summary: 'GitHub Actions workflow configuration changed; verify provenance, permissions, and secret exposure.',
      })
    }
    if (files.some((file) => /(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|poetry\.lock|Cargo\.lock)$/i.test(file))) {
      findings.push({
        code: 'DEPENDENCY_CHANGE',
        severity: 'medium',
        subject: `pr:${number}`,
        summary: 'A dependency lockfile changed; review the dependency source and expected transitive updates.',
      })
    }
  }
  return findings
}

export function snapshotFingerprint(snapshot) {
  const pulls = (snapshot.pulls ?? []).map((pull) => [Number(pull.number), safeSha(pull.head?.sha), String(pull.updated_at ?? '')])
  const issues = (snapshot.issues ?? []).map((issue) => [Number(issue.number), String(issue.updated_at ?? '')])
  const workflows = (snapshot.workflows ?? []).map((run) => [Number(run.id), Number(run.run_attempt), String(run.status ?? ''), String(run.conclusion ?? '')])
  const commits = (snapshot.commits ?? []).map((commit) => safeSha(commit.sha))
  return stableKey({ pulls, issues, workflows, commits })
}

export function reportForPull(repository, pull, findings, key, observedAt = new Date().toISOString()) {
  const repo = parseRepository(repository)
  const number = Number(pull.number)
  if (!Number.isInteger(number) || number < 1) throw new PolicyError('invalid pull request number')
  const lines = [
    '### Automated preliminary analysis',
    '',
    `Observed at ${observedAt} for commit \`${safeSha(pull.head?.sha)}\`. This is an automated initial review, not a merge approval.`,
    '',
  ]
  for (const finding of findings.slice(0, 4)) lines.push(`- **${finding.severity.toUpperCase()}**: ${finding.summary}`)
  lines.push('', `Source: https://github.com/${repo}/pull/${number}`, commentMarker(key))
  return assertCommentBody(lines.join('\n'))
}
