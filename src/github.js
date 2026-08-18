import {
  DEFAULT_API_BASE,
  GitHubHttpError,
  MissingCredentialError,
  assertAllowedRequest,
  assertCommentBody,
  parseRepository,
} from './core.js'

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function boundedText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function slimPull(pull) {
  return {
    number: Number(pull.number),
    title: boundedText(pull.title, 300),
    head: { sha: pull.head?.sha },
    updated_at: String(pull.updated_at ?? ''),
    user: pull.user?.login,
    files: (Array.isArray(pull.files) ? pull.files : []).map((file) => ({ filename: String(file.filename ?? '') })),
  }
}

function slimIssue(issue) {
  return {
    number: Number(issue.number),
    title: boundedText(issue.title, 300),
    updated_at: String(issue.updated_at ?? ''),
    user: issue.user?.login,
  }
}

function slimRun(run) {
  return { id: Number(run.id ?? 0), run_attempt: Number(run.run_attempt ?? 0), status: String(run.status ?? ''), conclusion: String(run.conclusion ?? '') }
}

function slimCommit(commit) {
  return { sha: commit.sha }
}

export class GitHubClient {
  constructor({ tokenProvider, fetchImpl = globalThis.fetch, apiBase = DEFAULT_API_BASE }) {
    if (typeof tokenProvider !== 'function') throw new TypeError('tokenProvider is required')
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required')
    this.tokenProvider = tokenProvider
    this.fetchImpl = fetchImpl
    this.apiBase = apiBase
  }

  async request(repository, method, path, body) {
    const repo = parseRepository(repository)
    const url = assertAllowedRequest(this.apiBase, repo, method, path)
    const token = await this.tokenProvider()
    if (typeof token !== 'string' || !token.trim()) throw new MissingCredentialError('GitHub credential is unavailable')

    const response = await this.fetchImpl(url, {
      method,
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'dsh-github-watchdog',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) throw new GitHubHttpError(response.status, 'GitHub response exceeded limit')
    if (!response.ok) throw new GitHubHttpError(response.status, `GitHub request failed with ${response.status}`)
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new GitHubHttpError(response.status, 'GitHub returned invalid JSON')
    }
  }

  async collect(repository) {
    const repo = parseRepository(repository)
    const [metadata, pulls, issues, runs, commits] = await Promise.all([
      this.request(repo, 'GET', `/repos/${repo}`),
      this.request(repo, 'GET', `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=25`),
      this.request(repo, 'GET', `/repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=25`),
      this.request(repo, 'GET', `/repos/${repo}/actions/runs?per_page=25`),
      this.request(repo, 'GET', `/repos/${repo}/commits?per_page=10`),
    ])
    const inspectablePulls = (Array.isArray(pulls) ? pulls : []).filter((pull) => Number.isInteger(Number(pull.number)) && Number(pull.number) > 0).slice(0, 10)
    const inspectedPulls = await Promise.all(inspectablePulls.map(async (pull) => ({
      ...slimPull(pull),
      files: ((await this.request(repo, 'GET', `/repos/${repo}/pulls/${Number(pull.number)}/files?per_page=100`)) ?? []).map((file) => ({ filename: String(file.filename ?? '') })),
    })))
    return {
      repository: repo,
      observedAt: new Date().toISOString(),
      defaultBranch: String(metadata?.default_branch ?? ''),
      pulls: inspectedPulls,
      issues: (Array.isArray(issues) ? issues : []).filter((issue) => !issue.pull_request).map(slimIssue),
      workflows: (Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []).map(slimRun),
      commits: (Array.isArray(commits) ? commits : []).map(slimCommit),
    }
  }

  async listIssueComments(repository, issueNumber) {
    const repo = parseRepository(repository)
    const number = Number(issueNumber)
    if (!Number.isInteger(number) || number < 1) throw new TypeError('issue number must be positive')
    return this.request(repo, 'GET', `/repos/${repo}/issues/${number}/comments?per_page=100`)
  }

  async getIssue(repository, issueNumber) {
    const repo = parseRepository(repository)
    const number = Number(issueNumber)
    if (!Number.isInteger(number) || number < 1) throw new TypeError('issue number must be positive')
    return this.request(repo, 'GET', `/repos/${repo}/issues/${number}`)
  }

  async getPull(repository, pullNumber) {
    const repo = parseRepository(repository)
    const number = Number(pullNumber)
    if (!Number.isInteger(number) || number < 1) throw new TypeError('pull number must be positive')
    return this.request(repo, 'GET', `/repos/${repo}/pulls/${number}`)
  }

  async getPullComments(repository, pullNumber) {
    const repo = parseRepository(repository)
    const number = Number(pullNumber)
    if (!Number.isInteger(number) || number < 1) throw new TypeError('pull number must be positive')
    return this.request(repo, 'GET', `/repos/${repo}/pulls/${number}/comments?per_page=100`)
  }

  async postIssueComment(repository, issueNumber, body) {
    const repo = parseRepository(repository)
    const number = Number(issueNumber)
    if (!Number.isInteger(number) || number < 1) throw new TypeError('issue number must be positive')
    return this.request(repo, 'POST', `/repos/${repo}/issues/${number}/comments`, { body: assertCommentBody(body) })
  }
}
