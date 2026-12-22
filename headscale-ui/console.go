package hscontrol

import (
	"net/http"
	"strings"
)

func (h *Headscale) consoleHandler() http.HandlerFunc {
	assets := http.FileServer(http.FS(consoleAssets))
	return func(w http.ResponseWriter, req *http.Request) {
		headers := w.Header()
		headers.Set("Cache-Control", "no-store")
		headers.Set("Referrer-Policy", "no-referrer")
		headers.Set("X-Content-Type-Options", "nosniff")
		const base = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; "
		policy := base + "script-src 'self'; style-src 'self'; connect-src 'self'"
		switch req.URL.Path {
		case "/console/ssh.html":
			// Only the terminal loads WASM and opens encrypted DERP WebSockets.
			policy = base + "script-src 'self' 'wasm-unsafe-eval'; " +
				"style-src 'self' 'unsafe-inline'; connect-src 'self' wss:"
		case "/console/vendor/client.wasm.gz":
			headers.Set("Content-Type", "application/wasm")
			headers.Set("Content-Encoding", "gzip")
			headers.Set("Cache-Control", "private, max-age=86400")
		default:
			if strings.HasSuffix(req.URL.Path, "/") && req.URL.Path != "/console/" {
				http.NotFound(w, req)
				return
			}
		}
		headers.Set("Content-Security-Policy", policy)
		assets.ServeHTTP(w, req)
	}
}
