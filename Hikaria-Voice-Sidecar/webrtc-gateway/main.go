package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pion/webrtc/v4"
)

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envUint16(key string, fallback uint16) uint16 {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 || n > 65535 {
		return fallback
	}
	return uint16(n)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	body, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func isAuthorized(r *http.Request, secret string) bool {
	if secret == "" {
		return false
	}
	provided := r.Header.Get("X-Voice-Secret")
	if len(provided) != len(secret) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(secret)) == 1
}

func main() {
	port := envOrDefault("WEBRTC_GATEWAY_PORT", "7892")
	controlPort := envOrDefault("CONTROL_PORT", "7890")
	secret := os.Getenv("VOICE_SIDECAR_SECRET")
	if secret == "" {
		log.Println("[webrtc] WARNING: VOICE_SIDECAR_SECRET is empty; all requests will be rejected with 401")
	}

	iceServers, err := ParseICEServers(os.Getenv("WEBRTC_ICE_SERVERS"))
	if err != nil {
		log.Fatalf("[webrtc] invalid WEBRTC_ICE_SERVERS: %v", err)
	}

	cfg := GatewayConfig{
		ListenAddr:      "127.0.0.1:" + port,
		Secret:          secret,
		ControlBaseURL:  "http://127.0.0.1:" + controlPort,
		UDPMin:          envUint16("WEBRTC_UDP_MIN", 40000),
		UDPMax:          envUint16("WEBRTC_UDP_MAX", 40050),
		UDPMuxPort:      envUint16("WEBRTC_UDP_MUX_PORT", 40000),
		TCPMuxPort:      envUint16("WEBRTC_TCP_MUX_PORT", 40000),
		NAT1To1IPs:      ParseNAT1To1IPs(os.Getenv("WEBRTC_NAT_1TO1_IPS")),
		ICEServers:      iceServers,
		IncludeLoopback: false,
		MonitorSource:   envOrDefault("PULSE_MONITOR_SOURCE", "qq_out.monitor"),
		PlaybackSink:    envOrDefault("PULSE_PLAYBACK_SINK", "qq_in"),
	}

	manager := NewSessionManager(cfg)
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		if !isAuthorized(r, secret) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		writeJSON(w, http.StatusOK, manager.Stats())
	})

	mux.HandleFunc("/ice-servers", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		if !isAuthorized(r, secret) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "iceServers": manager.ICEServers()})
	})

	mux.HandleFunc("/session/offer", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		if !isAuthorized(r, secret) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		var req struct {
			CallID string `json:"callId"`
			SDP    string `json:"sdp"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_json"})
			return
		}
		answerSDP, err := manager.HandleOffer(req.CallID, req.SDP)
		if err != nil {
			log.Printf("[webrtc] HandleOffer error callId=%s: %v", req.CallID, err)
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"callId": req.CallID,
			"type":   "answer",
			"sdp":    answerSDP,
		})
	})

	mux.HandleFunc("/session/ice", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		if !isAuthorized(r, secret) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		var req struct {
			CallID    string                  `json:"callId"`
			Candidate webrtc.ICECandidateInit `json:"candidate"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_json"})
			return
		}
		if err := manager.AddICECandidate(req.CallID, req.Candidate); err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	mux.HandleFunc("/session/close", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
			return
		}
		if !isAuthorized(r, secret) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		var req struct {
			CallID string `json:"callId"`
		}
		if r.Body != nil {
			_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req)
		}
		closed := manager.CloseSession(req.CallID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "closed": closed})
	})

	server := &http.Server{
		Addr:    cfg.ListenAddr,
		Handler: mux,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		log.Println("[webrtc] shutting down...")
		manager.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()

	log.Printf("[webrtc] listening on http://%s (udp=%d-%d, udpMuxPort=%d, tcpMuxPort=%d, nat1to1=%v, iceServers=%d)",
		cfg.ListenAddr, cfg.UDPMin, cfg.UDPMax, cfg.UDPMuxPort, cfg.TCPMuxPort, cfg.NAT1To1IPs, len(cfg.ICEServers))
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[webrtc] server error: %v", err)
	}
}
