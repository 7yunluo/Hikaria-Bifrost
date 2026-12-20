package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

const uplinkQueueCapacity = 4

type AudioBridgeStats struct {
	ParecAlive  bool   `json:"parecAlive"`
	PacatAlive  bool   `json:"pacatAlive"`
	UplinkDrops uint64 `json:"uplinkDrops"`
	DownlinkPts uint64 `json:"downlinkFrames"`
	BurstSkips  uint64 `json:"burstSkips"`
}

type AudioBridge interface {
	Start(onFrame func(pcm []int16)) error
	WritePCM(samples []int16)
	Stats() AudioBridgeStats
	Close() error
}

type PulseBridgeConfig struct {
	MonitorSource string
	PlaybackSink  string
	ParecBinary   string
	PacatBinary   string
	ParecArgs     []string
	PacatArgs     []string
}

func DefaultPulseBridgeConfig(monitorSource, playbackSink string) PulseBridgeConfig {
	if monitorSource == "" {
		monitorSource = "qq_out.monitor"
	}
	if playbackSink == "" {
		playbackSink = "qq_in"
	}
	return PulseBridgeConfig{
		MonitorSource: monitorSource,
		PlaybackSink:  playbackSink,
		ParecBinary:   "parec",
		PacatBinary:   "pacat",
		ParecArgs: []string{
			"--raw",
			"-d", monitorSource,
			"--format=s16le",
			fmt.Sprintf("--rate=%d", SampleRate),
			fmt.Sprintf("--channels=%d", Channels),
			"--latency-msec=20",
			"--process-time-msec=10",
		},
		PacatArgs: []string{
			"--playback",
			"--raw",
			"-d", playbackSink,
			"--format=s16le",
			fmt.Sprintf("--rate=%d", SampleRate),
			fmt.Sprintf("--channels=%d", Channels),
			"--latency-msec=20",
			"--process-time-msec=10",
		},
	}
}

type PulseBridge struct {
	cfg    PulseBridgeConfig
	ctx    context.Context
	cancel context.CancelFunc

	mu         sync.Mutex
	started    bool
	closed     bool
	parecCmd   *exec.Cmd
	pacatCmd   *exec.Cmd
	pacatStdin io.WriteCloser
	wg         sync.WaitGroup

	uplinkCh    chan []int16
	parecAlive  atomic.Bool
	pacatAlive  atomic.Bool
	uplinkDrops atomic.Uint64
	downlinkCnt atomic.Uint64
	burstSkips  atomic.Uint64
}

func NewPulseBridge(cfg PulseBridgeConfig) *PulseBridge {
	ctx, cancel := context.WithCancel(context.Background())
	return &PulseBridge{
		cfg:      cfg,
		ctx:      ctx,
		cancel:   cancel,
		uplinkCh: make(chan []int16, uplinkQueueCapacity),
	}
}

func (p *PulseBridge) Start(onFrame func(pcm []int16)) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return fmt.Errorf("pulse bridge already closed")
	}
	if p.started {
		return nil
	}

	parecCmd := exec.CommandContext(p.ctx, p.cfg.ParecBinary, p.cfg.ParecArgs...)
	parecStdout, err := parecCmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("parec stdout pipe: %w", err)
	}
	if err := parecCmd.Start(); err != nil {
		return fmt.Errorf("start parec (%s): %w", p.cfg.ParecBinary, err)
	}

	pacatCmd := exec.CommandContext(p.ctx, p.cfg.PacatBinary, p.cfg.PacatArgs...)
	pacatStdin, err := pacatCmd.StdinPipe()
	if err != nil {
		_ = parecCmd.Process.Kill()
		_ = parecCmd.Wait()
		return fmt.Errorf("pacat stdin pipe: %w", err)
	}
	if err := pacatCmd.Start(); err != nil {
		_ = parecCmd.Process.Kill()
		_ = parecCmd.Wait()
		return fmt.Errorf("start pacat (%s): %w", p.cfg.PacatBinary, err)
	}

	p.started = true
	p.parecCmd = parecCmd
	p.pacatCmd = pacatCmd
	p.pacatStdin = pacatStdin
	p.parecAlive.Store(true)
	p.pacatAlive.Store(true)

	p.wg.Add(2)
	go func() {
		defer p.wg.Done()
		defer p.parecAlive.Store(false)
		burst := readPCMFrames(p.ctx, parecStdout, onFrame, &p.downlinkCnt, &p.burstSkips, 5, 4*time.Millisecond)
		if burst != nil && p.ctx.Err() == nil {
			log.Printf("[pulse] parec reader stopped: %v", burst)
		}
		_ = parecCmd.Wait()
	}()

	go func() {
		defer p.wg.Done()
		defer p.pacatAlive.Store(false)
		writePCMFrames(p.ctx, pacatStdin, p.uplinkCh)
		_ = pacatStdin.Close()
		_ = pacatCmd.Wait()
	}()

	return nil
}

func (p *PulseBridge) WritePCM(samples []int16) {
	if len(samples) == 0 || p.ctx.Err() != nil {
		return
	}
	cp := make([]int16, len(samples))
	copy(cp, samples)
	enqueueDropOldest(p.uplinkCh, cp, &p.uplinkDrops)
}

func (p *PulseBridge) Stats() AudioBridgeStats {
	return AudioBridgeStats{
		ParecAlive:  p.parecAlive.Load(),
		PacatAlive:  p.pacatAlive.Load(),
		UplinkDrops: p.uplinkDrops.Load(),
		DownlinkPts: p.downlinkCnt.Load(),
		BurstSkips:  p.burstSkips.Load(),
	}
}

func (p *PulseBridge) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	parecCmd := p.parecCmd
	pacatCmd := p.pacatCmd
	pacatStdin := p.pacatStdin
	p.mu.Unlock()

	p.cancel()
	if pacatStdin != nil {
		_ = pacatStdin.Close()
	}

	done := make(chan struct{})
	go func() {
		p.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(200 * time.Millisecond):
		if parecCmd != nil && parecCmd.Process != nil {
			_ = parecCmd.Process.Kill()
		}
		if pacatCmd != nil && pacatCmd.Process != nil {
			_ = pacatCmd.Process.Kill()
		}
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
	}
	return nil
}

func enqueueDropOldest(ch chan []int16, frame []int16, drops *atomic.Uint64) {
	for {
		select {
		case ch <- frame:
			return
		default:
			select {
			case <-ch:
				if drops != nil {
					drops.Add(1)
				}
			default:
			}
		}
	}
}

func readPCMFrames(
	ctx context.Context,
	r io.Reader,
	onFrame func(pcm []int16),
	frameCounter *atomic.Uint64,
	burstSkipCounter *atomic.Uint64,
	burstThreshold int,
	fastDelta time.Duration,
) error {
	raw := make([]byte, FrameBytes)
	pcm := make([]int16, FrameSamples)
	var lastRead time.Time
	consecutiveFast := 0

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, err := io.ReadFull(r, raw); err != nil {
			return err
		}
		now := time.Now()
		if !lastRead.IsZero() && fastDelta > 0 && now.Sub(lastRead) < fastDelta {
			consecutiveFast++
		} else {
			consecutiveFast = 0
		}
		lastRead = now

		if burstThreshold > 0 && consecutiveFast > burstThreshold {
			if burstSkipCounter != nil {
				burstSkipCounter.Add(1)
			}
			continue
		}

		for i := 0; i < FrameSamples; i++ {
			pcm[i] = int16(binary.LittleEndian.Uint16(raw[i*2 : i*2+2]))
		}
		if frameCounter != nil {
			frameCounter.Add(1)
		}
		if onFrame != nil {
			onFrame(pcm)
		}
	}
}

func writePCMFrames(ctx context.Context, w io.Writer, ch <-chan []int16) {
	buf := make([]byte, 0, FrameBytes)
	for {
		select {
		case <-ctx.Done():
			return
		case samples := <-ch:
			need := len(samples) * 2
			if cap(buf) < need {
				buf = make([]byte, need)
			} else {
				buf = buf[:need]
			}
			for i, s := range samples {
				binary.LittleEndian.PutUint16(buf[i*2:i*2+2], uint16(s))
			}
			if _, err := w.Write(buf); err != nil {
				return
			}
		}
	}
}
