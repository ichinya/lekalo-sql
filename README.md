# lekalo-sql

Offline SQL runtime for Lekalo. The host supplies declared and observed types or a storage projection as JSON. The runtime compares catalog types for PostgreSQL, MySQL, MariaDB and ordinary SQLite tables. PostgreSQL also supports type mapping, version capabilities, migration assignment casts and deterministic DDL for versions 15–18. All operations run on the supplied data without a database connection.

## Use the runtime

Install the standalone Go executable as `lekalo-sql` on your PATH
(`lekalo-sql.exe` on Windows). Build and test from this checkout using Go
1.24 or newer. The runtime uses the Go standard library.

```sh
go test ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./lekalo-sql .
```

[Package CI](https://github.com/ichinya/lekalo-sql/actions/workflows/ci.yml)
also provides tested executables for Linux x64, Windows x64 and macOS ARM64.
Download the matching file under **Artifacts** within seven days of the run.
On Unix, use `chmod +x` before installation.

Declare the SQL service and bind each component to its dialect in
`lekalo.yaml`. This example uses a Go application in `app/` with
[`lekalo-go-check`](https://github.com/ichinya/lekalo-go) installed.

```yaml
schema: lekalo/runtime-config/v1
services:
  sql/main:
    command:
      - lekalo-sql
components:
  app:
    path: app
    runtime:
      command:
        - lekalo-go-check
    sql:
      service: sql/main
      dialect: sqlite
```

Run `lekalo runtime lock --project .` to pin the executable and its
description. Components can share the service and select different dialects.

### Git packages and upgrades

`sql/main: gh/ichinya/lekalo-sql` and `path:/absolute/path/to/lekalo-sql`
both use the installed `lekalo-sql` on PATH. Install the executable before
locking the service. An existing lock keeps the original package revision
and executable digest until the lock is updated.

Run `go test ./...` to replay the protocol fixtures for PostgreSQL, MySQL,
MariaDB and SQLite, including the legacy command names. The vectors in
`test/protocol.json` capture the previous package's results at commit
`02254c91`. The TypeScript descriptor lives with its adapter test in
`lekalo-typescript`.

## Runtime protocol

`describe` advertises `sql.dispatch` and lists each supported operation as a capability of the form `sql/v1/<dialect>/<operation>`. Send one request on stdin with the normal `lekalo/runtime/v1` envelope and a SHA-256 request ID. For example, the input to `sql.dispatch` can be:

```json
{"dialect":"sqlite","operation":"storage.compare-types","input":{"types":[{"declared":"VARCHAR(80)","observed":"TEXT"},{"declared":"INTEGER","observed":"REAL"}]}}
```

The echoed envelope has `result: {"value":{"equal":[true,false]}}`. Unsupported dialect/operation combinations return `{"error":{"kind":"mapping","detail":"operation-unsupported"}}`. Results preserve pair order. The request limit is 8 MiB, with up to 131,072 pairs and 256 Unicode scalar values per type spelling.

| Dialect | Operations |
| --- | --- |
| `postgres` | `storage.compare-types`, `storage.matrix`, `storage.type`, `storage.assignment-cast`, `storage.ddl`, `storage.table`, `storage.join`, `storage.default`, `storage.sequence`, `storage.index-name`, `storage.render-statements`, `storage.normalize-default`, `storage.batch`, `storage.divergences` |
| `mysql`, `mariadb` | `storage.compare-types`, `storage.introspect-dialect`, `storage.divergences` |
| `sqlite` | `storage.compare-types` |

- **MySQL and MariaDB** preserve the v0.4.0 catalog policy. Base families must agree. When both sides supply parameters, their positions and unsigned numeric values must agree. An omitted display width or an `unsigned` presentation suffix alone produces agreement.
- **SQLite** compares type affinity for ordinary table columns. It applies the ordered INTEGER, TEXT, BLOB, REAL and NUMERIC rules. An empty declared type has BLOB affinity, and `FLOATING POINT` has INTEGER affinity. The comparison covers affinity only. STRICT tables and their special `ANY` rules require separate evidence and have no advertised operation here. [SQLite type affinity](https://sqlite.org/datatype3.html#determination_of_column_affinity)
- **PostgreSQL** compares exact spellings and recognizes known built-in aliases such as `int4`/`integer`, `varchar`/`character varying` and `timestamptz`/`timestamp with time zone`. Explicit type modifiers, time zones and array suffixes participate in the comparison. Qualified, quoted and user-defined names require an exact spelling. The separate `storage.assignment-cast` operation determines whether migration can emit a bare `ALTER COLUMN TYPE`. [PostgreSQL data types](https://www.postgresql.org/docs/18/datatype.html)

## Existing installations

A previously locked `lekalo-postgres` Git package keeps its original source commit and descriptor. To migrate the lock, select the new package source and run `lekalo runtime lock`. An installed executable may also be copied or linked under the old `lekalo-postgres` or `lekalo-mysql` name. The package keeps the standalone script paths `bin/lekalo-postgres.mjs` and `bin/lekalo-mysql.cjs`. Set `LEKALO_STORAGE_PROVIDER='{"command":["/absolute/path/to/lekalo-sql"]}'` for older PostgreSQL hosts.

Direct PostgreSQL operations retain their existing `{value:...}` or `{error:{kind,detail}}` envelopes. The legacy MySQL/MariaDB `storage.compare-types` operation takes `{engine,types}`, returns `{equal:[...]}`, and retains its 64-byte type limit. `check` accepts an empty rule set.

## Planner PostgreSQL fixtures

The [schema and seed](examples/planner-shared) are shared by the standalone
Node and Laravel planner examples. The Lekalo exporter reads both files from
the pinned SQL package commit and verifies their digests before writing either
project. Apply the schema before the seed to an empty example database.
