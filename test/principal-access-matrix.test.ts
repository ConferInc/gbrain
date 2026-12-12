/**
 * Unified cross-client identity + sensitivity-fenced access matrix
 * (Dec 2026).
 *
 * Invariants pinned here:
 *  1. SAME principal via ChatGPT / Codex / Claude client shapes resolves
 *     to IDENTICAL read/write scope — per-client source_id/federated_read
 *     drift is ignored for principal-bound clients.
 *  2. Confidential sources (name floor: `*-restricted`/`*-confidential`,
 *     or explicit `sensitivity: confidential`) are NEVER readable by an
 *     employee/engineer principal — not via the public union (even when
 *     misconfigured `federated: true`), not via explicit `source_id`,
 *     not via `__all__`, not via `get_page`. Only an explicit principal
 *     grant naming the exact source opens them.
 *  3. Legitimate project sources (k2-infra, los, confer-code) ARE
 *     readable by the engineer role bundle — including `get_page`, whose
 *     pre-fix scalar-only scoping silently broke federated reads.
 *  4. `sources_admin` alone cannot write INTO a confidential source it
 *     does not own; `sources_list`/`sources_status` don't leak restricted
 *     source metadata to scoped callers; `whoami` shows the resolved
 *     canonical grants without leaking content.
 *
 * Runs hermetically on PGLite (no DATABASE_URL, no API keys).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import {
  resolvePrincipalAccess,
  resolveSourceSensitivity,
  sourceMetaFromRow,
  assertSensitivityAllowed,
  ROLE_SOURCE_BUNDLES,
  type SourceMeta,
} from '../src/core/principal.ts';
import { resolveReadScope } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/operations.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';

// ---------------------------------------------------------------------------
// Pure resolver tests
// ---------------------------------------------------------------------------

const METAS: SourceMeta[] = [
  sourceMetaFromRow('default', { federated: true }),
  sourceMetaFromRow('people-directory', { federated: true }),
  sourceMetaFromRow('agent-context', { federated: false }),
  sourceMetaFromRow('los', { federated: false }),
  sourceMetaFromRow('confer-code', { federated: false }),
  sourceMetaFromRow('k2-infra', { federated: false }),
  // Misconfigured: restricted source flagged federated/public. The name
  // floor must still classify it confidential and keep it out of unions.
  sourceMetaFromRow('hr-restricted', { federated: true }),
  sourceMetaFromRow('finance-restricted', { federated: false }),
  sourceMetaFromRow('payroll', { sensitivity: 'confidential' }),
];

const ENGINEER = {
  id: 'yatin-engineer',
  roles: ['engineer'],
  readSources: [] as string[],
  writeSource: 'agent-context',
};

describe('sensitivity resolution (fail-closed)', () => {
  test('name floor beats federated:true and explicit lower tiers', () => {
    expect(resolveSourceSensitivity('hr-restricted', { federated: true })).toBe('confidential');
    expect(resolveSourceSensitivity('hr-restricted', { sensitivity: 'public' })).toBe('confidential');
    expect(resolveSourceSensitivity('meetings-confidential', {})).toBe('confidential');
    expect(sourceMetaFromRow('hr-restricted', { federated: true }).publicUnionEligible).toBe(false);
  });

  test('legacy federated:true infers public; explicit tier wins otherwise', () => {
    expect(resolveSourceSensitivity('people-directory', { federated: true })).toBe('public');
    expect(resolveSourceSensitivity('los', { federated: false })).toBe('project');
    expect(resolveSourceSensitivity('los', { sensitivity: 'project' })).toBe('project');
    expect(resolveSourceSensitivity('payroll', { sensitivity: 'confidential' })).toBe('confidential');
  });

  test('garbage sensitivity value fails closed to confidential', () => {
    expect(resolveSourceSensitivity('los', { sensitivity: 'everybody!!' })).toBe('confidential');
    expect(resolveSourceSensitivity('los', { sensitivity: 42 })).toBe('confidential');
  });

  test('registering a restricted id below confidential throws', () => {
    expect(() => assertSensitivityAllowed('finance-restricted', 'public')).toThrow(/cannot be classified/);
    expect(() => assertSensitivityAllowed('finance-restricted', 'project')).toThrow(/cannot be classified/);
    expect(() => assertSensitivityAllowed('finance-restricted', 'confidential')).not.toThrow();
    expect(() => assertSensitivityAllowed('los', 'public')).not.toThrow();
  });

  test('no role bundle contains a confidential-floored source', () => {
    for (const [role, ids] of Object.entries(ROLE_SOURCE_BUNDLES)) {
      for (const id of ids) {
        expect(resolveSourceSensitivity(id, {})).not.toBe('confidential');
        void role;
      }
    }
  });
});

describe('cross-client identity: one principal, identical scope', () => {
  test('ChatGPT/Codex/Claude client shapes resolve identically for one principal', () => {
    // Deliberately drifted per-client copies — the exact production bug.
    const chatgpt = resolvePrincipalAccess({
      scopes: ['read', 'write'],
      clientSourceId: 'default',
      clientFederatedRead: ['default'],
      principal: ENGINEER,
      sourceMetas: METAS,
    });
    const codex = resolvePrincipalAccess({
      scopes: ['read', 'write'],
      clientSourceId: 'los',
      clientFederatedRead: ['los', 'confer-code'],
      principal: ENGINEER,
      sourceMetas: METAS,
    });
    const claude = resolvePrincipalAccess({
      scopes: ['read', 'write'],
      clientSourceId: 'confer-code',
      clientFederatedRead: [],
      principal: ENGINEER,
      sourceMetas: METAS,
    });
    expect(codex).toEqual(chatgpt);
    expect(claude).toEqual(chatgpt);
    expect(chatgpt.principalId).toBe('yatin-engineer');
    expect(chatgpt.writeSource).toBe('agent-context');
    expect(chatgpt.roles).toEqual(['engineer']);
  });

  test('engineer bundle opens project sources, never confidential ones', () => {
    const r = resolvePrincipalAccess({
      scopes: ['read', 'write'],
      clientSourceId: 'agent-context',
      clientFederatedRead: ['agent-context'],
      principal: ENGINEER,
      sourceMetas: METAS,
    });
    for (const id of ['los', 'confer-code', 'k2-infra', 'people-directory', 'agent-context']) {
      expect(r.readSources).toContain(id);
    }
    for (const id of ['hr-restricted', 'finance-restricted', 'payroll']) {
      expect(r.readSources).not.toContain(id);
      expect(r.deniedConfidential).toContain(id);
    }
  });

  test('employee principal gets public sources only (no project bundle)', () => {
    const r = resolvePrincipalAccess({
      scopes: ['read'],
      clientSourceId: 'agent-context',
      clientFederatedRead: ['agent-context'],
      principal: { id: 'emp-1', roles: ['employee'], readSources: [], writeSource: 'agent-context' },
      sourceMetas: METAS,
    });
    expect(r.readSources).toContain('people-directory'); // public union
    expect(r.readSources).not.toContain('los');
    expect(r.readSources).not.toContain('confer-code');
    expect(r.deniedConfidential).toContain('hr-restricted');
  });

  test('explicit principal grant is the only door into a confidential source', () => {
    const r = resolvePrincipalAccess({
      scopes: ['read'],
      clientSourceId: 'agent-context',
      clientFederatedRead: ['agent-context'],
      principal: {
        id: 'finance-lead',
        roles: ['employee'],
        readSources: ['finance-restricted'],
        writeSource: 'agent-context',
      },
      sourceMetas: METAS,
    });
    expect(r.readSources).toContain('finance-restricted');
    expect(r.deniedConfidential).not.toContain('finance-restricted');
    expect(r.deniedConfidential).toContain('hr-restricted'); // still closed
  });

  test('admin principal is break-glass (every existing source, concrete set)', () => {
    const r = resolvePrincipalAccess({
      scopes: ['admin'],
      clientSourceId: 'default',
      clientFederatedRead: ['default'],
      principal: ENGINEER,
      sourceMetas: METAS,
    });
    expect(r.readSources).toContain('hr-restricted');
    expect(r.deniedConfidential).toEqual([]);
  });
});

describe('legacy clients (no principal) are sensitivity-fenced', () => {
  test('explicit federated_read grant to a confidential source is stripped', () => {
    const r = resolvePrincipalAccess({
      scopes: ['read'],
      clientSourceId: 'agent-context',
      clientFederatedRead: ['agent-context', 'hr-restricted'],
      principal: null,
      sourceMetas: METAS,
    });
    expect(r.readSources).not.toContain('hr-restricted');
    expect(r.deniedConfidential).toContain('hr-restricted');
  });

  test('misconfigured federated:true restricted source never unions in', () => {
    const r = resolvePrincipalAccess({
      scopes: ['read'],
      clientSourceId: 'agent-context',
      clientFederatedRead: [],
      principal: null,
      sourceMetas: METAS,
    });
    expect(r.readSources).toContain('agent-context'); // own bound source survives
    expect(r.readSources).toContain('people-directory'); // genuine public
    expect(r.readSources).not.toContain('hr-restricted');
  });

  test('deniedSources fence in resolveReadScope overrides a stale allowedSources', () => {
    const ctx = {
      remote: true,
      sourceId: 'agent-context',
      auth: {
        clientId: 'gbrain_cl_stale',
        scopes: ['read'],
        allowedSources: ['agent-context', 'hr-restricted'], // stale/wrong copy
        deniedSources: ['hr-restricted'],
      },
    } as unknown as OperationContext;
    expect(() => resolveReadScope(ctx, 'hr-restricted')).toThrow(/permission_denied/);
  });
});

// ---------------------------------------------------------------------------
// Provider integration: real client rows → identical verified AuthInfo
// ---------------------------------------------------------------------------

describe('oauth provider: three clients, one principal, identical AuthInfo grants', () => {
  let db: PGlite;
  let provider: GBrainOAuthProvider;

  beforeAll(async () => {
    db = new PGlite({ extensions: { vector, pg_trgm } });
    await db.exec(PGLITE_SCHEMA_SQL);
    const sql = async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<Array<Record<string, unknown>>> => {
      const query = strings.reduce((acc, str, i) => acc + str + (i < values.length ? `$${i + 1}` : ''), '');
      const result = await db.query(query, values as any[]);
      return result.rows as Array<Record<string, unknown>>;
    };
    provider = new GBrainOAuthProvider({ sql, tokenTtl: 60, refreshTtl: 300 });

    for (const [id, cfg] of [
      ['agent-context', '{"federated":false}'],
      ['people-directory', '{"federated":true}'],
      ['los', '{"federated":false}'],
      ['confer-code', '{"federated":false}'],
      ['k2-infra', '{"federated":false}'],
      ['hr-restricted', '{"federated":true}'], // misconfigured on purpose
    ] as const) {
      await db.query(
        `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, '', $3::jsonb)`,
        [id, id, cfg],
      );
    }
    await provider.createPrincipalManual({
      id: 'yatin-engineer',
      roles: ['engineer'],
      readSources: [],
      writeSource: 'agent-context',
    });
  }, 60_000);

  afterAll(async () => {
    if (db) await db.close();
  }, 15_000);

  test('createPrincipalManual rejects grants naming unknown sources', async () => {
    await expect(
      provider.createPrincipalManual({ id: 'bad-1', readSources: ['no-such-source'] }),
    ).rejects.toThrow(/Unknown source/);
  });

  test('ChatGPT + Codex + Claude registrations verify to identical grants', async () => {
    const shapes: Array<{ name: string; sourceId: string; federated: string[] }> = [
      { name: 'yatin-chatgpt', sourceId: 'default', federated: ['default'] },
      { name: 'yatin-codex', sourceId: 'los', federated: ['los'] },
      { name: 'yatin-claude', sourceId: 'confer-code', federated: [] as string[] },
    ];
    const verified: AuthInfo[] = [];
    for (const s of shapes) {
      const { clientId, clientSecret } = await provider.registerClientManual(
        s.name, ['client_credentials'], 'read write', [], s.sourceId,
        s.federated.length > 0 ? s.federated : undefined, undefined, 'yatin-engineer',
      );
      const tokens = await provider.exchangeClientCredentials(clientId, clientSecret!, 'read write');
      verified.push(await provider.verifyAccessToken(tokens.access_token) as unknown as AuthInfo);
    }
    const pick = (a: AuthInfo) => ({
      principalId: a.principalId,
      roles: a.roles,
      sourceId: a.sourceId,
      allowedSources: a.allowedSources,
      deniedSources: a.deniedSources,
    });
    expect(pick(verified[1]!)).toEqual(pick(verified[0]!));
    expect(pick(verified[2]!)).toEqual(pick(verified[0]!));

    const a = verified[0]!;
    expect(a.principalId).toBe('yatin-engineer');
    expect(a.sourceId).toBe('agent-context'); // principal write source wins over drifted copies
    expect(a.allowedSources).toContain('los');
    expect(a.allowedSources).toContain('k2-infra');
    expect(a.allowedSources).toContain('people-directory');
    expect(a.allowedSources).not.toContain('hr-restricted');
    expect(a.deniedSources).toContain('hr-restricted');
  });

  test('legacy client with explicit hr-restricted grant is fenced at verify', async () => {
    const { clientId, clientSecret } = await provider.registerClientManual(
      'legacy-hr', ['client_credentials'], 'read', [], 'agent-context',
      ['agent-context', 'hr-restricted'],
    );
    const tokens = await provider.exchangeClientCredentials(clientId, clientSecret!, 'read');
    const auth = await provider.verifyAccessToken(tokens.access_token) as unknown as AuthInfo;
    expect(auth.allowedSources).not.toContain('hr-restricted');
    expect(auth.deniedSources).toContain('hr-restricted');
  });
});

// ---------------------------------------------------------------------------
// Dispatch integration: search/query/get_page/whoami/sources fencing
// ---------------------------------------------------------------------------

let engine: PGLiteEngine;

function authInfo(partial: Partial<AuthInfo>): AuthInfo {
  return {
    token: 'test-token',
    clientId: 'gbrain_cl_matrix',
    clientName: 'matrix',
    scopes: ['read', 'write'],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...partial,
  } as AuthInfo;
}

// Mirrors provider output for the engineer principal above.
const ENGINEER_AUTH = authInfo({
  clientId: 'gbrain_cl_eng_chatgpt',
  sourceId: 'agent-context',
  allowedSources: ['agent-context', 'confer-code', 'default', 'k2-infra', 'los', 'people-directory'],
  principalId: 'yatin-engineer',
  roles: ['engineer'],
  deniedSources: ['hr-restricted'],
});
const EMPLOYEE_AUTH = authInfo({
  clientId: 'gbrain_cl_emp',
  scopes: ['read'],
  sourceId: 'agent-context',
  allowedSources: ['agent-context', 'people-directory'],
  principalId: 'emp-1',
  roles: ['employee'],
  deniedSources: ['hr-restricted'],
});

beforeAll(async () => {
  resetGateway();
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  for (const [id, cfg] of [
    ['agent-context', '{"federated":false}'],
    ['people-directory', '{"federated":true}'],
    ['los', '{"federated":false}'],
    ['hr-restricted', '{"federated":true}'], // misconfigured on purpose
  ] as const) {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, '', $3::jsonb) ON CONFLICT (id) DO NOTHING`,
      [id, id, cfg],
    );
  }
  const md = (title: string, body: string) =>
    `---\ntitle: ${title}\ntype: concept\n---\n# ${title}\n\n${body}\n`;
  await importFromContent(engine, 'k2/runbook',
    md('K2 Runbook', 'zephyr k2 infra runbook for relays'), { noEmbed: true, sourceId: 'los' });
  await importFromContent(engine, 'people/compensation',
    md('Compensation', 'zephyr salary bands secret payroll figures'), { noEmbed: true, sourceId: 'hr-restricted' });
  await importFromContent(engine, 'people/alice-example',
    md('alice-example', 'alice-example works on zephyr tooling'), { noEmbed: true, sourceId: 'people-directory' });
}, 60_000);

afterAll(async () => {
  resetGateway();
  if (engine) await engine.disconnect();
});

async function callOk(tool: string, params: Record<string, unknown>, opts: Record<string, unknown>) {
  const res = await dispatchToolCall(engine, tool, params, { remote: true, sourceId: 'agent-context', ...opts } as never);
  expect(res.isError).toBeFalsy();
  return JSON.parse(res.content[0].text);
}

describe('dispatch: confidential source is unreachable for employee/engineer', () => {
  test('search and query never surface restricted content (misconfigured federated:true)', async () => {
    const s = await callOk('search', { query: 'zephyr' }, { auth: ENGINEER_AUTH });
    const slugs = (s as Array<{ slug: string }>).map((r) => r.slug);
    expect(slugs).toContain('k2/runbook'); // project source via role bundle
    expect(slugs).not.toContain('people/compensation');

    const q = await callOk('query', { query: 'zephyr salary' }, { auth: ENGINEER_AUTH });
    const qSlugs = (q as Array<{ slug: string }>).map((r) => r.slug);
    expect(qSlugs).not.toContain('people/compensation');
  });

  test('explicit source_id override into hr-restricted is denied on search + query', async () => {
    for (const tool of ['search', 'query']) {
      const res = await dispatchToolCall(engine, tool, { query: 'zephyr', source_id: 'hr-restricted' }, {
        remote: true, sourceId: 'agent-context', auth: ENGINEER_AUTH,
      } as never);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('permission_denied');
    }
  });

  test("'__all__' stays bounded away from the restricted source", async () => {
    const s = await callOk('search', { query: 'zephyr', source_id: '__all__' }, { auth: ENGINEER_AUTH });
    const slugs = (s as Array<{ slug: string }>).map((r) => r.slug);
    expect(slugs).toContain('k2/runbook');
    expect(slugs).not.toContain('people/compensation');
  });

  test('get_page reads project pages across the write-source boundary, never restricted pages', async () => {
    // Engineer bound write=agent-context, page lives in los: federated
    // get_page must find it (the pre-fix scalar scoping broke this).
    const page = await callOk('get_page', { slug: 'k2/runbook' }, { auth: ENGINEER_AUTH });
    expect(page.slug).toBe('k2/runbook');

    const denied = await dispatchToolCall(engine, 'get_page', { slug: 'people/compensation' }, {
      remote: true, sourceId: 'agent-context', auth: ENGINEER_AUTH,
    } as never);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).not.toContain('salary bands');
  });

  test('employee cannot read project pages outside the public tier', async () => {
    const res = await dispatchToolCall(engine, 'get_page', { slug: 'k2/runbook' }, {
      remote: true, sourceId: 'agent-context', auth: EMPLOYEE_AUTH,
    } as never);
    expect(res.isError).toBe(true); // scoped out → page_not_found, no content leak

    const pub = await callOk('get_page', { slug: 'people/alice-example' }, { auth: EMPLOYEE_AUTH });
    expect(pub.slug).toBe('people/alice-example');
  });

  test('whoami shows canonical principal grants + denied confidential ids, no content', async () => {
    const w = await callOk('whoami', {}, { auth: ENGINEER_AUTH });
    expect(w.principal_id).toBe('yatin-engineer');
    expect(w.roles).toEqual(['engineer']);
    expect(w.write_source).toBe('agent-context');
    expect(w.read_sources).toContain('los');
    expect(w.read_sources).not.toContain('hr-restricted');
    expect(w.denied_confidential_sources).toContain('hr-restricted');
    expect(JSON.stringify(w)).not.toContain('salary');
  });

  test('sources_list hides restricted metadata from scoped callers; admin sees all', async () => {
    const emp = await callOk('sources_list', {}, { auth: EMPLOYEE_AUTH });
    const empIds = (emp.sources as Array<{ id: string }>).map((s) => s.id);
    expect(empIds).toContain('people-directory');
    expect(empIds).not.toContain('hr-restricted');
    expect(empIds).not.toContain('los');

    const adminAuth = authInfo({ scopes: ['admin'], sourceId: 'default' });
    const adm = await callOk('sources_list', {}, { auth: adminAuth });
    const admIds = (adm.sources as Array<{ id: string }>).map((s) => s.id);
    expect(admIds).toContain('hr-restricted');
    const hr = (adm.sources as Array<{ id: string; sensitivity: string }>).find((s) => s.id === 'hr-restricted');
    expect(hr?.sensitivity).toBe('confidential'); // floor applies despite federated:true seed
  });

  test('sources_status on an unauthorized source is uniformly denied', async () => {
    const res = await dispatchToolCall(engine, 'sources_status', { id: 'hr-restricted' }, {
      remote: true, sourceId: 'agent-context', auth: EMPLOYEE_AUTH,
    } as never);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('permission_denied');
  });

  test('sources_admin cannot put_page into someone else\'s confidential source', async () => {
    const saAuth = authInfo({
      clientId: 'gbrain_cl_sa',
      scopes: ['sources_admin', 'write'],
      sourceId: 'agent-context',
      allowedSources: ['agent-context'],
    });
    const res = await dispatchToolCall(engine, 'put_page', {
      slug: 'people/compensation',
      content: '---\ntitle: x\ntype: concept\n---\n# x\n\ninjected',
      source: 'hr-restricted',
    }, { remote: true, sourceId: 'agent-context', auth: saAuth } as never);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('permission_denied');
    expect(res.content[0].text).toContain('confidential');
  });

  test('client bound AS the confidential write source may still write there (dry-run preview)', async () => {
    const hrAuth = authInfo({
      clientId: 'gbrain_cl_hr',
      scopes: ['read', 'write'],
      sourceId: 'hr-restricted',
      allowedSources: ['hr-restricted'],
      principalId: 'hr-agent',
      roles: [],
    });
    const res = await dispatchToolCall(engine, 'put_page', {
      slug: 'people/compensation',
      content: '---\ntitle: x\ntype: concept\n---\n# x\n\nupdate',
      dry_run: true,
    }, { remote: true, sourceId: 'hr-restricted', auth: hrAuth } as never);
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text).dry_run).toBe(true);
  });
});
