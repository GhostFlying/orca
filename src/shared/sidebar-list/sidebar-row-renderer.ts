import type { ProjectGroup } from '../project/groups/project-group-types'
import type { Repo } from '../repository/repo-types'
import type { ProjectOrderBy } from '../ui-chrome/ui-chrome-types'
import type { WorkspaceStatusDefinition, Worktree } from '../worktree/types'
import type { ExecutionHostId } from '../execution-host/execution-host'
import { ALL_GROUP_KEY } from './sections/group-keys'
import { appendOrderedGroups, type SectionAppendContext } from './sections/group-sections'
import {
  getLaneHostWorktreeScope,
  getMixedWorktreeHostContextLabels,
  getNoticeHostContextLabels
} from './hosts/host-labels'
import type { ProjectGroupingIndex } from './sections/project-section-grouping'
import type { WorktreeOccurrencePlan } from './lineage/worktree-occurrence-plan'
import { appendProjectGroupSections } from './sections/project-group-sections'
import { emitPinnedGroup } from './sections/pinned-group-rows'
import { appendWorktreeRows, buildPendingCreationRow } from './sections/row-builders'
import type { RenderableFolderWorkspace } from './folders/folder-workspace-lanes'
import type {
  ImportedWorktreesCardCandidate,
  NewExternalWorktreesInboxCandidate,
  PendingCreationRef,
  RepoOfWorktree,
  Row,
  WorktreeGroupBy
} from './row-types'
import { appendImportedWorktreeLines } from './sections/imported-worktree-lines'
import { withRepoSectionDisplayLabels } from './sections/project-section-order'
import type { OrderedGroupEntry } from './sections/worktree-group-entry'
import { appendTendWorkspaceGroups } from './tend-workspace-groups'

/** Frozen section plan and shared readers the row renderer emits from. */
export type SidebarRowRenderArgs = {
  groupBy: WorktreeGroupBy
  worktrees: readonly Worktree[]
  repoMap: Map<string, Repo>
  repoOf: RepoOfWorktree
  workspaceStatuses: readonly WorkspaceStatusDefinition[]
  projectOrderBy: ProjectOrderBy
  repoOrder: Map<string, number> | undefined
  projectIndex: ProjectGroupingIndex | null
  importedWorktreesByRepo: ReadonlyMap<string, ImportedWorktreesCardCandidate>
  newExternalWorktreesInboxByRepo: ReadonlyMap<string, NewExternalWorktreesInboxCandidate>
  pendingCreations: readonly PendingCreationRef[]
  pendingByRepo: ReadonlyMap<string, PendingCreationRef[]>
  renderableFolderWorkspaces: readonly RenderableFolderWorkspace[]
  regularFolderWorkspaces: readonly RenderableFolderWorkspace[]
  projectGroups: readonly ProjectGroup[]
  regularProjectGroups: readonly ProjectGroup[]
  orderedGroups: OrderedGroupEntry[]
  tendGroups: OrderedGroupEntry[]
  pinnedSectionWorktrees: readonly Worktree[]
  hostLabelById: ReadonlyMap<string, string> | undefined
  defaultHostId: ExecutionHostId
  occurrencePlan: WorktreeOccurrencePlan<Worktree>
  folderPairByIdentity: ReadonlyMap<string, RenderableFolderWorkspace>
}

export function createSidebarRowRenderer(
  args: SidebarRowRenderArgs
): (collapsedGroups: Set<string>) => Row[] {
  const {
    groupBy,
    worktrees,
    repoMap,
    repoOf,
    workspaceStatuses,
    projectOrderBy,
    repoOrder,
    projectIndex,
    importedWorktreesByRepo,
    newExternalWorktreesInboxByRepo,
    pendingCreations,
    pendingByRepo,
    renderableFolderWorkspaces,
    regularFolderWorkspaces,
    projectGroups,
    regularProjectGroups,
    orderedGroups,
    tendGroups,
    pinnedSectionWorktrees,
    hostLabelById,
    defaultHostId,
    occurrencePlan,
    folderPairByIdentity
  } = args
  return (collapsedGroups) => {
    const result: Row[] = []
    if (groupBy !== 'repo') {
      for (const creation of pendingCreations) {
        result.push(buildPendingCreationRow(creation, repoMap))
      }
    }
    // Include pinned-only rows when testing mixed hosts or pinned remotes lose host labels.
    const mixedWorktreeHostContextLabels = getMixedWorktreeHostContextLabels(
      worktrees,
      renderableFolderWorkspaces,
      repoOf,
      hostLabelById,
      defaultHostId
    )
    // Project ambiguity is independent of section/host filters; repoMap decides it, candidate maps gate notice eligibility.
    let noticeHostContextLabelByRepoId: ReturnType<typeof getNoticeHostContextLabels>
    if (importedWorktreesByRepo.size > 0 || newExternalWorktreesInboxByRepo.size > 0) {
      const noticeRepoIds = new Set<string>()
      for (const repoId of importedWorktreesByRepo.keys()) {
        noticeRepoIds.add(repoId)
      }
      for (const repoId of newExternalWorktreesInboxByRepo.keys()) {
        noticeRepoIds.add(repoId)
      }
      noticeHostContextLabelByRepoId = getNoticeHostContextLabels(
        noticeRepoIds,
        repoMap.keys(),
        repoMap,
        projectIndex,
        hostLabelById
      )
    }
    emitPinnedGroup(
      pinnedSectionWorktrees,
      repoOf,
      defaultHostId,
      collapsedGroups,
      result,
      occurrencePlan,
      mixedWorktreeHostContextLabels
    )
    const withImportedLines = (rows: Row[]): Row[] =>
      appendImportedWorktreeLines(rows, { importedWorktreesByRepo, defaultHostId, hostLabelById })
    const sectionContext: SectionAppendContext = {
      result,
      groupBy,
      collapsedGroups,
      workspaceStatuses,
      repoMap,
      repoOf,
      defaultHostId,
      hostLabelById,
      projectIndex,
      importedWorktreesByRepo,
      newExternalWorktreesInboxByRepo,
      pendingByRepo,
      mixedWorktreeHostContextLabels,
      noticeHostContextLabelByRepoId,
      occurrencePlan,
      folderPairByIdentity
    }

    appendTendWorkspaceGroups(sectionContext, tendGroups)
    if (groupBy === 'none') {
      const naturalWorktrees = orderedGroups[0]?.[1].items ?? []
      // Folder-only accounts must still render flat rows (#15362).
      if (naturalWorktrees.length > 0 || regularFolderWorkspaces.length > 0) {
        const { hostWorktreeCounts, hostWorktreeIds } = getLaneHostWorktreeScope(
          naturalWorktrees,
          regularFolderWorkspaces,
          repoOf,
          defaultHostId
        )
        result.push({
          type: 'header',
          key: ALL_GROUP_KEY,
          count: naturalWorktrees.length + regularFolderWorkspaces.length,
          icon: { kind: 'all' },
          hostWorktreeCounts,
          hostWorktreeIds,
          worktreeIds: naturalWorktrees.map((worktree) => worktree.id)
        })
        if (!collapsedGroups.has(ALL_GROUP_KEY)) {
          appendWorktreeRows(result, repoOf, occurrencePlan, {
            collapsedGroups,
            groupDepth: 0,
            sectionKey: ALL_GROUP_KEY,
            hostContextLabelByWorktreeIdentity: mixedWorktreeHostContextLabels,
            folderPairByIdentity
          })
        }
      }
      return withImportedLines(result)
    }

    if (groupBy !== 'repo' || projectGroups.length === 0) {
      appendOrderedGroups(
        sectionContext,
        groupBy === 'repo' ? withRepoSectionDisplayLabels(orderedGroups) : orderedGroups
      )
      return groupBy === 'repo' ? result : withImportedLines(result)
    }

    appendProjectGroupSections(sectionContext, {
      orderedGroups,
      projectGroups: regularProjectGroups,
      folderWorkspaces: regularFolderWorkspaces,
      projectOrderBy,
      repoOrder
    })

    return result
  }
}
