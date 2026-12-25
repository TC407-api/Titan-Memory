import { once } from 'node:events';
import { createServer } from 'node:net';
import { startHttpServer } from '../src/mcp/http-server';

it('rejects startup when the HTTP port is already in use', async () => {
  const host = '127.0.0.1';
  const occupied = createServer().listen(0, host);
  await once(occupied, 'listening');
  try {
    const address = occupied.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
    const before = process.listenerCount('SIGTERM');
    await expect(startHttpServer({ host, port: address.port })).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    expect(process.listenerCount('SIGTERM')).toBe(before);
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
});
