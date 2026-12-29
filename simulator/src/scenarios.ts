export const outageAtMs = 5_000;
export const recoveryAtMs = 35_000;

function unstableStatus(seed: number, slot: number) {
  let value = (seed | 0) ^ Math.imul(Math.floor(seed / 2 ** 32), 0x9e3779b1) ^ slot;
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return ((value ^ (value >>> 16)) & 1) === 0 ? 200 : 503;
}

export function selectScenario(path: string, seed: number, elapsedMs: number) {
  const slot = Math.floor(elapsedMs / 1000);
  switch (path) {
    case '/healthy': return { status: 200, delayMs: 0 };
    case '/slow': return { status: 200, delayMs: 900 };
    case '/failure': return { status: 500, delayMs: 0 };
    case '/unavailable': return { status: 503, delayMs: 0 };
    case '/timeout': return { status: 200, delayMs: 3_000 };
    case '/unstable': return { status: unstableStatus(seed, slot), delayMs: 0 };
    case '/degraded': return { status: 200, delayMs: Math.min(slot * 100, 1_500) };
    case '/recovery': return { status: elapsedMs >= outageAtMs && elapsedMs < recoveryAtMs ? 503 : 200, delayMs: 0 };
    default: return null;
  }
}
