import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentCompletionCoordinator } from './agent-completion-coordinator'
import { resetAgentCompletionCoordinatorIdentitiesForTest } from './agent-completion-identity-store'

describe('agent completion reconnect replay identity', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterEach(() => {
    resetAgentCompletionCoordinatorIdentitiesForTest()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('ignores delivery-time changes while preserving genuinely new done turns', () => {
    const dispatchCompletion = vi.fn()
    const coordinator = createAgentCompletionCoordinator({
      paneKey: 'tab-1:leaf-1',
      getPtyId: () => 'pty-1',
      inspectProcess: vi.fn(async () => ({ foregroundProcess: null, hasChildProcesses: false })),
      dispatchCompletion,
      isLive: () => true
    })
    const completedTurn = {
      state: 'done' as const,
      prompt: 'finish the task',
      agentType: 'claude' as const,
      stateStartedAt: 1_800_000_000_000
    }

    coordinator.observeHookStatus(completedTurn)
    for (let reconnect = 1; reconnect <= 12; reconnect += 1) {
      vi.advanceTimersByTime(5_000)
      coordinator.observeHookStatus(completedTurn)
    }
    expect(dispatchCompletion).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(5_000)
    coordinator.observeHookStatus({
      ...completedTurn,
      stateStartedAt: 1_800_000_100_000
    })

    expect(dispatchCompletion).toHaveBeenCalledTimes(2)
  })

  it.each(['waiting', 'blocked'] as const)(
    'deduplicates replayed %s attention while preserving a new turn',
    (state) => {
      const dispatchAttention = vi.fn()
      const coordinator = createAgentCompletionCoordinator({
        paneKey: 'tab-1:leaf-1',
        getPtyId: () => 'pty-1',
        inspectProcess: vi.fn(),
        dispatchCompletion: vi.fn(),
        dispatchAttention,
        isLive: () => true
      })
      const attentionTurn = {
        state,
        prompt: 'approve the action',
        agentType: 'claude' as const,
        toolName: 'Bash',
        toolInput: 'git status',
        stateStartedAt: 1_800_000_000_000
      }

      coordinator.observeHookStatus(attentionTurn)
      for (let reconnect = 1; reconnect <= 12; reconnect += 1) {
        vi.advanceTimersByTime(5_000)
        coordinator.observeHookStatus(attentionTurn)
      }
      expect(dispatchAttention).toHaveBeenCalledTimes(1)

      coordinator.observeHookStatus({
        ...attentionTurn,
        stateStartedAt: 1_800_000_100_000
      })

      expect(dispatchAttention).toHaveBeenCalledTimes(2)
    }
  )
})
