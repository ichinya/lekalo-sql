// lekalo-sql exchanges one request and one response over stdin/stdout.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	protocol       = "lekalo/runtime/v1"
	rulesAPI       = "lekalo/contract-rules/v1"
	maxRequestSize = 8 * 1024 * 1024
)

var requestIDPattern = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

type response struct {
	Protocol  string `json:"protocol"`
	RequestID string `json:"request_id"`
	Result    any    `json:"result"`
}

func main() {
	if err := serve(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func serve(input io.Reader, output io.Writer) error {
	return serveAs(input, output, executableID(os.Args[0]))
}

func executableID(exe string) string {
	name := strings.TrimSuffix(filepath.Base(exe), ".exe")
	for _, legacy := range []string{"lekalo-postgres", "lekalo-mysql"} {
		if name == legacy || strings.HasPrefix(name, legacy+"-") {
			return legacy
		}
	}
	return "lekalo-sql"
}

func serveAs(input io.Reader, output io.Writer, idName string) error {
	raw, err := io.ReadAll(io.LimitReader(input, maxRequestSize+1))
	if err != nil {
		return errors.New("request-read")
	}
	if len(raw) > maxRequestSize {
		return errors.New("request-size")
	}

	var fields map[string]json.RawMessage
	var wire, id string
	var operation *string
	if !utf8.Valid(raw) || json.Unmarshal(raw, &fields) != nil ||
		json.Unmarshal(fields["protocol"], &wire) != nil || wire != protocol ||
		json.Unmarshal(fields["request_id"], &id) != nil || !requestIDPattern.MatchString(id) ||
		json.Unmarshal(fields["operation"], &operation) != nil || operation == nil {
		return errors.New("request-envelope")
	}

	result, err := handle(idName, *operation, fields["input"])
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(output)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(response{Protocol: wire, RequestID: id, Result: result})
}

func handle(id, operation string, input json.RawMessage) (any, error) {
	switch operation {
	case "describe":
		return describe(id), nil
	case "sql.dispatch":
		value, refused := sqlDispatch(input)
		return sqlResult(value, refused), nil
	case "storage.compare-types":
		return legacyCompare(input)
	case "storage.introspect-dialect":
		value, refused := introspectDialect("", input, true)
		return sqlResult(value, refused), nil
	case "storage.divergences":
		value, refused := postgresDivergences(input)
		return sqlResult(value, refused), nil
	case "check":
		var check struct {
			Rules []json.RawMessage `json:"rules"`
		}
		if len(input) != 0 && (json.Unmarshal(input, &check) != nil || len(check.Rules) != 0) {
			return nil, errors.New("contract-checks-unsupported")
		}
		return map[string]any{"state": "complete", "facts": map[string]any{}}, nil
	default:
		if id == "lekalo-mysql" && !slices.Contains(allOperations(), operation) {
			return nil, errors.New("operation-unsupported")
		}
		value, refusal := dispatch(operation, input)
		return sqlResult(value, refusal), nil
	}
}

func sqlResult(value any, refused *refusal) map[string]any {
	if refused != nil {
		return map[string]any{"error": refused}
	}
	return map[string]any{"value": value}
}
