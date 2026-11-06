import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type NativeProcessRow = {
  pid: number
  ppid: number
  name: string
  command: string
  creationTimeMs?: number
}

type PsRow = {
  pid: number
  ppid: number
  stat: string
  command: string
}

const host = vi.hoisted<{ windowsRows: NativeProcessRow[]; psRows: PsRow[] }>(() => ({
  windowsRows: [],
  psRows: []
}))

vi.mock('../windows/windows-process-table', () => ({
  readWindowsProcessTable: async () => host.windowsRows,
  readWindowsProcessTableFresh: async () => host.windowsRows
}))
vi.mock('../../shared/process-observation/tables/process-table-snapshot-reader', () => ({
  getProcessTableSnapshot: async () => host.psRows,
  getFreshProcessTableSnapshot: async () => host.psRows,
  getFreshShellForegroundSnapshot: async () => host.psRows,
  getStrictProcessTableSnapshot: async () => host.psRows
}))

import {
  resolveAgentForegroundProcess,
  resolveAgentForegroundProcessWithAvailability
} from './foreground/agent-process'

const SHELL_ROW = {
  pid: 100,
  ppid: 99,
  name: 'powershell.exe',
  command: 'powershell.exe'
}

const PS_SHELL_ROW = { pid: 100, ppid: 99, stat: 'S', command: 'zsh' }

describe('TraeX foreground process evidence', () => {
  let platform: PropertyDescriptor | undefined

  beforeEach(() => {
    host.windowsRows = []
    host.psRows = []
    platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
  })

  afterEach(() => {
    if (platform) {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('requires command-line evidence on POSIX', async () => {
    host.psRows = [PS_SHELL_ROW, { pid: 101, ppid: 100, stat: 'S+', command: 'traex -p ultra' }]
    await expect(resolveAgentForegroundProcess(100, 'traex')).resolves.toBe('traex')

    host.psRows = [PS_SHELL_ROW, { pid: 101, ppid: 100, stat: 'S+', command: 'traex app-server' }]
    await expect(resolveAgentForegroundProcess(100, 'traex')).resolves.toBeNull()
  })

  it('does not restore a recognized fallback missing from a fresh scan', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    host.windowsRows = [SHELL_ROW]

    await expect(
      resolveAgentForegroundProcessWithAvailability(100, 'droid', {
        fresh: true,
        forceProcessScan: true
      })
    ).resolves.toEqual({ available: true, processName: null })
  })

  it('recognizes an interactive command on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    host.windowsRows = [
      SHELL_ROW,
      { pid: 101, ppid: 100, name: 'traex.exe', command: 'traex -p ultra' }
    ]

    await expect(resolveAgentForegroundProcess(100, 'traex.exe')).resolves.toBe('traex')
  })

  it('rejects a background command on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    host.windowsRows = [
      SHELL_ROW,
      { pid: 101, ppid: 100, name: 'traex.exe', command: 'traex app-server' }
    ]

    await expect(resolveAgentForegroundProcessWithAvailability(100, 'traex.exe')).resolves.toEqual({
      available: true,
      processName: null
    })
  })

  it('rejects an unreadable Windows command line', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    host.windowsRows = [SHELL_ROW, { pid: 101, ppid: 100, name: 'traex.exe', command: '' }]

    await expect(resolveAgentForegroundProcessWithAvailability(100, 'traex.exe')).resolves.toEqual({
      available: true,
      processName: null
    })
  })
})
