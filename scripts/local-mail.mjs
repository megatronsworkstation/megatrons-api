import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { once } from 'node:events';

/** Local acceptance fixture only. No messages leave this process. */
export async function startLocalMail() {
  const messages = new Map();
  let failNext = false;
  const server = createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/send' ||
      req.headers.authorization !== 'Bearer sk_e2e_local'
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (failNext) {
      failNext = false;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: { code: 'UNAVAILABLE' } }));
      return;
    }
    const key = req.headers['idempotency-key'];
    if (!messages.has(key)) messages.set(key, body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: { emails: [{ email: `fixture-${messages.size}`, contact: { email: body.to } }] },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    messages,
    failOnce: () => {
      failNext = true;
    },
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
