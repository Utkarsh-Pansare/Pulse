import { useImperativeHandle, useRef, type Ref } from 'react';
import { amber, mint, red, type Health } from './scenarios';
import type { Paint } from './SystemMap';

const beat = [[11, 0], [16, -4], [21, 0], [32, 0], [36, 6], [41, -32], [46, 23], [51, -6],
  [56, 0], [64, 0], [70, -5], [75, -6], [81, 0], [102, 0]];

function waveform(health: Health, clock: number) {
  const rate = health === 'Degraded' ? 154 : 102;
  const amplitude = health === 'Down' ? 0 : health === 'Recovering' ? .55 : health === 'Stale' ? .16 : 1;
  const offset = (clock * .056) % rate;
  let path = '';
  for (let i = -1; i < 6; i++) {
    const x = i * rate - offset;
    const height = amplitude * (health === 'Suspected' && i % 2 === 0 ? .08 : 1);
    path += `${i === -1 ? 'M' : 'L'}${x} 43`;
    for (const [time, y] of beat) path += `L${x + time * rate / 102} ${43 + y * height}`;
  }
  return path;
}

export function Heartbeat({ health, ref }: { health: Health; ref: Ref<Paint> }) {
  const path = useRef<SVGPathElement>(null);
  useImperativeHandle(ref, () => (clock, _progress, reduced) => {
    path.current?.setAttribute('d', waveform(health, reduced ? 0 : clock));
  }, [health]);
  return <div className="wave" style={{ color: health === 'Healthy' ? mint : health === 'Down' ? red : amber }}>
    <svg className="lab-ecg" viewBox="0 0 360 84" preserveAspectRatio="none" aria-hidden="true">
      <path ref={path} d={waveform(health, 0)} fill="none" stroke="currentColor" strokeWidth="2.3"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </div>;
}
