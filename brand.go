package branding

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"path"
	"strings"
	"unicode"
)

type Definition struct {
	SchemaVersion int            `json:"schema_version"`
	ProductID     string         `json:"product_id"`
	DisplayName   string         `json:"display_name"`
	Publisher     string         `json:"publisher"`
	Version       string         `json:"version"`
	Logo          string         `json:"logo"`
	HostPorts     map[string]int `json:"host_ports"`
}

type Brand struct {
	Definition
	Icon     []byte
	IconType string
}

var current = func() Brand {
	brand, err := loadDefault()
	if err != nil {
		panic(err)
	}
	return brand
}()

func Read(files fs.FS) (Brand, error) {
	data, err := fs.ReadFile(files, "product.json")
	if err != nil {
		return Brand{}, err
	}
	return decode(data, func(name string) ([]byte, error) { return fs.ReadFile(files, name) })
}

func FromData(data, icon []byte) (Brand, error) {
	return decode(data, func(string) ([]byte, error) { return bytes.Clone(icon), nil })
}

func decode(data []byte, readIcon func(string) ([]byte, error)) (Brand, error) {
	var definition Definition
	if len(data) > 65536 {
		return Brand{}, fmt.Errorf("product definition exceeds 64 KiB")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&definition); err != nil {
		return Brand{}, err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return Brand{}, fmt.Errorf("trailing product definition data")
	}
	validID := definition.ProductID != "" && len(definition.ProductID) <= 32
	for index, character := range definition.ProductID {
		validID = validID && (character >= 'a' && character <= 'z' || index > 0 && (character >= '0' && character <= '9' || character == '-'))
	}
	if definition.SchemaVersion != 1 || !validID || strings.TrimSpace(definition.DisplayName) == "" ||
		len([]rune(definition.DisplayName)) > 80 || strings.IndexFunc(definition.DisplayName, unicode.IsControl) >= 0 ||
		strings.TrimSpace(definition.Publisher) == "" || strings.TrimSpace(definition.Version) == "" ||
		!fs.ValidPath(definition.Logo) || strings.Contains(definition.Logo, "\\") {
		return Brand{}, fmt.Errorf("invalid product definition")
	}
	iconType := map[string]string{".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}[path.Ext(definition.Logo)]
	if iconType == "" {
		return Brand{}, fmt.Errorf("unsupported product icon type")
	}
	icon, err := readIcon(definition.Logo)
	if err != nil {
		return Brand{}, err
	}
	if len(icon) == 0 || len(icon) > 1<<20 {
		return Brand{}, fmt.Errorf("invalid product icon size")
	}
	return Brand{Definition: definition, Icon: icon, IconType: iconType}, nil
}

func Name() string           { return current.DisplayName }
func ID() string             { return current.ProductID }
func Icon() ([]byte, string) { return bytes.Clone(current.Icon), current.IconType }

func Template(name string) *template.Template {
	return template.New(name).Funcs(template.FuncMap{"productName": Name, "productID": ID,
		"productIcon": func(home string) string {
			prefix := strings.SplitN(strings.TrimPrefix(home, "/"), "/", 2)[0]
			if prefix == "" { prefix = ID() }
			return "/" + prefix + "/account/product-icon.svg"
		},
	})
}
