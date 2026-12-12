/**
 * Unified principal + source-sensitivity policy (Confer, Dec 2026).
 *
 * Problem this module closes: access was represented per OAuth *client*
 * (`oauth_clients.source_id` + `federated_read` + `scope`), so the same
 * person/agent connecting via ChatGPT, Codex, Claude, and Grok Bot held
 * several hand-copied grant lists that drifted apart. A source's only
 * classification was `config.federated`, where `true` meant "every
 * source-scoped client may read this" — one mistaken flag on a payroll or
 * HR source auto-published it to every federated client.
 *
 * Model:
 *  - Principal — the canonical identity. Many OAuth clients may carry
 *    `principal_id`; they all resolve to ONE grant set (roles, explicit
 *    read sources, single write source) via `resolvePrincipalAccess`.
 *    Client-level `source_id` / `federated_read` drift is ignored for
 *    principal-bound clients.
 *  - Sensitivity — every source is `public` | `project` | `confidential`
 *    (stored in `sources.config.sensitivity`, derived fail-closed when
 *    absent). Public sources union into every scoped read. Project
 *    sources require a role bundle or an explicit grant. Confidential
 *    sources require an EXPLICIT principal grant naming that exact source
 *    — role bundles and the public union can never expand into them.
 *  - Name floor — a source id containing `restricted` or `confidential`
 *    is confidential no matter what its config says. An operator (or a
 *    buggy sync) cannot downgrade it below the floor; attempting to set
 *    a lower tier throws at the write boundary (`assertSensitivityAllowed`).
 *
 * This module is pure (no DB, no engine): `oauth-provider.ts` feeds it
 * the client row + principal row + source metas at token-verify time,
 * and `operations.ts` consults the resulting `AuthInfo` fields. Keeping
 * resolution pure makes the cross-client identity invariant unit-testable
 * without a database.
 */

import { parseSourceConfig } from './sources-load.ts';

// ---------------------------------------------------------------------------
// Sensitivity
// ---------------------------------------------------------------------------

export type SourceSensitivity = 'public' | 'project' | 'confidential';

export const SOURCE_SENSITIVITIES: readonly SourceSensitivity[] = [
  'public',
  'project',
  'confidential',
];

const SENSITIVITY_RANK: Record<SourceSensitivity, number> = {
  public: 0,
  project: 1,
  confidential: 2,
};

/**
 * Name-segment floor: `hr-restricted`, `finance-restricted`,
 * `payroll-confidential`, `meetings-confidential`, `client-restricted`,
 * `security-restricted` are confidential by construction. Substring match
 * (not segment match) is deliberate — `restrictedstuff` should also fail
 * closed rather than slip past a segment parser.
 */
const CONFIDENTIAL_NAME_PATTERN = /(restricted|confidential)/;

export function isConfidentialSourceId(sourceId: string): boolean {
  return CONFIDENTIAL_NAME_PATTERN.test(sourceId);
}

/** The minimum sensitivity a source id may carry, from its name alone. */
export function sensitivityFloor(sourceId: string): SourceSensitivity {
  return isConfidentialSourceId(sourceId) ? 'confidential' : 'public';
}

export function isSourceSensitivity(v: unknown): v is SourceSensitivity {
  return v === 'public' || v === 'project' || v === 'confidential';
}

/**
 * Resolve a source's effective sensitivity from its id + raw `config`.
 *
 * Precedence (fail-closed at every step):
 *  1. Name floor — `restricted`/`confidential` ids are always
 *     confidential, even with `federated: true` or an explicit lower tier.
 *  2. Explicit `config.sensitivity` when it is a valid tier. An invalid
 *     value (typo, wrong type) resolves to confidential, never public.
 *  3. Legacy inference: `federated: true` → public (back-compat with
 *     brains that predate tiers); otherwise project.
 */
export function resolveSourceSensitivity(
  sourceId: string,
  config: unknown,
): SourceSensitivity {
  const floor = sensitivityFloor(sourceId);
  const parsed = parseSourceConfig(config);
  const raw = parsed.sensitivity;
  let resolved: SourceSensitivity;
  if (raw === undefined) {
    resolved = parsed.federated === true ? 'public' : 'project';
  } else if (isSourceSensitivity(raw)) {
    resolved = raw;
  } else {
    resolved = 'confidential';
  }
  return SENSITIVITY_RANK[resolved] >= SENSITIVITY_RANK[floor] ? resolved : floor;
}

/**
 * Write-boundary guard: refuse to persist a sensitivity below the name
 * floor. Called by `addSource` (sources-ops) so the mistake fails loud at
 * registration instead of silently publishing a restricted source.
 */
export function assertSensitivityAllowed(
  sourceId: string,
  requested: SourceSensitivity,
): void {
  const floor = sensitivityFloor(sourceId);
  if (SENSITIVITY_RANK[requested] < SENSITIVITY_RANK[floor]) {
    throw new Error(
      `source '${sourceId}' is '${floor}' by name and cannot be classified ` +
        `'${requested}'. Restricted/confidential sources require an explicit ` +
        `principal grant; re-register with sensitivity 'confidential'.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Source metas (the provider-side view of the `sources` table)
// ---------------------------------------------------------------------------

export interface SourceMeta {
  id: string;
  sensitivity: SourceSensitivity;
  /**
   * Eligible for the public union into every scoped client's read set.
   * Requires sensitivity `public` AND no explicit `federated: false`
   * (a contradictory public+non-federated config fails closed).
   */
  publicUnionEligible: boolean;
}

export function sourceMetaFromRow(id: string, config: unknown): SourceMeta {
  const parsed = parseSourceConfig(config);
  const sensitivity = resolveSourceSensitivity(id, config);
  return {
    id,
    sensitivity,
    publicUnionEligible: sensitivity === 'public' && parsed.federated !== false,
  };
}

// ---------------------------------------------------------------------------
// Roles → project-source bundles
// ---------------------------------------------------------------------------

/**
 * Role bundles map a principal role to the legitimate project sources its
 * holders need for daily work. Invariants:
 *  - Bundles contain PROJECT sources only. Confidential ids are filtered
 *    out again at resolution time (defense in depth if a future edit adds
 *    one), and `test/principal-access-matrix.test.ts` asserts no bundle
 *    entry is confidential-floored.
 *  - Bundles never widen the write source: write remains the principal's
 *    single `writeSource` (or the client's own bound source pre-principal).
 *  - Ids that don't exist on a given brain are inert (the engine's
 *    `source_id = ANY(...)` simply matches nothing).
 */
export const ROLE_SOURCE_BUNDLES: Readonly<Record<string, readonly string[]>> = {
  employee: [],
  engineer: ['confer-code', 'confer-ops', 'k2-infra', 'los'],
  ops: ['confer-ops', 'k2-infra'],
};

// ---------------------------------------------------------------------------
// Principal resolution
// ---------------------------------------------------------------------------

export interface PrincipalGrant {
  id: string;
  roles: string[];
  /** Explicit read grants. The ONLY way a confidential source becomes readable. */
  readSources: string[];
  /** Single write source (mirrors the legacy `source_id` write axis). */
  writeSource?: string;
}

export interface ResolveAccessInput {
  scopes: string[];
  /** `oauth_clients.source_id` — the client's bound (write) source. */
  clientSourceId?: string;
  /**
   * `oauth_clients.federated_read`. `undefined` means the column was
   * unwired (pre-v61 brain / legacy projection) — the historic
   * "unrestricted unless scalar-bound" semantics apply.
   */
  clientFederatedRead?: string[];
  /** Resolved principal row, when the client carries `principal_id`. */
  principal?: PrincipalGrant | null;
  sourceMetas: SourceMeta[];
}

export interface ResolvedAccess {
  principalId?: string;
  roles: string[];
  /**
   * Effective read set (sorted, deduped). `undefined` = unrestricted
   * (legacy unwired clients only; principal-bound clients always get a
   * concrete set, admin principals get every existing source).
   */
  readSources?: string[];
  /** Effective write source. */
  writeSource?: string;
  /** Existing confidential sources NOT in the read set (whoami visibility). */
  deniedConfidential: string[];
  unrestricted: boolean;
}

export function resolvePrincipalAccess(input: ResolveAccessInput): ResolvedAccess {
  const metasById = new Map(input.sourceMetas.map((m) => [m.id, m]));
  const sensitivityOf = (id: string): SourceSensitivity =>
    metasById.get(id)?.sensitivity ??
    // Unknown source (deleted / not yet registered): name floor only.
    // Grants naming it stay inert until a source with that id exists.
    sensitivityFloor(id);
  const isAdmin = input.scopes.includes('admin');

  const publicUnion = input.sourceMetas
    .filter((m) => m.publicUnionEligible)
    .map((m) => m.id);
  const confidentialIds = input.sourceMetas
    .filter((m) => m.sensitivity === 'confidential')
    .map((m) => m.id)
    .sort();

  // --- Principal-bound client: ONE canonical grant set for every client
  // device (ChatGPT / Codex / Claude / Grok Bot resolve identically). ---
  const principal = input.principal ?? null;
  if (principal) {
    const writeSource = principal.writeSource ?? input.clientSourceId;
    if (isAdmin) {
      // Break-glass admin principal: every existing source, concrete set
      // (never the unbounded `{}` shape, so scoping stays auditable).
      const readSources = input.sourceMetas.map((m) => m.id).sort();
      return {
        principalId: principal.id,
        roles: [...principal.roles],
        readSources,
        writeSource,
        deniedConfidential: [],
        unrestricted: false,
      };
    }
    const explicit = new Set(principal.readSources);
    const bundleIds = new Set<string>();
    for (const role of principal.roles) {
      for (const id of ROLE_SOURCE_BUNDLES[role] ?? []) bundleIds.add(id);
    }
    const read = new Set<string>([...explicit, ...publicUnion]);
    for (const id of bundleIds) {
      // Bundles can never expand into confidential — enforced here even
      // if a bundle definition is edited carelessly.
      if (sensitivityOf(id) !== 'confidential') read.add(id);
    }
    if (writeSource) read.add(writeSource);
    // Confidential subtraction: only an explicit principal grant keeps a
    // confidential source readable (e.g. a finance principal granted
    // `finance-restricted` by an operator). Role bundles, the public
    // union, and the write-source fallback above already excluded them;
    // this final pass also removes a write source that is confidential
    // but was never explicitly read-granted... except the write source
    // itself: a principal whose writeSource IS the confidential source
    // (a dedicated finance agent) is an explicit operator assignment,
    // so it stays readable.
    const effective = [...read].filter(
      (id) => sensitivityOf(id) !== 'confidential' || explicit.has(id) || id === writeSource,
    );
    const effectiveSet = new Set(effective);
    return {
      principalId: principal.id,
      roles: [...principal.roles],
      readSources: [...effectiveSet].sort(),
      writeSource,
      deniedConfidential: confidentialIds.filter((id) => !effectiveSet.has(id)),
      unrestricted: false,
    };
  }

  // --- Legacy client (no principal): sensitivity-fenced compat path. ---
  const writeSource = input.clientSourceId;
  if (input.clientFederatedRead === undefined && !writeSource) {
    // Historic unwired shape (pre-v61 projection): no source binding at
    // all. Preserve it verbatim — narrowing it here would break admin
    // break-glass clients on unmigrated brains.
    return {
      roles: [],
      readSources: undefined,
      writeSource,
      deniedConfidential: [],
      unrestricted: true,
    };
  }
  const explicitLegacy = new Set(input.clientFederatedRead ?? []);
  const read = new Set<string>([...explicitLegacy, ...publicUnion]);
  if (writeSource) read.add(writeSource);
  // Confidential fence for legacy grants: an explicit `federated_read`
  // entry naming a confidential source is a per-client copy, not a
  // principal grant — strip it (admin break-glass excepted). Operators
  // re-grant deliberately via a principal's `readSources`. The public
  // union never contributes confidential ids in the first place
  // (`publicUnionEligible` excludes them), which closes the
  // "federated: true on hr-restricted publishes it to everyone" hole.
  const effective = [...read].filter(
    (id) =>
      sensitivityOf(id) !== 'confidential' ||
      isAdmin ||
      id === writeSource,
  );
  const effectiveSet = new Set(effective);
  return {
    roles: [],
    readSources: [...effectiveSet].sort(),
    writeSource,
    deniedConfidential: confidentialIds.filter((id) => !effectiveSet.has(id)),
    unrestricted: false,
  };
}
