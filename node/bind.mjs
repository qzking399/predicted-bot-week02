#!/usr/bin/env node
// Bind-by-receipt helper for predicted-crypto-week-02.
//
// Computes the deterministic bind nonce for this entry, places one resting
// far-below-market limit buy (BTC-USD, qty 0.0001 @ $1, GTC) carrying that
// nonce as its client_order_id, and writes the returned { order, receipt }
// plus the agent handle to PREDICTED.json in the repo root. That file is
// what main.ts hands to the make.fun sandbox. At a $1 limit the order never
// fills, so it adds no fill to the race record.
//
// Nonce: "mf1:" + first 40 chars of lowercase unpadded RFC 4648 base32 of
// sha256("makefun predicted bind v1\npredicted-crypto-week-02\n<accountId>\n<agentId>")
// (44 chars total, matching ^mf1:[a-z2-7]{40}$).
//
// Environment (never commit keys):
//   CT_API_KEY             predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     predicted.gg agent id
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
//   PREDICTED_API_URL      optional, default https://api.predicted.gg

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-crypto-week-02';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function requiredEnv(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/** Lowercase, unpadded RFC 4648 base32 encoding of a byte buffer. */
function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic bind nonce binding make.fun account <-> predicted.gg agent. */
function bindNonce(accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const apiUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');

  const nonce = bindNonce(accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${apiUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders -> HTTP ${res.status}: ${text.slice(0, 300)}`);

  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error(`Unexpected /v1/orders response (want { order, receipt }): ${text.slice(0, 300)}`);
  }

  const outPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${outPath} for @${handle} (nonce ${nonce})`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
