import { describe, expect, it } from 'bun:test'
import {
  isArchivedSessionWorkspacePath,
  isNetworkSharePath,
  shouldNotifyForWatchFilename,
  shouldSkipWatchedPath,
} from './workspace-watcher-utils'

describe('shouldNotifyForWatchFilename', () => {
  it('refreshes only Git metadata that changes diff state', () => {
    expect(shouldNotifyForWatchFilename('.git/FETCH_HEAD')).toBe(false)
    expect(shouldNotifyForWatchFilename('.git/objects/pack/pack-a.idx')).toBe(false)
    expect(shouldNotifyForWatchFilename('.git/index')).toBe(true)
    expect(shouldNotifyForWatchFilename('.git/HEAD')).toBe(true)
    expect(shouldNotifyForWatchFilename('node_modules/.cache/index')).toBe(false)
    expect(shouldNotifyForWatchFilename('src\\components\\Button.tsx')).toBe(true)
  })

  it('ignores Python, test and build cache directories', () => {
    const noisyPaths = [
      '.venv/lib/python3.12/site-packages/pkg.py',
      'venv/Lib/site-packages/pkg.py',
      '.tox/py312/lib/pkg.py',
      '.nox/tests/lib/pkg.py',
      '__pypackages__/3.12/lib/pkg.py',
      '.pytest_cache/v/cache/lastfailed',
      '.mypy_cache/3.12/pkg.meta.json',
      '.ruff_cache/0.8.0/cache',
      '.hypothesis/examples/example.db',
      '.gradle/caches/modules-2/metadata.bin',
    ]

    for (const path of noisyPaths) {
      expect(shouldNotifyForWatchFilename(path)).toBe(false)
    }
  })

  it('keeps generic coverage and target directories observable', () => {
    expect(shouldNotifyForWatchFilename('coverage/lcov.info')).toBe(true)
    expect(shouldNotifyForWatchFilename('target/debug/generated.rs')).toBe(true)
  })

  it('normalizes Buffer filenames before filtering', () => {
    expect(shouldNotifyForWatchFilename(Buffer.from('.git/index'))).toBe(true)
    expect(shouldNotifyForWatchFilename(Buffer.from('src/file.ts'))).toBe(true)
  })

  it('ignores events without a filename instead of bypassing the noise filter', () => {
    expect(shouldNotifyForWatchFilename(null)).toBe(false)
  })
})

describe('isNetworkSharePath（网络盘隔离）', () => {
  it('recognizes Windows UNC and device-namespace paths', () => {
    expect(isNetworkSharePath('\\\\nas01\\projects\\repo', { platform: 'win32' })).toBe(true)
    expect(isNetworkSharePath('\\\\?\\UNC\\nas01\\projects\\repo', { platform: 'win32' })).toBe(true)
    expect(isNetworkSharePath('D:\\projects\\repo', { platform: 'win32' })).toBe(false)
  })

  it('treats WSL, removable and macOS volume mounts as network or removable volumes', () => {
    expect(isNetworkSharePath('/mnt/c/Users/dev/project', { platform: 'linux' })).toBe(true)
    expect(isNetworkSharePath('/mnt/nas/team-project', { platform: 'linux' })).toBe(true)
    expect(isNetworkSharePath('/run/media/user/usb/project', { platform: 'linux' })).toBe(true)
    expect(isNetworkSharePath('/Volumes/T7/project', { platform: 'darwin' })).toBe(true)
    expect(isNetworkSharePath('/Users/dev/project', { platform: 'darwin' })).toBe(false)
  })

  it('honors explicitly registered network roots such as mapped drives', () => {
    expect(isNetworkSharePath('Z:\\work\\repo', {
      platform: 'win32',
      networkRoots: ['z:/work'],
    })).toBe(true)
    expect(isNetworkSharePath('C:\\work\\repo', {
      platform: 'win32',
      networkRoots: ['z:/work'],
    })).toBe(false)
  })
})

describe('shouldSkipWatchedPath（观察黑名单）', () => {
  it('skips archived project roots and everything below them', () => {
    const archivedRoots = ['/home/user/proma/agent-workspaces/legacy']

    expect(shouldSkipWatchedPath('/home/user/proma/agent-workspaces/legacy', { archivedRoots })).toBe(true)
    expect(shouldSkipWatchedPath('/home/user/proma/agent-workspaces/legacy/session-1/note.md', { archivedRoots })).toBe(true)
    expect(shouldSkipWatchedPath('/home/user/proma/agent-workspaces/active/session-2/note.md', { archivedRoots })).toBe(false)
  })

  it('skips network volumes but keeps local paths observable', () => {
    expect(shouldSkipWatchedPath('\\\\nas\\share\\repo', { platform: 'win32' })).toBe(true)
    expect(shouldSkipWatchedPath('/mnt/nas/repo', { platform: 'linux' })).toBe(true)
    expect(shouldSkipWatchedPath('/home/user/repo', { platform: 'linux' })).toBe(false)
  })

  it('keeps network paths observable when isolation is disabled', () => {
    expect(shouldSkipWatchedPath('/mnt/nas/repo', {
      platform: 'linux',
      isolateNetworkDrives: false,
    })).toBe(false)
  })

  it('returns false for empty input instead of guessing', () => {
    expect(shouldSkipWatchedPath('', { archivedRoots: ['/a'] })).toBe(false)
  })
})

describe('isArchivedSessionWorkspacePath', () => {
  it('matches only the session segment of workspace-relative paths', () => {
    const archived = new Set(['session-archived'])

    expect(isArchivedSessionWorkspacePath('project-a/session-archived/file.ts', archived)).toBe(true)
    expect(isArchivedSessionWorkspacePath('project-a/session-active/file.ts', archived)).toBe(false)
    expect(isArchivedSessionWorkspacePath('project-a/mcp.json', archived)).toBe(false)
    expect(isArchivedSessionWorkspacePath('session-archived', archived)).toBe(false)
  })

  it('is cheap when no session is archived', () => {
    expect(isArchivedSessionWorkspacePath('project-a/session-1/file.ts', new Set())).toBe(false)
  })
})
