import type { ParsedAgentStatusPayload } from '../../../agent-status/contracts/agent-status-types'
import { mainAgentTurnInterrupted } from '../../../agent-status/lifecycle/agent-lead-status-fold'
import type { HookListenerState } from '../../listener-state'
import {
  codexRosterToSnapshots,
  finishCodexSubagent,
  seedCodexSubagentRoster,
  type CodexSubagentRoster
} from './codex-subagent-roster'
import {
  codexCompatibleStateKey,
  codexLeadOutcomeForEvent,
  codexLeadStateForHookEvent,
  codexMainAgentStatusForPayload,
  getOrCreateCodexSubagentRoster,
  resolveCodexPaneStatus,
  seedCodexStateFromSnapshot,
  setCodexMainAgentTurnState,
  type CodexCompatibleAgentType
} from './codex-state'

/** Which children an unlabelled relayed poll may retire by omitting them. */
export type CodexRemoteRosterAuthority = {
  /** Current relay connection session; a restarted guest rebuilds only part of its roster. */
  relaySession: string
  /** The relay shed the roster to fit a frame, so an absent list proves nothing. */
  rosterShed: boolean
}

/** Retire children the current relay session listed but this poll no longer does. */
function pruneCodexRosterFromRemotePoll(
  roster: CodexSubagentRoster,
  payload: ParsedAgentStatusPayload,
  authority: CodexRemoteRosterAuthority
): void {
  // Aggregate done means the guest has no live children, even when its roster was shed.
  if (!payload.subagents && authority.rosterShed && payload.state !== 'done') {
    return
  }
  const listedIds = new Set(payload.subagents?.map((child) => child.id))
  for (const [id, child] of roster) {
    if (child.reportedBy === authority.relaySession && !listedIds.has(id)) {
      roster.delete(id)
    }
  }
}

/** Why: relay restarts lose lead/roster state; merge child events into main's longer-lived cache. */
export function reconcileRemoteCodexState(
  state: HookListenerState,
  paneKey: string,
  eventName: string | undefined,
  agentId: string | undefined,
  payload: ParsedAgentStatusPayload,
  previous: ParsedAgentStatusPayload | undefined,
  agentType: CodexCompatibleAgentType = 'codex',
  remoteRosterAuthority?: CodexRemoteRosterAuthority
): ParsedAgentStatusPayload {
  const key = codexCompatibleStateKey(paneKey, agentType)
  if (previous?.agentType === agentType) {
    seedCodexStateFromSnapshot(state, paneKey, previous, agentType)
  } else {
    seedCodexStateFromSnapshot(state, paneKey, payload, agentType)
  }

  // Why: older relays send child identity without roster snapshots; keep their already-normalized aggregate authoritative.
  if (agentId && !payload.subagents && !state.codexSubagentRosterByPaneKey.has(key)) {
    return payload
  }
  const roster = getOrCreateCodexSubagentRoster(state, paneKey, agentType)
  if (payload.subagents) {
    seedCodexSubagentRoster(roster, payload.subagents, remoteRosterAuthority?.relaySession)
  }
  // Polls restate the last hook's child attribution, so agentId does not narrow the guest's roster.
  if (!eventName && payload.mainAgent && remoteRosterAuthority) {
    pruneCodexRosterFromRemotePoll(roster, payload, remoteRosterAuthority)
  }
  if (agentId) {
    if (eventName === 'SubagentStop') {
      finishCodexSubagent(roster, agentId)
    }
  } else {
    const leadState = codexLeadStateForHookEvent(
      eventName,
      payload.state,
      payload.toolName,
      payload.mainAgent?.state
    )
    if (eventName === 'SessionStart' || (eventName === 'Stop' && !payload.subagents)) {
      roster.clear()
    }
    if (leadState) {
      const previousLead = state.codexLeadStateByPaneKey.get(key)
      setCodexMainAgentTurnState(state, key, {
        state: leadState,
        ...codexLeadOutcomeForEvent(eventName, previousLead, leadState),
        ...(eventName === 'UserPromptSubmit' && payload.mainAgent?.state === 'working'
          ? { stateStartedAt: payload.mainAgent.stateStartedAt }
          : {}),
        model: payload.model ?? previousLead?.model
      })
    }
  }

  if (!eventName && !agentId && payload.mainAgent && payload.mainAgent.state !== 'blocked') {
    setCodexMainAgentTurnState(state, key, {
      ...payload.mainAgent,
      state: payload.mainAgent.state,
      model: payload.model ?? state.codexLeadStateByPaneKey.get(key)?.model
    })
  }
  const lead = state.codexLeadStateByPaneKey.get(key)
  if (!lead) {
    return payload
  }
  const resolution = resolveCodexPaneStatus(state, paneKey, lead, agentType)
  // Child hooks often omit root prompts; keep the last label across relay restarts.
  const prompt =
    agentId && payload.prompt.length === 0 && previous?.agentType === agentType
      ? previous.prompt
      : payload.prompt
  return {
    ...payload,
    prompt,
    state: resolution.stateName,
    workingMode: resolution.workingMode,
    interrupted:
      resolution.stateName === 'done' && mainAgentTurnInterrupted(lead) ? true : undefined,
    model: lead.model ?? payload.model,
    subagents: codexRosterToSnapshots(roster),
    // Why: main's cache outlives a relay restart, so it is the main agent fact for a relayed row too.
    mainAgent: codexMainAgentStatusForPayload(lead)
  }
}
