package main

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
)

type mysqlIntrospectionConfig struct {
	RequiredSqlMode     []string `json:"requiredSqlMode"`
	RequiredTableEngine string   `json:"requiredTableEngine"`
}

type namedDivergence struct {
	Name    string `json:"name"`
	Support string `json:"support"`
	Note    string `json:"note"`
}

type introspectDialectResult struct {
	EngineMismatch        bool   `json:"engineMismatch"`
	SqlModeMismatch       bool   `json:"sqlModeMismatch"`
	VersionMismatch       bool   `json:"versionMismatch"`
	TableEngineMismatches []bool `json:"tableEngineMismatches"`
}

func parseUint32(part string) (uint32, bool) {
	if len(part) == 0 {
		return 0, false
	}
	for i := 0; i < len(part); i++ {
		if part[i] < '0' || part[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(part, 10, 32)
	if err != nil {
		return 0, false
	}
	return uint32(n), true
}

func versionInLine(version, dialect string) bool {
	parts := strings.Split(version, ".")
	if len(parts) < 2 {
		return false
	}
	major, okMajor := parseUint32(parts[0])
	minor, okMinor := parseUint32(parts[1])
	if !okMajor || !okMinor {
		return false
	}
	switch dialect {
	case "mysql":
		return major == 8 && minor == 0
	case "mariadb":
		return (major == 10 && minor >= 3) || major == 11
	default:
		return false
	}
}

func introspectDialect(dialect string, raw json.RawMessage, direct bool) (any, *refusal) {
	invalid := &refusal{"mapping", "input-invalid"}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return nil, invalid
	}
	expectedKeys := 4
	if direct {
		expectedKeys = 5
	}
	if len(fields) != expectedKeys {
		return nil, invalid
	}
	if direct {
		var d *string
		if json.Unmarshal(fields["dialect"], &d) != nil || d == nil {
			return nil, invalid
		}
		dialect = *d
	}
	if dialect != "mysql" && dialect != "mariadb" {
		return nil, &refusal{"mapping", "operation-unsupported"}
	}
	var engine, version *string
	if json.Unmarshal(fields["engine"], &engine) != nil || engine == nil ||
		json.Unmarshal(fields["version"], &version) != nil || version == nil {
		return nil, invalid
	}
	var rawSQLMode []*string
	if json.Unmarshal(fields["sqlMode"], &rawSQLMode) != nil || rawSQLMode == nil || len(rawSQLMode) > 256 {
		return nil, invalid
	}
	sqlMode := make([]string, len(rawSQLMode))
	for i, token := range rawSQLMode {
		if token == nil {
			return nil, invalid
		}
		sqlMode[i] = *token
	}
	var rawTableEngines []*string
	if json.Unmarshal(fields["tableEngines"], &rawTableEngines) != nil || rawTableEngines == nil || len(rawTableEngines) > 512*256 {
		return nil, invalid
	}
	tableMismatches := make([]bool, len(rawTableEngines))
	for i, te := range rawTableEngines {
		if te == nil {
			return nil, invalid
		}
		tableMismatches[i] = *te != dialects.MysqlIntrospection.RequiredTableEngine
	}
	sqlModeMismatch := false
	for _, req := range dialects.MysqlIntrospection.RequiredSqlMode {
		if !slices.Contains(sqlMode, req) {
			sqlModeMismatch = true
			break
		}
	}
	return introspectDialectResult{
		EngineMismatch:        *engine != dialect,
		SqlModeMismatch:       sqlModeMismatch,
		VersionMismatch:       !versionInLine(*version, dialect),
		TableEngineMismatches: tableMismatches,
	}, nil
}

func postgresDivergences(raw json.RawMessage) (any, *refusal) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]any{"divergences": dialects.PostgresDivergences}, nil
	}
	invalid := &refusal{"mapping", "input-invalid"}
	if trimmed[0] != '{' {
		return nil, invalid
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(trimmed, &fields) != nil || fields == nil {
		return nil, invalid
	}
	if len(fields) == 0 {
		return map[string]any{"divergences": dialects.PostgresDivergences}, nil
	}
	if len(fields) != 2 {
		return nil, invalid
	}
	var source, target *string
	if json.Unmarshal(fields["source"], &source) != nil || source == nil ||
		json.Unmarshal(fields["target"], &target) != nil || target == nil {
		return nil, invalid
	}
	if *source != "postgres" || (*target != "mysql" && *target != "mariadb") {
		return nil, &refusal{"mapping", "divergence-pair-unsupported"}
	}
	return map[string]any{"divergences": dialects.PostgresDivergences}, nil
}
