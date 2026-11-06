import {
  ALL_EXECUTION_HOSTS_SCOPE,
  parseExecutionHostId,
  type ExecutionHostScope
} from '../../../shared/execution-host/execution-host'
import { worktreeIdsEqual } from '../../../shared/worktree/id'
import { isLocalHookConnectionId } from '../../../shared/agent-hook-listener/transport/wsl-hook-relay-contract'
import { clearPaneCacheState } from '../../../shared/agent-hook-listener/listener-state'
import { AgentHookServerCleanup } from './server-cleanup'

export abstract class AgentHookServerWorktreeCleanup extends AgentHookServerCleanup {
  dropStatusEntriesForRemovedWorktree(worktreeId: string, host?: ExecutionHostScope): void {
    const parsed = host === ALL_EXECUTION_HOSTS_SCOPE ? null : parseExecutionHostId(host ?? 'local')
    // Runtime hosts own separate status stores.
    if (host !== ALL_EXECUTION_HOSTS_SCOPE && (!parsed || parsed.kind === 'runtime')) {
      return
    }
    const ownedByRemoved = (claim: { connectionId: string | null; worktreeId?: string }): boolean =>
      Boolean(claim.worktreeId && worktreeIdsEqual(claim.worktreeId, worktreeId)) &&
      (!parsed ||
        (parsed.kind === 'ssh'
          ? claim.connectionId === parsed.targetId
          : isLocalHookConnectionId(claim.connectionId)))
    // The startup snapshot may outlive its replaced map entry; revoke only the removed owner.
    for (const commitment of this.hydratedAuthorityCommitments) {
      if (ownedByRemoved(commitment)) {
        this.revokedHydratedAuthorityCommitments.add(commitment)
      }
    }
    const paneKeys = new Set<string>()
    for (const claim of [
      ...this.state.lastStatusByPaneKey.values(),
      ...this.persistedAuthorityCommitmentsByPaneKey.values()
    ]) {
      if (ownedByRemoved(claim)) {
        paneKeys.add(claim.paneKey)
      }
    }
    for (const paneKey of paneKeys) {
      const row = this.state.lastStatusByPaneKey.get(paneKey)
      const commitment = this.persistedAuthorityCommitmentsByPaneKey.get(paneKey)
      if (row && ownedByRemoved(row) && commitment && !ownedByRemoved(commitment)) {
        // A tokenless repaint cannot prove a foreign launch exited; retain it behind its token fence.
        const observation = this.currentAuthorityObservations.get(paneKey)
        const deleted = this.deleteStatusEntry(paneKey, { preserveAuthority: true })
        clearPaneCacheState(this.state, paneKey)
        if (observation && !ownedByRemoved(observation)) {
          this.currentAuthorityObservations.set(paneKey, observation)
        }
        this.restartedStatusLaunchTokenHashByPaneKey.set(paneKey, {
          hash: commitment.launchTokenHash,
          allowRetainedOwner: true
        })
        this.observations.forget(paneKey)
        this.commitStatusRowMutation(deleted, undefined)
        this.scheduleStatusPersist()
        this.notifyStatusChangeListeners()
        this.emitPaneStatusCleared({ paneKey })
        continue
      }
      const occupant = row ?? commitment
      if (occupant && !ownedByRemoved(occupant)) {
        if (commitment && ownedByRemoved(commitment)) {
          this.persistedAuthorityCommitmentsByPaneKey.delete(paneKey)
          this.hydratedLaunchTokenHashByPaneKey.delete(paneKey)
          this.scheduleStatusPersist()
        }
        const observation = this.currentAuthorityObservations.get(paneKey)
        if (observation && ownedByRemoved(observation)) {
          this.currentAuthorityObservations.delete(paneKey)
        }
        continue
      }
      // Fence the pane; another host may still own the same tab ID.
      this.retirePaneAuthority(paneKey)
      if (row) {
        this.emitPaneStatusCleared({ paneKey })
      }
    }
  }
}
