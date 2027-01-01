import { useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { amber, parts, purple, red, type Step } from './scenarios';

export type Paint = (clock: number, progress: number, reduced: boolean) => void;
const routes = [[0, 1], [1, 2], [2, 3], [3, 2], [2, 4], [4, 5], [5, 6], [5, 7], [7, 8], [5, 0]];
const desktop = [[83, 69], [277, 69], [487, 69], [706, 69], [399, 231], [237, 231], [75, 231], [560, 231], [723, 231]];
const mobile = [[76, 56], [240, 56], [404, 56], [404, 218], [240, 218], [76, 218], [76, 378], [240, 378], [404, 378]];
const glyphs = [
  <><circle r="14" /><path className="gear" d="M0 -10V0L7 3" /><path d="M-4-18h8" /></>,
  <><path d="M-15 2L0 9 15 2M-15 9L0 16 15 9" /><path className="lift" d="M-15-5L0-13 15-5 0 2Z" /></>,
  <><g className="gear"><path d="M0-17v6M0 11v6M-17 0h6M11 0h6M-12-12l4 4M8 8l4 4M12-12L8-8M-8 8l-4 4" strokeWidth="4" /><circle r="12" /></g><circle r="4" /></>,
  <><rect x="-17" y="-13" width="34" height="26" rx="6" /><path className="breathe" d="M-12 1h6l4-8 5 14 3-6h6" /></>,
  <><path d="M0-16 16 0 0 16-16 0Z" /><path className="breathe" d="M0-7v8m0 5v.5" strokeWidth="3" /></>,
  <><ellipse cy="-10" rx="14" ry="5" /><path d="M-14-10V10C-14 17 14 17 14 10V-10" /><path className="breathe" d="M-14 0C-14 7 14 7 14 0" /></>,
  <><rect x="-16" y="-13" width="32" height="23" rx="4" /><path d="M0 10v5m-7 0H7" /><path className="lift" d="M-10 3l6-6 6 4 8-8" /></>,
  <g className="lift"><rect x="-16" y="-11" width="32" height="22" rx="3" /><path d="M-15-9L0 2 15-9" /></g>,
  <><path d="M-16 1l5-13h22l5 13v11h-32ZM-16 1h10l3 4h6l3-4h10" /><path className="lift" d="M0-8v8m-4-4 4 4 4-4" /></>,
];

function connection(points: number[][], from: number, to: number, index: number, small: boolean) {
  if (small && index === 3) return 'M404 218C481 168 481 106 404 56';
  if (small && index === 7) return 'M76 218 C168 218 160 378 240 378';
  if (small && index === 9) return 'M76 218 C-12 218 -12 56 76 56';
  if (!small && index === 3) return 'M706 69C596.5 97 596.5 41 487 69';
  if (!small && index === 4) return 'M487 69 C368 69 470 218 399 231';
  if (!small && index === 7) return 'M237 231 C237 149 560 149 560 231';
  if (!small && index === 9) return 'M237 231 C184 183 144 197 83 69';
  const [x, y] = points[from], [u, v] = points[to], mid = (x + u) / 2;
  if (y === v) return `M${x} ${y} C${mid} ${y - 28} ${mid} ${v + 28} ${u} ${v}`;
  return small ? `M${x} ${y} C${x + 77} ${y + 50} ${u + 77} ${v - 50} ${u} ${v}`
    : `M${x} ${y} C${x} ${y + 90} ${u} ${v - 90} ${u} ${v}`;
}

export function SystemMap({ step, index, engineering, onInspect, ref }: {
  step: Step; index: number; engineering: boolean; onInspect: (node: number, trigger: SVGGElement) => void; ref: Ref<Paint>;
}) {
  const prefix = useId();
  const world = useRef<SVGSVGElement>(null);
  const wires = useRef<(SVGPathElement | null)[]>([]);
  const signals = useRef<(SVGGElement | null)[]>([]);
  const lengths = useRef<number[]>([]);
  const lastPaint = useRef<[number, number, boolean]>([0, 0, true]);
  const [small, setSmall] = useState(false);
  const points = small ? mobile : desktop;
  const active = new Set(step.edges.flatMap(edge => routes[edge]));
  const labels = ['5 s interval', step.queue, step.worker, step.api, step.health, 'In sync', 'SSE + REST', step.mail, `${step.emails} sent`];

  useLayoutEffect(() => {
    const node = world.current;
    if (!node) return;
    const resize = () => { if (node.clientWidth) setSmall(node.clientWidth < 590); };
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const paint: Paint = (clock, progress, reduced) => {
    lastPaint.current = [clock, progress, reduced];
    step.edges.forEach((edge, position) => {
      const wire = wires.current[edge], group = signals.current[edge], length = lengths.current[edge];
      if (!wire?.getPointAtLength || !group || !length) return;
      const idle = (clock / 1600 - position + 30_000) % 3;
      const fraction = reduced ? .52 : index === 0 ? (idle > 1 ? 0 : idle)
        : Math.max(0, Math.min(1, (progress * 1.22 * step.edges.length - position) * .95));
      const distance = length * fraction;
      const point = wire.getPointAtLength(distance);
      let trail = '';
      for (let sample = 0; sample <= 8; sample++) {
        const point = wire.getPointAtLength(Math.max(0, distance - (8 - sample) * 3));
        trail += `${sample ? 'L' : 'M'}${point.x} ${point.y}`;
      }
      group.children[1].setAttribute('d', trail);
      group.children[2].setAttribute('d', trail);
      group.children[3].setAttribute('transform', `translate(${point.x} ${point.y})`);
    });
  };
  useImperativeHandle(ref, () => paint);
  useLayoutEffect(() => {
    lengths.current = wires.current.map(wire => wire?.getTotalLength?.() ?? 0);
    paint(...lastPaint.current);
  }, [small]);

  return <svg ref={world} className="lab-world" viewBox={small ? '0 0 480 468' : '0 0 800 355'} role="group"
    aria-label="Interactive architecture. Select a component to learn more.">
    <defs>
      <filter id={`${prefix}-glow`} x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="4" /></filter>
      <radialGradient id={`${prefix}-halo`}><stop stopColor="currentColor" stopOpacity=".28" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" /></radialGradient>
    </defs>
    {routes.map(([from, to], edge) => <path key={edge} id={`${prefix}-wire-${edge}`} className="wire"
      ref={node => { wires.current[edge] = node; }} d={connection(points, from, to, edge, small)} opacity={edge === 3 ? 0 : .8}
      style={{ stroke: step.edges.includes(edge) || edge === 2 && step.edges.includes(3) ? step.color : undefined }} />)}
    {step.edges.map(edge => <g key={edge} ref={node => { signals.current[edge] = node; }} stroke={step.color}
      fill="none" strokeLinecap="round" aria-hidden="true">
      <use href={`#${prefix}-wire-${edge}`} strokeWidth="2" opacity=".32" />
      <path strokeWidth="7" opacity=".5" filter={`url(#${prefix}-glow)`} /><path strokeWidth="2.4" />
      <g>{edge === 7 || edge === 8 ? <g strokeWidth="1.6" fill="var(--face)">
        <rect x="-9" y="-6" width="18" height="12" rx="2" /><path d="M-9-5L0 1L9-5" fill="none" />
      </g> : <circle r="3.4" fill={step.color} stroke="var(--paper)" />}</g>
    </g>)}
    {parts.map(([name, , tech], node) => {
      const on = active.has(node);
      const color = (node === 3 && step.api === 'HTTP 500') || (node === 2 && step.worker === 'Offline') ? red
        : node === 3 && step.api.startsWith('Slow') ? amber : on ? step.color : node >= 7 ? purple : 'var(--dim)';
      return <g key={name} className={on ? 'unit live' : 'unit'} transform={`translate(${points[node].join(' ')})`}
        style={{ color }} tabIndex={0} role="button" aria-label={`Inspect ${name}`}
        onClick={event => onInspect(node, event.currentTarget)} onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onInspect(node, event.currentTarget);
        }}>
        <circle className="halo" r="64" fill={`url(#${prefix}-halo)`} opacity={on ? 1 : 0} />
        <g className="inner">
          <circle className={on ? 'ring pulse' : 'ring'} r="33" fill="none" stroke="currentColor" opacity="0" />
          <rect x="-32" y="-26" width="64" height="62" rx="19" fill="var(--surface)" stroke="var(--wire)" />
          <rect className="disc" x="-32" y="-32" width="64" height="62" rx="19" fill="var(--face)" stroke={on ? 'currentColor' : 'var(--wire)'} strokeWidth="1.5" />
          <g fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">{glyphs[node]}</g>
        </g>
        <text textAnchor="middle" y="57">{name}</text><text className="sub" textAnchor="middle" y="75">{engineering ? tech : labels[node]}</text>
      </g>;
    })}
  </svg>;
}
