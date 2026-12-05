package branding

import "embed"

//go:embed product.json branding
var assets embed.FS

func loadDefault() (Brand, error) {
	return Read(assets)
}
