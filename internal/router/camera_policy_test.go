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
