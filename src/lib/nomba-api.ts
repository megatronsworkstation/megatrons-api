import { env } from '../config/env.js';

// Server-side Nomba API client — auth + authoritative transaction verification.
// Nomba doesn't sign the amount in webhooks, so before recording any money we
// re-query the transaction here and trust THIS response, not the webhook.

function apiBase(): string {
  const base = env.NOMBA_API_BASE || process.env.NOMBA_API_BASE || 'https://api.nomba.com';
  return base.replace(/\/+$/, '');
}

interface TokenResponse {
  data?: { access_token?: string; expiresAt?: string };
}

let tokenCache: { token: string; expiresAtMs: number } | null = null;

export async function getNombaAccessToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.expiresAtMs - 30_000 > now) return tokenCache.token;

  const clientId = env.NOMBA_CLIENT_ID || process.env.NOMBA_CLIENT_ID;
  const clientSecret = env.NOMBA_PRIVATE_KEY || process.env.NOMBA_PRIVATE_KEY;
  const accountId = env.NOMBA_ACCOUNT_ID || process.env.NOMBA_ACCOUNT_ID;
  if (!clientId || !clientSecret || !accountId) {
    throw new Error('Nomba API credentials are not configured');
  }

  const res = await fetch(`${apiBase()}/v1/auth/token/issue`, {
    method: 'POST',
    headers: { accountId, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`Nomba auth failed (${res.status})`);
  const json = (await res.json()) as TokenResponse;
  const token = json.data?.access_token;
  if (!token) throw new Error('Nomba auth returned no token');

  const expiresAtMs = json.data?.expiresAt
    ? Date.parse(json.data.expiresAt)
    : now + 5 * 60_000;
  tokenCache = { token, expiresAtMs };
  return token;
}

export interface NombaVerifyResult {
  found: boolean;
  successful: boolean;
  amount: number | null;
  currency: string | null;
  type: string | null;
  id: string | null;
}

interface SingleTxResponse {
  status?: boolean;
  data?: {
    id?: string;
    amount?: string | number;
    status?: string;
    currency?: string;
    type?: string;
  };
}

export async function verifyNombaTransaction(transactionRef: string): Promise<NombaVerifyResult> {
  const token = await getNombaAccessToken();
  const accountId = (env.NOMBA_ACCOUNT_ID || process.env.NOMBA_ACCOUNT_ID) as string;
  const url = `${apiBase()}/v1/transactions/accounts/single?transactionRef=${encodeURIComponent(
    transactionRef,
  )}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, accountId },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`Nomba verify failed (${res.status})`);

  const json = (await res.json()) as SingleTxResponse;
  const d = json.data;
  if (!json.status || !d || !d.id) {
    return { found: false, successful: false, amount: null, currency: null, type: null, id: null };
  }
  const amountNum =
    typeof d.amount === 'number'
      ? d.amount
      : typeof d.amount === 'string' && d.amount.trim() !== ''
        ? Number(d.amount)
        : NaN;
  return {
    found: true,
    successful: d.status === 'SUCCESS',
    amount: Number.isFinite(amountNum) ? amountNum : null,
    currency: d.currency ?? null,
    type: d.type ?? null,
    id: d.id,
  };
}
