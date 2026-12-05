# Shared contract migration

2026-12-05: contracts now have one owner in the common repository. Consumers use the same pinned commit instead of separate schema and vector copies. Frozen protocol bytes, wire identifiers, upstream protobuf hashes and license bytes remain unchanged.

The requested removal of obsolete reference-project prose also applies to historical documentation. Only documentation digests were refreshed for those editorial changes and corrected shared-resource links; schema/vector hashes and frozen wire behavior were not regenerated or relaxed.
