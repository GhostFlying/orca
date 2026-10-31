import type {
  WorktreeOccurrencePlan,
  WorktreeOccurrenceSection
} from '../../../../src/shared/sidebar-list/lineage/worktree-occurrence-plan'
import {
  isTendWorkspaceGroupKey,
  TEND_WORKSPACE_GROUP_KEY
} from '../../../../src/shared/tend-workspace-comment'
import { getMobileOccurrenceRows } from '../agent-lineage/mobile-workspace-lineage'
import {
  placeInProjectGroupTree,
  type GroupTreePlacement
} from '../project-sections/project-group-tree-sections'
import type { PlannedSection } from './workspace-list-sections'
import type { Section, Worktree } from './workspace-list-types'
import {
  NO_WORKTREE_HOST_CONTEXT,
  type WorktreeHostContextOf
} from '../row-presentation/worktree-host-context-labels'

export function renderMobileWorkspaceSections(
  plan: WorktreeOccurrencePlan<Worktree> & {
    sections: readonly (PlannedSection & WorktreeOccurrenceSection<Worktree>)[]
  },
  collapsed: ReadonlySet<string>,
  hostContextOf: WorktreeHostContextOf = NO_WORKTREE_HOST_CONTEXT,
  groupTreePlacements: ReadonlyMap<string, GroupTreePlacement> = new Map()
): Section[] {
  return plan.sections
    .filter(
      (section) =>
        section.key === TEND_WORKSPACE_GROUP_KEY ||
        !isTendWorkspaceGroupKey(section.key) ||
        !collapsed.has(TEND_WORKSPACE_GROUP_KEY)
    )
    .flatMap(({ items: _items, placement: _placement, ...section }) => {
      const listed = placeInProjectGroupTree(
        {
          ...section,
          data: getMobileOccurrenceRows(plan, section.key, collapsed, hostContextOf).map((item) =>
            section.projectGroupDepth
              ? { ...item, view: { ...item.view, projectGroupDepth: section.projectGroupDepth } }
              : item
          )
        },
        groupTreePlacements.get(section.key),
        collapsed
      )
      return listed ? [listed] : []
    })
}
