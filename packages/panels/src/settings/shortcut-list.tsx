import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { TerminalShortcutAction, TerminalShortcutItem } from '@vibeterm/shared';
import { escapeForDisplay, parseEscapeSequence } from '@vibeterm/terminal-ui';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Input } from '@vibeterm/ui/input';
import { CodeXml, GripVertical, Keyboard, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { actionIcon } from './shortcut-action-meta';

interface ShortcutRowHandlers {
  onLabelChange: (id: string, label: string) => void;
  onPayloadChange: (id: string, payload: string) => void;
  onEditKeyboard: (id: string) => void;
  onRemove: (id: string) => void;
}

export interface ShortcutListProps extends ShortcutRowHandlers {
  items: TerminalShortcutItem[];
  onReorder: (activeId: string, overId: string) => void;
}

function ActionBadge({ action }: { action: TerminalShortcutAction }) {
  const { t } = useTranslation();
  const Icon = actionIcon(action);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-muted-foreground text-xs">
      <Icon className="h-3.5 w-3.5" />
      {t(`settings.terminal.shortcuts.action.${action}`)}
    </span>
  );
}

/** label 行内编辑用本地草稿，失焦时才回写：否则每敲一个字符都要重排整张列表并重算 dirty */
function LabelInput({
  item,
  onLabelChange,
  placeholder,
  className,
}: {
  item: TerminalShortcutItem;
  onLabelChange: (id: string, label: string) => void;
  placeholder: string;
  className: string;
}) {
  const [labelDraft, setLabelDraft] = useState(item.label);
  useEffect(() => {
    setLabelDraft(item.label);
  }, [item.label]);

  return (
    <Input
      value={labelDraft}
      onChange={(e) => setLabelDraft(e.target.value)}
      onBlur={() => onLabelChange(item.id, labelDraft)}
      placeholder={placeholder}
      className={className}
      data-testid={`shortcut-editor-label-${item.id}`}
    />
  );
}

function ActionRowFields({
  item,
  action,
  onLabelChange,
}: {
  item: TerminalShortcutItem;
  action: TerminalShortcutAction;
  onLabelChange: (id: string, label: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <ActionBadge action={action} />
      <LabelInput
        item={item}
        onLabelChange={onLabelChange}
        placeholder={t(`settings.terminal.shortcuts.action.${action}`)}
        className="h-9 min-w-0 flex-1"
      />
    </div>
  );
}

function SendRowFields({
  item,
  onLabelChange,
  onPayloadChange,
  onEditKeyboard,
}: {
  item: TerminalShortcutItem;
  onLabelChange: (id: string, label: string) => void;
  onPayloadChange: (id: string, payload: string) => void;
  onEditKeyboard: (id: string) => void;
}) {
  const { t } = useTranslation();
  // payload 行内编辑用本地草稿（展示转义串），失焦时解析回原始序列，避免每次输入抖动
  const [payloadDraft, setPayloadDraft] = useState(() => escapeForDisplay(item.payload ?? ''));
  const [showPayload, setShowPayload] = useState(false);
  useEffect(() => {
    setPayloadDraft(escapeForDisplay(item.payload ?? ''));
  }, [item.payload]);

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2">
      <LabelInput
        item={item}
        onLabelChange={onLabelChange}
        placeholder={t('settings.terminal.shortcuts.labelPlaceholder')}
        className="h-9 min-w-0 flex-1 px-2 font-mono sm:w-24 sm:flex-none sm:px-2.5"
      />
      <Input
        value={payloadDraft}
        onChange={(e) => setPayloadDraft(e.target.value)}
        onBlur={() => onPayloadChange(item.id, parseEscapeSequence(payloadDraft))}
        placeholder={t('settings.terminal.shortcuts.payloadPlaceholder')}
        spellCheck={false}
        className={cn(
          'h-9 min-w-0 px-2 font-mono text-xs sm:block sm:flex-1 sm:px-2.5',
          showPayload ? 'order-last basis-full sm:order-none' : 'hidden'
        )}
        data-testid={`shortcut-editor-payload-${item.id}`}
      />
      <Button
        type="button"
        variant={showPayload ? 'secondary' : 'ghost'}
        size="icon-sm"
        className="shrink-0 sm:hidden"
        onClick={() => setShowPayload((prev) => !prev)}
        aria-expanded={showPayload}
        aria-label={t('settings.terminal.shortcuts.advanced')}
        title={t('settings.terminal.shortcuts.advanced')}
      >
        <CodeXml className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon-lg"
        className="shrink-0"
        onClick={() => onEditKeyboard(item.id)}
        aria-label={t('settings.terminal.shortcuts.keyboard.edit')}
        title={t('settings.terminal.shortcuts.keyboard.edit')}
        data-testid={`shortcut-keyboard-edit-${item.id}`}
      >
        <Keyboard className="h-4 w-4" />
      </Button>
    </div>
  );
}

function SortableShortcutRow({
  item,
  onLabelChange,
  onPayloadChange,
  onEditKeyboard,
  onRemove,
}: ShortcutRowHandlers & { item: TerminalShortcutItem }) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id });
  const action = item.type === 'action' ? item.action : undefined;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        'flex items-center gap-1.5 rounded-lg border border-border bg-background p-2 sm:gap-2 sm:p-2.5',
        isDragging && 'opacity-60 shadow-sm'
      )}
      data-testid={`shortcut-editor-row-${item.id}`}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={t('settings.terminal.shortcuts.dragHandle')}
        className="shrink-0 cursor-grab touch-none text-muted-foreground hover:text-foreground"
      >
        <GripVertical className="h-4 w-4" />
      </button>

      {action ? (
        <ActionRowFields item={item} action={action} onLabelChange={onLabelChange} />
      ) : (
        <SendRowFields
          item={item}
          onLabelChange={onLabelChange}
          onPayloadChange={onPayloadChange}
          onEditKeyboard={onEditKeyboard}
        />
      )}

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={() => onRemove(item.id)}
        aria-label={t('settings.terminal.shortcuts.delete')}
        data-testid={`shortcut-editor-remove-${item.id}`}
      >
        <Trash2 className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** 可拖拽的快捷键列表；排序结果经 onReorder 交回数据层。 */
export function ShortcutList({ items, onReorder, ...handlers }: ShortcutListProps) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over) return;
    onReorder(String(active.id), String(over.id));
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
        <div className="space-y-2" data-testid="shortcut-editor-list">
          {items.map((item) => (
            <SortableShortcutRow key={item.id} item={item} {...handlers} />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
