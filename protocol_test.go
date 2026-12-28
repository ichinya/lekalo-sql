package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// These are independent wire responses from the previous package (02254c91).
// Keep input as RawMessage: some refusal cases exercise invalid Unicode pairs.
type vector struct {
	ID        string
	Operation string
	Input     json.RawMessage
	Result    json.RawMessage
	Refused   bool
}

func loadFixture(t *testing.T, path string, target any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, target); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

func replay(t *testing.T, invoke func(*testing.T, string, []byte) ([]byte, error)) {
	t.Helper()
	var cases []vector
	loadFixture(t, "test/protocol.json", &cases)
	if len(cases) < 233 {
		t.Fatal("incomplete protocol corpus")
	}
	var manifest struct {
		ID, Version string
		Command     []string
	}
	loadFixture(t, "lekalo.package.json", &manifest)
	if manifest.ID != "lekalo-sql" || !reflect.DeepEqual(manifest.Command, []string{manifest.ID}) {
		t.Fatal("unexpected package entry")
	}
	var ddl map[string]any
	loadFixture(t, "test/ddl.golden.json", &ddl)
	// The extraction fixture also labels the engine outside the wire payload.
	delete(ddl, "engine")
	seenDDL := false
	for i, v := range cases {
		t.Run(fmt.Sprintf("%03d/%s/%s", i, v.ID, v.Operation), func(t *testing.T) {
			id := "sha256:" + strings.Repeat("a", 64)
			input, err := json.Marshal(map[string]any{"protocol": protocol, "request_id": id, "operation": v.Operation, "input": v.Input})
			if err != nil {
				t.Fatal(err)
			}
			output, err := invoke(t, v.ID, input)
			if v.Refused {
				if err == nil || len(output) != 0 {
					t.Fatalf("expected refusal without stdout, got %s, %v", output, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var response struct {
				Protocol  string
				RequestID string `json:"request_id"`
				Result    any
			}
			if err = json.Unmarshal(output, &response); err != nil {
				t.Fatal(err)
			}
			if response.Protocol != protocol || response.RequestID != id {
				t.Fatal("wire identity changed")
			}
			var want any
			if err = json.Unmarshal(v.Result, &want); err != nil {
				t.Fatal(err)
			}
			if v.Operation == "describe" {
				desc := want.(map[string]any)
				desc["version"] = manifest.Version
				if desc["id"] != v.ID {
					t.Fatal("unexpected service name")
				}
			}
			if !reflect.DeepEqual(response.Result, want) {
				t.Fatalf("expected %s, got %s", v.Result, output)
			}
			if v.Operation == "storage.ddl" && v.ID == manifest.ID {
				if value, ok := response.Result.(map[string]any)["value"]; ok {
					if !reflect.DeepEqual(value, ddl) {
						t.Fatal("DDL differs from the original extraction golden")
					}
					seenDDL = true
				}
			}
		})
	}
	if !seenDDL {
		t.Fatal("missing DDL golden")
	}
}

func TestProtocol(t *testing.T) {
	replay(t, func(_ *testing.T, name string, input []byte) ([]byte, error) {
		var out bytes.Buffer
		err := serveAs(bytes.NewReader(input), &out, name)
		return out.Bytes(), err
	})
}

// CI runs the same corpus against the actual artifact for each target OS.
func TestProtocolBinary(t *testing.T) {
	source := os.Getenv("LEKALO_SQL_GO_BIN")
	if source == "" {
		t.Skip("set LEKALO_SQL_GO_BIN to test a built executable")
	}
	binary, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	commands := map[string]string{}
	for _, name := range []string{"lekalo-sql", "lekalo-postgres", "lekalo-mysql"} {
		file := filepath.Join(dir, name)
		if strings.HasSuffix(source, ".exe") {
			file += ".exe"
		}
		if err = os.WriteFile(file, binary, 0755); err != nil {
			t.Fatal(err)
		}
		commands[name] = file
	}
	replay(t, func(t *testing.T, name string, input []byte) ([]byte, error) {
		path, ok := commands[name]
		if !ok {
			t.Fatalf("unknown executable %s", name)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, path)
		cmd.Stdin = bytes.NewReader(input)
		out, err := cmd.Output()
		if ctx.Err() != nil {
			t.Fatal(ctx.Err())
		}
		if err != nil {
			if _, ok := err.(*exec.ExitError); !ok {
				t.Fatal(err)
			}
		}
		return out, err
	})
}
