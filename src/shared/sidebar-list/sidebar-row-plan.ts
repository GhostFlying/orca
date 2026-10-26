import type { FolderWorkspace } from '../folder-workspaces/folder-workspace-types'
import { getFolderWorkspaceWorktree } from '../folder-workspaces/folder-workspace-worktree'
import type { ProjectGroup } from '../project/groups/project-group-types'
import type { Repo } from '../repository/repo-types'
import type { ProjectOrderBy } from '../ui-chrome/ui-chrome-types'
import type { WorktreeLineage } from '../worktree/lineage-types'
import type { SidebarLineageParentIdentities } from './lineage/worktree-lineage-projection'
import type { WorkspaceStatusDefinition, Worktree } from '../worktree/types'
import type { ExecutionHostId } from '../execution-host/execution-host'
import type { HiddenProjects } from '../project/catalog/hidden-projects'
import { PINNED_GROUP_KEY } from './sections/group-keys'
import { createSidebarRowRenderer } from './sidebar-row-renderer'
import {
  buildProjectGroupingIndex,
  getProjectGroupingForRepo,
  type ProjectSectionModel
} from './sections/project-section-grouping'
import { buildWorktreeOccurrencePlan } from './lineage/worktree-occurrence-plan'
import { getWorktreeHostIdentity } from '../worktree/host-qualified-identity'
import type { OrderedGroupEntry } from './sections/worktree-group-entry'

import { getProjectGroupOccurrencePaths } from './sections/project-group-sections'
import { getSidebarLineageChildren } from './lineage/pinned-section-worktrees'
import { getRenderableFolderWorkspaces } from './folders/folder-workspace-lanes'
import {
  getSidebarFolderOccurrences,
  isFolderLaneSectionKey
} from './folders/folder-workspace-occurrences'
import type {
  ImportedWorktreesCardCandidate,
  NewExternalWorktreesInboxCandidate,
  PendingCreationRef,
  PinnedWorktreeDisplayPolicy,
  RepoOfWorktree,
  SidebarPRGroupReader,
  WorktreeGroupBy
} from './row-types'
import { buildSidebarOccurrenceSections } from './sections/sidebar-row-plan-sections'
import type { WorkspaceSortBy } from '../workspace-view/workspace-row-sort'
import * as tend from '../tend-workspace-comment'
import { prepareTendWorkspaceGroups } from './tend-workspace-groups'

/** Everything the row builder reads. Pure data: no store, clock or client-specific state. */
export type SidebarRowPlanInputs = {
  groupBy: WorktreeGroupBy
  sortBy: WorkspaceSortBy
  /** Visible worktrees in the frozen sort order. */
  worktrees: Worktree[]
  repoMap: Map<string, Repo>
  /** Defaults to repoMap's registration for the row's repo id. */
  repoOfWorktree?: RepoOfWorktree
  prGroupOf: SidebarPRGroupReader
  repoOrder?: Map<string, number>
  workspaceStatuses: readonly WorkspaceStatusDefinition[]
  projectOrderBy: ProjectOrderBy
  lineageById: Record<string, WorktreeLineage>
  /** Parents resolved once over every visible store's complete rows; nesting reuses them. */
  lineageParentIdentities?: SidebarLineageParentIdentities
  worktreeMap: Map<string, Worktree>
  nestLineage: boolean
  projectGroups: readonly ProjectGroup[]
  placeholderRepoIds: ReadonlySet<string>
  importedWorktreesByRepo: ReadonlyMap<string, ImportedWorktreesCardCandidate>
  newExternalWorktreesInboxByRepo: ReadonlyMap<string, NewExternalWorktreesInboxCandidate>
  pendingCreations: readonly PendingCreationRef[]
  projectGrouping?: ProjectSectionModel
  folderWorkspaces: readonly FolderWorkspace[]
  hostLabelById?: ReadonlyMap<string, string>
  defaultHostId: ExecutionHostId
  pinnedDisplayPolicy: PinnedWorktreeDisplayPolicy
  filterRepoIds: readonly string[]
  /** A hidden project's rows reach the plan only under a folder workspace; they never make its section. */
  hiddenProjects?: HiddenProjects
}

const EMPTY_PENDING_BY_REPO = new Map<string, PendingCreationRef[]>()
const EMPTY_LINEAGE_CHILDREN = new Map<string, Worktree[]>()

/** Plans the sidebar's sections once; `render` emits rows for a collapse state. */
export function planSidebarRows(inputs: SidebarRowPlanInputs) {
  const {
    groupBy,
    sortBy,
    worktrees,
    repoMap,
    repoOfWorktree,
    prGroupOf,
    repoOrder,
    workspaceStatuses,
    projectOrderBy,
    lineageById,
    lineageParentIdentities,
    worktreeMap,
    nestLineage,
    projectGroups,
    placeholderRepoIds,
    importedWorktreesByRepo,
    newExternalWorktreesInboxByRepo,
    pendingCreations,
    projectGrouping,
    folderWorkspaces,
    hostLabelById,
    defaultHostId,
    pinnedDisplayPolicy,
    filterRepoIds
  } = inputs
  const projectIndex = buildProjectGroupingIndex(projectGrouping)
  const repoOf = repoOfWorktree ?? ((worktree: Worktree) => repoMap.get(worktree.repoId))
  // Resolve folder membership before groupBy; every mode renders the same set (#15362).
  const renderableFolderWorkspaces = getRenderableFolderWorkspaces(folderWorkspaces, projectGroups)
  let pendingByRepo = EMPTY_PENDING_BY_REPO
  if (pendingCreations.length > 0) {
    pendingByRepo = new Map<string, PendingCreationRef[]>()
    for (const creation of pendingCreations) {
      const list = pendingByRepo.get(creation.repoId)
      if (list) {
        list.push(creation)
      } else {
        pendingByRepo.set(creation.repoId, [creation])
      }
    }
  }

  const groupingInputs = {
    groupBy,
    naturalWorktrees: worktrees,
    repoMap,
    prGroupOf,
    workspaceStatuses,
    projectIndex,
    placeholderRepoIds,
    importedWorktreesByRepo,
    newExternalWorktreesInboxByRepo,
    pendingByRepo,
    repoOrder,
    projectOrderBy,
    folderWorkspaces: renderableFolderWorkspaces
  }
  // Tend workspaces leave the ordinary project lanes for their own repo-grouped section.
  const { tendGroups, regularFolderWorkspaces, regularProjectGroups } = prepareTendWorkspaceGroups(
    groupingInputs,
    projectGroups
  )
  const projectGroupPaths = getProjectGroupOccurrencePaths(projectGroups)
  // Folder rows are occurrences too, so a folder parent nests its children like any other row.
  const folders = getSidebarFolderOccurrences(regularFolderWorkspaces, inputs.hiddenProjects)
  // Tend directories render as folder rows, but never join the ordinary folder lanes.
  const tendFolderPairs = tendGroups.flatMap(([, group]) => group.folderWorkspaces ?? [])
  const folderPairByIdentity =
    tendFolderPairs.length > 0 ? new Map(folders.pairByIdentity) : folders.pairByIdentity
  for (const pair of tendFolderPairs) {
    folderPairByIdentity.set(
      getWorktreeHostIdentity(getFolderWorkspaceWorktree(pair.folderWorkspace)),
      pair
    )
  }
  const lineageChildren = nestLineage
    ? getSidebarLineageChildren(
        worktrees,
        lineageById,
        worktreeMap,
        filterRepoIds,
        lineageParentIdentities,
        folders.rows
      )
    : EMPTY_LINEAGE_CHILDREN
  const placedRows = folders.withPlacedRows(worktrees, lineageChildren)
  const occurrencePlan = buildWorktreeOccurrencePlan({
    rows:
      tendFolderPairs.length > 0 ? [...placedRows, ...folders.rowsOf(tendFolderPairs)] : placedRows,
    identityOf: getWorktreeHostIdentity,
    childrenByParentIdentity: lineageChildren,
    isPinned: (worktree) =>
      worktree.isPinned === true &&
      !folders.isFolder(worktree) &&
      !tend.isTendWorkspaceComment(worktree.comment),
    duplicatePinned: pinnedDisplayPolicy === 'duplicate-in-groups',
    owningSectionKeyOf: (worktree) =>
      getProjectGroupingForRepo(worktree.repoId, repoMap, projectIndex).key,
    projectIdOf: (worktree) => worktree.repoId,
    sectionsOf: ({ pinned, natural, displayRootByIdentity }) =>
      buildSidebarOccurrenceSections({
        groupBy,
        sortBy,
        pinned,
        natural,
        displayRootByIdentity,
        folders,
        lineageChildren,
        repoMap,
        prGroupOf,
        workspaceStatuses,
        projectIndex,
        placeholderRepoIds,
        importedWorktreesByRepo,
        newExternalWorktreesInboxByRepo,
        pendingByRepo,
        repoOrder,
        projectOrderBy,
        renderableFolderWorkspaces: regularFolderWorkspaces,
        projectGroupPaths,
        tendGroups
      })
  })
  const pinnedSectionWorktrees =
    occurrencePlan.sections.find((section) => section.key === PINNED_GROUP_KEY)?.group.items ?? []
  const orderedGroups: OrderedGroupEntry[] = []
  for (let i = 0; i < occurrencePlan.sections.length; i += 1) {
    const section = occurrencePlan.sections[i]
    if (
      section.key !== PINNED_GROUP_KEY &&
      !isFolderLaneSectionKey(section.key) &&
      !tend.isTendWorkspaceGroupKey(section.key)
    ) {
      orderedGroups.push([section.key, section.group])
    }
  }
  const render = createSidebarRowRenderer({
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
  })
  return { occurrencePlan, render }
}
