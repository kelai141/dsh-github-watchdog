import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import {
  PolicyError,
  assertAllowedRequest,
  buildFindings,
  redact,
  reportForPull,
  snapshotFingerprint,
  stableKey,
} from '../src/core.js'
import { GitHubClient } from '../src/github.js'
import { apply } from '../src/index.js'
import { StateStore } from '../src/state.js'

const repo = 'octo/example'
const runFile = promisify(execFile)

test('route policy allows only GitHub reads and issue comments', () => {
  assert.equal(assertAllowedRequest('https://api.github.com', repo, 'GET', `/repos/${repo}/pulls?state=open`).pathname, `/repos/${repo}/pulls`)
  assert.equal(assertAllowedRequest('https://api.github.com', repo, 'POST', `/repos/${repo}/issues/7/comments`).pathname, `/repos/${repo}/issues/7/comments`)
  assert.equal(assertAllowedRequest('https://api.github.com', repo, 'GET', `/repos/${repo}/issues/7`).pathname, `/repos/${repo}/issues/7`)
  assert.equal(assertAllowedRequest('https://api.github.com', repo, 'GET', `/repos/${repo}/pulls/7/comments`).pathname, `/repos/${repo}/pulls/7/comments`)
  assert.throws(() => assertAllowedRequest('https://api.github.com', repo, 'POST', `/repos/${repo}/merges`), PolicyError)
  assert.throws(() => assertAllowedRequest('https://api.github.com', repo, 'PATCH', `/repos/${repo}/issues/7`), PolicyError)
  assert.throws(() => assertAllowedRequest('https://api.github.com', repo, 'DELETE', `/repos/${repo}/issues/7`), PolicyError)
  assert.throws(() => assertAllowedRequest('https://api.github.com', repo, 'GET', 'https://evil.example/collect'), PolicyError)
})

test('reports contain fixed findings and no credentials', () => {
  const findings = buildFindings({
    pulls: [{ number: 4, head: { sha: 'a'.repeat(40) }, files: [{ filename: '.github/workflows/build.yml' }, { filename: 'src/app.js' }] }],
    workflows: [{ id: 3, status: 'completed', conclusion: 'failure' }],
  })
  assert.deepEqual(findings.map((finding) => finding.code), ['CI_FAILURE', 'TEST_COVERAGE_GAP', 'WORKFLOW_CHANGE'])
  const report = reportForPull(repo, { number: 4, head: { sha: 'a'.repeat(40) } }, findings.slice(1), stableKey(['test']))
  assert.match(report, /Automated preliminary analysis/)
  assert.doesNotMatch(report, /ghp_/)
  assert.equal(redact('Bearer ghp_abcdefghijklmnopqrstuvwxyz123456'), 'Bearer [REDACTED]')
})

test('snapshot fingerprints change only with observed state', () => {
  const base = { pulls: [{ number: 1, head: { sha: 'a'.repeat(40) }, updated_at: '2026-01-01T00:00:00Z' }], issues: [], workflows: [], commits: [] }
  assert.equal(snapshotFingerprint(base), snapshotFingerprint(structuredClone(base)))
  const changed = structuredClone(base)
  changed.pulls[0].head.sha = 'b'.repeat(40)
  assert.notEqual(snapshotFingerprint(base), snapshotFingerprint(changed))
})

test('client rejects forbidden writes before network access', async () => {
  let calls = 0
  const client = new GitHubClient({ tokenProvider: async () => 'token', fetchImpl: async () => { calls += 1; return new Response('{}') } })
  await assert.rejects(() => client.request(repo, 'POST', `/repos/${repo}/pulls/1/merge`), PolicyError)
  assert.equal(calls, 0)
})

test('client resolves the selected environment credential for every allowed request', async () => {
  let token = 'first-test-token'
  const authorization = []
  const client = new GitHubClient({
    tokenProvider: async () => token,
    fetchImpl: async (_url, request) => {
      authorization.push(request.headers.Authorization)
      return new Response('{}', { status: 200 })
    },
  })

  await client.request(repo, 'GET', `/repos/${repo}`)
  token = 'second-test-token'
  await client.request(repo, 'GET', `/repos/${repo}`)

  assert.deepEqual(authorization, ['Bearer first-test-token', 'Bearer second-test-token'])
})

test('inspect client methods hit only allowed detail routes', async () => {
  const calls = []
  const client = new GitHubClient({
    tokenProvider: async () => 'token',
    fetchImpl: async (url) => {
      calls.push(String(url))
      return new Response('{}', { status: 200 })
    },
  })
  await client.getIssue(repo, 7)
  await client.getPull(repo, 8)
  await client.getPullComments(repo, 8)
  await client.listIssueComments(repo, 7)
  assert.deepEqual(calls, [
    `https://api.github.com/repos/${repo}/issues/7`,
    `https://api.github.com/repos/${repo}/pulls/8`,
    `https://api.github.com/repos/${repo}/pulls/8/comments?per_page=100`,
    `https://api.github.com/repos/${repo}/issues/7/comments?per_page=100`,
  ])
})

test('state persists a publication reservation and blocks duplicate posts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-watchdog-'))
  try {
    const file = join(directory, 'state.json')
    const store = await new StateStore(file).open()
    assert.equal((await store.beginPublication('key', repo)).status, 'new')
    await store.markPosted('key', 42)
    const reopened = await new StateStore(file).open()
    assert.equal((await reopened.beginPublication('key', repo)).status, 'posted')
    assert.equal(reopened.commentsInLastHour(repo), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('watchdog polling is scoped to selected agent lifecycle events', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-watchdog-preset-'))
  try {
    const listeners = new Map()
    const registeredTools = new Map()
    let currentAgent
    let scheduled = 0
    const jobs = []
    const ctx = {
      logger: { info() {} },
      on(name, listener) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      get(name) {
        if (name === 'agents') return { currentInitiator: () => currentAgent }
        return undefined
      },
      timeout() {
        scheduled += 1
        return () => {}
      },
      tools: {
        register(tool) {
          registeredTools.set(tool.name, tool)
          return () => {}
        },
      },
      jobs: {
        attachController() { return () => {} },
        start(spec) {
          jobs.push({ spec, hooks: spec.run() })
          return `github-watchdog-${jobs.length}`
        },
      },
    }

    apply(ctx, { configFile: join(directory, 'missing-config.json') })
    const statusTool = registeredTools.get('github_watchdog_status')
    assert.ok(statusTool)
    assert.ok(registeredTools.has('github_watchdog_discover_workspace'))
    assert.ok(registeredTools.has('github_watchdog_configure'))
    assert.equal(scheduled, 0)

    currentAgent = { id: 'watchdog-session', session: { header: { cwd: directory } } }
    listeners.get('agent/session-start')({ agent: currentAgent })
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(scheduled, 1)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].spec.owner, currentAgent)
    const initial = JSON.parse(await statusTool.execute())
    assert.equal(initial.status, 'configuration-required')
    assert.equal(initial.jobId, 'github-watchdog-1')
    assert.equal(initial.pollCount, 1)
    assert.match(initial.nextPollAt, /^20\d\d-\d\d-\d\dT/)
    assert.equal(initial.workspace, directory)

    const diagnostics = await readFile(join(directory, 'watchdog.log'), 'utf8')
    assert.match(diagnostics, /configuration-required/)
    assert.match(diagnostics, /watchdog-session/)

    listeners.get('agent/disposed')({ agent: currentAgent })
    assert.equal(await statusTool.execute(), 'GitHub Watchdog is starting its first scoped poll.')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('workspace discovery is read-only and configure writes only confirmed repositories', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-watchdog-discovery-'))
  try {
    const workspace = join(directory, 'workspace')
    const githubRepository = join(workspace, 'github-repository')
    const nonGitHubRepository = join(workspace, 'non-github-repository')
    const configFile = join(directory, 'config.json')
    await mkdir(githubRepository, { recursive: true })
    await mkdir(nonGitHubRepository, { recursive: true })
    await runFile('git', ['init', githubRepository])
    await runFile('git', ['-C', githubRepository, 'remote', 'add', 'origin', 'git@github.com:octo/discovered.git'])
    await runFile('git', ['init', nonGitHubRepository])
    await runFile('git', ['-C', nonGitHubRepository, 'remote', 'add', 'origin', 'https://example.com/not-github.git'])
    const initialConfig = { repositories: [], tokenEnv: 'GH_TOKEN', comments: { enabled: false, maxPerHour: 4 } }
    await writeFile(configFile, JSON.stringify(initialConfig))

    const registeredTools = new Map()
    const agent = { id: 'watchdog-discovery-session', session: { header: { cwd: workspace } } }
    apply({
      logger: { info() {} },
      on() { return () => {} },
      get(name) { return name === 'agents' ? { currentInitiator: () => agent } : undefined },
      timeout() { return () => {} },
      tools: { register(tool) { registeredTools.set(tool.name, tool); return () => {} } },
      jobs: { attachController() { return () => {} }, start(spec) { spec.run(); return 'github-watchdog-1' } },
    }, { configFile })

    const discover = registeredTools.get('github_watchdog_discover_workspace')
    const configure = registeredTools.get('github_watchdog_configure')

    // Read-only discovery: lists the GitHub candidate only, and does not write the config.
    const discovered = JSON.parse(await discover.execute({}, { agent }))
    assert.deepEqual(discovered.candidates, [{ repository: 'octo/discovered', workspace: githubRepository }])
    assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), initialConfig)

    // Configure with an un-discovered repository is rejected.
    await assert.rejects(() => configure.execute({ repositories: ['octo/not-discovered'] }, { agent }), /was not discovered/)

    // Configure with the confirmed repository persists only that entry.
    const configured = JSON.parse(await configure.execute({ repositories: ['octo/discovered'] }, { agent }))
    assert.deepEqual(configured.repositories, ['octo/discovered'])
    const persisted = JSON.parse(await readFile(configFile, 'utf8'))
    assert.deepEqual(persisted.repositories, [{ repository: 'octo/discovered', workspace: githubRepository }])
    assert.equal(persisted.comments.enabled, false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('inspect is read-only and limited to whitelisted repositories', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-watchdog-inspect-'))
  const previousToken = process.env.GH_TOKEN
  const previousFetch = globalThis.fetch
  try {
    const configFile = join(directory, 'config.json')
    await writeFile(configFile, JSON.stringify({
      repositories: [{ repository: 'octo/configured' }],
      tokenEnv: 'GH_TOKEN',
      comments: { enabled: false, maxPerHour: 4 },
    }))
    const registeredTools = new Map()
    const agent = { id: 'watchdog-inspect-session', session: { header: { cwd: directory } } }
    apply({
      logger: { info() {} },
      on() { return () => {} },
      get(name) { return name === 'agents' ? { currentInitiator: () => agent } : undefined },
      timeout() { return () => {} },
      tools: { register(tool) { registeredTools.set(tool.name, tool); return () => {} } },
      jobs: { attachController() { return () => {} }, start(spec) { spec.run(); return 'github-watchdog-1' } },
    }, { configFile })
    const inspect = registeredTools.get('github_watchdog_inspect')
    assert.ok(inspect)

    process.env.GH_TOKEN = 'test-token'
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname
      const payload = path.endsWith('/issues/7') || path.endsWith('/pulls/8')
        ? { title: 'Issue title', body: 'issue body text', user: { login: 'octocat' }, state: 'open', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }
        : path.includes('/pulls/8/files')
          ? [{ filename: 'src/main.js', additions: 5, deletions: 2, status: 'modified' }]
          : []
      return new Response(JSON.stringify(payload), { status: 200 })
    }

    const issueResult = JSON.parse(await inspect.execute({ repository: 'octo/configured', kind: 'issue', number: 7 }, { agent }))
    assert.equal(issueResult.status, 'inspected')
    assert.equal(issueResult.body, 'issue body text')
    assert.equal(issueResult.author, 'octocat')

    const pullResult = JSON.parse(await inspect.execute({ repository: 'octo/configured', kind: 'pull', number: 8 }, { agent }))
    assert.deepEqual(pullResult.files, [{ filename: 'src/main.js', additions: 5, deletions: 2, status: 'modified' }])

    await assert.rejects(
      () => inspect.execute({ repository: 'evil/other', kind: 'issue', number: 1 }, { agent }),
      /not in the Watchdog whitelist/,
    )
    await assert.rejects(() => inspect.execute({ repository: 'octo/configured', kind: 'labels', number: 1 }, { agent }), /kind must be/)
  } finally {
    if (previousToken === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = previousToken
    globalThis.fetch = previousFetch
    await rm(directory, { recursive: true, force: true })
  }
})
