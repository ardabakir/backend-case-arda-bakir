import { once } from 'node:events';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectRedis, createRedisClient, REDIS_SOCKET_TIMEOUT_MS } from '../../../src/cache/redis-client.js';

const silentLog = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * A minimal RESP server: answers INFO with a "ready" payload and any other
 * command with +OK, until `hang` is called; after that it reads but never
 * replies, like a paused or blackholed Redis with the TCP connection still open.
 */
function fakeRedis(): { server: Server; sockets: Socket[]; hang: () => void } {
  let hanging = false;
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        const cmd = parseCommand(buf);
        if (!cmd) break;
        buf = buf.slice(cmd.consumed);
        if (hanging) continue;
        if (cmd.name === 'info') {
          const info = 'redis_version:7.0.0\r\nloading:0\r\n';
          socket.write('$' + String(info.length) + '\r\n' + info + '\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  return { server, sockets, hang: () => (hanging = true) };
}

/** Parses one RESP array command (*N, then N × $len + arg) from the front of buf. */
function parseCommand(buf: string): { name: string; consumed: number } | undefined {
  const head = /^\*(\d+)\r\n/.exec(buf);
  if (!head) return undefined;
  let pos = head[0].length;
  const args: string[] = [];
  for (let i = 0; i < Number(head[1]); i++) {
    const len = /^\$(\d+)\r\n/.exec(buf.slice(pos));
    if (!len) return undefined;
    pos += len[0].length;
    const n = Number(len[1]);
    if (buf.length < pos + n + 2) return undefined;
    args.push(buf.slice(pos, pos + n));
    pos += n + 2;
  }
  return { name: (args[0] ?? '').toLowerCase(), consumed: pos };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('createRedisClient', () => {
  it('drops a hung connection instead of queueing commands forever (review F-1)', async () => {
    const fake = fakeRedis();
    fake.server.listen(0, '127.0.0.1');
    await once(fake.server, 'listening');
    const { port } = fake.server.address() as AddressInfo;

    const redis = createRedisClient(
      { redisUrl: `redis://127.0.0.1:${port}/0`, redisCommandTimeoutMs: 50 },
      silentLog,
    );
    cleanup = async () => {
      redis.disconnect();
      for (const s of fake.sockets) s.destroy();
      await new Promise((resolve) => fake.server.close(resolve));
    };
    expect(await connectRedis(redis, silentLog)).toBe(true);
    // ioredis's in-flight reply queue (private; replaced on close, so read it fresh).
    const queued = () => (redis as unknown as { commandQueue: { length: number } }).commandQueue.length;

    fake.hang();
    // Not events.once: that rejects on the 'error' event the socket timeout emits.
    const closed = new Promise<void>((resolve) => redis.once('close', () => resolve()));
    const results = await Promise.allSettled(Array.from({ length: 100 }, () => redis.get('k')));

    // Every caller gets its command timeout, but without socketTimeout the
    // commands would stay queued in memory for as long as the hang lasts.
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(queued()).toBe(100);

    // After REDIS_SOCKET_TIMEOUT_MS of silence the client destroys the socket
    // and reconnects with a fresh, empty queue. While Redis still hangs the new
    // connection never becomes ready, so new commands fail at once instead of
    // queueing (the offline queue is off): the queue can't keep growing.
    const start = Date.now();
    await closed;
    expect(Date.now() - start).toBeLessThan(REDIS_SOCKET_TIMEOUT_MS + 500);
    await new Promise<void>((resolve) => redis.once('connect', () => resolve()));
    expect(redis.status).not.toBe('ready');
    // Only the new connection's handshake (INFO ready check, CLIENT SETINFO) waits.
    const handshake = queued();
    expect(handshake).toBeLessThan(10);
    const t = Date.now();
    await Promise.allSettled(Array.from({ length: 100 }, () => redis.get('k')));
    expect(Date.now() - t).toBeLessThan(40); // rejected without waiting for the 50 ms timeout
    expect(queued()).toBe(handshake);
  });
});
