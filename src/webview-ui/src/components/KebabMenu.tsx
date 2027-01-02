import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Icon, IconName } from './ui/Icon';

interface MenuItem {
  label: string;
  icon?: IconName;
  action: string;
  separator?: boolean;
}

interface Props {
  items: MenuItem[];
  onSelect: (action: string) => void;
  /** Accessible name of the trigger (it has no visible text besides the glyph). */
  label?: string;
}

export function KebabMenu({ items, onSelect, label = 'More actions' }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Selectable (non-separator) items, in menu order — the arrow-key roving
  // focus walks this list, not the raw children.
  const selectable = items.filter(it => !it.separator);
  // Per-item selectable index, fixed at render time (a counter mutated inside
  // the ref callback would give every handler the same, last value).
  const selectableIndex: number[] = [];
  {
    let next = -1;
    for (const it of items) selectableIndex.push(it.separator ? -1 : ++next);
  }

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // Opening from the keyboard lands on the first item; Escape closes and
  // returns focus to the trigger so the menu is not a keyboard dead end.
  useEffect(() => {
    if (!open) return;
    itemRefs.current[0]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(true);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  const handleSelect = (action: string) => {
    setOpen(false);
    onSelect(action);
    triggerRef.current?.focus();
  };

  const focusItem = (idx: number) => {
    const n = selectable.length;
    if (n === 0) return;
    itemRefs.current[(idx + n) % n]?.focus();
  };

  const onItemKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        focusItem(idx + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        focusItem(idx - 1);
        break;
      case 'Home':
        e.preventDefault();
        focusItem(0);
        break;
      case 'End':
        e.preventDefault();
        focusItem(selectable.length - 1);
        break;
      case 'Tab':
        // A menu is not a tab stop: leave it and give focus back.
        close(true);
        break;
      default:
        break;
    }
  };

  return (
    <div className="kebab-menu" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-icon kebab-trigger"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div className="kebab-dropdown" role="menu" aria-label={label}>
          {items.map((item, i) =>
            item.separator ? (
              <div key={i} className="kebab-separator" role="separator" />
            ) : (
              <button
                key={i}
                ref={el => {
                  itemRefs.current[selectableIndex[i]] = el;
                }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="kebab-item"
                onClick={() => handleSelect(item.action)}
                onKeyDown={e => onItemKeyDown(e, selectableIndex[i])}
              >
                {item.icon && (
                  <span className="kebab-item-icon">
                    <Icon name={item.icon} size={12} />
                  </span>
                )}
                {item.label}
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}
