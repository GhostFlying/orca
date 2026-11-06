import type { AgentMainAgentStatus } from '../../../agent-status/lifecycle/main-agent-status'
import type { ParsedAgentStatusPayload } from '../../../agent-status/contracts/agent-status-types'
import { isAskUserQuestionTool } from '../../../agent-status/lifecycle/agent-question-answered-intent'
import { CODEX_ASYNC_QUESTION_TOOL } from '../../../native-chat/input/questions/codex-async-question-input'
import {
  continueMainAgentStatus,
  foldAgentLeadStatus,
  type AgentLeadStatusResolution
} from '../../../agent-status/lifecycle/agent-lead-status-fold'
import {
  codexRosterChildWorkLiveness,
  seedCodexSubagentRoster,
  type CodexSubagentRoster
} from './codex-subagent-roster'
import {
  createCodexSubagentTranscriptState,
  hasTrackedCodexTranscriptSubagents,
  type CodexSubagentTranscriptState
} from './codex-subagent-transcript'
import type { HookListenerState } from '../../listener-state'
import { parentReadDeferred } from './codex-rollout-prefetch-scope'
import type { CodexLeadTurnState } from '../../main-agent-turn-state'

export type CodexCompatibleAgentType = 'codex' | 'trae' | 'traex'

/** Pipeline agent type for hook sources; TraeX shares the Codex pipeline with its own state key. */
export type CodexHookAgentType = CodexCompatibleAgentType

export function isCodexCompatibleAgentType(value: unknown): value is CodexCompatibleAgentType {
  return value === 'codex' || value === 'trae' || value === 'traex'
}

/** Trae/TraeX share the Codex pipeline but keep their own per-pane state beside Codex's. */
export function codexCompatibleStateKey(
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): string {
  return agentType === 'codex' ? paneKey : `${paneKey}\0${agentType}`
}

export function getOrCreateCodexSubagentRoster(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): CodexSubagentRoster {
  const key = codexCompatibleStateKey(paneKey, agentType)
  let roster = state.codexSubagentRosterByPaneKey.get(key)
  if (!roster) {
    roster = new Map()
    state.codexSubagentRosterByPaneKey.set(key, roster)
  }
  return roster
}

export function getOrCreateCodexSubagentTranscriptState(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): CodexSubagentTranscriptState {
  const key = codexCompatibleStateKey(paneKey, agentType)
  let transcriptState = state.codexSubagentTranscriptByPaneKey.get(key)
  if (!transcriptState) {
    transcriptState = createCodexSubagentTranscriptState()
    state.codexSubagentTranscriptByPaneKey.set(key, transcriptState)
  }
  return transcriptState
}

export function hasCodexTranscriptSubagents(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): boolean {
  return hasTrackedCodexTranscriptSubagents(
    state.codexSubagentTranscriptByPaneKey.get(codexCompatibleStateKey(paneKey, agentType))
  )
}

/**
 * Whether a replayed hook left rollout work only the transcript poll can do: a child whose path is
 * unresolved, or a parent read the replay scope gave up on. A stale root-only row would otherwise
 * poll a dead rollout forever.
 */
export function codexReplayLeftTranscriptWork(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): boolean {
  const subagents = state.codexSubagentTranscriptByPaneKey
    .get(codexCompatibleStateKey(paneKey, agentType))
    ?.subagents.values()
  return parentReadDeferred() || [...(subagents ?? [])].some((child) => !child.filePath)
}

/** The only writer of the root record; the root's clock keeps continuity across same-state writes. */
export function setCodexMainAgentTurnState(
  state: HookListenerState,
  paneKey: string,
  next: Omit<CodexLeadTurnState, 'stateStartedAt' | 'turnId'> & {
    stateStartedAt?: number
    /** Omitted keeps the current turn; null starts a turn Codex sent no id for. */
    turnId?: string | null
  },
  now = Date.now()
): CodexLeadTurnState {
  const previous = state.codexLeadStateByPaneKey.get(paneKey)
  const continued = continueMainAgentStatus(previous, next, now)
  const turnId = next.turnId === null ? undefined : (next.turnId ?? previous?.turnId)
  const sessionId = next.sessionId ?? previous?.sessionId
  const record: CodexLeadTurnState = {
    state: next.state,
    ...(continued.outcome ? { outcome: continued.outcome } : {}),
    stateStartedAt: continued.stateStartedAt,
    model: next.model,
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {})
  }
  state.codexLeadStateByPaneKey.set(paneKey, record)
  return record
}

/** Interrupt records cancellation; late Stops restate the ended turn's verdict until a new turn clears it. */
export function codexLeadOutcomeForEvent(
  eventName: unknown,
  previous: CodexLeadTurnState | undefined,
  nextState: CodexLeadTurnState['state']
): Pick<CodexLeadTurnState, 'outcome'> {
  if (eventName === 'Interrupt') {
    return { outcome: 'cancellation' }
  }
  return nextState === 'done' && previous?.state === 'done' && previous.outcome
    ? { outcome: previous.outcome }
    : {}
}

/** The combined row state for a Codex pane: the root record and its roster through the same
 *  fold every other lane uses. */
export function resolveCodexPaneStatus(
  state: HookListenerState,
  paneKey: string,
  record: Pick<CodexLeadTurnState, 'state'>,
  agentType: CodexCompatibleAgentType = 'codex'
): AgentLeadStatusResolution {
  return foldAgentLeadStatus({
    leadState: record.state,
    childWorkLiveness: codexRosterChildWorkLiveness(
      state.codexSubagentRosterByPaneKey.get(codexCompatibleStateKey(paneKey, agentType))
    )
  })
}

/** The `mainAgent` fact a Codex row publishes, straight from the root record. */
export function codexMainAgentStatusForPayload(
  record: CodexLeadTurnState | undefined
): AgentMainAgentStatus | undefined {
  return record
    ? {
        state: record.state,
        ...(record.state === 'done' && record.outcome ? { outcome: record.outcome } : {}),
        stateStartedAt: record.stateStartedAt
      }
    : undefined
}

export function seedCodexStateFromSnapshot(
  state: HookListenerState,
  paneKey: string,
  payload: Pick<ParsedAgentStatusPayload, 'model' | 'state' | 'subagents' | 'mainAgent'>,
  agentType: CodexCompatibleAgentType = 'codex'
): void {
  const key = codexCompatibleStateKey(paneKey, agentType)
  const snapshots = payload.subagents ?? []
  if (snapshots.length > 0 && !state.codexSubagentRosterByPaneKey.has(key)) {
    seedCodexSubagentRoster(getOrCreateCodexSubagentRoster(state, paneKey, agentType), snapshots)
  }
  if (!state.codexLeadStateByPaneKey.has(key)) {
    const mainAgent = payload.mainAgent
    // Restarted relay child hooks lack root model; seed from durable mainAgent, inferring only for older rows.
    if (mainAgent && mainAgent.state !== 'blocked') {
      setCodexMainAgentTurnState(state, key, {
        state: mainAgent.state,
        ...(mainAgent.outcome ? { outcome: mainAgent.outcome } : {}),
        stateStartedAt: mainAgent.stateStartedAt,
        model: payload.model
      })
      return
    }
    setCodexMainAgentTurnState(state, key, {
      // Aggregate child waiting does not prove the root waited.
      state:
        payload.state === 'done'
          ? 'done'
          : payload.state === 'waiting' &&
              !snapshots.some((snapshot) => snapshot.state === 'waiting')
            ? 'waiting'
            : 'working',
      model: payload.model
    })
  }
}

/** Sync the Codex lead record when the server infers an interrupt, so delayed child events cannot restore stale working state. */
export function markCodexLeadTurnInterrupted(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType = 'codex'
): void {
  const key = codexCompatibleStateKey(paneKey, agentType)
  const lead = state.codexLeadStateByPaneKey.get(key)
  setCodexMainAgentTurnState(state, key, {
    state: 'done',
    outcome: 'cancellation',
    model: lead?.model
  })
}

/** The root state a Codex hook event implies; auto-allowed request_user_input still blocks on PreToolUse (Codex 0.145+). */
export function codexHookEventState(
  eventName: unknown,
  toolName: string | undefined
): CodexLeadTurnState['state'] | undefined {
  switch (eventName) {
    case 'Stop':
    case 'Interrupt':
    case 'SessionStart':
      return 'done'
    case 'PermissionRequest':
      return 'waiting'
    case 'PreToolUse':
      return isAskUserQuestionTool(toolName) ? 'waiting' : 'working'
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return 'working'
    default:
      return undefined
  }
}

export function codexLeadStateForHookEvent(
  eventName: string | undefined,
  normalizedState?: ParsedAgentStatusPayload['state'],
  toolName?: string,
  hostLeadState?: AgentMainAgentStatus['state']
): CodexLeadTurnState['state'] | undefined {
  // Preserve execution-host reviewer ownership; event names alone would turn every relayed approval into waiting.
  if (eventName === 'PermissionRequest' && normalizedState === 'working') {
    return 'working'
  }
  // The execution host tracks Codex's async questions; its waiting lead outlasts the events around it.
  // An approval can cover the question and the tool name outlive it, so trust it only without that lead.
  if (
    normalizedState === 'waiting' &&
    (hostLeadState ? hostLeadState === 'waiting' : toolName === CODEX_ASYNC_QUESTION_TOOL)
  ) {
    return 'waiting'
  }
  return codexHookEventState(eventName, toolName)
}

/** Drop a disconnected pane's codex-compatible lead and children; a replacement process may reuse the pane. */
export function clearCodexCompatibleState(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType
): void {
  const key = codexCompatibleStateKey(paneKey, agentType)
  state.codexSubagentRosterByPaneKey.delete(key)
  state.codexSubagentTranscriptByPaneKey.delete(key)
  state.codexLeadStateByPaneKey.delete(key)
}
