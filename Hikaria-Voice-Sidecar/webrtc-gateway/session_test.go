package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

type mockAudioBridge struct {
	mu      sync.Mutex
	started atomic.Bool
	closed  atomic.Bool
	rxCount atomic.Uint64
	stopCh  chan struct{}
	wg      sync.WaitGroup
}

func newMockAudioBridge() *mockAudioBridge {
	return &mockAudioBridge{stopCh: make(chan struct{})}
}

func (b *mockAudioBridge) Start(onFrame func(pcm []int16)) error {
	if b.started.Swap(true) {
		return nil
	}
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		pcm := make([]int16, FrameSamples)
		phase := 0
		for {
			select {
			case <-b.stopCh:
				return
			case <-ticker.C:
				for i := 0; i < FrameSamples; i++ {
					pcm[i] = int16(8000 * math.Sin(2*math.Pi*440*float64(phase+i)/float64(SampleRate)))
				}
				phase += FrameSamples
				if onFrame != nil {
					onFrame(pcm)
				}
			}
		}
	}()
	return nil
}

func (b *mockAudioBridge) WritePCM(samples []int16) {
	if len(samples) > 0 {
		b.rxCount.Add(1)
	}
}

func (b *mockAudioBridge) Stats() AudioBridgeStats {
	alive := b.started.Load() && !b.closed.Load()
	return AudioBridgeStats{ParecAlive: alive, PacatAlive: alive}
}

func (b *mockAudioBridge) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.closed.Swap(true) {
		close(b.stopCh)
	}
	b.wg.Wait()
	return nil
}

func TestParseICEServers(t *testing.T) {
	def, err := ParseICEServers("")
	if err != nil || len(def) == 0 || len(def[0].URLs) == 0 {
		t.Fatalf("default ICE servers failed: err=%v servers=%+v", err, def)
	}

	customRaw := `[{"urls":["turn:turn.example.com:3478"],"username":"u","credential":"p"}]`
	custom, err := ParseICEServers(customRaw)
	if err != nil || len(custom) != 1 || custom[0].Username != "u" {
		t.Fatalf("custom ICE servers failed: err=%v servers=%+v", err, custom)
	}

	if _, err := ParseICEServers("{bad"); err == nil {
		t.Fatalf("expected error for invalid JSON")
	}
}

func TestSessionManagerWebRTCLoopback(t *testing.T) {
	var mock *mockAudioBridge
	var mgr *SessionManager

	ctrlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var evt struct {
			Type string          `json:"type"`
			Data json.RawMessage `json:"data"`
		}
		if err := json.NewDecoder(r.Body).Decode(&evt); err == nil && evt.Type == "webrtc:ice" {
			// Ignore server-side callback lookup in test; candidates are injected via client listener.
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer ctrlSrv.Close()

	mgr = NewSessionManager(GatewayConfig{
		Secret:          "test-secret",
		ControlBaseURL:  ctrlSrv.URL,
		IncludeLoopback: true,
		ICEServers:      []webrtc.ICEServer{},
		AudioBridgeMaker: func() AudioBridge {
			mock = newMockAudioBridge()
			return mock
		},
	})
	defer mgr.CloseSession("")

	// Rewire control server to forward gateway ICE candidates to client PC.
	var clientPC *webrtc.PeerConnection
	var clientMu sync.Mutex
	var pendingClientCandidates []webrtc.ICECandidateInit
	ctrlSrv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var evt struct {
			Type string `json:"type"`
			Data struct {
				CallID    string                  `json:"callId"`
				Candidate webrtc.ICECandidateInit `json:"candidate"`
			} `json:"data"`
		}
		if err := json.NewDecoder(r.Body).Decode(&evt); err == nil && evt.Type == "webrtc:ice" {
			clientMu.Lock()
			if clientPC != nil && clientPC.RemoteDescription() != nil {
				_ = clientPC.AddICECandidate(evt.Data.Candidate)
			} else {
				pendingClientCandidates = append(pendingClientCandidates, evt.Data.Candidate)
			}
			clientMu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	})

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
		t.Fatalf("client RegisterCodec: %v", err)
	}
	se := webrtc.SettingEngine{}
	se.SetIncludeLoopbackCandidate(true)
	clientAPI := webrtc.NewAPI(webrtc.WithMediaEngine(mediaEngine), webrtc.WithSettingEngine(se))

	pc, err := clientAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("client NewPeerConnection: %v", err)
	}
	defer pc.Close()

	clientMu.Lock()
	clientPC = pc
	clientMu.Unlock()

	clientTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   SampleRate,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0",
		},
		"client-audio",
		"client",
	)
	if err != nil {
		t.Fatalf("client track: %v", err)
	}
	if _, err := pc.AddTrack(clientTrack); err != nil {
		t.Fatalf("client AddTrack: %v", err)
	}

	var clientRx atomic.Uint64
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		go func() {
			for {
				if _, _, err := tr.ReadRTP(); err != nil {
					return
				}
				clientRx.Add(1)
			}
		}()
	})

	connectedCh := make(chan struct{}, 1)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			select {
			case connectedCh <- struct{}{}:
			default:
			}
		}
	})

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = mgr.AddICECandidate("call-loop-1", c.ToJSON())
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}

	answerSDP, err := mgr.HandleOffer("call-loop-1", offer.SDP)
	if err != nil {
		t.Fatalf("HandleOffer: %v", err)
	}

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  answerSDP,
	}); err != nil {
		t.Fatalf("SetRemoteDescription: %v", err)
	}

	clientMu.Lock()
	queued := append([]webrtc.ICECandidateInit(nil), pendingClientCandidates...)
	pendingClientCandidates = nil
	clientMu.Unlock()
	for _, cand := range queued {
		_ = pc.AddICECandidate(cand)
	}

	select {
	case <-connectedCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for WebRTC connected state; stats=%+v", mgr.Stats())
	}

	enc, err := NewOpusEncoder()
	if err != nil {
		t.Fatalf("client opus encoder: %v", err)
	}
	defer enc.Close()
	pcm := make([]int16, FrameSamples)
	out := make([]byte, MaxOpusPacketBytes)
	for i := 0; i < 15; i++ {
		for s := 0; s < FrameSamples; s++ {
			pcm[s] = int16(6000 * math.Sin(2*math.Pi*520*float64(i*FrameSamples+s)/float64(SampleRate)))
		}
		n, err := enc.Encode(pcm, out)
		if err != nil {
			t.Fatalf("client encode: %v", err)
		}
		if err := clientTrack.WriteSample(media.Sample{
			Data:     append([]byte(nil), out[:n]...),
			Duration: 20 * time.Millisecond,
		}); err != nil {
			t.Fatalf("client WriteSample: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if clientRx.Load() >= 3 && mgr.Stats().RxPackets >= 3 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	stats := mgr.Stats()
	if stats.TxPackets < 3 || clientRx.Load() < 3 {
		t.Fatalf("expected bidirectional downlink packets, stats=%+v clientRx=%d", stats, clientRx.Load())
	}
	if stats.RxPackets < 3 || mock.rxCount.Load() < 3 {
		t.Fatalf("expected bidirectional uplink packets, stats=%+v mockRx=%d", stats, mock.rxCount.Load())
	}

	if !mgr.CloseSession("call-loop-1") {
		t.Fatalf("expected CloseSession to return true")
	}
	after := mgr.Stats()
	if after.HasSession || after.ParecAlive || after.PacatAlive {
		t.Fatalf("expected clean state after close, got %+v", after)
	}
}

func TestParseExternalEndpointsAndCloneCandidate(t *testing.T) {
	primary, extras := ParseExternalEndpoints([]string{"10.10.1.8", "139.224.131.84:42186"})
	if primary != "10.10.1.8" {
		t.Fatalf("unexpected primary IP: %q", primary)
	}
	if len(extras) != 1 || extras[0].IP != "139.224.131.84" || extras[0].Port != 42186 {
		t.Fatalf("unexpected extras: %+v", extras)
	}

	udpCand := webrtc.ICECandidateInit{
		Candidate: "candidate:4023711522 1 udp 2130706431 10.10.1.8 40000 typ host ufrag abc",
	}
	clonedUDP, ok := cloneCandidateForEndpoint(udpCand, primary, extras[0], 0)
	if !ok {
		t.Fatalf("expected UDP clone to succeed")
	}
	if !strings.Contains(clonedUDP.Candidate, "candidate:4023711522ext0 ") ||
		!strings.Contains(clonedUDP.Candidate, " 139.224.131.84 42186 ") ||
		!strings.Contains(clonedUDP.Candidate, " 2130706331 ") {
		t.Fatalf("unexpected cloned UDP candidate: %s", clonedUDP.Candidate)
	}

	tcpCand := webrtc.ICECandidateInit{
		Candidate: "candidate:1378322114 1 tcp 1671430143 10.10.1.8 40000 typ host tcptype passive ufrag abc",
	}
	clonedTCP, ok := cloneCandidateForEndpoint(tcpCand, primary, extras[0], 0)
	if !ok || !strings.Contains(clonedTCP.Candidate, " 139.224.131.84 42186 typ host tcptype passive ") {
		t.Fatalf("unexpected cloned TCP candidate: ok=%v cand=%s", ok, clonedTCP.Candidate)
	}

	sdp := "v=0\r\na=" + udpCand.Candidate + "\r\n"
	rewritten := injectClonedSDPCandidates(sdp, primary, extras)
	if !strings.Contains(rewritten, "a="+clonedUDP.Candidate) {
		t.Fatalf("expected injected candidate in SDP: %s", rewritten)
	}

	protoPrimary, protoExtras := ParseExternalEndpoints([]string{
		"10.10.1.8",
		"udp:139.224.131.84:24454",
		"tcp:139.224.131.84:7777",
	})
	if protoPrimary != "10.10.1.8" || len(protoExtras) != 2 {
		t.Fatalf("unexpected proto parse: primary=%q extras=%+v", protoPrimary, protoExtras)
	}
	if _, ok := cloneCandidateForEndpoint(tcpCand, protoPrimary, protoExtras[0], 0); ok {
		t.Fatalf("expected udp-scoped endpoint to reject tcp candidate")
	}
	if cloned, ok := cloneCandidateForEndpoint(udpCand, protoPrimary, protoExtras[0], 0); !ok ||
		!strings.Contains(cloned.Candidate, " 139.224.131.84 24454 ") {
		t.Fatalf("expected udp-scoped endpoint to clone udp candidate: ok=%v cand=%s", ok, cloned.Candidate)
	}
	if _, ok := cloneCandidateForEndpoint(udpCand, protoPrimary, protoExtras[1], 1); ok {
		t.Fatalf("expected tcp-scoped endpoint to reject udp candidate")
	}
	if cloned, ok := cloneCandidateForEndpoint(tcpCand, protoPrimary, protoExtras[1], 1); !ok ||
		!strings.Contains(cloned.Candidate, " 139.224.131.84 7777 typ host tcptype passive ") {
		t.Fatalf("expected tcp-scoped endpoint to clone tcp candidate: ok=%v cand=%s", ok, cloned.Candidate)
	}
}

func TestSinglePortMuxConnectsViaClonedExternalEndpoint(t *testing.T) {
	udpProbe, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(udpProbe.LocalAddr().(*net.UDPAddr).Port)
	_ = udpProbe.Close()

	var clientPC *webrtc.PeerConnection
	var clientMu sync.Mutex
	var pending []webrtc.ICECandidateInit

	ctrlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var evt struct {
			Type string `json:"type"`
			Data struct {
				Candidate webrtc.ICECandidateInit `json:"candidate"`
			} `json:"data"`
		}
		if err := json.NewDecoder(r.Body).Decode(&evt); err == nil && evt.Type == "webrtc:ice" {
			// Only deliver the cloned external 127.0.0.1 candidate, simulating a remote FRP client!
			if strings.Contains(evt.Data.Candidate.Candidate, " 127.0.0.1 ") {
				clientMu.Lock()
				if clientPC != nil && clientPC.RemoteDescription() != nil {
					_ = clientPC.AddICECandidate(evt.Data.Candidate)
				} else {
					pending = append(pending, evt.Data.Candidate)
				}
				clientMu.Unlock()
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer ctrlSrv.Close()

	mgr := NewSessionManager(GatewayConfig{
		Secret:          "test-secret",
		ControlBaseURL:  ctrlSrv.URL,
		UDPMuxPort:      port,
		TCPMuxPort:      port,
		NAT1To1IPs:      []string{"10.10.1.8", fmt.Sprintf("127.0.0.1:%d", port)},
		ICEServers:      []webrtc.ICEServer{},
		IncludeLoopback: false,
		AudioBridgeMaker: func() AudioBridge {
			return newMockAudioBridge()
		},
	})
	defer mgr.Close()

	var se webrtc.SettingEngine
	se.SetIncludeLoopbackCandidate(true)
	clientAPI := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := clientAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatal(err)
	}

	clientMu.Lock()
	clientPC = pc
	clientMu.Unlock()

	connectedCh := make(chan struct{}, 1)
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		if s == webrtc.ICEConnectionStateConnected {
			select {
			case connectedCh <- struct{}{}:
			default:
			}
		}
	})
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = mgr.AddICECandidate("mux-ext-1", c.ToJSON())
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	answerSDP, err := mgr.HandleOffer("mux-ext-1", offer.SDP)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answerSDP}); err != nil {
		t.Fatal(err)
	}

	clientMu.Lock()
	queued := append([]webrtc.ICECandidateInit(nil), pending...)
	pending = nil
	clientMu.Unlock()
	for _, c := range queued {
		_ = pc.AddICECandidate(c)
	}

	select {
	case <-connectedCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for cloned external endpoint ICE connected; stats=%+v", mgr.Stats())
	}
}
