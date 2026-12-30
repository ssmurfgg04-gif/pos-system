package router

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// TestCameraAllowedForTheTillOnly — v1.15 camera barcode scanning: the
// till's own pages may open the camera; framed-in sites may not, and the
// microphone and location stay off.
func TestCameraAllowedForTheTillOnly(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(secureHeaders())
	r.GET("/x", func(c *gin.Context) { c.String(200, "ok") })
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/x", nil))
	pp := w.Header().Get("Permissions-Policy")
	for _, want := range []string{"camera=(self)", "microphone=()", "geolocation=()"} {
		if !strings.Contains(pp, want) {
			t.Fatalf("Permissions-Policy %q lacks %q", pp, want)
		}
	}
	if strings.Contains(pp, "camera=*") {
		t.Fatalf("camera must not be open to other origins: %q", pp)
	}
}

// TestOnlyTheInvoiceReaderMayCompileCode — v1.19: the free invoice reader is
// WebAssembly. Its own worker file may run it; no page of the app may.
func TestOnlyTheInvoiceReaderMayCompileCode(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(secureHeaders())
	r.NoRoute(func(c *gin.Context) { c.String(200, "ok") })
	for path, want := range map[string]bool{"/ocr/worker.min.js": true, "/": false, "/suppliers": false, "/ocr/core.js": false, "/api/v1/products": false} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		csp := w.Header().Get("Content-Security-Policy")
		if strings.Contains(csp, "'wasm-unsafe-eval'") != want || strings.Contains(csp, "'unsafe-eval'") || !strings.Contains(csp, "script-src 'self'") {
			t.Errorf("%s: %q", path, csp)
		}
	}
}
