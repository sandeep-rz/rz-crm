import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BlockedDestinationError,
  ResponseTooLargeError,
  isBlockedDestinationError,
  pinnedFetch,
} from './pinned-fetch';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        })
    )
  );
});

async function listen(
  handler: Parameters<typeof createServer>[1]
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('pinnedFetch', () => {
  it('refuses a loopback destination', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.end('should-not-connect');
    });
    await expect(pinnedFetch(url, { redirect: 'manual' })).rejects.toSatisfy(
      (err: unknown) => isBlockedDestinationError(err)
    );
  });

  it('connects to an operator-approved private host', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });

    const res = await pinnedFetch(
      url,
      { redirect: 'manual' },
      { allowPrivateHosts: ['127.0.0.1'] }
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('rejects a response larger than the byte cap', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('abcdefghij');
    });

    const res = await pinnedFetch(
      url,
      { redirect: 'manual' },
      { allowPrivateHosts: ['127.0.0.1'], maxResponseBytes: 4 }
    );
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('exposes BlockedDestinationError as a typed failure', () => {
    expect(new BlockedDestinationError('127.0.0.1').code).toBe(
      'ERR_BLOCKED_DESTINATION'
    );
  });
});
