package protocol

import (
	"encoding/json"
	"errors"
	"io/fs"
	"strings"
	"testing"
)

func TestRuntimeSchemaIDsAreBrandNeutral(testCase *testing.T) {
	names, err := fs.Glob(assets, "*.schema.json")
	if err != nil || len(names) == 0 {
		testCase.Fatalf("runtime schemas unavailable: %v", err)
	}
	for _, name := range names {
		var schema struct {
			ID *string `json:"$id"`
		}
		if err := json.Unmarshal(Bytes(name), &schema); err != nil {
			testCase.Errorf("%s: invalid embedded schema: %v", name, err)
			continue
		}
		if schema.ID != nil && !strings.HasPrefix(*schema.ID, "urn:raccess:") {
			testCase.Errorf("%s: expected a brand-neutral protocol ID, got %q", name, *schema.ID)
		}
	}
}

func TestRuntimeAssetsExcludeHistoricalDocuments(testCase *testing.T) {
	files := Files{
		"runtime": "node-control-v1.schema.json",
		"history": "history/v1/docs/design/05-protocol.md",
		"old-api": "webservice.openapi.json",
	}
	if data, err := files.ReadFile("runtime"); err != nil || len(data) == 0 {
		testCase.Fatalf("runtime schema unavailable: %v", err)
	}
	for _, name := range []string{"history", "old-api"} {
		if _, err := files.ReadFile(name); !errors.Is(err, fs.ErrNotExist) {
			testCase.Errorf("%s: expected archived document to be excluded, got %v", name, err)
		}
	}
}
