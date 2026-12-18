package handlers

// v1.15 (item 15): add-on webhooks, assistant tokens, and the read-only
// MCP endpoint (/api/mcp, JSON-RPC 2.0 over HTTP POST).

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// ---- webhooks (owner settings) ----

func (h *H) ListWebhooks(c *gin.Context) {
	out, err := h.svc(c).ListWebhooks()
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

func (h *H) CreateWebhook(c *gin.Context) {
	var in services.WebhookRequest
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid webhook")
		return
	}
	p := h.principal(c)
	w, err := h.svc(c).CreateWebhook(p.ID, p.Username, in)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, w)
}

func (h *H) UpdateWebhook(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var in services.WebhookRequest
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid webhook")
		return
	}
	p := h.principal(c)
	w, err := h.svc(c).UpdateWebhook(p.ID, p.Username, id, in)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, w)
}

func (h *H) RotateWebhookSecret(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	p := h.principal(c)
	w, err := h.svc(c).RotateWebhookSecret(p.ID, p.Username, id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, w)
}

func (h *H) TestWebhook(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	if err := h.svc(c).TestWebhook(id); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"queued": true})
}

func (h *H) DeleteWebhook(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	p := h.principal(c)
	if err := h.svc(c).DeleteWebhook(p.ID, p.Username, id); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"deleted": true})
}

// ---- assistant tokens (owner settings) ----

func (h *H) ListAPITokens(c *gin.Context) {
	out, err := h.svc(c).ListAPITokens()
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

func (h *H) CreateAPIToken(c *gin.Context) {
	var in struct {
		Name string `json:"name"`
	}
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid token request")
		return
	}
	p := h.principal(c)
	t, err := h.svc(c).CreateAPIToken(p.ID, p.Username, in.Name)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, t)
}

func (h *H) RevokeAPIToken(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	p := h.principal(c)
	if err := h.svc(c).RevokeAPIToken(p.ID, p.Username, id); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"revoked": true})
}

// ---- MCP ----

// MCPTokenName is set by the router's token check.
const MCPTokenName = "mcpTokenName"

var mcpVersions = []string{"2025-06-18", "2025-03-26", "2024-11-05"}

type rpcReq struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

func rpcErr(c *gin.Context, id json.RawMessage, code int, msg string) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": id, "error": gin.H{"code": code, "message": msg}})
}

// MCP answers one JSON-RPC message. Batches are refused (the 2025-06-18
// protocol dropped them); there is no server-to-client stream, so GET
// gets 405 and every answer is plain JSON.
func (h *H) MCP(c *gin.Context) {
	raw, err := io.ReadAll(c.Request.Body)
	if err != nil {
		rpcErr(c, nil, -32700, "could not read the request")
		return
	}
	trimmed := strings.TrimSpace(string(raw))
	if strings.HasPrefix(trimmed, "[") {
		rpcErr(c, nil, -32600, "batches are not supported")
		return
	}
	var req rpcReq
	if err := json.Unmarshal(raw, &req); err != nil || req.JSONRPC != "2.0" || req.Method == "" {
		rpcErr(c, nil, -32600, "not a JSON-RPC 2.0 request")
		return
	}
	// A notification (no id) or a response from the client: accepted, no body.
	if len(req.ID) == 0 || string(req.ID) == "null" {
		c.Status(http.StatusAccepted)
		return
	}
	svc := h.svc(c)
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(req.Params, &p)
		ver := mcpVersions[0]
		for _, v := range mcpVersions {
			if v == p.ProtocolVersion {
				ver = v
			}
		}
		c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": req.ID, "result": gin.H{
			"protocolVersion": ver,
			"capabilities":    gin.H{"tools": gin.H{"listChanged": false}},
			"serverInfo":      gin.H{"name": "ledgerpos", "title": "LedgerPOS", "version": h.Version},
			"instructions": "Read-only tools for one LedgerPOS shop: stock, products and sales. " +
				"Money is in cents of the shop's currency (KES x 100); dates are East Africa time. " +
				"Nothing here can sell, change stock, prices or settings.",
		}})
	case "ping":
		c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": req.ID, "result": gin.H{}})
	case "tools/list":
		c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": req.ID, "result": gin.H{"tools": services.MCPTools()}})
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil || p.Name == "" {
			rpcErr(c, req.ID, -32602, "tools/call needs a tool name")
			return
		}
		known := false
		for _, t := range services.MCPTools() {
			if t.Name == p.Name {
				known = true
			}
		}
		if !known {
			rpcErr(c, req.ID, -32602, "unknown tool "+p.Name)
			return
		}
		who := c.GetString(MCPTokenName)
		args := string(p.Arguments)
		if len(args) > 200 {
			args = args[:200]
		}
		svc.Audit(0, "assistant:"+who, "ASSISTANT_TOOL", "mcp", p.Name, args)
		data, err := svc.CallMCPTool(p.Name, p.Arguments)
		if err != nil {
			c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": req.ID, "result": gin.H{
				"content": []gin.H{{"type": "text", "text": err.Error()}}, "isError": true,
			}})
			return
		}
		text, _ := json.Marshal(data)
		c.JSON(http.StatusOK, gin.H{"jsonrpc": "2.0", "id": req.ID, "result": gin.H{
			"content":           []gin.H{{"type": "text", "text": string(text)}},
			"structuredContent": data,
			"isError":           false,
		}})
	default:
		rpcErr(c, req.ID, -32601, "method not found: "+req.Method)
	}
}
