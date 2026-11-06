import {
  normalizeAgentStatusPayload,
  type ParsedAgentStatusPayload
} from '../../../agent-status/contracts/agent-status-types'
import {
  sameAgentStatusSessionOwner,
  sameAgentStatusTerminalOwner
} from '../../../agent-status/identity/agent-status-terminal-owner'
import type { AgentLeadStatusResolution } from '../../../agent-status/lifecycle/agent-lead-status-fold'
import { codexRosterToSnapshots, type CodexSubagentRoster } from './codex-subagent-roster'
import type { AgentHookEventPayload } from '../../listener-event'
import type { HookListenerState } from '../../listener-state'
import {
  codexCompatibleStateKey,
  codexMainAgentStatusForPayload,
  isCodexCompatibleAgentType,
  markCodexLeadTurnInterrupted,
  resolveCodexPaneStatus,
  seedCodexStateFromSnapshot,
  setCodexMainAgentTurnState,
  type CodexCompatibleAgentType
} from './codex-state'
import {
  reconcileRemoteCodexState,
  type CodexRemoteRosterAuthority
} from './codex-remote-state-reconcile'
import { retainCodexRootObservation } from '../codex-root-observation'
import { retireCodexPaneTranscripts } from './codex-pane-transcript-retirement'
import { settleRetiredRolloutReads } from './codex-rollout-async-reads'

/** Only a definite root replacement excludes an execution host's previous turn facts. */
export function previousCodexTurnContext<T extends AgentHookEventPayload>(
  previous: T | undefined,
  event: AgentHookEventPayload
): T | undefined {
  return isCodexCompatibleAgentType(event.payload.agentType) &&
    event.hookEventName === 'SessionStart' &&
    event.toolAgentId === undefined &&
    event.providerSessionOnly !== true &&
    (previous?.payload.agentType !== event.payload.agentType ||
      !sameAgentStatusSessionOwner(previous, event))
    ? undefined
    : previous
}

function clearCodexSessionState(
  state: HookListenerState,
  paneKey: string,
  agentType: CodexCompatibleAgentType
): void {
  const key = codexCompatibleStateKey(paneKey, agentType)
  state.codexAsyncQuestionsByPaneKey.delete(key)
  retireCodexPaneTranscripts(state, key)
  state.codexLeadStateByPaneKey.delete(key)
}

function isCodexChildSessionStart(
  start: { sessionId?: string; agentId?: string },
  roster: CodexSubagentRoster | undefined,
  snapshot?: ParsedAgentStatusPayload
): boolean {
  return Boolean(
    start.agentId ||
    (start.sessionId &&
      (roster?.has(start.sessionId) ??
        snapshot?.subagents?.some((child) => child.id === start.sessionId)))
  )
}

export function applyCodexSessionStart(
  state: HookListenerState,
  paneKey: string,
  start: { sessionId?: string; source?: string; agentId?: string; model?: string },
  agentType: CodexCompatibleAgentType = 'codex'
): (AgentLeadStatusResolution & { updateLead: boolean; sessionBoundary?: true }) | null {
  const key = codexCompatibleStateKey(paneKey, agentType)
  const lead = state.codexLeadStateByPaneKey.get(key)
  if (isCodexChildSessionStart(start, state.codexSubagentRosterByPaneKey.get(key))) {
    return null
  }
  const idleSource =
    start.source === 'startup' ||
    start.source === 'resume' ||
    start.source === 'clear' ||
    start.source === 'fork'
  // Compaction and unknown starts restate existing work, never open a turn.
  if (start.source === 'compact' || (!idleSource && lead && lead.state !== 'done')) {
    const record =
      lead ??
      setCodexMainAgentTurnState(state, key, {
        state: 'done',
        sessionId: start.sessionId,
        model: start.model
      })
    const resolution = resolveCodexPaneStatus(state, paneKey, record, agentType)
    return {
      ...resolution,
      updateLead: false,
      ...(resolution.stateName === 'done' ? { sessionBoundary: true } : {})
    }
  }
  clearCodexSessionState(state, paneKey, agentType)
  setCodexMainAgentTurnState(state, key, {
    state: 'done',
    sessionId: start.sessionId,
    model: start.model
  })
  return { stateName: 'done', updateLead: true, sessionBoundary: true }
}

/** A refused/cancelled working turn ends its lead turn so a later child cannot reopen it. */
export function interruptCodexCompatibleTurn(
  state: HookListenerState,
  event: AgentHookEventPayload
): void {
  if (isCodexCompatibleAgentType(event.payload.agentType) && event.payload.state === 'working') {
    markCodexLeadTurnInterrupted(state, event.paneKey, event.payload.agentType)
  }
}

/** Correct session-only evidence before an older relay's working payload can seed the root. */
export function reconcileCodexStatusEvent(
  state: HookListenerState,
  event: AgentHookEventPayload,
  previous: (AgentHookEventPayload & { stateStartedAt?: number }) | undefined,
  remoteRosterAuthority?: CodexRemoteRosterAuthority
): AgentHookEventPayload | null {
  const agentType = event.payload.agentType
  event = retainCodexRootObservation(state, event, previous)
  if (
    (!event.connectionId && event.hookEventName) ||
    !isCodexCompatibleAgentType(agentType) ||
    (!event.hookEventName && !event.payload.mainAgent)
  ) {
    return event
  }
  const stateKey = codexCompatibleStateKey(event.paneKey, agentType)
  const replayedStart = event.hookEventName === 'SessionStart' && event.isReplay === true
  if (
    replayedStart &&
    previous?.payload.agentType === agentType &&
    previous.providerSession?.id &&
    previous.providerSession.id === event.providerSession?.id &&
    sameAgentStatusTerminalOwner(previous, event)
  ) {
    // The accepted row can include a desktop-inferred end that the cached host never saw.
    const oldLead = state.codexLeadStateByPaneKey.get(stateKey)
    state.codexLeadStateByPaneKey.delete(stateKey)
    seedCodexStateFromSnapshot(state, event.paneKey, previous.payload, agentType)
    const lead = state.codexLeadStateByPaneKey.get(stateKey)!
    setCodexMainAgentTurnState(state, stateKey, {
      ...lead,
      stateStartedAt:
        previous.payload.mainAgent?.stateStartedAt ??
        previous.stateStartedAt ??
        oldLead?.stateStartedAt,
      sessionId: previous.providerSession.id,
      turnId: oldLead?.sessionId === previous.providerSession.id ? oldLead.turnId : null
    })
    return previous
  }
  let context = previous
  if (event.hookEventName === 'SessionStart' && (replayedStart || !event.hasExplicitPrompt)) {
    const sameOwner =
      previous?.payload.agentType === agentType && sameAgentStatusTerminalOwner(previous, event)
    const roster = sameOwner ? state.codexSubagentRosterByPaneKey.get(stateKey) : undefined
    const sessionId = event.providerSession?.id
    // Classify children before releasing the previous root's roster.
    if (
      isCodexChildSessionStart(
        { sessionId, agentId: event.toolAgentId },
        roster,
        sameOwner ? previous.payload : undefined
      )
    ) {
      return null
    }
    if (
      replayedStart ||
      previous?.payload.agentType !== agentType ||
      !sameAgentStatusSessionOwner(previous, event)
    ) {
      clearCodexSessionState(state, event.paneKey, agentType)
      context = undefined
    }
  }
  const unconfirmedRoot =
    replayedStart ||
    (context?.restoredUnconfirmed &&
      (event.hookEventName === 'SessionStart' || event.toolAgentId !== undefined))
  if (
    event.hookEventName === 'SessionStart' &&
    ((!event.isReplay && !event.hasExplicitPrompt) || (event.isReplay && !event.payload.mainAgent))
  ) {
    if (context?.payload.agentType !== agentType) {
      clearCodexSessionState(state, event.paneKey, agentType)
    } else {
      seedCodexStateFromSnapshot(state, event.paneKey, context.payload, agentType)
      const lead = state.codexLeadStateByPaneKey.get(stateKey)!
      setCodexMainAgentTurnState(state, stateKey, {
        ...lead,
        sessionId: context.providerSession?.id
      })
    }
    const normalizedIdle = event.payload.mainAgent?.state === 'done'
    const start = applyCodexSessionStart(
      state,
      event.paneKey,
      {
        sessionId: event.providerSession?.id,
        agentId: event.toolAgentId,
        source:
          normalizedIdle && event.providerSession?.id === context?.providerSession?.id
            ? 'compact'
            : event.payload.sessionBoundary
              ? 'startup'
              : undefined,
        model: event.payload.model
      },
      agentType
    )
    if (!start) {
      return null
    }
    if (normalizedIdle || (replayedStart && !event.payload.mainAgent)) {
      // Cached children describe their own work; an absent root is only session identity.
      const snapshot = normalizedIdle
        ? event.payload
        : {
            ...event.payload,
            state: start.stateName,
            sessionBoundary: start.sessionBoundary,
            mainAgent: codexMainAgentStatusForPayload(state.codexLeadStateByPaneKey.get(stateKey))
          }
      state.codexSubagentRosterByPaneKey.delete(stateKey)
      settleRetiredRolloutReads(stateKey)
      return {
        ...event,
        restoredUnconfirmed: unconfirmedRoot ? true : undefined,
        payload: reconcileRemoteCodexState(
          state,
          event.paneKey,
          undefined,
          event.toolAgentId,
          snapshot,
          undefined,
          agentType,
          remoteRosterAuthority
        )
      }
    }
    const lead = state.codexLeadStateByPaneKey.get(stateKey)
    return {
      ...event,
      restoredUnconfirmed: unconfirmedRoot ? true : undefined,
      payload: normalizeAgentStatusPayload({
        ...(start.updateLead ? {} : context?.payload),
        state: start.stateName,
        workingMode: start.workingMode,
        agentType,
        prompt: start.updateLead ? '' : (context?.payload.prompt ?? ''),
        model: lead?.model,
        sessionBoundary: start.sessionBoundary,
        mainAgent: codexMainAgentStatusForPayload(lead),
        subagents: codexRosterToSnapshots(state.codexSubagentRosterByPaneKey.get(stateKey))
      })!
    }
  }
  const replacement =
    event.hookEventName === 'SessionStart' &&
    event.hasExplicitPrompt &&
    !event.isReplay &&
    event.providerSession?.id !== context?.providerSession?.id
  if (replacement) {
    clearCodexSessionState(state, event.paneKey, agentType)
    setCodexMainAgentTurnState(state, stateKey, {
      state: 'working',
      sessionId: event.providerSession?.id,
      model: event.payload.model
    })
  }
  return {
    ...event,
    restoredUnconfirmed: unconfirmedRoot ? true : undefined,
    payload: reconcileRemoteCodexState(
      state,
      event.paneKey,
      event.hookEventName === 'SessionStart'
        ? event.isReplay
          ? undefined
          : 'UserPromptSubmit'
        : event.hookEventName,
      event.toolAgentId,
      event.payload,
      replacement ? undefined : context?.payload,
      agentType,
      remoteRosterAuthority
    )
  }
}
