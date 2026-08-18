import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  MissingCredentialError,
  buildFindings,
  commentMarker,
  parseRepository,
  reportForPull,
  snapshotFingerprint,
  stableKey,
} from './core.js'
import { GitHubClient } from './github.js'
import { StateStore } from './state.js'

const runFile = promisify(execFile)
const DEFAULT_CONFIG_FILE = join(homedir(), '.dsh', 'github-watchdog', 'config.json')
const MAX_WORKSPACE_SCAN_DEPTH = 4
const MAX_WORKSPACE_SCAN_DIRECTORIES = 500
const MAX_WORKSPACE_REPOSITORIES = 32
const SKIPPED_WORKSPACE_DIRECTORIES = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build', 'coverage'])
const MAX_DIAGNOSTIC_BYTES = 256 * 1024
const sharedRepositoryLocks = new Set()
const sharedStateStores = new Map()

export const name = '@dsh-external/dsh-github-watchdog'
export const inject = ['timer', 'tools', 'jobs']

function log(ctx, message) {
  ctx.logger?.info?.(`[dsh-github-watchdog] ${message}`)
  console.info(`[dsh-github-watchdog] ${message}`)
}

function configurationError(message) {
  const error = new Error(message)
  error.name = 'ConfigurationError'
  return error
}

function positiveNumber(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw configurationError(`number must be between ${minimum} and ${maximum}`)
  return value
}

async function appendDiagnostic(file, enabled, line) {
  if (!enabled || !file) return
  try {
    await mkdir(dirname(file), { recursive: true })
    let existing = 0
    try { existing = (await readFile(file)).byteLength } catch { existing = 0 }
    if (existing > MAX_DIAGNOSTIC_BYTES) await rename(file, `${file}.1`).catch(() => {})
    await writeFile(file, `${new Date().toISOString()} ${line}\n`, { encoding: 'utf8', flag: 'a' })
  } catch {
    // Diagnostics must never break the watchdog itself.
  }
}

async function readRawConfiguration(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return { repositories: [] }
    throw configurationError(`cannot read configuration: ${error.message}`)
  }
}

async function loadConfiguration(file) {
  const raw = await readRawConfiguration(file)
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.repositories)) {
    throw configurationError('configuration requires a repositories array')
  }
  const repositories = raw.repositories.map((entry) => {
    if (!entry || typeof entry !== 'object') throw configurationError('repository entry must be an object')
    return {
      repository: parseRepository(entry.repository),
      workspace: typeof entry.workspace === 'string' && entry.workspace ? entry.workspace : undefined,
    }
  })
  const tokenEnv = raw.tokenEnv === undefined ? 'DSH_GITHUB_WATCHDOG_TOKEN' : String(raw.tokenEnv)
  if (!/^[A-Z][A-Z0-9_]{2,127}$/.test(tokenEnv)) throw configurationError('tokenEnv must name an uppercase environment variable')
  const diagnostics = raw.diagnostics === undefined ? {} : raw.diagnostics
  if (!diagnostics || typeof diagnostics !== 'object') throw configurationError('diagnostics must be an object')
  const diagnosticLogFile = typeof diagnostics.logFile === 'string' && diagnostics.logFile
    ? diagnostics.logFile
    : join(dirname(file), 'watchdog.log')
  return {
    repositories,
    file,
    stateFile: typeof raw.stateFile === 'string' && raw.stateFile ? raw.stateFile : join(homedir(), '.dsh', 'github-watchdog', 'state.json'),
    tokenEnv,
    intervalMs: positiveNumber(raw.intervalMs, 120000, 60000, 3600000),
    diagnosticLogFile,
    diagnosticLogEnabled: diagnostics.enabled !== false,
    comments: {
      enabled: raw.comments?.enabled === true,
      maxPerHour: positiveNumber(raw.comments?.maxPerHour, 4, 1, 20),
    },
  }
}

function repositoryFromGitHubRemote(remote) {
  const value = String(remote ?? '').trim()
  const match = value.match(/^(?:https?:\/\/github\.com\/|git:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i)
  if (!match) return undefined
  try {
    return parseRepository(`${match[1]}/${match[2]}`)
  } catch {
    return undefined
  }
}

async function repositoryAtWorkspaceDirectory(workspace) {
  try {
    const { stdout } = await runFile('git', ['-C', workspace, 'remote', 'get-url', 'origin'], {
      timeout: 3000,
      maxBuffer: 4096,
      windowsHide: true,
    })
    return repositoryFromGitHubRemote(stdout)
  } catch {
    return undefined
  }
}

async function discoverWorkspaceRepositories(workspace) {
  const root = resolve(workspace)
  const queue = [{ directory: root, depth: 0 }]
  const discovered = []
  const seenRepositories = new Set()
  let visited = 0
  while (queue.length > 0 && visited < MAX_WORKSPACE_SCAN_DIRECTORIES && discovered.length < MAX_WORKSPACE_REPOSITORIES) {
    const { directory, depth } = queue.shift()
    visited += 1
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    if (entries.some((entry) => entry.name === '.git')) {
      const repository = await repositoryAtWorkspaceDirectory(directory)
      if (repository && !seenRepositories.has(repository)) {
        seenRepositories.add(repository)
        discovered.push({ repository, workspace: directory })
      }
    }
    if (depth >= MAX_WORKSPACE_SCAN_DEPTH) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_WORKSPACE_DIRECTORIES.has(entry.name)) continue
      queue.push({ directory: join(directory, entry.name), depth: depth + 1 })
    }
  }
  return discovered
}

async function persistRepositories(file, targets) {
  const raw = await readRawConfiguration(file)
  const config = await loadConfiguration(file)
  const existing = new Set(config.repositories.map((target) => target.repository))
  const added = targets.filter((target) => !existing.has(target.repository))
  if (added.length === 0) return { added, repositories: config.repositories.map((target) => target.repository) }
  const next = {
    ...raw,
    repositories: [...config.repositories, ...added],
  }
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
  return { added, repositories: next.repositories.map((target) => target.repository) }
}

function workspaceForAgent(agent) {
  const workspace = agent?.session?.header?.cwd
  if (typeof workspace !== 'string' || !workspace) throw configurationError('the selected conversation has no workspace directory')
  return resolve(workspace)
}

async function inspectWorkspace(workspace) {
  if (!workspace) return { configured: false }
  try {
    const { stdout } = await runFile('git', ['-C', workspace, 'status', '--porcelain=v1', '-b'], {
      timeout: 5000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
    })
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean)
    return { configured: true, changedFiles: lines.filter((line) => !line.startsWith('##')).length }
  } catch {
    return { configured: true, unavailable: true }
  }
}

async function stateStoreFor(file) {
  let store = sharedStateStores.get(file)
  if (store === undefined) {
    store = new StateStore(file).open()
    sharedStateStores.set(file, store)
  }
  try {
    return await store
  } catch (error) {
    sharedStateStores.delete(file)
    throw error
  }
}

async function reconcilePending(client, store, repository, pullNumber, key) {
  const pending = await store.beginPublication(key, repository)
  if (pending.status === 'posted' || pending.status === 'pending') return pending.status
  const comments = await client.listIssueComments(repository, pullNumber)
  const marker = commentMarker(key)
  const existing = Array.isArray(comments) ? comments.find((comment) => String(comment.body ?? '').includes(marker)) : undefined
  if (existing) {
    await store.markPosted(key, existing.id)
    return 'reconciled'
  }
  return 'reserved'
}

async function observeRepository(ctx, config, store, client, target, repositoryLocks) {
  if (repositoryLocks.has(target.repository)) return { repository: target.repository, status: 'another-watchdog-session-is-scanning' }
  repositoryLocks.add(target.repository)
  try {
    await store.open()
    const remote = await client.collect(target.repository)
    const local = await inspectWorkspace(target.workspace)
    const fingerprint = snapshotFingerprint(remote)
    const previous = store.snapshotFor(target.repository)
    const summaries = {
      pulls: (remote.pulls ?? []).map((pull) => ({
        number: Number(pull.number),
        title: String(pull.title ?? '').slice(0, 150),
        author: pull.user ?? undefined,
      })),
      issues: (remote.issues ?? []).map((issue) => ({
        number: Number(issue.number),
        title: String(issue.title ?? '').slice(0, 150),
        author: issue.user ?? undefined,
      })),
    }
    if (previous?.fingerprint === fingerprint) {
      log(ctx, `${target.repository}: unchanged`)
      return {
        repository: target.repository,
        status: 'unchanged',
        openPulls: remote.pulls.length,
        openIssues: remote.issues.length,
        pulls: summaries.pulls,
        issues: summaries.issues,
      }
    }
    const findings = buildFindings(remote)
    let commentsPosted = 0
    log(ctx, `${target.repository}: ${remote.pulls.length} open PRs, ${remote.issues.length} open issues, ${remote.workflows.length} workflow runs, ${findings.length} findings${local.unavailable ? ', local workspace unavailable' : ''}`)

    if (config.comments.enabled && findings.length > 0) {
      for (const pull of remote.pulls) {
        const pullFindings = findings.filter((finding) => finding.subject === `pr:${Number(pull.number)}`)
        if (pullFindings.length === 0 || store.commentsInLastHour(target.repository) >= config.comments.maxPerHour) continue
        const key = stableKey([target.repository, Number(pull.number), String(pull.head?.sha ?? ''), 'v1', pullFindings.map((finding) => finding.code)])
        const state = await reconcilePending(client, store, target.repository, pull.number, key)
        if (state !== 'reserved') continue
        const body = reportForPull(target.repository, pull, pullFindings, key)
        const posted = await client.postIssueComment(target.repository, pull.number, body)
        await store.markPosted(key, posted?.id)
        commentsPosted += 1
        log(ctx, `${target.repository}: posted initial analysis to PR #${pull.number}`)
      }
    }
    await store.setSnapshot(target.repository, fingerprint)
    return {
      repository: target.repository,
      status: 'updated',
      openPulls: remote.pulls.length,
      openIssues: remote.issues.length,
      findings: findings.length,
      commentsPosted,
      localWorkspace: local.unavailable ? 'unavailable' : 'checked',
      pulls: summaries.pulls,
      issues: summaries.issues,
    }
  } finally {
    repositoryLocks.delete(target.repository)
  }
}

function statusText(status) {
  if (!status) return 'GitHub Watchdog is starting its first scoped poll.'
  return JSON.stringify(status)
}

function watchdogNotice(text) {
  return {
    id: `github-watchdog-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: name,
      form: 'notice',
      summary: 'GitHub Watchdog update',
    },
  }
}

function notificationForReports(reports) {
  const changed = reports
    .filter((report) => report.status === 'updated')
    .map((report) => ({
      repository: report.repository,
      openPulls: report.openPulls ?? 0,
      openIssues: report.openIssues ?? 0,
      findings: report.findings ?? 0,
      commentsPosted: report.commentsPosted ?? 0,
    }))
  if (changed.length === 0) return undefined
  const key = JSON.stringify(changed)
  const summary = changed.map((report) => `${report.repository}: ${report.openPulls} open PRs, ${report.openIssues} open issues, ${report.findings} findings`).join('; ')
  return {
    key,
    text: `GitHub Watchdog observed a repository update. Use github_watchdog_status once and provide a concise preliminary report based only on its evidence. ${summary}`,
  }
}

function bounded(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function apply(ctx, pluginConfig = {}) {
  const configFile = typeof pluginConfig.configFile === 'string' && pluginConfig.configFile
    ? pluginConfig.configFile
    : process.env.DSH_GITHUB_WATCHDOG_CONFIG || DEFAULT_CONFIG_FILE
  const sessions = new Map()
  const statuses = new Map()
  const notificationKeys = new Map()
  const repositoryLocks = sharedRepositoryLocks

  ctx.jobs.attachController('github-watchdog')

  const startSession = ({ agent }) => {
    if (sessions.has(agent)) return
    let running = false
    let stopped = false
    let cancelPending
    let settleJob
    let jobSettled = false
    const jobDone = new Promise((resolve) => { settleJob = resolve })

    const stop = (reason = 'watchdog session ended') => {
      if (stopped) return
      stopped = true
      cancelPending?.()
      statuses.delete(agent.id)
      notificationKeys.delete(agent.id)
      inFlight = Promise.resolve(120000)
      if (!jobSettled) {
        jobSettled = true
        settleJob({ status: 'killed', detail: reason })
      }
    }

    let inFlight = Promise.resolve(120000)

    const pollOnce = async ({ notify = true } = {}) => {
      let nextDelay = 120000
      if (stopped) return nextDelay
      const startedAt = Date.now()
      const nextPollAt = () => new Date(Date.now() + nextDelay).toISOString()
      try {
        const config = await loadConfiguration(configFile)
        nextDelay = config.intervalMs ?? nextDelay
        const pollCount = (statuses.get(agent.id)?.pollCount ?? 0) + 1
        const baseProgress = { jobId, pollCount, startedAt: new Date(startedAt).toISOString() }
        if (config.repositories.length === 0) {
          const status = {
            status: 'configuration-required',
            ...baseProgress,
            configurationFile: config.file,
            workspace: workspaceForAgent(agent),
            action: 'Call github_watchdog_discover_and_configure_workspace to discover GitHub origin remotes in this workspace.',
          }
          statuses.set(agent.id, { ...status, nextPollAt: nextPollAt() })
          await appendDiagnostic(config.diagnosticLogFile, config.diagnosticLogEnabled, `[${agent.id}] poll#${pollCount} configuration-required (${config.file})`)
          log(ctx, `watchdog agent ${agent.id}: no configured repositories; create ${config.file}`)
          return nextDelay
        }
        const stateStore = await stateStoreFor(config.stateFile)
        const client = new GitHubClient({ tokenProvider: async () => process.env[config.tokenEnv] ?? '' })
        const reports = []
        for (const target of config.repositories) {
          try {
            reports.push(await observeRepository(ctx, config, stateStore, client, target, repositoryLocks))
          } catch (error) {
            const reason = String(error.message ?? error).slice(0, 160)
            const report = error instanceof MissingCredentialError
              ? { repository: target.repository, status: 'credential-unavailable' }
              : { repository: target.repository, status: 'poll-failed', reason }
            reports.push(report)
            log(ctx, `watchdog agent ${agent.id}: ${target.repository} -> ${report.status}${report.reason ? ` (${report.reason})` : ''}`)
            await appendDiagnostic(config.diagnosticLogFile, config.diagnosticLogEnabled,
              `[${agent.id}] poll#${pollCount} ${target.repository} -> ${report.status}${report.reason ? ` (${report.reason})` : ''}`)
          }
          statuses.set(agent.id, {
            status: 'scanning',
            ...baseProgress,
            repositories: reports.map((report) => ({ repository: report.repository, status: report.status })),
            completed: reports.length,
            total: config.repositories.length,
            nextPollAt: nextPollAt(),
          })
        }
        const durationMs = Date.now() - startedAt
        const status = {
          status: 'observed',
          ...baseProgress,
          completedAt: new Date().toISOString(),
          durationMs,
          commentsEnabled: config.comments.enabled,
          repositories: reports,
        }
        statuses.set(agent.id, { ...status, nextPollAt: nextPollAt() })
        const notification = notificationForReports(reports)
        await appendDiagnostic(config.diagnosticLogFile, config.diagnosticLogEnabled,
          `[${agent.id}] poll#${pollCount} done in ${durationMs}ms: ${reports.map((report) => `${report.repository}=${report.status}`).join(', ')}`)
        if (notify && notification && notificationKeys.get(agent.id) !== notification.key) {
          notificationKeys.set(agent.id, notification.key)
          await appendDiagnostic(config.diagnosticLogFile, config.diagnosticLogEnabled, `[${agent.id}] followup notice key=${notification.key}`)
          agent.followup(watchdogNotice(notification.text))
        }
      } catch (error) {
        const reason = String(error.message ?? error).slice(0, 160)
        statuses.set(agent.id, { status: 'configuration-error', jobId, pollCount: statuses.get(agent.id)?.pollCount ?? 0, startedAt: new Date(startedAt).toISOString(), reason, nextPollAt: nextPollAt() })
        await appendDiagnostic(join(dirname(configFile), 'watchdog.log'), true, `[${agent.id}] poll error: ${reason}`)
      }
      return nextDelay
    }

    const tick = () => {
      const task = inFlight.then(() => pollOnce({ notify: true }))
      inFlight = task
      return task
    }

    const pollNow = () => {
      cancelPending?.()
      cancelPending = undefined
      const task = inFlight
        .then(() => pollOnce({ notify: false }))
        .then((delay) => {
          if (!stopped) cancelPending = ctx.timeout(() => void schedule(), delay)
          return statuses.get(agent.id)
        })
      inFlight = task
      return task
    }

    const schedule = async () => {
      const delay = await tick()
      if (!stopped) cancelPending = ctx.timeout(() => void schedule(), delay)
    }
    let jobId
    try {
      jobId = ctx.jobs.start({
        kind: 'github-watchdog',
        label: 'GitHub Watchdog monitor',
        owner: agent,
        outputLimitBytes: 4096,
        run: () => ({
          cancel: (reason) => stop(reason),
          done: jobDone,
          readOutput: () => statusText(statuses.get(agent.id)),
        }),
      })
    } catch (error) {
      statuses.set(agent.id, { status: 'job-start-failed', reason: String(error.message ?? error).slice(0, 160) })
      return
    }
    sessions.set(agent, { stop, pollNow })
    statuses.set(agent.id, { status: 'starting', jobId })
    void schedule()
    log(ctx, `watchdog job ${jobId} started for ${agent.id}`)
  }

  ctx.on('agent/session-start', startSession)
  ctx.on('agent/disposed', ({ agent }) => {
    const record = sessions.get(agent)
    record?.stop?.()
    sessions.delete(agent)
  })

  ctx.tools.register({
    name: 'github_watchdog_status',
    description: 'Return the current read/comment-only GitHub Watchdog report for this selected watchdog conversation.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      const agents = ctx.get('agents')
      const agent = exec?.agent ?? agents?.currentInitiator?.()
      return statusText(agent ? statuses.get(agent.id) : undefined)
    },
  })

  ctx.tools.register({
    name: 'github_watchdog_discover_workspace',
    description: 'Read-only: list the Git repositories under this conversation workspace whose origin is a GitHub remote. This never changes the Watchdog configuration.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      const agents = ctx.get('agents')
      const agent = exec?.agent ?? agents?.currentInitiator?.()
      const workspace = workspaceForAgent(agent)
      const discovered = await discoverWorkspaceRepositories(workspace)
      const status = {
        status: 'discovered',
        workspace,
        candidates: discovered.map((target) => ({ repository: target.repository, workspace: target.workspace })),
        commentsEnabled: false,
        readOnly: true,
        action: 'Call github_watchdog_configure with exactly the repositories the user confirms.',
      }
      statuses.set(agent.id, status)
      return JSON.stringify(status)
    },
  })

  ctx.tools.register({
    name: 'github_watchdog_configure',
    description: 'Add only explicitly user-confirmed repositories to the Watchdog whitelist. Each repository must have been returned by github_watchdog_discover_workspace in this conversation; nothing is written without an explicit selection.',
    parameters: {
      type: 'object',
      properties: {
        repositories: {
          type: 'array',
          description: 'Owner/name values exactly as returned by github_watchdog_discover_workspace.',
          items: { type: 'string' },
        },
      },
      required: ['repositories'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agents = ctx.get('agents')
      const agent = exec?.agent ?? agents?.currentInitiator?.()
      const requested = Array.isArray(args?.repositories) ? args.repositories : []
      if (requested.length === 0 || requested.length > 32) throw configurationError('confirm between 1 and 32 repositories')
      const workspace = workspaceForAgent(agent)
      const discovered = await discoverWorkspaceRepositories(workspace)
      const candidates = new Map(discovered.map((target) => [target.repository, target.workspace]))
      const targets = requested.map((repository) => {
        const parsed = parseRepository(String(repository))
        if (!candidates.has(parsed)) throw configurationError(`repository "${parsed}" was not discovered in this workspace; run github_watchdog_discover_workspace first`)
        return { repository: parsed, workspace: candidates.get(parsed) }
      })
      const configured = await persistRepositories(configFile, targets)
      await appendDiagnostic(join(dirname(configFile), 'watchdog.log'), true,
        `[${agent?.id ?? 'unknown'}] configure added=${configured.added.map((target) => target.repository).join(',') || 'none'}`)
      const previous = agent ? statuses.get(agent.id) : undefined
      const session = sessions.get(agent)
      if (session?.pollNow) {
        const observed = await session.pollNow()
        return JSON.stringify(observed)
      }
      return JSON.stringify({
        status: 'configured',
        ...(previous?.jobId === undefined ? {} : { jobId: previous.jobId }),
        configurationFile: configFile,
        added: configured.added.map((target) => target.repository),
        repositories: configured.repositories,
        commentsEnabled: false,
        updatedAt: new Date().toISOString(),
        action: 'Run github_watchdog_status once to refresh the report.',
      })
    },
  })

  ctx.tools.register({
    name: 'github_watchdog_inspect',
    description: 'Read-only detail lookup for one item in an already-configured Watchdog repository: PR or issue title, body, author, state, comments, and (for pulls) changed files. The repository must already be in the Watchdog whitelist.',
    parameters: {
      type: 'object',
      properties: {
        repository: { type: 'string', description: 'owner/name exactly as configured in the Watchdog whitelist' },
        kind: {
          type: 'string',
          description: 'pull | issue | pull-comments | issue-comments',
          enum: ['pull', 'issue', 'pull-comments', 'issue-comments'],
        },
        number: { type: 'number', description: 'PR or issue number' },
      },
      required: ['repository', 'kind', 'number'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agents = ctx.get('agents')
      const agent = exec?.agent ?? agents?.currentInitiator?.()
      const repository = parseRepository(String(args?.repository ?? ''))
      const kind = String(args?.kind ?? '')
      const number = Number(args?.number)
      if (!['pull', 'issue', 'pull-comments', 'issue-comments'].includes(kind)) throw configurationError('kind must be pull, issue, pull-comments, or issue-comments')
      if (!Number.isInteger(number) || number < 1) throw configurationError('number must be a positive integer')
      const config = await loadConfiguration(configFile)
      if (!config.repositories.some((target) => target.repository === repository)) {
        throw configurationError(`repository "${repository}" is not in the Watchdog whitelist; only configured repositories can be inspected`)
      }
      const client = new GitHubClient({ tokenProvider: async () => process.env[config.tokenEnv] ?? '' })
      const previous = agent ? statuses.get(agent.id) : undefined
      let detail
      if (kind === 'pull') {
        const [pull, files] = await Promise.all([
          client.getPull(repository, number),
          client.request(repository, 'GET', `/repos/${repository}/pulls/${number}/files?per_page=100`),
        ])
        detail = {
          title: bounded(pull.title, 500),
          body: bounded(pull.body, 8000),
          author: pull.user?.login,
          state: pull.state,
          createdAt: pull.created_at,
          updatedAt: pull.updated_at,
          headSha: pull.head?.sha,
          baseRef: pull.base?.ref,
          files: (Array.isArray(files) ? files : []).map((file) => ({
            filename: bounded(file.filename, 300),
            additions: file.additions,
            deletions: file.deletions,
            status: file.status,
          })),
        }
      } else if (kind === 'issue') {
        const issue = await client.getIssue(repository, number)
        detail = {
          title: bounded(issue.title, 500),
          body: bounded(issue.body, 8000),
          author: issue.user?.login,
          state: issue.state,
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
        }
      } else if (kind === 'pull-comments') {
        const comments = await client.getPullComments(repository, number)
        detail = { comments: comments.map((comment) => ({ author: comment.user?.login, createdAt: comment.created_at, path: bounded(comment.path, 300), body: bounded(comment.body, 4000) })) }
      } else {
        const comments = await client.listIssueComments(repository, number)
        detail = { comments: comments.map((comment) => ({ author: comment.user?.login, createdAt: comment.created_at, body: bounded(comment.body, 4000) })) }
      }
      const status = {
        status: 'inspected',
        ...(previous?.jobId === undefined ? {} : { jobId: previous.jobId }),
        repository,
        kind,
        number,
        inspectedAt: new Date().toISOString(),
        ...detail,
      }
      return JSON.stringify(status)
    },
  })
}
