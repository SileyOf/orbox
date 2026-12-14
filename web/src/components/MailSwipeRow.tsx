import { Archive } from 'lucide-react';
import { useRef, useState } from 'react';
import type { HTMLAttributes } from 'react';

const actionWidth = 80;

interface Props extends HTMLAttributes<HTMLDivElement> {
  revealed: boolean;
  onReveal: (show: boolean) => void;
  onArchive?: () => void;
}

/** 只跟踪单指横滑，不拦截原生滚动、缩放或桌面鼠标框选。 */
export function MailSwipeRow({ revealed: open, onReveal, onArchive, ...row }: Props) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const [offset, setOffset] = useState<number | null>(null);
  const revealed = open && !!onArchive;
  const distance = offset ?? (revealed ? actionWidth : 0);
  const reset = () => {
    start.current = null;
    setOffset(null);
  };

  return (
    <div
      className={`mail-swipe${revealed ? ' revealed' : ''}${offset !== null ? ' swiping' : ''}`}
      style={distance ? { transform: `translateX(-${distance}px)` } : undefined}
      onPointerDown={() => { moved.current = false; }}
      onTouchStart={(e) => {
        reset();
        if (!onArchive || e.touches.length !== 1 || !matchMedia('(max-width: 900px)').matches) return;
        if ((e.target as Element).closest('button, label, input, a')) return;
        const touch = e.touches[0];
        start.current = { x: touch.clientX, y: touch.clientY };
      }}
      onTouchMove={(e) => {
        if (!start.current) return;
        const dx = start.current.x - e.touches[0].clientX;
        const dy = Math.abs(start.current.y - e.touches[0].clientY);
        if (Math.max(Math.abs(dx), dy) < 10 && !moved.current) return;
        moved.current = true;
        if (e.touches.length !== 1 || Math.abs(dx) < dy * 2) return reset();
        setOffset(Math.min(actionWidth, Math.max(0, dx + (revealed ? actionWidth : 0))));
      }}
      onTouchCancel={reset}
      onTouchEnd={(e) => {
        if (start.current && moved.current && onArchive && !e.touches.length) {
          const dx = start.current.x - e.changedTouches[0].clientX;
          onReveal(revealed ? dx > -24 : dx >= 48);
        }
        reset();
      }}
      onClickCapture={(e) => {
        // 部分浏览器滑动后仍会合成 click；收起操作也不应同时打开邮件。
        const afterSwipe = moved.current && e.detail !== 0; // 键盘或辅助技术的点击不依赖 pointerdown
        if (!afterSwipe && (!revealed || (e.target as Element).closest('.swipe-archive'))) return;
        e.preventDefault();
        e.stopPropagation();
        if (!afterSwipe) onReveal(false);
      }}
    >
      <div {...row} />
      {!!distance && onArchive && (
        <button className="swipe-archive" style={{ width: actionWidth }} disabled={!revealed || offset !== null} onClick={onArchive}>
          <Archive size={19} />归档
        </button>
      )}
    </div>
  );
}
