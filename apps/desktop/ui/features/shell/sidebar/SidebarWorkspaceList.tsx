/**
 * Renders the sortable list of workspace groups inside the left sidebar, supporting
 * drag/keyboard workspace reordering, attention-only expansion, pagination controls, and multi-select.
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

// Finds the owning workspace ID for a thread ID across grouped workspaces, or null when absent.
function findOwningWorkspaceId(
  groups: readonly WorkspaceThreadGroup[],
  threadId: string | null,
): string | null {
  if (threadId === null) return null;
  for (const group of groups) {
    if (group.threads.some((thread) => thread.id === threadId)) {
      return group.workspace.id;
    }
  }
  return null;
}

// Triggers the workspace folder relocation picker without returning a Promise to event handlers.
function relocateWorkspaceFromSidebar(workspaceId: string): void {
  void relocateWorkspaceWithPicker(workspaceId);
}

export interface SidebarWorkspaceListProps {
  groups: readonly WorkspaceThreadGroup[];
  collapsedIds: Readonly<Record<string, boolean>>;
  visibleUnpinnedLimits: Readonly<Record<string, number>>;
  attentionOnly: boolean;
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
    workspaceId: string,
    event?: MouseEvent<HTMLButtonElement>,
  ) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onReorderWorkspaces: (workspaceIds: string[]) => void;
  onRequestRemoveWorkspace: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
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

// Renders the scrollable list of workspace groups and their threads inside the sidebar.
export function SidebarWorkspaceList({
  groups,
  collapsedIds,
  visibleUnpinnedLimits,
  attentionOnly,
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
  onQuickNewThread,
  onReorderWorkspaces,
  onRequestRemoveWorkspace,
  onRenameThread,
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
  const activeThreadWorkspaceId = useMemo(
    () => findOwningWorkspaceId(groups, activeThreadId),
    [activeThreadId, groups],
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
                activeThreadWorkspaceId === workspace.id ? activeThreadId : null
              }
              multiSelectedThreadIds={multiSelectedThreadIds}
              isMultiSelectMode={isMultiSelectMode}
              isSelectedWorkspace={
                activeWorkspaceId === workspace.id && activeThreadId === null
              }
              isCollapsed={
                attentionOnly ? false : Boolean(collapsedIds[workspace.id])
              }
              showAllThreads={attentionOnly}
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
              onQuickNewThread={onQuickNewThread}
              onManageWorktrees={openManagedWorktreesDialog}
              onRelocate={relocateWorkspaceFromSidebar}
              onRequestRemove={onRequestRemoveWorkspace}
              onRenameThread={onRenameThread}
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
    </DndContext>
  );
}
