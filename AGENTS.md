# Continuant

The application owns persistence and transaction commit. Storage callbacks must report actual persisted facts. Keep related writes and audit within the application's consistency boundary; let failures reach rollback.

Treat borrowed input, rows, and actors as immutable. Use one coherent lifecycle for an entity, including recovery. Express each business requirement once at its boundary. Inspect existing storage before adding a schema. Keep core small and independent of databases and frameworks. Prefer inferred callbacks and explicit definition fields.
