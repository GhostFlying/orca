import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TraeHookService } from '../trae/hook-service'
import { localDiskSftp } from './installation/remote/local-disk-sftp.test-fixture'

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/orca-user-data'
  }
}))

describe('remote Trae hook service installation', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'orca-trae-hooks-'))
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('installs hooks into resolved homes and enables them', async () => {
    const status = await new TraeHookService().installRemote(localDiskSftp(), home, {
      traeHomeDir: join(home, '.config/trae'),
      traeCliHomeDir: join(home, '.cache/traecli')
    })

    expect(status).toMatchObject({
      agent: 'trae',
      state: 'installed',
      configPath: join(home, '.cache/traecli/hooks.json')
    })
    const hooks = JSON.parse(readFileSync(join(home, '.cache/traecli/hooks.json'), 'utf8'))
    expect(hooks.hooks.PermissionRequest[0].hooks[0].command).toContain('trae-hook.sh')
    expect(readFileSync(join(home, '.orca/agent-hooks/trae-hook.sh'), 'utf8')).toContain(
      '/hook/trae'
    )
    expect(readFileSync(join(home, '.config/trae/traecli.toml'), 'utf8')).toContain(
      '[features]\nhooks = true'
    )
  })
})
