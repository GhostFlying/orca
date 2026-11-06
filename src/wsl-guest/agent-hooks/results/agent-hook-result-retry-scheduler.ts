import { ClaudeHelperKillPoller } from '../../../shared/agent-hook-listener/providers/claude/transcripts/claude-helper-kill-poller'
import { isCodexCompatibleAgentType } from '../../../shared/agent-hook-listener/providers/codex/codex-state'
import {
  pollCodexTranscriptStatus,
  readCodexTranscriptPoll,
  type CodexTranscriptPollReads
} from '../../../shared/agent-hook-listener/providers/codex/codex-transcript-poll'
import { RelayTraexRootObserver } from './agent-hook-native-root-observer'
// Retry late transcript results against the same cached event; one owner cancels both timer families before cache teardown.
import { normalizeHookPayload } from '../../../shared/agent-hook-listener/normalization/normalize-hook-payload'
import type { AgentHookEventPayload } from '../../../shared/agent-hook-listener/listener-event'
import type { AgentHookSource } from '../../../shared/agent-hook-listener/transport/agent-hook-relay'
import {
  AgentHookAssistantMessageRetry,
  type AgentHookResultRetryHost
} from './agent-hook-assistant-message-retry'
export type { AgentHookResultRetryHost }
import {
  museHookPollPane,
  museLogOffset,
  nextMusePollDelay,
  shouldPollHookTranscript,
  hookTranscriptWatchPath,
  transcriptPollUpdate
} from '../../../shared/agent-hook-listener/transcript-poll-policy'
import { AgentTranscriptPollScheduler } from '../../../shared/agent-hook-listener/transcripts/agent-transcript-poll-scheduler'
import { ClaudeOwedNotificationExpiryTimers } from '../../../shared/agent-hook-listener/providers/claude/background-tasks/claude-owed-notification-expiry-timers'
import { AgentHookStopTranscriptReads } from './agent-hook-stop-transcript-reads'

const CODEX_SUBAGENT_POLL_MS = 1_000

type TranscriptPoll = {
  source: AgentHookSource
  body: unknown
  original: AgentHookEventPayload
  env?: string
  version?: string
  delayMs?: number
}

function transcriptPollKey(paneKey: string, source: AgentHookSource): string {
  return source === 'codex' ? paneKey : `${paneKey}\0${source}`
}

export class AgentHookResultRetryScheduler extends AgentHookAssistantMessageRetry {
  private readonly nativeRoots: RelayTraexRootObserver
  private transcriptPollScheduler: AgentTranscriptPollScheduler<TranscriptPoll>
  protected host: AgentHookResultRetryHost
  private readonly claudeHelperKills: ClaudeHelperKillPoller
  private claudeOwedNotificationExpiry: ClaudeOwedNotificationExpiryTimers
  readonly stopTranscriptReads: AgentHookStopTranscriptReads

  constructor(host: AgentHookResultRetryHost) {
    super()
    this.host = host
    this.stopTranscriptReads = new AgentHookStopTranscriptReads(
      host,
      this.assistantMessageRetryTimers
    )
    this.claudeHelperKills = new ClaudeHelperKillPoller(host.state, {
      current: (paneKey) => host.state.lastStatusByPaneKey.get(paneKey),
      publish: (event) => {
        host.applyEvent(event, 'claude')
      },
      listening: host.isListening
    })
    this.nativeRoots = new RelayTraexRootObserver(host, (source, body, next, env) =>
      this.scheduleTranscriptPoll(source, body, next, env)
    )
    this.claudeOwedNotificationExpiry = new ClaudeOwedNotificationExpiryTimers(host.state)
    this.transcriptPollScheduler = new AgentTranscriptPollScheduler(
      CODEX_SUBAGENT_POLL_MS,
      (paneKey, poll) => this.runTranscriptPoll(paneKey, poll)
    )
  }

  clearAll(): void {
    this.nativeRoots.clear()
    for (const timer of this.assistantMessageRetryTimers.values()) {
      clearTimeout(timer)
    }
    this.assistantMessageRetryTimers.clear()
    this.stopTranscriptReads.clearAll()
    this.transcriptPollScheduler.clearAll()
    this.claudeHelperKills.clearAll()
    this.claudeOwedNotificationExpiry.clearAll()
  }

  /** No hook fires when Claude never sends an owed task notification; restate the row ourselves. */
  armClaudeOwedNotificationExpiry(
    source: AgentHookSource,
    paneKey: string,
    env?: string,
    version?: string
  ): void {
    this.claudeOwedNotificationExpiry.arm(paneKey, (row) => {
      if (this.host.isListening()) {
        this.host.applyEvent(row, source, env, version)
      }
    })
  }

  clearTranscriptPoll(paneKey: string): void {
    this.transcriptPollScheduler.clear(paneKey)
    this.transcriptPollScheduler.clear(`${paneKey}\0trae`)
    this.transcriptPollScheduler.clear(`${paneKey}\0traex`)
    this.transcriptPollScheduler.clear(`${paneKey}\0muse`)
    this.claudeHelperKills.clear(paneKey)
  }

  observeClaudeHook(row: AgentHookEventPayload, receivedAt?: number): void {
    this.claudeHelperKills.schedule(row, receivedAt)
  }

  activateClaudeHelperObservations(): void {
    this.claudeHelperKills.activate()
  }

  scheduleTranscriptPoll(
    source: AgentHookSource,
    body: unknown,
    original: AgentHookEventPayload,
    env?: string,
    version?: string,
    delayMs?: number
  ): void {
    if (source === 'claude') {
      return
    }
    if (source === 'trae' && original.payload.agentType === 'traex') {
      source = 'traex'
    }
    this.nativeRoots.schedule(original)
    // Why: a nested CLI of another kind inherits ORCA_PANE_KEY, so clearing here would silently end a live poll.
    if (source !== 'codex' && source !== 'trae' && source !== 'traex' && source !== 'muse') {
      return
    }
    const pollKey = transcriptPollKey(original.paneKey, source)
    this.transcriptPollScheduler.clear(pollKey)
    if (!shouldPollHookTranscript(this.host.state, source, original)) {
      this.transcriptPollScheduler.clear(pollKey)
      return
    }
    // Codex keeps the scheduler's cadence; a Muse poll without a delay is a fresh hook's 1s poll.
    const museDelayMs = source === 'muse' ? (delayMs ?? nextMusePollDelay()) : undefined
    this.transcriptPollScheduler.schedule(
      pollKey,
      {
        source,
        body,
        original,
        env,
        version,
        delayMs: museDelayMs
      },
      hookTranscriptWatchPath(this.host.state, source, original.paneKey),
      museDelayMs
    )
  }

  rearmIgnoredMuseHook(body: unknown): void {
    const paneKey = museHookPollPane(this.host.state, body, this.host.env)
    if (!paneKey) {
      return
    }
    const poll = this.transcriptPollScheduler.peek(paneKey)
    if (
      poll?.source === 'muse' &&
      this.host.state.lastStatusByPaneKey.get(paneKey) === poll.original
    ) {
      this.scheduleTranscriptPoll('muse', poll.body, poll.original, poll.env, poll.version)
    }
  }

  private runTranscriptPoll(paneKey: string, poll: TranscriptPoll): void | Promise<void> {
    if (!this.ownsTranscriptPoll(paneKey, poll)) {
      return
    }
    if (!isCodexCompatibleAgentType(poll.source)) {
      this.applyTranscriptPoll(paneKey, poll, undefined)
      return
    }
    const source = poll.source
    // Why: rollout reads stay off the event loop; the next tick waits for this one.
    // The scheduler key is already source-suffixed; the reader keys its own state from the raw pane.
    return readCodexTranscriptPoll(this.host.state, poll.original.paneKey, source).then((reads) => {
      // A hook that replaced the row mid-read owns the pane's poll now; its reads still apply.
      const current = this.transcriptPollScheduler.peek(paneKey)
      const owner = this.ownsTranscriptPoll(paneKey, poll)
        ? poll
        : current &&
            isCodexCompatibleAgentType(current.source) &&
            this.ownsTranscriptPoll(paneKey, current)
          ? current
          : undefined
      try {
        if (owner) {
          this.applyTranscriptPoll(paneKey, owner, reads)
        }
      } finally {
        reads.batch.release()
      }
    })
  }

  // Keep the identity check at callback time: a newer event supersedes this
  // payload even when its pane still has transcript children.
  private ownsTranscriptPoll(paneKey: string, { original, source }: TranscriptPoll): boolean {
    return (
      paneKey === transcriptPollKey(original.paneKey, source) &&
      this.host.isListening() &&
      this.host.state.lastStatusByPaneKey.get(original.paneKey) === original
    )
  }

  private applyTranscriptPoll(
    paneKey: string,
    poll: TranscriptPoll,
    codexReads: CodexTranscriptPollReads | undefined
  ): void {
    const { source, body, original, env, version } = poll
    const logOffset = source === 'muse' ? museLogOffset(this.host.state, paneKey) : undefined
    const event =
      codexReads && isCodexCompatibleAgentType(source)
        ? pollCodexTranscriptStatus(
            this.host.state,
            original,
            body,
            this.host.env,
            codexReads,
            source
          )
        : normalizeHookPayload(this.host.state, source, body, this.host.env)
    if (!event) {
      return
    }
    const update = transcriptPollUpdate(source, original, event)
    // Why: the next tick's identity check compares against the stored row, not the update it was copied from.
    const next = update ? this.host.applyEvent(update, source, env, version) : original
    if (next) {
      const quiet = !update && museLogOffset(this.host.state, paneKey) === logOffset
      const delayMs = source === 'muse' ? nextMusePollDelay(poll.delayMs, quiet) : undefined
      this.scheduleTranscriptPoll(source, body, next, env, version, delayMs)
    }
  }
}
