package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"slices"
	"sort"
)

//go:embed src/dialects.json
var dialectDocument []byte

// Both launchers use one operation matrix and one list of PostgreSQL aliases.
var dialects struct {
	Operations          map[string][]string      `json:"operations"`
	PostgresTypes       map[string][]string      `json:"postgresTypes"`
	MysqlIntrospection  mysqlIntrospectionConfig `json:"mysqlIntrospection"`
	PostgresDivergences []namedDivergence        `json:"postgresDivergences"`
}
var postgresNames = make(map[string]string)

func init() {
	if err := json.Unmarshal(dialectDocument, &dialects); err != nil {
		panic(err)
	}
	for name, aliases := range dialects.PostgresTypes {
		postgresNames[name] = name
		for _, alias := range aliases {
			postgresNames[alias] = name
		}
	}
}

func allOperations() []string {
	ops := make([]string, 0, 16)
	for _, dialect := range []string{"postgres", "mysql", "mariadb", "sqlite"} {
		for _, op := range dialects.Operations[dialect] {
			if !slices.Contains(ops, op) {
				ops = append(ops, op)
			}
		}
	}
	return ops
}

func describe(id string) map[string]any {
	capabilities := []string{"storage.postgres", "storage.mysql", "storage.mariadb", "storage.sqlite"}
	for dialect, operations := range dialects.Operations {
		for _, op := range operations {
			capabilities = append(capabilities, "sql/v1/"+dialect+"/"+op)
		}
	}
	sort.Strings(capabilities)
	ops := append([]string{"check", "describe", "sql.dispatch"}, allOperations()...)
	return map[string]any{"id": id, "version": "0.2.0", "operations": ops, "capabilities": capabilities, "rules_api": []string{rulesAPI}}
}

func sqlDispatch(raw json.RawMessage) (any, *refusal) {
	invalid := &refusal{"mapping", "input-invalid"}
	var req map[string]json.RawMessage
	if json.Unmarshal(raw, &req) != nil || len(req) != 3 {
		return nil, invalid
	}
	var dialect, operation string
	if json.Unmarshal(req["dialect"], &dialect) != nil || dialect == "" ||
		json.Unmarshal(req["operation"], &operation) != nil || operation == "" {
		return nil, invalid
	}
	input := bytes.TrimSpace(req["input"])
	if len(input) == 0 || input[0] != '{' {
		return nil, invalid
	}
	if !slices.Contains(dialects.Operations[dialect], operation) {
		return nil, &refusal{"mapping", "operation-unsupported"}
	}
	switch operation {
	case "storage.compare-types":
		var fields map[string]json.RawMessage
		if json.Unmarshal(input, &fields) != nil || len(fields) != 1 {
			return nil, invalid
		}
		values, err := compareCatalog(dialect, fields["types"], false)
		if err != nil {
			return nil, &refusal{"mapping", err.Error()}
		}
		return values, nil
	case "storage.introspect-dialect":
		return introspectDialect(dialect, input, false)
	case "storage.divergences":
		return postgresDivergences(input)
	}
	return dispatch(operation, input)
}

// v0.4.0 catalog services returned the equality vector directly.
func legacyCompare(raw json.RawMessage) (any, error) {
	var fields map[string]json.RawMessage
	var engine string
	if json.Unmarshal(raw, &fields) != nil || json.Unmarshal(fields["engine"], &engine) != nil || (engine != "mysql" && engine != "mariadb") {
		return nil, errors.New("input-invalid")
	}
	return compareCatalog(engine, fields["types"], true)
}
