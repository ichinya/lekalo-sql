package main

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestServeRejectsInvalidRequests(t *testing.T) {
	validID := "sha256:" + strings.Repeat("a", 64)
	envelope := `{"protocol":"lekalo/runtime/v1","request_id":"` + validID + `","operation":"describe"}`
	cases := map[string]string{
		"invalid UTF-8":     "\xff",
		"wrong protocol":    strings.Replace(envelope, protocol, "lekalo/runtime/v2", 1),
		"wrong request ID":  strings.Replace(envelope, validID, "sha256:123", 1),
		"missing operation": strings.Replace(envelope, `,"operation":"describe"`, "", 1),
		"extra document":    envelope + "{}",
	}
	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			var output bytes.Buffer
			if err := serve(strings.NewReader(input), &output); err == nil || err.Error() != "request-envelope" {
				t.Fatalf("expected envelope refusal, got %v", err)
			}
			if output.Len() != 0 {
				t.Fatalf("refused request produced stdout: %s", &output)
			}
		})
	}
}

func TestServeBoundsInput(t *testing.T) {
	var output bytes.Buffer
	input := strings.NewReader(strings.Repeat(" ", maxRequestSize+1))
	if err := serve(input, &output); err == nil || err.Error() != "request-size" {
		t.Fatalf("expected size refusal, got %v", err)
	}
	if output.Len() != 0 {
		t.Fatalf("oversized request produced stdout: %s", &output)
	}
}

func TestServeRefusesSourceChecks(t *testing.T) {
	input := `{"protocol":"lekalo/runtime/v1","request_id":"sha256:` +
		strings.Repeat("a", 64) + `","operation":"check","input":{"rules":[{}]}}`
	var output bytes.Buffer
	if err := serve(strings.NewReader(input), &output); err == nil || err.Error() != "contract-checks-unsupported" {
		t.Fatalf("expected rules refusal, got %v", err)
	}
	if output.Len() != 0 {
		t.Fatalf("refused check produced stdout: %s", &output)
	}
}

func TestAssignmentCasts(t *testing.T) {
	data, err := os.ReadFile("test/assignment-casts.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Source, Target string
		Allowed        bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		input, err := json.Marshal(map[string]string{"from": c.Source, "to": c.Target})
		if err != nil {
			t.Fatal(err)
		}
		result, refusal := dispatch("storage.assignment-cast", input)
		if refusal != nil || result != c.Allowed {
			t.Errorf("%s -> %s: got %v, refusal %v, want %v", c.Source, c.Target, result, refusal, c.Allowed)
		}
	}
	_, failure := dispatch("storage.assignment-cast", json.RawMessage(`{"from":"text"}`))
	if failure == nil || failure.Detail != "input-invalid" {
		t.Fatalf("invalid input: %v", failure)
	}
}

func TestRenderStatementsAndNormalizeDefault(t *testing.T) {
	input := json.RawMessage(`{"statements":[
		{"op":"create-extension","name":"pgcrypto"},
		{"op":"sequence-owner","name":"seq_task_num","table":"task","column":"num"},
		{"op":"rename-relation","family":"TABLE","from":"old_t","to":"new_t"},
		{"op":"rename-member","table":"task","family":"COLUMN","from":"title","to":"summary"},
		{"op":"create-index","table":"task","unique":true,"columns":["tenant_id","slug"],"where":[{"column":"deleted_at","op":"is-null"}]},
		{"op":"add-foreign-key","table":"session","column":"task_id","targetTable":"task","targetColumn":"id","onDelete":"RESTRICT"},
		{"op":"add-primary-key","table":"session","name":"pk_session","columns":["id"]},
		{"op":"add-check","table":"task","name":"chk_a","predicates":[{"column":"status","op":"ne","value":{"kind":"text","value":"a'b"}}]},
		{"op":"add-enum-check","table":"task","column":"color","members":["red","o'clock"]},
		{"op":"create-policy","table":"session","name":"pol_session_tenant","column":"tenant_id","sessionVariable":"lekalo.tenant_id","castType":"uuid"},
		{"op":"drop-policy","table":"session","name":"pol_session_tenant"},
		{"op":"row-security","table":"task","forward":"FORCE","reverse":"NO FORCE"},
		{"op":"add-column","table":"task","column":"minutes","storageType":"bigint","default":{"kind":"literal","value":{"kind":"integer","value":"0"}},"nullable":false},
		{"op":"drop-column","table":"task","column":"old_col"},
		{"op":"backfill-column","table":"task","column":"active","storageType":"boolean"},
		{"op":"alter-column-type","table":"task","column":"title","storageType":"varchar(256)"},
		{"op":"alter-column-default","table":"task","column":"minutes","default":null},
		{"op":"alter-column-nullable","table":"task","column":"note","nullable":true}
	]}`)
	rawVal, failure := dispatch("storage.render-statements", input)
	if failure != nil {
		t.Fatalf("unexpected refusal: %+v", failure)
	}
	encoded, err := json.Marshal(rawVal)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Statements []struct {
			Forward string  `json:"forward"`
			Inverse *string `json:"inverse"`
		} `json:"statements"`
	}
	if err := json.Unmarshal(encoded, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Statements) != 18 {
		t.Fatalf("got %d statements, want 18", len(parsed.Statements))
	}
	if parsed.Statements[0].Forward != `CREATE EXTENSION IF NOT EXISTS "pgcrypto";` || parsed.Statements[0].Inverse != nil {
		t.Fatalf("unexpected extension statement: %+v", parsed.Statements[0])
	}
	if parsed.Statements[9].Forward != `CREATE POLICY "pol_session_tenant" ON "session" USING ("tenant_id" = current_setting('lekalo.tenant_id')::uuid);` ||
		parsed.Statements[9].Inverse == nil || *parsed.Statements[9].Inverse != `DROP POLICY "pol_session_tenant" ON "session";` {
		t.Fatalf("unexpected policy statement: %+v", parsed.Statements[9])
	}

	_, renderErr := dispatch("storage.render-statements", json.RawMessage(`{"statements":[{"op":"backfill-column","table":"task","column":"id","storageType":"uuid"}]}`))
	if renderErr == nil || renderErr.Kind != "render" || renderErr.Detail != "backfill-literal" {
		t.Fatalf("expected render/backfill-literal refusal, got %+v", renderErr)
	}

	normVal, normErr := dispatch("storage.normalize-default", json.RawMessage(`{"expressions":[" nextval('seq_task_id'::regclass) ","now()"]}`))
	if normErr != nil {
		t.Fatalf("unexpected normalize refusal: %+v", normErr)
	}
	normBytes, err := json.Marshal(normVal)
	if err != nil {
		t.Fatal(err)
	}
	if string(normBytes) != `{"expressions":["nextval('seq_task_id')","now()"]}` {
		t.Fatalf("unexpected normalized output: %s", normBytes)
	}
}

func TestIntrospectDialectAndDivergences(t *testing.T) {
	okReq := json.RawMessage(`{"dialect":"mysql","operation":"storage.introspect-dialect","input":{"engine":"mysql","version":"8.0.36","sqlMode":["ERROR_FOR_DIVISION_BY_ZERO","NO_ENGINE_SUBSTITUTION","NO_ZERO_DATE","NO_ZERO_IN_DATE","STRICT_TRANS_TABLES"],"tableEngines":["innodb","myisam"]}}`)
	val, failure := sqlDispatch(okReq)
	if failure != nil {
		t.Fatalf("unexpected refusal: %+v", failure)
	}
	res, ok := val.(introspectDialectResult)
	if !ok {
		t.Fatalf("unexpected result type: %T", val)
	}
	if res.EngineMismatch || res.SqlModeMismatch || res.VersionMismatch || len(res.TableEngineMismatches) != 2 || res.TableEngineMismatches[0] || !res.TableEngineMismatches[1] {
		t.Fatalf("unexpected introspect result: %+v", res)
	}

	divVal, divErr := sqlDispatch(json.RawMessage(`{"dialect":"postgres","operation":"storage.divergences","input":{}}`))
	if divErr != nil {
		t.Fatalf("unexpected divergences refusal: %+v", divErr)
	}
	divMap, ok := divVal.(map[string]any)
	if !ok {
		t.Fatalf("unexpected divergences type: %T", divVal)
	}
	list, ok := divMap["divergences"].([]namedDivergence)
	if !ok || len(list) != 13 {
		t.Fatalf("expected 13 divergences, got %+v", divMap)
	}

	desc := describe("lekalo-sql")
	if len(desc) != 5 {
		t.Fatalf("describe must have strictly 5 keys, got %d", len(desc))
	}
}

func TestStorageBatch(t *testing.T) {
	req := json.RawMessage(`{"requests":[
		{"operation":"storage.type","input":{"type":{"name":"integer"},"policies":{"json":"jsonb","enum":"check","array":"unsupported"}}},
		{"operation":"storage.type","input":{"type":{"name":"array","element":{"name":"text"}},"policies":{"json":"jsonb","enum":"check","array":"unsupported"}}},
		{"operation":"storage.sequence","input":{"table":"task","column":"id"}},
		{"operation":"storage.assignment-cast","input":{"from":"integer","to":"bigint"}},
		{"operation":"storage.unknown","input":{}}
	]}`)
	val, failure := dispatch("storage.batch", req)
	if failure != nil {
		t.Fatalf("unexpected batch failure: %+v", failure)
	}
	encoded, err := json.Marshal(val)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"results":[{"value":"bigint"},{"error":{"kind":"render","detail":"array-unsupported"}},{"value":"nextval('seq_task_id')"},{"value":true},{"error":{"kind":"mapping","detail":"operation-unsupported"}}]}`
	if string(encoded) != want {
		t.Fatalf("batch mismatch:\ngot:  %s\nwant: %s", encoded, want)
	}
	if _, nestedErr := dispatch("storage.batch", json.RawMessage(`{"requests":[{"operation":"storage.batch","input":{"requests":[]}}]}`)); nestedErr == nil || nestedErr.Detail != "input-invalid" {
		t.Fatalf("expected nested storage.batch refusal, got %+v", nestedErr)
	}
	if _, badIn := dispatch("storage.batch", json.RawMessage(`{"requests":[{"operation":"storage.type","input":null}]}`)); badIn == nil || badIn.Detail != "input-invalid" {
		t.Fatalf("expected null input refusal, got %+v", badIn)
	}
}

func TestNormalizeDefaultsPreservesRegclassInLiterals(t *testing.T) {
	input := json.RawMessage(`{"expressions":[
		"  'hello::regclass'  ",
		"nextval('seq::regclass'::regclass)",
		"nextval('a''b::regclass'::regclass)::regclass",
		"nextval('seq'::regclass_other)",
		"nextval('seq'::regclass) || '::regclass'"
	]}`)
	value, failure := dispatch("storage.normalize-default", input)
	if failure != nil {
		t.Fatal(failure)
	}
	output, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"expressions":["'hello::regclass'","nextval('seq::regclass')","nextval('a''b::regclass')","nextval('seq'::regclass_other)","nextval('seq'::regclass) || '::regclass'"]}`
	if string(output) != want {
		t.Fatalf("unexpected normalized defaults: %s", output)
	}
}
