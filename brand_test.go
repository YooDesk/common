package branding

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"
)

func fixture(testCase *testing.T, change func(*Definition)) []byte {
	testCase.Helper()
	definition := Definition{SchemaVersion: 1, ProductID: "sample", DisplayName: "Custom <&> Client", Publisher: "Example", Version: "1.0", Logo: "branding/icon.png"}
	change(&definition)
	data, err := json.Marshal(definition)
	if err != nil {
		testCase.Fatal(err)
	}
	return data
}

func TestConfiguredNameAndIconAreTheOnlyInputs(testCase *testing.T) {
	data := fixture(testCase, func(*Definition) {})
	icon := []byte("custom icon bytes")
	brand, err := Read(fstest.MapFS{"product.json": {Data: data}, "branding/icon.png": {Data: icon}})
	if err != nil {
		testCase.Fatal(err)
	}
	if brand.DisplayName != "Custom <&> Client" || brand.IconType != "image/png" || !bytes.Equal(brand.Icon, icon) {
		testCase.Fatal(brand)
	}
	var output bytes.Buffer
	page := Template("brand").Funcs(map[string]any{"configured": func() string { return brand.DisplayName }})
	parsed, err := page.Parse("<title>{{configured}}</title>")
	if err != nil {
		testCase.Fatal(err)
	}
	if err := parsed.Execute(&output, nil); err != nil {
		testCase.Fatal(err)
	}
	if !strings.Contains(output.String(), "Custom &lt;&amp;&gt; Client") {
		testCase.Fatal(output.String())
	}
}

func TestInvalidOrMissingBrandNeverUsesAStaticFallback(testCase *testing.T) {
	for _, change := range []func(*Definition){
		func(value *Definition) { value.DisplayName = "" },
		func(value *Definition) { value.DisplayName = "bad\nname" },
		func(value *Definition) { value.ProductID = "Bad" },
		func(value *Definition) { value.Logo = "../icon.svg" },
		func(value *Definition) { value.Logo = "branding/icon.txt" },
	} {
		if _, err := FromData(fixture(testCase, change), []byte("icon")); err == nil {
			testCase.Fatal("invalid definition accepted")
		}
	}
	if _, err := Read(fstest.MapFS{}); err == nil {
		testCase.Fatal("missing product definition accepted")
	}
	if _, err := FromData(fixture(testCase, func(*Definition) {}), nil); err == nil {
		testCase.Fatal("missing icon accepted")
	}
}
