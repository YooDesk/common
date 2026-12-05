package protocol

import (
	"embed"
	"io/fs"
)

//go:embed *.json vectors-v2 history rustdesk rust drafts
var assets embed.FS

func Bytes(name string) []byte {
	data, err := assets.ReadFile(name)
	if err != nil {
		panic(err)
	}
	return data
}

func String(name string) string { return string(Bytes(name)) }

type Files map[string]string

func (files Files) ReadFile(name string) ([]byte, error) {
	canonical, exists := files[name]
	if !exists {
		return nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrNotExist}
	}
	return assets.ReadFile(canonical)
}
