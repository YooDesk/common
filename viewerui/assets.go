package viewerui

import _ "embed"

//go:embed transport.js
var Transport []byte

//go:embed resource-worker.js
var ResourceWorker []byte

//go:embed bookmark.css
var BookmarkCSS string
