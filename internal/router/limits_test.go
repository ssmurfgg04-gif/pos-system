package router

import (
	"bytes"
	"io"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// M3: JSON routes cap bodies at 1 MB; upload routes get their own, larger
// caps sized for the 2 MB image / 5 MB attachment limits.
func TestRequestBodyLimits(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(requestLimits())
	read := func(c *gin.Context) {
		if _, err := io.ReadAll(c.Request.Body); err != nil {
			c.Status(413)
			return
		}
		c.Status(200)
	}
	r.POST("/api/v1/orders/checkout", read)
	r.POST("/api/v1/products/:id/image", read)
	r.POST("/api/v1/design/:id/files", read)
	for _, tc := range []struct {
		path string
		size int
		want int
	}{
		{"/api/v1/orders/checkout", 900 << 10, 200},
		{"/api/v1/orders/checkout", 2 << 20, 413},
		{"/api/v1/products/7/image", 3 << 20, 200},
		{"/api/v1/products/7/image", 5 << 20, 413},
		{"/api/v1/design/7/files", 6 << 20, 200},
		{"/api/v1/design/7/files", 9 << 20, 413},
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("POST", tc.path, bytes.NewReader(make([]byte, tc.size))))
		if w.Code != tc.want {
			t.Errorf("%s %d bytes: got %d want %d", tc.path, tc.size, w.Code, tc.want)
		}
	}
}

// M4: X-Forwarded-For from an untrusted peer must not change ClientIP —
// rotating it used to hand out fresh per-IP rate-limit buckets.
func TestClientIPIgnoresForwardedForByDefault(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("TRUSTED_PROXIES", "")
	r := gin.New()
	if err := r.SetTrustedProxies(trustedProxies()); err != nil {
		t.Fatal(err)
	}
	var got string
	r.GET("/ip", func(c *gin.Context) { got = c.ClientIP() })
	req := httptest.NewRequest("GET", "/ip", nil)
	req.RemoteAddr = "192.168.1.50:5555"
	req.Header.Set("X-Forwarded-For", "10.9.9.9")
	r.ServeHTTP(httptest.NewRecorder(), req)
	if got != "192.168.1.50" {
		t.Fatalf("ClientIP = %q, spoofed via X-Forwarded-For", got)
	}

	// An operator-listed reverse proxy is honoured.
	t.Setenv("TRUSTED_PROXIES", " 192.168.1.50 , ")
	r2 := gin.New()
	if err := r2.SetTrustedProxies(trustedProxies()); err != nil {
		t.Fatal(err)
	}
	r2.GET("/ip", func(c *gin.Context) { got = c.ClientIP() })
	r2.ServeHTTP(httptest.NewRecorder(), req)
	if got != "10.9.9.9" {
		t.Fatalf("trusted proxy: ClientIP = %q", got)
	}
}
