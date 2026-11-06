import type * as pty from 'node-pty'
import * as foreground from '../../providers/foreground/pty-confirmation'
import { recognizeAgentProcess } from '../../../shared/agent-status/process/agent-process-recognition'
import { shouldCachePtyForeground } from './spawn-file-foreground-process'
import type { AgentForegroundAnchor, CachedAgentForeground } from './pty-foreground-tracker-types'

export async function confirmPtyForegroundProcess(
  args: {
    process: pty.IPty
    contextPaths: string[]
    staticName: boolean
    isDead: () => boolean
    fallbackProcess: () => string | null
    cachedAgent: () => CachedAgentForeground | null
    cacheAgent: (
      processName: string,
      found: AgentForegroundAnchor | null,
      identifiedAt: number
    ) => void
    clearAgent: () => void
  },
  context?: { decision?: boolean }
): Promise<string | null> {
  if (args.isDead() || !args.process.pid) {
    return null
  }
  const decision = process.platform === 'win32' && context?.decision === true
  const anchor = args.cachedAgent()
  try {
    const fallbackProcess = args.fallbackProcess()
    if (!foreground.shouldConfirmPtyForeground(fallbackProcess, decision)) {
      return fallbackProcess
    }
    const lookupStartedAt = Date.now()
    const { resolution, processName: name } = await foreground.confirmFreshPtyForeground({
      process: args.process,
      fallbackProcess,
      contextPaths: args.contextPaths,
      decision,
      anchor,
      anchorAt: anchor?.refreshedAt
    })
    if (args.isDead()) {
      return null
    }
    if (!resolution.available && !decision) {
      return null
    }
    const recognized = recognizeAgentProcess(resolution.processName)
    const processName = decision ? name : (recognized?.processName ?? resolution.processName)
    const cacheName = decision ? (recognized?.processName ?? null) : processName
    if (
      resolution.available &&
      shouldCachePtyForeground(cacheName, decision ? false : args.staticName)
    ) {
      args.cacheAgent(cacheName, resolution, lookupStartedAt)
    } else if (!decision || processName !== anchor?.processName) {
      args.clearAgent()
    }
    return processName
  } catch {
    return null
  }
}
