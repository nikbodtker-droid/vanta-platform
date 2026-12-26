// Small in-memory stand-in for the supabase-js query builder used by the Twitch
// Edge Function shared modules. Supports the select / insert / update chains that
// twitchWebhook.ts and twitchVods.ts use, plus failure injection and hooks.

function clone(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  return structuredClone(value);
}

function matchesFilter(row, filter) {
  switch (filter.type) {
    case 'eq':
      return row[filter.col] === filter.val;
    case 'neq':
      return row[filter.col] !== filter.val;
    case 'is':
      return filter.val === null || filter.val === undefined
        ? row[filter.col] === null || row[filter.col] === undefined
        : row[filter.col] === filter.val;
    case 'not':
      return filter.op === 'is' && filter.val === null
        ? row[filter.col] !== null && row[filter.col] !== undefined
        : true;
    case 'in':
      return filter.vals.includes(row[filter.col]);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const value = row[filter.col];
      if (value === null || value === undefined) return false;
      const a = typeof value === 'number' ? value : Date.parse(String(value));
      const b = typeof filter.val === 'number' ? filter.val : Date.parse(String(filter.val));
      const cmp = Number.isFinite(a) && Number.isFinite(b) ? a - b : String(value).localeCompare(String(filter.val));
      if (filter.type === 'gt') return cmp > 0;
      if (filter.type === 'gte') return cmp >= 0;
      if (filter.type === 'lt') return cmp < 0;
      return cmp <= 0;
    }
    case 'or':
      // Only the `col.eq.value,col.eq.value` form used by the webhook is needed.
      return filter.expr.split(',').some((part) => {
        const marker = '.eq.';
        const idx = part.indexOf(marker);
        if (idx === -1) return false;
        return String(row[part.slice(0, idx)] ?? '') === part.slice(idx + marker.length);
      });
    default:
      return true;
  }
}

export function createFakeSupabase(seed = {}) {
  const tables = {};
  for (const [name, rows] of Object.entries(seed.tables ?? {})) {
    tables[name] = rows.map((row) => clone(row));
  }
  const failures = seed.failures ?? {};
  const throwOn = seed.throwOn ?? {};
  const hooks = seed.hooks ?? {};
  const authUsers = seed.authUsers ?? {};
  const calls = { selects: [], updates: [], inserts: [], deletes: [], rpc: [] };
  let idSeq = 0;

  async function getUser(token) {
    const user = authUsers[token];
    if (!user) {
      return { data: { user: null }, error: { message: 'invalid JWT: unable to parse or verify signature' } };
    }
    return { data: { user: clone(user) }, error: null };
  }

  function takeFailure(key) {
    const entry = failures[key];
    if (!entry) return null;
    if (typeof entry.times === 'number') {
      if (entry.times <= 0) return null;
      entry.times -= 1;
    }
    return { message: entry.message ?? 'injected failure', code: entry.code ?? 'XX000' };
  }

  function execute(state) {
    const rows = tables[state.table] ?? (tables[state.table] = []);
    const key = `${state.table}.${state.op === 'select' ? 'select' : state.op === 'update' ? 'update' : 'insert'}`;
    if (throwOn[key]) throw new Error(throwOn[key]);

    if (state.op === 'select') {
      calls.selects.push({ table: state.table, columns: state.select ?? null, filters: clone(state.filters) });
      const failure = takeFailure(key);
      if (failure) return { data: null, error: failure };
      const found = rows.filter((row) => state.filters.every((filter) => matchesFilter(row, filter)));
      const limited = typeof state.limit === 'number' && state.limit >= 0 ? found.slice(0, state.limit) : found;
      return { data: state.single ? clone(limited[0] ?? null) : limited.map(clone), error: null };
    }

    if (state.op === 'update') {
      hooks.beforeUpdate?.(state.table, clone(state.filters));
      calls.updates.push({ table: state.table, patch: clone(state.payload), filters: clone(state.filters) });
      const failure = takeFailure(key);
      if (failure) return { data: null, error: failure };
      const found = rows.filter((row) => state.filters.every((filter) => matchesFilter(row, filter)));
      for (const row of found) Object.assign(row, state.payload);
      const shaped = found.map((row) =>
        state.select && state.select.trim() === 'id' ? { id: row.id } : clone(row),
      );
      return { data: state.single ? shaped[0] ?? null : shaped, error: null };
    }

    if (state.op === 'insert') {
      const record = clone(state.payload);
      const failure = takeFailure(key);
      if (state.table === 'anti_cheat_flags' && record.twitch_event_id) {
        const duplicate = rows.some((row) => row.twitch_event_id === record.twitch_event_id);
        if (duplicate) {
          calls.inserts.push({ table: state.table, row: record, error: '23505' });
          return {
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "anti_cheat_flags_twitch_event_idx"',
            },
          };
        }
      }
      calls.inserts.push({ table: state.table, row: record, error: failure ? failure.message : null });
      if (failure) return { data: null, error: failure };
      if (!record.id) record.id = `${state.table}-${String(++idSeq).padStart(4, '0')}`;
      if (state.table === 'disputes' || state.table === 'match_messages') {
        record.created_at = record.created_at ?? new Date().toISOString();
      }
      rows.push(record);
      return { data: state.single ? clone(record) : [clone(record)], error: null };
    }

    if (state.op === 'delete') {
      calls.deletes.push({ table: state.table, filters: clone(state.filters) });
      const failure = takeFailure(`${state.table}.delete`);
      if (failure) return { data: null, error: failure };
      const found = rows.filter((row) => state.filters.every((filter) => matchesFilter(row, filter)));
      tables[state.table] = rows.filter((row) => !found.includes(row));
      const shaped = state.select && state.select.trim() !== '*' ? found.map((row) => {
        const out = {};
        for (const column of state.select.split(',').map((part) => part.trim())) {
          out[column] = row[column];
        }
        return out;
      }) : found;
      return { data: state.single ? clone(shaped[0] ?? null) : clone(shaped), error: null };
    }

    return { data: null, error: { message: `fake-supabase: unsupported op ${state.op}` } };
  }

  function from(table) {
    const state = { table, op: 'select', filters: [], payload: null, select: null, single: false, limit: null };
    const builder = {
      select(columns) {
        state.select = columns;
        return builder;
      },
      insert(row) {
        state.op = 'insert';
        state.payload = row;
        return builder;
      },
      update(patch) {
        state.op = 'update';
        state.payload = patch;
        return builder;
      },
      delete() {
        state.op = 'delete';
        return builder;
      },
      eq(col, val) {
        state.filters.push({ type: 'eq', col, val });
        return builder;
      },
      neq(col, val) {
        state.filters.push({ type: 'neq', col, val });
        return builder;
      },
      limit(n) {
        state.limit = n;
        return builder;
      },
      is(col, val) {
        state.filters.push({ type: 'is', col, val });
        return builder;
      },
      not(col, op, val) {
        state.filters.push({ type: 'not', col, op, val });
        return builder;
      },
      in(col, vals) {
        state.filters.push({ type: 'in', col, vals: [...vals] });
        return builder;
      },
      gt(col, val) {
        state.filters.push({ type: 'gt', col, val });
        return builder;
      },
      gte(col, val) {
        state.filters.push({ type: 'gte', col, val });
        return builder;
      },
      lt(col, val) {
        state.filters.push({ type: 'lt', col, val });
        return builder;
      },
      lte(col, val) {
        state.filters.push({ type: 'lte', col, val });
        return builder;
      },
      or(expr) {
        state.filters.push({ type: 'or', expr });
        return builder;
      },
      maybeSingle() {
        state.single = true;
        return Promise.resolve(execute(state));
      },
      single() {
        state.single = true;
        return Promise.resolve(execute(state));
      },
      then(resolve, reject) {
        return Promise.resolve(execute(state)).then(resolve, reject);
      },
    };
    return builder;
  }

  async function rpc(name, args = {}) {
    calls.rpc.push({ name, args: clone(args) });
    const handler = seed.rpc?.[name];
    if (typeof handler === 'function') {
      const result = await handler(args, { tables, calls });
      if (result && typeof result === 'object' && 'data' in result) return result;
      return { data: result, error: null };
    }
    return {
      data: null,
      error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` },
    };
  }

  return { tables, calls, failures, throwOn, hooks, from, rpc, auth: { getUser } };
}
