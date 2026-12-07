package database

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"io"
	"strconv"
	"strings"
	"sync"

	"github.com/lib/pq"
)

// pgDriverName is lib/pq wrapped so every statement, on *sql.DB, *sql.Tx and
// prepared statements alike, gets the two SQLite-isms the codebase relies on
// translated at the driver level:
//
//   - `?` placeholders are rebound to `$N` (lib/pq only understands `$N`).
//     Queries already rebound by DB.Rebind contain no `?` and pass through.
//   - res.LastInsertId(): lib/pq returns an error for it, so a plain
//     `INSERT INTO t ...` into a table with an `id` column is run with
//     `RETURNING id` appended and the id is reported through the Result.
//
// Doing this below database/sql keeps *sql.Tx in every service signature and
// fixes all call sites at once; SQLite never goes through this code.
const pgDriverName = "ledgerpos-postgres"

func init() { sql.Register(pgDriverName, pgDriver{}) }

type pgDriver struct{}

func (pgDriver) Open(dsn string) (driver.Conn, error) {
	c, err := pq.Open(dsn)
	if err != nil {
		return nil, err
	}
	return &pgConn{c}, nil
}

// pgConn forwards to lib/pq's conn (which implements every context-aware
// optional interface), rewriting the query text on the way in.
type pgConn struct{ driver.Conn }

func (c *pgConn) inner() pqConn { return c.Conn.(pqConn) }

type pqConn interface {
	driver.Conn
	driver.ConnPrepareContext
	driver.ConnBeginTx
	driver.QueryerContext
	driver.ExecerContext
	driver.Pinger
	driver.SessionResetter
	driver.Validator
}

func (c *pgConn) Prepare(q string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), q)
}

func (c *pgConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	q = rebindPG(q)
	if ins, ok := c.insertWithID(ctx, q); ok {
		st, err := c.inner().PrepareContext(ctx, ins)
		if err != nil {
			return nil, err
		}
		return &pgInsertStmt{st}, nil
	}
	return c.inner().PrepareContext(ctx, q)
}

func (c *pgConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	return c.inner().BeginTx(ctx, opts)
}

func (c *pgConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	return c.inner().QueryContext(ctx, rebindPG(q), args)
}

func (c *pgConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	q = rebindPG(q)
	if ins, ok := c.insertWithID(ctx, q); ok {
		rows, err := c.inner().QueryContext(ctx, ins, args)
		if err != nil {
			return nil, err
		}
		return drainIDs(rows)
	}
	return c.inner().ExecContext(ctx, q, args)
}

func (c *pgConn) Ping(ctx context.Context) error         { return c.inner().Ping(ctx) }
func (c *pgConn) ResetSession(ctx context.Context) error { return c.inner().ResetSession(ctx) }
func (c *pgConn) IsValid() bool                          { return c.inner().IsValid() }

// pgInsertStmt runs a prepared `INSERT ... RETURNING id` as a query so Exec
// can report LastInsertId.
type pgInsertStmt struct{ driver.Stmt }

func (s *pgInsertStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	return s.Stmt.(driver.StmtQueryContext).QueryContext(ctx, args)
}

func (s *pgInsertStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	rows, err := s.QueryContext(ctx, args)
	if err != nil {
		return nil, err
	}
	return drainIDs(rows)
}

type pgResult struct{ id, n int64 }

func (r pgResult) LastInsertId() (int64, error) { return r.id, nil }
func (r pgResult) RowsAffected() (int64, error) { return r.n, nil }

func drainIDs(rows driver.Rows) (driver.Result, error) {
	defer rows.Close()
	var r pgResult
	dest := make([]driver.Value, len(rows.Columns()))
	for {
		err := rows.Next(dest)
		if err == io.EOF {
			return r, nil
		}
		if err != nil {
			return nil, err
		}
		r.n++
		if id, ok := dest[0].(int64); ok {
			r.id = id
		}
	}
}

// idTables caches, per table name, whether the table has an `id` column
// (only for tables that exist, so a lookup before CREATE is not pinned).
var idTables sync.Map

// insertWithID returns q with `RETURNING id` appended when q is a single
// INSERT into a table that has an id column and no RETURNING clause yet.
func (c *pgConn) insertWithID(ctx context.Context, q string) (string, bool) {
	t := strings.TrimRight(strings.TrimSpace(q), "; \t\n")
	up := strings.ToUpper(t)
	if !strings.HasPrefix(up, "INSERT INTO ") || strings.Contains(up, "RETURNING") || strings.Contains(t, ";") {
		return "", false
	}
	f := strings.Fields(t[len("INSERT INTO "):])
	if len(f) == 0 {
		return "", false
	}
	table := strings.ToLower(strings.Trim(strings.SplitN(f[0], "(", 2)[0], `"`))
	has, ok := idTables.Load(table)
	if !ok {
		rows, err := c.inner().QueryContext(ctx, `SELECT COUNT(*), COUNT(*) FILTER (WHERE column_name = 'id')
			FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
			[]driver.NamedValue{{Ordinal: 1, Value: table}})
		if err != nil {
			return "", false
		}
		dest := make([]driver.Value, 2)
		err = rows.Next(dest)
		rows.Close()
		if err != nil {
			return "", false
		}
		cols, _ := dest[0].(int64)
		ids, _ := dest[1].(int64)
		has = ids > 0
		if cols > 0 {
			idTables.Store(table, has)
		}
	}
	if !has.(bool) {
		return "", false
	}
	return t + " RETURNING id", true
}

// rebindPG converts `?` placeholders to `$1..$N`, skipping string literals,
// quoted identifiers and comments. A query with no bare `?` (including one
// already rebound) is returned unchanged, so applying it twice is safe.
func rebindPG(q string) string {
	if !strings.Contains(q, "?") {
		return q
	}
	var b strings.Builder
	b.Grow(len(q) + 16)
	n := 0
	for i := 0; i < len(q); i++ {
		switch ch := q[i]; {
		case ch == '\'' || ch == '"':
			j := i + 1
			for j < len(q) && q[j] != ch {
				j++
			}
			if j >= len(q) {
				j = len(q) - 1
			}
			b.WriteString(q[i : j+1])
			i = j
		case ch == '-' && i+1 < len(q) && q[i+1] == '-':
			j := strings.IndexByte(q[i:], '\n')
			if j < 0 {
				j = len(q) - i
			}
			b.WriteString(q[i : i+j])
			i += j - 1
		case ch == '?':
			n++
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(n))
		default:
			b.WriteByte(ch)
		}
	}
	return b.String()
}
