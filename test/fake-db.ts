/**
 * In-memory stand-in for the Supabase query builder, for UNIT tests of the
 * payment core. Covers only what that code uses: filters (dotted paths reach
 * embedded rows stored as nested objects), order, limit, single/maybeSingle,
 * and the constraints of `transactions` the core relies on (0018, 0030, 0040).
 * It does not replace the integration tests against a real branch.
 */
type Row = Record<string, unknown>
type Result = { data: unknown; error: { code: string; message: string } | null }

const at = (row: Row, path: string): unknown => path.split('.').reduce<unknown>((v, key) => (v == null ? v : (v as Row)[key]), row)

const comparable = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v).getTime() : (v as number | string))

export function createFakeDb(tables: Record<string, Row[]>) {
  /** Makes the next matching operation fail, e.g. a database outage. */
  let failNext: { table: string; op: string } | null = null
  /** An outage limited to the operations it picks, until it is removed. */
  let outage: ((table: string, op: string, values?: Row) => boolean) | null = null
  let seq = 0
  /** updated_at as the database trigger sets it: new on every write. */
  let last = 0
  const version = () => new Date((last = Math.max(last + 1, Date.now()))).toISOString()

  function violation(row: Row): Result['error'] {
    const others = tables.transactions.filter((r) => r !== row && r.id !== row.id)
    if (row.attempt_key && others.some((r) => r.session_id === row.session_id && r.attempt_key === row.attempt_key)) {
      return { code: '23505', message: 'duplicate key value violates unique constraint "transactions_session_attempt_key_unique"' }
    }
    if (row.external_id != null && others.some((r) => r.gateway_credential_id === row.gateway_credential_id && r.external_id === row.external_id)) {
      return { code: '23505', message: 'duplicate key value violates unique constraint on external_id' }
    }
    const mayLackReference = row.initiation_mode === 'single_call' && row.gateway_credential_id != null && row.payment_status !== 'succeeded'
    if (row.external_id == null && !mayLackReference) return { code: '23514', message: 'transactions_external_id_required' }
    return null
  }

  function from(table: string) {
    const rows = (tables[table] ??= [])
    const filters: ((r: Row) => boolean)[] = []
    const orders: { path: string; asc: boolean }[] = []
    let op: { kind: 'select' } | { kind: 'update' | 'insert' | 'upsert'; values: Row } = { kind: 'select' }
    let limit = Infinity
    let one: 'single' | 'maybeSingle' | null = null

    function run(): Result {
      if (failNext?.table === table && failNext.op === op.kind) {
        failNext = null
        return { data: null, error: { code: '57P01', message: 'fake outage' } }
      }
      if (outage?.(table, op.kind, 'values' in op ? op.values : undefined)) return { data: null, error: { code: '57P01', message: 'fake outage' } }
      let hit: Row[]
      if (op.kind === 'insert' || op.kind === 'upsert') {
        const now = Date.now()
        const row: Row = {
          ...(table === 'transactions' && {
            initiation_mode: 'create_then_capture',
            poll_count: 0,
            failure_reason: null,
            created_at: new Date(now + seq++).toISOString(),
            next_poll_at: new Date(now + 60_000).toISOString(),
            updated_at: version(),
          }),
          ...op.values,
        }
        if (table === 'transactions') {
          const error = violation(row)
          if (error) return { data: null, error }
          // Embedded parents, live like a join.
          Object.defineProperty(row, 'checkout_sessions', { get: () => tables.checkout_sessions.find((s) => s.id === row.session_id) })
          Object.defineProperty(row, 'gateway_credentials', { get: () => tables.gateway_credentials.find((c) => c.id === row.gateway_credential_id) })
        }
        rows.push(row)
        hit = [row]
      } else {
        hit = rows.filter((r) => filters.every((f) => f(r)))
        if (op.kind === 'update') {
          for (const row of hit) {
            const before = { ...row }
            Object.assign(row, op.values, table === 'transactions' && { updated_at: version() })
            const error = table === 'transactions' ? violation(row) : null
            if (error) {
              Object.assign(row, before)
              return { data: null, error }
            }
          }
        }
      }
      for (const { path, asc } of [...orders].reverse()) {
        hit = [...hit].sort((a, b) => (comparable(at(a, path)) < comparable(at(b, path)) ? -1 : 1) * (asc ? 1 : -1))
      }
      hit = hit.slice(0, limit)
      if (!one) return { data: hit.map(copy), error: null }
      if (hit.length === 1) return { data: copy(hit[0]), error: null }
      if (hit.length === 0 && one === 'maybeSingle') return { data: null, error: null }
      return { data: null, error: { code: 'PGRST116', message: `${hit.length} rows` } }
    }
    const copy = (r: Row): Row =>
      table === 'transactions' ? { ...r, checkout_sessions: r.checkout_sessions, gateway_credentials: r.gateway_credentials } : { ...r }

    const filter = (f: (r: Row) => boolean) => {
      filters.push(f)
      return builder
    }
    const builder = {
      select: () => builder,
      insert: (values: Row) => ((op = { kind: 'insert', values }), builder),
      upsert: (values: Row) => ((op = { kind: 'upsert', values }), builder),
      update: (values: Row) => ((op = { kind: 'update', values }), builder),
      // A filter on a to-many embed only trims the embed (PostgREST), never the parent.
      eq: (path: string, v: unknown) => (path.startsWith('gateway_method_strategies.') ? builder : filter((r) => at(r, path) === v)),
      neq: (path: string, v: unknown) => filter((r) => at(r, path) !== v),
      in: (path: string, vs: unknown[]) => filter((r) => vs.includes(at(r, path))),
      is: (path: string, v: null) => filter((r) => (at(r, path) ?? null) === v),
      not: (path: string, _op: 'is', v: null) => filter((r) => (at(r, path) ?? null) !== v),
      lte: (path: string, v: string) => filter((r) => comparable(at(r, path)) <= comparable(v)),
      gte: (path: string, v: string) => filter((r) => comparable(at(r, path)) >= comparable(v)),
      order: (path: string, o?: { ascending?: boolean }) => (orders.push({ path, asc: o?.ascending ?? true }), builder),
      limit: (n: number) => ((limit = n), builder),
      single: () => ((one = 'single'), builder),
      maybeSingle: () => ((one = 'maybeSingle'), builder),
      then: (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve().then(run).then(resolve, reject),
    }
    return builder
  }

  return {
    from,
    tables,
    failOnce(table: string, op: 'select' | 'insert' | 'update') {
      failNext = { table, op }
    },
    failWhile(when: typeof outage) {
      outage = when
    },
  }
}
