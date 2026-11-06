import {
  normalizeAgentStatusPayload,
  type ParsedAgentStatusPayload
} from '../../../agent-status/contracts/agent-status-types'
import {
  mainAgentTurnInterrupted,
  type AgentLeadStatusResolution
} from '../../../agent-status/lifecycle/agent-lead-status-fold'
import { codexRosterToSnapshots } from './codex-subagent-roster'
import type { HookListenerState } from '../../listener-state'
import { resolvePrompt, resolveToolState } from '../../prompt-fields'
import { extractToolFields, isNewTurnEvent } from '../../provider-event-routing'
import {
  codexMainAgentStatusForPayload,
  codexCompatibleStateKey,
  resolveCodexPaneStatus,
  type CodexHookAgentType
} from './codex-state'
import { codexWaitBesideQuestion, pendingCodexAsyncQuestion } from './codex-async-questions'

export function buildCodexStatusPayload(
  state: HookListenerState,
  eventName: unknown,
  promptText: string,
  paneKey: string,
  hookPayload: Record<string, unknown>,
  options: AgentLeadStatusResolution & {
    updateLead: boolean
    sessionBoundary?: true
    reviewerOwnsApproval?: boolean
  },
  agentType: CodexHookAgentType = 'codex'
): ParsedAgentStatusPayload | null {
  const stateKey = codexCompatibleStateKey(paneKey, agentType)
  const reviewed = options.reviewerOwnsApproval === true
  const snapshot = options.updateLead
    ? (codexWaitBesideQuestion(state, stateKey, eventName, hookPayload, reviewed) ??
      resolveToolState(state, stateKey, extractToolFields(agentType, eventName, hookPayload), {
        resetOnNewTurn: isNewTurnEvent(agentType, eventName)
      }))
    : (state.lastToolByPaneKey.get(stateKey) ?? {})
  const lead = state.codexLeadStateByPaneKey.get(stateKey)
  // A human's approval or blocking question on screen wins; otherwise a waiting row shows the open async question.
  const asyncQuestion =
    options.stateName === 'waiting' && !snapshot.interactivePrompt
      ? pendingCodexAsyncQuestion(state, stateKey)
      : undefined

  return normalizeAgentStatusPayload({
    state: options.stateName,
    workingMode: options.workingMode,
    sessionBoundary: options.sessionBoundary,
    prompt: resolvePrompt(state, stateKey, promptText, {
      resetOnNewTurn: options.updateLead && isNewTurnEvent(agentType, eventName)
    }),
    agentType,
    model: lead?.model,
    toolName: asyncQuestion?.toolName ?? snapshot.toolName,
    // The snapshot's input belongs to whatever tool runs now, not the question.
    toolInput: asyncQuestion ? asyncQuestion.title : snapshot.toolInput,
    interactivePrompt: asyncQuestion?.prompt ?? snapshot.interactivePrompt,
    lastAssistantMessage: snapshot.lastAssistantMessage,
    lastAssistantMessageIsToolOutput: snapshot.lastAssistantMessageIsToolOutput,
    interrupted: mainAgentTurnInterrupted(lead),
    subagents: codexRosterToSnapshots(state.codexSubagentRosterByPaneKey.get(stateKey)),
    mainAgent: codexMainAgentStatusForPayload(lead)
  })
}

export function buildCodexChildDrivenStatusPayload(
  state: HookListenerState,
  eventName: unknown,
  paneKey: string,
  hookPayload: Record<string, unknown>,
  agentType: CodexHookAgentType = 'codex'
): ParsedAgentStatusPayload | null {
  // Why: a child event before any root event means the root is mid-turn; nothing else spawns.
  const lead = state.codexLeadStateByPaneKey.get(codexCompatibleStateKey(paneKey, agentType)) ?? {
    state: 'working' as const
  }
  return buildCodexStatusPayload(
    state,
    eventName,
    '',
    paneKey,
    hookPayload,
    {
      ...resolveCodexPaneStatus(state, paneKey, lead, agentType),
      updateLead: false
    },
    agentType
  )
}
