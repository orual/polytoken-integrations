// Map iteration follows insertion order. Refresh an existing key's age on write.
export function remember<K, V>(entries: Map<K, V>, key: K, value: V, limit: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) entries.delete(entries.keys().next().value!);
}
