/**
 * Greptile #11 — `client_secret_basic` must work on EVERY `/token`
 * grant handler, including `client_credentials`.
 *
 * Discovery (serve-http.ts metadata patch) advertises
 * `client_secret_basic` in `token_endpoint_auth_methods_supported`,
 * but the first `/token` handler (client_credentials) previously
 * required `client_id` + `client_secret` in the POST body and rejected
 * a Basic-only client with HTTP 400 before the later Basic parser for
 * authorization_code/refresh_token could ever run.
 *
 * Fix: both handlers resolve credentials through the shared
 * `resolveTokenClientCredentials(body, authorizationHeader)` — body
 * (`client_secret_post`) wins per-field, Basic fills the gaps. These
 * are pure-function unit tests for that resolver (the HTTP-level
 * end-to-end case lives in test/e2e/serve-http-oauth.test.ts).
 */

import { describe, test, expect } from 'bun:test';
import {
  parseBasicClientCredentials,
  resolveTokenClientCredentials,
} from '../src/commands/serve-http.ts';

function basicHeader(clientId: string, clientSecret: string): string {
  const enc = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(enc, 'utf8').toString('base64')}`;
}

describe('parseBasicClientCredentials', () => {
  test('parses a plain Basic pair', () => {
    const header = `Basic ${Buffer.from('my-client:my-secret').toString('base64')}`;
    expect(parseBasicClientCredentials(header)).toEqual({
      clientId: 'my-client',
      clientSecret: 'my-secret',
    });
  });

  test('form-url-decodes id and secret (RFC 6749 Appendix B)', () => {
    expect(parseBasicClientCredentials(basicHeader('cl ient@x', 's:e/c+r&e=t'))).toEqual({
      clientId: 'cl ient@x',
      clientSecret: 's:e/c+r&e=t',
    });
  });

  test('secret may contain colons (split on first colon only)', () => {
    const header = `Basic ${Buffer.from('id:a:b:c').toString('base64')}`;
    expect(parseBasicClientCredentials(header)?.clientSecret).toBe('a:b:c');
  });

  test('non-Basic / missing header -> undefined', () => {
    expect(parseBasicClientCredentials(undefined)).toBeUndefined();
    expect(parseBasicClientCredentials('')).toBeUndefined();
    expect(parseBasicClientCredentials('Bearer abc')).toBeUndefined();
  });

  test('malformed payloads -> undefined (no colon, bad percent-encoding)', () => {
    const noColon = `Basic ${Buffer.from('nocolonhere').toString('base64')}`;
    expect(parseBasicClientCredentials(noColon)).toBeUndefined();
    const badEncoding = `Basic ${Buffer.from('id:%E0%A4%A').toString('base64')}`;
    expect(parseBasicClientCredentials(badEncoding)).toBeUndefined();
  });
});

describe('resolveTokenClientCredentials', () => {
  test('Basic-only client_credentials request resolves (the Greptile regression)', () => {
    // A client following discovery sends grant_type in the body and
    // credentials ONLY in the Authorization header.
    const creds = resolveTokenClientCredentials(
      { },
      basicHeader('gbrain_cl_basic', 'basic-secret'),
    );
    expect(creds).toEqual({ clientId: 'gbrain_cl_basic', clientSecret: 'basic-secret' });
  });

  test('body-only (client_secret_post) still resolves', () => {
    expect(resolveTokenClientCredentials(
      { client_id: 'body-client', client_secret: 'body-secret' },
      undefined,
    )).toEqual({ clientId: 'body-client', clientSecret: 'body-secret' });
  });

  test('body credentials win per-field over Basic', () => {
    expect(resolveTokenClientCredentials(
      { client_id: 'body-id', client_secret: 'body-secret' },
      basicHeader('basic-id', 'basic-secret'),
    )).toEqual({ clientId: 'body-id', clientSecret: 'body-secret' });
  });

  test('mixed presentation fills each missing body field from Basic', () => {
    expect(resolveTokenClientCredentials(
      { client_id: 'body-id' },
      basicHeader('basic-id', 'basic-secret'),
    )).toEqual({ clientId: 'body-id', clientSecret: 'basic-secret' });
    expect(resolveTokenClientCredentials(
      { client_secret: 'body-secret' },
      basicHeader('basic-id', 'basic-secret'),
    )).toEqual({ clientId: 'basic-id', clientSecret: 'body-secret' });
  });

  test('empty-string body fields are treated as absent', () => {
    expect(resolveTokenClientCredentials(
      { client_id: '', client_secret: '' },
      basicHeader('basic-id', 'basic-secret'),
    )).toEqual({ clientId: 'basic-id', clientSecret: 'basic-secret' });
  });

  test('no credentials anywhere -> both undefined (public PKCE path / 400 path)', () => {
    expect(resolveTokenClientCredentials({ }, undefined)).toEqual({
      clientId: undefined,
      clientSecret: undefined,
    });
    expect(resolveTokenClientCredentials(undefined, 'Bearer token')).toEqual({
      clientId: undefined,
      clientSecret: undefined,
    });
  });

  test('non-string body fields are ignored, not coerced', () => {
    expect(resolveTokenClientCredentials(
      { client_id: 42, client_secret: ['x'] },
      basicHeader('basic-id', 'basic-secret'),
    )).toEqual({ clientId: 'basic-id', clientSecret: 'basic-secret' });
  });
});
