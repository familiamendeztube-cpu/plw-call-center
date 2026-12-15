import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { cx } from '@/components/ui/cx';

interface DrawerProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  side?: 'left' | 'right';
  /** Room for a whole customer record instead of a list. */
  wide?: boolean;
}

export function Drawer({
  open,
  title,
  onClose,
  children,
  side = 'left',
  wide = false,
}: DrawerProps) {
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    panelRef.current?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  // On body, not in place: a glass panel (backdrop-filter) becomes the frame of any fixed
  // element inside it, which squeezed the drawer into that panel and clipped it.
  return createPortal(
    <div className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label="Cerrar panel"
        className="absolute inset-0 bg-black/60 animate-fade-in"
        onClick={onClose}
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={cx(
          'glass-panel-strong absolute bottom-0 top-0 flex flex-col rounded-none shadow-raised outline-none',
          wide ? 'w-[min(52rem,96vw)]' : 'w-[min(20rem,88vw)]',
          side === 'left' ? 'left-0 animate-slide-in-left' : 'right-0 animate-slide-in-right'
        )}
      >
        <div className="flex items-center justify-between border-b border-neutral-200 px-4 py-3">
          <span className="text-sm font-semibold text-plw-ink">{title}</span>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Cerrar panel">
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>,
    document.body
  );
}
