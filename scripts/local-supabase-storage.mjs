import { Buffer } from 'node:buffer';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { URL } from 'node:url';

/**
 * Test-only stand-in for the Supabase Storage REST endpoints supabase-js calls for a private
 * bucket: upload, exists (HEAD), sign, signed GET and batch remove. It does not certify
 * Supabase's own policies; it checks the service role key and signed-URL expiry.
 */
export async function startLocalSupabaseStorage({ bucket = 'receipts' } = {}) {
  const serviceKey = `test-service-role-${randomUUID()}`;
  const objects = new Map();
  const calls = [];
  const sign = (body) => createHmac('sha256', serviceKey).update(body).digest('base64url');
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const notFound = (res) =>
    json(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://local');
    const path = decodeURIComponent(url.pathname);
    calls.push({ method: req.method, path });
    const signed = /^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/.exec(path);

    if (req.method === 'GET' && signed) {
      // Signed download: no key needed, the token is the credential.
      const [payload, mac] = (url.searchParams.get('token') ?? '').split('.');
      const expected = sign(payload ?? '');
      if (!payload || !mac || mac.length !== expected.length)
        return json(res, 400, { message: 'Invalid token' });
      if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected)))
        return json(res, 400, { message: 'Invalid token' });
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (claims.url !== `${signed[1]}/${signed[2]}` || claims.exp < Date.now() / 1000)
        return json(res, 400, { message: 'Token expired' });
      const object = objects.get(claims.url);
      if (!object) return notFound(res);
      const download = url.searchParams.get('download');
      res.writeHead(200, {
        'content-type': object.contentType,
        ...(download !== null
          ? { 'content-disposition': `attachment; filename="${download || signed[2]}"` }
          : {}),
      });
      return res.end(object.bytes);
    }

    if (req.headers.authorization !== `Bearer ${serviceKey}`)
      return json(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'Invalid key' });

    if (req.method === 'POST' && signed) {
      const key = `${signed[1]}/${signed[2]}`;
      if (!objects.has(key)) return notFound(res);
      const { expiresIn } = JSON.parse(body.toString() || '{}');
      const payload = Buffer.from(
        JSON.stringify({ url: key, exp: Math.floor(Date.now() / 1000) + Number(expiresIn) }),
      ).toString('base64url');
      return json(res, 200, {
        signedURL: `/object/sign/${key}?token=${payload}.${sign(payload)}`,
      });
    }

    const object = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(path);
    if (object && object[1] !== bucket) return json(res, 400, { message: 'Bucket not found' });
    if (req.method === 'POST' && object) {
      const key = `${object[1]}/${object[2]}`;
      if (objects.has(key) && req.headers['x-upsert'] !== 'true')
        return json(res, 400, {
          statusCode: '409',
          error: 'Duplicate',
          message: 'The resource already exists',
        });
      objects.set(key, { bytes: body, contentType: req.headers['content-type'] });
      return json(res, 200, { Key: key, Id: randomUUID() });
    }
    if (req.method === 'HEAD' && object) {
      res.writeHead(objects.has(`${object[1]}/${object[2]}`) ? 200 : 404);
      return res.end();
    }

    const bucketPath = /^\/storage\/v1\/object\/([^/]+)$/.exec(path);
    if (req.method === 'DELETE' && bucketPath) {
      const { prefixes = [] } = JSON.parse(body.toString() || '{}');
      const removed = prefixes.filter((p) => objects.delete(`${bucketPath[1]}/${p}`));
      return json(
        res,
        200,
        removed.map((name) => ({ name, bucket_id: bucketPath[1] })),
      );
    }
    json(res, 404, { message: 'Route not found' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    settings: {
      RECEIPT_STORAGE: 'supabase',
      SUPABASE_URL: `http://127.0.0.1:${server.address().port}`,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      SUPABASE_RECEIPTS_BUCKET: bucket,
    },
    objects,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
