package protocol

import "embed"

//go:embed *.json vectors-v2 history rustdesk rust
var assets embed.FS

func Bytes(name string) []byte {
	data, err := assets.ReadFile(name)
	if err != nil { panic(err) }
	return data
}

func String(name string) string { return string(Bytes(name)) }
