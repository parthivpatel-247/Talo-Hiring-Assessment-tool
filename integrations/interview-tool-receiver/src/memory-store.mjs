// An in-memory store for tests and a first try. Use the tool's real database in
// production (schema in README.md): talo_ref must be UNIQUE.
export function memoryStore() {
  const rows = new Map();
  return {
    async findByRef(ref) { return rows.get(ref) ? { ...rows.get(ref) } : null; },
    async insert(rec) { if (rows.has(rec.taloRef)) return false; rows.set(rec.taloRef, { ...rec }); return true; },
    async update(ref, fields) { if (rows.has(ref)) rows.set(ref, { ...rows.get(ref), ...fields }); },
    async remove(ref) { rows.delete(ref); },
    rows,
  };
}
