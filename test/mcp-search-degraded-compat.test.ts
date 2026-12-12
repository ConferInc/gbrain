/**
 * Remote-connector compatibility for MCP `search` / `query` in
 * degraded-embedding mode (Dec 2026 S4 incident: ChatGPT remote MCP
 * connector failed `search` with INVALID_ARGUMENT while `get_page`
 * worked, with no Voyage embedding key configured).
 *
 * Root causes pinned here:
 *  1. dispatch.validateParams hard-rejected argument shapes remote LLM
 *     connectors routinely emit: null optionals (strict-mode function
 *     calling), stringified numbers/booleans ("20", "true"), and invented
 *     alias names for the text input (`q`, `search_query`, `text` on a
 *     tool named `search` whose param is `query`). `get_page` survived
 *     because its single string param has no such variants.
 *  2. Confer's federated-union (oauth-provider) turned a source-scoped
 *     client's allowedSources into a public-only set, silently dropping
 *     the client's OWN bound source from search/query scope (which
 *     prefer allowedSources over the scalar) while get_page (scalar)
 *     still read it. resolveReadScope compounded it: explicitly naming
 *     your own bound source — or any source as an admin — threw
 *     permission_denied because real transports always fill ctx.sourceId.
 *  3. No machine-readable degraded-mode signal: whoami now reports
 *     `embeddings: {configured, status, reason}` on every transport.
 *
 * Runs against PGLite in-memory. No DATABASE_URL, no API keys — the
 * gateway is reset so embeddings are deterministically `not_configured`
 * and both search ops must fall back to keyword-only results.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall, normalizeToolParams } from '../src/mcp/dispatch.ts';
import { operations } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';
import { resolveMcpResourceServerUrl } from '../src/commands/serve-http.ts';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { AuthInfo } from '../src/core/operations.ts';

function authInfo(partial: Partial<AuthInfo>): AuthInfo {
  return {
    token: 'test-token',
    clientId: 'gbrain_cl_compat_test',
    clientName: 'compat-test',
    scopes: ['read', 'write'],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...partial,
  } as AuthInfo;
}

let engine: PGLiteEngine;

beforeAll(async () => {
  // Deterministic degraded mode: no gateway config → diagnoseEmbedding
  // reports no_gateway_config and hybrid search takes the keyword path.
  resetGateway();
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();

  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config) VALUES ('agent-context','Agent Context','','{"federated":false}'::jsonb) ON CONFLICT (id) DO NOTHING`,
  );
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config) VALUES ('people-directory','People Directory','','{"federated":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
  );

  const md = (title: string, body: string) =>
    `---\ntitle: ${title}\ntype: concept\n---\n# ${title}\n\n${body}\n`;
  await importFromContent(engine, 'concepts/zephyr-protocol',
    md('Zephyr Protocol', 'The zephyr protocol describes wind telemetry relays for coastal stations.'),
    { noEmbed: true });
  await importFromContent(engine, 'concepts/zephyr-relays',
    md('Zephyr Relays', 'Zephyr relays forward wind telemetry inland to depots.'),
    { noEmbed: true, sourceId: 'agent-context' });
  await importFromContent(engine, 'people/alice-example',
    md('alice-example', 'alice-example works on zephyr protocol tooling.'),
    { noEmbed: true, sourceId: 'people-directory' });
}, 60_000);

afterAll(async () => {
  resetGateway();
  if (engine) await engine.disconnect();
});

async function callSlugs(tool: string, params: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  const res = await dispatchToolCall(engine, tool, params, { remote: true, sourceId: 'default', ...opts } as never);
  expect(res.isError).toBeFalsy();
  const parsed = JSON.parse(res.content[0].text);
  return (parsed as Array<{ slug: string }>).map(r => r.slug);
}

// ---------------------------------------------------------------------------
// (a) Degraded mode: embeddings not_configured → deterministic keyword fallback
// ---------------------------------------------------------------------------

describe('degraded embeddings (not_configured): search + query keyword fallback', () => {
  test('search returns keyword hits with no embedding provider configured', async () => {
    const slugs = await callSlugs('search', { query: 'zephyr' });
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('query (hybrid) returns keyword hits with no embedding provider configured', async () => {
    const slugs = await callSlugs('query', { query: 'zephyr' });
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('degraded results are deterministic across repeated calls', async () => {
    const a = await callSlugs('search', { query: 'zephyr telemetry' });
    const b = await callSlugs('search', { query: 'zephyr telemetry' });
    expect(a).toEqual(b);
    const c = await callSlugs('query', { query: 'zephyr telemetry' });
    const d = await callSlugs('query', { query: 'zephyr telemetry' });
    expect(c).toEqual(d);
  });

  test('whoami reports embeddings as not_configured in degraded mode', async () => {
    const res = await dispatchToolCall(engine, 'whoami', {}, {
      remote: true,
      sourceId: 'default',
      auth: authInfo({}),
    } as never);
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.embeddings).toBeDefined();
    expect(parsed.embeddings.configured).toBe(false);
    expect(parsed.embeddings.status).toBe('not_configured');
    expect(typeof parsed.embeddings.reason).toBe('string');
  });

  test('whoami diagnostic is present on the local transport shape too', async () => {
    const res = await dispatchToolCall(engine, 'whoami', {}, { remote: false } as never);
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.transport).toBe('local');
    expect(parsed.embeddings.status).toBe('not_configured');
  });
});

// ---------------------------------------------------------------------------
// (b) Remote-client argument shapes
// ---------------------------------------------------------------------------

describe('remote MCP client argument shapes', () => {
  test('null optionals (strict-mode function calling) are accepted', async () => {
    const searchSlugs = await callSlugs('search', { query: 'zephyr', limit: null, offset: null });
    expect(searchSlugs).toContain('concepts/zephyr-protocol');

    const querySlugs = await callSlugs('query', {
      query: 'zephyr', limit: null, offset: null, expand: null, detail: null,
      lang: null, symbol_kind: null, near_symbol: null, walk_depth: null,
      salience: null, recency: null, since: null, until: null, source_id: null,
      cross_modal: null, embedding_column: null, image: null, image_mime: null,
    });
    expect(querySlugs).toContain('concepts/zephyr-protocol');
  });

  test('stringified numbers are coerced', async () => {
    const slugs = await callSlugs('search', { query: 'zephyr', limit: '20', offset: '0' });
    expect(slugs).toContain('concepts/zephyr-protocol');
    const qSlugs = await callSlugs('query', { query: 'zephyr', limit: '20' });
    expect(qSlugs).toContain('concepts/zephyr-protocol');
  });

  test('stringified booleans are coerced', async () => {
    const slugs = await callSlugs('query', { query: 'zephyr', expand: 'true' });
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('alias param names map onto query when canonical name is absent', async () => {
    for (const alias of ['q', 'search_query', 'text']) {
      const tool = alias === 'text' ? 'query' : 'search';
      const slugs = await callSlugs(tool, { [alias]: 'zephyr' });
      expect(slugs).toContain('concepts/zephyr-protocol');
    }
  });

  test('canonical query wins over a conflicting alias', async () => {
    const slugs = await callSlugs('search', { query: 'zephyr', q: 'nonexistentterm' });
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('extra unknown fields are tolerated (fictive params filled by the model)', async () => {
    const slugs = await callSlugs('search', { query: 'zephyr', verbose: true, detail: 'high' });
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('genuinely missing query still fails validation', async () => {
    const res = await dispatchToolCall(engine, 'search', {}, { remote: true } as never);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Missing required parameter: query');
  });

  test('non-numeric string for a number param still fails validation', async () => {
    const res = await dispatchToolCall(engine, 'search', { query: 'zephyr', limit: 'lots' }, { remote: true } as never);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('must be a number');
  });

  test('normalizeToolParams is a no-op for canonical well-typed calls', () => {
    const searchOp = operations.find(o => o.name === 'search')!;
    const input = { query: 'zephyr', limit: 5, offset: 0 };
    expect(normalizeToolParams(searchOp, input)).toEqual(input);
  });
});

// ---------------------------------------------------------------------------
// (c) Source-filter behavior in degraded mode
// ---------------------------------------------------------------------------

describe('source filtering (degraded mode)', () => {
  // Charlie-like client AFTER the union fix: allowedSources contains the
  // public source AND his own bound source (oauth-provider test below pins
  // verifyAccessToken producing exactly this shape).
  const charlieOpts = {
    sourceId: 'agent-context',
    auth: authInfo({
      clientId: 'gbrain_cl_charlie',
      clientName: 'charlie',
      sourceId: 'agent-context',
      allowedSources: ['agent-context', 'people-directory'],
    }),
  };

  test('search sees own bound source + public sources, not isolated default', async () => {
    const slugs = await callSlugs('search', { query: 'zephyr' }, charlieOpts);
    expect(slugs).toContain('concepts/zephyr-relays'); // own bound source
    expect(slugs).toContain('people/alice-example'); // public/federated
    expect(slugs).not.toContain('concepts/zephyr-protocol'); // isolated default
  });

  test('query sees the same authorized set', async () => {
    const slugs = await callSlugs('query', { query: 'zephyr' }, charlieOpts);
    expect(slugs).toContain('concepts/zephyr-relays');
    expect(slugs).toContain('people/alice-example');
    expect(slugs).not.toContain('concepts/zephyr-protocol');
  });

  test('explicit source_id = own bound source is honored on search and query', async () => {
    const s = await callSlugs('search', { query: 'zephyr', source_id: 'agent-context' }, charlieOpts);
    expect(s).toEqual(['concepts/zephyr-relays']);
    const q = await callSlugs('query', { query: 'zephyr', source_id: 'agent-context' }, charlieOpts);
    expect(q).toEqual(['concepts/zephyr-relays']);
  });

  test("explicit source_id = '__all__' is bounded to authorized sources", async () => {
    const slugs = await callSlugs('search', { query: 'zephyr', source_id: '__all__' }, charlieOpts);
    expect(slugs).toContain('concepts/zephyr-relays');
    expect(slugs).not.toContain('concepts/zephyr-protocol');
  });

  test('explicit unauthorized source_id is rejected, not silently honored', async () => {
    const res = await dispatchToolCall(engine, 'search', { query: 'zephyr', source_id: 'hr-restricted' }, {
      remote: true, ...charlieOpts,
    } as never);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('permission_denied');
  });

  // Qodo #11 (a): a client with allowedSources but NO registered bound
  // source must not gain 'default' via the transport-filled
  // ctx.sourceId fallback — naming 'default' (excluded from its grant)
  // is permission_denied even though ctx.sourceId === 'default'.
  // Naming a granted source still works.
  test("transport-default source_id is not own-bound: grant excluding 'default' still denies it", async () => {
    const noBoundOpts = {
      sourceId: 'default',
      auth: authInfo({
        clientId: 'gbrain_cl_nobound',
        clientName: 'nobound',
        allowedSources: ['people-directory'],
      }),
    };
    const denied = await dispatchToolCall(engine, 'search', { query: 'zephyr', source_id: 'default' }, {
      remote: true, ...noBoundOpts,
    } as never);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('permission_denied');

    const granted = await callSlugs('search', { query: 'zephyr', source_id: 'people-directory' }, noBoundOpts);
    expect(granted).toEqual(['people/alice-example']);
  });

  // Qodo #11 (b): a remote context without AuthInfo (legacy bearer /
  // stdio shape: transport-filled scalar, no auth threaded) must fail
  // closed on an explicit non-scalar source — trust is never inferred
  // from absent auth. Naming the scalar itself still works.
  test('no-auth remote explicit source_id fails closed (legacy bearer shape)', async () => {
    const denied = await dispatchToolCall(engine, 'search', { query: 'zephyr', source_id: 'agent-context' }, {
      remote: true, sourceId: 'default',
    } as never);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('permission_denied');

    const scalar = await dispatchToolCall(engine, 'search', { query: 'zephyr', source_id: 'default' }, {
      remote: true, sourceId: 'default',
    } as never);
    expect(scalar.isError).toBeFalsy();
    const slugs = (JSON.parse(scalar.content[0].text) as Array<{ slug: string }>).map(r => r.slug);
    expect(slugs).toContain('concepts/zephyr-protocol');
  });

  test('admin-scope client may name any source explicitly (real transports always fill ctx.sourceId)', async () => {
    const adminOpts = {
      sourceId: 'default',
      auth: authInfo({ clientId: 'gbrain_cl_admin', clientName: 'admin', scopes: ['admin'] }),
    };
    const slugs = await callSlugs('query', { query: 'zephyr', source_id: 'agent-context' }, adminOpts);
    expect(slugs).toEqual(['concepts/zephyr-relays']);
  });

  test('search tool schema exposes optional source_id (parity with query)', () => {
    const searchDef = operations.find(o => o.name === 'search')!;
    expect(searchDef.params.source_id).toBeDefined();
    expect(searchDef.params.source_id.required).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// OAuth federated-union: own bound source survives the public-source union
// ---------------------------------------------------------------------------

describe('oauth federated-union keeps the bound source in allowedSources', () => {
  let db: PGlite;
  let sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any>;
  let provider: GBrainOAuthProvider;

  beforeAll(async () => {
    db = new PGlite({ extensions: { vector, pg_trgm } });
    await db.exec(PGLITE_SCHEMA_SQL);
    sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.reduce((acc, str, i) => acc + str + (i < values.length ? `$${i + 1}` : ''), '');
      const result = await db.query(query, values as any[]);
      return result.rows;
    };
    provider = new GBrainOAuthProvider({ sql, tokenTtl: 60, refreshTtl: 300 });

    // Direct parameterized queries (not the tagged-template wrapper) for
    // these constant inserts.
    await db.query(
      `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, $3, $4::jsonb)`,
      ['agent-context', 'Agent Context', '', '{"federated":false}'],
    );
    await db.query(
      `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, $3, $4::jsonb)`,
      ['people-directory', 'People Directory', '', '{"federated":true}'],
    );
  }, 30_000);

  afterAll(async () => {
    if (db) await db.close();
  }, 15_000);

  test('bound source + public source both present after union', async () => {
    const { clientId, clientSecret } = await provider.registerClientManual(
      'charlie-union', ['client_credentials'], 'read write', [], 'agent-context', ['people-directory'],
    );
    const tokens = await provider.exchangeClientCredentials(clientId, clientSecret!, 'read');
    // Provider returns the SDK AuthInfo shape; gbrain's source fields ride
    // along at runtime (operations.AuthInfo declares them).
    const auth = await provider.verifyAccessToken(tokens.access_token) as unknown as AuthInfo;
    expect(auth.sourceId).toBe('agent-context');
    expect(auth.allowedSources).toContain('agent-context');
    expect(auth.allowedSources).toContain('people-directory');
  });

  test('federated_read=[] client keeps its bound source (pre-union scalar fallback regression)', async () => {
    const { clientId, clientSecret } = await provider.registerClientManual(
      'charlie-empty-fed', ['client_credentials'], 'read write', [], 'agent-context', ['people-directory'],
    );
    // Simulate the production row shape that regressed: explicit empty grant.
    await db.query(`UPDATE oauth_clients SET federated_read = $1 WHERE client_id = $2`, ['{}', clientId]);
    const tokens = await provider.exchangeClientCredentials(clientId, clientSecret!, 'read');
    const auth = await provider.verifyAccessToken(tokens.access_token) as unknown as AuthInfo;
    expect(auth.allowedSources).toContain('agent-context');
    expect(auth.allowedSources).toContain('people-directory');
  });
});

// ---------------------------------------------------------------------------
// Remote HTTPS MCP discovery (Grok Bot PKCE client): protected-resource URL
// ---------------------------------------------------------------------------

describe('MCP protected-resource discovery URL', () => {
  test('resource server URL is <issuer>/mcp', () => {
    expect(resolveMcpResourceServerUrl(new URL('https://brain-api.example.com')).href)
      .toBe('https://brain-api.example.com/mcp');
    expect(resolveMcpResourceServerUrl(new URL('https://brain-api.example.com/')).href)
      .toBe('https://brain-api.example.com/mcp');
  });

  test('PRM URL derived from the MCP URL resolves to the /mcp-suffixed well-known path', () => {
    const prm = getOAuthProtectedResourceMetadataUrl(new URL('https://brain-api.example.com/mcp'));
    expect(prm).toBe('https://brain-api.example.com/.well-known/oauth-protected-resource/mcp');
  });
});
