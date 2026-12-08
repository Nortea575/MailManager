import { useRef, useState } from 'react';
import { defaultPaneWidths, minimumPaneWidths } from '../shared/mail';
import type { PaneWidths } from '../shared/mail';

const panes = {
  sidebarWidth: { label: '调整邮箱导航宽度', controls: 'navigation' },
  listWidth: { label: '调整邮件列表宽度', controls: 'mail-list-pane' },
};

export function PaneSeparator({ pane, width, maximum, saving, onPreview, onCommit }: {
  pane: keyof PaneWidths;
  width: number;
  maximum: number;
  saving: boolean;
  onPreview: (width: number | null) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const minimum = minimumPaneWidths[pane];
  const { label, controls } = panes[pane];
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));

  function cancelDrag(pointerId: number) {
    if (drag.current?.pointerId !== pointerId) return;
    drag.current = null;
    setDragging(false);
    onPreview(null);
  }

  return <div className="pane-separator" data-pane={pane} data-dragging={dragging} tabIndex={0}
    role="separator" aria-orientation="vertical" aria-controls={controls} aria-label={label}
    aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={width} aria-valuetext={`${width} 像素`}
    aria-disabled={saving || undefined} title="拖动或按左右方向键调整，双击或按 Enter 恢复默认宽度"
    onPointerDown={(event) => {
      if (saving || !event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
      setDragging(true);
    }}
    onPointerMove={(event) => {
      const current = drag.current;
      if (current?.pointerId !== event.pointerId) return;
      onPreview(clamp(current.startWidth + event.clientX - current.startX));
    }}
    onPointerUp={(event) => {
      const current = drag.current;
      if (current?.pointerId !== event.pointerId) return;
      drag.current = null;
      setDragging(false);
      const next = clamp(current.startWidth + event.clientX - current.startX);
      if (next === current.startWidth) onPreview(null);
      else onCommit(next);
    }}
    onPointerCancel={(event) => cancelDrag(event.pointerId)}
    onLostPointerCapture={(event) => cancelDrag(event.pointerId)}
    onDoubleClick={() => { if (!saving) onCommit(defaultPaneWidths[pane]); }}
    onKeyDown={(event) => {
      if (saving || dragging) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        onCommit(defaultPaneWidths[pane]);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const next = clamp(width + (event.key === 'ArrowLeft' ? -16 : 16));
        if (next !== width) onCommit(next);
      }
    }} />;
}
