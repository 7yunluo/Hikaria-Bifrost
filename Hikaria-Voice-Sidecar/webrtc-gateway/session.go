package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const opusPayloadType webrtc.PayloadType = 111

var defaultICEServers = []webrtc.ICEServer{
	{URLs: []string{"stun:stun.miwifi.com:3478", "stun:stun.qq.com:3478"}},
}

type ExternalEndpoint struct {
	Proto string
	IP    string
	Port  uint16
}

type GatewayConfig struct {
	ListenAddr       string
	Secret           string
	ControlBaseURL   string
	UDPMin           uint16
	UDPMax           uint16
	UDPMuxPort       uint16
	TCPMuxPort       uint16
	NAT1To1IPs       []string
	ICEServers       []webrtc.ICEServer
	IncludeLoopback  bool
	MonitorSource    string
	PlaybackSink     string
	AudioBridgeMaker func() AudioBridge
}

type GatewayStats struct {
	OK          bool   `json:"ok"`
	HasSession  bool   `json:"hasSession"`
	CallID      string `json:"callId,omitempty"`
	ICEState    string `json:"iceState"`
	ConnState   string `json:"connState"`
	TxPackets   uint64 `json:"txPackets"`
	RxPackets   uint64 `json:"rxPackets"`
	RxLost      uint64 `json:"rxLost"`
	UplinkDrops uint64 `json:"uplinkDrops"`
	ParecAlive  bool   `json:"parecAlive"`
	PacatAlive  bool   `json:"pacatAlive"`
	BurstSkips  uint64 `json:"burstSkips"`
}

func ParseICEServers(raw string) ([]webrtc.ICEServer, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		out := make([]webrtc.ICEServer, len(defaultICEServers))
		copy(out, defaultICEServers)
		return out, nil
	}
	var parsed []webrtc.ICEServer
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return nil, fmt.Errorf("parse WEBRTC_ICE_SERVERS: %w", err)
	}
	if len(parsed) == 0 {
		out := make([]webrtc.ICEServer, len(defaultICEServers))
		copy(out, defaultICEServers)
		return out, nil
	}
	return parsed, nil
}

func ParseNAT1To1IPs(raw string) []string {
	parts := strings.Split(raw, ",")
	var out []string
	for _, part := range parts {
		ip := strings.TrimSpace(part)
		if ip != "" {
			out = append(out, ip)
		}
	}
	return out
}

func ParseExternalEndpoints(entries []string) (primaryIP string, extras []ExternalEndpoint) {
	for _, raw := range entries {
		entry := strings.TrimSpace(raw)
		if entry == "" {
			continue
		}
		var proto string
		lower := strings.ToLower(entry)
		if strings.HasPrefix(lower, "udp:") {
			proto = "udp"
			entry = strings.TrimSpace(entry[4:])
		} else if strings.HasPrefix(lower, "tcp:") {
			proto = "tcp"
			entry = strings.TrimSpace(entry[4:])
		}
		var ip string
		var port uint16
		if host, portStr, err := net.SplitHostPort(entry); err == nil {
			ip = strings.TrimSpace(host)
			if p, pErr := strconv.Atoi(strings.TrimSpace(portStr)); pErr == nil && p > 0 && p <= 65535 {
				port = uint16(p)
			}
		} else {
			ip = entry
		}
		if ip == "" {
			continue
		}
		if primaryIP == "" && proto == "" {
			primaryIP = ip
			continue
		}
		extras = append(extras, ExternalEndpoint{Proto: proto, IP: ip, Port: port})
	}
	return primaryIP, extras
}

func cloneCandidateForEndpoint(cand webrtc.ICECandidateInit, fromIP string, ep ExternalEndpoint, idx int) (webrtc.ICECandidateInit, bool) {
	if fromIP == "" || ep.IP == "" {
		return webrtc.ICECandidateInit{}, false
	}
	fields := strings.Fields(cand.Candidate)
	if len(fields) < 8 || fields[4] != fromIP {
		return webrtc.ICECandidateInit{}, false
	}
	if ep.Proto != "" && !strings.EqualFold(fields[2], ep.Proto) {
		return webrtc.ICECandidateInit{}, false
	}
	fields[0] = fmt.Sprintf("%sext%d", fields[0], idx)
	if prio, err := strconv.ParseUint(fields[3], 10, 32); err == nil {
		penalty := uint64(100 * (idx + 1))
		if prio > penalty+1000 {
			fields[3] = strconv.FormatUint(prio-penalty, 10)
		}
	}
	fields[4] = ep.IP
	if ep.Port > 0 {
		fields[5] = strconv.Itoa(int(ep.Port))
	}
	out := cand
	out.Candidate = strings.Join(fields, " ")
	return out, true
}

func injectClonedSDPCandidates(sdp, fromIP string, extras []ExternalEndpoint) string {
	if fromIP == "" || len(extras) == 0 || sdp == "" {
		return sdp
	}
	sep := "\r\n"
	if !strings.Contains(sdp, "\r\n") {
		sep = "\n"
	}
	lines := strings.Split(sdp, sep)
	out := make([]string, 0, len(lines)+len(extras)*2)
	for _, line := range lines {
		out = append(out, line)
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		candText := strings.TrimPrefix(line, "a=")
		for idx, ep := range extras {
			if cloned, ok := cloneCandidateForEndpoint(webrtc.ICECandidateInit{Candidate: candText}, fromIP, ep, idx); ok {
				out = append(out, "a="+cloned.Candidate)
			}
		}
	}
	return strings.Join(out, sep)
}

type activeSession struct {
	callID     string
	pc         *webrtc.PeerConnection
	localTrack *webrtc.TrackLocalStaticSample
	bridge     AudioBridge
	enc        *OpusEncoder
	dec        *OpusDecoder
	closed     atomic.Bool
	closeOnce  sync.Once

	iceState  atomic.Value
	connState atomic.Value
	txPackets atomic.Uint64
	rxPackets atomic.Uint64
	rxLost    atomic.Uint64
	encMu     sync.Mutex
	decMu     sync.Mutex
}

func (s *activeSession) setICEState(v string) {
	s.iceState.Store(v)
}

func (s *activeSession) getICEState() string {
	if v := s.iceState.Load(); v != nil {
		return v.(string)
	}
	return "new"
}

func (s *activeSession) setConnState(v string) {
	s.connState.Store(v)
}

func (s *activeSession) getConnState() string {
	if v := s.connState.Load(); v != nil {
		return v.(string)
	}
	return "new"
}

func (s *activeSession) close() {
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		if s.bridge != nil {
			_ = s.bridge.Close()
		}
		if s.pc != nil {
			_ = s.pc.Close()
		}
		if s.enc != nil {
			s.enc.Close()
		}
		if s.dec != nil {
			s.dec.Close()
		}
	})
}

type SessionManager struct {
	cfg            GatewayConfig
	httpClient     *http.Client
	primaryIP      string
	extraEndpoints []ExternalEndpoint
	udpConn        *net.UDPConn
	udpMux         ice.UDPMux
	tcpListener    *net.TCPListener
	tcpMux         ice.TCPMux
	closeOnce      sync.Once
	mu             sync.Mutex
	current        *activeSession
}

func NewSessionManager(cfg GatewayConfig) *SessionManager {
	if cfg.AudioBridgeMaker == nil {
		pulseCfg := DefaultPulseBridgeConfig(cfg.MonitorSource, cfg.PlaybackSink)
		cfg.AudioBridgeMaker = func() AudioBridge {
			return NewPulseBridge(pulseCfg)
		}
	}
	if len(cfg.ICEServers) == 0 {
		cfg.ICEServers = append([]webrtc.ICEServer(nil), defaultICEServers...)
	}
	primaryIP, extras := ParseExternalEndpoints(cfg.NAT1To1IPs)
	m := &SessionManager{
		cfg:            cfg,
		primaryIP:      primaryIP,
		extraEndpoints: extras,
		httpClient: &http.Client{
			Timeout: 3 * time.Second,
		},
	}
	lf := logging.NewDefaultLoggerFactory()
	if cfg.UDPMuxPort > 0 {
		udpConn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: int(cfg.UDPMuxPort)})
		if err != nil {
			log.Printf("[webrtc] WARNING: failed to bind UDP mux port %d: %v (falling back to port range)", cfg.UDPMuxPort, err)
		} else {
			m.udpConn = udpConn
			m.udpMux = webrtc.NewICEUDPMux(lf.NewLogger("udp-mux"), udpConn)
		}
	}
	if cfg.TCPMuxPort > 0 {
		tcpListener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4zero, Port: int(cfg.TCPMuxPort)})
		if err != nil {
			log.Printf("[webrtc] WARNING: failed to bind TCP mux port %d: %v (ICE-TCP disabled)", cfg.TCPMuxPort, err)
		} else {
			m.tcpListener = tcpListener
			m.tcpMux = webrtc.NewICETCPMux(lf.NewLogger("tcp-mux"), tcpListener, 8)
		}
	}
	return m
}

func (m *SessionManager) Close() {
	m.closeOnce.Do(func() {
		m.CloseSession("")
		if m.udpMux != nil {
			_ = m.udpMux.Close()
		}
		if m.udpConn != nil {
			_ = m.udpConn.Close()
		}
		if m.tcpMux != nil {
			_ = m.tcpMux.Close()
		}
		if m.tcpListener != nil {
			_ = m.tcpListener.Close()
		}
	})
}

func (m *SessionManager) ICEServers() []webrtc.ICEServer {
	out := make([]webrtc.ICEServer, len(m.cfg.ICEServers))
	copy(out, m.cfg.ICEServers)
	return out
}

func (m *SessionManager) buildAPI() (*webrtc.API, error) {
	mediaEngine := &webrtc.MediaEngine{}
	if err := mediaEngine.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   SampleRate,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0",
		},
		PayloadType: opusPayloadType,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, fmt.Errorf("register opus codec: %w", err)
	}

	interceptorRegistry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(mediaEngine, interceptorRegistry); err != nil {
		return nil, fmt.Errorf("register default interceptors: %w", err)
	}

	se := webrtc.SettingEngine{}
	if m.udpMux != nil {
		se.SetICEUDPMux(m.udpMux)
	} else if m.cfg.UDPMin > 0 && m.cfg.UDPMax >= m.cfg.UDPMin {
		if err := se.SetEphemeralUDPPortRange(m.cfg.UDPMin, m.cfg.UDPMax); err != nil {
			return nil, fmt.Errorf("set udp port range: %w", err)
		}
	}
	if m.tcpMux != nil {
		se.SetICETCPMux(m.tcpMux)
		se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeTCP4})
	}
	if m.primaryIP != "" {
		se.SetNAT1To1IPs([]string{m.primaryIP}, webrtc.ICECandidateTypeHost)
	}
	se.SetIncludeLoopbackCandidate(m.cfg.IncludeLoopback)

	return webrtc.NewAPI(
		webrtc.WithMediaEngine(mediaEngine),
		webrtc.WithInterceptorRegistry(interceptorRegistry),
		webrtc.WithSettingEngine(se),
	), nil
}

func (m *SessionManager) HandleOffer(callID, offerSDP string) (string, error) {
	if callID == "" {
		return "", fmt.Errorf("missing callId")
	}
	if strings.TrimSpace(offerSDP) == "" {
		return "", fmt.Errorf("missing offer sdp")
	}

	// Ensure single active call session.
	m.CloseSession("")

	api, err := m.buildAPI()
	if err != nil {
		return "", err
	}

	enc, err := NewOpusEncoder()
	if err != nil {
		return "", err
	}
	dec, err := NewOpusDecoder()
	if err != nil {
		enc.Close()
		return "", err
	}

	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: m.ICEServers(),
	})
	if err != nil {
		enc.Close()
		dec.Close()
		return "", fmt.Errorf("new peer connection: %w", err)
	}

	localTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   SampleRate,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0",
		},
		"qq-audio",
		"hikaria-voice",
	)
	if err != nil {
		_ = pc.Close()
		enc.Close()
		dec.Close()
		return "", fmt.Errorf("new local track: %w", err)
	}
	if _, err := pc.AddTrack(localTrack); err != nil {
		_ = pc.Close()
		enc.Close()
		dec.Close()
		return "", fmt.Errorf("add local track: %w", err)
	}

	bridge := m.cfg.AudioBridgeMaker()
	sess := &activeSession{
		callID:     callID,
		pc:         pc,
		localTrack: localTrack,
		bridge:     bridge,
		enc:        enc,
		dec:        dec,
	}
	sess.setICEState("new")
	sess.setConnState("new")

	m.mu.Lock()
	m.current = sess
	m.mu.Unlock()

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil || sess.closed.Load() {
			return
		}
		init := c.ToJSON()
		go m.postEvent("webrtc:ice", map[string]any{
			"callId":    sess.callID,
			"candidate": init,
		})
		for idx, ep := range m.extraEndpoints {
			if cloned, ok := cloneCandidateForEndpoint(init, m.primaryIP, ep, idx); ok {
				go m.postEvent("webrtc:ice", map[string]any{
					"callId":    sess.callID,
					"candidate": cloned,
				})
			}
		}
	})

	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		sess.setICEState(state.String())
		log.Printf("[webrtc] callId=%s ice=%s", sess.callID, state.String())
		go m.postEvent("webrtc:state", map[string]any{
			"callId":             sess.callID,
			"iceConnectionState": state.String(),
			"connectionState":    sess.getConnState(),
		})
		if state == webrtc.ICEConnectionStateFailed || state == webrtc.ICEConnectionStateClosed {
			m.CloseSession(sess.callID)
		}
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		sess.setConnState(state.String())
		log.Printf("[webrtc] callId=%s conn=%s", sess.callID, state.String())
		go m.postEvent("webrtc:state", map[string]any{
			"callId":             sess.callID,
			"iceConnectionState": sess.getICEState(),
			"connectionState":    state.String(),
		})
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			m.CloseSession(sess.callID)
		}
	})

	pc.OnTrack(func(remoteTrack *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if !strings.EqualFold(remoteTrack.Codec().MimeType, webrtc.MimeTypeOpus) {
			return
		}
		log.Printf("[webrtc] callId=%s remote opus track started ssrc=%d", sess.callID, remoteTrack.SSRC())
		go m.pumpRemoteTrack(sess, remoteTrack)
	})

	offer := webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  offerSDP,
	}
	if err := pc.SetRemoteDescription(offer); err != nil {
		m.CloseSession(callID)
		return "", fmt.Errorf("set remote description: %w", err)
	}

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		m.CloseSession(callID)
		return "", fmt.Errorf("create answer: %w", err)
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		m.CloseSession(callID)
		return "", fmt.Errorf("set local description: %w", err)
	}

	encBuf := make([]byte, MaxOpusPacketBytes)
	if err := bridge.Start(func(pcm []int16) {
		if sess.closed.Load() {
			return
		}
		sess.encMu.Lock()
		n, encErr := sess.enc.Encode(pcm, encBuf)
		var sampleData []byte
		if encErr == nil && n > 0 {
			sampleData = make([]byte, n)
			copy(sampleData, encBuf[:n])
		}
		sess.encMu.Unlock()
		if encErr != nil || len(sampleData) == 0 {
			return
		}
		if writeErr := sess.localTrack.WriteSample(media.Sample{
			Data:     sampleData,
			Duration: 20 * time.Millisecond,
		}); writeErr == nil {
			iceSt := sess.getICEState()
			if iceSt == "connected" || iceSt == "completed" {
				sess.txPackets.Add(1)
			}
		}
	}); err != nil {
		m.CloseSession(callID)
		return "", fmt.Errorf("start audio bridge: %w", err)
	}

	return injectClonedSDPCandidates(answer.SDP, m.primaryIP, m.extraEndpoints), nil
}

func (m *SessionManager) pumpRemoteTrack(sess *activeSession, remoteTrack *webrtc.TrackRemote) {
	pcmBuf := make([]int16, MaxDecodeSamples)
	fecBuf := make([]int16, FrameSamples)
	plcBuf := make([]int16, FrameSamples)
	var haveSeq bool
	var lastSeq uint16

	for !sess.closed.Load() {
		pkt, _, err := remoteTrack.ReadRTP()
		if err != nil {
			return
		}
		if len(pkt.Payload) == 0 {
			continue
		}

		seq := pkt.SequenceNumber
		if haveSeq {
			diff := seq - lastSeq
			if diff == 0 || diff > 32768 {
				// Duplicate or late out-of-order packet.
				continue
			}
			if diff == 2 {
				sess.rxLost.Add(1)
				sess.decMu.Lock()
				n, fecErr := sess.dec.DecodeFEC(pkt.Payload, fecBuf)
				sess.decMu.Unlock()
				if fecErr == nil && n > 0 {
					sess.bridge.WritePCM(fecBuf[:n])
				}
			} else if diff > 2 && diff <= 5 {
				lost := uint64(diff - 1)
				sess.rxLost.Add(lost)
				plcFrames := int(lost)
				if plcFrames > 3 {
					plcFrames = 3
				}
				for i := 0; i < plcFrames; i++ {
					sess.decMu.Lock()
					n, plcErr := sess.dec.DecodePLC(plcBuf)
					sess.decMu.Unlock()
					if plcErr == nil && n > 0 {
						sess.bridge.WritePCM(plcBuf[:n])
					}
				}
			} else if diff > 5 {
				sess.rxLost.Add(uint64(diff - 1))
			}
		} else {
			haveSeq = true
		}
		lastSeq = seq

		sess.decMu.Lock()
		n, decErr := sess.dec.Decode(pkt.Payload, pcmBuf)
		sess.decMu.Unlock()
		if decErr != nil || n <= 0 {
			continue
		}
		sess.rxPackets.Add(1)
		sess.bridge.WritePCM(pcmBuf[:n])
	}
}

func (m *SessionManager) AddICECandidate(callID string, candidate webrtc.ICECandidateInit) error {
	m.mu.Lock()
	sess := m.current
	m.mu.Unlock()
	if sess == nil || sess.closed.Load() {
		return fmt.Errorf("no_active_session")
	}
	if callID != "" && sess.callID != callID {
		return fmt.Errorf("call_id_mismatch")
	}
	return sess.pc.AddICECandidate(candidate)
}

func (m *SessionManager) CloseSession(callID string) bool {
	m.mu.Lock()
	sess := m.current
	if sess == nil {
		m.mu.Unlock()
		return false
	}
	if callID != "" && sess.callID != callID {
		m.mu.Unlock()
		return false
	}
	m.current = nil
	m.mu.Unlock()

	sess.close()
	log.Printf("[webrtc] closed session callId=%s tx=%d rx=%d lost=%d",
		sess.callID, sess.txPackets.Load(), sess.rxPackets.Load(), sess.rxLost.Load())
	return true
}

func (m *SessionManager) Stats() GatewayStats {
	m.mu.Lock()
	sess := m.current
	m.mu.Unlock()
	if sess == nil || sess.closed.Load() {
		return GatewayStats{
			OK:         true,
			HasSession: false,
			ICEState:   "idle",
			ConnState:  "idle",
		}
	}
	bStats := sess.bridge.Stats()
	return GatewayStats{
		OK:          true,
		HasSession:  true,
		CallID:      sess.callID,
		ICEState:    sess.getICEState(),
		ConnState:   sess.getConnState(),
		TxPackets:   sess.txPackets.Load(),
		RxPackets:   sess.rxPackets.Load(),
		RxLost:      sess.rxLost.Load(),
		UplinkDrops: bStats.UplinkDrops,
		ParecAlive:  bStats.ParecAlive,
		PacatAlive:  bStats.PacatAlive,
		BurstSkips:  bStats.BurstSkips,
	}
}

func (m *SessionManager) postEvent(eventType string, data map[string]any) {
	if m.cfg.ControlBaseURL == "" || m.cfg.Secret == "" {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"type": eventType,
		"data": data,
	})
	if err != nil {
		return
	}
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(m.cfg.ControlBaseURL, "/")+"/internal/gateway-event",
		bytes.NewReader(payload),
	)
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Voice-Secret", m.cfg.Secret)
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}
