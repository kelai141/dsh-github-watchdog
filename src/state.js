import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const PENDING_GRACE_MS = 15 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

function blankState() {
  return { version: 1, snapshots: {}, publications: {} }
}

export class StateStore {
  constructor(file) {
    this.file = file
    this.state = blankState()
  }

  async open() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (parsed?.version === 1 && parsed.snapshots && parsed.publications) this.state = parsed
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return this
  }

  async save() {
    await mkdir(dirname(this.file), { recursive: true })
    const temporary = `${this.file}.tmp`
    await writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 })
    await rename(temporary, this.file)
  }

  snapshotFor(repository) {
    return this.state.snapshots[repository]
  }

  async setSnapshot(repository, fingerprint) {
    this.state.snapshots[repository] = { fingerprint, observedAt: new Date().toISOString() }
    await this.save()
  }

  commentsInLastHour(repository) {
    const cutoff = Date.now() - HOUR_MS
    return Object.values(this.state.publications).filter((entry) => (
      entry.repository === repository && entry.status === 'posted' && Date.parse(entry.at) >= cutoff
    )).length
  }

  async beginPublication(key, repository) {
    const entry = this.state.publications[key]
    if (entry?.status === 'posted') return { status: 'posted', entry }
    if (entry?.status === 'pending' && Date.now() - Date.parse(entry.at) < PENDING_GRACE_MS) return { status: 'pending', entry }
    this.state.publications[key] = { status: 'pending', repository, at: new Date().toISOString() }
    await this.save()
    return { status: 'new', entry: this.state.publications[key] }
  }

  async markPosted(key, commentId) {
    const entry = this.state.publications[key]
    if (!entry) throw new Error('publication was not reserved')
    entry.status = 'posted'
    entry.commentId = Number(commentId) || undefined
    entry.at = new Date().toISOString()
    await this.save()
  }
}
