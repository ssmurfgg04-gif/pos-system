package handlers

import (
	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// v1.15 packs and pieces.

// ListAllProductUnits gives the till every pack on sale (scanner + prices).
func (h *H) ListAllProductUnits(c *gin.Context) {
	units, err := h.svc(c).ListProductUnits(0)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, units)
}

func (h *H) ListProductUnits(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	units, err := h.svc(c).ListProductUnits(id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, units)
}

func (h *H) CreateProductUnit(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var in services.ProductUnitInput
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid pack")
		return
	}
	u, err := h.svc(c).CreateProductUnit(id, in, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, u)
}

func (h *H) UpdateProductUnit(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var in services.ProductUnitInput
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid pack")
		return
	}
	u, err := h.svc(c).UpdateProductUnit(id, in, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, u)
}

func (h *H) DeleteProductUnit(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	if err := h.svc(c).DeleteProductUnit(id, h.principal(c)); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"ok": true})
}

// ---- v1.15 shop scales ----

// ScaleConfig tells the till how to read scale labels and whether a
// scale is wired to it.
func (h *H) ScaleConfig(c *gin.Context) {
	h.ok(c, h.svc(c).ScaleConfig())
}

// ScaleLabel reads one scanned scale label against the catalogue.
func (h *H) ScaleLabel(c *gin.Context) {
	r, err := h.svc(c).ReadScaleLabel(c.Query("code"))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, r)
}

// ReadScale weighs on the scale wired to this till.
func (h *H) ReadScale(c *gin.Context) {
	r, err := h.svc(c).ReadScale()
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	h.ok(c, r)
}
