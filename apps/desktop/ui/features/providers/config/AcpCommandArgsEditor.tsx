/**
 * Localized Generic ACP wrapper around the shared `CommandArgsEditor` primitive.
 * Re-exports pure argv helpers so provider form tests and callers keep a single domain import.
 */

import { useTranslation } from "react-i18next";
import {
  appendLiteralArg,
  CommandArgsEditor,
  moveLiteralArg,
  removeLiteralArg,
  updateLiteralArg,
} from "@/components/command-args";

export { appendLiteralArg, moveLiteralArg, removeLiteralArg, updateLiteralArg };

export interface AcpCommandArgsEditorProps {
  args: readonly string[];
  onChange: (nextArgs: string[]) => void;
  disabled?: boolean;
  framed?: boolean;
  allowReorder?: boolean;
  showHint?: boolean;
  showEmptyHint?: boolean;
  rowIds?: readonly string[];
  onAdd?: () => void;
  onRemove?: (index: number) => void;
  addButtonTestId?: string;
  inputTestIdPrefix?: string;
  className?: string;
}

// Renders a Generic ACP-localized literal argv editor using the shared `CommandArgsEditor`.
export function AcpCommandArgsEditor({
  args,
  onChange,
  disabled = false,
  framed = false,
  allowReorder = true,
  showHint = true,
  showEmptyHint = true,
  rowIds,
  onAdd,
  onRemove,
  addButtonTestId = "acp-add-arg-button",
  inputTestIdPrefix = "acp-arg-input",
  className,
}: AcpCommandArgsEditorProps) {
  const { t } = useTranslation();

  return (
    <CommandArgsEditor
      args={args}
      onChange={onChange}
      label={t("provider.acpArgsLabel")}
      hint={showHint ? t("provider.acpArgsHint") : undefined}
      emptyHint={showEmptyHint ? t("provider.acpArgsEmpty") : undefined}
      addLabel={t("provider.acpAddArg")}
      placeholder={t("provider.acpArgPlaceholder")}
      moveUpLabel={t("provider.moveUp")}
      moveDownLabel={t("provider.moveDown")}
      removeLabel={t("provider.removeArg")}
      disabled={disabled}
      framed={framed}
      allowReorder={allowReorder}
      rowIds={rowIds}
      onAdd={onAdd}
      onRemove={onRemove}
      editorTestId="acp-command-args-editor"
      addButtonTestId={addButtonTestId}
      inputTestIdPrefix={inputTestIdPrefix}
      className={className}
    />
  );
}
