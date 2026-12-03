/**
 * Shared in-memory Firestore for indexer tests.
 *
 * Copied from createStep6MockDb in indexing.test.ts (left unchanged there),
 * plus transient-failure injection. Supports collection/doc get, where,
 * orderBy, startAfter, limit, getAll, batch and transactions with
 * read-after-write enforcement.
 */

export function createMockFirestore() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map<string, Record<string, unknown>>();
      collections.set(name, col);
    }
    return col;
  };

  let totalWrites = 0;
  let pendingTransactionFaults = 0;

  function resolveFieldVal(id: string, record: Record<string, unknown>, field: unknown): unknown {
    if (field === '__name__' || (typeof field === 'object' && field !== null && String(field) === '__name__')) {
      return id;
    }
    const key = String(field);
    if (key.includes('.')) {
      const parts = key.split('.');
      let cur: unknown = record;
      for (const p of parts) {
        if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
          cur = (cur as Record<string, unknown>)[p];
        } else {
          return undefined;
        }
      }
      return cur;
    }
    return record[key];
  }

  function compareMockVals(a: unknown, b: unknown): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a ?? '').localeCompare(String(b ?? ''));
  }

  function makeDocRef(colName: string, docId: string): {
    id: string;
    colName: string;
    get(): Promise<{ id: string; ref: unknown; exists: boolean; data(): Record<string, unknown> | undefined }>;
    collection(subCol: string): ReturnType<typeof makeCollectionRef>;
  } {
    const ref = {
      id: docId,
      colName,
      async get() {
        const data = getCol(colName).get(docId);
        return {
          id: docId,
          ref,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined)
        };
      },
      collection(subCol: string) {
        return makeCollectionRef(`${colName}/${docId}/${subCol}`);
      }
    };
    return ref;
  }

  function makeQuery(
    colName: string,
    filters: Array<{ field: unknown; op: string; val: unknown }> = [],
    orders: Array<{ field: unknown; dir: string }> = [],
    afterVals: unknown[] | null = null,
    limitNum: number | null = null
  ) {
    return {
      _colName: colName,
      where(field: unknown, op: string, val: unknown) {
        return makeQuery(colName, [...filters, { field, op, val }], orders, afterVals, limitNum);
      },
      orderBy(field: unknown, dir = 'asc') {
        return makeQuery(colName, filters, [...orders, { field, dir }], afterVals, limitNum);
      },
      startAfter(...vals: unknown[]) {
        return makeQuery(colName, filters, orders, vals, limitNum);
      },
      limit(n: number) {
        return makeQuery(colName, filters, orders, afterVals, n);
      },
      async get() {
        let entries = Array.from(getCol(colName).entries()).filter(([id, rec]) => {
          return filters.every((f) => {
            const v = resolveFieldVal(id, rec, f.field);
            if (f.op === '==') return v === f.val;
            if (f.op === '<') return typeof v === 'number' && typeof f.val === 'number' ? v < f.val : String(v) < String(f.val);
            if (f.op === '<=') return typeof v === 'number' && typeof f.val === 'number' ? v <= f.val : String(v) <= String(f.val);
            if (f.op === '>') return typeof v === 'number' && typeof f.val === 'number' ? v > f.val : String(v) > String(f.val);
            if (f.op === '>=') return typeof v === 'number' && typeof f.val === 'number' ? v >= f.val : String(v) >= String(f.val);
            if (f.op === 'in' && Array.isArray(f.val)) return f.val.includes(v);
            return false;
          });
        });
        if (orders.length > 0) {
          entries.sort(([idA, recA], [idB, recB]) => {
            for (const o of orders) {
              const cmp = compareMockVals(
                resolveFieldVal(idA, recA, o.field),
                resolveFieldVal(idB, recB, o.field)
              );
              if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (afterVals && afterVals.length > 0 && orders.length > 0) {
          entries = entries.filter(([id, rec]) => {
            for (let i = 0; i < orders.length && i < afterVals.length; i++) {
              const cmp = compareMockVals(
                resolveFieldVal(id, rec, orders[i]!.field),
                afterVals[i]
              );
              if (cmp !== 0) return orders[i]!.dir === 'desc' ? cmp < 0 : cmp > 0;
            }
            return false;
          });
        }
        if (limitNum !== null) {
          entries = entries.slice(0, limitNum);
        }
        const docs = entries.map(([id, rec]) => {
          const ref = makeDocRef(colName, id);
          return {
            id,
            ref,
            exists: true,
            data: () => ({ ...rec })
          };
        });
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    };
  }

  function makeCollectionRef(colName: string) {
    const q = makeQuery(colName);
    return {
      ...q,
      doc(docId: string) {
        return makeDocRef(colName, docId);
      }
    };
  }

  const mockDb = {
    _getDoc(col: string, id: string) {
      return getCol(col).get(id);
    },
    _setDoc(col: string, id: string, data: Record<string, unknown>) {
      getCol(col).set(id, { ...data });
    },
    _getColMap(col: string) {
      return getCol(col);
    },
    _getTotalWrites() {
      return totalWrites;
    },
    _resetWrites() {
      totalWrites = 0;
    },
    /** The next n transactions fail with gRPC UNAVAILABLE (code 14) before any write. */
    _injectTransientTransactionFailures(n: number) {
      pendingTransactionFaults = n;
    },

    collection(colName: string) {
      return makeCollectionRef(colName);
    },

    async getAll(...refs: Array<{ id: string; colName: string }>) {
      return refs.map((r) => {
        const data = getCol(r.colName).get(r.id);
        return { id: r.id, ref: r, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      });
    },

    batch() {
      const ops: Array<(s: Map<string, Map<string, Record<string, unknown>>>) => void> = [];
      return {
        set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          ops.push((s) => {
            if (!s.has(ref.colName)) s.set(ref.colName, new Map());
            s.get(ref.colName)!.set(ref.id, { ...data });
          });
        },
        create(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          ops.push((s) => {
            if (!s.has(ref.colName)) s.set(ref.colName, new Map());
            const col = s.get(ref.colName)!;
            if (col.has(ref.id)) {
              const err = new Error(`Document already exists: ${ref.id}`) as Error & { code: number };
              err.code = 6;
              throw err;
            }
            col.set(ref.id, { ...data });
          });
        },
        delete(ref: { id: string; colName: string }) {
          ops.push((s) => {
            s.get(ref.colName)?.delete(ref.id);
          });
        },
        async commit() {
          const staged = new Map<string, Map<string, Record<string, unknown>>>();
          for (const [k, v] of collections.entries()) staged.set(k, new Map(v));
          for (const op of ops) op(staged);
          for (const [k, v] of staged.entries()) collections.set(k, v);
          totalWrites += ops.length;
        }
      };
    },

    async runTransaction<T>(fn: (tx: {
      get(refOrQuery: { id?: string; colName?: string; get?: () => Promise<unknown> }): Promise<unknown>;
      set(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
      create(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
      delete(ref: { id: string; colName: string }): void;
    }) => Promise<T>): Promise<T> {
      if (pendingTransactionFaults > 0) {
        pendingTransactionFaults--;
        const err = new Error('14 UNAVAILABLE: injected transient failure') as Error & { code: number };
        err.code = 14;
        throw err;
      }
      const stagedWrites: Array<() => void> = [];
      let txWrites = 0;
      const tx = {
        async get(refOrQuery: { id?: string; colName?: string; _colName?: string; get?: () => Promise<unknown> }) {
          if (txWrites > 0) throw new Error('READ_AFTER_WRITE_VIOLATION');
          if (refOrQuery.id && refOrQuery.colName) {
            const data = getCol(refOrQuery.colName).get(refOrQuery.id);
            return { id: refOrQuery.id, ref: refOrQuery, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
          }
          if (typeof refOrQuery.get === 'function') {
            return refOrQuery.get();
          }
          throw new Error('Unsupported tx.get target');
        },
        set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          txWrites++;
          stagedWrites.push(() => getCol(ref.colName).set(ref.id, { ...data }));
        },
        create(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          txWrites++;
          stagedWrites.push(() => {
            const col = getCol(ref.colName);
            if (col.has(ref.id)) {
              const err = new Error(`Document already exists: ${ref.id}`) as Error & { code: number };
              err.code = 6;
              throw err;
            }
            col.set(ref.id, { ...data });
          });
        },
        delete(ref: { id: string; colName: string }) {
          txWrites++;
          stagedWrites.push(() => getCol(ref.colName).delete(ref.id));
        }
      };

      const res = await fn(tx);
      for (const apply of stagedWrites) apply();
      totalWrites += stagedWrites.length;
      return res;
    }
  };

  return mockDb as unknown as FirebaseFirestore.Firestore & typeof mockDb;
}

export type MockFirestore = ReturnType<typeof createMockFirestore>;
