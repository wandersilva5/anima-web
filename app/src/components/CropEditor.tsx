import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Icon } from './Icon';

/** Proporcoes de recorte oferecidas (largura:altura). */
export const CROP_RATIOS = ['3:4', '9:16', '4:3', '16:9'] as const;

/** Retangulo em pixels do ARQUIVO ORIGINAL (e e o que o servidor recebe). */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Props {
  /** Imagem exibida (pode ser a derivada de ate 1440px). */
  src: string;
  alt: string;
  /** Proporcao escolhida no menu, ex.: '16:9'. */
  ratio: string;
  /** Dimensoes do arquivo original, para escalar o recorte escolhido. */
  origWidth: number;
  origHeight: number;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onApply: (rect: CropRect) => void;
}

/** Caixa da imagem dentro do palco, em pixels da tela. */
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** Maior retangulo com a proporcao pedida que cabe em width x height, centrado. */
function fitRect(width: number, height: number, ratio: string): CropRect {
  const [num, den] = ratio.split(':').map(Number);
  const target = num / den;
  let w: number;
  let h: number;
  if (width / height > target) {
    h = height;
    w = h * target;
  } else {
    w = width;
    h = w / target;
  }
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

/**
 * Editor de recorte: mostra a imagem com a area mantida clara e o resto
 * escurecido, deixa arrastar o enquadro (sem redimensionar) e só aplica
 * quando o usuario confirma.
 */
export default function CropEditor({
  src,
  alt,
  ratio,
  origWidth,
  origHeight,
  busy,
  error,
  onCancel,
  onApply,
}: Props) {
  const [activeRatio, setActiveRatio] = useState(ratio);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [rect, setRect] = useState<CropRect | null>(null);
  const [box, setBox] = useState<Box | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; pointerX: number; pointerY: number; rect: CropRect; scale: number } | null>(
    null,
  );

  const measure = useCallback(() => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img || !img.naturalWidth) return;
    const stageBox = stage.getBoundingClientRect();
    const imgBox = img.getBoundingClientRect();
    setBox({
      left: imgBox.left - stageBox.left,
      top: imgBox.top - stageBox.top,
      width: imgBox.width,
      height: imgBox.height,
    });
  }, []);

  const handleLoad = useCallback(() => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    setNat({ w, h });
    setRect(fitRect(w, h, activeRatio));
    measure();
  }, [activeRatio, measure]);

  // A imagem exibida pode trocar de tamanho (janela redimensionada, chrome
  // aparecendo/desaparecendo): recalcula a caixa por onde o recorte e medido.
  useEffect(() => {
    measure();
    window.addEventListener('resize', measure);
    const stage = stageRef.current;
    const observer =
      stage && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure()) : null;
    if (stage && observer) observer.observe(stage);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [measure, nat]);

  const switchRatio = (next: string) => {
    setActiveRatio(next);
    if (nat) setRect(fitRect(nat.w, nat.h, next));
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!nat || !rect || busy) return;
    const scale = box && box.width > 0 ? box.width / nat.w : 1;
    drag.current = {
      id: event.pointerId,
      pointerX: event.clientX,
      pointerY: event.clientY,
      rect,
      scale,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId || !nat) return;
    const dx = (event.clientX - current.pointerX) / current.scale;
    const dy = (event.clientY - current.pointerY) / current.scale;
    setRect({
      ...current.rect,
      x: clamp(current.rect.x + dx, 0, nat.w - current.rect.width),
      y: clamp(current.rect.y + dy, 0, nat.h - current.rect.height),
    });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === event.pointerId) drag.current = null;
  };

  // Setas no pegador central: move o enquadramento sem tirar as maos do teclado.
  const nudge = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!nat || !rect || busy) return;
    const step = event.shiftKey ? 40 : 8;
    const delta =
      event.key === 'ArrowLeft'
        ? { x: -step, y: 0 }
        : event.key === 'ArrowRight'
          ? { x: step, y: 0 }
          : event.key === 'ArrowUp'
            ? { x: 0, y: -step }
            : event.key === 'ArrowDown'
              ? { x: 0, y: step }
              : null;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    setRect({
      ...rect,
      x: clamp(rect.x + delta.x, 0, nat.w - rect.width),
      y: clamp(rect.y + delta.y, 0, nat.h - rect.height),
    });
  };

  const apply = () => {
    if (!nat || !rect || busy) return;
    // A imagem exibida e uma derivada: converte para pixels do arquivo original.
    const scaleX = origWidth / nat.w;
    const scaleY = origHeight / nat.h;
    const x = clamp(Math.round(rect.x * scaleX), 0, origWidth - 1);
    const y = clamp(Math.round(rect.y * scaleY), 0, origHeight - 1);
    const width = clamp(Math.round(rect.width * scaleX), 1, origWidth - x);
    const height = clamp(Math.round(rect.height * scaleY), 1, origHeight - y);
    onApply({ x, y, width, height });
  };

  const preview = rect
    ? `${Math.max(1, Math.round(rect.width * (origWidth / (nat?.w || 1))))} × ${Math.max(
        1,
        Math.round(rect.height * (origHeight / (nat?.h || 1))),
      )}`
    : '';

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/95">
      <div className="safe-top flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-3">
        <span className="text-[11px] text-white/60">Proporção</span>
        {CROP_RATIOS.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => switchRatio(item)}
            disabled={busy}
            className={`rounded-full border px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-40 ${
              item === activeRatio
                ? 'border-accent bg-accent text-white'
                : 'border-white/15 bg-white/10 active:bg-white/25'
            }`}
          >
            {item}
          </button>
        ))}
      </div>

      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3"
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={handleLoad}
          className="block max-h-full max-w-full select-none"
        />

        {box && nat && rect && (
          <div
            className="pointer-events-none absolute"
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
          >
            <div
              className="pointer-events-auto absolute cursor-move touch-none"
              style={{
                left: `${(rect.x / nat.w) * 100}%`,
                top: `${(rect.y / nat.h) * 100}%`,
                width: `${(rect.width / nat.w) * 100}%`,
                height: `${(rect.height / nat.h) * 100}%`,
                boxShadow: '0 0 0 9999px rgba(0,0,0,0.65)',
              }}
              onPointerDown={startDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              role="presentation"
            >
              <div className="absolute inset-0 border-2 border-white/90" />
              <div className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
              <div className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
              <div className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
              <div className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
              {/* Pegador central: alvo de arraste no celular e setas do teclado. */}
              <div
                role="button"
                tabIndex={0}
                aria-label="Arrastar enquadramento (setas movem)"
                onKeyDown={nudge}
                className="absolute left-1/2 top-1/2 grid h-11 w-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/45 text-white/90 ring-1 ring-white/60 active:bg-black/65"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 4v16M4 12h16M12 4 9.5 6.5M12 4l2.5 2.5M12 20l-2.5-2.5M12 20l2.5-2.5M4 12l2.5-2.5M4 12l2.5 2.5M20 12l-2.5-2.5M20 12l-2.5 2.5" />
                </svg>
              </div>
            </div>
          </div>
        )}

        {!nat && (
          <div className="h-9 w-9 animate-spin rounded-full border-2 border-ink-600 border-t-accent" />
        )}
      </div>

      <div className="safe-bottom border-t border-white/10 bg-black/80 px-3 py-3">
        {error && (
          <p className="mb-2 rounded-xl border border-red-500/30 bg-red-950/90 px-3 py-2 text-[12px] text-red-100">
            {error}
          </p>
        )}
        <div className="flex items-center gap-3">
          <span className="min-w-0 truncate text-[11px] text-white/60">
            Arraste para posicionar{preview ? ` · ${preview}` : ''}
          </span>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="btn-ghost flex-1 py-2.5 disabled:opacity-40"
          >
            <Icon name="close" className="mr-1 inline h-4 w-4" />
            Cancelar
          </button>
          <button
            type="button"
            onClick={apply}
            disabled={busy || !rect}
            className="btn-primary flex-1 py-2.5 disabled:opacity-40"
          >
            <Icon name="crop" className="mr-1 inline h-4 w-4" />
            Recortar
          </button>
        </div>
      </div>
    </div>
  );
}
