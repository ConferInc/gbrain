/**
 * SECURITY (#authz — `__all__` isolation bypass).
 *
 * Pre-fix: the read ops (`query`, `code_callers`, `code_callees`,
 * `search_by_image`) resolved an explicit `source_id: "__all__"` /
 * `all_sources: true` to "no source filter" (`{}` / `undefined` /
 * `allSources: true`). A remote, source-scoped OAuth client could therefore
 * search content out of ISOLATED sources (e.g. `hr-restricted`) it has no
 * `federated_read` grant for — the exact escape `sourceScopeOpts` guards
 * against for the empty-`allowedSources` case (operations.ts:416-419).
 *
 * Fix: `crossSourceScope(ctx)` bounds `__all__` to the caller's authorized
 * sources. Local CLI (OS-trusted) and unrestricted/admin clients stay
 * unrestricted; a source-scoped remote client is bounded to its own scope.
 */
import { describe, test, expect } from 'bun:test';
import { crossSourceScope, resolveReadScope } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/operations.ts';

// Minimal ctx — crossSourceScope only reads remote / auth.allowedSources / sourceId.
function ctx(partial: Partial<OperationContext>): OperationContext {
  return partial as OperationContext;
}

describe('crossSourceScope — __all__ is bounded by authorization', () => {
  test('local CLI (remote=false) is unrestricted', () => {
    expect(crossSourceScope(ctx({ remote: false }))).toEqual({});
    // even with a pin, local trusts the OS boundary
    expect(crossSourceScope(ctx({ remote: false, sourceId: 'hr-restricted' }))).toEqual({});
  });

  test('remote admin / unrestricted client (no scope) stays cross-source', () => {
    expect(crossSourceScope(ctx({ remote: true }))).toEqual({});
    expect(crossSourceScope(ctx({ remote: true, auth: {} as never }))).toEqual({});
  });

  test('remote source-scoped client is BOUNDED to its federated_read set', () => {
    const scope = crossSourceScope(ctx({
      remote: true,
      auth: { allowedSources: ['agent-context', 'youtube'] } as never,
    }));
    expect(scope).toEqual({ sourceIds: ['agent-context', 'youtube'] });
    // crucially: an isolated source it was NOT granted is absent
    expect((scope.sourceIds ?? []).includes('hr-restricted')).toBe(false);
  });

  test('remote scalar-bound client is bounded to its single source', () => {
    expect(crossSourceScope(ctx({ remote: true, sourceId: 'agent-context' })))
      .toEqual({ sourceId: 'agent-context' });
  });

  test('empty allowedSources does NOT widen to all sources', () => {
    // attacker-controlled [] must fall through to scalar, never {} (=all)
    expect(crossSourceScope(ctx({
      remote: true,
      sourceId: 'agent-context',
      auth: { allowedSources: [] } as never,
    }))).toEqual({ sourceId: 'agent-context' });
  });
});

describe('resolveReadScope — explicit source_id is validated, not blindly honored', () => {
  test('no param falls back to default scope', () => {
    expect(resolveReadScope(ctx({ remote: true, auth: { allowedSources: ['agent-context'] } as never }), undefined))
      .toEqual({ sourceIds: ['agent-context'] });
  });

  test('__all__ is bounded by crossSourceScope', () => {
    expect(resolveReadScope(ctx({ remote: true, auth: { allowedSources: ['agent-context'] } as never }), '__all__'))
      .toEqual({ sourceIds: ['agent-context'] });
  });

  test('explicit source IN allowedSources is permitted', () => {
    // post federated-union, allowedSources includes public sources like people-directory
    expect(resolveReadScope(ctx({ remote: true, auth: { allowedSources: ['agent-context', 'people-directory'] } as never }), 'people-directory'))
      .toEqual({ sourceId: 'people-directory' });
  });

  test('explicit source NOT in allowedSources THROWS (no leak)', () => {
    expect(() => resolveReadScope(
      ctx({ remote: true, auth: { allowedSources: ['agent-context'] } as never }),
      'hr-restricted',
    )).toThrow(/permission_denied/);
  });

  test('scalar-bound AUTHENTICATED client may only name its own source', () => {
    // Realistic OAuth scalar-bound shape: auth threaded with a bound source.
    const bound = ctx({
      remote: true,
      sourceId: 'agent-context',
      auth: { sourceId: 'agent-context', scopes: ['read'] } as never,
    });
    expect(resolveReadScope(bound, 'agent-context')).toEqual({ sourceId: 'agent-context' });
    expect(() => resolveReadScope(bound, 'hr-restricted')).toThrow(/permission_denied/);
  });

  test('no-auth remote ctx (Qodo #11): explicit source other than the transport scalar THROWS (fail closed)', () => {
    // Legacy-bearer / stdio-MCP shape: remote=true, ctx.sourceId filled by
    // the transport ('default' or GBRAIN_SOURCE), no AuthInfo threaded.
    // Trust must never be inferred from absent auth — naming any source
    // other than that scalar is permission_denied, exactly as it was
    // before the no-auth honoring shortcut this replaces.
    expect(() => resolveReadScope(ctx({ remote: true, sourceId: 'default' }), 'testsrc'))
      .toThrow(/permission_denied/);
    expect(() => resolveReadScope(ctx({ remote: true, sourceId: 'agent-context' }), 'hr-restricted'))
      .toThrow(/permission_denied/);
  });

  test('no-auth remote ctx may name only its transport scalar (same scope as a no-param call)', () => {
    expect(resolveReadScope(ctx({ remote: true, sourceId: 'default' }), 'default'))
      .toEqual({ sourceId: 'default' });
  });

  test('no-auth remote ctx with NO scalar binding cannot name any source (no unrestricted fallthrough)', () => {
    expect(() => resolveReadScope(ctx({ remote: true }), 'hr-restricted'))
      .toThrow(/permission_denied/);
  });

  test('viaSubagent ctx stays bound to its host source (LLM-driven, no explicit-source escape)', () => {
    const sub = ctx({ remote: true, sourceId: 'agent-context', viaSubagent: true });
    expect(resolveReadScope(sub, 'agent-context')).toEqual({ sourceId: 'agent-context' });
    expect(() => resolveReadScope(sub, 'hr-restricted')).toThrow(/permission_denied/);
  });

  test('local CLI may name any source (OS is the boundary)', () => {
    expect(resolveReadScope(ctx({ remote: false }), 'hr-restricted')).toEqual({ sourceId: 'hr-restricted' });
  });

  test('authenticated unrestricted client (auth present, no scope binding) may name any source', () => {
    expect(resolveReadScope(ctx({
      remote: true,
      auth: { scopes: ['read'] } as never,
    }), 'hr-restricted')).toEqual({ sourceId: 'hr-restricted' });
  });

  // Dec 2026 remote-connector regression: real HTTP transports always fill
  // ctx.sourceId (auth.sourceId ?? 'default'), so the "unrestricted"
  // fallthrough above was unreachable — an admin naming another source hit
  // the scalar-bound throw. Admin scope must short-circuit regardless.
  test('admin-scope client may name any source even with ctx.sourceId filled', () => {
    expect(resolveReadScope(ctx({
      remote: true,
      sourceId: 'default',
      auth: { scopes: ['admin'] } as never,
    }), 'agent-context')).toEqual({ sourceId: 'agent-context' });
  });

  // Own bound source via auth.sourceId must be allowed even when it is not
  // duplicated into allowedSources (federated list). Pre-fix this threw
  // permission_denied for the client's OWN source.
  test('client may name its own bound source (auth.sourceId) even if absent from allowedSources', () => {
    expect(resolveReadScope(ctx({
      remote: true,
      sourceId: 'agent-context',
      auth: { sourceId: 'agent-context', allowedSources: ['people-directory'] } as never,
    }), 'agent-context')).toEqual({ sourceId: 'agent-context' });
  });

  // Qodo #11 (a): the transport-filled ctx.sourceId ('default' when the
  // client has no registered bound source) must NOT be promoted into an
  // "own bound source". A client whose allowedSources deliberately
  // excludes 'default' naming source_id:'default' must still throw —
  // pre-fix the ctx.sourceId fallback returned it before the allowlist
  // check ran.
  test('transport-default ctx.sourceId is NOT an own bound source (allowlist exclusion of default still throws)', () => {
    expect(() => resolveReadScope(ctx({
      remote: true,
      sourceId: 'default',
      auth: { allowedSources: ['people-directory'] } as never,
    }), 'default')).toThrow(/permission_denied/);
    // ...while the same client naming a granted source still works.
    expect(resolveReadScope(ctx({
      remote: true,
      sourceId: 'default',
      auth: { allowedSources: ['people-directory'] } as never,
    }), 'people-directory')).toEqual({ sourceId: 'people-directory' });
  });

  test('empty-string source_id is treated as absent (remote clients serialize "no value" as "")', () => {
    expect(resolveReadScope(ctx({ remote: true, auth: { allowedSources: ['agent-context'] } as never }), ''))
      .toEqual({ sourceIds: ['agent-context'] });
  });
});
