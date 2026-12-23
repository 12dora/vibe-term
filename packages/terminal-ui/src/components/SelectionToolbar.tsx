import { Button } from '@vibeterm/ui/button';
import { ClipboardPaste, Copy, X } from 'lucide-react';
import { forwardRef, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { createToolbarActionBinder } from './selection-toolbar-action';

interface SelectionToolbarProps {
  visible: boolean;
  canPaste: boolean;
  showCopy?: boolean;
  style?: { left: number; top: number };
  onCopy: () => void;
  onPaste: () => void;
  onDismiss: () => void;
}

export const SelectionToolbar = forwardRef<HTMLDivElement, SelectionToolbarProps>(
  function SelectionToolbar(
    { visible, canPaste, showCopy = true, style, onCopy, onPaste, onDismiss },
    ref
  ) {
    const { t } = useTranslation();
    const copyRef = useRef(onCopy);
    const pasteRef = useRef(onPaste);
    const dismissRef = useRef(onDismiss);
    copyRef.current = onCopy;
    pasteRef.current = onPaste;
    dismissRef.current = onDismiss;

    const copyAction = useMemo(() => createToolbarActionBinder(() => copyRef.current()), []);
    const pasteAction = useMemo(() => createToolbarActionBinder(() => pasteRef.current()), []);
    const dismissAction = useMemo(() => createToolbarActionBinder(() => dismissRef.current()), []);

    if (!visible) {
      return null;
    }

    const anchored = style !== undefined;
    const className = anchored
      ? 'vibeterm-reveal absolute z-20 flex items-center gap-1 rounded-lg border bg-background/95 p-1 shadow-md backdrop-blur'
      : 'vibeterm-reveal absolute top-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-background/95 p-1 shadow-md backdrop-blur';

    return (
      <div
        ref={ref}
        className={className}
        style={anchored ? { left: style.left, top: style.top } : undefined}
        data-testid="terminal-selection-toolbar"
      >
        {showCopy && (
          <Button
            variant="ghost"
            onPointerUp={copyAction.onPointerUp}
            onMouseDown={copyAction.onMouseDown}
            onClick={copyAction.onClick}
            data-testid="terminal-selection-copy"
          >
            <Copy />
            {t('terminal.copy')}
          </Button>
        )}
        {canPaste && (
          <Button
            variant="ghost"
            onPointerUp={pasteAction.onPointerUp}
            onMouseDown={pasteAction.onMouseDown}
            onClick={pasteAction.onClick}
            data-testid="terminal-selection-paste"
          >
            <ClipboardPaste />
            {t('terminal.paste')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="text-muted-foreground"
          onPointerUp={dismissAction.onPointerUp}
          onMouseDown={dismissAction.onMouseDown}
          onClick={dismissAction.onClick}
          aria-label={t('terminal.clearSelection')}
          data-testid="terminal-selection-dismiss"
        >
          <X />
        </Button>
      </div>
    );
  }
);
