/**
 * Renders the sortable list of workspace groups and fallback unmatched-threads group inside
 * the left sidebar, supporting drag/keyboard workspace reordering, attention-only expansion,
 * pagination controls, and multi-select.
 */

import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type {
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import { type MouseEvent, useCallback, useMemo } from "react";
import {
  evaluateSidebarThreadForkAvailability,
  type ForkThreadOptions,
} from "@/features/threads/fork";
import { relocateWorkspaceWithPicker } from "@/features/workspace/workspaceCommands";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  moveWorkspaceByOffset,
  type WorkspaceThreadGroup,
} from "@/features/workspace/workspaceUtils";
import { openManagedWorktreesDialog } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import { UNMATCHED_THREADS_GROUP_ID } from "@/state";
import { UnmatchedThreadsSidebarGroup } from "./UnmatchedThreadsSidebarGroup";
import { WorkspaceSidebarGroup } from "./WorkspaceSidebarGroup";

// Module-level sensor configs keep DndContext sensor options referentially stable across renders.
const WORKSPACE_MOUSE_SENSOR_OPTIONS = {
  activationConstraint: { distance: 6 },
};
const WORKSPACE_TOUCH_SENSOR_OPTIONS = {
  activationConstraint: { delay: 250, tolerance: 5 },
};
const WORKSPACE_KEYBOARD_SENSOR_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
};
const WORKSPACE_DRAG_MODIFIERS = [restrictToVerticalAxis];
const NOOP_TOGGLE_COLLAPSE = () => {};

// Finds the owning sidebar group ID (workspace ID or unmatched fallback ID) for a thread ID.
export function findOwningSidebarGroupId(
  groups: readonly WorkspaceThreadGroup[],
  unmatchedThreads: readonly Thread[],
  threadId: string | null,
): string | null {
  if (threadId === null) return null;
  for (const group of groups) {
    if (group.threads.some((thread) => thread.id === threadId)) {
      return group.workspace.id;
    }
  }
  if (unmatchedThreads.some((thread) => thread.id === threadId)) {
    return UNMATCHED_THREADS_GROUP_ID;
  }
  return null;
}

// Triggers the workspace folder relocation picker without returning a Promise to event handlers.
function relocateWorkspaceFromSidebar(workspaceId: string): void {
  void relocateWorkspaceWithPicker(workspaceId);
}

export interface SidebarWorkspaceListProps {
  groups: readonly WorkspaceThreadGroup[];
  unmatchedThreads: Thread[];
  collapsedIds: Readonly<Record<string, boolean | undefined>>;
  visibleUnpinnedLimits: Readonly<Record<string, number>>;
  showAllThreads?: boolean;
  attentionOnly: boolean;
  selectionMode?: boolean;
  selectedThreadIds?: ReadonlySet<string>;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  multiSelectedThreadIds: ReadonlySet<string>;
  isMultiSelectMode: boolean;
  availableInstanceIds: ReadonlySet<string>;
  forkingThreadId: string | null;
  exportingThreadId: string | null;
  locale: string;
  platform: HostPlatform;
  logFilePath: string | null;
  hostActionsAvailable: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onShowMoreThreads: (workspaceId: string) => void;
  onSelectThread: (
    threadId: string,
    workspaceId: string | null,
    event?: MouseEvent<HTMLButtonElement>,
  ) => void;
  onToggleMultiSelectThread?: (thread: Thread, shiftKey: boolean) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onReorderWorkspaces: (workspaceIds: string[]) => void;
  onRequestRemoveWorkspace: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onEditThreadTags?: (thread: Thread) => void;
  onForkThread: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread: (thread: Thread, format: ThreadExportFormat) => void;
  onRequestDeleteThread: (thread: Thread) => void;
}

// Renders the scrollable list of workspace groups, unmatched fallback group, and their threads.
export function SidebarWorkspaceList({
  groups,
  unmatchedThreads,
  collapsedIds,
  visibleUnpinnedLimits,
  showAllThreads = false,
  attentionOnly,
  selectionMode = false,
  selectedThreadIds,
  activeWorkspaceId,
  activeThreadId,
  multiSelectedThreadIds,
  isMultiSelectMode,
  availableInstanceIds,
  forkingThreadId,
  exportingThreadId,
  locale,
  platform,
  logFilePath,
  hostActionsAvailable,
  onToggleCollapse,
  onShowMoreThreads,
  onSelectThread,
  onToggleMultiSelectThread,
  onQuickNewThread,
  onReorderWorkspaces,
  onRequestRemoveWorkspace,
  onRenameThread,
  onEditThreadTags,
  onForkThread,
  onTogglePinThread,
  onArchiveThread,
  onExportThread,
  onRequestDeleteThread,
}: SidebarWorkspaceListProps) {
  const workspaceIds = useMemo(
    () => groups.map(({ workspace }) => workspace.id),
    [groups],
  );
  const activeThreadGroupId = useMemo(
    () => findOwningSidebarGroupId(groups, unmatchedThreads, activeThreadId),
    [activeThreadId, groups, unmatchedThreads],
  );
  const sensors = useSensors(
    useSensor(MouseSensor, WORKSPACE_MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, WORKSPACE_TOUCH_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, WORKSPACE_KEYBOARD_SENSOR_OPTIONS),
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (attentionOnly || !over || active.id === over.id) return;
    const oldIndex = workspaceIds.indexOf(String(active.id));
    const newIndex = workspaceIds.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    onReorderWorkspaces(arrayMove([...workspaceIds], oldIndex, newIndex));
  };
  const handleMoveUp = useCallback(
    (workspaceId: string) => {
      const nextIds = moveWorkspaceByOffset(workspaceIds, workspaceId, -1);
      if (nextIds) onReorderWorkspaces(nextIds);
    },
    [onReorderWorkspaces, workspaceIds],
  );
  const handleMoveDown = useCallback(
    (workspaceId: string) => {
      const nextIds = moveWorkspaceByOffset(workspaceIds, workspaceId, 1);
      if (nextIds) onReorderWorkspaces(nextIds);
    },
    [onReorderWorkspaces, workspaceIds],
  );
  const handleSelectThread = useCallback(
    (
      thread: Thread,
      workspaceId: string,
      event?: MouseEvent<HTMLButtonElement>,
    ) => {
      onSelectThread(thread.id, workspaceId, event);
    },
    [onSelectThread],
  );
  const resolveForkAvailability = useCallback(
    (thread: Thread, workspace: Workspace) =>
      evaluateSidebarThreadForkAvailability({
        thread,
        workspace,
        availableInstanceIds,
      }),
    [availableInstanceIds],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={WORKSPACE_DRAG_MODIFIERS}
      onDragEnd={handleDragEnd}
    >
      <SortableContext
        items={workspaceIds}
        strategy={verticalListSortingStrategy}
      >
        <div className="flex flex-col gap-3 pb-2">
          {groups.map(({ workspace, threads: ownedThreads }, index) => (
            <WorkspaceSidebarGroup
              key={workspace.id}
              workspace={workspace}
              threads={ownedThreads}
              activeThreadId={
                activeThreadGroupId === workspace.id ? activeThreadId : null
              }
              multiSelectedThreadIds={multiSelectedThreadIds}
              isMultiSelectMode={isMultiSelectMode}
              isSelectedWorkspace={
                activeWorkspaceId === workspace.id && activeThreadId === null
              }
              isCollapsed={
                attentionOnly ? false : Boolean(collapsedIds[workspace.id])
              }
              showAllThreads={showAllThreads || attentionOnly}
              selectionMode={selectionMode}
              selectedThreadIds={selectedThreadIds}
              visibleUnpinnedLimit={
                visibleUnpinnedLimits[workspace.id] ??
                DEFAULT_VISIBLE_UNPINNED_THREADS
              }
              onShowMore={onShowMoreThreads}
              locale={locale}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={hostActionsAvailable}
              canMoveUp={!attentionOnly && index > 0}
              canMoveDown={!attentionOnly && index < groups.length - 1}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
              onToggleCollapse={
                attentionOnly ? NOOP_TOGGLE_COLLAPSE : onToggleCollapse
              }
              onSelectThread={handleSelectThread}
              onToggleMultiSelectThread={onToggleMultiSelectThread}
              onQuickNewThread={onQuickNewThread}
              onManageWorktrees={openManagedWorktreesDialog}
              onRelocate={relocateWorkspaceFromSidebar}
              onRequestRemove={onRequestRemoveWorkspace}
              onRenameThread={onRenameThread}
              onEditThreadTags={onEditThreadTags}
              onForkThread={onForkThread}
              resolveForkAvailability={resolveForkAvailability}
              forkingThreadId={forkingThreadId}
              exportingThreadId={exportingThreadId}
              onTogglePinThread={onTogglePinThread}
              onArchiveThread={onArchiveThread}
              onExportThread={onExportThread}
              onRequestDeleteThread={onRequestDeleteThread}
            />
          ))}
        </div>
      </SortableContext>
      {unmatchedThreads.length > 0 && (
        <div className="pb-2">
          <UnmatchedThreadsSidebarGroup
            threads={unmatchedThreads}
            activeThreadId={
              activeThreadGroupId === UNMATCHED_THREADS_GROUP_ID
                ? activeThreadId
                : null
            }
            isCollapsed={
              attentionOnly
                ? false
                : Boolean(collapsedIds[UNMATCHED_THREADS_GROUP_ID])
            }
            showAllThreads={showAllThreads || attentionOnly}
            selectionMode={selectionMode}
            selectedThreadIds={selectedThreadIds}
            locale={locale}
            platform={platform}
            logFilePath={logFilePath}
            hostActionsAvailable={hostActionsAvailable}
            exportingThreadId={exportingThreadId}
            onToggleCollapse={
              attentionOnly ? NOOP_TOGGLE_COLLAPSE : onToggleCollapse
            }
            onSelectThread={onSelectThread}
            onToggleMultiSelectThread={onToggleMultiSelectThread}
            onRenameThread={onRenameThread}
            onEditThreadTags={onEditThreadTags}
            onTogglePinThread={onTogglePinThread}
            onArchiveThread={onArchiveThread}
            onExportThread={onExportThread}
            onRequestDeleteThread={onRequestDeleteThread}
          />
        </div>
      )}
    </DndContext>
  );
}
