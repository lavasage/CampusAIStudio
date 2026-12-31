import { COPY } from '@campus-ai/shared';
import { useEffect, useRef, useState } from 'react';
import './cinema.css';
type Work = {
  id: string;
  title: string;
  authorName: string;
  year: number;
  mediaType: 'image' | 'video';
  mediaUrl: string;
};
const caption = (w: Work) => `《${w.title}》 · ${w.authorName} · ${w.year}`;
function Screen({ works, start, close }: { works: Work[]; start: number; close: () => void }) {
  const [index, set] = useState(start);
  const dialog = useRef<HTMLDialogElement>(null);
  const move = (n: number) => set((i) => (i + n + works.length) % works.length);
  const film = works[index]!;
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="screening"
      ref={dialog}
      aria-label={caption(film)}
      onClose={close}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current.close();
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') move(1);
        if (e.key === 'ArrowLeft') move(-1);
      }}
    >
      <figure>
        {film.mediaType === 'video' ? (
          <video key={film.id} src={film.mediaUrl} controls autoPlay playsInline />
        ) : (
          <img src={film.mediaUrl} alt={film.title} />
        )}
        <figcaption>
          <button onClick={() => move(-1)} aria-label={COPY.screening.previous}>
            ‹
          </button>
          {caption(film)}
          <button onClick={() => move(1)} aria-label={COPY.screening.next}>
            ›
          </button>
        </figcaption>
        <button
          className="screen-close"
          aria-label={COPY.screening.closeScreen}
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
      </figure>
    </dialog>
  );
}
function useWorks() {
  const [works, setWorks] = useState<Work[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/v1/public/showcase', {
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
    })
      .then(async (r) => {
        if (!r.ok) return;
        const data: Work[] = await r.json();
        if (Array.isArray(data))
          setWorks(
            data.filter(
              (w) =>
                w.mediaUrl === '/api/v1/public/showcase/' + encodeURIComponent(w.id) + '/media',
            ),
          );
      })
      .catch(() => setWorks([]));
    return () => controller.abort();
  }, []);
  return works;
}
export function Cinema() {
  const works = useWorks();
  const [index, set] = useState<number | null>(null);
  const reel = useRef<HTMLDivElement>(null);
  const drag = useRef({ x: 0, left: 0, dragged: false });
  useEffect(() => {
    const el = reel.current;
    if (!el) return;
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || !el || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [works]);
  if (!works.length) return null;
  const scroll = (n: number) =>
    reel.current?.scrollBy({
      left: n * (reel.current.firstElementChild!.clientWidth + 14),
      behavior: 'smooth',
    });
  return (
    <section className="cinema" aria-label={COPY.screening.cinema}>
      <div
        className="reel"
        ref={reel}
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, left: e.currentTarget.scrollLeft, dragged: false };
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 1 || e.pointerType !== 'mouse') return;
          const d = drag.current,
            dx = e.clientX - d.x;
          if (Math.abs(dx) > 5) {
            d.dragged = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.scrollLeft = d.left - dx;
          }
        }}
      >
        {works.map((w, i) => (
          <button
            key={w.id}
            onClick={(e) => {
              if (!e.detail || !drag.current.dragged) set(i);
            }}
          >
            {w.mediaType === 'image' ? (
              <img draggable={false} loading="lazy" alt="" src={w.mediaUrl} />
            ) : (
              <video muted preload="metadata" playsInline src={w.mediaUrl + '#t=0.1'} />
            )}
            <span>{caption(w)}</span>
          </button>
        ))}
      </div>
      <div className="reel-controls">
        <button aria-label={COPY.screening.left} onClick={() => scroll(-1)}>
          ‹
        </button>
        <button aria-label={COPY.screening.right} onClick={() => scroll(1)}>
          ›
        </button>
      </div>
      {index !== null && <Screen works={works} start={index} close={() => set(null)} />}
    </section>
  );
}
