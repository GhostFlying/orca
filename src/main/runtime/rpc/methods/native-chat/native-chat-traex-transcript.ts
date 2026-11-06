import type { z } from 'zod'
import { nativeChatTranscriptPathOnExecutionHost } from '../../../../native-chat/transcript-filesystem/ssh-transcript-path'
import { InvalidArgumentError, type RpcContext } from '../../core'
import type { NativeChatSession } from '../../../../../shared/rpc-contract/native-chat/native-chat-params'

function resolveTraexSessionAccess(
  params: z.infer<typeof NativeChatSession>,
  runtime: RpcContext['runtime']
): { transcriptPath?: string; connectionId: string | null } | null {
  if (params.agent !== 'traex') {
    return null
  }
  if (!params.terminal || !params.worktree) {
    throw new InvalidArgumentError('TraeX chat requires terminal context')
  }
  const access = runtime.resolveNativeChatTraexSession(
    params.terminal,
    params.worktree,
    params.sessionId
  )
  if (!access) {
    throw new InvalidArgumentError('TraeX session is not confirmed for this terminal')
  }
  return access
}

export async function resolveNativeChatTranscriptPath(
  params: z.infer<typeof NativeChatSession>,
  runtime: RpcContext['runtime'],
  signal?: AbortSignal
): Promise<{ transcriptPath?: string; unavailable?: true }> {
  signal?.throwIfAborted()
  const traexAccess = resolveTraexSessionAccess(params, runtime)
  if (!traexAccess) {
    return {
      transcriptPath: nativeChatTranscriptPathOnExecutionHost(
        runtime.getAgentProviderSessionRows(),
        params.sessionId,
        params.transcriptPath
      )
    }
  }
  if (!traexAccess.connectionId) {
    return { transcriptPath: traexAccess.transcriptPath }
  }
  return { unavailable: true }
}
