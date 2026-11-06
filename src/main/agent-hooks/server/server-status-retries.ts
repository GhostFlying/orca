import { ClaudeHelperKillPoller } from '../../../shared/agent-hook-listener/providers/claude/transcripts/claude-helper-kill-poller'
import { retainTmuxHookWriterTopology } from './cli-writer-observation'
import {
  codexReplayLeftTranscriptWork,
  isCodexCompatibleAgentType
} from '../../../shared/agent-hook-listener/providers/codex/codex-state'
import {
  pollCodexTranscriptStatus,
  readCodexTranscriptPoll,
  type CodexTranscriptPollReads
} from '../../../shared/agent-hook-listener/providers/codex/codex-transcript-poll'
import { normalizeHookPayload } from '../../../shared/agent-hook-listener/normalization/normalize-hook-payload'
import type { AgentHookSource } from '../../../shared/agent-hook-listener/transport/agent-hook-relay'
import {
  museHookPollPane,
  museLogOffset,
  nextMusePollDelay,
  shouldPollHookTranscript,
  transcriptPollKey,
  hookTranscriptWatchPath,
  transcriptPollUpdate
} from '../../../shared/agent-hook-listener/transcript-poll-policy'
import { AgentTranscriptPollScheduler } from '../../../shared/agent-hook-listener/transcripts/agent-transcript-poll-scheduler'
import type { EnrichedAgentHookEventPayload, IncomingAgentHookEvent } from './server-types'
import { CODEX_SUBAGENT_POLL_MS } from './server-constants'
import { AgentHookServerNativeRootObservation } from './server-native-root-observation'

type TranscriptPoll = {
  source: AgentHookSource
  body: unknown
  original: EnrichedAgentHookEventPayload
  delayMs?: number
}

export abstract class AgentHookServerStatusRetries extends AgentHookServerNativeRootObservation {
  private observedLocalHook?: { accepted: boolean; receivedAt?: number }
  private readonly claudeHelperKills = new ClaudeHelperKillPoller(this.state, {
    current: (paneKey) => this.state.lastStatusByPaneKey.get(paneKey),
    publish: (event) => {
      this.applyRestatedStatus(event)
    },
    listening: () =>
      this.server?.listening === true && this.statusHooksEnabled && this.ownerStateInitialized
  })

  private readonly transcriptPollScheduler = new AgentTranscriptPollScheduler<TranscriptPoll>(
    CODEX_SUBAGENT_POLL_MS,
    (paneKey, poll) => this.runTranscriptPoll(paneKey, poll)
  )

  protected readonly replayTranscriptPolls = new Map<
    string,
    { body: unknown; original: EnrichedAgentHookEventPayload }
  >()

  protected applyObservedLocalHook(
    incoming: IncomingAgentHookEvent,
    onAccepted?: () => void,
    receivedAt?: number
  ): EnrichedAgentHookEventPayload | undefined {
    const previous = this.observedLocalHook
    const context = { accepted: false, receivedAt }
    this.observedLocalHook =
      incoming.payload.agentType === 'claude' && incoming.connectionId === null
        ? context
        : undefined
    try {
      return this.applyNormalizedStatus(incoming, () => {
        onAccepted?.()
        context.accepted = true
      })
    } finally {
      this.observedLocalHook = previous
    }
  }

  protected override commitStatusRowMutation(
    before: EnrichedAgentHookEventPayload | null | undefined,
    after: EnrichedAgentHookEventPayload | null | undefined,
    emit = true
  ): boolean {
    const hook = this.observedLocalHook
    // Held/restated rows retain their stamp; only a newly admitted typed hook owns observation.
    if (hook?.accepted) {
      hook.accepted = false
      if (after?.observation?.origin === 'hook' && after.observation !== before?.observation) {
        this.claudeHelperKills.schedule(after, hook.receivedAt)
      }
    }
    return super.commitStatusRowMutation(before, after, emit)
  }

  protected activateClaudeHelperObservations(): void {
    this.claudeHelperKills.activate()
  }

  protected clearAllTranscriptPolls(): void {
    this.replayTranscriptPolls.clear()
    this.nativeRoots.stop()
    this.nativeRoots = this.createNativeRoots()
    this.transcriptPollScheduler.clearAll()
    this.claudeHelperKills.clearAll()
  }

  protected clearTranscriptPoll(paneKey: string): void {
    this.transcriptPollScheduler.clear(paneKey)
    this.claudeHelperKills.clear(paneKey)
    this.transcriptPollScheduler.clear(`${paneKey}\0trae`)
    this.transcriptPollScheduler.clear(`${paneKey}\0traex`)
    this.transcriptPollScheduler.clear(`${paneKey}\0muse`)
  }

  protected replaceTranscriptPollRow(
    previous: EnrichedAgentHookEventPayload,
    next: EnrichedAgentHookEventPayload
  ): void {
    // Identity settlement replaces rows, including replayed ones still waiting for the server to bind.
    for (const poll of [
      this.transcriptPollScheduler.peek(previous.paneKey),
      this.transcriptPollScheduler.peek(`${previous.paneKey}\0trae`),
      this.replayTranscriptPolls.get(previous.paneKey)
    ]) {
      if (poll?.original === previous && next.paneKey === previous.paneKey) {
        poll.original = next
      }
    }
  }

  /** Replay drains before the server binds, and a poll that runs then is dropped, so these wait for it to listen. */
  protected requestReplayTranscriptPoll(
    body: unknown,
    original: EnrichedAgentHookEventPayload
  ): void {
    if (!codexReplayLeftTranscriptWork(this.state, original.paneKey)) {
      return
    }
    if (this.server) {
      this.scheduleTranscriptPoll('codex', body, original)
    } else {
      this.replayTranscriptPolls.set(original.paneKey, { body, original })
    }
  }

  protected scheduleReplayTranscriptPolls(): void {
    for (const { body, original } of this.replayTranscriptPolls.values()) {
      this.scheduleTranscriptPoll('codex', body, original)
    }
    this.replayTranscriptPolls.clear()
  }

  protected scheduleTranscriptPoll(
    source: AgentHookSource,
    body: unknown,
    original: EnrichedAgentHookEventPayload,
    delayMs?: number
  ): void {
    if (source === 'claude') {
      return
    }
    this.nativeRoots.schedule(original.paneKey)
    // Nested CLIs inherit pane keys; another provider must not clear this transcript poll.
    if (source !== 'codex' && source !== 'trae' && source !== 'traex' && source !== 'muse') {
      return
    }
    const pollKey = transcriptPollKey(original.paneKey, source)
    this.transcriptPollScheduler.clear(pollKey)
    if (!shouldPollHookTranscript(this.state, source, original)) {
      return
    }
    // Codex keeps the scheduler's cadence; a Muse poll without a delay is a fresh hook's 1s poll.
    const museDelayMs = source === 'muse' ? (delayMs ?? nextMusePollDelay()) : undefined
    this.transcriptPollScheduler.schedule(
      pollKey,
      { source, body, original, delayMs: museDelayMs },
      hookTranscriptWatchPath(this.state, source, original.paneKey),
      museDelayMs
    )
  }

  protected rearmIgnoredMuseHook(body: unknown): void {
    const paneKey = museHookPollPane(this.state, body, this.env)
    if (!paneKey) {
      return
    }
    const poll = this.transcriptPollScheduler.peek(paneKey)
    if (poll?.source === 'muse' && this.state.lastStatusByPaneKey.get(paneKey) === poll.original) {
      this.scheduleTranscriptPoll('muse', poll.body, poll.original)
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
    // Why: rollout reads stay off the main thread (#43539); the next tick waits for this one.
    // The scheduler key is already source-suffixed; the reader keys its own state from the raw pane.
    return readCodexTranscriptPoll(this.state, poll.original.paneKey, source).then((reads) => {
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

  // Recheck ownership at callback time; newer events supersede this payload even if children remain.
  private ownsTranscriptPoll(paneKey: string, { source, original }: TranscriptPoll): boolean {
    return (
      paneKey === transcriptPollKey(original.paneKey, source) &&
      Boolean(this.server) &&
      this.state.lastStatusByPaneKey.get(original.paneKey) === original
    )
  }

  private applyTranscriptPoll(
    paneKey: string,
    poll: TranscriptPoll,
    codexReads: CodexTranscriptPollReads | undefined
  ): void {
    const { source, body, original } = poll
    const logOffset = source === 'muse' ? museLogOffset(this.state, paneKey) : undefined
    const normalized =
      codexReads && isCodexCompatibleAgentType(source)
        ? pollCodexTranscriptStatus(this.state, original, body, this.env, codexReads, source)
        : normalizeHookPayload(this.state, source, body, this.env)
    if (!normalized) {
      return
    }
    // A poll's Stop is read from the hook body too, so a tmux host keeps its shared topology.
    retainTmuxHookWriterTopology(normalized, body)
    const update = transcriptPollUpdate(source, original, normalized)
    const next = update ? this.applyNormalizedStatus(update) : original
    if (next) {
      const quiet = !update && museLogOffset(this.state, paneKey) === logOffset
      const delayMs = source === 'muse' ? nextMusePollDelay(poll.delayMs, quiet) : undefined
      this.scheduleTranscriptPoll(source, body, next, delayMs)
    }
  }
}
