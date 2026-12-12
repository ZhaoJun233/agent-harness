/**
 * 优先读取 lockbay.* 命名空间键；若尚未迁移则自动回退读取旧 ah.* 键并写入新键（保留旧键不删）。
 */
export function readMigratedStorageItem(
  storage: Storage | null,
  primaryKey: string,
  legacyKey: string,
): string | null {
  if (!storage) return null;
  try {
    const primary = storage.getItem(primaryKey);
    if (primary !== null) return primary;
    const legacy = storage.getItem(legacyKey);
    if (legacy !== null) {
      try {
        storage.setItem(primaryKey, legacy);
      } catch {
        // 忽略受限存储写入异常
      }
      return legacy;
    }
  } catch {
    // 忽略受限存储读取异常
  }
  return null;
}
