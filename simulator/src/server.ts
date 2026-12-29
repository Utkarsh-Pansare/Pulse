import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outageAtMs, recoveryAtMs, selectScenario } from './scenarios.js';

export function createSimulatorServer(seed = 42, log: (event: object) => void = (event) => console.log(JSON.stringify(event))) {
  let startedAt = 0;
  const elapsed = () => Math.floor(performance.now() - startedAt);
  const server = createServer((request, response) => {
    const path = request.url?.split('?', 1)[0] ?? '';
    const scenario = request.method === 'GET' ? selectScenario(path, seed, elapsed()) : null;
    if (!scenario) {
      response.writeHead(404).end();
      return;
    }

    const send = () => response.writeHead(scenario.status, { 'Content-Type': 'text/plain' }).end(String(scenario.status));
    if (scenario.delayMs === 0) {
      send();
    } else {
      const timer = setTimeout(send, scenario.delayMs);
      response.once('close', () => clearTimeout(timer));
    }
  });

  server.on('listening', () => {
    startedAt = performance.now();
    log({ event: 'plan', path: '/recovery', seed, at: new Date().toISOString(), outageAtMs, recoveryAtMs });

    const transition = (event: 'outage' | 'recovery', offsetMs: number) => setTimeout(() => {
      log({ event, path: '/recovery', seed, at: new Date().toISOString(), elapsedMs: elapsed() });
    }, Math.max(0, offsetMs - elapsed()));
    const outage = transition('outage', outageAtMs);
    const recovery = transition('recovery', recoveryAtMs);
    server.once('close', () => {
      clearTimeout(outage);
      clearTimeout(recovery);
    });
  });

  return server;
}

function main(args: string[]) {
  const seedInput = args.length === 0 ? '42' : args[1];
  const seed = Number(seedInput);
  if ((args.length !== 0 && (args.length !== 2 || args[0] !== '--seed')) ||
      !/^-?\d+$/.test(seedInput) || !Number.isSafeInteger(seed)) {
    throw new Error('Expected an integer seed as --seed followed by its value.');
  }

  const portInput = process.env.SIMULATOR_PORT ?? '4000';
  const port = Number(portInput);
  if (!/^\d+$/.test(portInput) || port < 1 || port > 65535) {
    throw new Error('SIMULATOR_PORT must be an integer from 1 to 65535.');
  }

  const server = createSimulatorServer(seed);
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Could not run the simulator on port ${port} (${error.code ?? 'server error'}).`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => console.log(`Pulse simulator listening on http://127.0.0.1:${port}`));

  const stop = () => {
    if (server.listening) server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
