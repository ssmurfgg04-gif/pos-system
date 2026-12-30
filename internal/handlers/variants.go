package handlers

import (
	"strings"

	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// v1.19 sizes and colours (products.manage).

// CreateVariantProduct makes a new product in several sizes and colours.
func (h *H) CreateVariantProduct(c *gin.Context) {
	var body struct {
		productBody
		Variants []services.VariantInput `json:"variants"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	_, track := defaultStock(body.productBody)
	unit, _ := normalizedUnit(body.productBody)
	tax, cls, err := etimsFieldsOf(body.productBody)
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	res, err := h.svc(c).CreateVariantProduct(services.VariantBase{
		Name: body.Name, CategoryID: h.ensureProductCategory(c, body.CategoryID),
		PriceCents: body.PriceCents, CostCents: body.CostCents, WholesalePriceCents: body.WholesalePriceCents,
		LowStockUnits: lowStockUnits(body.productBody), TrackStock: track == 1,
		TrackBatches: body.TrackBatches != nil && *body.TrackBatches,
		Unit:         unit, EtimsTaxType: tax, EtimsClsCd: cls,
	}, body.Variants, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.created(c, res)
}

// AddVariants adds sizes and colours to a product that exists.
func (h *H) AddVariants(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body struct {
		OwnSize   string                  `json:"ownSize"`
		OwnColour string                  `json:"ownColour"`
		Variants  []services.VariantInput `json:"variants"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid sizes and colours")
		return
	}
	res, err := h.svc(c).AddVariants(id, body.OwnSize, body.OwnColour, body.Variants, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.created(c, res)
}

func etimsFieldsOf(body productBody) (tax, cls string, err error) {
	if body.EtimsTaxType != nil {
		if tax, err = cleanEtimsTax(*body.EtimsTaxType); err != nil {
			return
		}
	}
	if body.EtimsClsCd != nil {
		cls, err = cleanEtimsClass(strings.TrimSpace(*body.EtimsClsCd))
	}
	return
}
