import { useCallback } from 'react'
import type { NativeChatMessage } from '../../../../../src/shared/native-chat/native-chat-types'
import type { NativeChatTranscriptPage } from '../../../../../src/shared/native-chat/transcript/streaming/native-chat-transcript-frames'
import type { NativeChatMerger } from '../../../../../src/shared/native-chat/transcript/streaming/native-chat-merge'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { nativeChatSessionPageRead } from '../agent-session/mobile-native-chat-page-read-operations'
import type { OlderPageReader } from '../transcript/ingestion/use-mobile-older-page-loader'
import { MAX_MESSAGES, nativeChatTarget, nextPageWindow } from './mobile-native-chat-read-request'

type ReadSessionResult =
  | (Pick<NativeChatTranscriptPage, 'messages'> &
      Partial<Pick<NativeChatTranscriptPage, 'hasMore' | 'beforeOffset'>>)
  | { error: string }

type Ref<T> = { current: T }

/** Reads earlier pages into the retained list, rejecting replies for a superseded window. */
export function useMobileEarlierPages(args: {
  client: RpcClient | null
  agent: string | null
  sessionId: string | null
  transcriptPath: string | null
  terminal: string | null
  worktree: string | null
  hasMore: boolean
  limitRef: Ref<number>
  beforeOffsetRef: Ref<number | null>
  sessionIdRef: Ref<string | null>
  mergerRef: Ref<NativeChatMerger>
  setList: (next: readonly NativeChatMessage[]) => void
  setHasMore: (more: boolean) => void
  loadOlderPages: (reader: OlderPageReader) => void
}): () => void {
  const {
    client,
    agent,
    sessionId,
    transcriptPath,
    terminal,
    worktree,
    hasMore,
    limitRef,
    beforeOffsetRef,
    sessionIdRef,
    mergerRef,
    setList,
    setHasMore,
    loadOlderPages
  } = args
  return useCallback(() => {
    if (!client || !agent || !sessionId || !hasMore) {
      return
    }
    // Capture the page’s session so late replies cannot land in a newly selected chat.
    const requestSessionId = sessionId
    loadOlderPages(async ({ timeoutMs, isCurrent }) => {
      const page = nextPageWindow(limitRef.current, mergerRef.current.list.length)
      if (!page) {
        setHasMore(false)
        return 'end'
      }
      const { nextLimit, pageLimit } = page
      const beforeOffset = beforeOffsetRef.current
      const response = await nativeChatSessionPageRead.request(
        client,
        {
          ...nativeChatTarget({ agent, sessionId, terminal, worktree }),
          limit: beforeOffset === null ? nextLimit : pageLimit,
          capabilities: { transcriptSourceOrder: 1 },
          ...(beforeOffset === null ? {} : { beforeOffset }),
          ...(transcriptPath ? { transcriptPath } : {})
        },
        { timeoutMs, budgetSpansConnect: true }
      )
      const accepted = nativeChatSessionPageRead.interpret(response)
      if (!accepted.accepted) {
        return 'failed'
      }
      // Accepted legacy-union replies may be absent/null; validate before using the in operator.
      const payload = accepted.value
      if (payload === null || typeof payload !== 'object') {
        return 'failed'
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: main cast this payload unread; the reader hands back the same result.
      const result = payload as ReadSessionResult
      if ('error' in result) {
        return 'failed'
      }
      // Apply pages only to their captured window/cursor; otherwise retry from the new window.
      if (
        !isCurrent() ||
        sessionIdRef.current !== requestSessionId ||
        beforeOffsetRef.current !== beforeOffset
      ) {
        return 'end'
      }
      limitRef.current = nextLimit
      let more: boolean
      if (beforeOffset !== null && result.beforeOffset != null) {
        beforeOffsetRef.current = result.beforeOffset
        setList([...result.messages, ...mergerRef.current.list])
        more = nextLimit < MAX_MESSAGES && (result.hasMore ?? result.messages.length >= pageLimit)
      } else {
        // Legacy hosts return a growing tail instead of cursor pages; preserve rows streamed during the read.
        const live = mergerRef.current.list
        const after = live.findIndex((message) => message.id === result.messages.at(-1)?.id)
        setList(after === -1 ? result.messages : [...result.messages, ...live.slice(after + 1)])
        more = result.messages.length >= nextLimit
      }
      setHasMore(more)
      return more ? 'drew' : 'end'
    })
  }, [
    client,
    agent,
    sessionId,
    transcriptPath,
    terminal,
    worktree,
    hasMore,
    setList,
    loadOlderPages,
    limitRef,
    beforeOffsetRef,
    sessionIdRef,
    mergerRef
  ])
}
