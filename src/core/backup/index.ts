/**
 * Backup domain barrel (issue #209): off-disk ZIP backups, encryption,
 * manifests, scheduling, remote git backups and file-recovery snapshots.
 *
 * `@core/backup` resolves here; individual modules remain addressable as
 * `@core/backup/<module>` for narrow imports.
 */
export * from "./backup";
export * from "./backupChain";
export * from "./backupCrypto";
export * from "./backupManifest";
export * from "./backupSchedule";
export * from "./gitBackup";
export * from "./gitBackupTauri";
export * from "./restorePlan";
export * from "./snapshots";
